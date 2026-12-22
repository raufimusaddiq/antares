package chat

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/literouter"
	"github.com/raufimusaddiq/antares/internal/store"
)

type spendingAnswer struct {
	Currency       string
	CostsAvailable bool
	Day, Month     struct {
		Spent        *float64
		UnpricedRuns int
		Minimum      bool
	}
	DailySoft   *float64
	MonthlySoft *float64
	DailyHard   *float64
	Warnings    []string
	HardReached bool
}

const spendingUnknownMessage = "Your spending can't be checked right now, so your daily limit can't be applied. Try again in a moment, or remove the limit."

func putSpending(t *testing.T, p *person, body map[string]any) spendingAnswer {
	t.Helper()
	w := p.do("PUT", "/api/me/spending-limits", nil, body)
	if w.Code != 200 {
		t.Fatalf("put spending: %d %s", w.Code, w.Body.String())
	}
	return decodeBody[spendingAnswer](t, w)
}

func getSpending(t *testing.T, p *person) spendingAnswer {
	t.Helper()
	w := p.get("/api/me/spending-limits")
	if w.Code != 200 {
		t.Fatalf("get spending: %d %s", w.Code, w.Body.String())
	}
	return decodeBody[spendingAnswer](t, w)
}

func today() string { return time.Now().UTC().Format("2006-01-02") }

// usdRow is one finished gateway row costing cost USD for p's tenant.
func usdRow(day string, cost float64, unpriced int64) literouter.Row {
	return literouter.Row{Day: day, Model: "deepseek-v4-1-flash", Calls: 1, InputTokens: 10, OutputTokens: 20, CachedTokens: 3, CostUSD: cost, UnpricedCalls: unpriced}
}

func gatewayApp(t *testing.T) (*app, *fakeGateway) {
	t.Helper()
	f := newFakeGateway(t)
	return newApp(t, appOpts{gateway: f.client()}), f
}

func send(p *person, chat, key string) int {
	return p.do("POST", "/api/chats/"+chat+"/messages", map[string]string{"Idempotency-Key": key}, map[string]string{"input": "next"}).Code
}

// #152: the daily hard limit is an admission gate at the boundary using the gateway's cost, a soft limit only warns,
// and another user is not affected.
func TestDailyHardSpendingLimitIsAnAdmissionGate(t *testing.T) {
	for _, c := range []struct {
		name string
		hard float64
		want int
	}{
		{"just under the limit", 18001, 202},
		{"exactly at the limit", 18000, 403},
		{"over the limit", 17000, 403},
	} {
		t.Run(c.name, func(t *testing.T) {
			a, f := gatewayApp(t)
			alice := a.user("alice")
			f.add(alice.profile, usdRow(today(), 1, 0)) // $1 = Rp 18.000
			chat := alice.newChat()
			sp := putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": c.hard})
			if sp.Day.Spent == nil || *sp.Day.Spent != 18000 || sp.Currency != "IDR" || !sp.CostsAvailable {
				t.Fatalf("spend today: %+v", sp)
			}
			if got := send(alice, chat, nextIdem()); got != c.want {
				t.Fatalf("send = %d, want %d", got, c.want)
			}
			bob := a.user("bobby")
			if got := send(bob, bob.newChat(), nextIdem()); got != 202 {
				t.Fatalf("bob blocked by alice's limit: %d", got)
			}
		})
	}
}

func TestSoftSpendingLimitsWarnAndNeverBlock(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	chat := alice.newChat()
	f.add(alice.profile, usdRow(today(), 1, 0))
	sp := putSpending(t, alice, map[string]any{"dailySoft": 10000, "monthlySoft": 15000, "dailyHard": nil})
	if len(sp.Warnings) != 2 || sp.HardReached {
		t.Fatalf("warnings: %+v", sp)
	}
	if got := send(alice, chat, nextIdem()); got != 202 {
		t.Fatalf("a soft limit blocked a message: %d", got)
	}
	if w := alice.get("/api/chats/" + chat + "/usage"); !strings.Contains(w.Body.String(), `"warnings":["daily","monthly"]`) || !strings.Contains(w.Body.String(), `"hardReached":false`) {
		t.Errorf("usage lacks the spending state: %s", w.Body.String())
	}
}

