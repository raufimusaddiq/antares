package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/store"
)

func replyPost(t *testing.T, b *browser, body string, hdr map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("POST", testOrigin+"/api/reply-query", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	for k, v := range b.cookies {
		r.AddCookie(&http.Cookie{Name: k, Value: v})
	}
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	b.h.h.ServeHTTP(w, r)
	return w
}

func TestReplyRoutesRequireActiveAccount(t *testing.T) {
	h := newHarness(t)
	body := `{"tool":"public_json","args":{"url":"https://example.org/x"}}`
	pending := h.userIn("s-reply-pending", "PENDING", "UNPROVISIONED", "USER", false)
	anon := h.browser()

	if w := anon.get("/api/reply-image?url=https://example.org/x.png"); w.Code != http.StatusUnauthorized || errCode(t, w.Body.Bytes()) != "UNAUTHENTICATED" {
		t.Errorf("anonymous image = %d %s", w.Code, w.Body.String())
	}
	if w := anon.do("POST", "/api/reply-query", map[string]string{"Origin": testOrigin}); w.Code != http.StatusUnauthorized || errCode(t, w.Body.Bytes()) != "UNAUTHENTICATED" {
		t.Errorf("anonymous query = %d %s", w.Code, w.Body.String())
	}
	if w := pending.get("/api/reply-image?url=https://example.org/x.png"); w.Code != http.StatusForbidden || errCode(t, w.Body.Bytes()) != "ACCOUNT_PENDING" {
		t.Errorf("pending image = %d %s", w.Code, w.Body.String())
	}
	if w := replyPost(t, pending, body, map[string]string{"Origin": testOrigin}); w.Code != http.StatusForbidden || errCode(t, w.Body.Bytes()) != "ACCOUNT_PENDING" {
		t.Errorf("pending query = %d %s", w.Code, w.Body.String())
	}
}

func TestReplyRoutesRefuseCrossSiteAndReachHandlersForActiveUser(t *testing.T) {
	h := newHarness(t)
	active := h.userIn("s-reply-active", "APPROVED", "READY", "USER", true)
	body := `{"tool":"public_json","args":{"url":"https://example.org/x"}}`

	if w := active.do("GET", "/api/reply-image?url=https://example.org/x.png", map[string]string{"Sec-Fetch-Site": "cross-site"}); w.Code != http.StatusForbidden || errCode(t, w.Body.Bytes()) != "FORBIDDEN" {
		t.Errorf("cross-site image = %d %s", w.Code, w.Body.String())
	}
	if w := replyPost(t, active, body, map[string]string{"Origin": "https://evil.example"}); w.Code != http.StatusForbidden || errCode(t, w.Body.Bytes()) != "FORBIDDEN" {
		t.Errorf("cross-origin query = %d %s", w.Code, w.Body.String())
	}
	if w := replyPost(t, active, body, map[string]string{"Origin": testOrigin, "Sec-Fetch-Site": "cross-site"}); w.Code != http.StatusForbidden || errCode(t, w.Body.Bytes()) != "FORBIDDEN" {
		t.Errorf("cross-site query = %d %s", w.Code, w.Body.String())
	}
	if w := active.get("/api/reply-image?url=http://example.org/x.png"); w.Code != http.StatusBadRequest || errCode(t, w.Body.Bytes()) != "IMAGE_UNAVAILABLE" {
		t.Errorf("active image refusal = %d %s", w.Code, w.Body.String())
	}
	if w := replyPost(t, active, `{"tool":"nope","args":{}}`, map[string]string{"Origin": testOrigin}); w.Code != http.StatusBadRequest || errCode(t, w.Body.Bytes()) != "UNKNOWN_TOOL" {
		t.Errorf("unknown tool = %d %s", w.Code, w.Body.String())
	}
}

func TestReplyPerMinuteLimits(t *testing.T) {
	now := time.Unix(100, 0)
	a := &Auth{now: func() time.Time { return now }, limits: newRequestLimits(DefaultLimits())}
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	images := a.limit("GET /api/reply-image", ok)
	for i := 0; i < 120; i++ {
		if w := limitRequest(images, "u1"); w.Code != http.StatusNoContent {
			t.Fatalf("image %d: %d", i, w.Code)
		}
	}
	assertLimited(t, limitRequest(images, "u1"))
	if w := limitRequest(images, "u2"); w.Code != http.StatusNoContent {
		t.Fatalf("other user blocked: %d", w.Code)
	}
	queries := a.limit("POST /api/reply-query", ok)
	for i := 0; i < 20; i++ {
		if w := limitRequest(queries, "u1"); w.Code != http.StatusNoContent {
			t.Fatalf("query %d: %d", i, w.Code)
		}
	}
	assertLimited(t, limitRequest(queries, "u1"))
	now = now.Add(time.Minute)
	if w := limitRequest(queries, "u1"); w.Code != http.StatusNoContent {
		t.Fatalf("window did not reset: %d", w.Code)
	}
}

func limitRequestCtx(ctx context.Context, h http.Handler, id string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/", nil)
	r = r.WithContext(context.WithValue(ctx, ctxKey{}, store.User{ID: id}))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestReplyImagesWaitForSlotAndBoundFourUpstream(t *testing.T) {
	a := &Auth{now: time.Now, limits: newRequestLimits(DefaultLimits())}
	var mu sync.Mutex
	active, maxActive := 0, 0
	entered := make(chan struct{}, 12)
	gate := make(chan struct{})
	h := a.limit("GET /api/reply-image", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		active++
		if active > maxActive {
			maxActive = active
		}
		mu.Unlock()
		entered <- struct{}{}
		<-gate
		mu.Lock()
		active--
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if w := limitRequest(h, "u1"); w.Code != http.StatusNoContent {
				t.Errorf("image refused instead of waiting: %d %s", w.Code, w.Body.String())
			}
		}()
	}
	for i := 0; i < 4; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("four fetches did not start")
		}
	}
	select {
	case <-entered:
		t.Fatal("fifth fetch started before a slot was free")
	case <-time.After(50 * time.Millisecond):
	}
	close(gate)
	wg.Wait()
	mu.Lock()
	defer mu.Unlock()
	if maxActive > 4 || maxActive == 0 {
		t.Fatalf("concurrent upstream fetches = %d, want at most 4", maxActive)
	}
}

