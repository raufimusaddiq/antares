package chat

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/auth"
	"github.com/raufimusaddiq/antares/internal/literouter"
	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/push"
	"github.com/raufimusaddiq/antares/internal/secrets"
	"github.com/raufimusaddiq/antares/internal/server"
	"github.com/raufimusaddiq/antares/internal/store"
	"github.com/raufimusaddiq/antares/internal/webui"
)

const testOrigin = "https://chat.example.test"

// ---- a fake Nouride ---------------------------------------------------------------
//
// Each user gets their own httptest.Server reachable via client.OriginFor(profile),
// enforcing x-nouride-token and speaking Nouride Event Protocol 1.10 and /api/control/*
// routes so tests can prove isolation, streaming, prompts, transcripts, and cron.

type rec struct {
	Profile, Method, Path, Auth, Body string
	Header                            http.Header
}

type fakeRun struct {
	id        string
	chatID    string
	profile   string
	input     string
	provider  string
	model     string
	reasoning string
	tier      string
	files     int
	frames    chan string
	status    string // what GET /api/control/sessions/{id}/live reports
	output    string
	usage     string // raw JSON fields for /live (e.g. `,"inputTokens":10,"outputTokens":5,"model":"m"`)
	stopped   bool
	steers    []string
	opens     chan struct{} // one token per upstream stream subscription
	ended     chan struct{} // one token per upstream stream that ended
	prompts   *fakePrompts  // decisions this run is blocked on (prompts_test.go)
}

type fakeNouride struct {
	t       testing.TB
	mu      sync.Mutex
	servers map[string]*httptest.Server
	origins map[string]string
	keys    map[string]string // profile -> x-nouride-token
	reqs    []rec
	runs    map[string]*fakeRun // nr.<chatID>.<since> -> run
	byChat  map[string]*fakeRun // profile+":"+chatID -> latest run
	msgs    map[string][]map[string]any
	mem     map[string]string // profile -> markdown content returned by /api/control/memory/agents/assistant
	memDoc  map[string]string // profile -> raw /api/control/memory/agents/assistant JSON body
	souls   map[string]string // profile -> latest SOUL.md written
	seq     map[string]int64  // profile -> latest event seq
	n       int

	options  map[string]string // profile -> canned /api/control/providers JSON (or legacy fallback)
	canned   map[string]string // GET path -> JSON body
	cannedBy map[string]map[string]string

	holdDelete chan struct{}     // when set, DELETE /api/control/sessions/ waits for it to close
	sessions   map[string]string // chatID or sessionID -> owning profile

	jobs     map[string]map[string]map[string]any // profile -> job id -> record (jobs_test.go)
	jobsList string                               // when set, the raw body of GET /api/control/cron

	episodes  map[string][]map[string]any            // profile -> episodes
	skills    map[string][]map[string]any            // profile -> agent skills
	knowledge map[string]map[string]fakeKnowledgeCol // profile -> colID -> col
	notes     map[string]map[string]string           // profile -> chatID -> notes text

	failNext   map[string]int // "METHOD prefix" -> status to return once (sticky when negative)
	hang       map[string]bool
	stopAnswer string // raw POST /api/control/stop answer when set; the run state is left as it is
	closed     chan struct{}
	closeOnce  sync.Once
}

func newFakeNouride(t testing.TB) *fakeNouride {
	f := &fakeNouride{
		t:        t,
		servers:  map[string]*httptest.Server{},
		origins:  map[string]string{},
		keys:     map[string]string{},
		runs:     map[string]*fakeRun{},
		byChat:   map[string]*fakeRun{},
		msgs:     map[string][]map[string]any{},
		mem:      map[string]string{},
		memDoc:   map[string]string{},
		souls:    map[string]string{},
		seq:      map[string]int64{},
		options:  map[string]string{},
		canned:   map[string]string{},
		cannedBy: map[string]map[string]string{},
		sessions: map[string]string{},
		failNext: map[string]int{},
		hang:     map[string]bool{},
		closed:   make(chan struct{}),
	}
	t.Cleanup(f.closeAll)
	return f
}

func (f *fakeNouride) ensureProfile(profile, key string) string {
	f.mu.Lock()
	f.keys[profile] = key
	if org, ok := f.origins[profile]; ok {
		f.mu.Unlock()
		return org
	}
	f.mu.Unlock()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.serve(profile, w, r)
	}))

	f.mu.Lock()
	if org, ok := f.origins[profile]; ok {
		f.mu.Unlock()
		srv.Close()
		return org
	}
	f.servers[profile] = srv
	f.origins[profile] = srv.URL
	f.mu.Unlock()
	return srv.URL
}

func (f *fakeNouride) originFor(profile string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.origins[profile]
}

func (f *fakeNouride) closeAll() {
	f.closeOnce.Do(func() { close(f.closed) })
	f.mu.Lock()
	servers := make([]*httptest.Server, 0, len(f.servers))
	for _, s := range f.servers {
		servers = append(servers, s)
	}
	f.mu.Unlock()
	for _, s := range servers {
		s.Close()
	}
}

func (f *fakeNouride) requests() []rec {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]rec(nil), f.reqs...)
}

func (f *fakeNouride) run(id string) *fakeRun {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.runs[id]
}

