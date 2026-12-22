package auth

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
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

func TestReplyConcurrentFetchesPerUser(t *testing.T) {
	a := &Auth{now: time.Now, limits: newRequestLimits(DefaultLimits())}
	entered := make(chan struct{}, 8)
	gate := make(chan struct{})
	h := a.limit("GET /api/reply-image", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		entered <- struct{}{}
		<-gate
		w.WriteHeader(http.StatusNoContent)
	}))
	blockingQuery := a.limit("POST /api/reply-query", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if w := limitRequest(h, "u1"); w.Code != http.StatusNoContent {
				t.Errorf("early concurrency refusal: %d", w.Code)
			}
		}()
	}
	for i := 0; i < 4; i++ {
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("four fetches did not start")
		}
	}
	assertLimited(t, limitRequest(h, "u1"), false)
	assertLimited(t, limitRequest(blockingQuery, "u1"), false)
	wg.Add(1)
	go func() {
		defer wg.Done()
		if w := limitRequest(h, "u2"); w.Code != http.StatusNoContent {
			t.Errorf("other user refused: %d", w.Code)
		}
	}()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("other user's fetch did not start")
	}
	close(gate)
	wg.Wait()
	if w := limitRequest(h, "u1"); w.Code != http.StatusNoContent {
		t.Fatalf("slot not released: %d", w.Code)
	}
}
