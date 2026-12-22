package tenant

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/secrets"
	"github.com/raufimusaddiq/antares/internal/store"
)

// All values are fabricated.
const (
	keyOne = "fabricated-tenant-key-one-0123456789abcdef"
	keyTwo = "fabricated-tenant-key-two-0123456789abcdef"
)

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) Now() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) Add(d time.Duration) {
	c.mu.Lock()
	c.t = c.t.Add(d)
	c.mu.Unlock()
}

type fakeHelper struct {
	mu           sync.Mutex
	provision    func(slug string, call int) (nouride.Credential, error)
	rotate       func(slug string) (nouride.Credential, error)
	stop         func(slug string) error
	provCalls    int
	rotCalls     int
	stopCalls    int
	slugs        []string
	stoppedSlugs []string
	toolsets     [][]string // the tool policy each call carried
}

func (f *fakeHelper) Provision(ctx context.Context, slug string, p nouride.Policy) (nouride.Credential, error) {
	f.mu.Lock()
	f.toolsets = append(f.toolsets, p.Toolsets)
	f.provCalls++
	n := f.provCalls
	f.slugs = append(f.slugs, slug)
	fn := f.provision
	f.mu.Unlock()
	return fn(slug, n)
}

func (f *fakeHelper) Rotate(ctx context.Context, slug string, p nouride.Policy) (nouride.Credential, error) {
	f.mu.Lock()
	f.toolsets = append(f.toolsets, p.Toolsets)
	f.rotCalls++
	fn := f.rotate
	f.mu.Unlock()
	if fn == nil {
		return nouride.Credential{}, errors.New("unexpected rotate")
	}
	return fn(slug)
}

func (f *fakeHelper) Stop(_ context.Context, slug string) error {
	f.mu.Lock()
	f.stopCalls++
	f.stoppedSlugs = append(f.stoppedSlugs, slug)
	fn := f.stop
	f.mu.Unlock()
	if fn != nil {
		return fn(slug)
	}
	return nil
}

func (f *fakeHelper) counts() (int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.provCalls, f.rotCalls
}

func issues(key string) func(string, int) (nouride.Credential, error) {
	return func(slug string, _ int) (nouride.Credential, error) {
		return nouride.Credential{Profile: slug, Key: key}, nil
	}
}

type fakeVerifier struct {
	mu      sync.Mutex
	report  func(nouride.Target) nouride.Report
	targets []nouride.Target
}

func (v *fakeVerifier) Verify(ctx context.Context, t nouride.Target) nouride.Report {
	v.mu.Lock()
	v.targets = append(v.targets, t)
	fn := v.report
	v.mu.Unlock()
	return fn(t)
}

func pass(nouride.Target) nouride.Report {
	return nouride.Report{{Check: nouride.CheckEndpoint, Passed: true}, {Check: nouride.CheckToolsets, Passed: true}}
}

func failing(check, reason string) func(nouride.Target) nouride.Report {
	return func(nouride.Target) nouride.Report {
		return nouride.Report{{Check: nouride.CheckEndpoint, Passed: true}, {Check: check, Passed: false, Reason: reason}}
	}
}

type rig struct {
	t      *testing.T
	db     *sql.DB
	path   string
	box    *secrets.Box
	h      *fakeHelper
	v      *fakeVerifier
	clk    *clock
	svc    *Service
	admin  string
	nUsers int
}