// runWithInput waits for a run with this input to exist (the worker is async).
func (f *fakeNouride) runWithInput(t testing.TB, input string) (string, *fakeRun) {
	t.Helper()
	var id string
	var fr *fakeRun
	eventually(t, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		for k, r := range f.runs {
			if r.input == input {
				id, fr = k, r
				return true
			}
		}
		return false
	}, "fake Nouride to receive the run")
	return id, fr
}

func (f *fakeNouride) push(r *fakeRun, name, data string) {
	var parsed map[string]any
	if err := json.Unmarshal([]byte(data), &parsed); err != nil || parsed == nil {
		parsed = map[string]any{}
	}
	evName, env := toNourideEnvelope(name, parsed)
	raw, _ := json.Marshal(env)
	f.mu.Lock()
	switch name {
	case "run.completed":
		r.status = "done"
	case "run.failed":
		r.status = "failed"
	case "run.cancelled":
		r.status = "cancelled"
	case "run.interrupted":
		r.status = "interrupted"
	}
	ch := r.frames
	f.mu.Unlock()
	if evName != "" {
		ch <- "event: " + evName + "\ndata: " + string(raw) + "\n\n"
	} else {
		ch <- "data: " + string(raw) + "\n\n"
	}
}

func toNourideEnvelope(name string, d map[string]any) (string, map[string]any) {
	if _, hasKind := d["kind"]; hasKind && name == "message" {
		return "message", d
	}
	cp := map[string]any{}
	for k, v := range d {
		cp[k] = v
	}
	switch name {
	case "assistant.delta":
		if _, ok := cp["text"]; !ok {
			cp["text"] = cp["delta"]
		}
		return "message", map[string]any{"kind": "reply", "data": cp}
	case "tool.started":
		if _, ok := cp["callId"]; !ok {
			cp["callId"] = cp["tool_call_id"]
		}
		if _, ok := cp["name"]; !ok {
			cp["name"] = cp["tool"]
		}
		if _, ok := cp["text"]; !ok {
			cp["text"] = cp["preview"]
		}
		return "message", map[string]any{"kind": "tool", "data": cp}
	case "tool.completed":
		if _, ok := cp["callId"]; !ok {
			cp["callId"] = cp["tool_call_id"]
		}
		if _, ok := cp["text"]; !ok {
			if s, ok := cp["summary"]; ok {
				cp["text"] = s
			} else {
				cp["text"] = cp["preview"]
			}
		}
		return "message", map[string]any{"kind": "tool_done", "data": cp}
	case "approval.request", "approval.required":
		if _, ok := cp["approvalId"]; !ok {
			cp["approvalId"] = cp["request_id"]
		}
		if _, ok := cp["name"]; !ok {
			cp["name"] = cp["tool"]
		}
		if _, ok := cp["text"]; !ok {
			if c, ok := cp["command"]; ok {
				cp["text"] = c
			}
		}
		return "message", map[string]any{"kind": "waiting", "data": cp}
	case "reasoning.available":
		return "thinking", map[string]any{"turnId": "t1", "text": cp["text"]}
	case "run.completed":
		cp["phase"] = "end"
		cp["status"] = "done"
		if _, ok := cp["reply"]; !ok && cp["output"] != nil {
			cp["reply"] = cp["output"]
		}
		if u, ok := cp["usage"].(map[string]any); ok {
			if _, ok := cp["inputTokens"]; !ok && u["input_tokens"] != nil {
				cp["inputTokens"] = u["input_tokens"]
			}
			if _, ok := cp["outputTokens"]; !ok && u["output_tokens"] != nil {
				cp["outputTokens"] = u["output_tokens"]
			}
			if _, ok := cp["cachedInputTokens"]; !ok && u["cache_read_tokens"] != nil {
				cp["cachedInputTokens"] = u["cache_read_tokens"]
			}
			if _, ok := cp["cacheCreationInputTokens"]; !ok && u["cache_write_tokens"] != nil {
				cp["cacheCreationInputTokens"] = u["cache_write_tokens"]
			}
		}
		if rt, ok := cp["runtime"].(map[string]any); ok {
			if _, ok := cp["model"]; !ok && rt["model"] != nil {
				cp["model"] = rt["model"]
			}
		}
		return "message", map[string]any{"kind": "turn", "data": cp}
	case "run.failed":
		cp["phase"] = "end"
		cp["status"] = "failed"
		return "message", map[string]any{"kind": "turn", "data": cp}
	case "run.interrupted":
		cp["phase"] = "end"
		cp["status"] = "interrupted"
		return "message", map[string]any{"kind": "turn", "data": cp}
	case "run.cancelled":
		cp["phase"] = "end"
		cp["status"] = "cancelled"
		return "message", map[string]any{"kind": "turn", "data": cp}
	default:
		return "message", map[string]any{"kind": name, "data": cp}
	}
}

// dropStream ends the current upstream connection without a terminal frame, as
// a broken network would, and arms a fresh channel for the next subscription.
func (f *fakeNouride) dropStream(r *fakeRun) {
	f.mu.Lock()
	old := r.frames
	r.frames = make(chan string, 64)
	f.mu.Unlock()
	close(old)
}

func (f *fakeNouride) setStatus(r *fakeRun, status, output string) {
	f.mu.Lock()
	if status == "completed" {
		status = "done"
	}
	r.status, r.output = status, output
	f.mu.Unlock()
}

