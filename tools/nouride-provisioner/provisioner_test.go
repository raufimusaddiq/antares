package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	testProvToken     = "prov-token-must-be-at-least-32-bytes-long"
	testMediaSecret   = "test-token-secret-at-least-32-bytes-long"
	testMediaIntToken = "test-internal-token-at-least-32-bytes-ok"
	testInferenceKey  = "sk-kenari-test-secret-never-in-toml"
)

type fakeRunner struct {
	mu       sync.Mutex
	calls    [][]string
	handlers map[string]func(args []string) (string, string, error)
}

func newFakeRunner() *fakeRunner {
	return &fakeRunner{handlers: make(map[string]func(args []string) (string, string, error))}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func registryResponse(status int, body string, hdr http.Header) *http.Response {
	return &http.Response{StatusCode: status, Header: hdr, Body: io.NopCloser(strings.NewReader(body))}
}

// testRegistryClient answers ghcr.io checks for the default test image without network access.
func testRegistryClient(digest string) *http.Client {
	const token = "test-token"
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "ghcr.io" {
			switch {
			case r.URL.Path == "/token":
				return registryResponse(http.StatusOK, `{"token":"`+token+`"}`, http.Header{"Content-Type": []string{"application/json"}}), nil
			case strings.HasPrefix(r.URL.Path, "/v2/"):
				if r.Header.Get("Authorization") != "Bearer "+token {
					return registryResponse(http.StatusUnauthorized, "", http.Header{"Www-Authenticate": []string{`Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:nouverse/nouride:pull"`}}), nil
				}
				return registryResponse(http.StatusOK, "", http.Header{"Docker-Content-Digest": []string{digest}}), nil
			}
		}
		return http.DefaultTransport.RoundTrip(r)
	})}
}

func (f *fakeRunner) Run(_ context.Context, args ...string) (string, string, error) {
	f.mu.Lock()
	f.calls = append(f.calls, slices.Clone(args))
	h := f.handlers[args[0]]
	f.mu.Unlock()
	if h != nil {
		return h(args)
	}
	return "", "", nil
}

func testProvisionerConfig(tenantsDir string, pol ResolvedPolicy) Config {
	return Config{
		Image:              DefaultNourideImage,
		Network:            "antares_edge",
		TenantsDir:         tenantsDir,
		ContainerPrefix:    DefaultContainerPref,
		MemoryLimit:        "256m",
		PidsLimit:          "256",
		InferenceBaseURL:   "https://kenari.id/v1",
		InferenceAPIKey:    testInferenceKey,
		DefaultModel:       "gpt-oss-20b",
		ApprovalsLevel:     "careful",
		MediaMCPURL:        "http://antares-media-mcp:8760/mcp",
		MediaTokenSecret:   []byte(testMediaSecret),
		MediaInternalURL:   "",
		MediaInternalToken: testMediaIntToken,
		Policy:             pol,
	}
}

func newTestServer(t *testing.T, r Runner, mediaIntURL string) (*server, string) {
	t.Helper()
	tenantsDir := t.TempDir()
	pol, err := PolicyFromEnv("")
	if err != nil {
		t.Fatalf("PolicyFromEnv: %v", err)
	}
	cfg := testProvisionerConfig(tenantsDir, pol)
	cfg.MediaInternalURL = mediaIntURL
	mgr, err := NewManager(cfg, r, testRegistryClient("sha256:"+strings.Repeat("0", 64)))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	return newServer(mgr, testProvToken, pol), tenantsDir
}

func validPreflightJSON() string {
	return `{"health":{"code":200,"body":{"status":"ok","eventProtocol":"1.10"}},"status":{"code":200,"body":{"agents":[{"id":"assistant","enabled":true,"everyTool":false,"tools":["web_search","web_fetch","memory","person","memory_write","notes","read","write","edit","grep","schedule"]},{"id":"blog-check","enabled":true,"everyTool":false,"tools":["web_search","web_fetch","ask_agent","attachment_read","notes","mission","work","schedule","persona","skill_root"]}]}},"memory":{"code":200}}`
}

func installExecHealthAndPreflight(fr *fakeRunner, preflight string) {
	fr.handlers["exec"] = func(args []string) (string, string, error) {
		if strings.Contains(args[len(args)-1], "/api/control/status") {
			return preflight, "", nil
		}
		return "", "", nil
	}
}

