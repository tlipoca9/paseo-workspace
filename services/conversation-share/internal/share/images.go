package share

import (
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/yuin/goldmark/ast"
)

func imageIndex(source string) (int, bool) {
	index, ok := strings.CutPrefix(source, "paseo-share-image:")
	if !ok {
		return 0, false
	}
	n, err := strconv.Atoi(index)
	return n, err == nil && n >= 0
}

func resolveImages(document ast.Node, images []Image, base string) {
	_ = ast.Walk(document, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		image, ok := node.(*ast.Image)
		if !entering || !ok {
			return ast.WalkContinue, nil
		}
		if index, ok := imageIndex(string(image.Destination)); ok {
			if index < len(images) {
				image.Destination = []byte(base + strconv.Itoa(index))
			} else {
				image.Parent().ReplaceChild(image.Parent(), image, ast.NewString([]byte("图片不存在")))
			}
		}
		return ast.WalkSkipChildren, nil
	})
}

// Image requests share the snapshot's lifetime but never refresh its last visit.
func (s *Server) image(w http.ResponseWriter, r *http.Request) {
	entryIndex, eErr := strconv.Atoi(r.PathValue("entry"))
	imageIndex, iErr := strconv.Atoi(r.PathValue("image"))
	if eErr != nil || iErr != nil || entryIndex < 0 || imageIndex < 0 {
		http.NotFound(w, r)
		return
	}
	image, err := s.store.ReadImage(r.Context(), r.PathValue("id"), entryIndex, imageIndex)
	if errors.Is(err, sql.ErrNoRows) {
		http.NotFound(w, r)
		return
	}
	if err != nil {
		serverError(w, err)
		return
	}
	data, err := image.Decode()
	if err != nil {
		serverError(w, err)
		return
	}
	w.Header().Set("Content-Type", image.MIMEType)
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}