func newRig(t *testing.T) *rig {
	t.Helper()
	path := filepath.Join(t.TempDir(), "db", "antares.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := store.Migrate(context.Background(), db, store.Migrations()); err != nil {
		t.Fatal(err)
	}
	box, err := secrets.New(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, db: db, path: path, box: box, clk: &clock{t: time.Date(2026, 5, 6, 7, 8, 9, 0, time.UTC)},
		h: &fakeHelper{provision: issues(keyOne), rotate: func(slug string) (nouride.Credential, error) {
			return nouride.Credential{Profile: slug, Key: keyTwo}, nil
		}}, v: &fakeVerifier{report: pass}}
	r.svc, err = New(Options{DB: db, Box: box, Helper: r.h, Verifier: r.v, Now: r.clk.Now, MaxAttempts: 3, BaseBackoff: 15 * time.Second,
		ToolPolicy: func(ctx context.Context) ([]string, string, error) { return store.TenantToolPolicy(ctx, db) }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(r.svc.Close)
	r.admin = r.user("admin", "ADMIN", "APPROVED", "READY")
	return r
}

func (r *rig) user(id, role, approval, tenant string) string {
	r.t.Helper()
	_, err := r.db.Exec(`INSERT INTO users (id, google_issuer, google_sub, email, role, approval_status, tenant_status, created_at)
		VALUES (?, 'iss', ?, ?, ?, ?, ?, ?)`, id, "sub-"+id, id+"@example.test", role, approval, tenant, r.clk.Now().Format("2006-01-02T15:04:05.000000000Z"))
	if err != nil {
		r.t.Fatal(err)
	}
	return id
}

func (r *rig) approved(id string) string { return r.user(id, "USER", "APPROVED", "UNPROVISIONED") }

func (r *rig) view(id string) store.AdminUser {
	r.t.Helper()
	u, err := store.GetAdminUser(context.Background(), r.db, id)
	if err != nil {
		r.t.Fatal(err)
	}
	return u
}

func (r *rig) count(q string, args ...any) int {
	r.t.Helper()
	var n int
	if err := r.db.QueryRow(q, args...).Scan(&n); err != nil {
		r.t.Fatal(err)
	}
	return n
}

var slugShape = regexp.MustCompile(`^u_[a-z0-9]{24}$`)

func TestApprovalProvisionsToReadyEndToEnd(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	got := r.view(u)
	if got.TenantStatus != "READY" || got.BindingStatus != "READY" || got.BindingVerifiedAt == "" || got.TenantDetail != "" {
		t.Fatalf("got %+v", got)
	}
	if p, ro := r.h.counts(); p != 1 || ro != 0 || !slugShape.MatchString(r.h.slugs[0]) {
		t.Fatalf("helper calls = %d/%d slugs=%v", p, ro, r.h.slugs)
	}
	if strings.Contains(r.h.slugs[0], "u1") || strings.Contains(r.h.slugs[0], "example") {
		t.Fatalf("slug derives from user data: %s", r.h.slugs[0])
	}
	tg := r.v.targets[0]
	if tg.Profile != r.h.slugs[0] || tg.Key != keyOne || !tg.Fresh || len(tg.Siblings) != 0 {
		t.Fatalf("verifier target = %+v", tg)
	}
	// The key is sealed against its binding and opens only with its own id.
	cred, err := store.BindingCredential(context.Background(), r.db, u)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(cred.Ciphertext, []byte(keyOne)) {
		t.Fatal("stored ciphertext contains the key")
	}
	if k, err := r.box.Open(cred.Ciphertext, cred.BindingID); err != nil || k != keyOne {
		t.Fatalf("open: %q %v", k, err)
	}
	if _, err := r.box.Open(cred.Ciphertext, "another-binding"); err == nil {
		t.Fatal("ciphertext opens under a different binding id")
	}
	for _, a := range []string{"tenant.provision", "tenant.bind", "tenant.ready"} {
		if r.count(`SELECT COUNT(*) FROM audit_log WHERE action = ? AND target_id = ?`, a, u) != 1 {
			t.Errorf("missing audit row %s", a)
		}
	}
	// A second run finds nothing to do.
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	if p, _ := r.h.counts(); p != 1 {
		t.Fatal("a READY user was provisioned again")
	}
}

// No table and no file on disk ever holds the plaintext key or the helper token.
func TestPlaintextKeyNeverReachesTheDatabaseFiles(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	// A failed verification writes a detail and audit row too; none may hold the key.
	r.db.Exec(`UPDATE users SET tenant_status = 'CONFIGURING' WHERE id = ?`, u)
	r.db.Exec(`UPDATE tenant_bindings SET status = 'CONFIGURING' WHERE user_id = ?`, u)
	r.v.report = failing(nouride.CheckToolsets, "boundary-crossing toolset exec is enabled")
	r.svc.Process(context.Background(), u)
	rows, err := r.db.Query(`SELECT name FROM sqlite_master WHERE type = 'table'`)
	if err != nil {
		t.Fatal(err)
	}
	var tables []string
	for rows.Next() {
		var n string
		rows.Scan(&n)
		tables = append(tables, n)
	}
	rows.Close()
	for _, tb := range tables {
		rs, err := r.db.Query(`SELECT * FROM ` + tb)
		if err != nil {
			t.Fatal(err)
		}
		cols, _ := rs.Columns()
		for rs.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			rs.Scan(ptrs...)
			if strings.Contains(fmt.Sprint(vals...), keyOne) || bytes.Contains([]byte(fmt.Sprintf("%s", vals)), []byte(keyOne)) {
				t.Errorf("table %s holds the plaintext key", tb)
			}
		}
		rs.Close()
	}
	r.db.Exec(`PRAGMA wal_checkpoint(FULL)`)
	for _, suf := range []string{"", "-wal"} {
		if b, err := os.ReadFile(r.path + suf); err == nil && bytes.Contains(b, []byte(keyOne)) {
			t.Errorf("database file%s holds the plaintext key", suf)
		}
	}
}

func TestHelperOutageLeavesFailedWithReasonThenRecoversWithBackoff(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.h.provision = func(string, int) (nouride.Credential, error) {
		return nouride.Credential{}, &nouride.Failure{Class: nouride.ErrRetryable, Detail: "provisioning helper unreachable"}
	}
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	got := r.view(u)
	if got.TenantStatus != "FAILED" || got.TenantDetail != "provisioning helper unreachable" || got.TenantAttempts != 1 || got.BindingStatus != "" {
		t.Fatalf("got %+v", got)
	}
	// Not stuck CONFIGURING, and not retried inside the backoff window.
	if ids, _ := store.DueTenants(context.Background(), r.db, r.clk.Now(), 3, 10); len(ids) != 0 {
		t.Fatalf("due inside the backoff: %v", ids)
	}
	r.svc.Process(context.Background(), u)
	if p, _ := r.h.counts(); p != 1 {
		t.Fatalf("helper hit %d times inside the backoff", p)
	}
	// Helper recovers; after the backoff the sweep finds and completes it, with the SAME slug.
	r.h.provision = issues(keyOne)
	r.clk.Add(16 * time.Second)
	r.svc.sweep(context.Background())
	r.svc.wg.Wait()
	got = r.view(u)
	if got.TenantStatus != "READY" || got.TenantAttempts != 0 || got.TenantDetail != "" {
		t.Fatalf("after recovery: %+v", got)
	}
	if len(r.h.slugs) != 2 || r.h.slugs[0] != r.h.slugs[1] {
		t.Fatalf("slug changed across a retry: %v", r.h.slugs)
	}
}

func TestBackoffGrowsAndIsBounded(t *testing.T) {
	r := newRig(t)
	want := []time.Duration{15 * time.Second, 30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 10 * time.Minute, 10 * time.Minute}
	for i, w := range want {
		if got := r.svc.backoff(i + 1); got != w {
			t.Errorf("backoff(%d) = %s, want %s", i+1, got, w)
		}
	}
}

func TestRetriesStopAfterTheBudgetAndAnAdminRequeueRestartsThem(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.h.provision = func(string, int) (nouride.Credential, error) {
		return nouride.Credential{}, &nouride.Failure{Class: nouride.ErrRetryable, Detail: "provisioning helper failed"}
	}
	for i := 0; i < 3; i++ {
		r.clk.Add(11 * time.Minute)
		if err := r.svc.Process(context.Background(), u); err != nil {
			t.Fatal(err)
		}
	}
	if got := r.view(u); got.TenantStatus != "FAILED" || got.TenantAttempts != 3 ||
		!strings.Contains(got.TenantDetail, "operator attention required: retry budget exhausted:") {
		t.Fatalf("got %+v", got)
	}
	if r.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'tenant.attention' AND target_id = ? AND outcome LIKE '%retry budget exhausted%'`, u) != 1 {
		t.Fatal("exhausted budget lacks operator signal")
	}
	before, _ := r.h.counts()
	r.clk.Add(24 * time.Hour)
	r.svc.sweep(context.Background())
	r.svc.wg.Wait()
	if after, _ := r.h.counts(); after != before {
		t.Fatalf("kept retrying after the budget: %d -> %d", before, after)
	}
	// The admin requeues; the helper is healthy now.
	r.h.provision = issues(keyOne)
	if _, err := store.RequeueTenant(context.Background(), r.db, r.admin, u, store.RequeueProvision, "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "READY" {
		t.Fatalf("after requeue: %+v", got)
	}
}

func TestPermanentHelperFailureNeedsAnOperatorAndExposesOnlyTheFixedReason(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.h.provision = func(string, int) (nouride.Credential, error) {
		return nouride.Credential{}, &nouride.Failure{Class: nouride.ErrPermanent, Detail: "provisioning helper refused our token"}
	}
	r.svc.Process(context.Background(), u)
	got := r.view(u)
	if got.TenantStatus != "FAILED" || got.TenantDetail != "operator attention required: deterministic failure: provisioning helper refused our token" || got.TenantAttempts != 1 {
		t.Fatalf("got %+v", got)
	}
	if ids, _ := store.DueTenants(context.Background(), r.db, r.clk.Now().Add(100*time.Hour), 3, 10); len(ids) != 0 {
		t.Fatal("a permanent failure is retried automatically")
	}
	if r.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'tenant.attention' AND target_id = ?`, u) != 1 {
		t.Fatal("permanent helper failure lacks operator signal")
	}
	// A raw, unclassified error never reaches the stored reason.
	u2 := r.approved("u2")
	r.h.provision = func(string, int) (nouride.Credential, error) {
		return nouride.Credential{}, errors.New("docker exec failed: API_SERVER_KEY=" + keyTwo)
	}
	r.svc.Process(context.Background(), u2)
	if d := r.view(u2).TenantDetail; strings.Contains(d, keyTwo) || d != "provisioning helper failed" {
		t.Fatalf("detail = %q", d)
	}
}