func doReq(t *testing.T, h http.Handler, method, path, tok, body string) *httptest.ResponseRecorder {
	t.Helper()
	var rd *strings.Reader
	if body != "" {
		rd = strings.NewReader(body)
	} else {
		rd = strings.NewReader("")
	}
	req := httptest.NewRequest(method, path, rd)
	if tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestMintMediaTokenVectorMatchesMediaMCP(t *testing.T) {
	tok, err := MintMediaToken([]byte(testMediaSecret), "u_alice001")
	if err != nil {
		t.Fatalf("MintMediaToken: %v", err)
	}
	if !strings.HasPrefix(tok, "v1.u_alice001.") {
		t.Fatalf("unexpected token prefix: %q", tok)
	}
	// Deterministic HMAC-SHA256 output.
	tok2, _ := MintMediaToken([]byte(testMediaSecret), "u_alice001")
	if tok != tok2 {
		t.Fatal("MintMediaToken not deterministic")
	}
}

func TestAuthAndRequestValidation(t *testing.T) {
	fr := newFakeRunner()
	srv, _ := newTestServer(t, fr, "")
	h := srv.routes()

	cases := []struct {
		name   string
		method string
		path   string
		tok    string
		body   string
		want   int
	}{
		{"health ok", http.MethodGet, "/health", "", "", http.StatusOK},
		{"provision missing auth", http.MethodPost, "/provision", "", `{"slug":"u_alice001"}`, http.StatusUnauthorized},
		{"provision bad auth", http.MethodPost, "/provision", "wrong", `{"slug":"u_alice001"}`, http.StatusUnauthorized},
		{"unknown json field", http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001","extra":1}`, http.StatusBadRequest},
		{"reserved default slug", http.MethodPost, "/provision", testProvToken, `{"slug":"default"}`, http.StatusBadRequest},
		{"traversal slug", http.MethodPost, "/provision", testProvToken, `{"slug":"../escape"}`, http.StatusBadRequest},
		{"denied exec toolset", http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001","toolsets":["exec"]}`, http.StatusBadRequest},
		{"reserved preflight slug", http.MethodPost, "/deprovision", testProvToken, `{"slug":"u_preflight"}`, http.StatusBadRequest},
		{"duplicate toolset", http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001","toolsets":["web","web"]}`, http.StatusBadRequest},
		{"empty toolsets", http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001","toolsets":[]}`, http.StatusBadRequest},
		{"bad media model", http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001","imageModel":"../bad"}`, http.StatusBadRequest},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doReq(t, h, tc.method, tc.path, tc.tok, tc.body)
			if rec.Code != tc.want {
				t.Fatalf("status=%d want=%d body=%s", rec.Code, tc.want, rec.Body.String())
			}
		})
	}
}

func TestProvisionRotateStopAndDeprovisionLifecycle(t *testing.T) {
	fr := newFakeRunner()
	containers := map[string]bool{}
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		name := args[len(args)-1]
		if !containers[name] {
			return "", "Error: No such object: " + name, errors.New("not found")
		}
		if slices.Contains(args, "{{.State.Status}}") {
			return "running\n", "", nil
		}
		return "true|u_alice001\n", "", nil
	}
	fr.handlers["run"] = func(args []string) (string, string, error) {
		for i, a := range args {
			if a == "--name" && i+1 < len(args) {
				containers[args[i+1]] = true
			}
		}
		return "cid123\n", "", nil
	}
	fr.handlers["rm"] = func(args []string) (string, string, error) {
		delete(containers, args[len(args)-1])
		return "", "", nil
	}

	var mediaDeleted []string
	mediaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testMediaIntToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/internal/tenants/") {
			mediaDeleted = append(mediaDeleted, strings.TrimPrefix(r.URL.Path, "/internal/tenants/"))
			writeJSON(w, http.StatusOK, map[string]any{"ok": true})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer mediaSrv.Close()

	srv, tenantsDir := newTestServer(t, fr, mediaSrv.URL)
	h := srv.routes()

	// 1. Rotate missing profile -> 404
	recMissing := doReq(t, h, http.MethodPost, "/rotate", testProvToken, `{"slug":"u_alice001"}`)
	if recMissing.Code != http.StatusNotFound {
		t.Fatalf("rotate missing status=%d want 404", recMissing.Code)
	}

	// 2. Provision u_alice001 -> 200
	recProv := doReq(t, h, http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001"}`)
	if recProv.Code != http.StatusOK {
		t.Fatalf("provision status=%d body=%s", recProv.Code, recProv.Body.String())
	}
	var provResp struct {
		Profile  string `json:"profile"`
		Key      string `json:"key"`
		Endpoint string `json:"endpoint"`
	}
	if json.Unmarshal(recProv.Body.Bytes(), &provResp) != nil {
		t.Fatalf("unmarshal provision resp: %s", recProv.Body.String())
	}
	if provResp.Profile != "u_alice001" || len(provResp.Key) != 64 || provResp.Endpoint != "http://antares-nouride-u_alice001:18254" {
		t.Fatalf("unexpected provision response: %+v", provResp)
	}

	// Verify seeded files and zero secret leakage in TOML files
	aliceDir := filepath.Join(tenantsDir, "u_alice001")
	tokRaw, err := os.ReadFile(filepath.Join(aliceDir, "data", ".control-token"))
	if err != nil || strings.TrimSpace(string(tokRaw)) != provResp.Key {
		t.Fatalf(".control-token mismatch: err=%v raw=%q", err, string(tokRaw))
	}
	for _, rel := range []string{"config.toml", "agents/assistant/config.toml", "agents/blog-check/config.toml", "agents/mcp.toml", "agents/assistant/mcp.toml", "agents/blog-check/mcp.toml"} {
		b, err := os.ReadFile(filepath.Join(aliceDir, rel))
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		txt := string(b)
		if (rel == "config.toml" || rel == "agents/assistant/config.toml" || rel == "agents/blog-check/config.toml") && !strings.Contains(txt, "max_tokens = 0\n") {
			t.Fatalf("%s missing max_tokens = 0", rel)
		}
		if rel == "agents/assistant/config.toml" {
			for _, want := range []string{`"memory"`, `"memory_write"`, `"person"`} {
				if !strings.Contains(txt, want) {
					t.Fatalf("assistant config missing %s: %s", want, txt)
				}
			}
			for _, old := range []string{"memory_read", "memory_search", "person_record", "person_notes"} {
				if strings.Contains(txt, old) {
					t.Fatalf("assistant config still writes %s: %s", old, txt)
				}
			}
		}
		if rel == "agents/blog-check/config.toml" {
			if !strings.Contains(txt, `enabled = ["web_search", "web_fetch"]`) || strings.Contains(txt, `"memory"`) || strings.Contains(txt, `"person"`) {
				t.Fatalf("blog-check tools unexpected: %s", txt)
			}
		}
		if rel == "agents/blog-check/mcp.toml" && !strings.Contains(txt, "on = false") {
			t.Fatalf("blog-check mcp.toml should disable media: %s", txt)
		}
		if rel == "agents/mcp.toml" && !strings.Contains(txt, "core = true") {
			t.Fatalf("media mcp.toml missing core = true: %s", txt)
		}
		if rel == "config.toml" && !strings.Contains(txt, "max_tokens_per_turn = 1048576") {
			t.Fatalf("config.toml missing max_tokens_per_turn")
		}
		if rel == "config.toml" && (!strings.Contains(txt, "identify = true") || !strings.Contains(txt, `headers = { "x-tenant" = "u_alice001" }`)) {
			t.Fatalf("config.toml missing tenant labeling: %s", txt)
		}
		for _, secret := range []string{testInferenceKey, testMediaSecret, testMediaIntToken, testProvToken} {
			if strings.Contains(txt, secret) {
				t.Fatalf("secret leaked in %s", rel)
			}
		}
	}

	// Verify docker run hardening flags
	var runArgs []string
	for _, c := range fr.calls {
		if c[0] == "run" {
			runArgs = c
			break
		}
	}
	joined := strings.Join(runArgs, " ")
	for _, wantFlag := range []string{
		"--cap-drop ALL",
		"--cap-add DAC_OVERRIDE",
		"--security-opt no-new-privileges:true",
		"--memory 256m",
		"--pids-limit 256",
		"--label antares.managed=true",
		"--label antares.tenant=u_alice001",
		"NOURIDE_SYSTEM_PACKAGES=off",
	} {
		if !strings.Contains(joined, wantFlag) {
			t.Fatalf("docker run missing %q in %q", wantFlag, joined)
		}
	}
	if strings.Contains(joined, " -p ") || strings.Contains(joined, "--publish") {
		t.Fatalf("docker run unexpectedly published host port: %q", joined)
	}

	// 3. Duplicate provision -> 409 Conflict
	recDup := doReq(t, h, http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001"}`)
	if recDup.Code != http.StatusConflict {
		t.Fatalf("duplicate provision status=%d want 409", recDup.Code)
	}

	// Customize SOUL.md and confirm /rotate preserves it while issuing a new key
	soulPath := filepath.Join(aliceDir, "agents", "assistant", "SOUL.md")
	const customSoul = "# SOUL\n\nCustom user personality.\n"
	if err := os.WriteFile(soulPath, []byte(customSoul), 0o640); err != nil {
		t.Fatal(err)
	}

	recRot := doReq(t, h, http.MethodPost, "/rotate", testProvToken, `{"slug":"u_alice001"}`)
	if recRot.Code != http.StatusOK {
		t.Fatalf("rotate status=%d body=%s", recRot.Code, recRot.Body.String())
	}
	var rotResp struct {
		Key string `json:"key"`
	}
	_ = json.Unmarshal(recRot.Body.Bytes(), &rotResp)
	if len(rotResp.Key) != 64 || rotResp.Key == provResp.Key {
		t.Fatalf("rotate did not issue fresh key: %q", rotResp.Key)
	}
	gotSoul, _ := os.ReadFile(soulPath)
	if string(gotSoul) != customSoul {
		t.Fatalf("rotate overwrote SOUL.md: %q", string(gotSoul))
	}

	// 4. Stop -> 200
	recStop := doReq(t, h, http.MethodPost, "/stop", testProvToken, `{"slug":"u_alice001"}`)
	if recStop.Code != http.StatusOK {
		t.Fatalf("stop status=%d body=%s", recStop.Code, recStop.Body.String())
	}

	// 5. Deprovision -> 200, removes dir and media bucket
	recDep := doReq(t, h, http.MethodPost, "/deprovision", testProvToken, `{"slug":"u_alice001"}`)
	if recDep.Code != http.StatusOK {
		t.Fatalf("deprovision status=%d body=%s", recDep.Code, recDep.Body.String())
	}
	if _, err := os.Stat(aliceDir); !os.IsNotExist(err) {
		t.Fatalf("tenant directory survived deprovision: %v", err)
	}
	if !slices.Equal(mediaDeleted, []string{"u_alice001"}) {
		t.Fatalf("media cleanup calls=%v want [u_alice001]", mediaDeleted)
	}
}

func TestRefusesUnmanagedContainer(t *testing.T) {
	fr := newFakeRunner()
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		if slices.Contains(args, "{{.State.Status}}") {
			return "running\n", "", nil
		}
		return "|\n", "", nil // missing antares.managed label
	}
	srv, _ := newTestServer(t, fr, "")
	h := srv.routes()

	for _, path := range []string{"/stop", "/deprovision"} {
		rec := doReq(t, h, http.MethodPost, path, testProvToken, `{"slug":"u_alice001"}`)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("%s unmanaged container status=%d want 502", path, rec.Code)
		}
	}
}

func TestSkillsOnlyPolicyAndProvisionerHardening(t *testing.T) {
	// 1. Granting only "skills" enables no built-in tools (never leaks memory or person).
	pol, err := ResolvePolicy([]string{"skills"})
	if err != nil {
		t.Fatalf("ResolvePolicy(skills): %v", err)
	}
	if len(pol.NourideTools) != 0 {
		t.Fatalf("skills-only NourideTools = %v, want empty", pol.NourideTools)
	}
	fr := newFakeRunner()
	srv, tenantsDir := newTestServer(t, fr, "")
	agentTOML := string((&Manager{cfg: Config{DefaultModel: "gpt-oss-20b"}}).renderAgentConfig(pol))
	if !strings.Contains(agentTOML, `enabled = ["ask_agent", "attachment_read", "mission", "work", "persona", "skill_root"]`) || strings.Contains(agentTOML, `"memory"`) || strings.Contains(agentTOML, `"person"`) {
		t.Fatalf("skills-only agent config unexpected:\n%s", agentTOML)
	}

	// 2. NewManager fails fast when TenantsDir is not writable.
	roDir := filepath.Join(t.TempDir(), "ro-tenants")
	if err := os.MkdirAll(roDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(roDir, 0o755) })
	roCfg := Config{
		Image:            DefaultNourideImage,
		Network:          "antares_edge",
		TenantsDir:       roDir,
		ContainerPrefix:  DefaultContainerPref,
		MemoryLimit:      "256m",
		PidsLimit:        "256",
		InferenceBaseURL: "https://kenari.id/v1",
		InferenceAPIKey:  testInferenceKey,
		DefaultModel:     "gpt-oss-20b",
		ApprovalsLevel:   "careful",
		Policy:           pol,
	}
	if _, err := NewManager(roCfg, fr, nil); err == nil || !strings.Contains(err.Error(), "ReadWritePaths") {
		t.Fatalf("NewManager on read-only TenantsDir = %v, want ReadWritePaths hint", err)
	}

	// 3. POST /exists reports absent before provision, present after, and absent after deprovision.
	h := srv.routes()
	if rec := doReq(t, h, http.MethodPost, "/exists", "", `{"slug":"u_alice001"}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("/exists without auth = %d, want 401", rec.Code)
	}
	recEx0 := doReq(t, h, http.MethodPost, "/exists", testProvToken, `{"slug":"u_alice001"}`)
	if recEx0.Code != http.StatusOK || !strings.Contains(recEx0.Body.String(), `"exists":false`) {
		t.Fatalf("/exists before provision = %d %s", recEx0.Code, recEx0.Body.String())
	}
	if rec := doReq(t, h, http.MethodPost, "/provision", testProvToken, `{"slug":"u_alice001"}`); rec.Code != http.StatusOK {
		t.Fatalf("provision: %d %s", rec.Code, rec.Body.String())
	}
	recEx1 := doReq(t, h, http.MethodPost, "/exists", testProvToken, `{"slug":"u_alice001"}`)
	if recEx1.Code != http.StatusOK || !strings.Contains(recEx1.Body.String(), `"exists":true`) {
		t.Fatalf("/exists after provision = %d %s", recEx1.Code, recEx1.Body.String())
	}

	// 4. Rotate seeds config BEFORE stopping/removing the existing container, so a seed error leaves it running.
	fr.mu.Lock()
	fr.calls = nil
	fr.mu.Unlock()
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		if slices.Contains(args, "{{.State.Status}}") {
			return "running\n", "", nil
		}
		return "true|u_alice001\n", "", nil
	}
	fr.handlers["run"] = func(args []string) (string, string, error) {
		return "", "reclaim denied", errors.New("reclaim failed")
	}
	aliceData := filepath.Join(tenantsDir, "u_alice001", "data")
	if err := os.Chmod(aliceData, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(aliceData, 0o750) })

	recRotFail := doReq(t, h, http.MethodPost, "/rotate", testProvToken, `{"slug":"u_alice001"}`)
	if recRotFail.Code != http.StatusBadGateway {
		t.Fatalf("rotate on unseedable dir = %d, want 502", recRotFail.Code)
	}
	fr.mu.Lock()
	calls := slices.Clone(fr.calls)
	fr.mu.Unlock()
	for _, c := range calls {
		if c[0] == "stop" || c[0] == "rm" {
			t.Fatalf("Rotate tore down container before seeding succeeded: saw %v", c)
		}
	}
	_ = os.Chmod(aliceData, 0o750)
}

func TestDaemonConfigTiersAndFallbacks(t *testing.T) {
	fr := newFakeRunner()
	pol, err := PolicyFromEnv("")
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{
		Image:            DefaultNourideImage,
		Network:          "antares_edge",
		TenantsDir:       t.TempDir(),
		InferenceBaseURL: "http://literouter:20128/v1",
		InferenceAPIKey:  testInferenceKey,
		DefaultModel:     "kn/muse-ember-1-0:max",
		SmallModel:       "hy4-flash",
		HighModel:        "kn/muse-ember-1-0:max",
		FallbackModels:   []string{"hy4-flash", "glm-5-3-flash"},
		ApprovalsLevel:   "careful",
		Policy:           pol,
	}
	mgr, err := NewManager(cfg, fr, nil)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	toml := string(mgr.renderDaemonConfig("u_alice001", pol))
	for _, want := range []string{
		`small_model = "hy4-flash"`,
		`[llm.context]`,
		`summary_model = "small"`,
		`high_model = "kn/muse-ember-1-0:max"`,
		`fallbacks = [{ provider = "kenari", model = "hy4-flash" }, { provider = "kenari", model = "glm-5-3-flash" }]`,
		`identify = true`,
		`headers = { "x-tenant" = "u_alice001" }`,
		`tool_timeout_ms = 300000`,
	} {
		if !strings.Contains(toml, want) {
			t.Fatalf("renderDaemonConfig missing %s:\n%s", want, toml)
		}
	}

	noSmall := cfg
	noSmall.SmallModel = ""
	mgrNoSmall, err := NewManager(noSmall, fr, nil)
	if err != nil {
		t.Fatalf("NewManager without small model: %v", err)
	}
	if toml := string(mgrNoSmall.renderDaemonConfig("u_alice001", pol)); strings.Contains(toml, "[llm.context]") || strings.Contains(toml, "summary_model") {
		t.Fatalf("summary_model set without a small model:\n%s", toml)
	}

	bad := cfg
	bad.SmallModel = "../bad model"
	if _, err := NewManager(bad, fr, nil); err == nil {
		t.Fatal("expected invalid SmallModel to fail validation")
	}
}

func TestPullTargetAndImageLifecycle(t *testing.T) {
	cases := map[string]string{
		"ghcr.io/nouverse/nouride@sha256:abc":    "ghcr.io/nouverse/nouride:latest",
		"ghcr.io/nouverse/nouride:v2@sha256:abc": "ghcr.io/nouverse/nouride:v2",
		"ghcr.io/nouverse/nouride:edge":          "ghcr.io/nouverse/nouride:edge",
		"ghcr.io/nouverse/nouride":               "ghcr.io/nouverse/nouride:latest",
		"localhost:5000/nouride":                 "localhost:5000/nouride:latest",
		"localhost:5000/nouride@sha256:deadbeef": "localhost:5000/nouride:latest",
	}
	for in, want := range cases {
		if got := pullTarget(in); got != want {
			t.Errorf("pullTarget(%q) = %q, want %q", in, got, want)
		}
	}

	fr := newFakeRunner()
	activeID := "sha256:old111"
	pulledID := "sha256:old111"
	pulledDigest := "ghcr.io/nouverse/nouride@sha256:olddigest"
	var pullShouldFail bool
	var runImages []string

	fr.handlers["image"] = func(args []string) (string, string, error) {
		ref := args[len(args)-1]
		if strings.HasSuffix(ref, ":latest") {
			return pulledID + "|2026-12-07T10:00:00Z|" + pulledDigest + " \n", "", nil
		}
		if ref == DefaultNourideImage {
			return "sha256:old111|2026-12-01T00:00:00Z|" + DefaultNourideImage + "\n", "", nil
		}
		if ref == pulledDigest {
			return pulledID + "|2026-12-07T10:00:00Z|" + pulledDigest + "\n", "", nil
		}
		return "", "no such image", errors.New("not found")
	}
	fr.handlers["ps"] = func(args []string) (string, string, error) {
		return "c1\nc2\n", "", nil
	}
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		if slices.Contains(args, "{{.Image}}|{{.State.Running}}") {
			return activeID + "|true\nsha256:older000|false\n", "", nil
		}
		if slices.Contains(args, "{{.State.Status}}") {
			return "running\n", "", nil
		}
		return "true|u_alice001\n", "", nil
	}
	fr.handlers["pull"] = func(args []string) (string, string, error) {
		if pullShouldFail {
			return "", "registry error", errors.New("pull failed")
		}
		return "Pulled\n", "", nil
	}
	fr.handlers["run"] = func(args []string) (string, string, error) {
		runImages = append(runImages, args[len(args)-1])
		return "cid\n", "", nil
	}
	installExecHealthAndPreflight(fr, validPreflightJSON())

	srv, tenantsDir := newTestServer(t, fr, "")
	h := srv.routes()

	// Auth and body validation.
	if rec := doReq(t, h, http.MethodGet, "/image", "", ""); rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET /image unauth = %d", rec.Code)
	}
	if rec := doReq(t, h, http.MethodPost, "/image/update", "", `{}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("POST /image/update unauth = %d", rec.Code)
	}
	if rec := doReq(t, h, http.MethodPost, "/image/update", testProvToken, `{"image":"evil/img"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("POST /image/update unknown field = %d", rec.Code)
	}

	// Initial GET /image.
	rec := doReq(t, h, http.MethodGet, "/image", testProvToken, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /image = %d %s", rec.Code, rec.Body.String())
	}
	var st ImageStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode ImageStatus: %v", err)
	}
	if st.PullTarget != "ghcr.io/nouverse/nouride:latest" || st.ActiveImage != DefaultNourideImage ||
		st.Containers.Total != 2 || st.Containers.Running != 1 || st.Containers.UpToDate != 1 || st.Containers.Outdated != 1 {
		t.Fatalf("unexpected initial ImageStatus: %+v", st)
	}

	// Failed pull leaves activeImage untouched.
	pullShouldFail = true
	if rec := doReq(t, h, http.MethodPost, "/image/update", testProvToken, `{}`); rec.Code != http.StatusBadGateway {
		t.Fatalf("failed pull = %d, want 502", rec.Code)
	}
	if srv.mgr.ActiveImage() != DefaultNourideImage {
		t.Fatalf("failed pull changed ActiveImage to %q", srv.mgr.ActiveImage())
	}

	// Successful pull with new image ID.
	pullShouldFail = false
	pulledID = "sha256:new222"
	pulledDigest = "ghcr.io/nouverse/nouride@sha256:newdigest"
	recUpd := doReq(t, h, http.MethodPost, "/image/update", testProvToken, `{}`)
	if recUpd.Code != http.StatusOK {
		t.Fatalf("POST /image/update = %d %s", recUpd.Code, recUpd.Body.String())
	}
	var res ImageUpdateResult
	if err := json.Unmarshal(recUpd.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode ImageUpdateResult: %v", err)
	}
	if !res.Updated || res.ActiveImage != pulledDigest || res.ImageID != pulledID {
		t.Fatalf("unexpected ImageUpdateResult: %+v", res)
	}

	// Second pull with same ID reports updated=false.
	recSame := doReq(t, h, http.MethodPost, "/image/update", testProvToken, "")
	if recSame.Code != http.StatusOK {
		t.Fatalf("second POST /image/update = %d %s", recSame.Code, recSame.Body.String())
	}
	var res2 ImageUpdateResult
	_ = json.Unmarshal(recSame.Body.Bytes(), &res2)
	if res2.Updated {
		t.Fatalf("expected updated=false on unchanged image, got %+v", res2)
	}

	// A previous image that is no longer inspectable still reports a real change.
	srv.mgr.mu.Lock()
	srv.mgr.activeImage = "ghcr.io/nouverse/nouride@sha256:gone"
	srv.mgr.mu.Unlock()
	pulledID = "sha256:new333"
	pulledDigest = "ghcr.io/nouverse/nouride@sha256:newdigest3"
	recGone := doReq(t, h, http.MethodPost, "/image/update", testProvToken, `{}`)
	if recGone.Code != http.StatusOK {
		t.Fatalf("POST /image/update with missing previous = %d %s", recGone.Code, recGone.Body.String())
	}
	var resGone ImageUpdateResult
	_ = json.Unmarshal(recGone.Body.Bytes(), &resGone)
	if !resGone.Updated {
		t.Fatalf("expected updated=true when the previous image is gone, got %+v", resGone)
	}

	// Provision uses the new active image.
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		return "", "not found", errors.New("not found")
	}
	if rec := doReq(t, h, http.MethodPost, "/provision", testProvToken, `{"slug":"u_bob00001"}`); rec.Code != http.StatusOK {
		t.Fatalf("provision after update = %d %s", rec.Code, rec.Body.String())
	}
	if len(runImages) == 0 || runImages[len(runImages)-1] != pulledDigest {
		t.Fatalf("provision used image %v, want %q", runImages, pulledDigest)
	}

	// Persistence across NewManager with same cfg.Image vs changed cfg.Image.
	pol, _ := PolicyFromEnv("")
	cfgSame := Config{
		Image:            DefaultNourideImage,
		Network:          "antares_edge",
		TenantsDir:       tenantsDir,
		InferenceBaseURL: "https://kenari.id/v1",
		InferenceAPIKey:  testInferenceKey,
		Policy:           pol,
	}
	mgrSame, err := NewManager(cfgSame, fr, nil)
	if err != nil {
		t.Fatalf("NewManager same: %v", err)
	}
	if mgrSame.ActiveImage() != pulledDigest {
		t.Fatalf("restored ActiveImage = %q, want %q", mgrSame.ActiveImage(), pulledDigest)
	}

	cfgChanged := cfgSame
	cfgChanged.Image = "ghcr.io/nouverse/nouride:pinned-override"
	mgrChanged, err := NewManager(cfgChanged, fr, testRegistryClient("sha256:"+strings.Repeat("0", 64)))
	if err != nil {
		t.Fatalf("NewManager changed: %v", err)
	}
	if mgrChanged.ActiveImage() != cfgChanged.Image {
		t.Fatalf("changed config ActiveImage = %q, want %q", mgrChanged.ActiveImage(), cfgChanged.Image)
	}

	// When active image is absent locally, ImageStatus tallies Total/Running without mislabeling containers as Outdated.
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		if slices.Contains(args, "{{.Image}}|{{.State.Running}}") {
			return "sha256:something|true\n", "", nil
		}
		return "", "", nil
	}
	stMissing, err := mgrChanged.ImageStatus(t.Context())
	if err != nil {
		t.Fatalf("ImageStatus missing image: %v", err)
	}
	if stMissing.ImageID != "" || stMissing.Containers.Total != 1 || stMissing.Containers.Running != 1 || stMissing.Containers.UpToDate != 0 || stMissing.Containers.Outdated != 0 {
		t.Fatalf("unexpected ImageStatus for missing image: %+v", stMissing)
	}
}

func newManagerForTest(t *testing.T, fr Runner) (*Manager, string, ResolvedPolicy) {
	t.Helper()
	tenantsDir := t.TempDir()
	pol, err := PolicyFromEnv("")
	if err != nil {
		t.Fatalf("PolicyFromEnv: %v", err)
	}
	mgr, err := NewManager(testProvisionerConfig(tenantsDir, pol), fr, nil)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	return mgr, tenantsDir, pol
}

func installUpgradeFakes(fr *fakeRunner, slug string) {
	fr.handlers["image"] = func(args []string) (string, string, error) {
		return "sha256:new222|2026-12-07T10:00:00Z|ghcr.io/nouverse/nouride@sha256:newdigest\n", "", nil
	}
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		if slices.Contains(args, "{{.Image}}") {
			return "sha256:old111\n", "", nil
		}
		if slices.Contains(args, "{{.State.Status}}") {
			return "running\n", "", nil
		}
		return "true|" + slug + "\n", "", nil
	}
	fr.handlers["rm"] = func(args []string) (string, string, error) {
		return "", "", nil
	}
	fr.handlers["exec"] = func(args []string) (string, string, error) {
		return "", "", nil
	}
}

func callScript(args []string) string {
	if len(args) == 0 {
		return ""
	}
	return args[len(args)-1]
}

func findCallIndex(calls [][]string, start int, pred func([]string) bool) int {
	for i := start; i < len(calls); i++ {
		if pred(calls[i]) {
			return i
		}
	}
	return -1
}

func TestPreflightRejectsUnknownToolAndLeavesActiveAndTenantsAlone(t *testing.T) {
	fr := newFakeRunner()
	fr.handlers["pull"] = func(args []string) (string, string, error) { return "Pulled\n", "", nil }
	fr.handlers["image"] = func(args []string) (string, string, error) {
		return "sha256:candidate|2026-12-07T10:00:00Z|ghcr.io/nouverse/nouride@sha256:candidate\n", "", nil
	}
	fr.handlers["run"] = func(args []string) (string, string, error) { return "cid\n", "", nil }
	fr.handlers["rm"] = func(args []string) (string, string, error) { return "", "", nil }
	installExecHealthAndPreflight(fr, `{"health":{"code":200,"body":{"status":"ok","eventProtocol":"1.10"}},"status":{"code":200,"body":{"agents":[{"id":"assistant","enabled":true,"everyTool":false,"tools":["web_search","not_a_tool"]}]}},"memory":{"code":200}}`)

	srv, tenantsDir := newTestServer(t, fr, "")
	h := srv.routes()
	existingDir := filepath.Join(tenantsDir, "u_existing1")
	if err := os.MkdirAll(existingDir, 0o750); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(existingDir, "marker.txt")
	if err := os.WriteFile(marker, []byte("keep"), 0o640); err != nil {
		t.Fatal(err)
	}

	rec := doReq(t, h, http.MethodPost, "/image/update", testProvToken, `{}`)
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status=%d want 422 body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "new nouride image failed its compatibility check") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}
	if srv.mgr.ActiveImage() != DefaultNourideImage {
		t.Fatalf("failed preflight changed active image to %q", srv.mgr.ActiveImage())
	}
	if b, err := os.ReadFile(marker); err != nil || string(b) != "keep" {
		t.Fatalf("existing tenant changed: err=%v body=%q", err, string(b))
	}
	entries, err := os.ReadDir(tenantsDir)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	slices.Sort(names)
	if !slices.Equal(names, []string{imageStateFile, "u_existing1"}) {
		t.Fatalf("tenants dir entries=%v want existing tenant plus state only", names)
	}
	stateRaw, err := os.ReadFile(filepath.Join(tenantsDir, imageStateFile))
	if err != nil {
		t.Fatalf("read state: %v", err)
	}
	var st imageState
	if err := json.Unmarshal(stateRaw, &st); err != nil {
		t.Fatalf("decode state: %v", err)
	}
	if st.Active != DefaultNourideImage || st.Configured != DefaultNourideImage || st.LastUpdate == nil || st.LastUpdate.Outcome != "failed" || st.LastUpdate.Reason != "check_failed" {
		t.Fatalf("unexpected state after failed preflight: %+v lastUpdate=%+v", st, st.LastUpdate)
	}

	var preflightRun []string
	fr.mu.Lock()
	for _, c := range fr.calls {
		if c[0] == "run" && c[1] == "-d" {
			preflightRun = c
		}
	}
	fr.mu.Unlock()
	joined := strings.Join(preflightRun, " ")
	for _, want := range []string{"--network none", "NOURIDE_SYSTEM_PACKAGES=off", "--cap-drop ALL", "KENARI_API_KEY=sk-preflight-dummy"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("preflight run missing %q: %s", want, joined)
		}
	}
	for _, bad := range []string{"--restart", "antares.managed", "antares.tenant", testInferenceKey} {
		if strings.Contains(joined, bad) {
			t.Fatalf("preflight run should not contain %q: %s", bad, joined)
		}
	}
}

func TestPreflightCleanupOnFailure(t *testing.T) {
	for _, tc := range []struct {
		name     string
		startErr bool
	}{
		{"start fails", true},
		{"check fails", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fr := newFakeRunner()
			fr.handlers["run"] = func(args []string) (string, string, error) {
				if tc.startErr {
					return "", "start failed", errors.New("start failed")
				}
				return "cid\n", "", nil
			}
			fr.handlers["exec"] = func(args []string) (string, string, error) {
				if strings.Contains(callScript(args), "/api/control/status") {
					return `{"health":{"code":200,"body":{"status":"ok","eventProtocol":"1.10"}},"status":{"code":200,"body":{"agents":[{"id":"assistant","enabled":false,"everyTool":false,"tools":["web_search"]}]}},"memory":{"code":200}}`, "", nil
				}
				return "", "", nil
			}
			fr.handlers["rm"] = func(args []string) (string, string, error) { return "", "", nil }
			mgr, tenantsDir, _ := newManagerForTest(t, fr)
			if err := mgr.preflight(context.Background(), "sha256:candidate"); !errors.Is(err, ErrImageCheckFailed) {
				t.Fatalf("preflight err=%v want ErrImageCheckFailed", err)
			}
			calls := slices.Clone(fr.calls)
			rmIdx := findCallIndex(calls, 0, func(c []string) bool {
				return c[0] == "rm" && len(c) >= 3 && c[1] == "-f" && strings.HasPrefix(c[2], DefaultContainerPref+"u_")
			})
			if rmIdx < 0 {
				t.Fatalf("preflight did not rm -f its container: %v", calls)
			}
			entries, err := os.ReadDir(tenantsDir)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 0 {
				t.Fatalf("preflight left files behind: %v", entries)
			}
		})
	}
}

func TestRotateUpgradeSuccess(t *testing.T) {
	fr := newFakeRunner()
	slug := "u_upgrade1"
	mgr, tenantsDir, pol := newManagerForTest(t, fr)
	if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
		t.Fatal(err)
	}
	installUpgradeFakes(fr, slug)
	fr.handlers["run"] = func(args []string) (string, string, error) { return "cid\n", "", nil }

	cred, err := mgr.Rotate(context.Background(), slug, pol)
	if err != nil {
		t.Fatalf("Rotate: %v", err)
	}
	if cred.Profile != slug || len(cred.Key) != 64 || cred.Key == "old-key" {
		t.Fatalf("unexpected credential: %+v", cred)
	}
	tokRaw, err := os.ReadFile(filepath.Join(tenantsDir, slug, "data", ".control-token"))
	if err != nil || strings.TrimSpace(string(tokRaw)) != cred.Key {
		t.Fatalf("control token not updated: err=%v", err)
	}

	calls := slices.Clone(fr.calls)
	stopIdx := findCallIndex(calls, 0, func(c []string) bool { return c[0] == "stop" })
	backupIdx := findCallIndex(calls, 0, func(c []string) bool {
		return c[0] == "run" && c[1] == "--rm" && strings.Contains(callScript(c), "mv .nouride-db-backup.tmp")
	})
	startIdx := findCallIndex(calls, 0, func(c []string) bool {
		return c[0] == "run" && c[1] == "-d" && callScript(c) == DefaultNourideImage
	})
	if stopIdx < 0 || backupIdx < 0 || startIdx < 0 {
		t.Fatalf("missing upgrade calls stop=%d backup=%d start=%d calls=%v", stopIdx, backupIdx, startIdx, calls)
	}
	if !(stopIdx < backupIdx && backupIdx < startIdx) {
		t.Fatalf("wrong upgrade order stop=%d backup=%d start=%d", stopIdx, backupIdx, startIdx)
	}
	backupArgs := calls[backupIdx]
	backupJoined := strings.Join(backupArgs, " ")
	for _, want := range []string{"--network none", "--entrypoint sh", "sha256:old111", "nouride.db", "nouride.db-wal", "nouride.db-shm", "/target"} {
		if !strings.Contains(backupJoined, want) {
			t.Fatalf("backup command missing %q: %s", want, backupJoined)
		}
	}
	if findCallIndex(calls, 0, func(c []string) bool { return strings.Contains(callScript(c), "rm -f data/nouride.db") }) >= 0 {
		t.Fatalf("unexpected restore command on successful upgrade: %v", calls)
	}
	cleanupIdx := findCallIndex(calls, startIdx, func(c []string) bool {
		return c[0] == "run" && c[1] == "--rm" && strings.Contains(callScript(c), "rm -rf /target/.nouride-db-backup")
	})
	if cleanupIdx < 0 {
		t.Fatalf("backup copy was not removed after success: %v", calls)
	}
}

func TestRotateUpgradeFallbackRestoresDBAndStartsOld(t *testing.T) {
	fr := newFakeRunner()
	slug := "u_fallbk01"
	mgr, tenantsDir, pol := newManagerForTest(t, fr)
	if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
		t.Fatal(err)
	}
	installUpgradeFakes(fr, slug)
	cfgPath := filepath.Join(tenantsDir, slug, "agents", "assistant", "config.toml")
	var starts []string
	fr.handlers["run"] = func(args []string) (string, string, error) {
		if args[1] == "--rm" {
			return "", "", nil
		}
		img := callScript(args)
		starts = append(starts, img)
		if img == DefaultNourideImage {
			_ = os.WriteFile(cfgPath, []byte("enabled = [\"memory\"]\n"), 0o640)
			return "", "boom", errors.New("new start failed")
		}
		if img == "sha256:old111" {
			return "cid\n", "", nil
		}
		return "", "unexpected image", errors.New("unexpected image")
	}

	cred, err := mgr.Rotate(context.Background(), slug, pol)
	if err != nil {
		t.Fatalf("fallback Rotate should succeed on old image: %v", err)
	}
	if len(cred.Key) != 64 {
		t.Fatalf("bad credential key length: %d", len(cred.Key))
	}
	if !slices.Equal(starts, []string{DefaultNourideImage, "sha256:old111"}) {
		t.Fatalf("start image sequence=%v want [%s %s]", starts, DefaultNourideImage, "sha256:old111")
	}
	cfgRaw, err := os.ReadFile(cfgPath)
	if err != nil || !strings.Contains(string(cfgRaw), "memory_write") {
		t.Fatalf("fallback did not re-seed old tool config: err=%v config=%s", err, string(cfgRaw))
	}
	tokRaw, _ := os.ReadFile(filepath.Join(tenantsDir, slug, "data", ".control-token"))
	if strings.TrimSpace(string(tokRaw)) != cred.Key {
		t.Fatalf("fallback did not keep returned credential")
	}

	calls := slices.Clone(fr.calls)
	isBackup := func(c []string) bool {
		return c[0] == "run" && c[1] == "--rm" && strings.Contains(callScript(c), "mv .nouride-db-backup.tmp")
	}
	isNewStart := func(c []string) bool { return c[0] == "run" && c[1] == "-d" && callScript(c) == DefaultNourideImage }
	isRestore := func(c []string) bool {
		return c[0] == "run" && c[1] == "--rm" && strings.Contains(callScript(c), "rm -f data/nouride.db")
	}
	isOldStart := func(c []string) bool { return c[0] == "run" && c[1] == "-d" && callScript(c) == "sha256:old111" }
	stopIdx := findCallIndex(calls, 0, func(c []string) bool { return c[0] == "stop" })
	backupIdx := findCallIndex(calls, 0, isBackup)
	newIdx := findCallIndex(calls, 0, isNewStart)
	if stopIdx < 0 || backupIdx < 0 || newIdx < 0 {
		t.Fatalf("missing initial upgrade calls: %v", calls)
	}
	fallbackRmIdx := findCallIndex(calls, newIdx+1, func(c []string) bool { return c[0] == "rm" && c[1] == "-f" })
	restoreIdx := findCallIndex(calls, 0, isRestore)
	oldIdx := findCallIndex(calls, 0, isOldStart)
	if fallbackRmIdx < 0 || restoreIdx < 0 || oldIdx < 0 {
		t.Fatalf("missing fallback calls rm=%d restore=%d old=%d calls=%v", fallbackRmIdx, restoreIdx, oldIdx, calls)
	}
	if !(stopIdx < backupIdx && backupIdx < newIdx && newIdx < fallbackRmIdx && fallbackRmIdx < restoreIdx && restoreIdx < oldIdx) {
		t.Fatalf("wrong fallback order stop=%d backup=%d new=%d rm=%d restore=%d old=%d", stopIdx, backupIdx, newIdx, fallbackRmIdx, restoreIdx, oldIdx)
	}
	restoreJoined := strings.Join(calls[restoreIdx], " ")
	for _, want := range []string{"--network none", "--entrypoint sh", "sha256:old111", "rm -f data/nouride.db data/nouride.db-wal data/nouride.db-shm", "cp -p"} {
		if !strings.Contains(restoreJoined, want) {
			t.Fatalf("restore command missing %q: %s", want, restoreJoined)
		}
	}
	healthIdx := findCallIndex(calls, oldIdx+1, func(c []string) bool { return c[0] == "exec" })
	cleanupIdx := findCallIndex(calls, oldIdx+1, func(c []string) bool {
		return c[0] == "run" && c[1] == "--rm" && strings.Contains(callScript(c), "rm -rf /target/.nouride-db-backup")
	})
	if healthIdx < 0 || cleanupIdx < 0 || cleanupIdx < healthIdx {
		t.Fatalf("fallback old health/cleanup wrong order health=%d cleanup=%d", healthIdx, cleanupIdx)
	}

	stateRaw, err := os.ReadFile(filepath.Join(tenantsDir, imageStateFile))
	if err != nil {
		t.Fatalf("read state after fallback: %v", err)
	}
	var st imageState
	if err := json.Unmarshal(stateRaw, &st); err != nil {
		t.Fatal(err)
	}
	if st.Configured != DefaultNourideImage || st.Active != DefaultNourideImage || st.LastUpdate == nil || st.LastUpdate.Outcome != "kept_old" || st.LastUpdate.Reason != "tenant_kept_old" {
		t.Fatalf("unexpected fallback state: %+v lastUpdate=%+v", st, st.LastUpdate)
	}
	reloaded, err := NewManager(testProvisionerConfig(tenantsDir, pol), fr, nil)
	if err != nil {
		t.Fatalf("NewManager reload: %v", err)
	}
	if lu := reloaded.LastUpdate(); lu == nil || lu.Outcome != "kept_old" || lu.Reason != "tenant_kept_old" {
		t.Fatalf("fallback lastUpdate not persisted: %+v", lu)
	}
}

func TestRotateCopyFailureStartsOldImage(t *testing.T) {
	fr := newFakeRunner()
	slug := "u_copyfail1"
	mgr, tenantsDir, pol := newManagerForTest(t, fr)
	if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
		t.Fatal(err)
	}
	installUpgradeFakes(fr, slug)
	var starts []string
	restoreCalled := false
	fr.handlers["run"] = func(args []string) (string, string, error) {
		if args[1] == "--rm" {
			script := callScript(args)
			if strings.Contains(script, "mv .nouride-db-backup.tmp") {
				return "", "copy failed", errors.New("copy failed")
			}
			if strings.Contains(script, "rm -f data/nouride.db") {
				restoreCalled = true
			}
			return "", "", nil
		}
		starts = append(starts, callScript(args))
		return "cid\n", "", nil
	}
	cred, err := mgr.Rotate(context.Background(), slug, pol)
	if err != nil {
		t.Fatalf("Rotate with failed copy: %v", err)
	}
	if len(cred.Key) != 64 {
		t.Fatalf("bad credential key")
	}
	if restoreCalled {
		t.Fatal("copy failure should not run DB restore")
	}
	if len(starts) != 0 {
		t.Fatalf("copy failure created containers %v, want the old one started again", starts)
	}
	calls := slices.Clone(fr.calls)
	stopIdx := findCallIndex(calls, 0, func(c []string) bool { return c[0] == "stop" })
	backupIdx := findCallIndex(calls, 0, func(c []string) bool {
		return c[0] == "run" && c[1] == "--rm" && strings.Contains(callScript(c), "mv .nouride-db-backup.tmp")
	})
	oldIdx := findCallIndex(calls, 0, func(c []string) bool { return c[0] == "start" })
	if findCallIndex(calls, 0, func(c []string) bool { return c[0] == "rm" && !strings.HasSuffix(c[2], ".db") }) >= 0 {
		t.Fatalf("copy failure removed the old container: %v", calls)
	}
	if stopIdx < 0 || backupIdx < 0 || oldIdx < 0 || !(stopIdx < backupIdx && backupIdx < oldIdx) {
		t.Fatalf("wrong copy-failure order stop=%d backup=%d old=%d calls=%v", stopIdx, backupIdx, oldIdx, calls)
	}
	stateRaw, _ := os.ReadFile(filepath.Join(tenantsDir, imageStateFile))
	var st imageState
	if err := json.Unmarshal(stateRaw, &st); err != nil || st.LastUpdate == nil || st.LastUpdate.Outcome != "kept_old" || st.LastUpdate.Reason != "copy_failed" {
		t.Fatalf("copy failure state unexpected: %s", string(stateRaw))
	}
}

func TestImageStatusRegistryLatest(t *testing.T) {
	pol, _ := PolicyFromEnv("")
	newMgr := func(t *testing.T, activeDigest string, hc *http.Client) *Manager {
		fr := newFakeRunner()
		fr.handlers["image"] = func(args []string) (string, string, error) {
			return "sha256:active|2026-12-07T10:00:00Z|ghcr.io/nouverse/nouride@" + activeDigest + "\n", "", nil
		}
		mgr, err := NewManager(testProvisionerConfig(t.TempDir(), pol), fr, hc)
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		return mgr
	}
	var mu sync.Mutex
	digest := "sha256:" + strings.Repeat("b", 64)
	calls, fail := 0, false
	hc := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "ghcr.io" {
			return http.DefaultTransport.RoundTrip(r)
		}
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.URL.Path == "/token":
			return registryResponse(http.StatusOK, `{"token":"tok"}`, nil), nil
		case strings.HasPrefix(r.URL.Path, "/v2/nouverse/nouride/manifests/latest"):
			calls++
			if fail {
				return registryResponse(http.StatusBadGateway, "", nil), nil
			}
			if r.Method != http.MethodHead {
				return registryResponse(http.StatusMethodNotAllowed, "", nil), nil
			}
			if r.Header.Get("Authorization") != "Bearer tok" {
				return registryResponse(http.StatusUnauthorized, "", http.Header{"Www-Authenticate": []string{`Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:nouverse/nouride:pull"`}}), nil
			}
			return registryResponse(http.StatusOK, "", http.Header{"Docker-Content-Digest": []string{digest}}), nil
		}
		return registryResponse(http.StatusNotFound, "", nil), nil
	})}

	active := "sha256:" + strings.Repeat("a", 64)
	mgr := newMgr(t, active, hc)
	st, err := mgr.ImageStatus(context.Background())
	if err != nil {
		t.Fatalf("ImageStatus: %v", err)
	}
	if st.LatestDigest != digest || st.LatestCheckedAt == "" || st.UpdateAvailable == nil || !*st.UpdateAvailable {
		t.Fatalf("expected update available: %+v", st)
	}
	if _, err := time.Parse(time.RFC3339, st.LatestCheckedAt); err != nil {
		t.Fatalf("latestCheckedAt %q: %v", st.LatestCheckedAt, err)
	}
	firstCalls := calls
	if _, err := mgr.ImageStatus(context.Background()); err != nil {
		t.Fatalf("cached ImageStatus: %v", err)
	}
	if calls != firstCalls {
		t.Fatalf("registry queried %d times after cached status, want %d", calls, firstCalls)
	}

	digest = active
	stSame, err := newMgr(t, active, hc).ImageStatus(context.Background())
	if err != nil || stSame.UpdateAvailable == nil || *stSame.UpdateAvailable {
		t.Fatalf("expected up to date: %+v err=%v", stSame, err)
	}

	fail = true
	stFail, err := newMgr(t, active, hc).ImageStatus(context.Background())
	if err != nil {
		t.Fatalf("registry failure must not fail ImageStatus: %v", err)
	}
	if stFail.LatestDigest != "" || stFail.LatestCheckedAt != "" || stFail.UpdateAvailable != nil {
		t.Fatalf("expected unknown latest state: %+v", stFail)
	}
	if stFail.ImageID != "sha256:active" || stFail.PullTarget != "ghcr.io/nouverse/nouride:latest" {
		t.Fatalf("existing status lost on registry failure: %+v", stFail)
	}

	// With no local digest no comparison was made, so latestCheckedAt stays empty even when the registry answers.
	fail = false
	digest = "sha256:" + strings.Repeat("c", 64)
	frNoLocal := newFakeRunner()
	frNoLocal.handlers["image"] = func(args []string) (string, string, error) {
		return "sha256:active|2026-12-07T10:00:00Z|\n", "", nil
	}
	mgrNoLocal, err := NewManager(testProvisionerConfig(t.TempDir(), pol), frNoLocal, hc)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	stNoLocal, err := mgrNoLocal.ImageStatus(context.Background())
	if err != nil {
		t.Fatalf("ImageStatus without local digest: %v", err)
	}
	if stNoLocal.LatestDigest != digest || stNoLocal.LatestCheckedAt != "" || stNoLocal.UpdateAvailable != nil {
		t.Fatalf("expected unchecked latest state without local digest: %+v", stNoLocal)
	}
}

