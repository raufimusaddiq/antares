package chat

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/raufimusaddiq/antares/internal/store"
)

type fakeSummarizer struct {
	question, answer, reply string
	calls                   int
}

func (f *fakeSummarizer) Summary(_ context.Context, q, a string) (string, error) {
	f.calls++
	f.question, f.answer = q, a
	return f.reply, nil
}

// #261: the picture of a long answer carries a short summary: a headline and points, from the turn and the question
// before it in the caller's own transcript. Another person's turn is refused like an artifact (threat_test.go).
func TestSummaryOfATurnForAPicture(t *testing.T) {
	f := &fakeSummarizer{reply: "Sure! Here it is.\n# Cheapest .dev renewal\n- Cloudflare: Rp 221.400\n- Dewaweb: Rp 300.000 in rupiah\nHope this helps"}
	a := newApp(t, appOpts{summary: f})
	alice := a.user("alice")
	id := alice.newChat()
	c, err := store.GetChat(a.svc.base, a.db, alice.id, id)
	if err != nil {
		t.Fatal(err)
	}
	a.hx.mu.Lock()
	a.hx.msgs[c.HermesSessionID] = []map[string]any{{"role": "user", "content": "cheapest .dev?"}, {"role": "assistant", "content": "a long answer"}}
	a.hx.mu.Unlock()
	ref := ""
	for _, m := range decodeBody[struct {
		Messages []struct {
			Seq int
			Ref string
		}
	}](t, alice.get("/api/chats/"+id+"/messages")).Messages {
		if m.Seq == 1 {
			ref = m.Ref
		}
	}
	w := alice.do("POST", "/api/chats/"+id+"/messages/1/summary?ref="+ref, nil, nil)
	if w.Code != 200 {
		t.Fatalf("summary: %d %s", w.Code, w.Body.String())
	}
	if got := decodeBody[struct{ Summary string }](t, w).Summary; got != "# Cheapest .dev renewal\n- Cloudflare: Rp 221.400\n- Dewaweb: Rp 300.000 in rupiah" {
		t.Errorf("summary %q", got)
	}
	if f.question != "cheapest .dev?" || f.answer != "a long answer" {
		t.Errorf("model was given %q / %q", f.question, f.answer)
	}
	if w := alice.do("POST", "/api/chats/"+id+"/messages/1/summary?ref=0000000000000000", nil, nil); w.Code != 404 {
		t.Errorf("a stale ref: %d", w.Code)
	}
	f.reply = "I cannot summarize this."
	if w := alice.do("POST", "/api/chats/"+id+"/messages/1/summary?ref="+ref, nil, nil); w.Code != 503 {
		t.Errorf("an unusable summary: %d", w.Code)
	}
}
func prepareSummaryTurn(t *testing.T, a *app, u *person) (chatID, ref string) {
	t.Helper()
	id := u.newChat()
	c, err := store.GetChat(a.svc.base, a.db, u.id, id)
	if err != nil {
		t.Fatal(err)
	}
	a.hx.mu.Lock()
	a.hx.msgs[c.HermesSessionID] = []map[string]any{{"role": "user", "content": "cheapest .dev?"}, {"role": "assistant", "content": "a long answer"}}
	a.hx.mu.Unlock()
	for _, m := range decodeBody[struct {
		Messages []struct {
			Seq int
			Ref string
		}
	}](t, u.get("/api/chats/"+id+"/messages")).Messages {
		if m.Seq == 1 {
			ref = m.Ref
		}
	}
	return id, ref
}

