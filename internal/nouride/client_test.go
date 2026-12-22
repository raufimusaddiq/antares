package nouride

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestBindingAndCredentialRedaction(t *testing.T) {
	b := Binding{Profile: "u_alice001", Key: "super-secret-control-token"}
	for _, s := range []string{fmt.Sprint(b), fmt.Sprintf("%+v", b), fmt.Sprintf("%#v", b), fmt.Sprintf("%s", b)} {
		if strings.Contains(s, "super-secret") || strings.Contains(s, "u_alice001") {
			t.Fatalf("Binding leaked field: %q", s)
		}
	}
	cr := Credential{Profile: "u_alice001", Key: "super-secret-key", Endpoint: "http://antares-nouride-u_alice001:18254"}
	for _, s := range []string{fmt.Sprint(cr), fmt.Sprintf("%+v", cr), fmt.Sprintf("%#v", cr), fmt.Sprintf("%s", cr)} {
		if strings.Contains(s, "super-secret") || strings.Contains(s, "u_alice001") {
			t.Fatalf("Credential leaked field: %q", s)
		}
	}
}

func TestTwoTenantIsolationRoutingAndChatLifecycle(t *testing.T) {
	var soulWrites atomic.Int32
	var approvalsPolls atomic.Int32
	var uploaded atomic.Int32

	makeMux := func(expectedTok, tag string) http.Handler {
		mux := http.NewServeMux()
		requireTok := func(next http.HandlerFunc) http.HandlerFunc {
			return func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("x-nouride-token") != expectedTok {
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
					return
				}
				next(w, r)
			}
		}
		mux.HandleFunc("GET /api/control/status", requireTok(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"status":"ready","agents":[{"id":"assistant","enabled":true,"provider":"kenari","model":"m1","tools":["web_search","memory_read"]}]}`))
		}))
		mux.HandleFunc("GET /api/control/approvals", requireTok(func(w http.ResponseWriter, r *http.Request) {
			approvalsPolls.Add(1)
			_, _ = w.Write([]byte(`{"pending":[]}`))
		}))
		mux.HandleFunc("POST /api/control/approvals/{id}/{decision}", requireTok(func(w http.ResponseWriter, r *http.Request) {
			if r.PathValue("id") == "stale_1" {
				w.WriteHeader(http.StatusConflict)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		}))
		mux.HandleFunc("POST /api/control/agents/assistant/files/SOUL.md", requireTok(func(w http.ResponseWriter, r *http.Request) {
			soulWrites.Add(1)
			_, _ = w.Write([]byte(`{"ok":true,"reloaded":true}`))
		}))
		mux.HandleFunc("GET /api/control/mcp", requireTok(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"servers":[{"server":"media","connected":true,"tools":2}]}`))
		}))
		mux.HandleFunc("POST /api/control/chat/upload", requireTok(func(w http.ResponseWriter, r *http.Request) {
			uploaded.Add(1)
			_, _ = w.Write([]byte(`{"files":[{"path":"/app/.nouride/uploads/up1.png","name":"upload_1.png","mimeType":"image/png"}]}`))
		}))
		mux.HandleFunc("GET /api/control/events", requireTok(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"latest":41,"events":[]}`))
		}))
		mux.HandleFunc("POST /api/control/chat/send", requireTok(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			chatID, _ := body["chatId"].(string)
			_, _ = fmt.Fprintf(w, `{"sessionId":"ses_assistant:web:dashboard:%s","chatId":%q,"messageId":"m1","agentId":"assistant"}`, chatID, chatID)
		}))
		mux.HandleFunc("GET /api/control/events/stream", requireTok(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			fl, _ := w.(http.Flusher)
			_, _ = fmt.Fprintf(w, "event: thinking\ndata: {\"turnId\":\"t1\",\"text\":\"thinking\"}\n\n")
			_, _ = fmt.Fprintf(w, "id: 42\ndata: {\"seq\":42,\"kind\":\"reply\",\"data\":{\"from\":0,\"text\":\"hello from %s\"}}\n\n", tag)
			_, _ = fmt.Fprintf(w, "id: 43\ndata: {\"seq\":43,\"kind\":\"waiting\",\"data\":{\"approvalId\":\"appr_1\",\"name\":\"exec\",\"text\":\"run thing\"}}\n\n")
			_, _ = fmt.Fprintf(w, "id: 44\ndata: {\"seq\":44,\"kind\":\"turn\",\"data\":{\"phase\":\"end\",\"status\":\"done\",\"reply\":\"hello from %s\",\"inputTokens\":12,\"outputTokens\":8,\"model\":\"m1\"}}\n\n", tag)
			if fl != nil {
				fl.Flush()
			}
		}))
		mux.HandleFunc("GET /api/control/sessions/{id}/live", requireTok(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"jobs":[],"turn":null}`))
		}))
		mux.HandleFunc("GET /api/control/sessions/{id}/turns", requireTok(func(w http.ResponseWriter, r *http.Request) {
			_, _ = fmt.Fprintf(w, `{"turns":[{"status":"done","reply":"hello from %s","model":"m1","inputTokens":12,"outputTokens":8}]}`, tag)
		}))
		mux.HandleFunc("POST /api/control/stop", requireTok(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{"stopped":1}`))
		}))
		mux.HandleFunc("DELETE /api/control/sessions/{id}", requireTok(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.PathValue("id"), "missing") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"turns":1,"stopped":0}`))
		}))
		return mux
	}

	srvA := httptest.NewServer(makeMux("tok-a-secret-value-1234567890", "tenant-A"))
	defer srvA.Close()
	srvB := httptest.NewServer(makeMux("tok-b-secret-value-1234567890", "tenant-B"))
	defer srvB.Close()

	c := NewClient(ClientOptions{
		OriginFor: func(slug string) string {
			if slug == "u_alice001" {
				return srvA.URL
			}
			return srvB.URL
		},
	})
	bindA := Binding{Profile: "u_alice001", Key: "tok-a-secret-value-1234567890"}
	bindB := Binding{Profile: "u_bob00001", Key: "tok-b-secret-value-1234567890"}

	ctx := context.Background()
	sessA, err := c.CreateSession(ctx, bindA)
	if err != nil || !strings.HasPrefix(sessA, "ant_") {
		t.Fatalf("CreateSession A: %q %v", sessA, err)
	}

	runA, err := c.CreateRun(ctx, bindA, RunRequest{
		SessionID:    sessA,
		Input:        "hi",
		Instructions: "Use OpenUI.",
		Images:       []Image{{MediaType: "image/png", Data: []byte{1, 2, 3}}},
		Model:        "m1",
		Reasoning:    "high",
	})
	if err != nil || !strings.HasPrefix(runA, "nr."+sessA+".41") {
		t.Fatalf("CreateRun A: %q %v", runA, err)
	}
	// Second run with same instructions must skip SOUL.md write (hash cached).
	if _, err := c.CreateRun(ctx, bindA, RunRequest{SessionID: sessA, Input: "hi2", Instructions: "Use OpenUI."}); err != nil {
		t.Fatalf("CreateRun A2: %v", err)
	}
	if soulWrites.Load() != 1 {
		t.Fatalf("soulWrites=%d want 1", soulWrites.Load())
	}
	if uploaded.Load() != 1 || approvalsPolls.Load() < 2 {
		t.Fatalf("uploaded=%d approvalsPolls=%d", uploaded.Load(), approvalsPolls.Load())
	}

	var gotDelta, gotApproval, gotTerminal string
	if err := c.StreamEvents(ctx, bindA, runA, func(ev Event) error {
		n := Normalize(ev)
		switch n.Kind {
		case KindDelta:
			gotDelta = n.Text
		case KindApproval:
			gotApproval = n.PromptID
		case KindTerminal:
			gotTerminal = n.Output
		}
		return nil
	}); err != nil {
		t.Fatalf("StreamEvents A: %v", err)
	}
	if gotDelta != "hello from tenant-A" || gotApproval != "appr_1" || gotTerminal != "hello from tenant-A" {
		t.Fatalf("unexpected stream values: delta=%q appr=%q term=%q", gotDelta, gotApproval, gotTerminal)
	}

	// Tenant B must talk to srvB, never srvA.
	sessB, _ := c.CreateSession(ctx, bindB)
	runB, _ := c.CreateRun(ctx, bindB, RunRequest{SessionID: sessB, Input: "hi"})
	stB, err := c.GetRun(ctx, bindB, runB)
	if err != nil || stB.Output != "hello from tenant-B" || stB.Usage == nil || stB.Usage.Input != 12 {
		t.Fatalf("GetRun B: %+v err=%v", stB, err)
	}

	// Steer on non-running turn -> CodeSteerRefused.
	if err := c.SteerRun(ctx, bindA, runA, "faster"); CodeOf(err) != CodeSteerRefused {
		t.Fatalf("SteerRun finished expected CodeSteerRefused, got %v", err)
	}

	// Approvals: allow-once succeeds, conflict -> CodePromptStale.
	if err := c.RespondApproval(ctx, bindA, runA, "appr_1", nil, "once"); err != nil {
		t.Fatalf("RespondApproval: %v", err)
	}
	if err := c.RespondApproval(ctx, bindA, runA, "stale_1", nil, "deny"); CodeOf(err) != CodePromptStale {
		t.Fatalf("stale approval expected CodePromptStale, got %v", err)
	}

	// Stop & DeleteSession
	if err := c.StopRun(ctx, bindA, runA); err != nil {
		t.Fatalf("StopRun: %v", err)
	}
	if err := c.DeleteSession(ctx, bindA, sessA); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if err := c.DeleteSession(ctx, bindA, "missing"); !errors.Is(err, ErrSessionGone) {
		t.Fatalf("DeleteSession missing expected ErrSessionGone, got %v", err)
	}
}

