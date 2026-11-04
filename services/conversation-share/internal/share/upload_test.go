package share

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func compressedUpload(t *testing.T, f *fixture, id string, snapshot Snapshot) *httptest.ResponseRecorder {
	t.Helper()
	var packed bytes.Buffer
	zip := gzip.NewWriter(&packed)
	if err := json.NewEncoder(zip).Encode(snapshot); err != nil {
		t.Fatal(err)
	}
	if err := zip.Close(); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("PUT", "/api/v1/shares/"+id, &packed)
	r.Header.Set("Authorization", "Bearer "+testToken)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Content-Encoding", "gzip")
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	return w
}

func TestCompressedUploadRetriesPreserveOneImmutableShare(t *testing.T) {
	f := setup(t)
	id := RandomToken()
	snapshot := example()
	attachment, bytes := testImage(t)
	snapshot.Entries[1].Images = []Image{attachment}
	first := compressedUpload(t, f, id, snapshot)
	if first.Code != http.StatusCreated {
		t.Fatalf("upload: %d %s", first.Code, first.Body.String())
	}
	f.now = f.now.Add(time.Hour)
	retry := compressedUpload(t, f, id, snapshot)
	if retry.Code != http.StatusCreated || first.Body.String() != retry.Body.String() {
		t.Fatal("retry changed the share", retry.Body.String())
	}
	if got := f.request("GET", "/s/"+id+"/images/1/0", "", nil); got.Code != 200 || got.Body.String() != string(bytes) {
		t.Fatal("compressed image corrupted")
	}
	snapshot.Title = "Different content"
	if got := compressedUpload(t, f, id, snapshot); got.Code != http.StatusConflict {
		t.Fatalf("immutable share overwritten: %d", got.Code)
	}
	f.now = f.now.Add(7 * 24 * time.Hour)
	if got := compressedUpload(t, f, id, example()); got.Code != http.StatusConflict {
		t.Fatal("expired share revived")
	}
}

func TestCompressedUploadBoundsDecodedSize(t *testing.T) {
	f := setup(t)
	snapshot := example()
	snapshot.Entries[0].Text = strings.Repeat("a", MaxBodyBytes+1)
	if got := compressedUpload(t, f, RandomToken(), snapshot); got.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("decoded limit: %d", got.Code)
	}
}
