package smoke

// A real Antares (store, auth, tenant pipeline, chat, HTTP server) in-process,
// talking over HTTP to a fake provisioner and per-tenant fake Nouride containers, with a fake OIDC
// provider for the login. Everything the smoke test sends crosses a real socket
// to the real handlers; only the two upstreams and Google are fabricated. All
// values are fabricated.

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/auth"
	"github.com/raufimusaddiq/antares/internal/blog"
	"github.com/raufimusaddiq/antares/internal/chat"
	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/secrets"
	"github.com/raufimusaddiq/antares/internal/server"
	"github.com/raufimusaddiq/antares/internal/store"
	"github.com/raufimusaddiq/antares/internal/tenant"
)

const (
	testOrigin   = "https://antares.smoke.test"
	provToken    = "fabricated-provisioner-token-0123456789abcdef"
	clientID     = "smoke-client-id"
	clientSecret = "fabricated-client-secret-0123456789"
)

// ---- fake OIDC provider ---------------------------------------------------------------

type idp struct {
	url  string
	key  *rsa.PrivateKey
	mu   sync.Mutex
	subs map[string]idpGrant // code -> grant
}

type idpGrant struct {
	sub, email, nonce, challenge, aud string
}

func newIDP(t *testing.T) *idp {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	p := &idp{key: k, subs: map[string]idpGrant{}}
	srv := httptest.NewServer(p)
	t.Cleanup(srv.Close)
	p.url = srv.URL
	return p
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func (p *idp) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/jwks":
		json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{{
			"kty": "RSA", "kid": "k1", "use": "sig", "alg": "RS256",
			"n": b64(p.key.N.Bytes()), "e": b64(big.NewInt(int64(p.key.E)).Bytes())}}})
	case "/token":
		_ = r.ParseForm()
		p.mu.Lock()
		g, ok := p.subs[r.Form.Get("code")]
		delete(p.subs, r.Form.Get("code"))
		p.mu.Unlock()
		sum := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
		if !ok || b64(sum[:]) != g.challenge || r.Form.Get("client_secret") != clientSecret {
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
			return
		}
		now := time.Now().Unix()
		hdr, _ := json.Marshal(map[string]string{"alg": "RS256", "kid": "k1", "typ": "JWT"})
		pl, _ := json.Marshal(map[string]any{"iss": p.url, "aud": g.aud, "sub": g.sub, "email": g.email, "email_verified": true,
			"name": g.sub, "nonce": g.nonce, "iat": now, "exp": now + 600})
		signing := b64(hdr) + "." + b64(pl)
		d := sha256.Sum256([]byte(signing))
		sig, _ := rsa.SignPKCS1v15(rand.Reader, p.key, crypto.SHA256, d[:])
		json.NewEncoder(w).Encode(map[string]string{"id_token": signing + "." + b64(sig), "access_token": "unused"})
	default:
		http.NotFound(w, r)
	}
}

func (p *idp) endpoints() auth.Endpoints {
	return auth.Endpoints{Issuer: p.url, Auth: p.url + "/authorize", Token: p.url + "/token", JWKS: p.url + "/jwks", Issued: []string{p.url}}
}

// login completes the whole Authorization Code + PKCE flow against Antares the way
// a browser does: /start, the provider's redirect target, the callback.
func (p *idp) login(c *Client, sub string) func(context.Context) (*Session, error) {
	return func(ctx context.Context) (*Session, error) {
		start, err := http.NewRequestWithContext(ctx, "GET", c.Base+"/api/auth/google/start", nil)
		if err != nil {
			return nil, err
		}
		resp, err := c.HTTP.Do(start)
		if err != nil {
			return nil, err
		}
		resp.Body.Close()
		loc, err := url.Parse(resp.Header.Get("Location"))
		if err != nil || resp.StatusCode != 302 || !strings.HasPrefix(loc.String(), p.url+"/authorize") {
			return nil, fmt.Errorf("start did not redirect to the provider: %d %q", resp.StatusCode, resp.Header.Get("Location"))
		}
		var flow string
		for _, ck := range resp.Cookies() {
			if ck.Name == "__Host-antares_oidc" {
				flow = ck.Value
			}
		}
		q := loc.Query()
		code := "code-" + sub
		p.mu.Lock()
		p.subs[code] = idpGrant{sub: sub, email: sub + "@smoke.invalid", nonce: q.Get("nonce"), challenge: q.Get("code_challenge"), aud: q.Get("client_id")}
		p.mu.Unlock()
		cb, _ := http.NewRequestWithContext(ctx, "GET", c.Base+"/api/auth/google/callback?code="+code+"&state="+url.QueryEscape(q.Get("state")), nil)
		cb.AddCookie(&http.Cookie{Name: "__Host-antares_oidc", Value: flow})
		resp, err = c.HTTP.Do(cb)
		if err != nil {
			return nil, err
		}
		resp.Body.Close()
		for _, ck := range resp.Cookies() {
			if ck.Name == SessionCookie && ck.Value != "" {
				return &Session{Name: sub, Cookie: ck.Value}, nil
			}
		}
		return nil, fmt.Errorf("callback issued no session (HTTP %d, Location %q)", resp.StatusCode, resp.Header.Get("Location"))
	}
}