func TestOldStateFileWithoutLastUpdateLoads(t *testing.T) {
	fr := newFakeRunner()
	tenantsDir := t.TempDir()
	pol, _ := PolicyFromEnv("")
	legacyActive := "ghcr.io/nouverse/nouride@sha256:legacy"
	state := `{"configured":"` + DefaultNourideImage + `","active":"` + legacyActive + `"}`
	if err := os.WriteFile(filepath.Join(tenantsDir, imageStateFile), []byte(state), 0o640); err != nil {
		t.Fatal(err)
	}
	mgr, err := NewManager(testProvisionerConfig(tenantsDir, pol), fr, testRegistryClient("sha256:"+strings.Repeat("0", 64)))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	if mgr.ActiveImage() != legacyActive {
		t.Fatalf("active=%q want %q", mgr.ActiveImage(), legacyActive)
	}
	st, err := mgr.ImageStatus(context.Background())
	if err != nil {
		t.Fatalf("ImageStatus: %v", err)
	}
	if st.LastUpdate != nil {
		t.Fatalf("lastUpdate should be absent for old state: %+v", st.LastUpdate)
	}
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "lastUpdate") {
		t.Fatalf("ImageStatus JSON must omit absent lastUpdate: %s", raw)
	}
}

func TestLastUpdatePersistedAcrossNewManager(t *testing.T) {
	fr := newFakeRunner()
	tenantsDir := t.TempDir()
	pol, _ := PolicyFromEnv("")
	cfg := testProvisionerConfig(tenantsDir, pol)
	mgr, err := NewManager(cfg, fr, nil)
	if err != nil {
		t.Fatal(err)
	}
	srv := newServer(mgr, testProvToken, pol)
	h := srv.routes()
	installExecHealthAndPreflight(fr, validPreflightJSON())

	fr.handlers["pull"] = func(args []string) (string, string, error) {
		return "", "registry down", errors.New("pull failed")
	}
	if rec := doReq(t, h, http.MethodPost, "/image/update", testProvToken, `{}`); rec.Code != http.StatusBadGateway {
		t.Fatalf("failed pull status=%d body=%s", rec.Code, rec.Body.String())
	}
	reloaded, err := NewManager(cfg, fr, nil)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.ActiveImage() != DefaultNourideImage {
		t.Fatalf("failed pull lost active image: %q", reloaded.ActiveImage())
	}
	lu := reloaded.LastUpdate()
	if lu == nil || lu.Outcome != "failed" || lu.Reason != "pull_failed" {
		t.Fatalf("lastUpdate after failed pull=%+v", lu)
	}
	at, err := time.Parse(time.RFC3339, lu.At)
	if err != nil || !strings.HasSuffix(lu.At, "Z") {
		t.Fatalf("lastUpdate.at=%q not RFC3339 UTC: %v", lu.At, err)
	}
	_ = at

	fr.handlers["pull"] = func(args []string) (string, string, error) { return "Pulled\n", "", nil }
	fr.handlers["image"] = func(args []string) (string, string, error) {
		return "sha256:new222|2026-12-07T10:00:00Z|ghcr.io/nouverse/nouride@sha256:newdigest\n", "", nil
	}
	fr.handlers["run"] = func(args []string) (string, string, error) { return "cid\n", "", nil }
	fr.handlers["rm"] = func(args []string) (string, string, error) { return "", "", nil }
	if rec := doReq(t, h, http.MethodPost, "/image/update", testProvToken, `{}`); rec.Code != http.StatusOK {
		t.Fatalf("successful update status=%d body=%s", rec.Code, rec.Body.String())
	}
	reloaded2, err := NewManager(cfg, fr, nil)
	if err != nil {
		t.Fatal(err)
	}
	if reloaded2.ActiveImage() != "ghcr.io/nouverse/nouride@sha256:newdigest" {
		t.Fatalf("successful update active=%q", reloaded2.ActiveImage())
	}
	lu2 := reloaded2.LastUpdate()
	if lu2 == nil || lu2.Outcome != "ok" {
		t.Fatalf("lastUpdate after success=%+v", lu2)
	}
}