func TestJobsLifecycle(t *testing.T) {
	paused := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/cron":
			_, _ = fmt.Fprintf(w, `{"jobs":[{"id":"cron_1234","agentId":"assistant","name":"daily","enabled":%t,"trigger":{"kind":"cron","expr":"0 9 * * *"},"payload":{"kind":"agentTurn","message":"hi"},"describes":"09:00 UTC"}],"timezone":"UTC"}`, !paused)
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/cron":
			_, _ = w.Write([]byte(`{"job":{"id":"cron_1234","agentId":"assistant","name":"daily","enabled":true,"trigger":{"kind":"cron","expr":"0 9 * * *"},"payload":{"kind":"agentTurn","message":"hi"},"describes":"09:00 UTC"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/cron/cron_1234/pause":
			paused = true
			_, _ = w.Write([]byte(`{"job":{"id":"cron_1234","agentId":"assistant","name":"daily","enabled":false,"trigger":{"kind":"cron","expr":"0 9 * * *"},"payload":{"kind":"agentTurn","message":"hi"},"describes":"09:00 UTC"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/cron/cron_1234":
			_, _ = w.Write([]byte(`{"job":{"id":"cron_1234","agentId":"assistant","name":"daily","enabled":false,"trigger":{"kind":"cron","expr":"0 9 * * *"},"payload":{"kind":"agentTurn","message":"hi"},"describes":"09:00 UTC"}}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/api/control/cron/cron_1234":
			_, _ = w.Write([]byte(`{"ok":true,"id":"cron_1234"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"no such job"}`))
		}
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-alice"}
	ctx := context.Background()

	j, err := c.CreateJob(ctx, b, "daily", "0 9 * * *", "hi")
	if err != nil || j.ID != "cron_1234" || j.Enabled {
		t.Fatalf("CreateJob: %+v err=%v", j, err)
	}
	list, err := c.ListJobs(ctx, b)
	if err != nil || len(list) != 1 || list[0].Schedule.Expr != "0 9 * * *" {
		t.Fatalf("ListJobs: %+v err=%v", list, err)
	}
	if err := c.DeleteJob(ctx, b, "cron_1234"); err != nil {
		t.Fatalf("DeleteJob: %v", err)
	}
	if _, err := c.GetJob(ctx, b, "cron_missing"); !errors.Is(err, ErrJobGone) {
		t.Fatalf("GetJob missing expected ErrJobGone, got %v", err)
	}
}

func TestHelperAndMediaClientAndIDOR(t *testing.T) {
	provSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/provision":
			_, _ = w.Write([]byte(`{"profile":"u_alice001","key":"0123456789abcdef0123456789abcdef","endpoint":"http://antares-nouride-u_alice001:18254"}`))
		case "/rotate":
			w.WriteHeader(http.StatusNotFound)
		case "/stop", "/deprovision":
			_, _ = w.Write([]byte(`{"profile":"u_alice001","status":"ok"}`))
		}
	}))
	defer provSrv.Close()

	h, err := NewHelper(provSrv.URL, strings.Repeat("t", 32), nil)
	if err != nil {
		t.Fatal(err)
	}
	cred, err := h.Provision(context.Background(), "u_alice001", Policy{Toolsets: []string{"web", "memory"}})
	if err != nil || cred.Profile != "u_alice001" || cred.Endpoint == "" {
		t.Fatalf("Provision: %+v err=%v", cred, err)
	}
	if _, err := h.Rotate(context.Background(), "u_alice001", Policy{}); !errors.Is(err, ErrNotProvisioned) {
		t.Fatalf("Rotate expected ErrNotProvisioned, got %v", err)
	}
	if err := h.Stop(context.Background(), "u_alice001"); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if err := h.Deprovision(context.Background(), "u_alice001"); err != nil {
		t.Fatalf("Deprovision: %v", err)
	}

	var mediaCalls atomic.Int32
	mediaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mediaCalls.Add(1)
		if r.URL.Path == "/internal/media/u_alice001/0123456789abcdef0123456789abcdef.png" {
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("PNGDATA"))
			return
		}
		if r.URL.Path == "/internal/config/models" {
			_, _ = w.Write([]byte(`{"imageModel":"img1","videoModel":"vid1","effectiveImageModel":"img1","effectiveVideoModel":"vid1","defaultImageModel":"d1","defaultVideoModel":"d2"}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer mediaSrv.Close()

	mc, err := NewMediaClient(mediaSrv.URL, strings.Repeat("m", 32), nil)
	if err != nil {
		t.Fatal(err)
	}
	// Cross-tenant path must be refused WITHOUT making any HTTP call.
	if _, _, err := mc.Media(context.Background(), "u_alice001", "/u_bob00001/0123456789abcdef0123456789abcdef.png"); !errors.Is(err, ErrMediaNotFound) {
		t.Fatalf("cross-tenant Media expected ErrMediaNotFound, got %v", err)
	}
	if mediaCalls.Load() != 0 {
		t.Fatalf("cross-tenant Media made %d HTTP calls, want 0", mediaCalls.Load())
	}
	data, mt, err := mc.Media(context.Background(), "u_alice001", "/u_alice001/0123456789abcdef0123456789abcdef.png")
	if err != nil || string(data) != "PNGDATA" || mt != "image/png" {
		t.Fatalf("Media happy path failed: %q %q %v", data, mt, err)
	}
	mv, err := mc.SetModels(context.Background(), "img1", "vid1")
	if err != nil || mv.ImageModel != "img1" {
		t.Fatalf("SetModels: %+v err=%v", mv, err)
	}
}

func TestToolsetListsMatchProvisioner(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tools", "nouride-provisioner", "policy.go"))
	if err != nil {
		t.Fatalf("read policy.go: %v", err)
	}
	src := string(raw)
	extract := func(varName string) []string {
		re := regexp.MustCompile(`(?s)var ` + varName + `\s*=\s*\[\]string\{(.*?)\}`)
		m := re.FindStringSubmatch(src)
		if len(m) < 2 {
			t.Fatalf("missing %s in policy.go", varName)
		}
		qre := regexp.MustCompile(`"([^"]+)"`)
		var out []string
		for _, q := range qre.FindAllStringSubmatch(m[1], -1) {
			out = append(out, q[1])
		}
		return out
	}
	if got := extract("offeredToolsets"); !slices.Equal(got, OfferedToolsets) {
		t.Fatalf("offeredToolsets drift: provisioner=%v nouride=%v", got, OfferedToolsets)
	}
	if got := extract("defaultAllowedToolsets"); !slices.Equal(got, DefaultAllowedToolsets) {
		t.Fatalf("defaultAllowedToolsets drift: provisioner=%v nouride=%v", got, DefaultAllowedToolsets)
	}
	if got := extract("floorDeniedTools"); !slices.Equal(got, DeniedToolsets) {
		t.Fatalf("floorDeniedTools drift: provisioner=%v nouride=%v", got, DeniedToolsets)
	}
	if got := extract("assistantHandedTools"); !slices.Equal(got, daemonHandedTools) {
		t.Fatalf("handed tools drift: provisioner=%v nouride=%v", got, daemonHandedTools)
	}

	// Verify per-toolset built-in tool expansions stay aligned between policy.go and ExpectedToolsForToolsets.
	for _, ts := range []string{"web", "memory", "notes", "files", "cron", "skills"} {
		re := regexp.MustCompile(`(?s)case "` + ts + `":(.*?)(?:case |default:|\n\t\t\})`)
		m := re.FindStringSubmatch(src)
		if len(m) < 2 {
			t.Fatalf("missing switch case %q in policy.go", ts)
		}
		addRe := regexp.MustCompile(`add\(([^)]+)\)`)
		var provTools []string
		if am := addRe.FindStringSubmatch(m[1]); len(am) >= 2 {
			for _, q := range regexp.MustCompile(`"([^"]+)"`).FindAllStringSubmatch(am[1], -1) {
				provTools = append(provTools, q[1])
			}
		}
		gotExp := ExpectedToolsForToolsets([]string{ts})
		extra := 0
		if ts == "memory" {
			// The provisioner keeps writing 0.8.61 names; the verifier also accepts 0.8.70's merged names.
			extra = 2
			for _, alias := range []string{"memory", "person"} {
				if !gotExp[alias] {
					t.Fatalf("toolset memory missing 0.8.70 alias %q in ExpectedToolsForToolsets", alias)
				}
			}
		}
		if len(gotExp) != len(provTools)+extra {
			t.Fatalf("toolset %s tool count drift: expected=%v provisioner=%v", ts, gotExp, provTools)
		}
		for _, tool := range provTools {
			if !gotExp[tool] {
				t.Fatalf("toolset %s missing tool %q in ExpectedToolsForToolsets", ts, tool)
			}
		}
	}
	if got := ExpectedToolsForToolsets([]string{"image_gen"}); !got["media__image_generate"] || len(got) != 1 {
		t.Fatalf("image_gen expected tools = %v", got)
	}
	if got := ExpectedToolsForToolsets([]string{"video_gen"}); !got["media__video_generate"] || len(got) != 1 {
		t.Fatalf("video_gen expected tools = %v", got)
	}
	_ = io.Discard
	_ = time.Second
}

func TestAdvertisesAndRespondClarify(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-nouride-token") != "tok-alice-secret" {
			http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/api/control/status" {
			_, _ = w.Write([]byte(`{"status":"ok","agents":[]}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-alice-secret"}

	ok, err := c.Advertises(context.Background(), b, "run_approval")
	if err != nil || !ok {
		t.Fatalf("run_approval = (%v, %v), want (true, nil)", ok, err)
	}
	ok, err = c.Advertises(context.Background(), b, "run_clarify")
	if err != nil || ok {
		t.Fatalf("run_clarify = (%v, %v), want (false, nil)", ok, err)
	}
	if _, err := c.Advertises(context.Background(), Binding{Profile: "u_alice001", Key: "wrong"}, "run_approval"); CodeOf(err) != CodeTenantNotReady {
		t.Fatalf("bad token code = %q, want %s", CodeOf(err), CodeTenantNotReady)
	}
	if err := c.RespondClarify(context.Background(), b, "nr.chat1.0", "ask-1", nil, "yes"); CodeOf(err) != CodeCapabilityNA {
		t.Fatalf("RespondClarify code = %q, want %s", CodeOf(err), CodeCapabilityNA)
	}
}

func TestNormalizeTurnReplyTruncation(t *testing.T) {
	for _, tc := range []struct {
		name string
		data string
		want string
	}{
		{
			name: "truncated",
			data: `{"kind":"turn","data":{"phase":"end","status":"done","reply":"short","replyChars":5000}}`,
			want: "",
		},
		{
			name: "exact",
			data: `{"kind":"turn","data":{"phase":"end","status":"done","reply":"exact","replyChars":5}}`,
			want: "exact",
		},
		{
			name: "absent_replyChars",
			data: `{"kind":"turn","data":{"phase":"end","status":"done","reply":"plain"}}`,
			want: "plain",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Normalize(Event{Name: "message", Data: []byte(tc.data)})
			if got.Kind != KindTerminal || got.Output != tc.want {
				t.Fatalf("Normalize = %+v, want KindTerminal with Output=%q", got, tc.want)
			}
		})
	}
}

func TestGetRunReturnsFullLongReplyFromTurns(t *testing.T) {
	longReply := strings.Repeat("x", 5000)
	sid := nourideSessionID("ant_s1")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/sessions/"+sid+"/live":
			_, _ = w.Write([]byte(`{"turn":null}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/sessions/"+sid+"/turns":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"turns": []map[string]any{
					{"status": "done", "reply": longReply, "model": "hy4-flash", "inputTokens": 100, "outputTokens": 1500},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-a-secret-value-1234567890"}
	st, err := c.GetRun(context.Background(), b, "nr.ant_s1.0")
	if err != nil {
		t.Fatalf("GetRun: %v", err)
	}
	if st.State != StateCompleted || len([]rune(st.Output)) != 5000 || st.Output != longReply {
		t.Fatalf("GetRun = (state=%q len=%d), want completed with 5000 runes", st.State, len([]rune(st.Output)))
	}
}

func newSoulFakeServer(t *testing.T, initialSoul string) (*httptest.Server, *string, *atomic.Int32) {
	t.Helper()
	var mu sync.Mutex
	soul := initialSoul
	var writes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/agents/assistant/files/SOUL.md":
			mu.Lock()
			cur := soul
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]string{"content": cur})
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/agents/assistant/files/SOUL.md":
			var body struct {
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			soul = body.Content
			mu.Unlock()
			writes.Add(1)
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/mcp":
			_, _ = w.Write([]byte(`{"servers":[]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/approvals":
			_, _ = w.Write([]byte(`{"approvals":[]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/events":
			_, _ = w.Write([]byte(`{"latest":1}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/chat/send":
			_, _ = w.Write([]byte(`{"chatId":"ant_s1"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &soul, &writes
}

func TestCreateRunResetsSoulWhenIdle(t *testing.T) {
	b := Binding{Profile: "u_alice001", Key: "tok-a-secret-value-1234567890"}

	t.Run("in_process_custom_then_default", func(t *testing.T) {
		srv, soul, _ := newSoulFakeServer(t, "")
		c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
		if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s1", Input: "check", Instructions: "blog-check v3"}); err != nil {
			t.Fatalf("CreateRun with instructions: %v", err)
		}
		if !strings.Contains(*soul, "blog-check v3") {
			t.Fatalf("SOUL.md = %q, want blog-check v3", *soul)
		}
		if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s1", Input: "plain chat"}); err != nil {
			t.Fatalf("CreateRun reset soul: %v", err)
		}
		if !strings.Contains(*soul, defaultSoulInstructions) || strings.Contains(*soul, "blog-check v3") {
			t.Fatalf("SOUL.md after empty Instructions = %q, want default reset", *soul)
		}
	})

	t.Run("cross_restart_seeds_custom_and_resets", func(t *testing.T) {
		srv, soul, writes := newSoulFakeServer(t, "# SOUL\n\nblog-check leftover\n")
		c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
		if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s1", Input: "plain chat"}); err != nil {
			t.Fatalf("CreateRun: %v", err)
		}
		if writes.Load() != 1 || !strings.Contains(*soul, defaultSoulInstructions) {
			t.Fatalf("writes=%d soul=%q, want 1 write resetting to default", writes.Load(), *soul)
		}
	})

	t.Run("cross_restart_default_skips_write", func(t *testing.T) {
		srv, _, writes := newSoulFakeServer(t, "# SOUL\n\n"+defaultSoulInstructions+"\n")
		c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
		if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s1", Input: "plain chat"}); err != nil {
			t.Fatalf("CreateRun: %v", err)
		}
		if writes.Load() != 0 {
			t.Fatalf("writes=%d, want 0 when SOUL.md is already default", writes.Load())
		}
	})
}

func TestCreateRunSkipsSoulResetWhileRunActive(t *testing.T) {
	var mu sync.Mutex
	soul := ""
	var streamCalls atomic.Int32
	var liveCalls atomic.Int32
	sid1 := nourideSessionID("ant_s1")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/agents/assistant/files/SOUL.md":
			var body struct {
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			soul = body.Content
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/mcp":
			_, _ = w.Write([]byte(`{"servers":[]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/approvals":
			_, _ = w.Write([]byte(`{"approvals":[]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/events":
			_, _ = w.Write([]byte(`{"latest":1}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/chat/send":
			var body struct {
				ChatID string `json:"chatId"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]string{"chatId": body.ChatID})
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/approvals/apr_1/allow-once":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/sessions/"+sid1+"/live":
			liveCalls.Add(1)
			_, _ = w.Write([]byte(`{"turn":{"status":"running"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/events/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if streamCalls.Add(1) == 1 {
				// First stream drops before terminal event to simulate reconnect gap.
				return
			}
			_, _ = w.Write([]byte("event: message\ndata: {\"seq\":2,\"kind\":\"turn\",\"data\":{\"phase\":\"end\",\"status\":\"done\",\"reply\":\"ok\"}}\n\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{
		OriginFor:  func(string) string { return srv.URL },
		StreamIdle: 5 * time.Second,
		StreamMax:  10 * time.Second,
	})
	b := Binding{Profile: "u_alice001", Key: "tok-a-secret-value-1234567890"}

	runID, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s1", Input: "check", Instructions: "blog-check active"})
	if err != nil {
		t.Fatalf("CreateRun custom: %v", err)
	}

	// Window 1: after CreateRun returns, before StreamEvents is entered.
	if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s2", Input: "before stream"}); err != nil {
		t.Fatalf("CreateRun before stream: %v", err)
	}
	mu.Lock()
	beforeStream := soul
	mu.Unlock()
	if !strings.Contains(beforeStream, "blog-check active") || liveCalls.Load() == 0 {
		t.Fatalf("before stream: soul=%q liveCalls=%d, want active instruction preserved", beforeStream, liveCalls.Load())
	}

	// Window 2: between StreamEvents reconnect attempts (EOF without terminal event), plus SteerRun and RespondApproval.
	if err := c.StreamEvents(context.Background(), b, runID, func(Event) error { return nil }); err != nil {
		t.Fatalf("StreamEvents first attempt: %v", err)
	}
	if err := c.SteerRun(context.Background(), b, runID, "keep going"); err != nil {
		t.Fatalf("SteerRun: %v", err)
	}
	if err := c.RespondApproval(context.Background(), b, runID, "apr_1", nil, "once"); err != nil {
		t.Fatalf("RespondApproval: %v", err)
	}
	if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s2", Input: "between streams"}); err != nil {
		t.Fatalf("CreateRun between streams: %v", err)
	}
	mu.Lock()
	betweenStreams := soul
	mu.Unlock()
	if !strings.Contains(betweenStreams, "blog-check active") {
		t.Fatalf("between streams: soul=%q, want active instruction preserved", betweenStreams)
	}

	// Window 3: after terminal event, markRunDone clears the run so no /live check is needed.
	if err := c.StreamEvents(context.Background(), b, runID, func(Event) error { return nil }); err != nil {
		t.Fatalf("StreamEvents terminal attempt: %v", err)
	}
	liveBeforeAfter := liveCalls.Load()
	if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s2", Input: "after terminal"}); err != nil {
		t.Fatalf("CreateRun after terminal: %v", err)
	}
	mu.Lock()
	after := soul
	mu.Unlock()
	if !strings.Contains(after, defaultSoulInstructions) || strings.Contains(after, "blog-check active") {
		t.Fatalf("SOUL.md after terminal = %q, want default reset", after)
	}
	if liveCalls.Load() != liveBeforeAfter {
		t.Fatalf("expected 0 /live calls after terminal event, got %d", liveCalls.Load()-liveBeforeAfter)
	}
}

func TestCreateRunPrunesStaleRunAfterRepeatedProbeErrors(t *testing.T) {
	var mu sync.Mutex
	soul := ""
	var liveCalls atomic.Int32
	sid1 := nourideSessionID("ant_s1")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/agents/assistant/files/SOUL.md":
			var body struct {
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			soul = body.Content
			mu.Unlock()
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/mcp":
			_, _ = w.Write([]byte(`{"servers":[]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/approvals":
			_, _ = w.Write([]byte(`{"approvals":[]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/events":
			_, _ = w.Write([]byte(`{"latest":1}`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/chat/send":
			var body struct {
				ChatID string `json:"chatId"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]string{"chatId": body.ChatID})
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/sessions/"+sid1+"/live":
			liveCalls.Add(1)
			http.Error(w, "boom", http.StatusInternalServerError)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-a-secret-value-1234567890"}

	if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s1", Input: "check", Instructions: "blog-check stale"}); err != nil {
		t.Fatalf("CreateRun custom: %v", err)
	}

	// Calls 1 and 2 hit /live errors below maxActiveRunProbeFailures and preserve custom SOUL.md.
	for i := 1; i <= 2; i++ {
		if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s2", Input: "plain"}); err != nil {
			t.Fatalf("CreateRun #%d: %v", i, err)
		}
		mu.Lock()
		cur := soul
		mu.Unlock()
		if !strings.Contains(cur, "blog-check stale") {
			t.Fatalf("call #%d: soul=%q, want blog-check stale preserved", i, cur)
		}
	}

	// Call 3 reaches maxActiveRunProbeFailures, prunes the stale run, and resets SOUL.md.
	if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s2", Input: "plain"}); err != nil {
		t.Fatalf("CreateRun #3: %v", err)
	}
	mu.Lock()
	afterPrune := soul
	mu.Unlock()
	if !strings.Contains(afterPrune, defaultSoulInstructions) || strings.Contains(afterPrune, "blog-check stale") {
		t.Fatalf("after prune: soul=%q, want default reset", afterPrune)
	}

	// Call 4 must make 0 /live calls because the stale run was pruned.
	beforeFourth := liveCalls.Load()
	if _, err := c.CreateRun(context.Background(), b, RunRequest{SessionID: "ant_s2", Input: "plain"}); err != nil {
		t.Fatalf("CreateRun #4: %v", err)
	}
	if liveCalls.Load() != beforeFourth {
		t.Fatalf("expected 0 /live calls after prune, got %d", liveCalls.Load()-beforeFourth)
	}
}

func TestDefaultSoulMatchesProvisioner(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "tools", "nouride-provisioner", "docker.go"))
	if err != nil {
		t.Fatalf("read provisioner docker.go: %v", err)
	}
	want := fmt.Sprintf("%q", "# SOUL\n\n"+defaultSoulInstructions+"\n")
	if !strings.Contains(string(raw), want) {
		t.Fatalf("tools/nouride-provisioner/docker.go does not contain %s", want)
	}
}

func TestBlogCheckAgentRoutingAndFallback(t *testing.T) {
	hasBlogCheck := true
	var statusCalls int
	var sawAgents []string
	var sawSoulPaths []string
	var deletedPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/status":
			statusCalls++
			agents := []map[string]any{{"id": "assistant", "enabled": true}}
			if hasBlogCheck {
				agents = append(agents, map[string]any{"id": "blog-check", "enabled": true})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "agents": agents})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/files/SOUL.md"):
			if !hasBlogCheck && strings.Contains(r.URL.Path, "/agents/blog-check/") {
				http.NotFound(w, r)
				return
			}
			sawSoulPaths = append(sawSoulPaths, r.URL.Path)
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/mcp":
			_, _ = io.WriteString(w, `{"servers":[]}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/approvals":
			_, _ = io.WriteString(w, `{"approvals":[]}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/events":
			_, _ = io.WriteString(w, `{"latest":7}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/chat/send":
			var in map[string]any
			_ = json.NewDecoder(r.Body).Decode(&in)
			if a, _ := in["agent"].(string); a != "" {
				if !hasBlogCheck && a == "blog-check" {
					http.NotFound(w, r)
					return
				}
				sawAgents = append(sawAgents, a)
			}
			cid, _ := in["chatId"].(string)
			_ = json.NewEncoder(w).Encode(map[string]any{"sessionId": "ses_ok", "chatId": cid})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/control/sessions/"):
			deletedPath = r.URL.Path
			_, _ = io.WriteString(w, `{"ok":true}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-123"}
	ctx := context.Background()

	runID, err := c.CreateRun(ctx, b, RunRequest{
		SessionID:    "ant_abc",
		Agent:        AgentBlogCheck,
		Input:        "check post",
		Instructions: "Check carefully",
	})
	if err != nil {
		t.Fatalf("CreateRun(blog-check): %v", err)
	}
	if !strings.HasPrefix(runID, "nr.blog-check.ant_abc.") {
		t.Fatalf("runID = %q, want nr.blog-check.ant_abc.*", runID)
	}
	if len(sawAgents) != 1 || sawAgents[0] != "blog-check" {
		t.Fatalf("sawAgents = %v, want [blog-check]", sawAgents)
	}
	if len(sawSoulPaths) != 1 || sawSoulPaths[0] != "/api/control/agents/blog-check/files/SOUL.md" {
		t.Fatalf("sawSoulPaths = %v", sawSoulPaths)
	}
	sid := SessionForRun(runID, "ant_abc")
	if sid != "ses_blog-check:web:dashboard:ant_abc" {
		t.Fatalf("SessionForRun = %q", sid)
	}
	if err := c.DeleteSession(ctx, b, sid); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if !strings.Contains(deletedPath, "ses_blog-check") {
		t.Fatalf("deletedPath = %q, want ses_blog-check", deletedPath)
	}

	// Second call for the same profile uses the cached positive agent check without hitting /api/control/status again.
	if _, err := c.CreateRun(ctx, b, RunRequest{
		SessionID: "ant_abc2",
		Agent:     AgentBlogCheck,
		Input:     "check second post",
	}); err != nil {
		t.Fatalf("CreateRun(blog-check cached): %v", err)
	}
	if statusCalls != 1 {
		t.Fatalf("statusCalls = %d, want 1 (positive hasAgent should be cached)", statusCalls)
	}

	// If blog-check disappears while cached on the same profile, 404 invalidates the cache and falls back to assistant.
	hasBlogCheck = false
	runID2, err := c.CreateRun(ctx, b, RunRequest{
		SessionID:    "ant_def",
		Agent:        AgentBlogCheck,
		Input:        "check post",
		Instructions: "Check carefully",
	})
	if err != nil {
		t.Fatalf("CreateRun fallback: %v", err)
	}
	if !strings.HasPrefix(runID2, "nr.ant_def.") {
		t.Fatalf("fallback runID = %q, want nr.ant_def.*", runID2)
	}
	if sawAgents[2] != "assistant" {
		t.Fatalf("fallback agent = %q, want assistant", sawAgents[2])
	}

	// Next call on the same profile re-queries /api/control/status instead of hitting a stale cache.
	if _, err := c.CreateRun(ctx, b, RunRequest{
		SessionID: "ant_ghi",
		Agent:     AgentBlogCheck,
		Input:     "check post again",
	}); err != nil {
		t.Fatalf("CreateRun post-invalidation: %v", err)
	}
	if statusCalls != 2 {
		t.Fatalf("statusCalls = %d, want 2 after cache invalidation", statusCalls)
	}
	if sawAgents[3] != "assistant" {
		t.Fatalf("post-invalidation agent = %q, want assistant", sawAgents[3])
	}
}

func TestNormalizeCompactRetryAndNativeAPIs(t *testing.T) {
	if n := Normalize(Event{Name: "message", Data: []byte(`{"kind":"compact","data":{"phase":"start"}}`)}); n.Kind != KindStatus || n.Text == "" {
		t.Fatalf("compact start = %+v", n)
	}
	if n := Normalize(Event{Name: "message", Data: []byte(`{"kind":"compact","data":{"phase":"done"}}`)}); n.Kind != KindStatus || n.Text != "" {
		t.Fatalf("compact done = %+v", n)
	}
	if n := Normalize(Event{Name: "message", Data: []byte(`{"kind":"retry","data":{"reason":"fallback"}}`)}); n.Kind != KindStatus || !strings.Contains(n.Text, "fallback") {
		t.Fatalf("retry fallback = %+v", n)
	}
	if n := Normalize(Event{Name: "message", Data: []byte(`{"kind":"reasoning","data":{"text":"secret"}}`)}); n.Kind != KindIgnore {
		t.Fatalf("reasoning leaked: %+v", n)
	}

	var savedMem string
	var deletedEp string
	var toggledSkill string
	var savedNotes string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/memory/agents/assistant":
			_, _ = io.WriteString(w, `{"content":"# MEMORY\n- Prefers Go\n","exists":true}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/memory/people":
			_, _ = io.WriteString(w, `{"people":[{"key":"alice","name":"Alice","facts":3}]}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/memory/episodes":
			_, _ = io.WriteString(w, `{"episodes":[{"id":"ep_1","date":"2026-12-06","summary":"Discussed Nouride","status":"summarized"}]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/agents/assistant/files/MEMORY.md":
			var in struct{ Content string }
			_ = json.NewDecoder(r.Body).Decode(&in)
			savedMem = in.Content
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/control/memory/episodes/ep_1":
			deletedEp = "ep_1"
			_, _ = io.WriteString(w, `{"id":"ep_1"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/agents/assistant/skills":
			_, _ = io.WriteString(w, `{"skills":[{"name":"research","description":"Web research","scope":"builtin","enabled":true,"toggleable":true}]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/skills/research/agents/assistant":
			toggledSkill = "research"
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/knowledge":
			_, _ = io.WriteString(w, `{"collections":[{"id":"col1","name":"Docs","description":"Project","documents":1,"sections":2}]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/knowledge":
			_, _ = io.WriteString(w, `{"collection":{"id":"col2","name":"Notes","description":"Mine"}}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/knowledge/col1/documents":
			_, _ = io.WriteString(w, `{"documents":[{"path":"readme.md","title":"Readme","status":"indexed","bytes":42}]}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/control/knowledge/col1/documents":
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"saved":[{"path":"note.md","status":"indexed"}]}`)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/control/knowledge/col1/documents":
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodDelete && r.URL.Path == "/api/control/knowledge/col1":
			_, _ = io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/knowledge/search":
			_, _ = io.WriteString(w, `{"hits":[{"collection":"col1","collectionName":"Docs","path":"readme.md","trail":"Intro","text":"Hello world"}]}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/control/cron/job_1234":
			_, _ = io.WriteString(w, `{"job":{"id":"job_1234"},"runs":[{"id":"run_1","startedAt":1700000000000,"finishedAt":1700000005000,"status":"success","result":"ok"}]}`)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/notes"):
			_ = json.NewEncoder(w).Encode(map[string]any{"text": savedNotes, "tasks": []map[string]any{{"text": "Step 1", "done": true}}, "plan": "Plan A"})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/notes"):
			var in struct{ Text string }
			_ = json.NewDecoder(r.Body).Decode(&in)
			savedNotes = in.Text
			_, _ = io.WriteString(w, `{"ok":true}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-123"}
	ctx := context.Background()

	mem, err := c.Memory(ctx, b)
	if err != nil || !mem.Editable || len(mem.User) != 1 || len(mem.Memory) != 1 || len(mem.Episodes) != 1 {
		t.Fatalf("Memory = %+v err=%v", mem, err)
	}
	if err := c.SaveMemory(ctx, b, "- New note"); err != nil || savedMem != "- New note" {
		t.Fatalf("SaveMemory err=%v saved=%q", err, savedMem)
	}
	if err := c.DeleteMemoryEpisode(ctx, b, "ep_1"); err != nil || deletedEp != "ep_1" {
		t.Fatalf("DeleteMemoryEpisode err=%v deleted=%q", err, deletedEp)
	}
	skills, err := c.Skills(ctx, b)
	if err != nil || len(skills) != 1 || !skills[0].Toggleable || skills[0].Enabled == nil || !*skills[0].Enabled {
		t.Fatalf("Skills = %+v err=%v", skills, err)
	}
	if err := c.SetSkillEnabled(ctx, b, "research", false); err != nil || toggledSkill != "research" {
		t.Fatalf("SetSkillEnabled err=%v toggled=%q", err, toggledSkill)
	}
	if cols, err := c.ListKnowledge(ctx, b); err != nil || len(cols) != 1 {
		t.Fatalf("ListKnowledge = %+v err=%v", cols, err)
	}
	if col, err := c.CreateKnowledge(ctx, b, "Notes", "Mine"); err != nil || col.ID != "col2" {
		t.Fatalf("CreateKnowledge = %+v err=%v", col, err)
	}
	if docs, err := c.ListKnowledgeDocs(ctx, b, "col1"); err != nil || len(docs) != 1 {
		t.Fatalf("ListKnowledgeDocs = %+v err=%v", docs, err)
	}
	if saved, err := c.AddKnowledgeText(ctx, b, "col1", "note", "body"); err != nil || len(saved) != 1 {
		t.Fatalf("AddKnowledgeText = %+v err=%v", saved, err)
	}
	if saved, err := c.AddKnowledgeFile(ctx, b, "col1", "doc.txt", []byte("hello")); err != nil || len(saved) != 1 {
		t.Fatalf("AddKnowledgeFile = %+v err=%v", saved, err)
	}
	if err := c.DeleteKnowledgeDoc(ctx, b, "col1", "../escape"); !errors.Is(err, ErrKnowledgeBadInput) {
		t.Fatalf("expected ErrKnowledgeBadInput for traversal, got %v", err)
	}
	if err := c.DeleteKnowledgeDoc(ctx, b, "col1", "note.md"); err != nil {
		t.Fatalf("DeleteKnowledgeDoc: %v", err)
	}
	if err := c.DeleteKnowledge(ctx, b, "col1"); err != nil {
		t.Fatalf("DeleteKnowledge: %v", err)
	}
	if hits, err := c.SearchKnowledge(ctx, b, "hello", ""); err != nil || len(hits) != 1 {
		t.Fatalf("SearchKnowledge = %+v err=%v", hits, err)
	}
	if runs, err := c.ListJobRuns(ctx, b, "job_1234"); err != nil || len(runs) != 1 || runs[0].Status != "success" {
		t.Fatalf("ListJobRuns = %+v err=%v", runs, err)
	}
	if notes, err := c.PutSessionNotes(ctx, b, "ant_123", "my note"); err != nil || notes.Text != "my note" || len(notes.Tasks) != 1 {
		t.Fatalf("PutSessionNotes = %+v err=%v", notes, err)
	}
}