func recv(t testing.TB, ch chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

func (f *fakeNouride) serve(profile string, w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	path := r.URL.Path

	f.mu.Lock()
	f.reqs = append(f.reqs, rec{
		Profile: profile,
		Method:  r.Method,
		Path:    path,
		Auth:    r.Header.Get("X-Nouride-Token"),
		Body:    string(body),
		Header:  r.Header.Clone(),
	})
	key, known := f.keys[profile]
	holdDel := f.holdDelete
	failKey := r.Method + " " + path
	var forced int
	for k, st := range f.failNext {
		if strings.HasPrefix(failKey, k) {
			forced = st
			if st > 0 {
				delete(f.failNext, k)
			}
		}
	}
	hang := false
	for k := range f.hang {
		if strings.HasPrefix(failKey, k) {
			hang = true
		}
	}
	f.mu.Unlock()

	if r.Method == http.MethodDelete && holdDel != nil {
		<-holdDel
	}
	switch {
	case !known:
		http.Error(w, "Unknown or unconfigured profile", http.StatusNotFound)
		return
	case r.Header.Get("X-Nouride-Token") != key:
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	case hang:
		<-r.Context().Done()
		return
	case forced != 0:
		if forced < 0 {
			forced = -forced
		}
		w.WriteHeader(forced)
		fmt.Fprintf(w, `{"error":"upstream said no; key was %s"}`, key) // must never be echoed onward
		return
	}

	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == http.MethodGet && path == "/api/control/status":
		if body := f.cannedBody(profile, path); body != "" {
			_, _ = io.WriteString(w, body)
			return
		}
		_, _ = io.WriteString(w, defaultStatus)

	case r.Method == http.MethodGet && path == "/api/control/providers":
		if body := f.cannedBody(profile, path); body != "" {
			_, _ = io.WriteString(w, body)
			return
		}
		f.mu.Lock()
		opts := f.options[profile]
		f.mu.Unlock()
		if opts != "" {
			_, _ = io.WriteString(w, opts)
			return
		}
		_, _ = io.WriteString(w, defaultProviders)

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/api/control/providers/") && strings.HasSuffix(path, "/models"):
		if body := f.cannedBody(profile, path); body != "" {
			_, _ = io.WriteString(w, body)
			return
		}
		prov := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/providers/"), "/models")
		if prov == "alpha" {
			_, _ = io.WriteString(w, `{"ok":true,"models":[{"id":"m-reason"},{"id":"m-plain"}]}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"models":[]}`)

	case r.Method == http.MethodGet && path == "/api/control/mcp":
		if body := f.cannedBody(profile, path); body != "" {
			_, _ = io.WriteString(w, body)
			return
		}
		_, _ = io.WriteString(w, `{"servers":[{"agentId":"assistant","server":"media","connected":true,"tools":2}]}`)

	case r.Method == http.MethodGet && path == "/api/control/skills":
		if body := f.cannedBody(profile, path); body != "" {
			_, _ = io.WriteString(w, body)
			return
		}
		_, _ = io.WriteString(w, `{"agents":[{"agentId":"assistant","skills":[]}]}`)

	case r.Method == http.MethodGet && path == "/api/control/agents/assistant/skills":
		f.mu.Lock()
		sk := f.skills[profile]
		f.mu.Unlock()
		if len(sk) == 0 {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"skills": sk})

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/api/control/skills/") && strings.HasSuffix(path, "/agents/assistant"):
		name := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/skills/"), "/agents/assistant")
		var in struct {
			Enabled bool `json:"enabled"`
		}
		_ = json.Unmarshal(body, &in)
		f.mu.Lock()
		found := false
		for _, s := range f.skills[profile] {
			if s["name"] == name {
				s["enabled"] = in.Enabled
				found = true
				break
			}
		}
		f.mu.Unlock()
		if !found {
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true}`)

	case r.Method == http.MethodGet && path == "/api/control/memory/agents/assistant":
		if body := f.cannedBody(profile, path); body != "" {
			_, _ = io.WriteString(w, body)
			return
		}
		f.mu.Lock()
		doc := f.memDoc[profile]
		content := f.mem[profile]
		f.mu.Unlock()
		if doc != "" {
			_, _ = io.WriteString(w, doc)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"content": content, "exists": content != ""})

	case r.Method == http.MethodPost && path == "/api/control/agents/assistant/files/MEMORY.md":
		var in struct {
			Content string `json:"content"`
		}
		_ = json.Unmarshal(body, &in)
		f.mu.Lock()
		f.mem[profile] = in.Content
		delete(f.memDoc, profile)
		f.mu.Unlock()
		_, _ = io.WriteString(w, `{"ok":true}`)

	case r.Method == http.MethodGet && path == "/api/control/memory/people":
		_, _ = io.WriteString(w, `{"people":[]}`)

	case r.Method == http.MethodGet && path == "/api/control/memory/episodes":
		f.mu.Lock()
		eps := f.episodes[profile]
		f.mu.Unlock()
		if eps == nil {
			eps = []map[string]any{}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"episodes": eps})

	case r.Method == http.MethodDelete && strings.HasPrefix(path, "/api/control/memory/episodes/"):
		id := strings.TrimPrefix(path, "/api/control/memory/episodes/")
		f.mu.Lock()
		eps := f.episodes[profile]
		kept := make([]map[string]any, 0, len(eps))
		found := false
		for _, ep := range eps {
			if ep["id"] == id {
				found = true
				continue
			}
			kept = append(kept, ep)
		}
		f.episodes[profile] = kept
		f.mu.Unlock()
		if !found {
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, `{"deleted":true}`)

	case r.Method == http.MethodPost && path == "/api/control/agents/assistant/files/SOUL.md":
		var in struct {
			Content string `json:"content"`
		}
		_ = json.Unmarshal(body, &in)
		f.mu.Lock()
		f.souls[profile] = in.Content
		f.mu.Unlock()
		_, _ = io.WriteString(w, `{"ok":true}`)

	case r.Method == http.MethodGet && path == "/api/control/approvals":
		_, _ = io.WriteString(w, `{"approvals":[]}`)

	case r.Method == http.MethodPost && strings.HasPrefix(path, "/api/control/approvals/"):
		rest := strings.TrimPrefix(path, "/api/control/approvals/")
		reqID, decision, _ := strings.Cut(rest, "/")
		f.answerApproval(w, profile, reqID, decision)

	case r.Method == http.MethodPost && path == "/api/control/chat/upload":
		_, _ = io.WriteString(w, `{"files":[{"path":"/tmp/upload.png","name":"upload.png","mimeType":"image/png"}]}`)

	case r.Method == http.MethodGet && path == "/api/control/events":
		f.mu.Lock()
		f.seq[profile]++
		seq := f.seq[profile]
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"latest": seq})

	case r.Method == http.MethodPost && path == "/api/control/chat/send":
		var in struct {
			ChatID          string `json:"chatId"`
			Agent           string `json:"agent"`
			Text            string `json:"text"`
			Provider        string `json:"provider"`
			Model           string `json:"model"`
			ReasoningEffort string `json:"reasoningEffort"`
			ServiceTier     string `json:"serviceTier"`
			Attachments     []any  `json:"attachments"`
		}
		_ = json.Unmarshal(body, &in)
		f.mu.Lock()
		if cur := f.byChat[profile+":"+in.ChatID]; cur != nil && cur.status == "running" && !cur.stopped {
			cur.steers = append(cur.steers, in.Text)
			f.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"sessionId": "ses_assistant:web:dashboard:" + in.ChatID,
				"chatId":    in.ChatID,
			})
			return
		}
		seq := f.seq[profile]
		runID := fmt.Sprintf("nr.%s.%d", in.ChatID, seq)
		out := ""
		if rest, ok := strings.CutPrefix(in.Text, "remember "); ok {
			f.mem[profile] = rest
		} else if strings.HasPrefix(in.Text, "recall") {
			out = f.mem[profile]
		}
		fr := &fakeRun{
			id:        runID,
			chatID:    in.ChatID,
			profile:   profile,
			input:     in.Text,
			provider:  in.Provider,
			model:     in.Model,
			reasoning: in.ReasoningEffort,
			tier:      in.ServiceTier,
			files:     len(in.Attachments),
			output:    out,
			frames:    make(chan string, 64),
			status:    "running",
			opens:     make(chan struct{}, 16),
			ended:     make(chan struct{}, 16),
		}
		f.runs[runID] = fr
		f.byChat[profile+":"+in.ChatID] = fr
		f.sessions[in.ChatID] = profile
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"sessionId": "ses_assistant:web:dashboard:" + in.ChatID,
			"chatId":    in.ChatID,
		})

	case r.Method == http.MethodGet && path == "/api/control/events/stream":
		chatID := r.URL.Query().Get("chat")
		since := r.URL.Query().Get("since")
		runID := "nr." + chatID + "." + since
		f.mu.Lock()
		fr := f.runs[runID]
		if fr == nil {
			fr = f.byChat[profile+":"+chatID]
		}
		f.mu.Unlock()
		if fr == nil || fr.profile != profile {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		f.mu.Lock()
		frames := fr.frames
		f.mu.Unlock()
		fr.opens <- struct{}{}
		defer func() { fr.ended <- struct{}{} }()
		for {
			select {
			case frame, ok := <-frames:
				if !ok {
					return
				}
				_, _ = io.WriteString(w, frame)
				w.(http.Flusher).Flush()
			case <-r.Context().Done():
				return
			case <-f.closed:
				return
			}
		}

	case r.Method == http.MethodPost && path == "/api/control/stop":
		var in struct {
			ChatID string `json:"chatId"`
		}
		_ = json.Unmarshal(body, &in)
		f.mu.Lock()
		answer := f.stopAnswer
		if answer == "" {
			if fr := f.byChat[profile+":"+in.ChatID]; fr != nil {
				fr.stopped = true
				fr.status = "cancelled"
			}
			answer = `{"stopped":1}`
		}
		f.mu.Unlock()
		_, _ = io.WriteString(w, answer)

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/api/control/sessions/") && strings.HasSuffix(path, "/live"):
		rawSID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/sessions/"), "/live")
		chatID := trimSessionPrefix(rawSID)
		f.mu.Lock()
		fr := f.byChat[profile+":"+chatID]
		if fr == nil || fr.status == "gone" {
			f.mu.Unlock()
			_, _ = io.WriteString(w, `{"turn":null}`)
			return
		}
		st, out, usage := fr.status, fr.output, fr.usage
		f.mu.Unlock()
		fmt.Fprintf(w, `{"turn":{"status":%q,"reply":%q%s}}`, st, out, usage)

	case r.Method == http.MethodGet && strings.HasPrefix(path, "/api/control/sessions/") && strings.HasSuffix(path, "/turns"):
		rawSID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/sessions/"), "/turns")
		chatID := trimSessionPrefix(rawSID)
		f.mu.Lock()
		list, hasMsgs := f.msgs[chatID]
		if !hasMsgs {
			list = f.msgs[rawSID]
		}
		fr := f.byChat[profile+":"+chatID]
		f.mu.Unlock()

		var earlier []map[string]any
		for _, m := range list {
			role, _ := m["role"].(string)
			if role != "user" && role != "assistant" {
				continue
			}
			ts := int64(0)
			if v, ok := m["timestamp"].(int64); ok {
				ts = v
			} else if v, ok := m["timestamp"].(float64); ok {
				ts = int64(v)
			} else if v, ok := m["timestamp"].(int); ok {
				ts = int64(v)
			} else if s, ok := m["created_at"].(string); ok && s != "" {
				if parsed, err := time.Parse(time.RFC3339, s); err == nil {
					ts = parsed.UnixMilli()
				}
			}
			if ts > 0 && ts < 1_000_000_000_000 {
				ts *= 1000 // convert seconds fixtures to Nouride epoch ms
			}
			earlier = append(earlier, map[string]any{
				"role":      role,
				"content":   m["content"],
				"timestamp": ts,
			})
		}
		var turns []map[string]any
		if !hasMsgs && len(list) == 0 && fr != nil && fr.status != "gone" {
			turns = []map[string]any{{
				"id":     fr.id,
				"prompt": fr.input,
				"reply":  fr.output,
				"status": fr.status,
			}}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"earlier": earlier, "turns": turns})

	case r.Method == http.MethodDelete && strings.HasPrefix(path, "/api/control/sessions/"):
		rawSID := strings.TrimPrefix(path, "/api/control/sessions/")
		chatID := trimSessionPrefix(rawSID)
		f.mu.Lock()
		owner, held := f.sessions[chatID]
		if !held {
			owner, held = f.sessions[rawSID]
		}
		if held && owner == profile {
			delete(f.sessions, chatID)
			delete(f.sessions, rawSID)
		}
		f.mu.Unlock()
		if !held || owner != profile {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"session not found"}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"turns":1,"stopped":0}`)

	case strings.HasPrefix(path, "/api/control/cron"):
		f.serveJobs(w, r.Method, profile, path, body)

	case strings.HasPrefix(path, "/api/control/knowledge"):
		f.serveKnowledge(w, r, profile, path, body)

	case (r.Method == http.MethodGet || r.Method == http.MethodPut) && strings.HasPrefix(path, "/api/control/sessions/") && strings.HasSuffix(path, "/notes"):
		rawSID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/sessions/"), "/notes")
		chatID := trimSessionPrefix(rawSID)
		f.mu.Lock()
		owner, held := f.sessions[chatID]
		if !held {
			owner, held = f.sessions[rawSID]
		}
		if r.Method == http.MethodPut {
			if !held || owner != profile {
				f.mu.Unlock()
				http.NotFound(w, r)
				return
			}
			var in struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal(body, &in)
			if f.notes == nil {
				f.notes = map[string]map[string]string{}
			}
			if f.notes[profile] == nil {
				f.notes[profile] = map[string]string{}
			}
			f.notes[profile][chatID] = in.Text
			f.mu.Unlock()
			_, _ = io.WriteString(w, `{"ok":true}`)
			return
		}
		txt := ""
		if f.notes != nil && f.notes[profile] != nil {
			txt = f.notes[profile][chatID]
		}
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"text": txt, "tasks": []any{}, "plan": ""})

	case r.Method == http.MethodGet && f.cannedBody(profile, path) != "":
		_, _ = io.WriteString(w, f.cannedBody(profile, path))

	default:
		http.NotFound(w, r)
	}
}