func TestRotateCutShortDuringUpgradeRestoresFirst(t *testing.T) {
	fr := newFakeRunner()
	slug := "u_cutshort1"
	mgr, tenantsDir, pol := newManagerForTest(t, fr)
	if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
		t.Fatal(err)
	}
	installUpgradeFakes(fr, slug)
	restoreFails := true
	var steps []string
	fr.handlers["run"] = func(args []string) (string, string, error) {
		script := callScript(args)
		switch {
		case strings.Contains(script, "mv .nouride-db-backup.tmp"):
			steps = append(steps, "copy")
		case strings.Contains(script, "rm -f data/nouride.db"):
			steps = append(steps, "restore")
			if restoreFails {
				return "", "", errors.New("host went away")
			}
		case args[1] == "-d":
			steps = append(steps, "start "+script)
			if script == DefaultNourideImage {
				return "", "", errors.New("new image broken")
			}
		}
		return "", "", nil
	}
	if _, err := mgr.Rotate(context.Background(), slug, pol); err == nil {
		t.Fatal("a failed restore must not start the old image on a damaged database")
	}
	if want := []string{"copy", "start " + DefaultNourideImage, "restore"}; !slices.Equal(steps, want) {
		t.Fatalf("steps=%v want %v", steps, want)
	}

	// A new process with no container left must still restore the copy, never take a new one.
	fr.handlers["inspect"] = func([]string) (string, string, error) {
		return "", "Error: No such object", errors.New("exit 1")
	}
	restoreFails, steps = false, nil
	reloaded, err := NewManager(testProvisionerConfig(tenantsDir, pol), fr, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := reloaded.Rotate(context.Background(), slug, pol); err != nil {
		t.Fatalf("Rotate after restart: %v", err)
	}
	if want := []string{"restore", "start sha256:old111"}; !slices.Equal(steps, want) {
		t.Fatalf("steps=%v want %v", steps, want)
	}
	if got := reloaded.unsettledUpgrade(slug); got != "" {
		t.Fatalf("upgrade still unsettled: %q", got)
	}
}

