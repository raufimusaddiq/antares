package chat

import (
	"net/http"
	"sort"
	"time"

	"github.com/raufimusaddiq/antares/internal/literouter"
	"github.com/raufimusaddiq/antares/internal/store"
)

// Usage dashboard (#151, PRD §21.7, §22): the caller's own period over the last 7, 30 or 90 UTC days. Gateway totals,
// by day and by model (with cost, tokens and cached tokens, helper calls included) come from LiteRouter; by chat comes
// from Antares' own reported tokens and carries no cost, because the gateway does not know chats. When the gateway
// cannot be read, Antares' token numbers are still shown and costs are reported unavailable. Unknown is never zero.

var usageRanges = map[string]int{"7": 7, "30": 30, "90": 90}

type usageTotals struct {
	Runs       int      `json:"runs"` // calls for gateway groups; finished replies for Antares fallback
	Calls      int      `json:"calls,omitempty"`
	Unreported int      `json:"unreported"` // Antares replies that reported no usage
	Unpriced   int      `json:"unpriced"`   // gateway calls with no known price
	Input      int64    `json:"input"`
	Output     int64    `json:"output"`
	CacheRead  int64    `json:"cacheRead"`
	Estimate   *float64 `json:"estimate"` // rupiah estimate; nil when costs are unavailable
	Minimum    bool     `json:"minimum,omitempty"`
}

type antaresTotals struct {
	Runs, Unreported     int
	Input, Output, Cache int64
}

func (t *antaresTotals) add(r store.UsageRow) {
	t.Runs += r.Runs
	if !r.Reported {
		t.Unreported += r.Runs
		return
	}
	t.Input += r.Input
	t.Output += r.Output
	t.Cache += r.CacheRead
}

func (t antaresTotals) view() usageTotals {
	return usageTotals{Runs: t.Runs, Unreported: t.Unreported, Input: t.Input, Output: t.Output, CacheRead: t.Cache}
}

type usageByModel struct {
	Model string `json:"model"`
	usageTotals
}

type usageByChat struct {
	ChatID     string `json:"chatId"` // "" for chats you deleted
	Title      string `json:"title"`
	Deleted    bool   `json:"deleted"`
	Runs       int    `json:"runs"`
	Unreported int    `json:"unreported"`
	Input      int64  `json:"input"`
	Output     int64  `json:"output"`
	CacheRead  int64  `json:"cacheRead"`
}

type usageByDay struct {
	Day string `json:"day"`
	usageTotals
}

type usageRangeView struct {
	Days           int            `json:"days"`
	Since          string         `json:"since"` // the first UTC day counted
	Currency       string         `json:"currency"`
	CostsAvailable bool           `json:"costsAvailable"`
	CostSince      string         `json:"costSince,omitempty"` // labelledSince date when later than since
	Total          usageTotals    `json:"total"`
	ByModel        []usageByModel `json:"byModel"`
	ByChat         []usageByChat  `json:"byChat"`
	ByDay          []usageByDay   `json:"byDay"` // every day in the range, oldest first, empty days included
}

func parseISODay(s string) (time.Time, bool) {
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), true
	}
	if t, err := time.Parse("2006-01-02", s); err == nil {
		return t.UTC(), true
	}
	return time.Time{}, false
}