func trimSessionPrefix(sid string) string {
	return strings.TrimPrefix(sid, "ses_assistant:web:dashboard:")
}

type fakeKnowledgeCol struct {
	ID          string
	Name        string
	Description string
	Docs        map[string]string
}

func (f *fakeNouride) serveKnowledge(w http.ResponseWriter, r *http.Request, profile, path string, body []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.knowledge == nil {
		f.knowledge = map[string]map[string]fakeKnowledgeCol{}
	}
	mine := f.knowledge[profile]
	if mine == nil {
		mine = map[string]fakeKnowledgeCol{}
		f.knowledge[profile] = mine
	}
	switch {
	case r.Method == http.MethodGet && path == "/api/control/knowledge":
		cols := make([]map[string]any, 0, len(mine))
		for _, c := range mine {
			cols = append(cols, map[string]any{
				"id": c.ID, "name": c.Name, "description": c.Description, "documents": len(c.Docs), "sections": len(c.Docs),
			})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"collections": cols})
	case r.Method == http.MethodPost && path == "/api/control/knowledge":
		var in struct {
			Name        string `json:"name"`
			Description string `json:"description"`
		}
		_ = json.Unmarshal(body, &in)
		f.n++
		id := fmt.Sprintf("col_%d", f.n)
		mine[id] = fakeKnowledgeCol{ID: id, Name: in.Name, Description: in.Description, Docs: map[string]string{}}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"id": id, "name": in.Name, "description": in.Description})
	case r.Method == http.MethodGet && path == "/api/control/knowledge/search":
		q := strings.ToLower(r.URL.Query().Get("q"))
		var hits []map[string]any
		for _, c := range mine {
			for p, txt := range c.Docs {
				if strings.Contains(strings.ToLower(txt), q) || strings.Contains(strings.ToLower(p), q) {
					hits = append(hits, map[string]any{
						"collection": c.ID, "collectionName": c.Name, "path": p, "trail": p, "text": txt,
					})
				}
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"hits": hits})
	case strings.HasSuffix(path, "/documents"):
		colID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/knowledge/"), "/documents")
		col, ok := mine[colID]
		if !ok {
			http.NotFound(w, r)
			return
		}
		switch r.Method {
		case http.MethodGet:
			docs := make([]map[string]any, 0, len(col.Docs))
			for p, txt := range col.Docs {
				docs = append(docs, map[string]any{"path": p, "title": p, "status": "indexed", "bytes": len(txt)})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"documents": docs})
		case http.MethodPost:
			docName := "upload.txt"
			docText := "uploaded"
			if strings.Contains(r.Header.Get("Content-Type"), "multipart/form-data") {
				mr := bytes.NewReader(body)
				rCopy := r.Clone(r.Context())
				rCopy.Body = io.NopCloser(mr)
				if _, hdr, err := rCopy.FormFile("files"); err == nil && hdr != nil {
					docName = hdr.Filename
				}
			} else {
				var in struct {
					Name string `json:"name"`
					Text string `json:"text"`
				}
				_ = json.Unmarshal(body, &in)
				docName = in.Name
				if !strings.HasSuffix(docName, ".md") {
					docName += ".md"
				}
				docText = in.Text
			}
			col.Docs[docName] = docText
			mine[colID] = col
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"saved": []map[string]any{{"path": docName, "status": "indexed"}}})
		case http.MethodDelete:
			p := r.URL.Query().Get("path")
			if _, exists := col.Docs[p]; !exists {
				http.NotFound(w, r)
				return
			}
			delete(col.Docs, p)
			mine[colID] = col
			_, _ = io.WriteString(w, `{"ok":true}`)
		}
	default:
		colID := strings.TrimPrefix(path, "/api/control/knowledge/")
		if _, ok := mine[colID]; !ok {
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodDelete {
			delete(mine, colID)
			_, _ = io.WriteString(w, `{"ok":true}`)
			return
		}
		http.NotFound(w, r)
	}
}