func TestRotateStopsWhenContainerCannotBeInspected(t *testing.T) {
	fr := newFakeRunner()
	slug := "u_inspect01"
	mgr, _, pol := newManagerForTest(t, fr)
	if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
		t.Fatal(err)
	}
	fr.handlers["inspect"] = func([]string) (string, string, error) {
		return "", "Cannot connect to the Docker daemon", errors.New("exit 1")
	}
	if _, err := mgr.Rotate(context.Background(), slug, pol); err == nil {
		t.Fatal("Rotate must not go on without knowing the current image")
	}
	for _, c := range fr.calls {
		if c[0] == "rm" || c[0] == "stop" || c[0] == "run" {
			t.Fatalf("unexpected docker call %v", c)
		}
	}
}

func TestDBScriptsCopyAndRestore(t *testing.T) {
	dir := t.TempDir()
	put := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, "data", name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	run := func(script string) error {
		script = strings.ReplaceAll(script, "/target", dir)
		script = strings.ReplaceAll(script, "chown 1000:1000", "ls")
		return exec.Command("sh", "-c", script).Run()
	}
	if err := os.Mkdir(filepath.Join(dir, "data"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := run(keepDBScript); err != nil {
		t.Fatalf("a tenant without a database must not fail: %v", err)
	}
	put("nouride.db", "old")
	if err := run(restoreDBScript); err == nil {
		t.Fatal("restore without a copy must fail")
	}
	if b, _ := os.ReadFile(filepath.Join(dir, "data", "nouride.db")); string(b) != "old" {
		t.Fatalf("restore without a copy touched the database: %q", b)
	}
	put("nouride.db-wal", "old-wal")
	if err := run(backupDBScript); err != nil {
		t.Fatalf("backup: %v", err)
	}
	put("nouride.db", "migrated")
	put("nouride.db-wal", "new-wal")
	put("nouride.db-shm", "new-shm")
	if err := run(keepDBScript); err != nil {
		t.Fatalf("keep: %v", err)
	}
	for range 2 {
		if err := run(restoreDBScript); err != nil {
			t.Fatalf("restore: %v", err)
		}
	}
	for name, want := range map[string]string{"nouride.db": "old", "nouride.db-wal": "old-wal", "nouride.db-shm": ""} {
		if b, _ := os.ReadFile(filepath.Join(dir, "data", name)); string(b) != want {
			t.Errorf("%s = %q, want %q", name, b, want)
		}
	}
	if err := run(cleanupDBScript); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".nouride-db-backup")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("copy left behind: %v", err)
	}
}

