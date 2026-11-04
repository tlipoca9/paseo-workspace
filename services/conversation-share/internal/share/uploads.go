package share

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
)

const uploadChunkSize = 1 << 20
const maxPendingUploads = 8

var hashPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var errUploadConflict = errors.New("upload is incomplete or conflicts with saved content")
var errUploadCapacity = errors.New("too many unfinished uploads")

type uploadManifest struct {
	Size   int    `json:"size"`
	SHA256 string `json:"sha256"`
}

type uploadState struct {
	uploadManifest
	ChunkSize int      `json:"chunkSize"`
	Received  []int    `json:"received"`
	Result    *Summary `json:"result,omitempty"`
}

func (s *Store) beginUpload(ctx context.Context, id string, manifest uploadManifest) (uploadState, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return uploadState{}, err
	}
	defer tx.Rollback()
	var saved uploadManifest
	var completed bool
	err = tx.QueryRowContext(ctx, "SELECT size, sha256, completed FROM uploads WHERE id = ?", id).Scan(&saved.Size, &saved.SHA256, &completed)
	if errors.Is(err, sql.ErrNoRows) {
		var count int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM uploads WHERE completed = 0").Scan(&count); err != nil {
			return uploadState{}, err
		}
		if count >= maxPendingUploads {
			return uploadState{}, errUploadCapacity
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO uploads (id, size, sha256, updated_at) VALUES (?, ?, ?, ?)", id, manifest.Size, manifest.SHA256, s.now().UnixMilli())
		if err != nil {
			return uploadState{}, err
		}
	} else if err != nil {
		return uploadState{}, err
	} else if saved != manifest {
		return uploadState{}, errUploadConflict
	}
	state := uploadState{uploadManifest: manifest, ChunkSize: uploadChunkSize, Received: []int{}}
	if completed {
		record, err := s.read(ctx, tx, id, false)
		if err != nil {
			return uploadState{}, err
		}
		state.Result = &record.Summary
	} else {
		rows, err := tx.QueryContext(ctx, "SELECT position FROM upload_chunks WHERE upload_id = ? ORDER BY position", id)
		if err != nil {
			return uploadState{}, err
		}
		for rows.Next() {
			var position int
			if err := rows.Scan(&position); err != nil {
				rows.Close()
				return uploadState{}, err
			}
			state.Received = append(state.Received, position)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return uploadState{}, err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE uploads SET updated_at = ? WHERE id = ?", s.now().UnixMilli(), id); err != nil {
			return uploadState{}, err
		}
	}
	return state, tx.Commit()
}

func (s *Store) putChunk(ctx context.Context, id string, position int, hash string, data []byte) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var size int
	var completed bool
	if err := tx.QueryRowContext(ctx, "SELECT size, completed FROM uploads WHERE id = ?", id).Scan(&size, &completed); err != nil {
		return err
	}
	if completed {
		return errUploadConflict
	}
	if position < 0 || position >= (size+uploadChunkSize-1)/uploadChunkSize || len(data) != min(uploadChunkSize, size-position*uploadChunkSize) {
		return errUploadConflict
	}
	var existing string
	err = tx.QueryRowContext(ctx, "SELECT sha256 FROM upload_chunks WHERE upload_id = ? AND position = ?", id, position).Scan(&existing)
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := tx.ExecContext(ctx, "INSERT INTO upload_chunks (upload_id, position, sha256, data) VALUES (?, ?, ?, ?)", id, position, hash, data); err != nil {
			return err
		}
	} else if err != nil {
		return err
	} else if existing != hash {
		return errUploadConflict
	}
	if _, err := tx.ExecContext(ctx, "UPDATE uploads SET updated_at = ? WHERE id = ?", s.now().UnixMilli(), id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) uploadBody(ctx context.Context, id string) ([]byte, *Summary, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback()
	var manifest uploadManifest
	var completed bool
	if err := tx.QueryRowContext(ctx, "SELECT size, sha256, completed FROM uploads WHERE id = ?", id).Scan(&manifest.Size, &manifest.SHA256, &completed); err != nil {
		return nil, nil, err
	}
	if completed {
		record, err := s.read(ctx, tx, id, false)
		if err != nil {
			return nil, nil, err
		}
		return nil, &record.Summary, nil
	}
	rows, err := tx.QueryContext(ctx, "SELECT position, data FROM upload_chunks WHERE upload_id = ? ORDER BY position", id)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	body := make([]byte, 0, manifest.Size)
	position := 0
	for rows.Next() {
		var index int
		var data []byte
		if err := rows.Scan(&index, &data); err != nil {
			return nil, nil, err
		}
		if index != position {
			return nil, nil, errUploadConflict
		}
		position++
		body = append(body, data...)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	hash := sha256.Sum256(body)
	if len(body) != manifest.Size || hex.EncodeToString(hash[:]) != manifest.SHA256 {
		return nil, nil, errUploadConflict
	}
	return body, nil, nil
}

// The public snapshot and completed checkpoint commit together, so a lost response is safe to retry.
func (s *Store) completeUpload(ctx context.Context, id string, snapshot Snapshot) (Summary, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Summary{}, err
	}
	defer tx.Rollback()
	var exists int
	if err := tx.QueryRowContext(ctx, "SELECT 1 FROM uploads WHERE id = ?", id).Scan(&exists); err != nil {
		return Summary{}, err
	}
	result, err := s.createWithID(ctx, tx, snapshot, id)
	if err != nil {
		return Summary{}, err
	}
	if _, err := tx.ExecContext(ctx, "UPDATE uploads SET completed = 1 WHERE id = ?", id); err != nil {
		return Summary{}, err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM upload_chunks WHERE upload_id = ?", id); err != nil {
		return Summary{}, err
	}
	return result, tx.Commit()
}