// A summary is a paid call, so the daily hard limit applies before it, with the same 403s as chat and blog.
// A user without a hard limit makes no gateway request and still gets the summary.
func TestSummaryHonorsTheDailyHardLimit(t *testing.T) {
	f := newFakeGateway(t)
	sum := &fakeSummarizer{reply: "# Cheapest .dev renewal\n- **Price:** Rp 221.400"}
	a := newApp(t, appOpts{summary: sum, gateway: f.client()})
	alice, bob := a.user("alice"), a.user("bobby")
	chat, ref := prepareSummaryTurn(t, a, alice)
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 10000})
	f.add(alice.profile, usdRow(today(), 1, 0)) // Rp 18.000
	w := alice.do("POST", "/api/chats/"+chat+"/messages/1/summary?ref="+ref, nil, nil)
	if w.Code != 403 || errCode(t, w) != "BUDGET_REACHED" || !strings.Contains(w.Body.String(), "You have reached the daily spending limit you set; raise or remove it to continue") {
		t.Fatalf("over hard limit: %d %s", w.Code, w.Body.String())
	}
	if sum.calls != 0 {
		t.Fatalf("summary model called at the hard limit")
	}
	f.fail(503)
	w = alice.do("POST", "/api/chats/"+chat+"/messages/1/summary?ref="+ref, nil, nil)
	if w.Code != 403 || errCode(t, w) != "SPENDING_UNKNOWN" || !strings.Contains(w.Body.String(), spendingUnknownMessage) {
		t.Fatalf("spending unreadable: %d %s", w.Code, w.Body.String())
	}
	if sum.calls != 0 {
		t.Fatalf("summary model called with unreadable spending")
	}
	bchat, bref := prepareSummaryTurn(t, a, bob)
	before := f.requests()
	w = bob.do("POST", "/api/chats/"+bchat+"/messages/1/summary?ref="+bref, nil, nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "Cheapest .dev renewal") {
		t.Fatalf("no hard limit summary: %d %s", w.Code, w.Body.String())
	}
	if f.requests() != before {
		t.Fatalf("gateway asked for a user without a hard limit: %d -> %d", before, f.requests())
	}
	if sum.calls != 1 {
		t.Fatalf("summary calls = %d, want 1", sum.calls)
	}
}

func TestSummaryModelSendsTheUsersTenantSlug(t *testing.T) {
	var mu sync.Mutex
	var header string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		header = r.Header.Get("x-tenant")
		mu.Unlock()
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"# Cheapest .dev renewal\n- **Price:** Rp 221.400\n- **Other:** Rp 300.000"}}]}`))
	}))
	defer srv.Close()
	m := &TitleModel{URL: srv.URL, Key: "k", Model: "m", Client: srv.Client()}
	a := newApp(t, appOpts{summary: m})
	alice := a.user("alice")
	id := alice.newChat()
	c, err := store.GetChat(a.svc.base, a.db, alice.id, id)
	if err != nil {
		t.Fatal(err)
	}
	a.hx.mu.Lock()
	a.hx.msgs[c.HermesSessionID] = []map[string]any{{"role": "user", "content": "cheapest .dev?"}, {"role": "assistant", "content": "a long answer"}}
	a.hx.mu.Unlock()
	ref := ""
	for _, msg := range decodeBody[struct {
		Messages []struct {
			Seq int
			Ref string
		}
	}](t, alice.get("/api/chats/"+id+"/messages")).Messages {
		if msg.Seq == 1 {
			ref = msg.Ref
		}
	}
	w := alice.do("POST", "/api/chats/"+id+"/messages/1/summary?ref="+ref, nil, nil)
	if w.Code != 200 {
		t.Fatalf("summary: %d %s", w.Code, w.Body.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if header != alice.profile {
		t.Fatalf("summary x-tenant = %q, want %q", header, alice.profile)
	}
}

func TestSummaryReturns500WhenSpendingDatabaseFails(t *testing.T) {
	sum := &fakeSummarizer{reply: "# Cheapest .dev renewal"}
	a := newApp(t, appOpts{summary: sum})
	alice := a.user("alice")
	chat, ref := prepareSummaryTurn(t, a, alice)
	if _, err := a.db.Exec(`DROP TABLE user_preferences`); err != nil {
		t.Fatal(err)
	}
	w := alice.do("POST", "/api/chats/"+chat+"/messages/1/summary?ref="+ref, nil, nil)
	if w.Code != 500 || errCode(t, w) != "INTERNAL" {
		t.Fatalf("spending database failure: %d %s", w.Code, w.Body.String())
	}
	if sum.calls != 0 {
		t.Fatalf("summary model called after a database failure")
	}
}