func TestRotateSettlesUpgradeFromTheContainerItFinds(t *testing.T) {
	for _, tc := range []struct{ name, running, wantStart string }{
		{"new image healthy: keep its database", "sha256:new222", DefaultNourideImage},
		{"old image present: database never changed", "sha256:old111", "sha256:old111"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fr := newFakeRunner()
			slug := "u_settle001"
			mgr, _, pol := newManagerForTest(t, fr)
			if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
				t.Fatal(err)
			}
			installUpgradeFakes(fr, slug)
			inspect := fr.handlers["inspect"]
			fr.handlers["inspect"] = func(args []string) (string, string, error) {
				if slices.Contains(args, "{{.Image}}") {
					return tc.running + "\n", "", nil
				}
				return inspect(args)
			}
			if err := mgr.markUpgrade(slug, "sha256:old111"); err != nil {
				t.Fatal(err)
			}
			if _, err := mgr.Rotate(context.Background(), slug, pol); err != nil {
				t.Fatal(err)
			}
			started := ""
			for _, c := range fr.calls {
				if strings.Contains(callScript(c), "rm -f data/nouride.db") {
					t.Fatal("restored a stale copy over the live database")
				}
				if c[0] == "run" && c[1] == "-d" {
					started = callScript(c)
				}
			}
			if started != tc.wantStart || mgr.unsettledUpgrade(slug) != "" {
				t.Fatalf("started %q want %q, unsettled %q", started, tc.wantStart, mgr.unsettledUpgrade(slug))
			}
		})
	}
}

