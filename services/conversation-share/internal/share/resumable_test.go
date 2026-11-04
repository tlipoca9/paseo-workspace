package share

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func digest(data []byte) string {
	hash := sha256.Sum256(data)
	return hex.EncodeToString(hash[:])
}

func TestUploadResumesAcrossServerRestartWithOutOfOrderChunks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shares.db")
	open := func() *fixture {
		store, err := OpenStore(path, 7*24*time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { store.Close() })
		server, err := NewServer(store, "https://share.example.com", testToken, "test")
		if err != nil {
			t.Fatal(err)
		}
		return &fixture{store: store, handler: server.Handler()}
	}
	f := open()
	snapshot := example()
	noise := make([]byte, 2*uploadChunkSize)
	rand.Read(noise)
	snapshot.Entries[0].Text = base64.StdEncoding.EncodeToString(noise)
	var body bytes.Buffer
	packed := gzip.NewWriter(&body)
	if err := json.NewEncoder(packed).Encode(snapshot); err != nil {
		t.Fatal(err)
	}
	if err := packed.Close(); err != nil {
		t.Fatal(err)
	}
	id := RandomToken()
	api := "/api/v1/uploads/" + id
	manifest := map[string]any{"size": body.Len(), "sha256": digest(body.Bytes())}
	if got := f.request("PUT", api, testToken, manifest); got.Code != 200 {
		t.Fatal(got.Body.String())
	}
	chunks := (body.Len() + uploadChunkSize - 1) / uploadChunkSize
	last := body.Bytes()[(chunks-1)*uploadChunkSize:]
	if got := sendChunk(f, id, chunks-1, last); got.Code != 204 {
		t.Fatal(got.Body.String())
	}
	if err := f.store.Close(); err != nil {
		t.Fatal(err)
	}
	f = open()
	var state uploadState
	response := f.request("PUT", api, testToken, manifest)
	if err := json.Unmarshal(response.Body.Bytes(), &state); err != nil {
		t.Fatal(err)
	}
	if len(state.Received) != 1 || state.Received[0] != chunks-1 {
		t.Fatal("checkpoint lost on restart", state)
	}
	for i := range chunks - 1 {
		if got := sendChunk(f, id, i, body.Bytes()[i*uploadChunkSize:(i+1)*uploadChunkSize]); got.Code != 204 {
			t.Fatal(got.Body.String())
		}
	}
	if got := f.request("POST", api+"/complete", testToken, nil); got.Code != 201 {
		t.Fatal(got.Code, got.Body.String())
	}
	got, err := f.store.Read(t.Context(), id, false)
	if err != nil || got.Snapshot.Entries[0].Text != snapshot.Entries[0].Text {
		t.Fatal("resumed data differs", err)
	}
}

func TestUploadRejectsBadChecksumsAndOversizedDecodedSnapshot(t *testing.T) {
	f := setup(t)
	data := []byte("compressed bytes")
	id := RandomToken()
	api := "/api/v1/uploads/" + id
	if got := f.request("PUT", api, testToken, map[string]any{"size": len(data), "sha256": digest([]byte("different bytes"))}); got.Code != 200 {
		t.Fatal(got.Code)
	}
	r := httptest.NewRequest("PUT", api+"/chunks/0", bytes.NewReader(data))
	r.Header.Set("Authorization", "Bearer "+testToken)
	r.Header.Set("X-Content-SHA256", strings.Repeat("0", 64))
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatal("bad chunk checksum accepted", w.Code)
	}
	if got := sendChunk(f, id, 0, data); got.Code != 204 {
		t.Fatal(got.Code)
	}
	if got := f.request("POST", api+"/complete", testToken, nil); got.Code != 409 {
		t.Fatal("bad overall checksum accepted", got.Code)
	}
	id = RandomToken()
	api = "/api/v1/uploads/" + id
	snapshot := example()
	snapshot.Entries[0].Text = strings.Repeat("a", MaxBodyBytes+1)
	var body bytes.Buffer
	packed := gzip.NewWriter(&body)
	if err := json.NewEncoder(packed).Encode(snapshot); err != nil {
		t.Fatal(err)
	}
	if err := packed.Close(); err != nil {
		t.Fatal(err)
	}
	if got := f.request("PUT", api, testToken, map[string]any{"size": body.Len(), "sha256": digest(body.Bytes())}); got.Code != 200 {
		t.Fatal(got.Code)
	}
	if got := sendChunk(f, id, 0, body.Bytes()); got.Code != 204 {
		t.Fatal(got.Code)
	}
	if got := f.request("POST", api+"/complete", testToken, nil); got.Code != 413 {
		t.Fatal("decoded limit not enforced", got.Code)
	}
}