// #152: calls with no known price make the spend a minimum; they are reported, never silently zero.
func TestUnpricedCallsMakeSpendAMinimum(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	chat := alice.newChat()
	f.add(alice.profile, usdRow(today(), 0.5, 2)) // Rp 9.000 known, 2 unpriced calls
	sp := putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 10000})
	if sp.Day.Spent == nil || *sp.Day.Spent != 9000 || sp.Day.UnpricedRuns != 2 || !sp.Day.Minimum || sp.HardReached {
		t.Fatalf("unpriced minimum: %+v", sp.Day)
	}
	if got := send(alice, chat, nextIdem()); got != 202 {
		t.Fatalf("known minimum below limit blocked: %d", got)
	}
}

// Yesterday is not today; another month is not this month.
func TestSpendingWindowsAreTheUTCDayAndMonth(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	now := time.Now().UTC()
	yesterday := now.AddDate(0, 0, -1)
	prevMonth := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC).AddDate(0, -1, 0)
	f.add(alice.profile, usdRow(now.Format("2006-01-02"), 2, 0))
	f.add(alice.profile, usdRow(yesterday.Format("2006-01-02"), 1, 0))
	f.add(alice.profile, usdRow(prevMonth.Format("2006-01-02"), 4, 0))
	sp := getSpending(t, alice)
	if sp.Day.Spent == nil || *sp.Day.Spent != 36000 {
		t.Fatalf("today: %+v", sp.Day)
	}
	wantMonth := 36000.0
	if yesterday.Month() == now.Month() {
		wantMonth += 18000
	}
	if sp.Month.Spent == nil || *sp.Month.Spent != wantMonth {
		t.Fatalf("this month: %+v want %v", sp.Month, wantMonth)
	}
}

// A replay of a message already admitted gets its run back even at the limit; nothing is sent twice.
func TestReplayAtTheHardLimitReturnsTheSameRun(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	chat := alice.newChat()
	key := nextIdem()
	w := alice.do("POST", "/api/chats/"+chat+"/messages", map[string]string{"Idempotency-Key": key}, map[string]string{"input": "first"})
	if w.Code != 202 {
		t.Fatalf("first send: %d", w.Code)
	}
	first := decodeBody[struct{ RunID string }](t, w).RunID
	f.add(alice.profile, usdRow(today(), 1, 0))
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 10000})
	w = alice.do("POST", "/api/chats/"+chat+"/messages", map[string]string{"Idempotency-Key": key}, map[string]string{"input": "first"})
	if w.Code != 202 || decodeBody[struct{ RunID string }](t, w).RunID != first {
		t.Fatalf("replay at the limit: %d %s", w.Code, w.Body.String())
	}
}