func TestPolicyIsReappliedAfterFirstStart(t *testing.T) {
	for _, tc := range []struct {
		name     string
		toolsets []string
		restarts int
	}{
		{"without notes and cron", []string{"web"}, 1},
		{"with both", []string{"web", "notes", "cron"}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fr := newFakeRunner()
			slug := "u_reapply01"
			mgr, tenantsDir, _ := newManagerForTest(t, fr)
			pol, err := ResolvePolicy(tc.toolsets)
			if err != nil {
				t.Fatal(err)
			}
			cfgPath := filepath.Join(tenantsDir, slug, "agents", "blog-check", "config.toml")
			fr.handlers["inspect"] = func([]string) (string, string, error) {
				return "", "No such object", errors.New("exit 1")
			}
			fr.handlers["run"] = func([]string) (string, string, error) {
				return "", "", os.WriteFile(cfgPath, []byte(`enabled = ["web_search", "notes", "schedule"]`), 0o640)
			}
			if _, err := mgr.Provision(context.Background(), slug, pol); err != nil {
				t.Fatal(err)
			}
			restarts := 0
			for _, c := range fr.calls {
				if c[0] == "start" {
					restarts++
				}
			}
			b, _ := os.ReadFile(cfgPath)
			if restarts != tc.restarts || strings.Contains(string(b), "schedule") {
				t.Fatalf("restarts=%d want %d, config:\n%s", restarts, tc.restarts, b)
			}
		})
	}
}