func uploadError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, sql.ErrNoRows):
		writeError(w, http.StatusNotFound, "upload not found")
	case errors.Is(err, errUploadConflict), errors.Is(err, ErrShareConflict):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, errUploadCapacity):
		writeError(w, http.StatusTooManyRequests, err.Error())
	default:
		serverError(w, err)
	}
}

func (s *Server) beginUpload(w http.ResponseWriter, r *http.Request) {
	if !shareIDPattern.MatchString(r.PathValue("id")) {
		writeError(w, 400, "invalid upload id")
		return
	}
	var manifest uploadManifest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	decoder.DisallowUnknownFields()
	var extra any
	if err := decoder.Decode(&manifest); err != nil || decoder.Decode(&extra) != io.EOF || manifest.Size < 1 || manifest.Size > MaxBodyBytes || !hashPattern.MatchString(manifest.SHA256) {
		writeError(w, 400, "invalid upload manifest")
		return
	}
	state, err := s.store.beginUpload(r.Context(), r.PathValue("id"), manifest)
	if err != nil {
		uploadError(w, err)
		return
	}
	if state.Result != nil {
		state.Result.URL = s.publicURL + "/s/" + state.Result.ID
	}
	writeJSON(w, http.StatusOK, state)
}

func (s *Server) putChunk(w http.ResponseWriter, r *http.Request) {
	position, err := strconv.Atoi(r.PathValue("index"))
	if err != nil || position < 0 || position >= MaxBodyBytes/uploadChunkSize {
		writeError(w, 400, "invalid chunk index")
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, uploadChunkSize))
	if err != nil {
		writeError(w, 413, "chunk exceeds 1 MiB")
		return
	}
	hash := sha256.Sum256(data)
	expected := hex.EncodeToString(hash[:])
	if expected != r.Header.Get("X-Content-SHA256") {
		writeError(w, 400, "chunk checksum mismatch")
		return
	}
	if err := s.store.putChunk(r.Context(), r.PathValue("id"), position, expected, data); err != nil {
		uploadError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) completeUpload(w http.ResponseWriter, r *http.Request) {
	body, saved, err := s.store.uploadBody(r.Context(), r.PathValue("id"))
	if err != nil {
		uploadError(w, err)
		return
	}
	if saved == nil {
		decoded, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			writeError(w, 400, "invalid gzip body")
			return
		}
		defer decoded.Close()
		decoder := json.NewDecoder(http.MaxBytesReader(w, decoded, MaxBodyBytes))
		decoder.DisallowUnknownFields()
		var snapshot Snapshot
		err = decoder.Decode(&snapshot)
		var extra any
		if err == nil {
			err = decoder.Decode(&extra)
			if errors.Is(err, io.EOF) {
				err = nil
			} else if err == nil {
				err = errors.New("expected one JSON document")
			}
		}
		if _, tooLarge := errors.AsType[*http.MaxBytesError](err); tooLarge {
			writeError(w, 413, "snapshot exceeds 32 MiB")
			return
		}
		if err != nil {
			writeError(w, 400, "invalid snapshot JSON")
			return
		}
		if err := snapshot.Validate(); err != nil {
			writeError(w, 400, err.Error())
			return
		}
		result, err := s.store.completeUpload(r.Context(), r.PathValue("id"), snapshot)
		if err != nil {
			uploadError(w, err)
			return
		}
		saved = &result
	}
	saved.URL = s.publicURL + "/s/" + saved.ID
	writeJSON(w, http.StatusCreated, saved)
}