// ---- fake Nouride + provisioner --------------------------------------------------------

type fakeNouride struct {
	mu        sync.Mutex
	servers   map[string]*httptest.Server
	origins   map[string]string
	keys      map[string]string // profile -> x-nouride-token
	staleFor  map[string]bool   // profile -> exec enabled
	stopped   map[string]bool   // profile -> container stopped
	sessions  map[string]string // chatID -> profile
	msgs      map[string][]map[string]any
	runs      map[string]*fakeRun // nr.<chatID>.<since> -> run
	byChat    map[string]*fakeRun // profile+":"+chatID -> latest run
	soulCheck map[string]bool     // profile -> last SOUL.md had blog-check v3
	seq       map[string]int64
	n         int
	stale     bool   // provisioner left exec enabled for newly provisioned containers
	mode      string // "ok", "fail", "empty", "hang"
	closed    chan struct{}
	closeOnce sync.Once
}

type fakeRun struct {
	profile, chatID, input, mode string
	check                        bool
}

func newFakeNouride(t *testing.T) *fakeNouride {
	f := &fakeNouride{
		servers:   map[string]*httptest.Server{},
		origins:   map[string]string{},
		keys:      map[string]string{},
		staleFor:  map[string]bool{},
		stopped:   map[string]bool{},
		sessions:  map[string]string{},
		msgs:      map[string][]map[string]any{},
		runs:      map[string]*fakeRun{},
		byChat:    map[string]*fakeRun{},
		soulCheck: map[string]bool{},
		seq:       map[string]int64{},
		mode:      "ok",
		closed:    make(chan struct{}),
	}
	t.Cleanup(f.closeAll)
	return f
}

func (f *fakeNouride) setMode(m string) { f.mu.Lock(); f.mode = m; f.mu.Unlock() }
func (f *fakeNouride) setStale(v bool)  { f.mu.Lock(); f.stale = v; f.mu.Unlock() }