func TestSpendingLimitsInputIsStrictAndOwnerScoped(t *testing.T) {
	a, _ := gatewayApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	for name, body := range map[string]any{
		"missing member": map[string]any{"dailySoft": 1, "monthlySoft": 1},
		"negative":       map[string]any{"dailySoft": -1, "monthlySoft": nil, "dailyHard": nil},
		"zero":           map[string]any{"dailySoft": 0, "monthlySoft": nil, "dailyHard": nil},
		"string":         map[string]any{"dailySoft": "100", "monthlySoft": nil, "dailyHard": nil},
		"too large":      map[string]any{"dailySoft": 2e12, "monthlySoft": nil, "dailyHard": nil},
		"fractional":     map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 5500.6},
		"server field":   map[string]any{"dailySoft": 1, "monthlySoft": nil, "dailyHard": nil, "userId": bob.id},
	} {
		if w := alice.do("PUT", "/api/me/spending-limits", nil, body); w.Code != 400 {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	first := putSpending(t, alice, map[string]any{"dailySoft": 10, "monthlySoft": 20, "dailyHard": 30})
	again := putSpending(t, alice, map[string]any{"dailySoft": 10, "monthlySoft": 20, "dailyHard": 30})
	if *first.DailyHard != 30 || *again.DailyHard != 30 || *again.MonthlySoft != 20 {
		t.Fatalf("set twice: %+v %+v", first, again)
	}
	if got := getSpending(t, bob); got.DailyHard != nil || got.DailySoft != nil || got.MonthlySoft != nil {
		t.Errorf("bob sees alice's limits: %+v", got)
	}
	cleared := putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": nil})
	if cleared.DailySoft != nil || cleared.MonthlySoft != nil || cleared.DailyHard != nil {
		t.Errorf("null did not clear: %+v", cleared)
	}
}

// Deleting the chat that spent the money does not reset the gateway-backed limit or the warnings.
func TestDeletingAChatDoesNotResetSpending(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	spender := alice.newChat()
	f.add(alice.profile, usdRow(today(), 1, 0))
	putSpending(t, alice, map[string]any{"dailySoft": 10000, "monthlySoft": nil, "dailyHard": 18000})
	ctx := context.Background()
	if _, err := store.BeginDeleteChat(ctx, a.db, alice.id, spender, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := store.FinishDeleteChat(ctx, a.db, alice.id, spender); err != nil {
		t.Fatal(err)
	}
	sp := getSpending(t, alice)
	if sp.Day.Spent == nil || *sp.Day.Spent != 18000 || !sp.HardReached || len(sp.Warnings) != 1 {
		t.Fatalf("spend after deleting the chat: %+v", sp)
	}
	if got := send(alice, alice.newChat(), nextIdem()); got != 403 {
		t.Fatalf("a deleted chat reset the daily limit: send = %d", got)
	}
}

// The gate is fetched before the admission transaction and still refuses when the spend arrives during the send.
func TestHardLimitHoldsWhenTheChatsRunFinishesDuringTheSend(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	chat := alice.newChat()
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 18000})
	w := alice.do("POST", "/api/chats/"+chat+"/messages", map[string]string{"Idempotency-Key": nextIdem()}, map[string]string{"input": "first"})
	if w.Code != 202 {
		t.Fatalf("first send: %d", w.Code)
	}
	first := decodeBody[struct{ RunID string }](t, w).RunID
	_, fr := a.hx.runWithInput(t, "first")
	s := alice.open(first, "")
	recv(t, fr.opens, "stream")
	a.svc.admitHook = func() {
		a.svc.admitHook = nil
		a.hx.push(fr, "run.completed", `{"output":"ok"}`)
		s.waitFor(t, "run.completed")
		eventually(t, func() bool { return alice.runStatus(first) == store.RunCompleted }, "the first run to finish")
		f.add(alice.profile, usdRow(today(), 1, 0))
		a.svc.gateway = f.client() // fresh cache: the gateway now reports the spend
	}
	if got := send(alice, chat, nextIdem()); got != 403 {
		t.Fatalf("send admitted past the hard limit: %d", got)
	}
}

// The hard-limit gate uses a fresh cost: a screen read cached seconds earlier does not hide new spend.
func TestHardLimitGateDoesNotReuseTheScreenCost(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	chat := alice.newChat()
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 10000})
	if sp := getSpending(t, alice); sp.Day.Spent == nil || *sp.Day.Spent != 0 || sp.HardReached {
		t.Fatalf("spend before: %+v", sp)
	}
	f.add(alice.profile, usdRow(today(), 1, 0)) // Rp 18.000, over the limit
	if got := send(alice, chat, nextIdem()); got != 403 {
		t.Fatalf("gate reused the screen's cached cost: send = %d", got)
	}
}

