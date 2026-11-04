package share

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct {
	db        *sql.DB
	retention time.Duration
	now       func() time.Time
}

func OpenStore(path string, retention time.Duration) (*Store, error) {
	if retention <= 0 {
		return nil, fmt.Errorf("idle retention must be positive")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(abs)}
	q := u.Query()
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "foreign_keys(ON)")
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS shares (
		id TEXT PRIMARY KEY, title TEXT NOT NULL, snapshot BLOB NOT NULL,
		entry_count INTEGER NOT NULL, created_at INTEGER NOT NULL,
		last_accessed_at INTEGER NOT NULL
	);
	CREATE INDEX IF NOT EXISTS shares_last_accessed ON shares(last_accessed_at);
	CREATE INDEX IF NOT EXISTS shares_created ON shares(created_at DESC, id DESC);
	CREATE TABLE IF NOT EXISTS uploads (
		id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
		updated_at INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0
	);
	CREATE TABLE IF NOT EXISTS upload_chunks (
		upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
		position INTEGER NOT NULL, sha256 TEXT NOT NULL, data BLOB NOT NULL,
		PRIMARY KEY (upload_id, position)
	);`)
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("initialize share storage: %w", err)
	}
	return &Store{db: db, retention: retention, now: time.Now}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func RandomToken() string {
	var bytes [32]byte
	rand.Read(bytes[:])
	return base64.RawURLEncoding.EncodeToString(bytes[:])
}

func (s *Store) Create(ctx context.Context, snapshot Snapshot) (Summary, error) {
	return s.CreateWithID(ctx, snapshot, RandomToken())
}

var ErrShareConflict = errors.New("share id already exists with different content or has expired")

type queries interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// A retry uses the same random ID and cannot replace content or refresh retention.
func (s *Store) CreateWithID(ctx context.Context, snapshot Snapshot, id string) (Summary, error) {
	return s.createWithID(ctx, s.db, snapshot, id)
}

func (s *Store) createWithID(ctx context.Context, q queries, snapshot Snapshot, id string) (Summary, error) {
	data, err := json.Marshal(snapshot)
	if err != nil {
		return Summary{}, err
	}
	now := s.now().UTC().Truncate(time.Millisecond)
	result := Summary{ID: id, Title: snapshot.Title, CreatedAt: now,
		LastAccessedAt: now, EntryCount: len(snapshot.Entries)}
	inserted, err := q.ExecContext(ctx, `INSERT INTO shares
		(id, title, snapshot, entry_count, created_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
		result.ID, result.Title, data, result.EntryCount, now.UnixMilli(), now.UnixMilli())
	if err != nil {
		return Summary{}, err
	}
	count, err := inserted.RowsAffected()
	if err != nil {
		return Summary{}, err
	}
	if count == 0 {
		existing, err := s.read(ctx, q, id, false)
		if errors.Is(err, sql.ErrNoRows) {
			return Summary{}, ErrShareConflict
		}
		if err != nil {
			return Summary{}, err
		}
		previous, err := json.Marshal(existing.Snapshot)
		if err != nil {
			return Summary{}, err
		}
		if !bytes.Equal(previous, data) {
			return Summary{}, ErrShareConflict
		}
		return existing.Summary, nil
	}
	return result, nil
}

// Visiting and checking inactivity share one SQL statement, so an expired link cannot revive.
func (s *Store) Read(ctx context.Context, id string, visit bool) (Record, error) {
	return s.read(ctx, s.db, id, visit)
}

func (s *Store) read(ctx context.Context, q queries, id string, visit bool) (Record, error) {
	now := s.now().UTC()
	cutoff := now.Add(-s.retention).UnixMilli()
	query := `SELECT id, title, created_at, last_accessed_at, entry_count, snapshot
		FROM shares WHERE id = ? AND last_accessed_at > ?`
	args := []any{id, cutoff}
	if visit {
		query = `UPDATE shares SET last_accessed_at = MAX(last_accessed_at, ?)
			WHERE id = ? AND last_accessed_at > ?
			RETURNING id, title, created_at, last_accessed_at, entry_count, snapshot`
		args = []any{now.UnixMilli(), id, cutoff}
	}
	var result Record
	var created, accessed int64
	var data []byte
	err := q.QueryRowContext(ctx, query, args...).Scan(&result.ID, &result.Title,
		&created, &accessed, &result.EntryCount, &data)
	if err != nil {
		return Record{}, err
	}
	result.CreatedAt = time.UnixMilli(created).UTC()
	result.LastAccessedAt = time.UnixMilli(accessed).UTC()
	err = json.Unmarshal(data, &result.Snapshot)
	return result, err
}

// Extract one attachment in SQLite so concurrent image loads do not each decode the entire conversation.
func (s *Store) ReadImage(ctx context.Context, id string, entry, image int) (Image, error) {
	var data sql.NullString
	err := s.db.QueryRowContext(ctx, `SELECT json_extract(snapshot, ?) FROM shares
		WHERE id = ? AND last_accessed_at > ?`,
		fmt.Sprintf("$.entries[%d].images[%d]", entry, image), id,
		s.now().Add(-s.retention).UnixMilli()).Scan(&data)
	if err != nil {
		return Image{}, err
	}
	if !data.Valid {
		return Image{}, sql.ErrNoRows
	}
	var result Image
	err = json.Unmarshal([]byte(data.String), &result)
	return result, err
}

func (s *Store) List(ctx context.Context, limit, offset int) ([]Summary, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, title, created_at, last_accessed_at, entry_count
		FROM shares WHERE last_accessed_at > ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
		s.now().Add(-s.retention).UnixMilli(), limit, offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []Summary{}
	for rows.Next() {
		var item Summary
		var created, accessed int64
		if err := rows.Scan(&item.ID, &item.Title, &created, &accessed, &item.EntryCount); err != nil {
			return nil, err
		}
		item.CreatedAt = time.UnixMilli(created).UTC()
		item.LastAccessedAt = time.UnixMilli(accessed).UTC()
		result = append(result, item)
	}
	return result, rows.Err()
}

func (s *Store) Delete(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DELETE FROM uploads WHERE id = ?", id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM shares WHERE id = ?", id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) Purge(ctx context.Context) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, "DELETE FROM shares WHERE last_accessed_at <= ?",
		s.now().Add(-s.retention).UnixMilli())
	if err != nil {
		return 0, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM uploads WHERE
		(completed = 0 AND updated_at <= ?) OR (completed = 1 AND NOT EXISTS (SELECT 1 FROM shares WHERE shares.id = uploads.id))`,
		s.now().Add(-24*time.Hour).UnixMilli()); err != nil {
		return 0, err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return 0, err
	}
	return count, tx.Commit()
}
