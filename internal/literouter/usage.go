// Package literouter reads the gateway's per-tenant cost totals (GET /usage). The gateway
// serves every chat, title and summary model, so its answer is the source of spend and
// dashboard costs; Antares keeps no price table of its own.
//
// Responses are metadata only and are cached per tenant and range. The bearer key is the
// same key the model catalogue uses and never reaches a log, an error or a response.
package literouter

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/raufimusaddiq/antares/internal/config"
)

const (
	// ScreenMaxAge is how long a screen may reuse a gateway answer.
	ScreenMaxAge = 30 * time.Second
	// GateMaxAge is the longest a spending-limit gate may reuse an answer: none, so every gate fetch is fresh.
	GateMaxAge = 0
	maxBody    = 4 << 20
	fetchTime  = 5 * time.Second
	keepFor    = 5 * time.Minute
)

// ErrUnavailable means the gateway usage could not be read, or is off / too old.
var ErrUnavailable = errors.New("literouter: usage unavailable")

// Row is one gateway usage row. Numbers are validated non-negative; CostUSD is USD.
type Row struct {
	Day           string
	Tenant        string
	Model         string
	Provider      string
	Calls         int64
	InputTokens   int64
	OutputTokens  int64
	CachedTokens  int64
	CostUSD       float64
	UnpricedCalls int64
}

// Usage is the gateway's usage answer for one tenant and range.
type Usage struct {
	Currency      string
	Since         string
	Rows          []Row
	LabelledSince *string
}

type cacheKey struct {
	tenant string
	since  string
}

type cached struct {
	usage Usage
	at    time.Time
}

type flight struct {
	done  chan struct{}
	usage Usage
	err   error
}

// Client reads gateway usage. It is safe for concurrent use.
type Client struct {
	base string
	key  config.Secret
	hc   *http.Client
	now  func() time.Time

	mu       sync.Mutex
	entries  map[cacheKey]cached
	inflight map[cacheKey]*flight
}

// New returns a client for the gateway at base (for example https://host/v1) using key.
// A nil client gets a five-second timeout; redirects are always refused.
func New(base string, key config.Secret, hc *http.Client) *Client {
	if hc == nil {
		hc = &http.Client{Timeout: fetchTime}
	}
	cp := *hc
	if cp.Timeout == 0 {
		cp.Timeout = fetchTime
	}
	cp.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &Client{
		base:     strings.TrimRight(base, "/"),
		key:      key,
		hc:       &cp,
		now:      time.Now,
		entries:  map[cacheKey]cached{},
		inflight: map[cacheKey]*flight{},
	}
}

const redacted = "literouter.Client{[redacted]}"

func (*Client) String() string               { return redacted }
func (*Client) GoString() string             { return redacted }
func (*Client) Format(f fmt.State, _ rune)   { _, _ = io.WriteString(f, redacted) }
func (*Client) MarshalJSON() ([]byte, error) { return []byte(`"` + redacted + `"`), nil }
func (*Client) MarshalText() ([]byte, error) { return []byte(redacted), nil }
func (*Client) LogValue() slog.Value         { return slog.StringValue(redacted) }

// Usage reads usage for tenant from since. A cached answer younger than maxAge is reused;
// concurrent identical reads with maxAge > 0 share one request. A fresh read (maxAge 0) neither
// reuses the cache nor joins an older in-flight request, so a gate never sees costs from before it.
// Errors are never cached, and answers are always keyed by tenant and range.
func (c *Client) Usage(ctx context.Context, tenant string, since time.Time, maxAge time.Duration) (Usage, error) {
	if c == nil || c.base == "" || tenant == "" || since.IsZero() {
		return Usage{}, ErrUnavailable
	}
	s := since.UTC()
	key := cacheKey{tenant: tenant, since: s.Format(time.RFC3339)}
	now := c.now()
	c.mu.Lock()
	if maxAge > 0 {
		if e, ok := c.entries[key]; ok && now.Sub(e.at) < maxAge {
			c.mu.Unlock()
			return e.usage, nil
		}
		if f, ok := c.inflight[key]; ok {
			c.mu.Unlock()
			select {
			case <-f.done:
				return f.usage, f.err
			case <-ctx.Done():
				return Usage{}, ctx.Err()
			}
		}
	}
	var f *flight
	if maxAge > 0 {
		f = &flight{done: make(chan struct{})}
		c.inflight[key] = f
	}
	c.mu.Unlock()

	// Others may be waiting on this read, so the first caller leaving must not end it; the client's timeout still does.
	u, err := c.fetch(context.WithoutCancel(ctx), tenant, s)
	c.mu.Lock()
	if err == nil {
		c.entries[key] = cached{usage: u, at: c.now()}
	} else {
		u = Usage{}
	}
	if f != nil {
		f.usage, f.err = u, err
		if c.inflight[key] == f {
			delete(c.inflight, key)
		}
		close(f.done)
	}
	c.pruneLocked(c.now())
	c.mu.Unlock()
	return u, err
}

