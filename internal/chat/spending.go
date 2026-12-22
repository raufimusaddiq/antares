package chat

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"time"

	"github.com/raufimusaddiq/antares/internal/literouter"
	"github.com/raufimusaddiq/antares/internal/store"
)

// Spending limits (PRD §21.7, UXP-009, CTX-005, UXP-ACC-011, issue #152). Beside the token limit, a user may set a daily
// and a monthly soft warning and a daily hard limit, in whole rupiah. Spend is LiteRouter's gateway total for the
// user's tenant slug, converted to a rupiah estimate in one place; calls with no known price make it a minimum. A soft
// limit only warns. The hard limit is a run admission gate: its cost is fetched before the admission transaction and
// compared with the limit read inside it. If that cost cannot be read the hard limit fails closed (SPENDING_UNKNOWN);
// users without a hard limit never touch the gateway.

const (
	maxSpendingIDR     = 1e12
	defaultIDRPerUSD   = 18000
	spendingUnknownMsg = "Your spending can't be checked right now, so your daily limit can't be applied. Try again in a moment, or remove the limit."
	currencyLabel      = "IDR"
)

// ErrSpendingUnknown means a daily hard limit is set but today's cost could not be read.
var ErrSpendingUnknown = errors.New("chat: spending cannot be checked")

type windowSpend struct {
	Spent        *float64 `json:"spent"` // rupiah estimate; nil when the gateway could not be read
	UnpricedRuns int      `json:"unpricedRuns"`
	Minimum      bool     `json:"minimum,omitempty"`
}

type spendingView struct {
	Currency       string      `json:"currency"`
	CostsAvailable bool        `json:"costsAvailable"`
	Day            windowSpend `json:"day"`   // the current UTC day
	Month          windowSpend `json:"month"` // the current UTC month
	DailySoft      *float64    `json:"dailySoft"`
	MonthlySoft    *float64    `json:"monthlySoft"`
	DailyHard      *float64    `json:"dailyHard"`
	// Warnings are the soft limits reached ("daily", "monthly"); they never block. HardReached blocks new messages.
	Warnings    []string `json:"warnings"`
	HardReached bool     `json:"hardReached"`
}

func dayStart(t time.Time) time.Time {
	u := t.UTC()
	return time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC)
}

func monthStart(t time.Time) time.Time {
	u := t.UTC()
	return time.Date(u.Year(), u.Month(), 1, 0, 0, 0, 0, time.UTC)
}

// toRupiah converts a gateway USD cost to a rupiah estimate. It is the only conversion.
func (s *Service) toRupiah(usd float64) float64 { return usd * s.idrPerUSD }

func (s *Service) tenantUsage(ctx context.Context, uid string, since time.Time, maxAge time.Duration) (literouter.Usage, error) {
	if s.gateway == nil {
		return literouter.Usage{}, literouter.ErrUnavailable
	}
	slug, err := store.TenantProfile(ctx, s.db, uid)
	if err != nil {
		return literouter.Usage{}, err
	}
	if slug == "" {
		return literouter.Usage{}, literouter.ErrUnavailable
	}
	return s.gateway.Usage(ctx, slug, since, maxAge)
}

type gatewayTotals struct {
	calls, unpriced       int64
	input, output, cached int64
	costUSD               float64
}

func (g *gatewayTotals) add(r literouter.Row) {
	g.calls += r.Calls
	g.unpriced += r.UnpricedCalls
	g.input += r.InputTokens
	g.output += r.OutputTokens
	g.cached += r.CachedTokens
	g.costUSD += r.CostUSD
}

func (s *Service) totalsOf(g gatewayTotals) usageTotals {
	est := s.toRupiah(g.costUSD)
	return usageTotals{
		Runs: int(g.calls), Calls: int(g.calls), Unpriced: int(g.unpriced),
		Input: g.input, Output: g.output, CacheRead: g.cached,
		Estimate: &est, Minimum: g.unpriced > 0,
	}
}

func sumWindowRows(u literouter.Usage, fromDay string) gatewayTotals {
	var g gatewayTotals
	for _, r := range u.Rows {
		if r.Day >= fromDay {
			g.add(r)
		}
	}
	return g
}

func (s *Service) windowFromUsage(u literouter.Usage, fromDay string) windowSpend {
	g := sumWindowRows(u, fromDay)
	est := s.toRupiah(g.costUSD)
	return windowSpend{Spent: &est, UnpricedRuns: int(g.unpriced), Minimum: g.unpriced > 0}
}

// spending reads the user's own limits and gateway costs for the screen. A gateway failure is reported as unknown
// costs, not an error, so the limits can still be read and changed.
func (s *Service) spending(ctx context.Context, uid string) (spendingView, error) {
	lim, err := store.GetSpendingLimits(ctx, s.db, uid)
	if err != nil {
		return spendingView{}, err
	}
	now := s.now()
	v := spendingView{Currency: currencyLabel, Warnings: []string{}}
	month := monthStart(now)
	usage, gerr := s.tenantUsage(ctx, uid, month, literouter.ScreenMaxAge)
	if gerr == nil {
		v.CostsAvailable = true
		monthDay := month.Format("2006-01-02")
		dayDay := dayStart(now).Format("2006-01-02")
		v.Month = s.windowFromUsage(usage, monthDay)
		v.Day = s.windowFromUsage(usage, dayDay)
	}
	set := func(f float64) *float64 {
		if f > 0 {
			return &f
		}
		return nil
	}
	v.DailySoft, v.MonthlySoft, v.DailyHard = set(lim.DailySoft), set(lim.MonthlySoft), set(lim.DailyHard)
	if v.CostsAvailable {
		reached := func(w windowSpend, limit float64) bool { return limit > 0 && w.Spent != nil && *w.Spent >= limit }
		if reached(v.Day, lim.DailySoft) {
			v.Warnings = append(v.Warnings, "daily")
		}
		if reached(v.Month, lim.MonthlySoft) {
			v.Warnings = append(v.Warnings, "monthly")
		}
		v.HardReached = reached(v.Day, lim.DailyHard)
	}
	return v, nil
}

