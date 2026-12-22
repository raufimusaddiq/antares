// Command nouride-provisioner is a host-side helper that provisions, rotates,
// stops, and removes per-user vanilla Nouride containers on behalf of Antares.
// It keeps Docker access out of the Antares web container and protects all
// mutating endpoints with a bearer token.
package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

type server struct {
	mgr           *Manager
	token         string
	defaultPolicy ResolvedPolicy
	mu            sync.Mutex
	// pullMu serialises image updates without blocking provision/rotate/stop, which share mu.
	pullMu sync.Mutex
}

func newServer(mgr *Manager, token string, defaultPolicy ResolvedPolicy) *server {
	return &server{mgr: mgr, token: token, defaultPolicy: defaultPolicy}
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.health)
	mux.HandleFunc("POST /provision", s.auth(s.provision))
	mux.HandleFunc("POST /rotate", s.auth(s.rotate))
	mux.HandleFunc("POST /stop", s.auth(s.stop))
	mux.HandleFunc("POST /deprovision", s.auth(s.deprovision))
	mux.HandleFunc("POST /exists", s.auth(s.exists))
	mux.HandleFunc("GET /image", s.auth(s.imageStatus))
	mux.HandleFunc("POST /image/update", s.auth(s.imageUpdate))
	return mux
}

func (s *server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		got := strings.TrimPrefix(auth, "Bearer ")
		if !strings.HasPrefix(auth, "Bearer ") || subtle.ConstantTimeCompare([]byte(got), []byte(s.token)) != 1 {
			writeErr(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, r)
	}
}

func opCtx(r *http.Request) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(r.Context()), opBudget)
}

func (s *server) begin(w http.ResponseWriter, r *http.Request) (context.Context, func()) {
	s.mu.Lock()
	ctx, cancel := opCtx(r)
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(opBudget + writeSlack))
	return ctx, func() { cancel(); s.mu.Unlock() }
}

func (s *server) health(w http.ResponseWriter, r *http.Request) {
	revision, modified := buildRevision()
	body := map[string]any{"status": "ok", "revision": revision, "modified": modified}
	code := http.StatusOK
	if !s.mgr.Reachable(r.Context()) {
		body["status"] = "docker unreachable"
		code = http.StatusServiceUnavailable
	}
	writeJSON(w, code, body)
}

func (s *server) readRequest(w http.ResponseWriter, r *http.Request) (string, ResolvedPolicy, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, 2048)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var req struct {
		Slug       string   `json:"slug"`
		Toolsets   []string `json:"toolsets"`
		ImageModel string   `json:"imageModel"`
		VideoModel string   `json:"videoModel"`
	}
	if err := dec.Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid request body")
		return "", ResolvedPolicy{}, false
	}
	if err := ValidateSlug(req.Slug); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return "", ResolvedPolicy{}, false
	}
	if req.Slug == preflightSlug {
		writeErr(w, http.StatusBadRequest, "slug is reserved")
		return "", ResolvedPolicy{}, false
	}
	if !ValidModelID(req.ImageModel) || !ValidModelID(req.VideoModel) {
		writeErr(w, http.StatusBadRequest, "invalid media model")
		return "", ResolvedPolicy{}, false
	}
	pol := s.defaultPolicy
	if req.Toolsets != nil {
		p, err := ResolvePolicy(req.Toolsets)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return "", ResolvedPolicy{}, false
		}
		pol = p
	}
	return req.Slug, pol, true
}

func (s *server) provision(w http.ResponseWriter, r *http.Request) {
	slug, pol, ok := s.readRequest(w, r)
	if !ok {
		return
	}
	ctx, done := s.begin(w, r)
	defer done()

	cred, err := s.mgr.Provision(ctx, slug, pol)
	if err != nil {
		code := http.StatusBadGateway
		if errors.Is(err, ErrKeyExists) {
			code = http.StatusConflict
		}
		writeErr(w, code, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"profile":    cred.Profile,
		"key":        cred.Key,
		"endpoint":   cred.Endpoint,
		"created_at": time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *server) rotate(w http.ResponseWriter, r *http.Request) {
	slug, pol, ok := s.readRequest(w, r)
	if !ok {
		return
	}
	ctx, done := s.begin(w, r)
	defer done()

	cred, err := s.mgr.Rotate(ctx, slug, pol)
	if err != nil {
		code := http.StatusBadGateway
		if errors.Is(err, ErrNoProfile) {
			code = http.StatusNotFound
		}
		writeErr(w, code, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{
		"profile":    cred.Profile,
		"key":        cred.Key,
		"endpoint":   cred.Endpoint,
		"created_at": time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *server) stop(w http.ResponseWriter, r *http.Request) {
	slug, _, ok := s.readRequest(w, r)
	if !ok {
		return
	}
	ctx, done := s.begin(w, r)
	defer done()

	if err := s.mgr.Stop(ctx, slug); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"profile": slug, "status": "stopped"})
}

func (s *server) deprovision(w http.ResponseWriter, r *http.Request) {
	slug, _, ok := s.readRequest(w, r)
	if !ok {
		return
	}
	ctx, done := s.begin(w, r)
	defer done()

	if err := s.mgr.Deprovision(ctx, slug); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"profile": slug, "status": "deprovisioned"})
}

func (s *server) exists(w http.ResponseWriter, r *http.Request) {
	slug, _, ok := s.readRequest(w, r)
	if !ok {
		return
	}
	ctx, done := s.begin(w, r)
	defer done()

	present, err := s.mgr.Exists(ctx, slug)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"profile": slug, "exists": present})
}

