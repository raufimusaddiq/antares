package chat

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/literouter"
	"github.com/raufimusaddiq/antares/internal/store"
)

type rangeAnswer struct {
	Days            int
	Since, Currency string
	CostsAvailable  bool
	CostSince       string
	Total           struct {
		Runs, Calls, Unreported, Unpriced int
		Input, Output, CacheRead          int64
		Estimate                          *float64
		Minimum                           bool
	}
	ByModel []struct {
		Model                             string
		Runs, Calls, Unreported, Unpriced int
		Input, Output, CacheRead          int64
		Estimate                          *float64
		Minimum                           bool
	}
	ByChat []struct {
		ChatID, Title    string
		Deleted          bool
		Runs, Unreported int
		Input, Output    int64
		CacheRead        int64
	}
	ByDay []struct {
		Day                               string
		Runs, Calls, Unreported, Unpriced int
		Input, Output, CacheRead          int64
		Estimate                          *float64
		Minimum                           bool
	}
}

var spentN int

// spentOnce is spent with its own input text, so several seeded replies in one test are told apart.
func spentOnce(t *testing.T, a *app, p *person, chat string, outputTokens int64, model string) string {
	t.Helper()
	spentN++
	runID := runWithUsage(t, a, p, chat, fmt.Sprintf("seed-%d", spentN), usageFrame)
	if err := store.RecordRunUsage(context.Background(), a.db, p.id, runID, store.RunUsage{Output: outputTokens, Model: model}); err != nil {
		t.Fatal(err)
	}
	return runID
}

func rangeDay(d time.Time) string { return d.UTC().Format("2006-01-02") }

