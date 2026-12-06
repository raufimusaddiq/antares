package nouride

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const maxSessionNotesBytes = 16 << 10

type NoteTask struct {
	Text string `json:"text"`
	Done bool   `json:"done"`
}

type SessionNotes struct {
	Text  string     `json:"text"`
	Tasks []NoteTask `json:"tasks"`
	Plan  string     `json:"plan,omitempty"`
}

func (c *Client) GetSessionNotes(ctx context.Context, b Binding, sessionID string) (SessionNotes, error) {
	out := SessionNotes{Tasks: []NoteTask{}}
	if !ValidID(sessionID) {
		return out, fail(CodeBackendUnavailable)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	sid := nourideSessionID(sessionID)
	resp, err := c.send(cctx, b, http.MethodGet, "/api/control/sessions/"+url.PathEscape(sid)+"/notes", nil, nil, "")
	if err != nil {
		return out, err
	}
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return out, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return out, statusError(resp.StatusCode)
	}
	var raw struct {
		Text  string     `json:"text"`
		Tasks []NoteTask `json:"tasks"`
		Plan  string     `json:"plan"`
	}
	if err := readJSON(resp, &raw, maxAPIResponse); err != nil {
		return out, err
	}
	out.Text = clip(raw.Text, maxSessionNotesBytes)
	out.Plan = clip(raw.Plan, 4000)
	for _, t := range raw.Tasks {
		if len(out.Tasks) >= 100 {
			break
		}
		out.Tasks = append(out.Tasks, NoteTask{Text: clip(t.Text, 500), Done: t.Done})
	}
	return out, nil
}

func (c *Client) PutSessionNotes(ctx context.Context, b Binding, sessionID, text string) (SessionNotes, error) {
	out := SessionNotes{Tasks: []NoteTask{}}
	if !ValidID(sessionID) || len(text) > maxSessionNotesBytes {
		return out, fail(CodeBackendUnavailable)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	sid := nourideSessionID(sessionID)
	resp, err := c.sendJSON(cctx, b, http.MethodPut, "/api/control/sessions/"+url.PathEscape(sid)+"/notes", map[string]string{
		"text": strings.TrimRight(text, "\r\n"),
	})
	if err != nil {
		return out, err
	}
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return out, ErrSessionGone
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return out, statusError(resp.StatusCode)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	return c.GetSessionNotes(ctx, b, sessionID)
}
