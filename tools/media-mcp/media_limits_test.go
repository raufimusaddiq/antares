package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newHarnessWithOptions(t *testing.T, upstream http.Handler, opts KenariOptions) *harness {
	t.Helper()
	dir := t.TempDir()
	store, err := NewStore(dir)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	up := httptest.NewServer(withModelList(upstream))
	t.Cleanup(up.Close)
	if opts.PollInterval <= 0 {
		opts.PollInterval = 2 * time.Millisecond
	}
	if opts.PollDeadline <= 0 {
		opts.PollDeadline = 2 * time.Second
	}
	kenari, err := NewKenariClient(up.URL, testUpstreamKey, opts)
	if err != nil {
		t.Fatalf("NewKenariClient: %v", err)
	}
	srv := NewServer(testTokenSecret, testInternalToken, store, kenari, "testrev")
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	return &harness{srv: srv, store: store, dataDir: dir, ts: ts}
}

func imageOK(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"data": []map[string]any{{"b64_json": base64.StdEncoding.EncodeToString(samplePNG)}},
	})
}

func videoUpstream(poll func(w http.ResponseWriter, n int32), content func(w http.ResponseWriter, n int32)) http.Handler {
	var polls, contents atomic.Int32
	mux := http.NewServeMux()
	mux.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_test"})
	})
	mux.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		poll(w, polls.Add(1))
	})
	mux.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		if content != nil {
			content(w, contents.Add(1))
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(sampleMP4)
	})
	return mux
}

func callToolRaw(url, token, name string, args map[string]any) (text string, isErr bool, raw string, err error) {
	body, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": name, "arguments": args},
	})
	req, _ := http.NewRequest(http.MethodPost, url+"/mcp", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", false, "", err
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	raw = buf.String()
	var out struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	if json.Unmarshal([]byte(raw), &out) != nil || len(out.Result.Content) == 0 {
		return "", false, raw, nil
	}
	return out.Result.Content[0].Text, out.Result.IsError, raw, nil
}

func callTool(t *testing.T, url, token, name string, args map[string]any) (string, bool, string) {
	t.Helper()
	text, isErr, raw, err := callToolRaw(url, token, name, args)
	if err != nil {
		t.Fatalf("tool call %s: %v", name, err)
	}
	return text, isErr, raw
}

func TestUpstreamFailureReasonsAreFixedAndSafe(t *testing.T) {
	const rawMarker = "RAW_UPSTREAM_DETAIL_DO_NOT_LEAK"
	cases := []struct {
		prompt string
		status int
		body   string
		want   string
	}{
		{"CONTENT_POLICY", 400, `{"error":{"code":"content_policy_violation","message":"` + rawMarker + ` sk-secret"}}`, "content policy"},
		{"NO_CREDIT", 402, `{"error":{"type":"insufficient_quota","message":"` + rawMarker + `"}}`, "no credit"},
		{"RATE_LIMIT", 429, `{"error":{"type":"rate_limit_error","message":"` + rawMarker + `"}}`, "rate limited or busy"},
		{"BUSY_503", 503, `{"error":{"message":"` + rawMarker + `"}}`, "rate limited or busy"},
		{"BAD_REQUEST", 400, `{"error":{"code":"invalid_request_error","message":"` + rawMarker + `"}}`, "bad request"},
		{"MODEL_GONE", 404, `{"error":{"code":"model_not_found","message":"` + rawMarker + `"}}`, "model is unavailable"},
		{"TIMEOUT_504", 504, `{"error":{"message":"` + rawMarker + `"}}`, "timed out"},
		{"TIMEOUT_408", 408, `{"error":{"message":"` + rawMarker + `"}}`, "timed out"},
		{"PROVIDER_500", 500, `{"error":{"type":"server_error","message":"` + rawMarker + `"}}`, "provider error"},
		{"UNKNOWN_418", 418, `{"error":{"message":"` + rawMarker + `"}}`, "unknown reason"},
	}
	up := http.NewServeMux()
	up.HandleFunc("POST /images/generations", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		prompt, _ := body["prompt"].(string)
		for _, tc := range cases {
			if prompt == tc.prompt {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
				return
			}
		}
		imageOK(w, r)
	})
	h := newHarnessWithOptions(t, up, KenariOptions{})
	tok, _ := MintTenantToken(testTokenSecret, "u_alice001")

	for _, tc := range cases {
		text, isErr, raw := callTool(t, h.ts.URL, tok, "image_generate", map[string]any{"prompt": tc.prompt})
		if !isErr {
			t.Fatalf("%s: expected tool error, got %s", tc.prompt, raw)
		}
		if !strings.Contains(strings.ToLower(text), tc.want) {
			t.Fatalf("%s: message=%q want substring %q", tc.prompt, text, tc.want)
		}
		for _, leak := range []string{rawMarker, testUpstreamKey, tc.prompt, "sk-secret", "http://"} {
			if strings.Contains(raw, leak) || strings.Contains(text, leak) {
				t.Fatalf("%s: leaked %q in response %s", tc.prompt, leak, raw)
			}
		}
	}

	// Video job failure_reason mapping.
	reasons := []struct {
		reason string
		want   string
	}{
		{"content policy violation", "content policy"},
		{"out of credit", "no credit"},
		{"model unavailable", "model is unavailable"},
		{"something inexplicable", "unknown reason"},
	}
	for _, rc := range reasons {
		reason := rc.reason
		up := http.NewServeMux()
		up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, http.StatusOK, map[string]any{"id": "vid_reason"})
		})
		up.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, http.StatusOK, map[string]any{"status": "failed", "failure_reason": reason + " " + rawMarker})
		})
		hv := newHarnessWithOptions(t, up, KenariOptions{})
		text, isErr, raw := callTool(t, hv.ts.URL, tok, "video_generate", map[string]any{"prompt": "p"})
		if !isErr || !strings.Contains(strings.ToLower(text), rc.want) {
			t.Fatalf("failure_reason %q: text=%q raw=%s", rc.reason, text, raw)
		}
		if strings.Contains(raw, rawMarker) || strings.Contains(raw, rc.reason) {
			t.Fatalf("failure_reason leaked raw text: %s", raw)
		}
	}
}