func (f *fakeNouride) cannedBody(profile, path string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if m := f.cannedBy[profile]; m != nil && m[path] != "" {
		return m[path]
	}
	return f.canned[path]
}

// ---- the app ------------------------------------------------------------------------

type app struct {
	t      testing.TB
	db     *sql.DB
	box    *secrets.Box
	svc    *Service
	hx     *fakeNouride
	h      http.Handler
	users  map[string]*person
	limits *auth.Limits
	push   *push.Service // set by withPush; nil leaves the push routes unmounted

	seenMu  sync.Mutex
	seen    []string  // every response a browser would have received: headers and body
	streams []*stream // every SSE stream opened
}

type person struct {
	a       *app
	sub     string
	id      string
	profile string
	key     string
	cookie  string
	seen    []string // what this person's browser received
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *syncBuf) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

var logBuf = &syncBuf{}

func init() { log.SetOutput(logBuf) }

type appOpts struct {
	limits    *auth.Limits
	backoff   func(int) time.Duration
	client    nouride.ClientOptions
	heartbeat time.Duration
	stall     time.Duration
	noJobs    bool // the scheduled-task routes off, as by default in production
	titler    Titler
	summary   Summarizer
	media     MediaSource
	gateway   *literouter.Client
	idrPerUSD float64
}