func TestVerificationFailureNeverReachesReadyAndReusesTheStoredBinding(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.v.report = failing(nouride.CheckIsolation, "tenant key is accepted by another tenant's profile")
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	got := r.view(u)
	if got.TenantStatus != "FAILED" || got.BindingStatus != "FAILED" || got.BindingVerifiedAt != "" ||
		!strings.Contains(got.TenantDetail, "credential_isolation") {
		t.Fatalf("got %+v", got)
	}
	if r.count(`SELECT COUNT(*) FROM tenant_bindings WHERE status = 'READY'`) != 0 {
		t.Fatal("a binding is READY after a failed verification")
	}
	// Rotation reapplies policy while preserving the binding identity.
	r.v.report = pass
	r.clk.Add(time.Minute)
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	if p, ro := r.h.counts(); p != 1 || ro != 1 {
		t.Fatalf("helper called %d/%d times; retry must rotate the stored binding", p, ro)
	}
	if got := r.view(u); got.TenantStatus != "READY" || got.BindingStatus != "READY" {
		t.Fatalf("after retry: %+v", got)
	}
}

func TestEachVerificationCheckFailureBlocksReady(t *testing.T) {
	for _, check := range []string{nouride.CheckEndpoint, nouride.CheckIdentity, nouride.CheckIsolation, nouride.CheckSessions, nouride.CheckToolsets, nouride.CheckMemory} {
		r := newRig(t)
		u := r.approved("u1")
		r.v.report = failing(check, "x")
		r.svc.Process(context.Background(), u)
		got := r.view(u)
		if got.TenantStatus == "READY" || !strings.Contains(got.TenantDetail, check) {
			t.Errorf("%s: %+v", check, got)
		}
	}
	// An empty report (a verifier that checked nothing) is a failure too.
	r := newRig(t)
	u := r.approved("u1")
	r.v.report = func(nouride.Target) nouride.Report { return nil }
	r.svc.Process(context.Background(), u)
	if got := r.view(u); got.TenantStatus != "FAILED" || got.TenantDetail == "" {
		t.Fatalf("empty report: %+v", got)
	}
}

