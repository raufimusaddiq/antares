package main

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Kenari publishes media prices in /models under pricing_lines. The per-token "pricing" member is 0 for media models and
// must never be read as free: only pricing.free says that.

const (
	priceTTL        = time.Hour
	priceRetryAfter = time.Minute
	priceTimeout    = 10 * time.Second
	microPerIDR     = 1_000_000
)

type priceLine struct {
	Billable string  `json:"billable"`
	Endpoint string  `json:"endpoint"`
	MicroIDR *int64  `json:"micro_idr"`
	Unit     string  `json:"unit"`
	Variant  *string `json:"variant"`
}

// mediaPrices keeps the last price list that was read. A failed refresh keeps the old list.
type mediaPrices struct {
	mu    sync.Mutex
	lines map[string][]priceLine
	next  time.Time
}

func parsePriceLines(raw []byte) (map[string][]priceLine, bool) {
	var out struct {
		Data []struct {
			ID      string `json:"id"`
			Pricing struct {
				Free bool `json:"free"`
			} `json:"pricing"`
			Lines json.RawMessage `json:"pricing_lines"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &out) != nil || len(out.Data) == 0 {
		return nil, false
	}
	m := map[string][]priceLine{}
	for _, d := range out.Data {
		if d.Pricing.Free {
			zero := int64(0)
			m[d.ID] = []priceLine{
				{Billable: "output_image", Endpoint: "images", Unit: "image", MicroIDR: &zero},
				{Billable: "output_video", Endpoint: "videos", Unit: "second", MicroIDR: &zero},
			}
			continue
		}
		var lines []priceLine
		if len(d.Lines) == 0 || json.Unmarshal(d.Lines, &lines) != nil {
			continue // one unusable row leaves that model without a price, not the whole list
		}
		m[d.ID] = lines
	}
	return m, true
}

// priceLines holds the lock while it reads the list on purpose: a job that ran past a read in progress would see no
// price and skip the rupiah limit.
func (k *KenariClient) priceLines(ctx context.Context, model string) []priceLine {
	k.prices.mu.Lock()
	defer k.prices.mu.Unlock()
	if now := time.Now(); !now.Before(k.prices.next) {
		pctx, cancel := context.WithTimeout(ctx, priceTimeout)
		defer cancel()
		k.prices.next = now.Add(priceRetryAfter)
		if status, raw, _, err := k.doJSON(pctx, http.MethodGet, "/models", nil, 2<<20); err == nil && status == http.StatusOK {
			if m, ok := parsePriceLines(raw); ok {
				k.prices.lines, k.prices.next = m, now.Add(priceTTL)
			}
		}
	}
	return k.prices.lines[model]
}

// unitPrice finds the one price for a job. No match, or two different matches, is unknown.
func unitPrice(lines []priceLine, endpoint, billable, unit, variant string) (int64, bool) {
	var price int64
	found := false
	for _, l := range lines {
		if l.Endpoint != endpoint || l.Billable != billable || l.Unit != unit || l.MicroIDR == nil || *l.MicroIDR < 0 {
			continue
		}
		if l.Variant != nil && *l.Variant != variant {
			continue
		}
		if found && price != *l.MicroIDR {
			return 0, false
		}
		price, found = *l.MicroIDR, true
	}
	return price, found
}

// ImageCost is the list price of one image in micro-IDR; false when Kenari publishes none.
func (k *KenariClient) ImageCost(ctx context.Context, model string) (int64, bool) {
	return unitPrice(k.priceLines(ctx, model), "images", "output_image", "image", "")
}

// VideoCost is the list price of a clip of this length and resolution in micro-IDR; false when it is not known.
func (k *KenariClient) VideoCost(ctx context.Context, model, resolution string, seconds int) (int64, bool) {
	p, ok := unitPrice(k.priceLines(ctx, model), "videos", "output_video", "second", resolution)
	if !ok || seconds <= 0 || p > math.MaxInt64/int64(seconds) {
		return 0, false
	}
	return p * int64(seconds), true
}

// formatIDR writes micro-IDR as rupiah, rounded up to a whole rupiah: "Rp 4.000".
func formatIDR(micro int64) string {
	n := micro / microPerIDR
	if micro%microPerIDR > 0 {
		n++
	}
	s := strconv.FormatInt(n, 10)
	var b strings.Builder
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte('.')
		}
		b.WriteRune(c)
	}
	return "Rp " + b.String()
}