func TestReplyWaitingRequestCancelled(t *testing.T) {
	a := &Auth{now: time.Now, limits: newRequestLimits(DefaultLimits())}
	entered := make(chan struct{}, 4)
	gate := make(chan struct{})
	var handled atomic.Int32
	h := a.limit("GET /api/reply-image", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handled.Add(1)
		entered <- struct{}{}
		<-gate
		w.WriteHeader(http.StatusNoContent)
	}))
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			limitRequest(h, "u1")
		}()
	}
	for i := 0; i < 4; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("four fetches did not start")
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- limitRequestCtx(ctx, h, "u1") }()
	select {
	case w := <-done:
		t.Fatalf("waiting request was refused before cancel: %d %s", w.Code, w.Body.String())
	case <-time.After(100 * time.Millisecond):
	}
	cancel()
	select {
	case w := <-done:
		assertLimited(t, w)
	case <-time.After(time.Second):
		t.Fatal("cancel did not stop the waiting request")
	}
	if handled.Load() != 4 {
		t.Fatalf("cancelled request reached upstream: %d", handled.Load())
	}
	close(gate)
	wg.Wait()
	if w := limitRequest(h, "u1"); w.Code != http.StatusNoContent {
		t.Fatalf("slot leaked: %d", w.Code)
	}
}

func TestReplyWaitingLimit(t *testing.T) {
	a := &Auth{now: time.Now, limits: newRequestLimits(DefaultLimits())}
	entered := make(chan struct{}, 4)
	gate := make(chan struct{})
	h := a.limit("GET /api/reply-image", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-gate
		w.WriteHeader(http.StatusNoContent)
	}))
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			limitRequest(h, "u1")
		}()
	}
	for i := 0; i < 4; i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("four fetches did not start")
		}
	}
	waitersDone := make(chan int, 40)
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			waitersDone <- limitRequest(h, "u1").Code
		}()
	}
	select {
	case code := <-waitersDone:
		t.Fatalf("waiter refused too early: %d", code)
	case <-time.After(200 * time.Millisecond):
	}
	start := time.Now()
	assertLimited(t, limitRequest(h, "u1"))
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("over-limit waiter did not fail immediately: %v", elapsed)
	}
	close(gate)
	wg.Wait()
	close(waitersDone)
	for code := range waitersDone {
		if code != http.StatusNoContent {
			t.Fatalf("queued waiter failed: %d", code)
		}
	}
}

func TestReplyQueriesHaveOwnSlotsDuringSlowImages(t *testing.T) {
	a := &Auth{now: time.Now, limits: newRequestLimits(DefaultLimits())}
	imageEntered := make(chan struct{}, 4)
	imageGate := make(chan struct{})
	image := a.limit("GET /api/reply-image", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		imageEntered <- struct{}{}
		<-imageGate
		w.WriteHeader(http.StatusNoContent)
	}))
	query := a.limit("POST /api/reply-query", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if w := limitRequest(image, "u1"); w.Code != http.StatusNoContent {
				t.Errorf("image refused: %d", w.Code)
			}
		}()
	}
	for i := 0; i < 4; i++ {
		select {
		case <-imageEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("four slow images did not start")
		}
	}
	for i := 0; i < 2; i++ {
		done := make(chan *httptest.ResponseRecorder, 1)
		go func() { done <- limitRequest(query, "u1") }()
		select {
		case w := <-done:
			if w.Code != http.StatusNoContent {
				t.Fatalf("query starved by slow images: %d %s", w.Code, w.Body.String())
			}
		case <-time.After(time.Second):
			t.Fatal("query starved by slow images")
		}
	}
	close(imageGate)
	wg.Wait()
}