// The helper answered but the response never reached us (or the commit never
// happened): the profile has a key we do not hold. Recovery is a rotation.
func TestLostResponseRecoversByRotatingTheKey(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.h.provision = func(string, int) (nouride.Credential, error) { return nouride.Credential{}, nouride.ErrKeyExists }
	r.h.rotate = func(slug string) (nouride.Credential, error) {
		return nouride.Credential{Profile: slug, Key: keyTwo}, nil
	}
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "READY" {
		t.Fatalf("got %+v", got)
	}
	if r.v.targets[0].Key != keyTwo {
		t.Fatal("verified with a key other than the rotated one")
	}
	if p, ro := r.h.counts(); p != 1 || ro != 1 {
		t.Fatalf("calls %d/%d", p, ro)
	}
	// If the rotation fails too, the user is FAILED, not READY and not stuck.
	r2 := newRig(t)
	u2 := r2.approved("u1")
	r2.h.provision = func(string, int) (nouride.Credential, error) { return nouride.Credential{}, nouride.ErrKeyExists }
	r2.h.rotate = func(string) (nouride.Credential, error) {
		return nouride.Credential{}, &nouride.Failure{Class: nouride.ErrRetryable, Detail: "provisioning helper failed"}
	}
	r2.svc.Process(context.Background(), u2)
	if got := r2.view(u2); got.TenantStatus != "FAILED" {
		t.Fatalf("got %+v", got)
	}
}

func TestDuplicateKicksProvisionOnce(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	r.h.provision = func(slug string, _ int) (nouride.Credential, error) {
		once.Do(func() { close(started) })
		<-release
		return nouride.Credential{Profile: slug, Key: keyOne}, nil
	}
	for i := 0; i < 6; i++ {
		r.svc.Kick(u)
	}
	<-started
	for i := 0; i < 6; i++ {
		r.svc.Kick(u) // absorbed by the run in flight
	}
	close(release)
	r.svc.wg.Wait()
	if p, _ := r.h.counts(); p != 1 {
		t.Fatalf("helper called %d times for one user", p)
	}
	if got := r.view(u); got.TenantStatus != "READY" {
		t.Fatalf("got %+v", got)
	}
	r.svc.Kick(u)
	r.svc.wg.Wait()
	if p, _ := r.h.counts(); p != 1 {
		t.Fatal("kicking a READY user provisioned again")
	}
}

func TestConcurrentProcessCallsNeverProvisionTwice(t *testing.T) {
	// Bypass Kick's in-process dedupe: the database claim alone must hold.
	r := newRig(t)
	u := r.approved("u1")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); r.svc.Process(context.Background(), u) }()
	}
	wg.Wait()
	if p, _ := r.h.counts(); p != 1 {
		t.Fatalf("helper called %d times", p)
	}
	if got := r.view(u); got.TenantStatus != "READY" {
		t.Fatalf("got %+v", got)
	}
}

