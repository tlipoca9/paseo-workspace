package share

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"html/template"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
)

//go:embed web/*
var assets embed.FS

type Server struct {
	store     *Store
	publicURL string
	tokenHash [32]byte
	version   string
	page      *template.Template
}

func NewServer(store *Store, publicURL, token, version string) (*Server, error) {
	u, err := url.Parse(publicURL)
	if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return nil, errors.New("public-url must be an HTTP(S) origin without a path, credentials, query, or fragment")
	}
	if len(token) < 24 || strings.ContainsAny(token, " \t\r\n") {
		return nil, errors.New("management token must contain at least 24 non-whitespace characters")
	}
	page, err := template.New("conversation.html").ParseFS(assets, "web/conversation.html")
	if err != nil {
		return nil, err
	}
	return &Server{store: store, publicURL: strings.TrimRight(publicURL, "/"),
		tokenHash: sha256.Sum256([]byte(token)), version: version, page: page}, nil
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.Handle("GET /api/v1/status", s.auth(http.HandlerFunc(s.status)))
	mux.Handle("POST /api/v1/shares", s.auth(http.HandlerFunc(s.create)))
	mux.Handle("PUT /api/v1/shares/{id}", s.auth(http.HandlerFunc(s.create)))
	mux.Handle("PUT /api/v1/uploads/{id}", s.auth(http.HandlerFunc(s.beginUpload)))
	mux.Handle("PUT /api/v1/uploads/{id}/chunks/{index}", s.auth(http.HandlerFunc(s.putChunk)))
	mux.Handle("POST /api/v1/uploads/{id}/complete", s.auth(http.HandlerFunc(s.completeUpload)))
	mux.Handle("GET /api/v1/shares", s.auth(http.HandlerFunc(s.list)))
	mux.Handle("DELETE /api/v1/shares/{id}", s.auth(http.HandlerFunc(s.remove)))
	mux.HandleFunc("GET /s/{id}", s.view)
	mux.HandleFunc("GET /s/{id}/images/{entry}/{image}", s.image)
	static, _ := fs.Sub(assets, "web")
	for _, name := range []string{"reader.css", "reader.js"} {
		mux.Handle("GET /assets/"+name, http.StripPrefix("/assets/", http.FileServerFS(static)))
	}
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		s.render(w, http.StatusOK, pageData{Title: "Paseo Conversation Share", Message: "打开分享链接，即可查看会话记录"})
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Robots-Tag", "noindex, nofollow, noarchive")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
		mux.ServeHTTP(w, r)
	})
}

func (s *Server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		provided, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		hash := sha256.Sum256([]byte(provided))
		if !ok || subtle.ConstantTimeCompare(hash[:], s.tokenHash[:]) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeError(w, http.StatusUnauthorized, "invalid management token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) status(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"service": "paseo-conversation-share",
		"apiVersion": 1, "version": s.version, "idleRetentionSeconds": s.store.retention.Seconds()})
}

func (s *Server) create(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if r.Method == http.MethodPut && !shareIDPattern.MatchString(id) {
		writeError(w, http.StatusBadRequest, "share id must contain 43 URL-safe characters")
		return
	}
	if media, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";"); strings.TrimSpace(media) != "application/json" {
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, MaxBodyBytes)
	switch r.Header.Get("Content-Encoding") {
	case "", "identity":
	case "gzip":
		decoded, err := gzip.NewReader(r.Body)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid gzip body")
			return
		}
		defer decoded.Close()
		r.Body = http.MaxBytesReader(w, decoded, MaxBodyBytes)
	default:
		writeError(w, http.StatusUnsupportedMediaType, "unsupported Content-Encoding")
		return
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	var snapshot Snapshot
	err := decoder.Decode(&snapshot)
	if err == nil {
		var extra any
		if tail := decoder.Decode(&extra); !errors.Is(tail, io.EOF) {
			err = tail
			if err == nil {
				err = errors.New("expected one JSON document")
			}
		}
	}
	if err != nil {
		if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
			writeError(w, http.StatusRequestEntityTooLarge, "snapshot exceeds 32 MiB")
		} else {
			writeError(w, http.StatusBadRequest, "invalid snapshot JSON")
		}
		return
	}
	if err := snapshot.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if id == "" {
		id = RandomToken()
	}
	result, err := s.store.CreateWithID(r.Context(), snapshot, id)
	if errors.Is(err, ErrShareConflict) {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if err != nil {
		serverError(w, err)
		return
	}
	result.URL = s.publicURL + "/s/" + result.ID
	writeJSON(w, http.StatusCreated, result)
}

var shareIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func (s *Server) list(w http.ResponseWriter, r *http.Request) {
	offset := 0
	if value := r.URL.Query().Get("offset"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 0 || parsed > 1000000 {
			writeError(w, http.StatusBadRequest, "invalid offset")
			return
		}
		offset = parsed
	}
	items, err := s.store.List(r.Context(), 51, offset)
	if err != nil {
		serverError(w, err)
		return
	}
	var next *int
	if len(items) > 50 {
		items = items[:50]
		next = new(offset + 50)
	}
	for i := range items {
		items[i].URL = s.publicURL + "/s/" + items[i].ID
	}
	writeJSON(w, http.StatusOK, struct {
		Shares     []Summary `json:"shares"`
		NextOffset *int      `json:"nextOffset"`
	}{items, next})
}

func (s *Server) remove(w http.ResponseWriter, r *http.Request) {
	if err := s.store.Delete(r.Context(), r.PathValue("id")); err != nil {
		serverError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

type renderedEntry struct {
	Entry
	HTML        template.HTML
	Label       string
	StatusLabel string
	Preview     string
	Number      int
}

type pageData struct {
	Title   string
	Message string
	Record  Record
	Entries []renderedEntry
}

func (s *Server) view(w http.ResponseWriter, r *http.Request) {
	record, err := s.store.Read(r.Context(), r.PathValue("id"), r.Method == http.MethodGet)
	if errors.Is(err, sql.ErrNoRows) {
		s.render(w, http.StatusNotFound, pageData{Title: "分享不可用", Message: "链接已移除，或分享不存在"})
		return
	}
	if err != nil {
		serverError(w, err)
		return
	}
	if r.Method == http.MethodHead {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		return
	}
	data := pageData{Title: record.Title, Record: record}
	markdown := goldmark.New(goldmark.WithExtensions(extension.GFM))
	for index, item := range record.Snapshot.Entries {
		entry := renderedEntry{Entry: item, Number: index + 1}
		entry.Label = map[string]string{"user": "用户", "assistant": "助手", "tool": "工具", "reasoning": "思考", "note": "记录"}[item.Kind]
		entry.StatusLabel = map[string]string{"completed": "已完成", "failed": "失败", "running": "执行中", "pending": "等待中"}[item.Status]
		if entry.StatusLabel == "" {
			entry.StatusLabel = item.Status
		}
		if item.Kind == "tool" {
			for line := range strings.SplitSeq(item.Input, "\n") {
				line = strings.TrimSpace(line)
				if line == "" || strings.HasPrefix(line, "cwd: ") {
					continue
				}
				if !strings.HasPrefix(line, "{") && !strings.HasPrefix(line, "[") {
					preview := []rune(line)
					entry.Preview = string(preview[:min(len(preview), 200)])
				}
				break
			}
		}
		if item.Kind == "assistant" || item.Kind == "reasoning" || item.Kind == "note" || len(item.Images) > 0 {
			var html bytes.Buffer
			source := []byte(item.Text)
			document := markdown.Parser().Parse(text.NewReader(source))
			resolveImages(document, item.Images, "/s/"+record.ID+"/images/"+strconv.Itoa(index)+"/")
			if err := markdown.Renderer().Render(&html, source, document); err != nil {
				serverError(w, err)
				return
			}
			// Goldmark's default renderer excludes raw HTML and unsafe link destinations.
			entry.HTML = template.HTML(html.String())
		}
		data.Entries = append(data.Entries, entry)
	}
	s.render(w, http.StatusOK, data)
}

func (s *Server) render(w http.ResponseWriter, status int, data pageData) {
	var output bytes.Buffer
	if err := s.page.Execute(&output, data); err != nil {
		serverError(w, err)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = output.WriteTo(w)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func serverError(w http.ResponseWriter, err error) {
	slog.Error("share request failed", "error", fmt.Sprint(err))
	writeError(w, http.StatusInternalServerError, "share service could not complete this request")
}
