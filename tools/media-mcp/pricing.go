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

// mediaModel is what one /models row says about a model's prices and the clips it can make.
type mediaModel struct {
	lines       []priceLine
	durations   []int
	resolutions []string
}

// mediaPrices keeps the last list that was read, so a job's length and price come from the same answer. A failed refresh
// keeps the old list.
type mediaPrices struct {
	mu     sync.Mutex
	models map[string]mediaModel // nil until a list was read
	next   time.Time
}

func parseMediaModels(raw []byte) (map[string]mediaModel, bool) {
	var out struct {
		Data []struct {
			ID      string `json:"id"`
			Pricing struct {
				Free bool `json:"free"`
			} `json:"pricing"`
			Lines       json.RawMessage `json:"pricing_lines"`
			Durations   []int           `json:"video_durations"`
			Resolutions []string        `json:"video_resolutions"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &out) != nil || len(out.Data) == 0 {
		return nil, false
	}
	m := map[string]mediaModel{}
	for _, d := range out.Data {
		row := mediaModel{durations: d.Durations, resolutions: d.Resolutions}
		if d.Pricing.Free {
			zero := int64(0)
			row.lines = []priceLine{
				{Billable: "output_image", Endpoint: "images", Unit: "image", MicroIDR: &zero},
				{Billable: "output_video", Endpoint: "videos", Unit: "second", MicroIDR: &zero},
			}
		} else if len(d.Lines) > 0 && json.Unmarshal(d.Lines, &row.lines) != nil {
			row.lines = nil // one unusable row leaves that model without a price, not the whole list
		}
		m[d.ID] = row
	}
	return m, true
}

// mediaModel looks a model up; read is false while no list could be read yet. It holds the lock while it reads the list on purpose: a job that ran past a read in progress would see no
// price and skip the rupiah limit.
func (k *KenariClient) mediaModel(ctx context.Context, model string) (m mediaModel, read bool) {
	k.prices.mu.Lock()
	defer k.prices.mu.Unlock()
	if now := time.Now(); !now.Before(k.prices.next) {
		pctx, cancel := context.WithTimeout(ctx, priceTimeout)
		defer cancel()
		k.prices.next = now.Add(priceRetryAfter)
		if status, raw, _, err := k.doJSON(pctx, http.MethodGet, "/models", nil, 2<<20); err == nil && status == http.StatusOK {
			if list, ok := parseMediaModels(raw); ok {
				k.prices.models, k.prices.next = list, now.Add(priceTTL)
			}
		}
	}
	return k.prices.models[model], k.prices.models != nil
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
	m, _ := k.mediaModel(ctx, model)
	return unitPrice(m.lines, "images", "output_image", "image", "")
}

// videoCost is the list price of a clip of this length and resolution in micro-IDR; false when it is not known.
func (m mediaModel) videoCost(resolution string, seconds int) (int64, bool) {
	p, ok := unitPrice(m.lines, "videos", "output_video", "second", resolution)
	if ok && p == 0 {
		return 0, true
	}
	if !ok || seconds <= 0 || p > math.MaxInt64/int64(seconds) {
		return 0, false
	}
	return p * int64(seconds), true
}

// pricesVideo says whether Kenari publishes any video price for the model.
func (m mediaModel) pricesVideo() bool {
	for _, l := range m.lines {
		if l.Endpoint == "videos" && l.Billable == "output_video" {
			return true
		}
	}
	return false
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
