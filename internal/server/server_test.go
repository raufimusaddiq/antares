package server

import (
	"bytes"
	"context"
	"errors"
	"github.com/raufimusaddiq/antares/internal/webui"
	"io/fs"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"testing/fstest"
)

func get(h http.Handler, path string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

func TestHealthzAlwaysOK(t *testing.T) {
	s := New(func(context.Context) error { return errors.New("db down") }, t.TempDir())
	if rec := get(s.Routes(), "/healthz"); rec.Code != 200 {
		t.Fatalf("healthz %d", rec.Code)
	}
}

// #113: /api/version answers the build's commit and nothing else, uncached, without a session.
func TestVersionIsTheRevisionOnly(t *testing.T) {
	s := New(func(context.Context) error { return errors.New("db down") }, t.TempDir())
	for rev, want := range map[string]string{"": `{"revision":"unknown"}`, "abc123": `{"revision":"abc123"}`} {
		Revision = rev
		rec := get(s.Routes(), "/api/version")
		if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != want || rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("revision %q: %d %s %q", rev, rec.Code, rec.Body, rec.Header().Get("Cache-Control"))
		}
	}
	Revision = ""
}

func TestReadyzReflectsChecker(t *testing.T) {
	var err error
	s := New(func(context.Context) error { return err }, t.TempDir())
	if rec := get(s.Routes(), "/readyz"); rec.Code != 200 {
		t.Fatalf("ready %d", rec.Code)
	}
	err = errors.New("open /secret/path/antares.db: boom")
	rec := get(s.Routes(), "/readyz")
	if rec.Code != 503 || strings.Contains(rec.Body.String(), "secret") {
		t.Fatalf("not ready: %d %s", rec.Code, rec.Body)
	}
}

func TestStaticServing(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html>shell"), 0o644)
	os.WriteFile(filepath.Join(dir, "app.js"), []byte("js"), 0o644)
	os.WriteFile(filepath.Join(filepath.Dir(dir), "outside.txt"), []byte("nope"), 0o644)
	h := New(nil, dir).Routes()
	if rec := get(h, "/app.js"); rec.Code != 200 || rec.Body.String() != "js" {
		t.Fatalf("asset: %d", rec.Code)
	}
	if rec := get(h, "/chats/123"); rec.Code != 200 || !strings.Contains(rec.Body.String(), "shell") {
		t.Fatalf("spa fallback: %d", rec.Code)
	}
	// A shared chat (#250) is the app shell, kept out of search engines; other pages are not marked.
	if rec := get(h, "/s/abc"); rec.Code != 200 || rec.Header().Get("X-Robots-Tag") != "noindex, nofollow" {
		t.Fatalf("shared chat page: %d %v", rec.Code, rec.Header())
	}
	if rec := get(h, "/chats/123"); rec.Header().Get("X-Robots-Tag") != "" {
		t.Fatal("an ordinary page was marked noindex")
	}
	if rec := get(h, "/missing.js"); rec.Code != 404 {
		t.Fatalf("missing asset: %d", rec.Code)
	}
	if rec := get(h, "/api/nothing"); rec.Code != 404 || strings.Contains(rec.Body.String(), "shell") {
		t.Fatalf("api must not fall back: %d", rec.Code)
	}
	if rec := get(h, "/../outside.txt"); strings.Contains(rec.Body.String(), "nope") {
		t.Fatal("path traversal")
	}
}

func TestTrailingSlashProbesDoNotServeTheShell(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html>shell"), 0o644)
	s := New(func(context.Context) error { return errors.New("db down") }, dir)
	for _, p := range []string{"/readyz/", "/healthz/"} {
		rec := get(s.Routes(), p)
		if strings.Contains(rec.Body.String(), "<!doctype") {
			t.Errorf("%s served the SPA shell (status %d)", p, rec.Code)
		}
	}
	if rec := get(s.Routes(), "/readyz/"); rec.Code != 503 {
		t.Errorf("/readyz/ = %d with the database down, want 503", rec.Code)
	}
	if rec := get(s.Routes(), "/healthz/"); rec.Code != 200 {
		t.Errorf("/healthz/ = %d, want 200", rec.Code)
	}
}