// daySpend reads today's gateway cost for uid, converted to rupiah.
func (s *Service) daySpend(ctx context.Context, uid string, now time.Time) (float64, error) {
	today := dayStart(now)
	u, err := s.tenantUsage(ctx, uid, today, literouter.GateMaxAge)
	if err != nil {
		return 0, err
	}
	g := sumWindowRows(u, today.Format("2006-01-02"))
	return s.toRupiah(g.costUSD), nil
}

// HardLimitReached reports whether the user's spend today is at or over their daily hard limit. The blog's AI check asks it
// before starting a run, so a check is refused under the same rule as a message. A user without a daily hard limit never
// asks the gateway. A hard limit whose cost cannot be read returns ErrSpendingUnknown; the caller maps that fail-closed.
func (s *Service) HardLimitReached(ctx context.Context, uid string) (bool, error) {
	lim, err := store.GetSpendingLimits(ctx, s.db, uid)
	if err != nil {
		return false, err
	}
	if lim.DailyHard <= 0 {
		return false, nil
	}
	spent, err := s.daySpend(ctx, uid, s.now())
	if err != nil {
		if errors.Is(err, literouter.ErrUnavailable) {
			return false, ErrSpendingUnknown
		}
		return false, err
	}
	return spent >= lim.DailyHard, nil
}

// errSpendLimit is the hard-limit gate's refusal, decided inside the admission transaction.
var errSpendLimit = errors.New("chat: daily hard spending limit reached")

// hardLimitRefusal is the hard-limit gate for a user-started model call outside admit.
func (s *Service) hardLimitRefusal(ctx context.Context, uid string) error {
	reached, err := s.HardLimitReached(ctx, uid)
	if err != nil {
		return err
	}
	if reached {
		return errSpendLimit
	}
	return nil
}

// writeHardLimit answers a hard-limit refusal with the same 403 codes and messages chat and blog use.
func writeHardLimit(w http.ResponseWriter, err error) bool {
	switch {
	case errors.Is(err, ErrSpendingUnknown):
		apiError(w, http.StatusForbidden, "SPENDING_UNKNOWN", spendingUnknownMsg)
	case errors.Is(err, errSpendLimit):
		apiError(w, http.StatusForbidden, "BUDGET_REACHED", "You have reached the daily spending limit you set; raise or remove it to continue")
	default:
		return false
	}
	return true
}

// prepareHardLimitGate fetches the gateway cost before the admission transaction. The returned gate reads the limits
// inside the transaction and applies the fetched value to the current daily hard limit.
func (s *Service) prepareHardLimitGate(ctx context.Context, uid string) (func(context.Context, store.Querier) error, error) {
	lim, err := store.GetSpendingLimits(ctx, s.db, uid)
	if err != nil {
		return nil, err
	}
	var fetched float64
	fetchErr := ErrSpendingUnknown
	if lim.DailyHard > 0 {
		spend, ferr := s.daySpend(ctx, uid, s.now())
		if ferr == nil {
			fetched, fetchErr = spend, nil
		} else if !errors.Is(ferr, literouter.ErrUnavailable) {
			fetchErr = ferr
		}
	}
	return func(ctx context.Context, q store.Querier) error {
		l, err := store.GetSpendingLimits(ctx, q, uid)
		if err != nil {
			return err
		}
		if l.DailyHard <= 0 {
			return nil
		}
		if fetchErr != nil {
			return fetchErr
		}
		if fetched >= l.DailyHard {
			return errSpendLimit
		}
		return nil
	}, nil
}

func (s *Service) getSpending(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	v, err := s.spending(r.Context(), uid)
	if err != nil {
		internalError(w, "spending", err)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

// putSpending replaces the caller's own three limits. Each member must be present: null clears it, a whole positive
// rupiah amount up to 10^12 sets it (whole, so the form shows and resends exactly what is stored); anything else is refused and nothing changes. Repeating a request is harmless.
func (s *Service) putSpending(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	var in struct {
		DailySoft   json.RawMessage `json:"dailySoft"`
		MonthlySoft json.RawMessage `json:"monthlySoft"`
		DailyHard   json.RawMessage `json:"dailyHard"`
	}
	if !decode(w, r, &in) {
		return
	}
	var l store.SpendingLimits
	for _, f := range []struct {
		raw json.RawMessage
		dst *float64
	}{{in.DailySoft, &l.DailySoft}, {in.MonthlySoft, &l.MonthlySoft}, {in.DailyHard, &l.DailyHard}} {
		if len(f.raw) == 0 {
			apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "dailySoft, monthlySoft and dailyHard are required: a positive amount, or null for none")
			return
		}
		if string(f.raw) == "null" {
			continue
		}
		var n float64
		if json.Unmarshal(f.raw, &n) != nil || math.IsNaN(n) || n <= 0 || n > maxSpendingIDR || n != math.Trunc(n) {
			apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "A limit must be null (none) or a whole positive rupiah amount up to 1,000,000,000,000")
			return
		}
		*f.dst = n
	}
	if err := store.SetSpendingLimits(r.Context(), s.db, uid, l, s.now()); err != nil {
		internalError(w, "set spending limits", err)
		return
	}
	s.getSpending(w, r)
}