func newApp(t testing.TB, o ...appOpts) *app {
	t.Helper()
	var opt appOpts
	if len(o) > 0 {
		opt = o[0]
	}
	db, err := store.Open(filepath.Join(t.TempDir(), "db", "antares.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := store.Migrate(context.Background(), db, store.Migrations()); err != nil {
		t.Fatal(err)
	}
	box, err := secrets.New([]byte("fabricated-master-key-0123456789"))
	if err != nil {
		t.Fatal(err)
	}
	hx := newFakeNouride(t)
	co := opt.client
	if co.OriginFor == nil {
		co.OriginFor = hx.originFor
	}
	cl := nouride.NewClient(co)
	svc, err := New(Options{
		DB:         db,
		Box:        box,
		Nouride:    cl,
		Backoff:    opt.backoff,
		Heartbeat:  opt.heartbeat,
		RunStall:   opt.stall,
		Jobs:       !opt.noJobs,
		Media:      opt.media,
		Titler:     opt.titler,
		Summarizer: opt.summary,
		Gateway:    opt.gateway,
		IDRPerUSD:  opt.idrPerUSD,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)
	ap := &app{t: t, db: db, box: box, svc: svc, hx: hx, users: map[string]*person{}, limits: opt.limits}
	ap.h = rebuild(t, ap, svc)
	logBuf.mu.Lock()
	logBuf.b.Reset()
	logBuf.mu.Unlock()
	return ap
}

// rebuild mounts svc behind a fresh auth layer on the app's database, as a
// restarted process would.
func rebuild(t testing.TB, a *app, svc *Service) http.Handler {
	t.Helper()
	au, err := auth.New(auth.Options{DB: a.db, ClientID: "c", ClientSecret: "s", PublicOrigin: testOrigin,
		Endpoints: auth.Endpoints{Issuer: "i", Auth: "https://a", Token: "https://t", JWKS: "https://j", Issued: []string{"i"}}, Chat: svc, Limits: a.limits, Push: pushHandlers(a)})
	if err != nil {
		t.Fatal(err)
	}
	return server.New(func(context.Context) error { return nil }, "").WithAssets(webui.FS()).WithAuth(au).Routes()
}

// newHTTPServer is a real net/http server with a ReadTimeout far shorter than
// the stream, as production sets one (cmd/antares/main.go): a stream must
// outlive it.
func newHTTPServer(h http.Handler) *httptest.Server {
	s := httptest.NewUnstartedServer(h)
	s.Config.ReadTimeout = 300 * time.Millisecond
	s.Start()
	return s
}

// user creates an approved account with a verified, READY binding on the fake
// Nouride and a live session. sub must be lower-case letters/digits.
func (a *app) user(sub string) *person {
	a.t.Helper()
	id := store.NewID()
	if _, err := a.db.Exec(`INSERT INTO users (id, google_issuer, google_sub, email, role, approval_status, tenant_status, created_at)
		VALUES (?, 'iss', ?, ?, 'USER', 'APPROVED', 'READY', 'x')`, id, sub, sub+"@example.test"); err != nil {
		a.t.Fatal(err)
	}
	p := &person{a: a, sub: sub, id: id, profile: "u_" + sub + "profile", key: "fabricated-key-" + sub + "-0123456789"}
	bid := store.NewID()
	sealed, err := a.box.Seal(p.key, bid)
	if err != nil {
		a.t.Fatal(err)
	}
	if _, err := a.db.Exec(`INSERT INTO tenant_bindings (id,user_id,profile_name,routing_mode,upstream_endpoint_id,credential_ciphertext,
		credential_key_version,credential_fingerprint,memory_scope_key,status,verified_at,created_at)
		VALUES (?,?,?,'MUX_PREFIX','nouride-per-user',?,1,?,?, 'READY','2026-01-01T00:00:00.000000000Z','x')`,
		bid, id, p.profile, sealed, a.box.Fingerprint(p.key), "mem-"+sub); err != nil {
		a.t.Fatal(err)
	}
	p.cookie = "tok-" + sub + "-" + store.NewID()
	sum := sha256.Sum256([]byte(p.cookie))
	if err := store.CreateSession(context.Background(), a.db, id, hex.EncodeToString(sum[:]), time.Now(), time.Hour); err != nil {
		a.t.Fatal(err)
	}
	a.hx.ensureProfile(p.profile, p.key)
	a.users[sub] = p
	return p
}

func (p *person) newRequest(method, path string, hdr map[string]string, body any) *http.Request {
	var rd io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		rd = strings.NewReader(b)
	default:
		raw, _ := json.Marshal(b)
		rd = bytes.NewReader(raw)
	}
	r := httptest.NewRequest(method, testOrigin+path, rd)
	r.AddCookie(&http.Cookie{Name: "__Host-antares_session", Value: p.cookie})
	if method != "GET" {
		r.Header.Set("Origin", testOrigin)
	}
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	return r
}

func (p *person) do(method, path string, hdr map[string]string, body any) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	p.a.h.ServeHTTP(w, p.newRequest(method, path, hdr, body))
	rec := fmt.Sprintf("%s %s -> %d\n%v\n%s", method, path, w.Code, w.Header(), w.Body.String())
	p.a.seenMu.Lock()
	p.a.seen = append(p.a.seen, rec)
	p.seen = append(p.seen, rec)
	p.a.seenMu.Unlock()
	return w
}