func (s *server) imageStatus(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	st, err := s.mgr.ImageStatus(ctx)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *server) imageUpdate(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 2048)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var body struct{}
	if err := dec.Decode(&body); err != nil && !errors.Is(err, io.EOF) {
		writeErr(w, http.StatusBadRequest, "invalid request body")
		return
	} else if err == nil {
		if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
			writeErr(w, http.StatusBadRequest, "invalid request body")
			return
		}
	}

	s.pullMu.Lock()
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), pullBudget)
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(pullBudget + writeSlack))
	defer func() {
		cancel()
		s.pullMu.Unlock()
	}()

	res, err := s.mgr.PullImage(ctx)
	if err != nil {
		if errors.Is(err, ErrImageCheckFailed) {
			writeErr(w, http.StatusUnprocessableEntity, "new nouride image failed its compatibility check")
			return
		}
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func parseCSVEnv(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []string
	for _, p := range strings.Split(raw, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func main() {
	token := os.Getenv("PROVISIONER_TOKEN")
	if len(token) < MinSecretLen {
		log.Fatalf("PROVISIONER_TOKEN must be at least %d characters", MinSecretLen)
	}
	pol, err := PolicyFromEnv(os.Getenv("PROVISIONER_ALLOWED_TOOLSETS"))
	if err != nil {
		log.Fatalf("PROVISIONER_ALLOWED_TOOLSETS: %v", err)
	}

	cfg := Config{
		Image:              os.Getenv("PROVISIONER_NOURIDE_IMAGE"),
		Network:            os.Getenv("PROVISIONER_DOCKER_NETWORK"),
		TenantsDir:         os.Getenv("PROVISIONER_TENANTS_DIR"),
		ContainerPrefix:    os.Getenv("PROVISIONER_CONTAINER_PREFIX"),
		MemoryLimit:        os.Getenv("PROVISIONER_CONTAINER_MEMORY"),
		PidsLimit:          os.Getenv("PROVISIONER_CONTAINER_PIDS"),
		InferenceBaseURL:   os.Getenv("PROVISIONER_INFERENCE_BASE_URL"),
		InferenceAPIKey:    os.Getenv("PROVISIONER_INFERENCE_API_KEY"),
		DefaultModel:       os.Getenv("PROVISIONER_DEFAULT_MODEL"),
		SmallModel:         strings.TrimSpace(os.Getenv("PROVISIONER_SMALL_MODEL")),
		HighModel:          strings.TrimSpace(os.Getenv("PROVISIONER_HIGH_MODEL")),
		FallbackModels:     parseCSVEnv(os.Getenv("PROVISIONER_FALLBACK_MODELS")),
		Timezone:           os.Getenv("PROVISIONER_TIMEZONE"),
		ApprovalsLevel:     os.Getenv("PROVISIONER_APPROVALS_LEVEL"),
		MediaMCPURL:        os.Getenv("PROVISIONER_MEDIA_MCP_URL"),
		MediaTokenSecret:   []byte(os.Getenv("PROVISIONER_MEDIA_TOKEN_SECRET")),
		MediaInternalURL:   os.Getenv("PROVISIONER_MEDIA_MCP_INTERNAL_URL"),
		MediaInternalToken: os.Getenv("PROVISIONER_MEDIA_MCP_INTERNAL_TOKEN"),
		Policy:             pol,
	}

	mgr, err := NewManager(cfg, nil, nil)
	if err != nil {
		log.Fatalf("config: %v", err)
	}

	addr := os.Getenv("PROVISIONER_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8750"
	}

	srv := &http.Server{
		Addr:              addr,
		Handler:           newServer(mgr, token, pol).routes(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	log.Printf("nouride-provisioner listening on %s (prefix=%s network=%s)", addr, mgr.cfg.ContainerPrefix, mgr.cfg.Network)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("listen: %v", err)
	}
}