// #151: gateway totals/by day/by model include helper calls and cost; by chat is Antares' own tokens with no cost;
// unreported usage is unknown, deleted chats still count, and another user's rows never leak in.
func TestUsageRangeGatewayTotalsAndAntaresByChat(t *testing.T) {
	a, f := gatewayApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	c1, c2, gone := alice.newChat(), alice.newChat(), alice.newChat()
	spentOnce(t, a, alice, c1, 1_000_000, "deepseek-v4-1-flash")
	spentOnce(t, a, alice, c2, 2_000, "unpriced-model")
	quiet := spentOnce(t, a, alice, c2, 0, "")
	if _, err := a.db.Exec(`UPDATE runs SET input_tokens = NULL, output_tokens = NULL, usage_model = NULL WHERE id = ?`, quiet); err != nil {
		t.Fatal(err)
	}
	old := spentOnce(t, a, alice, c1, 1_000_000, "deepseek-v4-1-flash")
	if _, err := a.db.Exec(`UPDATE runs SET created_at = ? WHERE id = ?`, time.Now().UTC().AddDate(0, 0, -40).Format(time.RFC3339Nano), old); err != nil {
		t.Fatal(err)
	}
	spentOnce(t, a, alice, gone, 500_000, "deepseek-v4-1-flash")
	if w := alice.do("DELETE", "/api/chats/"+gone, nil, nil); w.Code >= 300 {
		t.Fatalf("delete: %d %s", w.Code, w.Body.String())
	}
	eventually(t, func() bool {
		var n int
		a.db.QueryRow(`SELECT COUNT(*) FROM deleted_run_usage WHERE user_id = ?`, alice.id).Scan(&n)
		return n > 0
	}, "the deleted chat's usage to be kept")
	spentOnce(t, a, bob, bob.newChat(), 9_000_000, "deepseek-v4-1-flash")

	now := time.Now().UTC()
	yesterday := now.AddDate(0, 0, -1)
	f.add(alice.profile, literouter.Row{Day: rangeDay(now), Model: "deepseek-v4-1-flash", Calls: 3, InputTokens: 1000, OutputTokens: 2000, CachedTokens: 400, CostUSD: 1})
	f.add(alice.profile, literouter.Row{Day: rangeDay(now), Model: "gpt-title", Calls: 1, InputTokens: 50, OutputTokens: 10, CachedTokens: 5, CostUSD: 0.5, UnpricedCalls: 1})
	f.add(alice.profile, literouter.Row{Day: rangeDay(yesterday), Model: "deepseek-v4-1-flash", Calls: 1, InputTokens: 10, OutputTokens: 20, CachedTokens: 0, CostUSD: 0.25})
	// Bob's rows must never appear in Alice's answer.
	f.add(bob.profile, literouter.Row{Day: rangeDay(now), Model: "bob-only-model", Calls: 99, InputTokens: 999999, OutputTokens: 999999, CostUSD: 99})

	w := alice.get("/api/me/usage?days=30")
	if w.Code != 200 {
		t.Fatalf("usage: %d %s", w.Code, w.Body.String())
	}
	v := decodeBody[rangeAnswer](t, w)
	if v.Days != 30 || len(v.ByDay) != 30 || v.Currency != "IDR" || !v.CostsAvailable {
		t.Fatalf("shape: %+v", v)
	}
	if v.Total.Runs != 5 || v.Total.Calls != 5 || v.Total.Unreported != 0 || v.Total.Unpriced != 1 ||
		v.Total.Input != 1060 || v.Total.Output != 2030 || v.Total.CacheRead != 405 {
		t.Errorf("gateway total (including helper calls): %+v", v.Total)
	}
	if v.Total.Estimate == nil || *v.Total.Estimate != 31500 || !v.Total.Minimum {
		t.Errorf("total cost: %v minimum=%v (want Rp 31.500, minimum)", v.Total.Estimate, v.Total.Minimum)
	}
	if len(v.ByModel) != 2 {
		t.Fatalf("by model: %+v", v.ByModel)
	}
	var sawTitle bool
	for _, m := range v.ByModel {
		if m.Model == "gpt-title" {
			sawTitle = true
			if m.Calls != 1 || m.CacheRead != 5 || m.Estimate == nil || *m.Estimate != 9000 || !m.Minimum {
				t.Errorf("helper model: %+v", m)
			}
		}
		if m.Model == "bob-only-model" || m.Model == "unpriced-model" {
			t.Errorf("foreign/Antares model leaked into gateway byModel: %+v", m)
		}
	}
	if !sawTitle {
		t.Errorf("helper title call missing from byModel: %+v", v.ByModel)
	}
	var todayRow, yesterdayRow bool
	for _, d := range v.ByDay {
		if d.Day == rangeDay(now) {
			todayRow = true
			if d.Calls != 4 || d.Estimate == nil || *d.Estimate != 27000 || !d.Minimum {
				t.Errorf("today byDay: %+v", d)
			}
		}
		if d.Day == rangeDay(yesterday) {
			yesterdayRow = true
			if d.Calls != 1 || d.Estimate == nil || *d.Estimate != 4500 {
				t.Errorf("yesterday byDay: %+v", d)
			}
		}
	}
	if !todayRow || !yesterdayRow {
		t.Errorf("missing days: %+v", v.ByDay)
	}
	// By chat stays Antares' own token numbers, includes the deleted chat, and has no cost.
	var deleted, withQuiet bool
	for _, c := range v.ByChat {
		if c.Deleted && c.ChatID == "" && c.Output == 500_000 && c.Runs == 1 {
			deleted = true
		}
		if c.ChatID == c2 && c.Unreported == 1 && c.Runs == 2 {
			withQuiet = true
		}
		if c.ChatID == c1 && c.Runs != 1 { // the 40-day-old run is outside 30 days
			t.Errorf("old run in byChat: %+v", c)
		}
	}
	if !deleted || !withQuiet {
		t.Errorf("by chat: %+v", v.ByChat)
	}
	if w.Body.String() != "" && containsAny(w.Body.String(), bob.id, "bob-only-model") {
		t.Error("bob's id or model in alice's usage")
	}
	if v90 := decodeBody[rangeAnswer](t, alice.get("/api/me/usage?days=90")); v90.Total.Calls != 5 {
		t.Errorf("90 days calls: %d, want gateway rows", v90.Total.Calls)
	}
	b := decodeBody[rangeAnswer](t, bob.get("/api/me/usage?days=7"))
	if b.Total.Calls != 99 || b.Total.Estimate == nil || *b.Total.Estimate != 99*18000 || len(b.ByModel) != 1 || b.ByModel[0].Model != "bob-only-model" {
		t.Errorf("bob: %+v", b)
	}
	if containsAny(w.Body.String(), "bob-only-model") {
		t.Error("bob's model in alice's response")
	}
	for _, bad := range []string{"", "1", "365", "30;DROP", "-7"} {
		if w := alice.get("/api/me/usage?days=" + bad); w.Code != 400 {
			t.Errorf("days=%q: %d", bad, w.Code)
		}
	}
	_ = c2
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		if sub != "" && len(s) >= len(sub) {
			for i := 0; i+len(sub) <= len(s); i++ {
				if s[i:i+len(sub)] == sub {
					return true
				}
			}
		}
	}
	return false
}

