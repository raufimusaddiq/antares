package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

var (
	testTokenSecret   = []byte("test-token-secret-at-least-32-bytes-long")
	testInternalToken = []byte("test-internal-token-at-least-32-bytes-ok")
	testUpstreamKey   = "sk-kenari-secret-never-leak-me"
	samplePNG         = []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
		0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
		0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00,
		0x02, 0x00, 0x01, 0xe2, 0x21, 0xbc, 0x33, 0x00, 0x00, 0x00, 0x00, 0x49,
		0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
	}
	sampleMP4 = []byte{
		0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'm', 'p', '4', '2',
		0x00, 0x00, 0x00, 0x00, 'm', 'p', '4', '2', 'i', 's', 'o', 'm',
	}
)

type harness struct {
	srv     *Server
	store   *Store
	dataDir string
	ts      *httptest.Server
}

func newHarness(t *testing.T, upstream http.Handler) *harness {
	t.Helper()
	dir := t.TempDir()
	store, err := NewStore(dir, "", "")
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	up := httptest.NewServer(upstream)
	t.Cleanup(up.Close)

	kenari, err := NewKenariClient(up.URL, testUpstreamKey, KenariOptions{
		PollInterval: 5 * time.Millisecond,
		PollDeadline: 500 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewKenariClient: %v", err)
	}
	srv := NewServer(testTokenSecret, testInternalToken, store, kenari, "testrev")
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	return &harness{srv: srv, store: store, dataDir: dir, ts: ts}
}

func TestTokensAndCrossSurfaceAuth(t *testing.T) {
	tokAlice, err := MintTenantToken(testTokenSecret, "u_alice001")
	if err != nil {
		t.Fatalf("MintTenantToken: %v", err)
	}
	if slug, ok := VerifyTenantToken(testTokenSecret, tokAlice); !ok || slug != "u_alice001" {
		t.Fatalf("VerifyTenantToken got (%q, %v)", slug, ok)
	}

	// Tampered slug or signature fails.
	parts := strings.Split(tokAlice, ".")
	badSlug := "v1.u_bob00001." + parts[2]
	if _, ok := VerifyTenantToken(testTokenSecret, badSlug); ok {
		t.Fatal("accepted token with swapped slug")
	}
	if _, ok := VerifyTenantToken(testTokenSecret, tokAlice+"x"); ok {
		t.Fatal("accepted tampered signature")
	}
	if _, err := MintTenantToken(testTokenSecret, "../escape"); err == nil {
		t.Fatal("minted token for invalid slug")
	}

	h := newHarness(t, http.NotFoundHandler())

	// Cross-surface enforcement: tenant token refused on /internal/*, internal token refused on /mcp.
	cases := []struct {
		name   string
		method string
		path   string
		token  string
		want   int
	}{
		{"health public", http.MethodGet, "/healthz", "", http.StatusOK},
		{"mcp missing auth", http.MethodPost, "/mcp", "", http.StatusUnauthorized},
		{"mcp internal token refused", http.MethodPost, "/mcp", string(testInternalToken), http.StatusUnauthorized},
		{"internal models missing auth", http.MethodGet, "/internal/config/models", "", http.StatusUnauthorized},
		{"internal models tenant token refused", http.MethodGet, "/internal/config/models", tokAlice, http.StatusUnauthorized},
		{"internal media tenant token refused", http.MethodGet, "/internal/media/u_alice001/00000000000000000000000000000000.png", tokAlice, http.StatusUnauthorized},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(tc.method, h.ts.URL+tc.path, nil)
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+tc.token)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("do: %v", err)
			}
			resp.Body.Close()
			if resp.StatusCode != tc.want {
				t.Fatalf("status=%d want=%d", resp.StatusCode, tc.want)
			}
		})
	}
}

func mcpCall(t *testing.T, url, token, sessionID string, body any) (*http.Response, []byte) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, url+"/mcp", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, b
}