// #152 fail closed: a hard limit with an unreadable gateway refuses with SPENDING_UNKNOWN; no hard limit never waits.
func TestHardLimitFailsClosedWhenCostUnreadable(t *testing.T) {
	a, f := gatewayApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	f.fail(503)
	chat := alice.newChat()
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 10000})
	w := alice.do("POST", "/api/chats/"+chat+"/messages", map[string]string{"Idempotency-Key": nextIdem()}, map[string]string{"input": "blocked"})
	if w.Code != 403 || errCode(t, w) != "SPENDING_UNKNOWN" {
		t.Fatalf("want fail closed: %d %s", w.Code, w.Body.String())
	}
	var body struct{ Error struct{ Message string } }
	_ = decodeBody[struct {
		Error struct{ Code, Message string }
	}](t, w)
	if !strings.Contains(w.Body.String(), spendingUnknownMessage) || strings.Contains(w.Body.String(), "gateway-error-body-secret") {
		t.Fatalf("message/leak: %s", w.Body.String())
	}
	_ = body
	sp := getSpending(t, alice)
	if sp.CostsAvailable || sp.Day.Spent != nil || sp.Month.Spent != nil || sp.DailyHard == nil || *sp.DailyHard != 10000 {
		t.Fatalf("unreadable spends must be unknown, not zero: %+v", sp)
	}
	// Bob has no hard limit: the down gateway does not delay or block him, and he never asks it.
	before := f.requests()
	if got := send(bob, bob.newChat(), nextIdem()); got != 202 {
		t.Fatalf("bob without hard limit blocked: %d", got)
	}
	if got := f.requests(); got != before {
		t.Fatalf("gateway asked for a user without hard limit: %d -> %d", before, got)
	}
	// Removing the limit while costs are unreadable is still possible and unblocks.
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": nil})
	if got := send(alice, alice.newChat(), nextIdem()); got != 202 {
		t.Fatalf("after removing hard limit with gateway down: %d", got)
	}
}

func TestHardLimitReachedFollowsTheSameRule(t *testing.T) {
	a, f := gatewayApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	ctx := context.Background()
	// No limit: no gateway read.
	reached, err := a.svc.HardLimitReached(ctx, alice.id)
	if err != nil || reached || f.requests() != 0 {
		t.Fatalf("no limit: reached=%v err=%v requests=%d", reached, err, f.requests())
	}
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 18000})
	f.add(alice.profile, usdRow(today(), 1, 0))
	reached, err = a.svc.HardLimitReached(ctx, alice.id)
	if err != nil || !reached {
		t.Fatalf("at limit: reached=%v err=%v", reached, err)
	}
	// Unreadable cost with a hard limit is an error (fail closed).
	a2, f2 := gatewayApp(t)
	alice2 := a2.user("alice")
	putSpending(t, alice2, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 10000})
	f2.fail(404)
	reached, err = a2.svc.HardLimitReached(context.Background(), alice2.id)
	if reached || !errors.Is(err, ErrSpendingUnknown) {
		t.Fatalf("unreadable: reached=%v err=%v", reached, err)
	}
	_ = bob
}

// #152 two-user negative: A never sees or is limited by B's gateway rows, and vice versa.
func TestTwoUsersSpendingNeverCrossesGatewayTenants(t *testing.T) {
	a, f := gatewayApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	// Bob has a large gateway cost; Alice has none.
	f.add(bob.profile, usdRow(today(), 2, 0)) // Rp 36.000
	putSpending(t, alice, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 18000})
	putSpending(t, bob, map[string]any{"dailySoft": nil, "monthlySoft": nil, "dailyHard": 18000})
	asp := getSpending(t, alice)
	if asp.Day.Spent == nil || *asp.Day.Spent != 0 || asp.HardReached {
		t.Fatalf("alice sees bob's gateway row: %+v", asp)
	}
	bsp := getSpending(t, bob)
	if bsp.Day.Spent == nil || *bsp.Day.Spent != 36000 || !bsp.HardReached {
		t.Fatalf("bob's own row: %+v", bsp)
	}
	if got := send(alice, alice.newChat(), nextIdem()); got != 202 {
		t.Fatalf("alice limited by bob's gateway rows: %d", got)
	}
	if got := send(bob, bob.newChat(), nextIdem()); got != 403 {
		t.Fatalf("bob not limited by his own rows: %d", got)
	}
	seen := map[string]bool{}
	for _, t := range f.seenTenants() {
		seen[t] = true
	}
	if !seen[alice.profile] || !seen[bob.profile] || len(seen) != 2 {
		t.Fatalf("gateway tenants seen: %v", seen)
	}
}