func (c *Client) pruneLocked(now time.Time) {
	for k, e := range c.entries {
		if now.Sub(e.at) > keepFor {
			delete(c.entries, k)
		}
	}
}

func (c *Client) fetch(ctx context.Context, tenant string, since time.Time) (Usage, error) {
	q := url.Values{}
	q.Set("since", since.Format(time.RFC3339))
	q.Set("tenant", tenant)
	q.Set("dayBoundary", "utc") // limits and the dashboard count UTC days; the gateway defaults to its local day
	u := c.base + "/usage?" + q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return Usage{}, ErrUnavailable
	}
	req.Header.Set("Accept", "application/json")
	if len(c.key) > 0 {
		req.Header.Set("Authorization", "Bearer "+string(c.key))
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return Usage{}, ErrUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Usage{}, ErrUnavailable
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	if err != nil || len(body) > maxBody {
		return Usage{}, ErrUnavailable
	}
	return decode(body, tenant)
}

// orEmpty keeps a row whose model or provider the gateway did not record: its cost still counts.
func orEmpty(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func parseISO(s string) bool {
	if s == "" {
		return false
	}
	if _, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return true
	}
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

func decode(body []byte, tenant string) (Usage, error) {
	type wireRow struct {
		Day           *string  `json:"day"`
		Tenant        *string  `json:"tenant"`
		Model         *string  `json:"model"`
		Provider      *string  `json:"provider"`
		Calls         *int64   `json:"calls"`
		InputTokens   *int64   `json:"inputTokens"`
		OutputTokens  *int64   `json:"outputTokens"`
		CachedTokens  *int64   `json:"cachedTokens"`
		CostUSD       *float64 `json:"costUsd"`
		UnpricedCalls *int64   `json:"unpricedCalls"`
	}
	var d struct {
		Currency      *string         `json:"currency"`
		Since         *string         `json:"since"`
		DayBoundary   string          `json:"dayBoundary"`
		Rows          *[]wireRow      `json:"rows"`
		LabelledSince json.RawMessage `json:"labelledSince"`
	}
	if err := json.Unmarshal(body, &d); err != nil {
		return Usage{}, ErrUnavailable
	}
	if d.Currency == nil || *d.Currency != "USD" || d.DayBoundary != "utc" || d.Since == nil || !parseISO(*d.Since) || d.Rows == nil || len(d.LabelledSince) == 0 {
		return Usage{}, ErrUnavailable
	}
	u := Usage{Currency: *d.Currency, Since: *d.Since, Rows: make([]Row, 0, len(*d.Rows))}
	if len(d.LabelledSince) > 0 && string(d.LabelledSince) != "null" {
		var ls string
		if json.Unmarshal(d.LabelledSince, &ls) != nil || !parseISO(ls) {
			return Usage{}, ErrUnavailable
		}
		u.LabelledSince = &ls
	}
	for _, r := range *d.Rows {
		if r.Day == nil || r.Tenant == nil ||
			r.Calls == nil || r.InputTokens == nil || r.OutputTokens == nil || r.CachedTokens == nil ||
			r.CostUSD == nil || r.UnpricedCalls == nil {
			return Usage{}, ErrUnavailable
		}
		if _, err := time.Parse("2006-01-02", *r.Day); err != nil {
			return Usage{}, ErrUnavailable
		}
		if *r.Tenant != tenant {
			return Usage{}, ErrUnavailable
		}
		for _, n := range []*int64{r.Calls, r.InputTokens, r.OutputTokens, r.CachedTokens, r.UnpricedCalls} {
			if *n < 0 {
				return Usage{}, ErrUnavailable
			}
		}
		if *r.CostUSD < 0 || math.IsNaN(*r.CostUSD) || math.IsInf(*r.CostUSD, 0) {
			return Usage{}, ErrUnavailable
		}
		u.Rows = append(u.Rows, Row{
			Day: *r.Day, Tenant: *r.Tenant, Model: orEmpty(r.Model), Provider: orEmpty(r.Provider),
			Calls: *r.Calls, InputTokens: *r.InputTokens, OutputTokens: *r.OutputTokens, CachedTokens: *r.CachedTokens,
			CostUSD: *r.CostUSD, UnpricedCalls: *r.UnpricedCalls,
		})
	}
	return u, nil
}
