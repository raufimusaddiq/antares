package auth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/raufimusaddiq/antares/internal/nouride"
)

type fakeNourideUpdater struct {
	status    nouride.ImageStatus
	statusErr error
	pull      nouride.ImageUpdateResult
	pullErr   error
	onPull    func()
}

func (f *fakeNourideUpdater) ImageStatus(context.Context) (nouride.ImageStatus, error) {
	return f.status, f.statusErr
}

func (f *fakeNourideUpdater) PullImage(ctx context.Context) (nouride.ImageUpdateResult, error) {
	if f.onPull != nil {
		f.onPull()
	}
	if err := ctx.Err(); err != nil {
		return nouride.ImageUpdateResult{}, &nouride.Failure{Class: nouride.ErrRetryable, Detail: "pull cancelled"}
	}
	return f.pull, f.pullErr
}

type fakeTenants struct {
	mu     sync.Mutex
	kicked []string
}

func (f *fakeTenants) Kick(userID string) {
	f.mu.Lock()
	f.kicked = append(f.kicked, userID)
	f.mu.Unlock()
}

func boolPtr(v bool) *bool { return &v }

func TestAdminNourideUpdateGuardsAndStates(t *testing.T) {
	h := newHarness(t)
	admin := h.userIn("adm", "APPROVED", "READY", "ADMIN", true)
	user := h.userIn("usr", "APPROVED", "READY", "USER", true)
	anon := h.browser()

	for name, b := range map[string]*browser{"ordinary user": user, "anonymous": anon} {
		if w := b.get("/api/admin/runtime-update"); w.Code != http.StatusForbidden && w.Code != http.StatusUnauthorized {
			t.Errorf("%s GET = %d", name, w.Code)
		}
		if w := b.send("POST", "/api/admin/runtime-update", `{}`, sameOriginHdr); w.Code != http.StatusForbidden && w.Code != http.StatusUnauthorized {
			t.Errorf("%s POST = %d", name, w.Code)
		}
	}

	if w := admin.send("POST", "/api/admin/runtime-update", `{}`, map[string]string{
		"Content-Type": "application/json",
		"Origin":       "https://evil.example",
	}); w.Code != http.StatusForbidden {
		t.Errorf("cross-origin POST = %d, want 403", w.Code)
	}
	if w := admin.send("POST", "/api/admin/runtime-update", `{"image":"evil/img"}`, sameOriginHdr); w.Code != http.StatusBadRequest {
		t.Errorf("unknown field POST = %d, want 400", w.Code)
	}

	// nil updater -> NOT_CONFIGURED on GET, 503 PROVISIONER_UNAVAILABLE on POST.
	w := admin.get("/api/admin/runtime-update")
	if w.Code != http.StatusOK {
		t.Fatalf("GET NOT_CONFIGURED = %d %s", w.Code, w.Body.String())
	}
	var st adminNourideStatusView
	if err := json.Unmarshal(w.Body.Bytes(), &st); err != nil || st.State != "NOT_CONFIGURED" || st.Tenants.Ready != 2 {
		t.Fatalf("unexpected NOT_CONFIGURED view: %+v err=%v", st, err)
	}
	if w := admin.send("POST", "/api/admin/runtime-update", `{}`, sameOriginHdr); w.Code != http.StatusServiceUnavailable || errCode(t, w.Body.Bytes()) != "PROVISIONER_UNAVAILABLE" {
		t.Fatalf("POST NOT_CONFIGURED = %d %s", w.Code, w.Body.String())
	}

	// UNSUPPORTED and UNAVAILABLE states.
	upd := &fakeNourideUpdater{statusErr: nouride.ErrUnsupported, pullErr: nouride.ErrUnsupported}
	h.a.nourideUpdater = upd
	w = admin.get("/api/admin/runtime-update")
	_ = json.Unmarshal(w.Body.Bytes(), &st)
	if st.State != "UNSUPPORTED" {
		t.Fatalf("state = %q, want UNSUPPORTED", st.State)
	}
	if w := admin.send("POST", "/api/admin/runtime-update", `{}`, sameOriginHdr); w.Code != http.StatusNotImplemented || errCode(t, w.Body.Bytes()) != "UPDATE_UNSUPPORTED" {
		t.Fatalf("POST UNSUPPORTED = %d %s", w.Code, w.Body.String())
	}

	upd.statusErr = errors.New("boom")
	upd.pullErr = errors.New("pull boom")
	w = admin.get("/api/admin/runtime-update")
	_ = json.Unmarshal(w.Body.Bytes(), &st)
	if st.State != "UNAVAILABLE" {
		t.Fatalf("state = %q, want UNAVAILABLE", st.State)
	}
	if w := admin.send("POST", "/api/admin/runtime-update", `{}`, sameOriginHdr); w.Code != http.StatusBadGateway || errCode(t, w.Body.Bytes()) != "PROVISIONER_FAILED" {
		t.Fatalf("POST failed = %d %s", w.Code, w.Body.String())
	}
	// Failed pull must not requeue tenants and must write a failed audit row.
	if n := h.count(`SELECT COUNT(*) FROM users WHERE tenant_status = 'CONFIGURING'`); n != 0 {
		t.Fatalf("failed pull requeued %d tenants", n)
	}
	if n := h.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'nouride.update' AND outcome = 'failed'`); n != 1 {
		t.Fatalf("failed audit rows = %d, want 1", n)
	}
	if n := h.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'nouride.update' AND outcome = 'unsupported'`); n != 1 {
		t.Fatalf("unsupported audit rows = %d, want 1", n)
	}
}