func TestMCPLifecycleAndSessionIsolation(t *testing.T) {
	h := newHarness(t, http.NotFoundHandler())
	tokAlice, _ := MintTenantToken(testTokenSecret, "u_alice001")
	tokBob, _ := MintTenantToken(testTokenSecret, "u_bob00001")

	// GET /mcp -> 405
	reqGet, _ := http.NewRequest(http.MethodGet, h.ts.URL+"/mcp", nil)
	reqGet.Header.Set("Authorization", "Bearer "+tokAlice)
	respGet, err := http.DefaultClient.Do(reqGet)
	if err != nil {
		t.Fatal(err)
	}
	respGet.Body.Close()
	if respGet.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET /mcp status=%d want 405", respGet.StatusCode)
	}

	// initialize
	resp, raw := mcpCall(t, h.ts.URL, tokAlice, "", map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"protocolVersion": "2025-06-18"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("initialize status=%d body=%s", resp.StatusCode, raw)
	}
	sid := resp.Header.Get("Mcp-Session-Id")
	if sid == "" {
		t.Fatal("missing Mcp-Session-Id")
	}

	// Cross-tenant session reuse must be rejected with 403
	respBob, _ := mcpCall(t, h.ts.URL, tokBob, sid, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
	})
	if respBob.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-tenant session reuse status=%d want 403", respBob.StatusCode)
	}

	// notifications/initialized -> 202
	respNotif, _ := mcpCall(t, h.ts.URL, tokAlice, sid, map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})
	if respNotif.StatusCode != http.StatusAccepted {
		t.Fatalf("notification status=%d want 202", respNotif.StatusCode)
	}

	// tools/list -> image_generate & video_generate
	respList, rawList := mcpCall(t, h.ts.URL, tokAlice, sid, map[string]any{
		"jsonrpc": "2.0",
		"id":      3,
		"method":  "tools/list",
	})
	if respList.StatusCode != http.StatusOK {
		t.Fatalf("tools/list status=%d", respList.StatusCode)
	}
	var listOut struct {
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	if json.Unmarshal(rawList, &listOut) != nil || len(listOut.Result.Tools) != 2 {
		t.Fatalf("unexpected tools/list: %s", rawList)
	}

	// Cross-tenant DELETE /mcp refused; owner DELETE /mcp succeeds (204)
	reqDelBob, _ := http.NewRequest(http.MethodDelete, h.ts.URL+"/mcp", nil)
	reqDelBob.Header.Set("Authorization", "Bearer "+tokBob)
	reqDelBob.Header.Set("Mcp-Session-Id", sid)
	respDelBob, _ := http.DefaultClient.Do(reqDelBob)
	respDelBob.Body.Close()
	if respDelBob.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-tenant DELETE /mcp status=%d want 403", respDelBob.StatusCode)
	}

	reqDelAlice, _ := http.NewRequest(http.MethodDelete, h.ts.URL+"/mcp", nil)
	reqDelAlice.Header.Set("Authorization", "Bearer "+tokAlice)
	reqDelAlice.Header.Set("Mcp-Session-Id", sid)
	respDelAlice, _ := http.DefaultClient.Do(reqDelAlice)
	respDelAlice.Body.Close()
	if respDelAlice.StatusCode != http.StatusNoContent {
		t.Fatalf("owner DELETE /mcp status=%d want 204", respDelAlice.StatusCode)
	}
}

