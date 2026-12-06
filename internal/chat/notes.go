package chat

import (
	"errors"
	"net/http"

	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/store"
)

const maxChatNotesBody = 18 << 10

func (s *Service) getChatNotes(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	chatID, ok := pathID(r, "chatId")
	if !ok {
		notFound(w)
		return
	}
	c, err := store.GetChat(r.Context(), s.db, uid, chatID)
	if errors.Is(err, store.ErrNoChat) {
		notFound(w)
		return
	}
	if err != nil {
		internalError(w, "get chat notes", err)
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	notes, err := s.hx.GetSessionNotes(r.Context(), b, c.HermesSessionID)
	if err != nil {
		upstreamError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, notes)
}

func (s *Service) putChatNotes(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	chatID, ok := pathID(r, "chatId")
	if !ok {
		notFound(w)
		return
	}
	c, err := store.GetChat(r.Context(), s.db, uid, chatID)
	if errors.Is(err, store.ErrNoChat) {
		notFound(w)
		return
	}
	if err != nil {
		internalError(w, "put chat notes", err)
		return
	}
	var body struct {
		Text *string `json:"text"`
	}
	if !decodeMax(w, r, &body, maxChatNotesBody) {
		return
	}
	if body.Text == nil || len(*body.Text) > 16<<10 {
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "Notes text is missing or too large")
		return
	}
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	notes, err := s.hx.PutSessionNotes(r.Context(), b, c.HermesSessionID, *body.Text)
	if errors.Is(err, nouride.ErrSessionGone) {
		apiError(w, http.StatusConflict, "SESSION_NOT_STARTED", "Send a message in this chat before saving notes")
		return
	}
	if err != nil {
		upstreamError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, notes)
}