func TestUploadCheckpointsAreBoundedAndCleanedWithoutChangingShareRetention(t *testing.T) {
	f := setup(t)
	manifest := map[string]any{"size": 1, "sha256": digest([]byte("x"))}
	for range maxPendingUploads {
		id := RandomToken()
		if got := f.request("PUT", "/api/v1/uploads/"+id, testToken, manifest); got.Code != 200 {
			t.Fatal(got.Code)
		}
		if got := sendChunk(f, id, 0, []byte("x")); got.Code != 204 {
			t.Fatal(got.Code)
		}
	}
	if got := f.request("PUT", "/api/v1/uploads/"+RandomToken(), testToken, manifest); got.Code != 429 {
		t.Fatal("unbounded pending uploads", got.Code)
	}
	share := f.create(t)
	f.now = f.now.Add(24 * time.Hour)
	if _, err := f.store.Purge(t.Context()); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := f.store.db.QueryRow("SELECT count(*) FROM upload_chunks").Scan(&count); err != nil || count != 0 {
		t.Fatal("abandoned chunks remain", count, err)
	}
	if got := f.request("GET", "/s/"+share.ID, "", nil); got.Code != 200 {
		t.Fatal("upload cleanup deleted a live share")
	}
	if got := f.request("PUT", "/api/v1/uploads/"+RandomToken(), testToken, manifest); got.Code != 200 {
		t.Fatal("upload capacity not recovered", got.Code)
	}
}

func sendChunk(f *fixture, id string, index int, body []byte) *httptest.ResponseRecorder {
	r := httptest.NewRequest("PUT", fmt.Sprintf("/api/v1/uploads/%s/chunks/%d", id, index), bytes.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+testToken)
	r.Header.Set("X-Content-SHA256", digest(body))
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	return w
}

func TestResumableUploadPublishesOnlyAfterVerifiedCompletion(t *testing.T) {
	f := setup(t)
	id := RandomToken()
	snapshot := example()
	attachment, original := testImage(t)
	snapshot.Entries[1].Images = []Image{attachment}
	var body bytes.Buffer
	packed := gzip.NewWriter(&body)
	if err := json.NewEncoder(packed).Encode(snapshot); err != nil {
		t.Fatal(err)
	}
	if err := packed.Close(); err != nil {
		t.Fatal(err)
	}
	manifest := map[string]any{"size": body.Len(), "sha256": digest(body.Bytes())}
	path := "/api/v1/uploads/" + id
	if got := f.request("PUT", path, "", manifest); got.Code != 401 {
		t.Fatal(got.Code)
	}
	if got := f.request("PUT", path, testToken, manifest); got.Code != 200 {
		t.Fatal(got.Code, got.Body.String())
	}
	if got := f.request("POST", path+"/complete", testToken, nil); got.Code != 409 {
		t.Fatal("incomplete upload published", got.Code)
	}
	if got := sendChunk(f, id, 0, body.Bytes()); got.Code != 204 {
		t.Fatal(got.Code, got.Body.String())
	}
	if got := sendChunk(f, id, 0, body.Bytes()); got.Code != 204 {
		t.Fatal("chunk retry failed", got.Code)
	}
	changed := bytes.Clone(body.Bytes())
	changed[0] ^= 1
	if got := sendChunk(f, id, 0, changed); got.Code != 409 {
		t.Fatal("chunk overwritten", got.Code)
	}
	if got := f.request("GET", "/s/"+id, "", nil); got.Code != 404 {
		t.Fatal("partial share became public")
	}
	status := f.request("PUT", path, testToken, manifest)
	var resumed struct {
		Received []int `json:"received"`
	}
	if err := json.Unmarshal(status.Body.Bytes(), &resumed); err != nil {
		t.Fatal(err)
	}
	if len(resumed.Received) != 1 || resumed.Received[0] != 0 {
		t.Fatal("missing checkpoint", status.Body.String())
	}
	first := f.request("POST", path+"/complete", testToken, nil)
	if first.Code != 201 {
		t.Fatal(first.Code, first.Body.String())
	}
	retry := f.request("POST", path+"/complete", testToken, nil)
	if retry.Code != 201 || retry.Body.String() != first.Body.String() {
		t.Fatal("completion retry changed share")
	}
	if got := f.request("GET", "/s/"+id+"/images/1/0", "", nil); got.Code != 200 || !bytes.Equal(got.Body.Bytes(), original) {
		t.Fatal("image changed")
	}
	var chunks int
	if err := f.store.db.QueryRow("SELECT count(*) FROM upload_chunks").Scan(&chunks); err != nil || chunks != 0 {
		t.Fatal("completed chunks retained", chunks, err)
	}
	manifest["sha256"] = digest(changed)
	if got := f.request("PUT", path, testToken, manifest); got.Code != 409 {
		t.Fatal("manifest changed", got.Code)
	}
}