func TestSuspensionWhileTheHelperRunsLeavesTheTenantUnusable(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	in, release := make(chan struct{}), make(chan struct{})
	r.h.provision = func(slug string, _ int) (nouride.Credential, error) {
		close(in)
		<-release
		return nouride.Credential{Profile: slug, Key: keyOne}, nil
	}
	done := make(chan error, 1)
	go func() { done <- r.svc.Process(context.Background(), u) }()
	<-in
	if _, err := store.Decide(context.Background(), r.db, r.admin, u, store.ActionSuspend, "abuse", "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got := r.view(u)
	if got.ApprovalStatus != "SUSPENDED" || got.TenantStatus != "DISABLED" || got.BindingStatus != "DISABLED" {
		t.Fatalf("got %+v", got)
	}
	if len(r.v.targets) != 0 {
		t.Fatal("a suspended user's binding was verified")
	}
	if r.count(`SELECT COUNT(*) FROM tenant_bindings WHERE status = 'READY'`) != 0 {
		t.Fatal("a READY binding exists for a suspended user")
	}
}

func TestSuspensionWhileVerifyingCannotUnlock(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	in, release := make(chan struct{}), make(chan struct{})
	r.v.report = func(nouride.Target) nouride.Report { close(in); <-release; return pass(nouride.Target{}) }
	done := make(chan error, 1)
	go func() { done <- r.svc.Process(context.Background(), u) }()
	<-in
	if _, err := store.Decide(context.Background(), r.db, r.admin, u, store.ActionSuspend, "abuse", "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	got := r.view(u)
	if got.TenantStatus != "DISABLED" || got.BindingStatus != "DISABLED" {
		t.Fatalf("got %+v", got)
	}
}

func TestReactivationRotatesAndReverifiesTheExistingBinding(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.svc.Process(context.Background(), u)
	store.Decide(context.Background(), r.db, r.admin, u, store.ActionSuspend, "abuse", "r", r.clk.Now())
	store.ClearJobShutdownPending(context.Background(), r.db, u) // the admin route does this once jobs are paused
	if _, err := store.Decide(context.Background(), r.db, r.admin, u, store.ActionReactivate, "", "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "CONFIGURING" {
		t.Fatalf("reactivated user must wait for verification: %+v", got)
	}
	if err := r.svc.Process(context.Background(), u); err != nil {
		t.Fatal(err)
	}
	got := r.view(u)
	if got.TenantStatus != "READY" || got.BindingStatus != "READY" {
		t.Fatalf("got %+v", got)
	}
	if p, ro := r.h.counts(); p != 1 || ro != 1 {
		t.Fatalf("reactivation helper calls = %d/%d", p, ro)
	}
	if r.v.targets[1].Fresh {
		t.Fatal("a re-verification was treated as a first one")
	}
}

func TestSecondTenantIsVerifiedAgainstTheFirstAsASibling(t *testing.T) {
	r := newRig(t)
	u1, u2 := r.approved("u1"), r.approved("u2")
	r.svc.Process(context.Background(), u1)
	r.h.provision = issues(keyTwo)
	r.svc.Process(context.Background(), u2)
	if len(r.v.targets) != 2 {
		t.Fatalf("targets %d", len(r.v.targets))
	}
	first, second := r.v.targets[0], r.v.targets[1]
	if len(second.Siblings) != 1 || second.Siblings[0] != first.Profile {
		t.Fatalf("siblings = %v, want [%s]", second.Siblings, first.Profile)
	}
	if first.Profile == second.Profile || first.Key == second.Key {
		t.Fatal("two tenants share a profile or key")
	}
}

func TestRotationRepairsAnUnreadableStoredCredential(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.v.report = failing(nouride.CheckEndpoint, "x")
	r.svc.Process(context.Background(), u)
	other, _ := secrets.New(bytes.Repeat([]byte{9}, 32)) // the master key changed
	svc, _ := New(Options{DB: r.db, Box: other, Helper: r.h, Verifier: r.v, Now: r.clk.Now, MaxAttempts: 3})
	defer svc.Close()
	r.clk.Add(time.Hour)
	r.v.report = pass
	svc.Process(context.Background(), u)
	got := r.view(u)
	if got.TenantStatus != "READY" {
		t.Fatalf("got %+v", got)
	}
}

func TestOnlyApprovedUsersAreEverProvisioned(t *testing.T) {
	r := newRig(t)
	for i, ap := range []string{"PENDING", "REJECTED", "SUSPENDED"} {
		u := r.user(fmt.Sprintf("x%d", i), "USER", ap, "UNPROVISIONED")
		r.svc.Process(context.Background(), u)
		r.svc.Kick(u)
	}
	r.svc.sweep(context.Background())
	r.svc.wg.Wait()
	if p, _ := r.h.counts(); p != 0 {
		t.Fatalf("helper called %d times for users who are not approved", p)
	}
}

func TestSweepProvisionsTheBootstrapAdminWithoutAnAdminAPI(t *testing.T) {
	// The admin guard needs a READY admin; the first admin is APPROVED +
	// UNPROVISIONED at bootstrap, so the sweep is what makes the admin surface reachable.
	r := newRig(t)
	boot := r.user("boot", "ADMIN", "APPROVED", "UNPROVISIONED")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.svc.Run(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for r.view(boot).TenantStatus != "READY" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	if got := r.view(boot); got.TenantStatus != "READY" {
		t.Fatalf("got %+v", got)
	}
}

func TestShutdownWaitsForRunsAndAnInterruptedRunResumesAfterItsLease(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	in := make(chan struct{})
	var inOnce sync.Once
	r.h.provision = func(slug string, _ int) (nouride.Credential, error) {
		inOnce.Do(func() { close(in) })
		time.Sleep(20 * time.Millisecond)
		return nouride.Credential{}, &nouride.Failure{Class: nouride.ErrRetryable, Detail: "provisioning helper unreachable"}
	}
	r.svc.Kick(u)
	<-in
	r.svc.Close() // cancels and waits: must not return while the run is mid-flight
	r.svc.Kick(u) // refused after Close
	// Whatever state it ended in, it is not stuck: past the lease and backoff it is due again.
	got := r.view(u)
	if got.TenantStatus != "FAILED" && got.TenantStatus != "CONFIGURING" {
		t.Fatalf("got %+v", got)
	}
	if ids, _ := store.DueTenants(context.Background(), r.db, r.clk.Now().Add(time.Hour), 3, 10); len(ids) != 1 {
		t.Fatalf("an interrupted run is never resumed: %v (%+v)", ids, got)
	}
}

func TestNewRequiresEveryDependency(t *testing.T) {
	if _, err := New(Options{}); err == nil {
		t.Fatal("accepted empty options")
	}
}

// A run is a helper call plus a verification; its budget must cover both,
// derived from the probe count and timeouts in internal/nouride. It covers one
// helper call, not the Provision-then-Rotate pair at full timeout: the 409 that
// triggers Rotate is a fast path, and a run cut at runBudget is retried via the
// lease, which must outlast runBudget so it never expires under a run still working.
func TestRunBudgetCoversHelperAndProbes(t *testing.T) {
	if lease <= runBudget {
		t.Fatalf("lease %v must exceed runBudget %v", lease, runBudget)
	}
	need := nouride.HelperTimeout + nouride.MaxVerifyProbes*nouride.ProbeTimeout
	if runBudget <= need {
		t.Fatalf("runBudget %v must exceed helper %v + %d probes x %v = %v",
			runBudget, nouride.HelperTimeout, nouride.MaxVerifyProbes, nouride.ProbeTimeout, need)
	}
	twoCalls := 2*nouride.HelperTimeout + nouride.MaxVerifyProbes*nouride.ProbeTimeout
	if runBudget <= twoCalls {
		t.Fatalf("runBudget %v must exceed two helper calls %v x 2 + %d probes x %v = %v",
			runBudget, nouride.HelperTimeout, nouride.MaxVerifyProbes, nouride.ProbeTimeout, twoCalls)
	}
}

func TestRequeueRepairsToolsetPolicy(t *testing.T) {
	for _, mode := range []string{store.RequeueProvision, store.RequeueVerify} {
		t.Run(mode, func(t *testing.T) {
			r := newRig(t)
			u := r.approved("u1")
			policyApplied := false
			r.v.report = func(target nouride.Target) nouride.Report {
				if !policyApplied {
					return nouride.Report{{Check: nouride.CheckToolsets, Reason: "boundary-crossing tool exec is enabled", Remediation: nouride.ReapplyToolsetPolicy}}
				}
				if target.Key != keyTwo {
					t.Fatal("verification used the old key")
				}
				return pass(target)
			}
			if err := r.svc.Process(context.Background(), u); err != nil {
				t.Fatal(err)
			}
			r.h.rotate = func(slug string) (nouride.Credential, error) {
				policyApplied = true
				return nouride.Credential{Profile: slug, Key: keyTwo}, nil
			}
			if _, err := store.RequeueTenant(context.Background(), r.db, r.admin, u, mode, "r", r.clk.Now()); err != nil {
				t.Fatal(err)
			}
			if err := r.svc.Process(context.Background(), u); err != nil {
				t.Fatal(err)
			}
			if got := r.view(u); got.TenantStatus != "READY" || !policyApplied {
				t.Fatalf("after requeue: %+v, policy applied=%v", got, policyApplied)
			}
		})
	}
}

func TestDeterministicPolicyFailureStopsWithAttentionWithoutSpendingBudget(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	r.v.report = func(nouride.Target) nouride.Report {
		return nouride.Report{{Check: nouride.CheckToolsets, Reason: "boundary-crossing tool exec is enabled", Remediation: nouride.ReapplyToolsetPolicy}}
	}
	for _, mode := range []string{"", store.RequeueVerify} {
		if mode != "" {
			if _, err := store.RequeueTenant(context.Background(), r.db, r.admin, u, mode, "r", r.clk.Now()); err != nil {
				t.Fatal(err)
			}
		}
		if err := r.svc.Process(context.Background(), u); err != nil {
			t.Fatal(err)
		}
		got := r.view(u)
		if got.TenantStatus != "FAILED" || got.BindingStatus != "FAILED" || got.TenantAttempts != 1 ||
			!strings.Contains(got.TenantDetail, "operator attention required: deterministic failure in toolset_policy:") {
			t.Fatalf("got %+v", got)
		}
		if n := r.count(`SELECT COUNT(*) FROM users WHERE id = ? AND tenant_next_attempt_at IS NULL`, u); n != 1 {
			t.Fatal("deterministic failure scheduled a retry")
		}
		r.clk.Add(24 * time.Hour)
		if ids, err := store.DueTenants(context.Background(), r.db, r.clk.Now(), 3, 10); err != nil || len(ids) != 0 {
			t.Fatalf("due=%v err=%v", ids, err)
		}
		if err := r.svc.Process(context.Background(), u); err != nil {
			t.Fatal(err)
		}
	}
	if p, ro := r.h.counts(); p != 1 || ro != 1 {
		t.Fatalf("unexpected automatic retries: %d/%d", p, ro)
	}
	if r.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'tenant.attention' AND target_id = ?`, u) != 2 {
		t.Fatal("deterministic stops lack audit signals")
	}
}

func TestLostRotationResponseRecoversOnRetry(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	ctx := context.Background()
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	before, err := store.BindingCredential(ctx, r.db, u)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.RequeueTenant(ctx, r.db, r.admin, u, store.RequeueVerify, "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	r.h.rotate = func(string) (nouride.Credential, error) {
		return nouride.Credential{}, &nouride.Failure{Class: nouride.ErrRetryable, Detail: "provisioning helper unreachable"}
	}
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "FAILED" || got.TenantAttempts != 1 {
		t.Fatalf("lost response: %+v", got)
	}
	r.h.rotate = func(slug string) (nouride.Credential, error) {
		return nouride.Credential{Profile: slug, Key: keyTwo}, nil
	}
	r.clk.Add(time.Minute)
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	after, err := store.BindingCredential(ctx, r.db, u)
	if err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "READY" || after.BindingID != before.BindingID || after.Profile != before.Profile {
		t.Fatalf("recovery: %+v", got)
	}
	if key, err := r.box.Open(after.Ciphertext, after.BindingID); err != nil || key != keyTwo {
		t.Fatal("rotated key was not sealed against the existing binding")
	}
}

func TestSuspensionDuringPolicyRepairCannotUnlock(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	ctx := context.Background()
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if _, err := store.RequeueTenant(ctx, r.db, r.admin, u, store.RequeueVerify, "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	r.h.rotate = func(slug string) (nouride.Credential, error) {
		if _, err := store.Decide(ctx, r.db, r.admin, u, store.ActionSuspend, "test", "r", r.clk.Now()); err != nil {
			t.Fatal(err)
		}
		return nouride.Credential{Profile: slug, Key: keyTwo}, nil
	}
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "DISABLED" || got.BindingStatus != "DISABLED" {
		t.Fatalf("got %+v", got)
	}
	if len(r.v.targets) != 1 {
		t.Fatal("repair verified a suspended account")
	}
}

func TestExistingBindingRecoversMissingHostProfileOrKey(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusConflict} {
		for _, mode := range []string{store.RequeueProvision, store.RequeueVerify} {
			t.Run(fmt.Sprintf("%d/%s", status, mode), func(t *testing.T) {
				r := newRig(t)
				u := r.approved("u1")
				ctx := context.Background()
				if err := r.svc.Process(ctx, u); err != nil {
					t.Fatal(err)
				}
				before, err := store.BindingCredential(ctx, r.db, u)
				if err != nil {
					t.Fatal(err)
				}
				var calls []string
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					var body struct {
						Slug string `json:"slug"`
					}
					if err := json.NewDecoder(req.Body).Decode(&body); err != nil || body.Slug != before.Profile {
						t.Error("helper target changed")
						w.WriteHeader(400)
						return
					}
					calls = append(calls, req.URL.Path)
					if req.URL.Path == "/rotate" {
						w.WriteHeader(status)
						return
					}
					if req.URL.Path != "/provision" {
						w.WriteHeader(400)
						return
					}
					json.NewEncoder(w).Encode(map[string]string{"profile": body.Slug, "key": keyTwo})
				}))
				defer srv.Close()
				h, err := nouride.NewHelper(srv.URL, "fabricated-helper-token-0123456789abcdef", srv.Client())
				if err != nil {
					t.Fatal(err)
				}
				r.svc.helper = h
				r.v.report = func(target nouride.Target) nouride.Report {
					if target.Profile != before.Profile || target.Key != keyTwo || target.Fresh {
						t.Fatal("verification lost profile, new credential or verification history")
					}
					return pass(target)
				}
				if _, err := store.RequeueTenant(ctx, r.db, r.admin, u, mode, "r", r.clk.Now()); err != nil {
					t.Fatal(err)
				}
				if err := r.svc.Process(ctx, u); err != nil {
					t.Fatal(err)
				}
				if got := r.view(u); got.TenantStatus != "READY" || got.BindingStatus != "READY" {
					t.Fatalf("recovery: %+v", got)
				}
				if strings.Join(calls, ",") != "/rotate,/provision" {
					t.Fatalf("calls: %v", calls)
				}
				after, err := store.BindingCredential(ctx, r.db, u)
				if err != nil || after.BindingID != before.BindingID || after.Profile != before.Profile || !after.Verified {
					t.Fatalf("binding changed: %v", err)
				}
				if key, err := r.box.Open(after.Ciphertext, before.BindingID); err != nil || key != keyTwo {
					t.Fatal("recovery key was not sealed against the existing binding")
				}
			})
		}
	}
}

func TestMixedVerificationFailureNamesOnlyTheDeterministicCheck(t *testing.T) {
	for _, policyFirst := range []bool{false, true} {
		r := newRig(t)
		u := r.approved("u1")
		r.v.report = func(nouride.Target) nouride.Report {
			report := nouride.Report{
				{Check: nouride.CheckEndpoint, Reason: "models endpoint did not answer"},
				{Check: nouride.CheckToolsets, Reason: "boundary-crossing tool exec is enabled", Remediation: nouride.ReapplyToolsetPolicy},
			}
			if policyFirst {
				report[0], report[1] = report[1], report[0]
			}
			return report
		}
		if err := r.svc.Process(context.Background(), u); err != nil {
			t.Fatal(err)
		}
		got := r.view(u)
		if !strings.HasPrefix(got.TenantDetail, "operator attention required: deterministic failure in toolset_policy: ") ||
			!strings.Contains(got.TenantDetail, "verification failed: endpoint") || !strings.Contains(got.TenantDetail, "verification failed: toolset_policy") {
			t.Fatalf("mixed report lost evidence or mislabelled its decision: %+v", got)
		}
		if r.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'tenant.attention' AND target_id = ? AND outcome = ?`, u, got.TenantDetail) != 1 {
			t.Fatal("audit did not retain the scoped failure label")
		}
	}
}

func TestProvisionFallbackStillRequiresVerification(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	ctx := context.Background()
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	r.h.rotate = func(string) (nouride.Credential, error) { return nouride.Credential{}, nouride.ErrNotProvisioned }
	r.h.provision = issues(keyTwo)
	r.v.report = func(nouride.Target) nouride.Report {
		return nouride.Report{{Check: nouride.CheckToolsets, Reason: "boundary-crossing tool exec is enabled", Remediation: nouride.ReapplyToolsetPolicy}}
	}
	if _, err := store.RequeueTenant(ctx, r.db, r.admin, u, store.RequeueProvision, "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "FAILED" || got.BindingStatus != "FAILED" || got.TenantAttempts != 1 {
		t.Fatalf("got %+v", got)
	}
	if p, ro := r.h.counts(); p != 2 || ro != 1 {
		t.Fatalf("helper calls: %d/%d", p, ro)
	}
}

func TestProvisionFallbackConflictWaitsForNextRun(t *testing.T) {
	r := newRig(t)
	u := r.approved("u1")
	ctx := context.Background()
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	r.h.rotate = func(string) (nouride.Credential, error) { return nouride.Credential{}, nouride.ErrNotProvisioned }
	r.h.provision = func(string, int) (nouride.Credential, error) { return nouride.Credential{}, nouride.ErrKeyExists }
	if _, err := store.RequeueTenant(ctx, r.db, r.admin, u, store.RequeueVerify, "r", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "FAILED" || got.TenantAttempts != 1 || strings.Contains(got.TenantDetail, "operator attention required") {
		t.Fatalf("got %+v", got)
	}
	if p, ro := r.h.counts(); p != 2 || ro != 1 || len(r.v.targets) != 1 {
		t.Fatalf("unbounded fallback: %d/%d", p, ro)
	}
	r.h.rotate = func(slug string) (nouride.Credential, error) {
		return nouride.Credential{Profile: slug, Key: keyTwo}, nil
	}
	r.clk.Add(time.Minute)
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "READY" {
		t.Fatalf("got %+v", got)
	}
}

// The admin's tool policy (Admin → Assistant tools) reaches the helper and the verifier of every run; setting it
// sends ready accounts back through verification; a run that applied an older policy never marks an account ready.
func TestTenantToolPolicyReachesTheHelperAndVerifierAndRequeuesReadyAccounts(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	u := r.approved("u1")
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if r.h.toolsets[0] != nil || r.v.targets[0].Allowed != nil {
		t.Fatalf("with no admin policy the defaults apply: %v %v", r.h.toolsets[0], r.v.targets[0].Allowed)
	}
	ids, err := store.SetTenantToolPolicy(ctx, r.db, r.admin, []string{"web", "notes"}, "req", r.clk.Now())
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 1 || ids[0] != u || r.view(u).TenantStatus != "CONFIGURING" {
		t.Fatalf("requeued %v, status %s", ids, r.view(u).TenantStatus)
	}
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	last := len(r.h.toolsets) - 1
	if got := r.view(u); got.TenantStatus != "READY" || strings.Join(r.h.toolsets[last], ",") != "web,notes" ||
		strings.Join(r.v.targets[len(r.v.targets)-1].Allowed, ",") != "web,notes" {
		t.Fatalf("status %s, helper %v, verifier %v", got.TenantStatus, r.h.toolsets[last], r.v.targets[len(r.v.targets)-1].Allowed)
	}
	if n := r.count(`SELECT COUNT(*) FROM audit_log WHERE action = 'tool_policy.set' AND actor_user_id = ?`, r.admin); n != 1 {
		t.Fatalf("policy audit entries: %d", n)
	}
	// The policy changes while a run is verifying: that run must not unlock the account; the retry applies the new one.
	if _, err := store.SetTenantToolPolicy(ctx, r.db, r.admin, []string{"web"}, "req", r.clk.Now()); err != nil {
		t.Fatal(err)
	}
	r.v.report = func(tg nouride.Target) nouride.Report {
		r.v.report = pass
		if _, err := store.SetTenantToolPolicy(ctx, r.db, r.admin, []string{"web", "memory"}, "req", r.clk.Now()); err != nil {
			t.Error(err)
		}
		return pass(tg)
	}
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "CONFIGURING" || got.TenantAttempts != 0 || got.TenantDetail != "" {
		t.Fatalf("a run on the old policy must leave the account queued, not failed or ready: %+v", got)
	}
	if err := r.svc.Process(ctx, u); err != nil {
		t.Fatal(err)
	}
	if got := r.view(u); got.TenantStatus != "READY" || strings.Join(r.h.toolsets[len(r.h.toolsets)-1], ",") != "web,memory" {
		t.Fatalf("after the retry: %s %v", got.TenantStatus, r.h.toolsets[len(r.h.toolsets)-1])
	}
}

func TestStopCallsHelperWithUserSlugAndSkipsUnprovisioned(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	unprov := r.approved("u-unprov")
	if err := r.svc.Stop(ctx, unprov); err != nil {
		t.Fatalf("Stop unprovisioned: %v", err)
	}
	if r.h.stopCalls != 0 {
		t.Fatalf("Stop unprovisioned called helper %d times, want 0", r.h.stopCalls)
	}

	ready := r.approved("u-ready")
	if err := r.svc.Process(ctx, ready); err != nil {
		t.Fatal(err)
	}
	cred, err := store.BindingCredential(ctx, r.db, ready)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.svc.Stop(ctx, ready); err != nil {
		t.Fatalf("Stop provisioned: %v", err)
	}
	if r.h.stopCalls != 1 || len(r.h.stoppedSlugs) != 1 || r.h.stoppedSlugs[0] != cred.Profile {
		t.Fatalf("stopCalls=%d slugs=%v, want [%s]", r.h.stopCalls, r.h.stoppedSlugs, cred.Profile)
	}
}
