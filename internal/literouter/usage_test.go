package literouter

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/config"
)

var testKey = config.Secret("lr-fabricated-key-0123456789")

func fakeGateway(t *testing.T, hits *atomic.Int32, body func(r *http.Request) string) *Client {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Query().Get("dayBoundary") != "utc" {
			t.Errorf("dayBoundary = %q", r.URL.Query().Get("dayBoundary"))
		}
		if r.URL.Path != "/v1/usage" {
			t.Errorf("path = %s", r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer "+string(testKey) {
			t.Errorf("authorization = %q", r.Header.Get("Authorization"))
		}
		w.Write([]byte(body(r)))
	}))
	t.Cleanup(srv.Close)
	return New(srv.URL+"/v1", testKey, nil)
}

func TestDecodeStrictAndCache(t *testing.T) {
	var hits atomic.Int32
	clock := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	since := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	body := func(r *http.Request) string {
		tenant := r.URL.Query().Get("tenant")
		return `{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[` +
			`{"day":"2026-12-21","tenant":"` + tenant + `","model":"m","provider":"p","calls":2,"inputTokens":10,"outputTokens":20,"cachedTokens":3,"costUsd":1.25,"unpricedCalls":1}` +
			`],"labelledSince":"2026-12-21T00:00:00Z"}`
	}
	var mu sync.Mutex
	reqTenants := []string{}
	c := fakeGateway(t, &hits, func(r *http.Request) string {
		mu.Lock()
		reqTenants = append(reqTenants, r.URL.Query().Get("tenant"))
		mu.Unlock()
		return body(r)
	})
	c.now = func() time.Time { return clock }
	ctx := context.Background()
	a, err := c.Usage(ctx, "alice", since, ScreenMaxAge)
	if err != nil || len(a.Rows) != 1 || a.Rows[0].CostUSD != 1.25 || a.Rows[0].UnpricedCalls != 1 || a.LabelledSince == nil {
		t.Fatalf("alice: %+v %v", a, err)
	}
	if hits.Load() != 1 {
		t.Fatalf("hits = %d", hits.Load())
	}
	if _, err := c.Usage(ctx, "alice", since, ScreenMaxAge); err != nil || hits.Load() != 1 {
		t.Fatalf("cache missed: %v hits %d", err, hits.Load())
	}
	b, err := c.Usage(ctx, "bob", since, ScreenMaxAge)
	if err != nil || len(b.Rows) != 1 || hits.Load() != 2 {
		t.Fatalf("bob reused alice cache: %+v %v hits %d", b, err, hits.Load())
	}
	// Gate freshness: maxAge 0 bypasses the screen's cache even within it, then the screen uses the refreshed entry.
	if GateMaxAge != 0 {
		t.Fatalf("GateMaxAge = %v, want 0", GateMaxAge)
	}
	if _, err := c.Usage(ctx, "alice", since, GateMaxAge); err != nil || hits.Load() != 3 {
		t.Fatalf("gate freshness: %v hits %d", err, hits.Load())
	}
	if _, err := c.Usage(ctx, "alice", since, ScreenMaxAge); err != nil || hits.Load() != 3 {
		t.Fatalf("screen should use refreshed entry: %v hits %d", err, hits.Load())
	}
	_ = reqTenants
}

func TestCollapsesConcurrentIdenticalRequests(t *testing.T) {
	var hits atomic.Int32
	start := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		close(start)
		<-release
		w.Write([]byte(`{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[],"labelledSince":null}`))
	}))
	defer srv.Close()
	c := New(srv.URL+"/v1", testKey, nil)
	since := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	errs := make(chan error, 5)
	for range 5 {
		go func() {
			_, err := c.Usage(context.Background(), "alice", since, ScreenMaxAge)
			errs <- err
		}()
	}
	<-start
	time.Sleep(20 * time.Millisecond)
	close(release)
	for range 5 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if hits.Load() != 1 {
		t.Fatalf("hits = %d, want 1 shared request", hits.Load())
	}
}

func TestFreshReadDoesNotJoinAnOlderInFlightRequest(t *testing.T) {
	started1, started2 := make(chan struct{}), make(chan struct{})
	release1, release2 := make(chan struct{}), make(chan struct{})
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch hits.Add(1) {
		case 1:
			close(started1)
			<-release1
		case 2:
			close(started2)
			<-release2
		}
		w.Write([]byte(`{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[],"labelledSince":null}`))
	}))
	defer srv.Close()
	c := New(srv.URL+"/v1", testKey, nil)
	since := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	errs := make(chan error, 2)
	go func() {
		_, err := c.Usage(context.Background(), "alice", since, ScreenMaxAge)
		errs <- err
	}()
	<-started1
	go func() {
		_, err := c.Usage(context.Background(), "alice", since, GateMaxAge)
		errs <- err
	}()
	select {
	case <-started2:
	case <-time.After(time.Second):
		close(release1)
		close(release2)
		t.Fatal("fresh read joined the older in-flight request")
	}
	close(release1)
	close(release2)
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	if hits.Load() != 2 {
		t.Fatalf("hits = %d, want 2 separate requests", hits.Load())
	}
	if _, err := c.Usage(context.Background(), "alice", since, GateMaxAge); err != nil || hits.Load() != 3 {
		t.Fatalf("fresh read reused cache: %v hits %d", err, hits.Load())
	}
}