func TestPollAndDownloadRetryThenGiveUp(t *testing.T) {
	var pollAttempts, contentAttempts atomic.Int32
	up := &http.ServeMux{}
	up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_retry"})
	})
	up.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		n := pollAttempts.Add(1)
		switch n {
		case 1:
			w.WriteHeader(http.StatusBadGateway)
		case 2:
			w.WriteHeader(http.StatusTooManyRequests)
		case 3:
			hj, ok := w.(http.Hijacker)
			if ok {
				conn, _, err := hj.Hijack()
				if err == nil {
					_ = conn.Close()
					return
				}
			}
			w.WriteHeader(http.StatusServiceUnavailable)
		case 4:
			writeJSON(w, http.StatusOK, map[string]any{"status": "rendering"})
		default:
			writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
		}
	})
	up.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		n := contentAttempts.Add(1)
		switch n {
		case 1:
			w.WriteHeader(http.StatusGatewayTimeout)
		case 2:
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(sampleMP4)
		}
	})
	h := newHarnessWithOptions(t, up, KenariOptions{})
	tok, _ := MintTenantToken(testTokenSecret, "u_alice001")
	text, isErr, raw := callTool(t, h.ts.URL, tok, "video_generate", map[string]any{"prompt": "retry me"})
	if isErr || !strings.HasPrefix(text, "Generated video: MEDIA:/u_alice001/") {
		t.Fatalf("video retry failed: text=%q raw=%s", text, raw)
	}
	if pollAttempts.Load() != 5 || contentAttempts.Load() != 3 {
		t.Fatalf("attempts poll=%d content=%d want poll=5 content=3", pollAttempts.Load(), contentAttempts.Load())
	}

	// Give up after 5 consecutive poll failures.
	var giveUpPolls atomic.Int32
	upFail := http.NewServeMux()
	upFail.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_giveup"})
	})
	upFail.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		giveUpPolls.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	})
	upFail.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		t.Error("download must not run after poll failures")
	})
	hf := newHarnessWithOptions(t, upFail, KenariOptions{PollDeadline: 5 * time.Second})
	text, isErr, _ = callTool(t, hf.ts.URL, tok, "video_generate", map[string]any{"prompt": "fail polls"})
	if !isErr || giveUpPolls.Load() != 5 {
		t.Fatalf("poll give-up: isErr=%v count=%d text=%q", isErr, giveUpPolls.Load(), text)
	}

	// Give up after 5 consecutive download failures.
	var dlPolls, dlGets atomic.Int32
	upDL := http.NewServeMux()
	upDL.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_dl"})
	})
	upDL.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		dlPolls.Add(1)
		writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
	})
	upDL.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		dlGets.Add(1)
		w.WriteHeader(http.StatusTooManyRequests)
	})
	hd := newHarnessWithOptions(t, upDL, KenariOptions{})
	text, isErr, _ = callTool(t, hd.ts.URL, tok, "video_generate", map[string]any{"prompt": "fail download"})
	if !isErr || dlGets.Load() != 5 || !strings.Contains(strings.ToLower(text), "rate limited") {
		t.Fatalf("download give-up: isErr=%v gets=%d text=%q", isErr, dlGets.Load(), text)
	}
	if dlPolls.Load() != 1 {
		t.Fatalf("polls=%d want 1", dlPolls.Load())
	}
}

