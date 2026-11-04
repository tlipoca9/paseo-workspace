package share

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testToken = "test-management-token-32-characters"

type fixture struct {
	store   *Store
	handler http.Handler
	now     time.Time
}

func setup(t *testing.T) *fixture {
	t.Helper()
	store, err := OpenStore(filepath.Join(t.TempDir(), "shares.db"), 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	f := &fixture{store: store, now: time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)}
	store.now = func() time.Time { return f.now }
	server, err := NewServer(store, "https://share.example.com", testToken, "test")
	if err != nil {
		t.Fatal(err)
	}
	f.handler = server.Handler()
	return f
}

func (f *fixture) request(method, path, token string, data any) *httptest.ResponseRecorder {
	var body []byte
	if data != nil {
		body, _ = json.Marshal(data)
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	return w
}

func example() Snapshot {
	return Snapshot{SchemaVersion: 1, Title: "部署验证", Provider: "codex", Entries: []Entry{
		{ID: "1", Kind: "user", Text: "检查服务的部署结果"},
		{ID: "2", Kind: "assistant", Text: "部署完成。\n\n```go\nfmt.Println(\"ready\")\n```"},
		{ID: "3", Kind: "tool", Name: "shell", Status: "completed", Input: "go test ./...", Output: "ok example/server\nexit code: 0"},
		{ID: "4", Kind: "reasoning", Text: "先检查 **服务状态**，再验证分享链接。"},
	}}
}

func (f *fixture) create(t *testing.T) Summary {
	t.Helper()
	w := f.request("POST", "/api/v1/shares", testToken, example())
	if w.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	var result Summary
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestShareLifecycleAndRendering(t *testing.T) {
	f := setup(t)
	first, second := f.create(t), f.create(t)
	if first.ID == second.ID || !strings.HasPrefix(first.URL, "https://share.example.com/s/") {
		t.Fatal("shares must receive independent public URLs")
	}
	page := f.request("GET", "/s/"+first.ID, "", nil)
	if page.Code != 200 {
		t.Fatalf("read: %d %s", page.Code, page.Body.String())
	}
	for _, expected := range []string{"部署验证", "language-go", "go test ./...", "ok example/server", "details class=\"tool\"", "已完成", "details class=\"reasoning\"", "<strong>服务状态</strong>"} {
		if !strings.Contains(page.Body.String(), expected) {
			t.Errorf("page missing %q", expected)
		}
	}
	if page.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("revocable pages must not be cached")
	}
	if result := f.request("DELETE", "/api/v1/shares/"+first.ID, testToken, nil); result.Code != 204 {
		t.Fatal(result.Body.String())
	}
	if f.request("GET", "/s/"+first.ID, "", nil).Code != 404 {
		t.Fatal("deleted share remains accessible")
	}
	if f.request("GET", "/s/"+second.ID, "", nil).Code != 200 {
		t.Fatal("deleting one share affected another")
	}
}

func TestInactivityUsesLastPageVisit(t *testing.T) {
	f := setup(t)
	visited, untouched := f.create(t), f.create(t)
	f.now = f.now.Add(6 * 24 * time.Hour)
	if f.request("GET", "/s/"+visited.ID, "", nil).Code != 200 {
		t.Fatal("active share unavailable")
	}
	if f.request("HEAD", "/s/"+untouched.ID, "", nil).Code != 200 {
		t.Fatal("HEAD failed")
	}
	for _, path := range []string{"/api/v1/shares", "/api/v1/status", "/assets/reader.js", "/assets/reader.css"} {
		if f.request("GET", path, testToken, nil).Code != 200 {
			t.Fatalf("request failed: %s", path)
		}
	}
	f.now = f.now.Add(24 * time.Hour)
	if f.request("GET", "/s/"+untouched.ID, "", nil).Code != 404 {
		t.Fatal("exactly seven idle days must reject access before cleanup")
	}
	items, err := f.store.List(t.Context(), 50, 0)
	if err != nil || len(items) != 1 || items[0].ID != visited.ID {
		t.Fatalf("expired shares must leave management list: %v %v", items, err)
	}
	count, err := f.store.Purge(t.Context())
	if err != nil || count != 1 {
		t.Fatalf("purge: %d %v", count, err)
	}
	f.now = f.now.Add(6 * 24 * time.Hour)
	if f.request("GET", "/s/"+visited.ID, "", nil).Code != 404 {
		t.Fatal("idle period must start at last visit")
	}
	if count, err := f.store.Purge(t.Context()); err != nil || count != 1 {
		t.Fatalf("second purge: %d %v", count, err)
	}
}

func TestManagementAuthentication(t *testing.T) {
	f := setup(t)
	for _, token := range []string{"", "wrong", "Bearer " + testToken} {
		for _, route := range [][2]string{{"GET", "/api/v1/status"}, {"GET", "/api/v1/shares"}, {"POST", "/api/v1/shares"}, {"DELETE", "/api/v1/shares/anything"}} {
			if response := f.request(route[0], route[1], token, example()); response.Code != 401 {
				t.Errorf("unauthenticated %v: %d", route, response.Code)
			}
		}
	}
	f.now = f.now.AddDate(10, 0, 0)
	if f.request("GET", "/api/v1/status", testToken, nil).Code != 200 {
		t.Fatal("management token must not expire")
	}
}

func TestSnapshotValidationAndEscaping(t *testing.T) {
	f := setup(t)
	for _, snapshot := range []Snapshot{{}, {SchemaVersion: 2, Title: "x", Entries: example().Entries}, {SchemaVersion: 1, Title: "x", Entries: []Entry{{ID: "1", Kind: "unknown"}}}, {SchemaVersion: 1, Title: "x", Entries: []Entry{{ID: "1", Kind: "user"}, {ID: "1", Kind: "tool"}}}} {
		if result := f.request("POST", "/api/v1/shares", testToken, snapshot); result.Code != 400 {
			t.Fatalf("invalid snapshot accepted: %s", result.Body.String())
		}
	}
	snapshot := example()
	snapshot.Title = "<script>alert(1)</script>"
	snapshot.Entries[0].Text = "<img src=x onerror=alert(1)>"
	snapshot.Entries[1].Text = "<script>alert(2)</script>\n\n[bad](javascript:alert(3))"
	snapshot.Entries[2].Output = "</code><script>alert(4)</script>"
	snapshot.Entries[2].Input = "<img src=x onerror=alert(5)>"
	snapshot.Entries[2].Status = "<script>alert(6)</script>"
	snapshot.Entries[3].Text = "<script>alert(7)</script>\n\n[bad](javascript:alert(8))"
	result := f.request("POST", "/api/v1/shares", testToken, snapshot)
	var summary Summary
	if err := json.Unmarshal(result.Body.Bytes(), &summary); err != nil {
		t.Fatal(err)
	}
	page := f.request("GET", "/s/"+summary.ID, "", nil)
	for _, forbidden := range []string{"<script>alert", "<img src=x", "href=\"javascript:"} {
		if strings.Contains(page.Body.String(), forbidden) {
			t.Fatalf("unsafe HTML: %s", forbidden)
		}
	}
	if !strings.Contains(page.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatal("missing CSP")
	}
	snapshot.Entries[0].Text = strings.Repeat("x", MaxBodyBytes)
	if f.request("POST", "/api/v1/shares", testToken, snapshot).Code != 413 {
		t.Fatal("oversized snapshot must fail")
	}
}

func TestPersistenceAcrossRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shares.db")
	start := time.Now().UTC().Truncate(time.Millisecond)
	store, err := OpenStore(path, 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	store.now = func() time.Time { return start }
	summary, err := store.Create(t.Context(), example())
	if err != nil {
		t.Fatal(err)
	}
	visitTime := start.Add(6 * 24 * time.Hour)
	store.now = func() time.Time { return visitTime }
	if _, err := store.Read(t.Context(), summary.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = OpenStore(path, 7*24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	store.now = func() time.Time { return start.Add(8 * 24 * time.Hour) }
	record, err := store.Read(t.Context(), summary.ID, false)
	if err != nil || !record.LastAccessedAt.Equal(visitTime) {
		t.Fatalf("restart lost last visit: %+v %v", record, err)
	}
}
