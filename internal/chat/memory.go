package chat

import (
	"net/http"
)

// getMemory answers GET /api/me/memory: what the assistant remembers in the caller's own workspace, read only (#248).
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