func TestCreationPostIsNeverRetried(t *testing.T) {
	var imagePosts, videoPosts atomic.Int32
	up := http.NewServeMux()
	up.HandleFunc("POST /images/generations", func(w http.ResponseWriter, r *http.Request) {
		imagePosts.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		n := videoPosts.Add(1)
		if n == 1 {
			hj, ok := w.(http.Hijacker)
			if ok {
				conn, _, err := hj.Hijack()
				if err == nil {
					_ = conn.Close()
					return
				}
			}
		}
		w.WriteHeader(http.StatusBadGateway)
	})
	h := newHarnessWithOptions(t, up, KenariOptions{})
	tok, _ := MintTenantToken(testTokenSecret, "u_alice001")

	if _, isErr, _ := callTool(t, h.ts.URL, tok, "image_generate", map[string]any{"prompt": "img"}); !isErr {
		t.Fatal("expected image creation error")
	}
	if imagePosts.Load() != 1 {
		t.Fatalf("image creation POST count=%d want 1", imagePosts.Load())
	}
	if _, isErr, _ := callTool(t, h.ts.URL, tok, "video_generate", map[string]any{"prompt": "vid"}); !isErr {
		t.Fatal("expected video creation error")
	}
	if videoPosts.Load() != 1 {
		t.Fatalf("video creation POST count=%d want 1", videoPosts.Load())
	}
	// The image was refused (503); the video connection closed after the request, so it may have been accepted.
	u, err := h.store.readUsage("u_alice001")
	if err != nil {
		t.Fatal(err)
	}
	if u.Images != 0 || u.Videos != 1 {
		t.Fatalf("failed creations counted: %+v", u)
	}
}