func TestReservedPrefixesNeverServeTheShell(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html>shell"), 0o644)
	h := New(func(context.Context) error { return errors.New("db down") }, dir).Routes()
	for _, p := range []string{"/API/x", "/Api/x", "/api", "/API", "/readyz/x", "/readyz/health", "/healthz/x", "/READYZ", "/readyz//", "/readyz/./x"} {
		rec := get(h, p)
		if strings.Contains(rec.Body.String(), "<!doctype") || rec.Code != 404 {
			t.Errorf("%s -> %d %q", p, rec.Code, rec.Body.String())
		}
	}
	if rec := get(h, "/chats/readyz"); rec.Code != 200 {
		t.Errorf("an unrelated client route must still get the shell: %d", rec.Code)
	}
}

func TestAPIMixedCaseIDsReachTheMux(t *testing.T) {
	s := New(nil, t.TempDir())
	mux := s.routes()
	mux.HandleFunc("GET /api/chats/{id}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"id": r.PathValue("id")})
	})
	h := reserve(mux)
	if rec := get(h, "/api/chats/AbC"); rec.Code != 200 || !strings.Contains(rec.Body.String(), "AbC") {
		t.Fatalf("opaque mixed-case id must reach the route: %d %s", rec.Code, rec.Body)
	}
	if rec := get(h, "/API/chats/abc"); rec.Code != 404 {
		t.Fatalf("uppercase prefix stays reserved: %d", rec.Code)
	}
}

// The shell comes from the built bundle. These fail when the bundle is missing
// instead of falling back to some other page.
// The recorder previews a take through <audio src="blob:...">. Media falls back to default-src
// ('none') unless media-src allows it, so the header the shell really ships must name blob: and,
// for <video>/<audio src="/api/media?id=..."> and /api/assets audio, 'self'; nothing broader,
// with every other restriction intact.
func TestShellCSPAllowsBlobAudioPlaybackOnly(t *testing.T) {
	h := New(nil, "").WithAssets(webui.FS()).Routes()
	for _, p := range []string{"/", "/login"} {
		dirs := map[string][]string{}
		for _, d := range strings.Split(get(h, p).Header().Get("Content-Security-Policy"), ";") {
			f := strings.Fields(d)
			if len(f) > 0 {
				dirs[f[0]] = f[1:]
			}
		}
		if got := dirs["media-src"]; len(got) != 2 || got[0] != "'self'" || got[1] != "blob:" {
			t.Errorf("%s media-src = %v, want exactly ['self' blob:]", p, got)
		}
		if got := dirs["default-src"]; len(got) != 1 || got[0] != "'none'" {
			t.Errorf("%s default-src = %v, must stay 'none'", p, got)
		}
		if _, ok := dirs["object-src"]; ok || strings.Contains(strings.Join(dirs["script-src"], " "), "blob:") || strings.Contains(strings.Join(dirs["connect-src"], " "), "blob:") {
			t.Errorf("%s blob: must not leak beyond media-src: %v", p, dirs)
		}
	}
}