func (f *fakeNouride) originFor(slug string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.origins[slug]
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

func (f *fakeNouride) serve(profile string, w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	f.mu.Lock()
	stopped := f.stopped[profile]
	f.mu.Unlock()
	if stopped {
		http.Error(w, "container stopped", http.StatusServiceUnavailable)
		return
	}
	if r.Method == http.MethodGet && path == "/health" {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"status":"ok","eventProtocol":"1.10"}`)
		return
	}
	f.mu.Lock()
	key, known := f.keys[profile]
	stale := f.staleFor[profile]
	mode := f.mode
	f.mu.Unlock()
	switch {
	case !known:
		http.Error(w, "unknown container", http.StatusNotFound)
		return
	case r.Header.Get("X-Nouride-Token") != key:
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	body, _ := io.ReadAll(r.Body)
	switch {
	case r.Method == http.MethodGet && path == "/api/control/status":
		tools := []string{"web_search", "web_fetch", "memory_read", "memory_write", "person_record", "person_notes", "notes"}
		if stale {
			tools = append(tools, "exec")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status": "ok",
			"agents": []map[string]any{{
				"id":       "assistant",
				"enabled":  true,
				"provider": "mock",
				"model":    "mock-v1",
				"tools":    tools,
			}},
		})
	case r.Method == http.MethodGet && path == "/api/control/providers":
		_, _ = io.WriteString(w, `{"providers":[]}`)
	case r.Method == http.MethodGet && path == "/api/control/mcp":
		_, _ = io.WriteString(w, `{"servers":[]}`)
	case r.Method == http.MethodGet && path == "/api/control/skills":
		_, _ = io.WriteString(w, `{"agents":[{"agentId":"assistant","skills":[]}]}`)
	case r.Method == http.MethodGet && path == "/api/control/memory/agents/assistant":
		_, _ = io.WriteString(w, `{"content":"ok","exists":true}`)
	case r.Method == http.MethodGet && path == "/api/control/approvals":
		_, _ = io.WriteString(w, `{"approvals":[]}`)
	case r.Method == http.MethodPost && path == "/api/control/agents/assistant/files/SOUL.md":
		var in struct {
			Content string `json:"content"`
		}
		_ = json.Unmarshal(body, &in)
		f.mu.Lock()
		f.soulCheck[profile] = strings.Contains(in.Content, "blog-check v3")
		f.mu.Unlock()
		_, _ = io.WriteString(w, `{"ok":true}`)
	case r.Method == http.MethodGet && path == "/api/control/sessions":
		_, _ = io.WriteString(w, `{"sessions":[],"total":0}`)
	case r.Method == http.MethodGet && strings.HasPrefix(path, "/api/control/sessions/") && strings.HasSuffix(path, "/turns"):
		rawSID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/sessions/"), "/turns")
		chatID := strings.TrimPrefix(rawSID, "ses_assistant:web:dashboard:")
		f.mu.Lock()
		owner, m := f.sessions[chatID], f.msgs[chatID]
		f.mu.Unlock()
		if owner != profile {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"earlier": m, "turns": []any{}})
	case r.Method == http.MethodGet && strings.HasPrefix(path, "/api/control/sessions/") && strings.HasSuffix(path, "/live"):
		rawSID := strings.TrimSuffix(strings.TrimPrefix(path, "/api/control/sessions/"), "/live")
		chatID := strings.TrimPrefix(rawSID, "ses_assistant:web:dashboard:")
		f.mu.Lock()
		run := f.byChat[profile+":"+chatID]
		f.mu.Unlock()
		if run == nil {
			_, _ = io.WriteString(w, `{"turn":null}`)
			return
		}
		st, out := f.outcome(run)
		if st == "completed" {
			st = "done"
		}
		fmt.Fprintf(w, `{"turn":{"status":%q,"reply":%q}}`, st, out)
	case r.Method == http.MethodDelete && strings.HasPrefix(path, "/api/control/sessions/"):
		rawSID := strings.TrimPrefix(path, "/api/control/sessions/")
		chatID := strings.TrimPrefix(rawSID, "ses_assistant:web:dashboard:")
		f.mu.Lock()
		owner := f.sessions[chatID]
		delete(f.sessions, chatID)
		f.mu.Unlock()
		if owner != profile {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"session not found"}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"turns":1,"stopped":0}`)
	case r.Method == http.MethodGet && path == "/api/control/events":
		f.mu.Lock()
		f.seq[profile]++
		seq := f.seq[profile]
		f.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"latest": seq})
	case r.Method == http.MethodPost && path == "/api/control/chat/send":
		var in struct {
			ChatID string `json:"chatId"`
			Text   string `json:"text"`
		}
		_ = json.Unmarshal(body, &in)
		f.mu.Lock()
		seq := f.seq[profile]
		runID := fmt.Sprintf("nr.%s.%d", in.ChatID, seq)
		fr := &fakeRun{
			profile: profile,
			chatID:  in.ChatID,
			input:   in.Text,
			mode:    mode,
			check:   f.soulCheck[profile],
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
		f.mu.Lock()
		run := f.runs["nr."+chatID+"."+since]
		if run == nil {
			run = f.byChat[profile+":"+chatID]
		}
		f.mu.Unlock()
		if run == nil || run.profile != profile {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		if run.mode == "hang" {
			select {
			case <-r.Context().Done():
			case <-f.closed:
			}
			return
		}
		st, out := f.outcome(run)
		if st == "completed" {
			fmt.Fprintf(w, "event: message\ndata: %s\n\n", mustJSON(map[string]any{"kind": "reply", "data": map[string]any{"text": out}}))
			fmt.Fprintf(w, "event: message\ndata: %s\n\n", mustJSON(map[string]any{"kind": "turn", "data": map[string]any{"phase": "end", "status": "done", "reply": out}}))
		} else {
			fmt.Fprintf(w, "event: message\ndata: %s\n\n", mustJSON(map[string]any{"kind": "turn", "data": map[string]any{"phase": "end", "status": "failed"}}))
		}
	case r.Method == http.MethodPost && path == "/api/control/stop":
		_, _ = io.WriteString(w, `{"stopped":1}`)
	default:
		http.NotFound(w, r)
	}
}

