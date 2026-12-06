package chat

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"strings"
	"testing"
	"time"
)

func TestNativeNourideIsolationAndHappyPaths(t *testing.T) {
	a := newApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	pend := a.account("pend", "USER", "PENDING", "UNPROVISIONED")
	susp := a.account("susp", "USER", "SUSPENDED", "DISABLED")

	a.hx.mu.Lock()
	a.hx.episodes = map[string][]map[string]any{
		alice.profile: {{"id": "ep_alice1", "date": "2026-12-06", "summary": "ALICE-EPISODE", "status": "summarized"}},
		bob.profile:   {{"id": "ep_bob1", "date": "2026-12-06", "summary": "BOB-EPISODE", "status": "summarized"}},
	}
	a.hx.skills = map[string][]map[string]any{
		alice.profile: {{"name": "research", "description": "Web research", "scope": "builtin", "enabled": true, "toggleable": true}},
		bob.profile:   {{"name": "research", "description": "Web research", "scope": "builtin", "enabled": true, "toggleable": true}},
	}
	a.hx.mu.Unlock()

	// 1. Default-deny: ineligible accounts get 4xx with 0 upstream Nouride requests.
	beforeDeny := len(a.hx.requests())
	for _, p := range []*person{pend, susp} {
		for _, tc := range []struct{ method, path string }{
			{"PUT", "/api/me/memory"},
			{"DELETE", "/api/me/memory/episodes/ep_alice1"},
			{"POST", "/api/me/skills/research"},
			{"GET", "/api/me/knowledge"},
			{"POST", "/api/me/knowledge"},
			{"GET", "/api/jobs/job_1234/runs"},
			{"GET", "/api/chats/00000000000000000000000000000001/notes"},
		} {
			if w := p.do(tc.method, tc.path, nil, map[string]any{"content": "x", "enabled": true, "name": "x"}); w.Code < 400 || w.Code >= 500 {
				t.Errorf("%s %s as %s: got %d", tc.method, tc.path, p.sub, w.Code)
			}
		}
	}
	if len(a.hx.requests()) != beforeDeny {
		t.Fatalf("ineligible accounts triggered upstream Nouride calls")
	}

	// 2. PUT /api/me/memory + DELETE /api/me/memory/episodes/{id}
	if w := alice.do("PUT", "/api/me/memory", nil, map[string]string{"content": "- ALICE-UPDATED"}); w.Code != 200 || !strings.Contains(w.Body.String(), "ALICE-UPDATED") {
		t.Fatalf("PUT memory: %d %s", w.Code, w.Body.String())
	}
	// Bob deleting Alice's episode hits Bob's container -> 404.
	if w := bob.do("DELETE", "/api/me/memory/episodes/ep_alice1", nil, nil); w.Code != 404 {
		t.Fatalf("bob deleting alice episode: %d %s", w.Code, w.Body.String())
	}
	if w := alice.do("DELETE", "/api/me/memory/episodes/ep_alice1", nil, nil); w.Code != 200 {
		t.Fatalf("alice deleting own episode: %d %s", w.Code, w.Body.String())
	}

	// 3. POST /api/me/skills/{name}
	if w := alice.do("POST", "/api/me/skills/research", nil, map[string]bool{"enabled": false}); w.Code != 200 || !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatalf("toggle skill: %d %s", w.Code, w.Body.String())
	}
	// Profile hint refused before upstream.
	if w := alice.do("POST", "/api/me/skills/research", map[string]string{"X-Hermes-Profile": bob.profile}, map[string]bool{"enabled": true}); w.Code != 400 {
		t.Fatalf("profile header hint: %d", w.Code)
	}

	// 4. Knowledge CRUD, text & multipart upload, search, and two-user isolation
	wCreate := alice.do("POST", "/api/me/knowledge", nil, map[string]string{"name": "Alice Docs", "description": "Private"})
	if wCreate.Code != 201 {
		t.Fatalf("create knowledge: %d %s", wCreate.Code, wCreate.Body.String())
	}
	var col struct{ ID string }
	_ = json.Unmarshal(wCreate.Body.Bytes(), &col)
	if w := alice.do("POST", "/api/me/knowledge/"+col.ID+"/documents", nil, map[string]string{"name": "spec", "text": "SECRET-ALICE-KB"}); w.Code != 201 {
		t.Fatalf("add knowledge text: %d %s", w.Code, w.Body.String())
	}
	// Multipart upload
	var mbuf bytes.Buffer
	mw := multipart.NewWriter(&mbuf)
	fw, _ := mw.CreateFormFile("file", "notes.txt")
	_, _ = fw.Write([]byte("multipart-body"))
	_ = mw.Close()
	rec := alice.do("POST", "/api/me/knowledge/"+col.ID+"/documents", map[string]string{"Content-Type": mw.FormDataContentType()}, mbuf.String())
	if rec.Code != 201 {
		t.Fatalf("multipart upload: %d %s", rec.Code, rec.Body.String())
	}
	// Search
	if w := alice.get("/api/me/knowledge/search?q=SECRET-ALICE-KB"); w.Code != 200 || !strings.Contains(w.Body.String(), "SECRET-ALICE-KB") {
		t.Fatalf("alice search: %d %s", w.Code, w.Body.String())
	}
	// Bob sees 0 collections & 0 hits for Alice's KB
	if w := bob.get("/api/me/knowledge"); w.Code != 200 || strings.Contains(w.Body.String(), "Alice Docs") {
		t.Fatalf("bob listed alice knowledge: %d %s", w.Code, w.Body.String())
	}
	if w := bob.get("/api/me/knowledge/search?q=SECRET-ALICE-KB"); w.Code != 200 || strings.Contains(w.Body.String(), "SECRET-ALICE-KB") {
		t.Fatalf("bob searched alice knowledge: %d %s", w.Code, w.Body.String())
	}
	// Traversal rejected
	if w := alice.do("DELETE", "/api/me/knowledge/"+col.ID+"/documents?path=../etc/passwd", nil, nil); w.Code != 400 {
		t.Fatalf("traversal doc delete: %d", w.Code)
	}
	if w := alice.do("DELETE", "/api/me/knowledge/"+col.ID+"/documents?path=spec.md", nil, nil); w.Code != 200 {
		t.Fatalf("delete doc: %d %s", w.Code, w.Body.String())
	}
	if w := alice.do("DELETE", "/api/me/knowledge/"+col.ID, nil, nil); w.Code != 200 {
		t.Fatalf("delete knowledge: %d %s", w.Code, w.Body.String())
	}

	// 5. Job runs
	wJob := alice.do("POST", "/api/jobs", nil, map[string]string{"name": "Digest", "schedule": "every 2h", "prompt": "go"})
	if wJob.Code != 201 {
		t.Fatalf("create job: %d %s", wJob.Code, wJob.Body.String())
	}
	var job struct{ ID string }
	_ = json.Unmarshal(wJob.Body.Bytes(), &job)
	a.hx.mu.Lock()
	a.hx.jobs[alice.profile][job.ID]["_runs"] = []map[string]any{
		{"id": "run_a1", "startedAt": time.Now().UTC().UnixMilli(), "finishedAt": time.Now().UTC().UnixMilli(), "status": "success", "result": "ALICE-JOB-OUT"},
	}
	a.hx.mu.Unlock()
	if w := alice.get("/api/jobs/" + job.ID + "/runs"); w.Code != 200 || !strings.Contains(w.Body.String(), "ALICE-JOB-OUT") {
		t.Fatalf("alice job runs: %d %s", w.Code, w.Body.String())
	}
	if w := bob.get("/api/jobs/" + job.ID + "/runs"); w.Code != 404 {
		t.Fatalf("bob reading alice job runs: %d %s", w.Code, w.Body.String())
	}

	// 6. Chat notes: ownership enforced BEFORE Nouride is contacted
	ca := alice.newChat()
	completeRun(t, a, alice, ca, "hello")
	if w := alice.do("PUT", "/api/chats/"+ca+"/notes", nil, map[string]string{"text": "ALICE-NOTE"}); w.Code != 200 || !strings.Contains(w.Body.String(), "ALICE-NOTE") {
		t.Fatalf("alice put notes: %d %s", w.Code, w.Body.String())
	}
	beforeBobNotes := len(a.hx.requests())
	if w := bob.get("/api/chats/" + ca + "/notes"); w.Code != 404 {
		t.Fatalf("bob get alice notes: %d %s", w.Code, w.Body.String())
	}
	if w := bob.do("PUT", "/api/chats/"+ca+"/notes", nil, map[string]string{"text": "HIJACK"}); w.Code != 404 {
		t.Fatalf("bob put alice notes: %d %s", w.Code, w.Body.String())
	}
	if len(a.hx.requests()) != beforeBobNotes {
		t.Fatalf("bob cross-chat notes attempt reached Nouride (%d requests)", len(a.hx.requests())-beforeBobNotes)
	}
}

func TestStreamRunStatusAndToolDuration(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	chat := alice.newChat()
	run := alice.send(chat, "work")
	_, fr := a.hx.runWithInput(t, "work")
	s := alice.open(run, "")
	recv(t, fr.opens, "upstream stream")

	a.hx.push(fr, "compact", `{"phase":"start"}`)
	s.waitFor(t, "run.status")
	a.hx.push(fr, "tool.started", `{"callId":"tc1","name":"web_search","text":"go"}`)
	s.waitFor(t, "tool.started")
	time.Sleep(15 * time.Millisecond)
	a.hx.push(fr, "tool.completed", `{"callId":"tc1","text":"done"}`)
	s.waitFor(t, "tool.completed")
	var toolData string
	for _, ev := range s.events() {
		if ev.Name == "tool.completed" {
			toolData = ev.Data
		}
	}
	if !strings.Contains(toolData, `"durationMs":`) || strings.Contains(toolData, `"durationMs":null`) {
		t.Fatalf("expected computed durationMs on tool.completed, got %q", toolData)
	}
	a.hx.push(fr, "run.completed", `{"output":"finished"}`)
	s.waitFor(t, "run.completed")
	<-s.done
}
