package chat

import (
	"errors"
	"net/http"

	"github.com/raufimusaddiq/antares/internal/nouride"
)

const maxMemoryBody = 34 << 10

// getMemory answers GET /api/me/memory: what the assistant remembers in the caller's own workspace (#248).
func (s *Service) getMemory(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	m, err := s.hx.Memory(r.Context(), b)
	if err != nil {
		upstreamError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

// putMemory answers PUT /api/me/memory: updates the caller's assistant MEMORY.md.
func (s *Service) putMemory(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	var body struct {
		Content *string `json:"content"`
	}
	if !decodeMax(w, r, &body, maxMemoryBody) {
		return
	}
	if body.Content == nil || len(*body.Content) > 32<<10 {
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "Memory content is missing or too large")
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	if err := s.hx.SaveMemory(r.Context(), b, *body.Content); err != nil {
		upstreamError(w, err)
		return
	}
	m, err := s.hx.Memory(r.Context(), b)
	if err != nil {
		upstreamError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

// deleteMemoryEpisode answers DELETE /api/me/memory/episodes/{episodeId}.
func (s *Service) deleteMemoryEpisode(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	epID := r.PathValue("episodeId")
	if !nouride.ValidID(epID) {
		notFound(w)
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	err = s.hx.DeleteMemoryEpisode(r.Context(), b, epID)
	if errors.Is(err, nouride.ErrNotFound) {
		notFound(w)
		return
	}
	if err != nil {
		upstreamError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
}

// toggleSkill answers POST /api/me/skills/{skillName}: enables or disables a skill for the caller's assistant.
func (s *Service) toggleSkill(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	name := r.PathValue("skillName")
	if !nouride.ValidSkillName(name) {
		notFound(w)
		return
	}
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if !decode(w, r, &body) {
		return
	}
	if body.Enabled == nil {
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "enabled must be a boolean")
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	err = s.hx.SetSkillEnabled(r.Context(), b, name, *body.Enabled)
	if errors.Is(err, nouride.ErrNotFound) {
		notFound(w)
		return
	}
	if err != nil {
		upstreamError(w, err)
		return
	}
	s.capsMu.Lock()
	delete(s.caps, b.Profile)
	s.capsMu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"name": name, "enabled": *body.Enabled})
}
