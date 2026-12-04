package main

import (
	"encoding/json"
	"io"
	"net/http"
	"time"
)

// Server wires the MCP endpoint, healthcheck, and internal Antares management routes.
type Server struct {
	internalToken []byte
	store         *Store
	mcp           *MCPHandler
	revision      string
	mux           *http.ServeMux
}

// NewServer constructs the HTTP handler for media-mcp.
func NewServer(tokenSecret, internalToken []byte, store *Store, kenari *KenariClient, revision string) *Server {
	s := &Server{
		internalToken: internalToken,
		store:         store,
		mcp:           NewMCPHandler(tokenSecret, store, kenari),
		revision:      revision,
		mux:           http.NewServeMux(),
	}
	s.mux.HandleFunc("GET /healthz", s.handleHealth)
	s.mux.Handle("/mcp", s.mcp)
	s.mux.HandleFunc("GET /internal/media/{slug}/{filename}", s.requireInternal(s.handleGetMedia))
	s.mux.HandleFunc("GET /internal/config/models", s.requireInternal(s.handleGetModels))
	s.mux.HandleFunc("PUT /internal/config/models", s.requireInternal(s.handlePutModels))
	s.mux.HandleFunc("DELETE /internal/tenants/{slug}", s.requireInternal(s.handleDeleteTenant))
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) requireInternal(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !VerifyInternalToken(s.internalToken, BearerToken(r)) {
			writeJSONError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, r)
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"revision": s.revision,
	})
}

func (s *Server) handleGetMedia(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	filename := r.PathValue("filename")
	f, st, mt, err := s.store.OpenMedia(slug, filename)
	if err != nil {
		writeJSONError(w, http.StatusNotFound, "media not found")
		return
	}
	defer f.Close()

	h := w.Header()
	h.Set("Content-Type", mt)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "private, no-store")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'")
	http.ServeContent(w, r, "", time.Time{}, f)
	_ = st
}

func (s *Server) handleGetModels(w http.ResponseWriter, _ *http.Request) {
	configured, effective := s.store.Models()
	writeJSON(w, http.StatusOK, map[string]any{
		"imageModel":          configured.ImageModel,
		"videoModel":          configured.VideoModel,
		"effectiveImageModel": effective.ImageModel,
		"effectiveVideoModel": effective.VideoModel,
		"defaultImageModel":   DefaultImageModel,
		"defaultVideoModel":   DefaultVideoModel,
	})
}

func (s *Server) handlePutModels(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var body struct {
		ImageModel *string `json:"imageModel"`
		VideoModel *string `json:"videoModel"`
	}
	if dec.Decode(&body) != nil || dec.Decode(&struct{}{}) != io.EOF || body.ImageModel == nil || body.VideoModel == nil {
		writeJSONError(w, http.StatusBadRequest, "body must be {\"imageModel\": id, \"videoModel\": id}")
		return
	}
	if !ValidModelID(*body.ImageModel) || !ValidModelID(*body.VideoModel) {
		writeJSONError(w, http.StatusBadRequest, "invalid model id")
		return
	}
	if err := s.store.SetModels(ModelsConfig{ImageModel: *body.ImageModel, VideoModel: *body.VideoModel}); err != nil {
		writeJSONError(w, http.StatusInternalServerError, "could not persist model settings")
		return
	}
	s.handleGetModels(w, r)
}

func (s *Server) handleDeleteTenant(w http.ResponseWriter, r *http.Request) {
	slug := r.PathValue("slug")
	if !ValidSlug(slug) {
		writeJSONError(w, http.StatusBadRequest, "invalid tenant slug")
		return
	}
	if err := s.store.DeleteTenant(slug); err != nil {
		writeJSONError(w, http.StatusInternalServerError, "could not remove tenant media")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "slug": slug})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
