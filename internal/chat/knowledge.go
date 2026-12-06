package chat

import (
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/raufimusaddiq/antares/internal/nouride"
)

const (
	maxKnowledgeTextBody = 540 << 10
	maxKnowledgeUpload   = 10 << 20
)

func (s *Service) listKnowledge(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	cols, err := s.hx.ListKnowledge(r.Context(), b)
	if err != nil {
		upstreamError(w, err)
		return
	}
	if cols == nil {
		cols = []nouride.KnowledgeCollection{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"collections": cols})
}

func (s *Service) createKnowledge(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	var body struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if !decode(w, r, &body) {
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	col, err := s.hx.CreateKnowledge(r.Context(), b, body.Name, body.Description)
	if errors.Is(err, nouride.ErrKnowledgeBadInput) {
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "Collection name is required")
		return
	}
	if err != nil {
		upstreamError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, col)
}

func (s *Service) deleteKnowledge(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	colID := r.PathValue("collectionId")
	if !nouride.ValidID(colID) {
		notFound(w)
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	err = s.hx.DeleteKnowledge(r.Context(), b, colID)
	if errors.Is(err, nouride.ErrKnowledgeNotFound) {
		notFound(w)
		return
	}
	if err != nil {
		upstreamError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

func (s *Service) listKnowledgeDocs(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	colID := r.PathValue("collectionId")
	if !nouride.ValidID(colID) {
		notFound(w)
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	docs, err := s.hx.ListKnowledgeDocs(r.Context(), b, colID)
	if errors.Is(err, nouride.ErrKnowledgeNotFound) {
		notFound(w)
		return
	}
	if err != nil {
		upstreamError(w, err)
		return
	}
	if docs == nil {
		docs = []nouride.KnowledgeDocument{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"documents": docs})
}

func (s *Service) addKnowledgeDoc(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	colID := r.PathValue("collectionId")
	if !nouride.ValidID(colID) {
		notFound(w)
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}

	ct := r.Header.Get("Content-Type")
	var saved []nouride.KnowledgeSaved
	if strings.HasPrefix(ct, "multipart/form-data") {
		r.Body = http.MaxBytesReader(w, r.Body, maxKnowledgeUpload+64<<10)
		if err := r.ParseMultipartForm(maxKnowledgeUpload); err != nil {
			apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "File upload is invalid or too large")
			return
		}
		defer func() {
			if r.MultipartForm != nil {
				_ = r.MultipartForm.RemoveAll()
			}
		}()
		file, hdr, err := r.FormFile("file")
		if err != nil {
			apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "Missing file field")
			return
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, maxKnowledgeUpload+1))
		if err != nil || len(data) == 0 || len(data) > maxKnowledgeUpload {
			apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "File is empty or exceeds size limit")
			return
		}
		saved, err = s.hx.AddKnowledgeFile(r.Context(), b, colID, hdr.Filename, data)
		if err != nil {
			handleKnowledgeErr(w, err)
			return
		}
	} else {
		var body struct {
			Name string `json:"name"`
			Text string `json:"text"`
		}
		if !decodeMax(w, r, &body, maxKnowledgeTextBody) {
			return
		}
		saved, err = s.hx.AddKnowledgeText(r.Context(), b, colID, body.Name, body.Text)
		if err != nil {
			handleKnowledgeErr(w, err)
			return
		}
	}
	if saved == nil {
		saved = []nouride.KnowledgeSaved{}
	}
	writeJSON(w, http.StatusCreated, map[string]any{"saved": saved})
}

func (s *Service) deleteKnowledgeDoc(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	colID := r.PathValue("collectionId")
	if !nouride.ValidID(colID) {
		notFound(w)
		return
	}
	docPath := r.URL.Query().Get("path")
	if !nouride.ValidDocPath(docPath) {
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid document path")
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	err = s.hx.DeleteKnowledgeDoc(r.Context(), b, colID, docPath)
	if err != nil {
		handleKnowledgeErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

func (s *Service) searchKnowledge(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	colID := strings.TrimSpace(r.URL.Query().Get("collection"))
	if q == "" || len(q) > 300 || (colID != "" && !nouride.ValidID(colID)) {
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "Search query is invalid")
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	hits, err := s.hx.SearchKnowledge(r.Context(), b, q, colID)
	if err != nil {
		handleKnowledgeErr(w, err)
		return
	}
	if hits == nil {
		hits = []nouride.KnowledgeHit{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"hits": hits})
}

func handleKnowledgeErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, nouride.ErrKnowledgeNotFound):
		notFound(w)
	case errors.Is(err, nouride.ErrKnowledgeBadInput):
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid knowledge request")
	default:
		upstreamError(w, err)
	}
}