// outcome is the run's result; it also writes the turns into the transcript the
// first time a finished run is read.
func (f *fakeNouride) outcome(run *fakeRun) (status, output string) {
	if run.check { // the blog's AI check: a valid envelope, as the real assistant is asked to return
		return "completed", `{"version":1,"notes":[{"kind":"fact","text":"Both claims check out.","afterNode":0}],"blocks":[{"kind":"table","afterNode":1,` +
			`"markup":"root = Card([tbl])\ntbl = Table([Col(\"City\", [\"Jakarta\"]), Col(\"People\", [11000000], \"number\")])","fallback":"Jakarta: 11,000,000",` +
			`"sources":[{"url":"https://example.org/jakarta","title":"Jakarta population","retrievedAt":"` + time.Now().UTC().Format("2006-01-02") + `"}]}]}`
	}
	switch run.mode {
	case "hang":
		return "running", ""
	case "fail":
		return "failed", ""
	case "empty":
		f.record(run, "")
		return "completed", ""
	}
	out := "Hello from the fake Nouride: I am working."
	f.record(run, out)
	return "completed", out
}

func (f *fakeNouride) record(run *fakeRun, reply string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.msgs[run.chatID]) > 0 {
		return
	}
	f.msgs[run.chatID] = []map[string]any{{"role": "user", "content": run.input}, {"role": "assistant", "content": reply}}
}

func mustJSON(v any) string { b, _ := json.Marshal(v); return string(b) }

func (f *fakeNouride) provisioner(t *testing.T) *httptest.Server {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+provToken {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		var in struct{ Slug string }
		_ = json.NewDecoder(r.Body).Decode(&in)
		if r.URL.Path == "/stop" {
			f.mu.Lock()
			f.stopped[in.Slug] = true
			f.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]string{"profile": in.Slug, "status": "stopped"})
			return
		}
		raw := make([]byte, 24)
		_, _ = rand.Read(raw)
		f.mu.Lock()
		_, exists := f.keys[in.Slug]
		if r.URL.Path == "/provision" && exists {
			f.mu.Unlock()
			http.Error(w, "exists", http.StatusConflict)
			return
		}
		key := hex.EncodeToString(raw)
		f.keys[in.Slug] = key
		f.staleFor[in.Slug] = f.stale
		delete(f.stopped, in.Slug)
		srv, hasSrv := f.servers[in.Slug]
		f.mu.Unlock()

		if !hasSrv {
			srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				f.serve(in.Slug, w, req)
			}))
			f.mu.Lock()
			if existing, ok := f.servers[in.Slug]; ok {
				f.mu.Unlock()
				srv.Close()
				srv = existing
			} else {
				f.servers[in.Slug] = srv
				f.origins[in.Slug] = srv.URL
				f.mu.Unlock()
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"profile":    in.Slug,
			"key":        key,
			"endpoint":   srv.URL,
			"created_at": "2026-10-23T00:00:00Z",
		})
	}))
	t.Cleanup(s.Close)
	return s
}

// ---- the stack ---------------------------------------------------------------------------

type stack struct {
	t       *testing.T
	idp     *idp
	backend *fakeNouride
	db      *sql.DB
	srv     *httptest.Server
	client  *Client
	red     *Redactor
	wrap    func(http.Handler) http.Handler
	cmu     sync.Mutex
	cookies map[string]string // sub -> session cookie value, filled as accounts sign in
}

func (s *stack) cookie(sub string) string {
	s.cmu.Lock()
	defer s.cmu.Unlock()
	return s.cookies[sub]
}