func TestImageAndVideoGenerationAndTenantIsolation(t *testing.T) {
	var seenSize atomic.Value
	var pollCount atomic.Int32

	up := http.NewServeMux()
	up.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"data": []map[string]any{
				{"id": "veo-3.1-lite", "video_durations": []int{4, 8}, "video_resolutions": []string{"360p", "720p"}},
			},
		})
	})
	up.HandleFunc("POST /images/generations", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testUpstreamKey {
			writeJSONError(w, http.StatusUnauthorized, "bad key")
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenSize.Store(body["size"])
		if p, _ := body["prompt"].(string); strings.Contains(p, "FAIL_UPSTREAM") {
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte("upstream failed with key " + testUpstreamKey))
			return
		}
		if p, _ := body["prompt"].(string); strings.Contains(p, "BAD_BYTES") {
			writeJSON(w, http.StatusOK, map[string]any{
				"data": []map[string]any{{"b64_json": base64.StdEncoding.EncodeToString([]byte("<svg>not png</svg>"))}},
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"data": []map[string]any{{"b64_json": base64.StdEncoding.EncodeToString(samplePNG)}},
		})
	})
	up.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if p, _ := body["prompt"].(string); strings.Contains(p, "FAIL_JOB") {
			writeJSON(w, http.StatusOK, map[string]any{"id": "vid_fail"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_ok"})
	})
	up.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("id") == "vid_fail" {
			writeJSON(w, http.StatusOK, map[string]any{"status": "failed", "failure_reason": "content policy"})
			return
		}
		n := pollCount.Add(1)
		switch {
		case n == 1:
			writeJSON(w, http.StatusOK, map[string]any{"status": "rendering"})
		case n == 2:
			w.WriteHeader(http.StatusTooManyRequests)
		default:
			writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
		}
	})
	up.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(sampleMP4)
	})

	h := newHarness(t, up)
	tokAlice, _ := MintTenantToken(testTokenSecret, "u_alice001")
	tokBob, _ := MintTenantToken(testTokenSecret, "u_bob00001")

	// 1. Image generation happy path
	resp, raw := mcpCall(t, h.ts.URL, tokAlice, "", map[string]any{
		"jsonrpc": "2.0",
		"id":      10,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "image_generate",
			"arguments": map[string]any{"prompt": "blue lantern", "aspect_ratio": "16:9"},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("image_generate status=%d", resp.StatusCode)
	}
	if seenSize.Load() != "1792x1024" {
		t.Fatalf("aspect ratio mapped size=%v want 1792x1024", seenSize.Load())
	}
	var res struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &res) != nil || res.Result.IsError || len(res.Result.Content) == 0 {
		t.Fatalf("unexpected image_generate result: %s", raw)
	}
	const prefix = "Generated image: MEDIA:/u_alice001/"
	if !strings.HasPrefix(res.Result.Content[0].Text, prefix) {
		t.Fatalf("missing MEDIA tag: %q", res.Result.Content[0].Text)
	}
	imgFile, _, _ := strings.Cut(strings.TrimPrefix(res.Result.Content[0].Text, prefix), "\n")

	// 2. Internal fetch succeeds for u_alice001 with internal token and headers
	reqImg, _ := http.NewRequest(http.MethodGet, h.ts.URL+"/internal/media/u_alice001/"+imgFile, nil)
	reqImg.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	respImg, err := http.DefaultClient.Do(reqImg)
	if err != nil {
		t.Fatal(err)
	}
	gotImg, _ := io.ReadAll(respImg.Body)
	respImg.Body.Close()
	if respImg.StatusCode != http.StatusOK || !bytes.Equal(gotImg, samplePNG) {
		t.Fatalf("internal fetch failed: status=%d len=%d", respImg.StatusCode, len(gotImg))
	}
	if respImg.Header.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(respImg.Header.Get("Content-Security-Policy"), "sandbox") {
		t.Fatalf("missing security headers: %v", respImg.Header)
	}

	// 3. Cross-tenant IDOR fetch under u_bob00001 -> 404
	reqCross, _ := http.NewRequest(http.MethodGet, h.ts.URL+"/internal/media/u_bob00001/"+imgFile, nil)
	reqCross.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	respCross, _ := http.DefaultClient.Do(reqCross)
	respCross.Body.Close()
	if respCross.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-tenant internal read status=%d want 404", respCross.StatusCode)
	}

	// 4. Symlink inside tenant dir must be refused by os.OpenRoot
	bobDir := filepath.Join(h.dataDir, "u_bob00001")
	_ = os.MkdirAll(bobDir, 0o750)
	_ = os.Symlink(filepath.Join(h.dataDir, "u_alice001", imgFile), filepath.Join(bobDir, imgFile))
	reqSym, _ := http.NewRequest(http.MethodGet, h.ts.URL+"/internal/media/u_bob00001/"+imgFile, nil)
	reqSym.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	respSym, _ := http.DefaultClient.Do(reqSym)
	respSym.Body.Close()
	if respSym.StatusCode != http.StatusNotFound {
		t.Fatalf("symlink escape status=%d want 404", respSym.StatusCode)
	}

	// 5. Video generation happy path (polling + 429 retry + download)
	_, rawVid := mcpCall(t, h.ts.URL, tokBob, "", map[string]any{
		"jsonrpc": "2.0",
		"id":      11,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "video_generate",
			"arguments": map[string]any{"prompt": "sunset harbor", "duration": 7},
		},
	})
	var vidRes struct {
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			IsError bool `json:"isError"`
		} `json:"result"`
	}
	if json.Unmarshal(rawVid, &vidRes) != nil || vidRes.Result.IsError {
		t.Fatalf("video_generate failed: %s", rawVid)
	}
	if !strings.HasPrefix(vidRes.Result.Content[0].Text, "Generated video: MEDIA:/u_bob00001/") {
		t.Fatalf("unexpected video tag: %q", vidRes.Result.Content[0].Text)
	}

	// 6. Secret leak check & invalid payload handling
	_, rawFail := mcpCall(t, h.ts.URL, tokAlice, "", map[string]any{
		"jsonrpc": "2.0",
		"id":      12,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "image_generate",
			"arguments": map[string]any{"prompt": "FAIL_UPSTREAM"},
		},
	})
	if strings.Contains(string(rawFail), testUpstreamKey) {
		t.Fatal("upstream API key leaked in tool error")
	}

	_, rawBad := mcpCall(t, h.ts.URL, tokAlice, "", map[string]any{
		"jsonrpc": "2.0",
		"id":      13,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "image_generate",
			"arguments": map[string]any{"prompt": "BAD_BYTES"},
		},
	})
	if !strings.Contains(string(rawBad), `"isError":true`) {
		t.Fatalf("expected isError for non-image bytes, got: %s", rawBad)
	}

	// 7. Tenant delete removes only Alice, leaving Bob's video untouched
	reqDel, _ := http.NewRequest(http.MethodDelete, h.ts.URL+"/internal/tenants/u_alice001", nil)
	reqDel.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	respDel, _ := http.DefaultClient.Do(reqDel)
	respDel.Body.Close()
	if respDel.StatusCode != http.StatusOK {
		t.Fatalf("delete tenant status=%d", respDel.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(h.dataDir, "u_alice001")); !os.IsNotExist(err) {
		t.Fatalf("alice dir still exists: %v", err)
	}
	if _, err := os.Stat(bobDir); err != nil {
		t.Fatalf("bob dir affected: %v", err)
	}
}

func TestModelsConfigPersistence(t *testing.T) {
	h := newHarness(t, http.NotFoundHandler())

	body := `{"imageModel":"custom/img-v2","videoModel":"custom/vid-v3"}`
	req, _ := http.NewRequest(http.MethodPut, h.ts.URL+"/internal/config/models", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT models status=%d", resp.StatusCode)
	}

	// Reload Store from same directory to verify persistence.
	reloaded, err := NewStore(h.dataDir, "", "")
	if err != nil {
		t.Fatalf("reload NewStore: %v", err)
	}
	cfg, eff := reloaded.Models()
	if cfg.ImageModel != "custom/img-v2" || eff.VideoModel != "custom/vid-v3" {
		t.Fatalf("unexpected persisted models: cfg=%+v eff=%+v", cfg, eff)
	}

	// Invalid model ID rejected
	badReq, _ := http.NewRequest(http.MethodPut, h.ts.URL+"/internal/config/models", strings.NewReader(`{"imageModel":"../bad","videoModel":""}`))
	badReq.Header.Set("Authorization", "Bearer "+string(testInternalToken))
	badResp, _ := http.DefaultClient.Do(badReq)
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid model status=%d want 400", badResp.StatusCode)
	}
}