func (s *Service) getUsageRange(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	days, ok := usageRanges[r.URL.Query().Get("days")]
	if !ok {
		apiError(w, http.StatusBadRequest, "INVALID_REQUEST", "days must be 7, 30 or 90")
		return
	}
	since := dayStart(s.now()).AddDate(0, 0, -(days - 1))
	sinceDay := since.Format("2006-01-02")
	rows, err := store.UsageRows(r.Context(), s.db, uid, since)
	if err != nil {
		internalError(w, "usage range", err)
		return
	}
	v := usageRangeView{
		Days: days, Since: sinceDay, Currency: currencyLabel,
		ByModel: []usageByModel{}, ByChat: []usageByChat{}, ByDay: make([]usageByDay, days),
	}
	for i := range v.ByDay {
		v.ByDay[i].Day = since.AddDate(0, 0, i).Format("2006-01-02")
	}
	dbDays := make([]antaresTotals, days)
	var dbTotal antaresTotals
	dbModels := map[string]*antaresTotals{}
	chats := map[string]*usageByChat{}
	for _, row := range rows {
		dbTotal.add(row)
		if i := dayIndex(since, row.Day); i >= 0 && i < days {
			dbDays[i].add(row)
		}
		if row.Reported {
			m := dbModels[row.Model]
			if m == nil {
				m = &antaresTotals{}
				dbModels[row.Model] = m
			}
			m.add(row)
		}
		c := chats[row.ChatID]
		if c == nil {
			c = &usageByChat{ChatID: row.ChatID, Title: row.Title, Deleted: row.ChatID == ""}
			chats[row.ChatID] = c
		}
		c.Runs += row.Runs
		if !row.Reported {
			c.Unreported += row.Runs
			continue
		}
		c.Input += row.Input
		c.Output += row.Output
		c.CacheRead += row.CacheRead
	}
	for _, c := range chats {
		v.ByChat = append(v.ByChat, *c)
	}
	sort.Slice(v.ByChat, func(i, j int) bool {
		a, b := v.ByChat[i], v.ByChat[j]
		if a.Input+a.Output != b.Input+b.Output {
			return a.Input+a.Output > b.Input+b.Output
		}
		return a.ChatID < b.ChatID
	})

	usage, gerr := s.tenantUsage(r.Context(), uid, since, literouter.ScreenMaxAge)
	if gerr == nil {
		v.CostsAvailable = true
		if usage.LabelledSince == nil { // nothing is counted for this person yet, so older replies are not in the totals
			v.CostSince = s.now().UTC().Format("2006-01-02")
		} else if t, ok := parseISODay(*usage.LabelledSince); ok && t.After(since) {
			v.CostSince = t.Format("2006-01-02")
		}
		var total gatewayTotals
		bydays := make([]gatewayTotals, days)
		bymodels := map[string]*gatewayTotals{}
		for _, row := range usage.Rows {
			total.add(row)
			if i := dayIndex(since, row.Day); i >= 0 && i < days {
				bydays[i].add(row)
			}
			m := bymodels[row.Model]
			if m == nil {
				m = &gatewayTotals{}
				bymodels[row.Model] = m
			}
			m.add(row)
		}
		v.Total = s.totalsOf(total)
		for i := range v.ByDay {
			v.ByDay[i].usageTotals = s.totalsOf(bydays[i])
		}
		for model, g := range bymodels {
			v.ByModel = append(v.ByModel, usageByModel{Model: model, usageTotals: s.totalsOf(*g)})
		}
		sort.Slice(v.ByModel, func(i, j int) bool {
			a, b := v.ByModel[i], v.ByModel[j]
			if a.Input+a.Output != b.Input+b.Output {
				return a.Input+a.Output > b.Input+b.Output
			}
			return a.Model < b.Model
		})
	} else {
		v.Total = dbTotal.view()
		for i := range v.ByDay {
			v.ByDay[i].usageTotals = dbDays[i].view()
		}
		for model, m := range dbModels {
			v.ByModel = append(v.ByModel, usageByModel{Model: model, usageTotals: m.view()})
		}
		sort.Slice(v.ByModel, func(i, j int) bool {
			a, b := v.ByModel[i], v.ByModel[j]
			if a.Input+a.Output != b.Input+b.Output {
				return a.Input+a.Output > b.Input+b.Output
			}
			return a.Model < b.Model
		})
	}
	writeJSON(w, http.StatusOK, v)
}

func dayIndex(since time.Time, day string) int {
	d, err := time.Parse("2006-01-02", day)
	if err != nil {
		return -1
	}
	return int(d.Sub(since).Hours() / 24)
}