// anon is a request from someone who is not signed in.
func (a *app) anon(method, path string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	a.h.ServeHTTP(w, httptest.NewRequest(method, testOrigin+path, nil))
	return w
}

// account creates a signed-in account in any state, with no Nouride binding.
func (a *app) account(sub, role, approval, tenant string) *person {
	a.t.Helper()
	id := store.NewID()
	if _, err := a.db.Exec(`INSERT INTO users (id, google_issuer, google_sub, email, role, approval_status, tenant_status, created_at)
		VALUES (?, 'iss', ?, ?, ?, ?, ?, 'x')`, id, sub, sub+"@example.test", role, approval, tenant); err != nil {
		a.t.Fatal(err)
	}
	p := &person{a: a, sub: sub, id: id}
	p.cookie = "tok-" + sub + "-" + store.NewID()
	sum := sha256.Sum256([]byte(p.cookie))
	if err := store.CreateSession(context.Background(), a.db, id, hex.EncodeToString(sum[:]), time.Now(), time.Hour); err != nil {
		a.t.Fatal(err)
	}
	a.users[sub] = p
	return p
}

func (p *person) get(path string) *httptest.ResponseRecorder { return p.do("GET", path, nil, nil) }

func decodeBody[T any](t testing.TB, w *httptest.ResponseRecorder) T {
	t.Helper()
	var v T
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatalf("not JSON (%d): %q", w.Code, w.Body.String())
	}
	return v
}