func TestPerTenantSlotsAndDailyCaps(t *testing.T) {
	t.Setenv("MEDIA_MCP_DAILY_IMAGES", "2")
	t.Setenv("MEDIA_MCP_DAILY_VIDEOS", "1")

	started := make(chan struct{})
	release := make(chan struct{})
	var startedOnce sync.Once
	up := http.NewServeMux()
	up.HandleFunc("POST /images/generations", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		prompt, _ := body["prompt"].(string)
		if prompt == "slow" {
			startedOnce.Do(func() { close(started) })
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		imageOK(w, r)
	})
	up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_cap"})
	})
	up.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
	})
	up.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(sampleMP4)
	})
	h := newHarnessWithOptions(t, up, KenariOptions{})
	tokAlice, _ := MintTenantToken(testTokenSecret, "u_alice001")
	tokBob, _ := MintTenantToken(testTokenSecret, "u_bob00001")

	// Slots: one image per tenant; a second is refused at once; another tenant proceeds.
	type outcome struct {
		text  string
		isErr bool
		err   error
	}
	slowDone := make(chan outcome, 1)
	go func() {
		text, isErr, _, err := callToolRaw(h.ts.URL, tokAlice, "image_generate", map[string]any{"prompt": "slow"})
		slowDone <- outcome{text, isErr, err}
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("first image did not reach upstream")
	}
	text, isErr, _ := callTool(t, h.ts.URL, tokAlice, "image_generate", map[string]any{"prompt": "second"})
	if !isErr || !strings.Contains(strings.ToLower(text), "already being generated") {
		t.Fatalf("second concurrent image: isErr=%v text=%q", isErr, text)
	}
	text, isErr, raw := callTool(t, h.ts.URL, tokBob, "image_generate", map[string]any{"prompt": "bob"})
	if isErr || !strings.HasPrefix(text, "Generated image: MEDIA:/u_bob00001/") {
		t.Fatalf("bob image blocked by alice: text=%q raw=%s", text, raw)
	}
	close(release)
	res := <-slowDone
	if res.err != nil || res.isErr {
		t.Fatalf("first alice image failed: %+v", res)
	}

	// Alice has 1 accepted image. A failed provider request is not counted; second succeeds; third hits daily cap.
	failUp := http.NewServeMux()
	failUp.HandleFunc("POST /images/generations", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if p, _ := body["prompt"].(string); p == "reject" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":{"code":"invalid_request_error"}}`))
			return
		}
		imageOK(w, r)
	})
	// Reuse same store by constructing handler over it.
	up2 := httptest.NewServer(withModelList(failUp))
	t.Cleanup(up2.Close)
	k2, _ := NewKenariClient(up2.URL, testUpstreamKey, KenariOptions{PollInterval: 2 * time.Millisecond, PollDeadline: 2 * time.Second})
	srv2 := NewServer(testTokenSecret, testInternalToken, h.store, k2, "rev2")
	ts2 := httptest.NewServer(srv2)
	t.Cleanup(ts2.Close)

	if _, isErr, _ := callTool(t, ts2.URL, tokAlice, "image_generate", map[string]any{"prompt": "reject"}); !isErr {
		t.Fatal("expected rejected image")
	}
	text, isErr, raw = callTool(t, ts2.URL, tokAlice, "image_generate", map[string]any{"prompt": "second ok"})
	if isErr || !strings.HasPrefix(text, "Generated image: MEDIA:/u_alice001/") {
		t.Fatalf("second alice image: text=%q raw=%s", text, raw)
	}
	text, isErr, _ = callTool(t, ts2.URL, tokAlice, "image_generate", map[string]any{"prompt": "third"})
	if !isErr || !strings.Contains(strings.ToLower(text), "daily image generation limit") {
		t.Fatalf("third alice image should hit cap: isErr=%v text=%q", isErr, text)
	}
	// Bob is independent.
	text, isErr, raw = callTool(t, ts2.URL, tokBob, "image_generate", map[string]any{"prompt": "bob still ok"})
	if isErr || !strings.HasPrefix(text, "Generated image: MEDIA:/u_bob00001/") {
		t.Fatalf("bob affected by alice cap: text=%q raw=%s", text, raw)
	}

	// Counts survive a restart (new Store on same dir).
	reloaded, err := NewStore(h.dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := reloaded.CheckDailyLimit("u_alice001", "image"); err == nil {
		t.Fatal("reloaded store did not enforce persisted image cap")
	} else if _, ok := err.(*DailyLimitError); !ok {
		t.Fatalf("unexpected daily limit error: %v", err)
	}
	bu, err := reloaded.readUsage("u_bob00001")
	if err != nil {
		t.Fatal(err)
	}
	if bu.Images != 2 {
		t.Fatalf("bob persisted image count=%d want 2", bu.Images)
	}

	// Usage file is hidden from media serving.
	usagePath := filepath.Join(h.dataDir, "u_alice001", usageFileName)
	if _, err := os.Stat(usagePath); err != nil {
		t.Fatalf("usage file missing: %v", err)
	}
	reqHide, _ := http.NewRequest(http.MethodGet, h.ts.URL+"/internal/media/u_alice001/"+usageFileName, nil)
	reqHide.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	respHide, err := http.DefaultClient.Do(reqHide)
	if err != nil {
		t.Fatal(err)
	}
	respHide.Body.Close()
	if respHide.StatusCode != http.StatusNotFound {
		t.Fatalf("usage file served status=%d want 404", respHide.StatusCode)
	}

	// Deleting the tenant removes the usage file with the bucket.
	reqDel, _ := http.NewRequest(http.MethodDelete, h.ts.URL+"/internal/tenants/u_alice001", nil)
	reqDel.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	respDel, err := http.DefaultClient.Do(reqDel)
	if err != nil {
		t.Fatal(err)
	}
	respDel.Body.Close()
	if respDel.StatusCode != http.StatusOK {
		t.Fatalf("delete tenant status=%d", respDel.StatusCode)
	}
	if _, err := os.Stat(filepath.Dir(usagePath)); !os.IsNotExist(err) {
		t.Fatalf("tenant dir with usage file still exists: %v", err)
	}

	// Video cap and slot release after refusal/failure.
	text, isErr, raw = callTool(t, ts2.URL, tokBob, "video_generate", map[string]any{"prompt": "v1"})
	if isErr || !strings.HasPrefix(text, "Generated video: MEDIA:/u_bob00001/") {
		// video endpoints absent in failUp; use original harness instead
		text, isErr, raw = callTool(t, h.ts.URL, tokBob, "video_generate", map[string]any{"prompt": "v1"})
		if isErr || !strings.HasPrefix(text, "Generated video: MEDIA:/u_bob00001/") {
			t.Fatalf("bob first video: text=%q raw=%s", text, raw)
		}
	}
	text, isErr, _ = callTool(t, h.ts.URL, tokBob, "video_generate", map[string]any{"prompt": "v2"})
	if !isErr || !strings.Contains(strings.ToLower(text), "daily video generation limit") {
		t.Fatalf("bob second video should hit cap: isErr=%v text=%q", isErr, text)
	}
}