func TestSameImageRotateStartsOnce(t *testing.T) {
	fr := newFakeRunner()
	slug := "u_sameimg01"
	mgr, _, pol := newManagerForTest(t, fr)
	if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
		t.Fatal(err)
	}
	installUpgradeFakes(fr, slug)
	inspect := fr.handlers["inspect"]
	fr.handlers["inspect"] = func(args []string) (string, string, error) {
		if slices.Contains(args, "{{.Image}}") {
			return "sha256:new222\n", "", nil
		}
		return inspect(args)
	}
	if _, err := mgr.Rotate(context.Background(), slug, pol); err != nil {
		t.Fatal(err)
	}
	var starts [][]string
	for _, c := range fr.calls {
		if c[0] == "run" || c[0] == "start" {
			starts = append(starts, c)
		}
	}
	if len(starts) != 1 || starts[0][1] != "-d" {
		t.Fatalf("container starts = %v, want one", starts)
	}
}

func TestRotateWithoutContainerCopiesDatabaseAndReappliesPolicy(t *testing.T) {
	fr := newFakeRunner()
	slug := "u_nocontnr1"
	mgr, tenantsDir, _ := newManagerForTest(t, fr)
	pol, err := ResolvePolicy([]string{"web"})
	if err != nil {
		t.Fatal(err)
	}
	if err := mgr.seedTenantDir(slug, "old-key", pol, false); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(tenantsDir, slug, "agents", "assistant", "config.toml")
	fr.handlers["inspect"] = func([]string) (string, string, error) {
		return "", "No such object", errors.New("exit 1")
	}
	var steps []string
	fr.handlers["run"] = func(args []string) (string, string, error) {
		switch script := callScript(args); {
		case script == keepDBScript:
			steps = append(steps, "copy")
		case script == cleanupDBScript:
			steps = append(steps, "remove copy")
		case args[1] == "-d":
			steps = append(steps, "first start")
			return "", "", os.WriteFile(cfgPath, []byte(`enabled = ["web_search", "notes", "schedule"]`), 0o640)
		}
		return "", "", nil
	}
	fr.handlers["start"] = func([]string) (string, string, error) {
		steps = append(steps, "start again")
		return "", "", nil
	}
	if _, err := mgr.Rotate(context.Background(), slug, pol); err != nil {
		t.Fatal(err)
	}
	if want := []string{"copy", "first start", "start again", "remove copy"}; !slices.Equal(steps, want) {
		t.Fatalf("steps=%v want %v", steps, want)
	}
	if b, _ := os.ReadFile(cfgPath); strings.Contains(string(b), "schedule") {
		t.Fatalf("policy not reapplied:\n%s", b)
	}
}

func TestPreflightNeedsEveryGrantedTool(t *testing.T) {
	good := validPreflightJSON()
	if err := validatePreflightOutput([]byte(good)); err != nil {
		t.Fatalf("valid output rejected: %v", err)
	}
	legacy := strings.Replace(good, `"memory",`, `"memory_read",`, 1)
	legacy = strings.Replace(legacy, `"person",`, `"person_record",`, 1)
	if err := validatePreflightOutput([]byte(legacy)); err != nil {
		t.Fatalf("legacy output rejected: %v", err)
	}
	for _, drop := range []string{`"memory",`, `"grep",`} {
		if err := validatePreflightOutput([]byte(strings.Replace(good, drop, "", 1))); err == nil {
			t.Errorf("output without %s passed", drop)
		}
	}
}

func TestUnfinishedImageCheckIsNotARejection(t *testing.T) {
	fr := newFakeRunner()
	mgr, _, _ := newManagerForTest(t, fr)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fr.handlers["image"] = func([]string) (string, string, error) {
		return "sha256:new222|2026-12-07T10:00:00Z|ghcr.io/nouverse/nouride@sha256:newdigest\n", "", nil
	}
	fr.handlers["run"] = func([]string) (string, string, error) {
		cancel()
		return "", "", context.Canceled
	}
	if _, err := mgr.PullImage(ctx); err == nil || errors.Is(err, ErrImageCheckFailed) {
		t.Fatalf("err=%v, want a failure that does not blame the image", err)
	}
	if lu := mgr.LastUpdate(); lu == nil || lu.Reason != "check_unfinished" || mgr.ActiveImage() != DefaultNourideImage {
		t.Fatalf("lastUpdate=%+v active=%s", lu, mgr.ActiveImage())
	}
}