// When the gateway cannot be read, the dashboard still shows Antares' token numbers and says costs are unavailable.
func TestUsageRangeWhenGatewayUnavailableShowsTokensNoCost(t *testing.T) {
	a, f := gatewayApp(t)
	alice := a.user("alice")
	chat := alice.newChat()
	spentOnce(t, a, alice, chat, 1_500, "deepseek-v4-1-flash")
	quiet := spentOnce(t, a, alice, chat, 0, "")
	if _, err := a.db.Exec(`UPDATE runs SET input_tokens = NULL, output_tokens = NULL, usage_model = NULL WHERE id = ?`, quiet); err != nil {
		t.Fatal(err)
	}
	f.fail(503)
	w := alice.get("/api/me/usage?days=7")
	if w.Code != 200 {
		t.Fatalf("usage: %d %s", w.Code, w.Body.String())
	}
	v := decodeBody[rangeAnswer](t, w)
	if v.CostsAvailable || v.Total.Estimate != nil || v.Total.Minimum {
		t.Fatalf("costs must be unavailable, not zero: %+v", v.Total)
	}
	if v.Total.Runs != 2 || v.Total.Unreported != 1 || v.Total.Input != 0 || v.Total.Output != 1500 {
		t.Fatalf("Antares tokens not shown: %+v", v.Total)
	}
	if len(v.ByModel) != 1 || v.ByModel[0].Model != "deepseek-v4-1-flash" || v.ByModel[0].Estimate != nil {
		t.Fatalf("fallback byModel: %+v", v.ByModel)
	}
	if len(v.ByChat) != 1 || v.ByChat[0].Runs != 2 || v.ByChat[0].Unreported != 1 {
		t.Fatalf("by chat: %+v", v.ByChat)
	}
	if containsAny(w.Body.String(), "gateway-error-body-secret") {
		t.Fatal("gateway error body leaked")
	}
}

func TestUsageRangeCostsSinceAndUnavailableWhenNoGateway(t *testing.T) {
	a := newApp(t) // gateway off: costs unknown, tokens still available
	alice := a.user("alice")
	chat := alice.newChat()
	spentOnce(t, a, alice, chat, 100, "deepseek-v4-1-flash")
	v := decodeBody[rangeAnswer](t, alice.get("/api/me/usage?days=7"))
	if v.CostsAvailable || v.Total.Estimate != nil || v.Total.Output != 100 {
		t.Fatalf("gateway off: %+v", v)
	}

	f := newFakeGateway(t)
	now := time.Now().UTC()
	ls := rangeDay(now.AddDate(0, 0, -2))
	f.labelledSince = &ls
	a2 := newApp(t, appOpts{gateway: f.client()})
	bob := a2.user("bobby")
	f.add(bob.profile, literouter.Row{Day: rangeDay(now), Model: "m", Calls: 1, CostUSD: 1})
	v2 := decodeBody[rangeAnswer](t, bob.get("/api/me/usage?days=7"))
	if !v2.CostsAvailable || v2.CostSince != ls {
		t.Fatalf("labelledSince later than range start: %+v", v2)
	}
}