func TestDailyCapZeroAndDayRollover(t *testing.T) {
	t.Setenv("MEDIA_MCP_DAILY_IMAGES", "0")
	dir := t.TempDir()
	store, err := NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	today := time.Now().UTC().Format("2006-01-02")
	if err := os.MkdirAll(filepath.Join(dir, "u_alice001"), 0o750); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(tenantUsage{Day: today, Images: 999, Videos: 999})
	if err := os.WriteFile(filepath.Join(dir, "u_alice001", usageFileName), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store.CheckDailyLimit("u_alice001", "image"); err != nil {
		t.Fatalf("0 should disable daily cap: %v", err)
	}

	// Rollover: yesterday's full count does not block today.
	t.Setenv("MEDIA_MCP_DAILY_IMAGES", "1")
	store2, err := NewStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	old, _ := json.Marshal(tenantUsage{Day: "2000-01-01", Images: 50, Videos: 10})
	if err := os.WriteFile(filepath.Join(dir, "u_alice001", usageFileName), old, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store2.CheckDailyLimit("u_alice001", "image"); err != nil {
		t.Fatalf("old day blocked today: %v", err)
	}

	// Invalid env values are rejected.
	t.Setenv("MEDIA_MCP_DAILY_IMAGES", "-1")
	if _, err := NewStore(dir); err == nil {
		t.Fatal("expected invalid MEDIA_MCP_DAILY_IMAGES to fail")
	}
}

func TestWholeCallDeadlineCoversCreationAndPolling(t *testing.T) {
	// Image creation hanging upstream is cut off by the whole-call timeout.
	hang := make(chan struct{})
	upHang := http.NewServeMux()
	upHang.HandleFunc("POST /images/generations", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-hang:
		}
	})
	hHang := newHarnessWithOptions(t, upHang, KenariOptions{CallTimeout: 120 * time.Millisecond})
	tok, _ := MintTenantToken(testTokenSecret, "u_alice001")
	start := time.Now()
	text, isErr, _ := callTool(t, hHang.ts.URL, tok, "image_generate", map[string]any{"prompt": "hang"})
	if !isErr || !strings.Contains(strings.ToLower(text), "timed out") {
		t.Fatalf("hanging image: isErr=%v text=%q", isErr, text)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("hanging image took %s", elapsed)
	}
	close(hang)

	// Polling never finishing is cut off by the whole-call timeout.
	upPoll := http.NewServeMux()
	upPoll.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_slow"})
	})
	upPoll.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "rendering"})
	})
	hPoll := newHarnessWithOptions(t, upPoll, KenariOptions{
		CallTimeout: 150 * time.Millisecond, PollInterval: 10 * time.Millisecond, PollDeadline: 10 * time.Minute,
	})
	start = time.Now()
	text, isErr, _ = callTool(t, hPoll.ts.URL, tok, "video_generate", map[string]any{"prompt": "never done"})
	if !isErr || !strings.Contains(strings.ToLower(text), "not ready in time") {
		t.Fatalf("slow poll: isErr=%v text=%q", isErr, text)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("slow poll took %s", elapsed)
	}
}