func TestFreshReadDoesNotTouchAnotherInFlight(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hits.Add(1) == 1 {
			close(started)
			<-release
		}
		w.Write([]byte(`{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[],"labelledSince":null}`))
	}))
	defer srv.Close()
	c := New(srv.URL+"/v1", testKey, nil)
	var clock atomic.Int64
	clock.Store(time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC).UnixNano())
	c.now = func() time.Time { return time.Unix(0, clock.Load()) }
	since := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	first := make(chan error, 1)
	go func() {
		_, err := c.Usage(context.Background(), "alice", since, ScreenMaxAge)
		first <- err
	}()
	<-started
	if _, err := c.Usage(context.Background(), "alice", since, GateMaxAge); err != nil {
		t.Fatal(err)
	}
	if hits.Load() != 2 {
		t.Fatalf("fresh read hits = %d, want 2", hits.Load())
	}
	if _, err := c.Usage(context.Background(), "alice", since, ScreenMaxAge); err != nil || hits.Load() != 2 {
		t.Fatalf("fresh read was not cached: hits=%d err=%v", hits.Load(), err)
	}
	clock.Add(int64(ScreenMaxAge + time.Second))
	second := make(chan error, 1)
	go func() {
		_, err := c.Usage(context.Background(), "alice", since, ScreenMaxAge)
		second <- err
	}()
	time.Sleep(20 * time.Millisecond)
	got := hits.Load()
	close(release)
	for i, ch := range []chan error{first, second} {
		if err := <-ch; err != nil {
			t.Fatalf("read %d: %v", i, err)
		}
	}
	if got != 2 {
		t.Fatalf("fresh read displaced the shared read: hits = %d, want 2", got)
	}
}

func TestRefusesBadShapes(t *testing.T) {
	since := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	cases := map[string]string{
		"non-USD":          `{"currency":"IDR","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[],"labelledSince":null}`,
		"negative calls":   `{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[{"day":"2026-12-21","tenant":"alice","model":"m","provider":"p","calls":-1,"inputTokens":0,"outputTokens":0,"cachedTokens":0,"costUsd":0,"unpricedCalls":0}],"labelledSince":null}`,
		"negative cost":    `{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[{"day":"2026-12-21","tenant":"alice","model":"m","provider":"p","calls":1,"inputTokens":0,"outputTokens":0,"cachedTokens":0,"costUsd":-0.1,"unpricedCalls":0}],"labelledSince":null}`,
		"wrong tenant":     `{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[{"day":"2026-12-21","tenant":"bob","model":"m","provider":"p","calls":1,"inputTokens":0,"outputTokens":0,"cachedTokens":0,"costUsd":0,"unpricedCalls":0}],"labelledSince":null}`,
		"missing field":    `{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[{"day":"2026-12-21","tenant":"alice","model":"m","provider":"p","calls":1,"inputTokens":0,"outputTokens":0,"cachedTokens":0,"unpricedCalls":0}],"labelledSince":null}`,
		"local days":       `{"currency":"USD","dayBoundary":"local","since":"2026-12-20T00:00:00Z","rows":[],"labelledSince":null}`,
		"rows missing":     `{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","labelledSince":null}`,
		"fractional calls": `{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[{"day":"2026-12-21","tenant":"alice","model":"m","provider":"p","calls":1.5,"inputTokens":0,"outputTokens":0,"cachedTokens":0,"costUsd":0,"unpricedCalls":0}],"labelledSince":null}`,
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(body)) }))
			defer srv.Close()
			_, err := New(srv.URL+"/v1", testKey, nil).Usage(context.Background(), "alice", since, ScreenMaxAge)
			if !errors.Is(err, ErrUnavailable) {
				t.Fatalf("err = %v, want ErrUnavailable", err)
			}
		})
	}
}

func TestNoRedirectAndNoBodyLeak(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("redirect followed")
	}))
	defer target.Close()
	srv := httptest.NewServer(http.RedirectHandler(target.URL, http.StatusFound))
	defer srv.Close()
	since := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	_, err := New(srv.URL+"/v1", testKey, nil).Usage(context.Background(), "alice", since, ScreenMaxAge)
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("err = %v", err)
	}
	// 404 is unavailable (an older gateway).
	old := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "secret-body-text", http.StatusNotFound)
	}))
	defer old.Close()
	_, err = New(old.URL+"/v1", testKey, nil).Usage(context.Background(), "alice", since, ScreenMaxAge)
	if !errors.Is(err, ErrUnavailable) || err.Error() == "secret-body-text" {
		t.Fatalf("err = %v", err)
	}
}

// The caller that started a shared read may leave; the callers waiting on it still get their answer.
func TestSharedReadSurvivesTheFirstCallerLeaving(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		w.Write([]byte(`{"currency":"USD","dayBoundary":"utc","since":"2026-12-20T00:00:00Z","rows":[],"labelledSince":null}`))
	}))
	defer srv.Close()
	c := New(srv.URL+"/v1", testKey, nil)
	since := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	first, leave := context.WithCancel(context.Background())
	go func() { _, _ = c.Usage(first, "alice", since, ScreenMaxAge) }()
	<-started
	second := make(chan error, 1)
	go func() {
		_, err := c.Usage(context.Background(), "alice", since, ScreenMaxAge)
		second <- err
	}()
	time.Sleep(20 * time.Millisecond)
	leave()
	time.Sleep(20 * time.Millisecond)
	close(release)
	if err := <-second; err != nil {
		t.Fatalf("waiting caller: %v", err)
	}
}