func TestRootServesTheBuiltBundle(t *testing.T) {
	h := New(nil, "").WithAssets(webui.FS()).Routes()
	for _, p := range []string{"/", "/pending", "/error", "/login"} {
		rec := get(h, p)
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `<div id="root">`) {
			t.Fatalf("%s: %d %q", p, rec.Code, rec.Body.String())
		}
		if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") || strings.Contains(csp, "unsafe") ||
			!strings.Contains(csp, "style-src 'self' 'sha256-") || strings.Count(csp, "sha256-") != 1 ||
			!strings.Contains(csp, "font-src 'self';") {
			t.Errorf("%s csp = %q", p, csp)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s shell must not be cached", p)
		}
		wantCSP := "default-src 'none'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' " + openUIStyleHash + "; connect-src 'self' https://cloudflareinsights.com; img-src 'self' blob:; media-src 'self' blob:; font-src 'self'; frame-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
		if got := rec.Header().Get("Content-Security-Policy"); got != wantCSP {
			t.Errorf("%s CSP = %q, want %q", p, got, wantCSP)
		}
	}
	shell := get(h, "/").Body.String()
	m := regexp.MustCompile(`src="(/assets/[^"]+\.js)"`).FindStringSubmatch(shell)
	if m == nil {
		t.Fatal("shell has no script")
	}
	js := get(h, m[1])
	if js.Code != 200 || !strings.Contains(js.Header().Get("Content-Type"), "javascript") || !strings.Contains(js.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("bundle script: %d %v", js.Code, js.Header())
	}
}

func TestMissingBundleIsNotFoundNotAFallback(t *testing.T) {
	for name, fsys := range map[string]fs.FS{"empty": fstest.MapFS{}, "assets only": fstest.MapFS{"assets/x.js": {Data: []byte("x")}}} {
		h := New(nil, "").WithAssets(fsys).Routes()
		for _, p := range []string{"/", "/pending"} {
			if rec := get(h, p); rec.Code != 404 {
				t.Errorf("%s %s = %d %q", name, p, rec.Code, rec.Body.String())
			}
		}
	}
}

func TestPWAPublicAssets(t *testing.T) {
	h := New(nil, "").WithAssets(webui.FS()).Routes()
	for _, p := range []string{"/sw.js", "/manifest.webmanifest", "/offline.html", "/icon-192.png", "/icon-512.png"} {
		rec := get(h, p)
		if rec.Code != 200 {
			t.Fatalf("%s: %d", p, rec.Code)
		}
		if p == "/sw.js" || p == "/manifest.webmanifest" {
			if rec.Header().Get("Cache-Control") != "no-cache" {
				t.Errorf("%s must revalidate", p)
			}
		}
		if p == "/sw.js" && (strings.Contains(rec.Body.String(), "__VERSION__") || strings.Contains(rec.Body.String(), "__PRECACHE__") || strings.Contains(rec.Body.String(), "__OPTIONAL__")) {
			t.Error("service worker was not versioned by the build")
		}
		if p == "/offline.html" {
			if rec.Header().Get("Content-Security-Policy") != get(h, "/").Header().Get("Content-Security-Policy") {
				t.Error("offline shell must have the same pinned CSP")
			}
			if !strings.Contains(rec.Body.String(), "You are offline") || !strings.Contains(rec.Body.String(), "role=\"status\"") {
				t.Error("offline shell must announce its state")
			}
		}
	}
	if got := get(h, "/manifest.webmanifest").Header().Get("Content-Type"); got != "application/manifest+json" {
		t.Errorf("manifest Content-Type = %q", got)
	}
}

// A dot or empty segment under a reserved root is 404, never the mux's redirect to
// the cleaned path: a client that follows it would land on a route it did not ask for.
func TestDotSegmentsUnderReservedRootsAre404NotARedirect(t *testing.T) {
	h := New(func(context.Context) error { return nil }, t.TempDir()).Routes()
	for _, p := range []string{"/api/admin/users/..", "/api/admin/users/.", "/api/admin/../me", "/api/x//y", "/api//x", "/api/./x",
		"/healthz/..", "/readyz/./", "/api/admin/users/../../..", "/api/admin/users/%2e%2e", "/api/admin/users/..%2f"} {
		for _, m := range []string{"GET", "POST"} {
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(m, p, nil))
			if rec.Code != 404 || rec.Header().Get("Location") != "" {
				t.Errorf("%s %s -> %d Location=%q", m, p, rec.Code, rec.Header().Get("Location"))
			}
		}
	}
	if rec := get(h, "/api/"); rec.Code != 404 { // the reserved catch-all, unchanged
		t.Errorf("/api/ -> %d", rec.Code)
	}
}