func TestAdminNourideUpdateSuccessRequeuesAndKicks(t *testing.T) {
	h := newHarness(t)
	admin := h.userIn("adm", "APPROVED", "READY", "ADMIN", true)
	_ = h.userIn("usr", "APPROVED", "READY", "USER", true)
	_ = h.userIn("pend", "PENDING", "UNPROVISIONED", "USER", false)

	ft := &fakeTenants{}
	h.a.tenants = ft
	h.a.nourideUpdater = &fakeNourideUpdater{
		status: nouride.ImageStatus{
			PullTarget:      "ghcr.io/nouverse/nouride:latest",
			ActiveImage:     "ghcr.io/nouverse/nouride@sha256:old",
			ImageID:         "sha256:old",
			Digest:          "ghcr.io/nouverse/nouride@sha256:old",
			CreatedAt:       "2026-12-01T00:00:00Z",
			LatestDigest:    "sha256:newest",
			LatestCheckedAt: "2026-12-02T00:00:00Z",
			UpdateAvailable: boolPtr(true),
			Containers:      nouride.ContainerSummary{Total: 2, Running: 2, UpToDate: 2, Outdated: 0},
			LastUpdate:      &nouride.LastUpdate{At: "2026-12-01T00:00:00Z", Outcome: "failed", Reason: "check_failed"},
		},
		pull: nouride.ImageUpdateResult{
			PullTarget:  "ghcr.io/nouverse/nouride:latest",
			ActiveImage: "ghcr.io/nouverse/nouride@sha256:new",
			ImageID:     "sha256:new",
			Digest:      "ghcr.io/nouverse/nouride@sha256:new",
			CreatedAt:   "2026-12-07T12:00:00Z",
			Updated:     true,
		},
	}

	w := admin.get("/api/admin/runtime-update")
	if w.Code != http.StatusOK {
		t.Fatalf("GET OK = %d %s", w.Code, w.Body.String())
	}
	var st adminNourideStatusView
	_ = json.Unmarshal(w.Body.Bytes(), &st)
	if st.State != "OK" || st.Containers == nil || st.Containers.Total != 2 || st.Tenants.Ready != 2 {
		t.Fatalf("unexpected OK status: %+v", st)
	}
	if st.LastUpdate == nil || st.LastUpdate.Outcome != "failed" || st.LastUpdate.Reason != "check_failed" {
		t.Fatalf("unexpected lastUpdate passthrough: %+v", st.LastUpdate)
	}
	if st.LatestDigest != "sha256:newest" || st.LatestCheckedAt != "2026-12-02T00:00:00Z" || st.UpdateAvailable == nil || !*st.UpdateAvailable {
		t.Fatalf("unexpected latest state passthrough: %+v", st)
	}

	w = admin.send("POST", "/api/admin/runtime-update", `{}`, sameOriginHdr)
	if w.Code != http.StatusOK {
		t.Fatalf("POST OK = %d %s", w.Code, w.Body.String())
	}
	var res adminNourideUpdateView
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode update view: %v", err)
	}
	if !res.Updated || res.Reverifying != 2 || res.ActiveImage != "ghcr.io/nouverse/nouride@sha256:new" {
		t.Fatalf("unexpected update view: %+v", res)
	}
	if n := h.count(`SELECT COUNT(*) FROM users WHERE tenant_status = 'CONFIGURING'`); n != 2 {
		t.Fatalf("CONFIGURING count = %d, want 2", n)
	}
	if len(ft.kicked) != 2 {
		t.Fatalf("kicked = %v, want 2 user IDs", ft.kicked)
	}
	if n := h.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'nouride.update' AND outcome = 'ok'`); n != 1 {
		t.Fatalf("ok audit rows = %d, want 1", n)
	}
}

func TestAdminNourideUpdateRejectsFailedCompatibilityCheck(t *testing.T) {
	h := newHarness(t)
	admin := h.userIn("adm", "APPROVED", "READY", "ADMIN", true)
	_ = h.userIn("usr", "APPROVED", "READY", "USER", true)
	ft := &fakeTenants{}
	h.a.tenants = ft
	h.a.nourideUpdater = &fakeNourideUpdater{
		pullErr: &nouride.Failure{
			Class:  errors.Join(nouride.ErrPermanent, nouride.ErrCheckFailed),
			Detail: "new nouride image failed its compatibility check",
		},
	}

	w := admin.send("POST", "/api/admin/runtime-update", `{}`, sameOriginHdr)
	if w.Code != http.StatusBadGateway || errCode(t, w.Body.Bytes()) != "IMAGE_REJECTED" {
		t.Fatalf("POST failed check = %d %s, want 502 IMAGE_REJECTED", w.Code, w.Body.String())
	}
	if n := h.count(`SELECT COUNT(*) FROM users WHERE tenant_status = 'CONFIGURING'`); n != 0 {
		t.Fatalf("failed compatibility check requeued %d tenants", n)
	}
	if len(ft.kicked) != 0 {
		t.Fatalf("failed compatibility check kicked %v", ft.kicked)
	}
	if n := h.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'nouride.update' AND outcome = 'failed'`); n != 1 {
		t.Fatalf("failed audit rows = %d, want 1", n)
	}
}

