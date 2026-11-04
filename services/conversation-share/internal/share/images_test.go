package share

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testImage(t *testing.T) (Image, []byte) {
	t.Helper()
	pixels := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	pixels.Set(0, 0, color.NRGBA{R: 255, A: 255})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, pixels); err != nil {
		t.Fatal(err)
	}
	return Image{MIMEType: "image/png", Data: base64.StdEncoding.EncodeToString(encoded.Bytes())}, encoded.Bytes()
}

func TestImageUploadRenderingAndLifetime(t *testing.T) {
	f := setup(t)
	attachment, original := testImage(t)
	snapshot := example()
	snapshot.Entries[0].Text = "User image\n\n![attached](paseo-share-image:0)"
	snapshot.Entries[0].Images = []Image{attachment}
	snapshot.Entries[1].Text = "Before\n\n![tool screenshot](paseo-share-image:0)\n\nAfter"
	snapshot.Entries[1].Images = []Image{attachment}
	w := f.request("POST", "/api/v1/shares", testToken, snapshot)
	if w.Code != http.StatusCreated {
		t.Fatal(w.Body.String())
	}
	var summary Summary
	if err := json.Unmarshal(w.Body.Bytes(), &summary); err != nil {
		t.Fatal(err)
	}
	path := "/s/" + summary.ID
	page := f.request("GET", path, "", nil).Body.String()
	for _, want := range []string{`src="` + path + `/images/0/0"`, `src="` + path + `/images/1/0"`, "Before", "After"} {
		if !strings.Contains(page, want) {
			t.Fatalf("page missing %q", want)
		}
	}
	if strings.Contains(page, attachment.Data) || strings.Contains(page, "paseo-share-image:") {
		t.Fatal("page must load images from the share server")
	}
	f.now = f.now.Add(6 * 24 * time.Hour)
	response := f.request("GET", path+"/images/1/0", "", nil)
	if response.Code != 200 || response.Header().Get("Content-Type") != "image/png" || !bytes.Equal(response.Body.Bytes(), original) {
		t.Fatal("image bytes did not survive upload")
	}
	if response.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("images must follow revocation")
	}
	for _, invalid := range []string{"-1/0", "1/4", "50/0", "a/0"} {
		if f.request("GET", path+"/images/"+invalid, "", nil).Code != 404 {
			t.Fatal("invalid image index accepted")
		}
	}
	head := f.request("HEAD", path+"/images/0/0", "", nil)
	if head.Code != 200 || head.Body.Len() != 0 {
		t.Fatal("image HEAD must not return a body")
	}
	f.now = f.now.Add(24 * time.Hour)
	if f.request("GET", path+"/images/1/0", "", nil).Code != 404 {
		t.Fatal("image requests extended share retention")
	}
	if _, err := f.store.Purge(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func TestImagesPersistAndAreDeletedWithShare(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shares.db")
	store, err := OpenStore(path, 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	attachment, _ := testImage(t)
	snapshot := example()
	snapshot.Entries[1].Images = []Image{attachment}
	summary, err := store.Create(t.Context(), snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = OpenStore(path, 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	record, err := store.Read(t.Context(), summary.ID, false)
	if err != nil || record.Snapshot.Entries[1].Images[0] != attachment {
		t.Fatal("persisted image changed", err)
	}
	server, err := NewServer(store, "https://share.example.com", testToken, "test")
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{store: store, handler: server.Handler()}
	f.request("DELETE", "/api/v1/shares/"+summary.ID, testToken, nil)
	if f.request("GET", "/s/"+summary.ID+"/images/1/0", "", nil).Code != 404 {
		t.Fatal("deleted image remains public")
	}
}

func TestRejectUnsafeOrInvalidImageUploads(t *testing.T) {
	f := setup(t)
	valid, _ := testImage(t)
	for _, attachment := range []Image{
		{MIMEType: "image/svg+xml", Data: base64.StdEncoding.EncodeToString([]byte("<svg onload=alert(1)>"))},
		{MIMEType: "image/png", Data: base64.StdEncoding.EncodeToString([]byte("<html>"))},
		{MIMEType: "image/jpeg", Data: valid.Data},
		{MIMEType: "image/png", Data: "%%%"},
		{MIMEType: "image/png", Data: strings.Repeat("A", base64.StdEncoding.EncodedLen(MaxImageBytes)+4)},
	} {
		snapshot := example()
		snapshot.Entries[1].Images = []Image{attachment}
		if got := f.request("POST", "/api/v1/shares", testToken, snapshot); got.Code != http.StatusBadRequest {
			t.Fatalf("invalid image accepted: %d", got.Code)
		}
	}
}
