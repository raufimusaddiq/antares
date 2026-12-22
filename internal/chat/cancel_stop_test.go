package chat

import (
	"strings"
	"testing"

	"github.com/raufimusaddiq/antares/internal/store"
)

func TestCancelStoppedZeroOnFinishedRunShowsTheFinishedReply(t *testing.T) {
	a := newApp(t)
	u := a.user("alice")
	chat := u.newChat()
	run := u.send(chat, "long task")
	_, fr := a.hx.runWithInput(t, "long task")
	s := u.open(run, "")
	recv(t, fr.opens, "upstream stream")
	u.enqueue(chat, "next")
	a.hx.setStatus(fr, "completed", "finished answer")
	a.hx.mu.Lock()
	a.hx.stopAnswer = `{"stopped":0}`
	a.hx.mu.Unlock()

	w := u.do("POST", "/api/runs/"+run+"/cancel", nil, nil)
	if w.Code != 200 {
		t.Fatalf("cancel: %d %s", w.Code, w.Body.String())
	}
	v := decodeBody[struct {
		Status          string
		UpstreamStopped bool
	}](t, w)
	if v.Status != store.RunCompleted || !v.UpstreamStopped {
		t.Fatalf("cancel answer: %s", w.Body.String())
	}
	s.waitFor(t, "run.completed")
	if s.has("run.cancelled") {
		t.Fatalf("a completed run was reported as %v", s.names())
	}
	last := s.events()[len(s.events())-1]
	if !strings.Contains(last.Data, "finished answer") || !strings.Contains(last.Data, `"status":"COMPLETED"`) {
		t.Fatalf("completed payload: %s", last.Data)
	}
	if st := u.runStatus(run); st != store.RunCompleted {
		t.Fatalf("stored status = %s", st)
	}
	// The owner pressed Stop, so the next queued message waits even though this reply had finished.
	if q := u.queue(chat); q.Paused != store.RunCancelled || len(q.Items) != 1 {
		t.Fatalf("queue after the stop: %+v", q)
	}
}

func TestCancelStoppedZeroWhileStillRunningSaysItWasNotStopped(t *testing.T) {
	a := newApp(t)
	u := a.user("alice")
	chat := u.newChat()
	run := u.send(chat, "long task")
	_, fr := a.hx.runWithInput(t, "long task")
	s := u.open(run, "")
	recv(t, fr.opens, "upstream stream")
	a.hx.mu.Lock()
	a.hx.stopAnswer = `{"stopped":0}`
	a.hx.mu.Unlock()

	w := u.do("POST", "/api/runs/"+run+"/cancel", nil, nil)
	if w.Code != 200 {
		t.Fatalf("cancel: %d %s", w.Code, w.Body.String())
	}
	v := decodeBody[struct {
		Status          string
		UpstreamStopped bool
	}](t, w)
	if v.Status != store.RunCancelled || v.UpstreamStopped {
		t.Fatalf("cancel answer: %s", w.Body.String())
	}
	s.waitFor(t, "run.cancelled")
	if s.has("run.completed") {
		t.Fatalf("a still-running run was reported as completed: %v", s.names())
	}
	if st := u.runStatus(run); st != store.RunCancelled {
		t.Fatalf("stored status = %s", st)
	}
}
