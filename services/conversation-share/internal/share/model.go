package share

import (
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

const MaxBodyBytes = 32 << 20
const MaxEntries = 10000
const MaxImageBytes = 8 << 20

type Image struct {
	MIMEType string `json:"mimeType"`
	Data     string `json:"data"`
}

func (i Image) Decode() ([]byte, error) {
	if len(i.Data) > base64.StdEncoding.EncodedLen(MaxImageBytes) {
		return nil, errors.New("image exceeds 8 MiB")
	}
	switch i.MIMEType {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
	default:
		return nil, errors.New("unsupported image MIME type")
	}
	data, err := base64.StdEncoding.Strict().DecodeString(i.Data)
	if err != nil || len(data) == 0 || len(data) > MaxImageBytes || http.DetectContentType(data) != i.MIMEType {
		return nil, errors.New("invalid image data or MIME type mismatch")
	}
	return data, nil
}

type Entry struct {
	ID        string  `json:"id"`
	Kind      string  `json:"kind"`
	Text      string  `json:"text,omitempty"`
	Name      string  `json:"name,omitempty"`
	Status    string  `json:"status,omitempty"`
	Input     string  `json:"input,omitempty"`
	Output    string  `json:"output,omitempty"`
	Timestamp string  `json:"timestamp,omitempty"`
	Images    []Image `json:"images,omitempty"`
}

type Snapshot struct {
	SchemaVersion int     `json:"schemaVersion"`
	Title         string  `json:"title"`
	Provider      string  `json:"provider,omitempty"`
	Entries       []Entry `json:"entries"`
}

func (s *Snapshot) Validate() error {
	s.Title = strings.TrimSpace(s.Title)
	if s.SchemaVersion != 1 {
		return errors.New("unsupported snapshot schemaVersion; expected 1")
	}
	if s.Title == "" || utf8.RuneCountInString(s.Title) > 200 {
		return errors.New("title must contain 1–200 characters")
	}
	if len(s.Provider) > 200 || len(s.Entries) == 0 || len(s.Entries) > MaxEntries {
		return errors.New("snapshot must contain 1–10000 entries and a provider of at most 200 bytes")
	}
	ids := make(map[string]bool, len(s.Entries))
	for _, entry := range s.Entries {
		if entry.ID == "" || len(entry.ID) > 200 || ids[entry.ID] {
			return errors.New("entry ids must be unique, nonempty, and at most 200 bytes")
		}
		ids[entry.ID] = true
		switch entry.Kind {
		case "user", "assistant", "tool", "reasoning", "note":
		default:
			return errors.New("unsupported entry kind")
		}
		if len(entry.Name) > 500 || len(entry.Status) > 100 {
			return errors.New("entry name or status is too long")
		}
		if len(entry.Images) > 100 {
			return errors.New("entry must contain at most 100 images")
		}
		for _, image := range entry.Images {
			if _, err := image.Decode(); err != nil {
				return err
			}
		}
		if entry.Timestamp != "" {
			if _, err := time.Parse(time.RFC3339Nano, entry.Timestamp); err != nil {
				return errors.New("entry timestamp must use RFC3339")
			}
		}
	}
	return nil
}

type Summary struct {
	ID             string    `json:"id"`
	Title          string    `json:"title"`
	CreatedAt      time.Time `json:"createdAt"`
	LastAccessedAt time.Time `json:"lastAccessedAt"`
	EntryCount     int       `json:"entryCount"`
	URL            string    `json:"url"`
}

type Record struct {
	Summary
	Snapshot Snapshot
}