// newStack starts Antares. wrap, if set, sits in front of Antares' handler: it is
// how a test plants a defect (an ownership check that stopped working) to prove
// the smoke test notices it.
func newStack(t *testing.T, stale bool, wrap func(*stack, http.Handler) http.Handler) *stack {
	t.Helper()
	t.Setenv("ANTARES_MODELS_URL", "http://literouter.example.test:20128/v1/models") // required setting; no model list is read here
	s := &stack{t: t, idp: newIDP(t), backend: newFakeNouride(t), red: &Redactor{}, cookies: map[string]string{}}
	s.backend.setStale(stale)
	prov := s.backend.provisioner(t)

	db, err := store.Open(filepath.Join(t.TempDir(), "antares.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	s.db = db
	ctx, cancel := context.WithCancel(context.Background())
	if _, err := store.Migrate(ctx, db, store.Migrations()); err != nil {
		t.Fatal(err)
	}
	if _, err := store.BootstrapAdmin(ctx, db, s.idp.url, "sub-admin", "sub-admin@smoke.invalid", time.Now()); err != nil {
		t.Fatal(err)
	}
	box, err := secrets.New(bytes.Repeat([]byte{9}, 32))
	if err != nil {
		t.Fatal(err)
	}
	helper, err := nouride.NewHelper(prov.URL, provToken, nil)
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := nouride.NewVerifier("", nouride.DefaultAllowedToolsets, nil, s.backend.originFor)
	if err != nil {
		t.Fatal(err)
	}
	tenants, err := tenant.New(tenant.Options{DB: db, Box: box, Helper: helper, Verifier: verifier, MaxAttempts: 2, BaseBackoff: 20 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	go tenants.Run(ctx)
	hx := nouride.NewClient(nouride.ClientOptions{OriginFor: s.backend.originFor})
	chats, err := chat.New(chat.Options{DB: db, Box: box, Nouride: hx})
	if err != nil {
		t.Fatal(err)
	}
	blogs, err := blog.New(blog.Options{DB: db, Nouride: hx, Box: box, Spend: chats})
	if err != nil {
		t.Fatal(err)
	}
	identity, err := auth.New(auth.Options{DB: db, Blog: blogs, Endpoints: s.idp.endpoints(), ClientID: clientID, ClientSecret: clientSecret,
		PublicOrigin: testOrigin, Tenants: tenants, Chat: chats})
	if err != nil {
		t.Fatal(err)
	}
	static := t.TempDir()
	shell := `<!doctype html><html><head><meta name="robots" content="noindex" /><title>Antares</title><meta name="description" content="x" /><link rel="canonical" href="https://example.test/" /></head><body><div id="root"></div></body></html>`
	if err := os.WriteFile(filepath.Join(static, "index.html"), []byte(shell), 0o600); err != nil {
		t.Fatal(err)
	}
	h := server.New(func(context.Context) error { return nil }, static).WithAuth(identity).
		WithBlog(func(ctx context.Context, slug string) (server.PageMeta, error) {
			m, err := blogs.Meta(ctx, slug)
			if errors.Is(err, blog.ErrNotFound) {
				err = server.ErrNoPage
			}
			return server.PageMeta{Title: m.Title, Description: m.Description}, err
		}, nil).Routes()
	if wrap != nil {
		h = wrap(s, h)
	}
	s.srv = httptest.NewServer(h)
	t.Cleanup(func() {
		s.srv.CloseClientConnections()
		cancel()
		chats.Close()
		tenants.Close()
		s.srv.Close()
	})
	s.client = NewClient(s.srv.URL, testOrigin, s.red)
	return s
}

// actor signs a fabricated account in through the fake OIDC flow.
func (s *stack) actor(name, sub string) *Actor {
	login := s.idp.login(s.client, sub)
	return &Actor{Name: name, Login: func(ctx context.Context) (*Session, error) {
		sess, err := login(ctx)
		if err == nil {
			s.red.Add(sess.Cookie)
			s.cmu.Lock()
			s.cookies[sub] = sess.Cookie
			s.cmu.Unlock()
		}
		return sess, err
	}}
}

func (s *stack) config() *Config {
	return &Config{Client: s.client, RunID: "t1",
		Admin: s.actor("admin", "sub-admin"), A: s.actor("A", "sub-a"), B: s.actor("B", "sub-b"), Pending: s.actor("pending", "sub-pending"),
		RunTimeout: 15 * time.Second, TenantTimeout: 30 * time.Second, FailedGrace: 500 * time.Millisecond, Poll: 25 * time.Millisecond}
}

func (s *stack) run(cfg *Config) Report {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	r := &Runner{Red: s.red}
	started := time.Now()
	Run(ctx, cfg, r)
	return r.Report(s.srv.URL, "t1", started)
}

func (r Report) step(id string) StepResult {
	for _, s := range r.Steps {
		if s.ID == id {
			return s
		}
	}
	return StepResult{ID: id, Status: "missing"}
}

// waitAdminReady blocks until the bootstrap admin's own tenant is READY, so a test
// can change the world after that point.
func (s *stack) waitAdminReady() {
	s.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		var st string
		if err := s.db.QueryRow(`SELECT tenant_status FROM users WHERE role = 'ADMIN'`).Scan(&st); err == nil && st == "READY" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.t.Fatal("admin tenant never became READY")
}

// ownerSub is the google_sub of whoever owns the chat or run an /api path names.
func (s *stack) ownerSub(path string) string {
	var q string
	switch {
	case strings.HasPrefix(path, "/api/chats/"):
		q = `SELECT u.google_sub FROM chats c JOIN users u ON u.id = c.user_id WHERE c.id = ?`
	case strings.HasPrefix(path, "/api/runs/"):
		q = `SELECT u.google_sub FROM runs c JOIN users u ON u.id = c.user_id WHERE c.id = ?`
	default:
		return ""
	}
	id := strings.SplitN(strings.TrimPrefix(strings.TrimPrefix(path, "/api/chats/"), "/api/runs/"), "/", 2)[0]
	var sub string
	_ = s.db.QueryRow(q, id).Scan(&sub)
	return sub
}