func TestOneLogLinePerJobWithoutPrompt(t *testing.T) {
	var mu sync.Mutex
	var logBuf bytes.Buffer
	orig := log.Writer()
	log.SetOutput(&lockedWriter{mu: &mu, w: &logBuf})
	t.Cleanup(func() { log.SetOutput(orig) })

	up := http.NewServeMux()
	up.HandleFunc("POST /images/generations", imageOK)
	up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_logged"})
	})
	up.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "failed", "failure_reason": "content policy"})
	})
	h := newHarnessWithOptions(t, up, KenariOptions{})
	tok, _ := MintTenantToken(testTokenSecret, "u_alice001")

	const prompt = "TOP_SECRET_PROMPT_TEXT"
	if _, isErr, raw := callTool(t, h.ts.URL, tok, "image_generate", map[string]any{"prompt": prompt}); isErr {
		t.Fatalf("image failed: %s", raw)
	}
	if _, isErr, _ := callTool(t, h.ts.URL, tok, "video_generate", map[string]any{"prompt": prompt}); !isErr {
		t.Fatal("expected failed video")
	}

	mu.Lock()
	out := logBuf.String()
	mu.Unlock()
	if strings.Contains(out, prompt) {
		t.Fatalf("prompt leaked into logs: %s", out)
	}
	var jobLines []string
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if strings.Contains(line, "media job ") {
			jobLines = append(jobLines, line)
		}
	}
	if len(jobLines) != 2 {
		t.Fatalf("want 2 media job log lines, got %d: %s", len(jobLines), out)
	}
	for _, field := range []string{"tenant=u_alice001", "kind=image", "model=", "result=ok", "duration_ms=", "bytes=", "job_id=-"} {
		if !strings.Contains(jobLines[0], field) {
			t.Fatalf("image log line missing %q: %s", field, jobLines[0])
		}
	}
	for _, field := range []string{"tenant=u_alice001", "kind=video", "result=content_policy", "job_id=vid_logged", "bytes=0"} {
		if !strings.Contains(jobLines[1], field) {
			t.Fatalf("video log line missing %q: %s", field, jobLines[1])
		}
	}
}

type lockedWriter struct {
	mu *sync.Mutex
	w  *bytes.Buffer
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

func TestVideoJobGoneIsJobLevelMessage(t *testing.T) {
	const goneMsg = "The video is no longer available from the provider, which may still have charged for it."
	for _, tc := range []struct {
		name     string
		creation bool
		poll404  bool
		dl404    bool
		want     string
		counted  int
	}{
		{"creation", true, false, false, "model is unavailable", 0},
		{"poll", false, true, false, goneMsg, 1},
		{"download", false, false, true, goneMsg, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			up := http.NewServeMux()
			up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
				if tc.creation {
					w.WriteHeader(http.StatusNotFound)
					_, _ = w.Write([]byte(`{"error":{"code":"model_not_found"}}`))
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"id": "vid_gone"})
			})
			up.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
				if tc.poll404 {
					w.WriteHeader(http.StatusNotFound)
					_, _ = w.Write([]byte(`{"error":{"code":"model_not_found"}}`))
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
			})
			up.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
				if tc.dl404 {
					w.WriteHeader(http.StatusNotFound)
					_, _ = w.Write([]byte(`{"error":{"code":"model_not_found"}}`))
					return
				}
				w.Header().Set("Content-Type", "video/mp4")
				_, _ = w.Write(sampleMP4)
			})
			h := newHarnessWithOptions(t, up, KenariOptions{})
			tok, _ := MintTenantToken(testTokenSecret, "u_alice001")
			text, isErr, raw := callTool(t, h.ts.URL, tok, "video_generate", map[string]any{"prompt": "p"})
			if !isErr || !strings.Contains(text, tc.want) {
				t.Fatalf("text=%q raw=%s want %q", text, raw, tc.want)
			}
			if u := spent(t, h.store, "u_alice001"); int(u.Videos) != tc.counted {
				t.Fatalf("videos counted=%d want %d", u.Videos, tc.counted)
			}
		})
	}
}

func TestVideoRetryPauseDeadlineUsesLateMessage(t *testing.T) {
	for _, mode := range []string{"poll", "download"} {
		t.Run(mode, func(t *testing.T) {
			up := http.NewServeMux()
			up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
				writeJSON(w, http.StatusOK, map[string]any{"id": "vid_sleep"})
			})
			up.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
				if mode == "poll" {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
			})
			up.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusServiceUnavailable)
			})
			h := newHarnessWithOptions(t, up, KenariOptions{
				CallTimeout: 350 * time.Millisecond, PollInterval: time.Millisecond, RetryBackoff: 100 * time.Millisecond,
			})
			tok, _ := MintTenantToken(testTokenSecret, "u_alice001")
			text, isErr, raw := callTool(t, h.ts.URL, tok, "video_generate", map[string]any{"prompt": "p"})
			if !isErr || !strings.Contains(text, videoLateMsg) {
				t.Fatalf("text=%q raw=%s want %q", text, raw, videoLateMsg)
			}
		})
	}
}