// The push worker is a static file at the root (its scope is the whole origin), checked
// for updates on every load, and never answered with the app shell.
func TestServiceWorkerIsServedFreshAndIsNotTheShell(t *testing.T) {
	h := New(func(context.Context) error { return nil }, "").WithAssets(webui.FS()).Routes()
	rec := get(h, "/sw.js")
	if rec.Code != 200 || !strings.Contains(rec.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("sw.js = %d %q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if rec.Header().Get("Cache-Control") != "no-cache" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("headers = %v", rec.Header())
	}
	body := rec.Body.String()
	if !strings.Contains(body, "showNotification") || strings.Contains(body, "<div id=\"root\">") {
		t.Errorf("sw.js is not the worker: %.80s", body)
	}
	if !strings.Contains(body, `addEventListener("push"`) || !strings.Contains(body, "notificationclick") {
		t.Error("the worker does not handle push")
	}
}

// #114: the method is client-chosen, so a non-standard one is logged as OTHER, never verbatim.
func TestAccessLogNeverCarriesAnArbitraryMethod(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	s := New(func(context.Context) error { return nil }, t.TempDir())
	for _, m := range []string{"PRIVATE-PROMPT-77", "GET"} {
		rec := httptest.NewRecorder()
		s.Routes().ServeHTTP(rec, httptest.NewRequest(m, "/api/nope", nil))
	}
	got := buf.String()
	if strings.Contains(got, "PRIVATE-PROMPT-77") || !strings.Contains(got, "method=OTHER") || !strings.Contains(got, "method=GET") {
		t.Fatalf("access log:\n%s", got)
	}
}

// The edge's analytics beacon is the one third party the page may talk to: exactly these two hosts, in script-src and
// connect-src, and nowhere else. Any other origin, a wildcard or 'unsafe-*' is a change to the policy that must be made on
// purpose and in this test.
func TestShellCSPAllowsOnlyTheEdgeBeacon(t *testing.T) {
	h := New(nil, "").WithAssets(webui.FS()).Routes()
	csp := get(h, "/").Header().Get("Content-Security-Policy")
	dirs := map[string][]string{}
	for _, d := range strings.Split(csp, ";") {
		if f := strings.Fields(d); len(f) > 0 {
			dirs[f[0]] = f[1:]
		}
	}
	want := map[string][]string{"script-src": {"'self'", "https://static.cloudflareinsights.com"}, "connect-src": {"'self'", "https://cloudflareinsights.com"}}
	for name, wantHosts := range want {
		if got := strings.Join(dirs[name], " "); got != strings.Join(wantHosts, " ") {
			t.Errorf("%s = %q, want %q", name, got, strings.Join(wantHosts, " "))
		}
	}
	// Every token of every directive is one of our own kinds or one of the two beacon hosts: no other origin, no wildcard, no
	// unsafe keyword, no plain http, whichever directive it is added to.
	allowed := func(v string) bool {
		switch {
		case v == "'self'", v == "'none'", v == "blob:":
			return true
		case strings.HasPrefix(v, "'sha256-") && strings.HasSuffix(v, "'"):
			return true
		case v == cloudflareBeaconScript, v == cloudflareBeaconConnect:
			return true
		}
		return false
	}
	for name, vals := range dirs {
		for _, v := range vals {
			if !allowed(v) {
				t.Errorf("%s allows %q, which is neither ours nor the edge beacon", name, v)
			}
		}
	}
	// The beacon hosts are allowed only where the beacon needs them.
	for name, vals := range dirs {
		for _, v := range vals {
			if (v == cloudflareBeaconScript && name != "script-src") || (v == cloudflareBeaconConnect && name != "connect-src") {
				t.Errorf("%s allows %q, which belongs to another directive", name, v)
			}
		}
	}
}