func TestAdminNourideUpdateReportsActivatedImageWhenRequeueFails(t *testing.T) {
	h := newHarness(t)
	admin := h.userIn("adm", "APPROVED", "READY", "ADMIN", true)
	_ = h.userIn("usr", "APPROVED", "READY", "USER", true)
	h.a.nourideUpdater = &fakeNourideUpdater{pull: nouride.ImageUpdateResult{
		PullTarget:  "ghcr.io/nouverse/nouride:latest",
		ActiveImage: "ghcr.io/nouverse/nouride@sha256:new",
		ImageID:     "sha256:new",
		Updated:     true,
	}}
	if _, err := h.db.Exec(`DROP TABLE audit_log`); err != nil {
		t.Fatalf("drop audit_log: %v", err)
	}

	w := admin.send("POST", "/api/admin/runtime-update", `{}`, sameOriginHdr)
	if w.Code != http.StatusBadGateway || errCode(t, w.Body.Bytes()) != "ROLLOUT_FAILED" {
		t.Fatalf("POST with failing requeue = %d %s", w.Code, w.Body.String())
	}
	if n := h.count(`SELECT COUNT(*) FROM users WHERE tenant_status = 'READY'`); n != 2 {
		t.Fatalf("READY count = %d, want 2 (nothing requeued)", n)
	}
}

func TestAdminNourideUpdateRequeuesWhenRequestContextCancelledMidPull(t *testing.T) {
	h := newHarness(t)
	admin := h.userIn("adm", "APPROVED", "READY", "ADMIN", true)
	_ = h.userIn("usr", "APPROVED", "READY", "USER", true)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	ft := &fakeTenants{}
	h.a.tenants = ft
	h.a.nourideUpdater = &fakeNourideUpdater{
		onPull: cancel,
		pull: nouride.ImageUpdateResult{
			PullTarget:  "ghcr.io/nouverse/nouride:latest",
			ActiveImage: "ghcr.io/nouverse/nouride@sha256:new",
			ImageID:     "sha256:new",
			Digest:      "ghcr.io/nouverse/nouride@sha256:new",
			CreatedAt:   "2026-12-07T12:00:00Z",
			Updated:     true,
		},
	}

	req := httptest.NewRequest(http.MethodPost, "/api/admin/runtime-update", nil).WithContext(ctx)
	req.Header.Set("Origin", testOrigin)
	for name, val := range admin.cookies {
		req.AddCookie(&http.Cookie{Name: name, Value: val})
	}
	rec := httptest.NewRecorder()
	h.h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST with cancelled ctx after pull = %d %s", rec.Code, rec.Body.String())
	}
	if n := h.count(`SELECT COUNT(*) FROM users WHERE tenant_status = 'CONFIGURING'`); n != 2 {
		t.Fatalf("CONFIGURING count = %d, want 2", n)
	}
	if len(ft.kicked) != 2 {
		t.Fatalf("kicked = %v, want 2", ft.kicked)
	}
	if n := h.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'nouride.update' AND outcome = 'ok'`); n != 1 {
		t.Fatalf("ok audit rows = %d, want 1", n)
	}
}