func errCode(t testing.TB, w *httptest.ResponseRecorder) string {
	t.Helper()
	e := decodeBody[struct{ Error struct{ Code string } }](t, w)
	return e.Error.Code
}

func (p *person) newChat() string {
	p.a.t.Helper()
	w := p.do("POST", "/api/chats", nil, map[string]string{"title": "t"})
	if w.Code != 201 {
		p.a.t.Fatalf("create chat: %d %s", w.Code, w.Body.String())
	}
	return decodeBody[struct{ ID string }](p.a.t, w).ID
}

// newPlainChat is a chat with Visualize off (new chats start with it on), for tests about runs without instructions.
func (p *person) newPlainChat() string {
	p.a.t.Helper()
	id := p.newChat()
	if w := p.do("PATCH", "/api/chats/"+id, nil, map[string]bool{"visualize": false}); w.Code != 200 {
		p.a.t.Fatalf("visualize off: %d %s", w.Code, w.Body.String())
	}
	return id
}

var idemSeq int
var idemMu sync.Mutex

func nextIdem() string {
	idemMu.Lock()
	defer idemMu.Unlock()
	idemSeq++
	return fmt.Sprintf("idem-key-%06d", idemSeq)
}

// send posts a message and returns the app run id.
func (p *person) send(chatID, text string) string {
	p.a.t.Helper()
	w := p.do("POST", "/api/chats/"+chatID+"/messages", map[string]string{"Idempotency-Key": nextIdem()}, map[string]string{"input": text})
	if w.Code != 202 {
		p.a.t.Fatalf("send: %d %s", w.Code, w.Body.String())
	}
	return decodeBody[struct{ RunID string }](p.a.t, w).RunID
}

func (p *person) runStatus(runID string) string {
	w := p.get("/api/runs/" + runID)
	return decodeBody[struct{ Status string }](p.a.t, w).Status
}

// ---- SSE client -----------------------------------------------------------------------

type sseEv struct{ ID, Name, Data string }

type stream struct {
	mu     sync.Mutex
	buf    bytes.Buffer
	header http.Header
	status int
	cancel context.CancelFunc
	done   chan struct{}
}

func (s *stream) Header() http.Header { return s.header }
func (s *stream) WriteHeader(c int)   { s.status = c }
func (s *stream) Flush()              {}
func (s *stream) Write(b []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.buf.Write(b)
}

func (s *stream) events() []sseEv {
	s.mu.Lock()
	raw := s.buf.String()
	s.mu.Unlock()
	var out []sseEv
	for _, block := range strings.Split(raw, "\n\n") {
		var e sseEv
		for _, line := range strings.Split(block, "\n") {
			switch {
			case strings.HasPrefix(line, "id: "):
				e.ID = line[4:]
			case strings.HasPrefix(line, "event: "):
				e.Name = line[7:]
			case strings.HasPrefix(line, "data: "):
				e.Data = line[6:]
			}
		}
		if e.Name != "" {
			out = append(out, e)
		}
	}
	return out
}

func (s *stream) names() []string {
	var n []string
	for _, e := range s.events() {
		n = append(n, e.Name)
	}
	return n
}

// text is the concatenation of every assistant.delta, as the browser renders it.
func (s *stream) text() string {
	var b strings.Builder
	for _, e := range s.events() {
		switch e.Name {
		case "assistant.delta":
			var d struct{ Text string }
			_ = json.Unmarshal([]byte(e.Data), &d)
			b.WriteString(d.Text)
		case "run.resumed":
			b.Reset()
		}
	}
	return b.String()
}

func (s *stream) has(name string) bool {
	for _, n := range s.names() {
		if n == name {
			return true
		}
	}
	return false
}

// open connects like a browser's EventSource. lastID is sent as Last-Event-ID.
func (p *person) open(runID, lastID string) *stream {
	ctx, cancel := context.WithCancel(context.Background())
	hdr := map[string]string{"Accept": "text/event-stream"}
	if lastID != "" {
		hdr["Last-Event-ID"] = lastID
	}
	r := p.newRequest("GET", "/api/runs/"+runID+"/events", hdr, nil).WithContext(ctx)
	s := &stream{header: http.Header{}, cancel: cancel, done: make(chan struct{})}
	p.a.seenMu.Lock()
	p.a.streams = append(p.a.streams, s)
	p.a.seenMu.Unlock()
	go func() {
		defer close(s.done)
		p.a.h.ServeHTTP(s, r)
	}()
	p.a.t.Cleanup(func() { cancel(); <-s.done })
	return s
}

func (s *stream) waitFor(t testing.TB, name string) {
	t.Helper()
	eventually(t, func() bool { return s.has(name) }, "event "+name)
}

func (s *stream) close() { s.cancel(); <-s.done }

func eventually(t testing.TB, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// pushHandlers is the push service as auth.Options wants it: a nil interface, not a nil
// pointer inside one, when the app has none.
func pushHandlers(a *app) auth.ChatHandlers {
	if a.push == nil {
		return nil
	}
	return a.push
}

const defaultStatus = `{"status":"ok","agents":[{"id":"assistant","enabled":true,"provider":"alpha","model":"m-reason","tools":["web_search","memory","notes","files","skills","cron"]}]}`

const defaultProviders = `{"providers":[{"name":"alpha","kind":"openai-compatible"},{"name":"beta","kind":"anthropic"}]}`
