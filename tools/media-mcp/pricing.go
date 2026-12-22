package main

import (
	"context"
	"encoding/json"
	"maps"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Kenari publishes media prices in /models under pricing_lines. The per-token "pricing" member is 0 for media models and
// must never be read as free: only pricing.free says that.

const (
	priceTTL        = 5 * time.Minute
	priceStale      = 15 * time.Minute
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
	usable      bool // takes a text prompt and is not past its sunset
}

// mediaPrices keeps the last list that was read, so a job's length and price come from the same answer. A list is fresh
// for priceTTL; after that a failed refresh keeps it until it is priceStale old.
type mediaPrices struct {
	mu     sync.Mutex
	models map[string]mediaModel // nil until a list was read
	read   time.Time
	next   time.Time
}

func parseMediaModels(raw []byte) (map[string]mediaModel, bool) {
	var out struct {
		Data []struct {
			ID      string `json:"id"`
			Pricing struct {
				Free bool `json:"free"`
			} `json:"pricing"`
			Endpoints  []string `json:"endpoints"`
			Modalities struct {
				Input []string `json:"input"`
			} `json:"modalities"`
			SunsetAt    json.RawMessage `json:"sunset_at"`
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
		row := mediaModel{durations: d.Durations, resolutions: d.Resolutions,
			usable: slices.Contains(d.Modalities.Input, "text") && !pastSunset(d.SunsetAt, time.Now())}
		if d.Pricing.Free {
			zero := int64(0)
			// Free says nothing about what the model makes: only its endpoints do. A free chat model is not a free image model.
			if slices.Contains(d.Endpoints, "images") {
				row.lines = append(row.lines, priceLine{Billable: "output_image", Endpoint: "images", Unit: "image", MicroIDR: &zero})
			}
			if slices.Contains(d.Endpoints, "videos") {
				row.lines = append(row.lines, priceLine{Billable: "output_video", Endpoint: "videos", Unit: "second", MicroIDR: &zero})
			}
		} else if len(d.Lines) > 0 && json.Unmarshal(d.Lines, &row.lines) != nil {
			row.lines = nil // one unusable row leaves that model without a price, not the whole list
		}
		m[d.ID] = row
	}
	return m, true
}

// mediaModels returns the list, or nil while none could be read yet. It holds the lock while it reads the list on purpose: a job that ran past a read in progress would see no
// price and skip the rupiah limit.
func (k *KenariClient) mediaModels(ctx context.Context) map[string]mediaModel {
	k.prices.mu.Lock()
	defer k.prices.mu.Unlock()
	now := time.Now()
	if !now.Before(k.prices.next) {
		pctx, cancel := context.WithTimeout(ctx, priceTimeout)
		defer cancel()
		k.prices.next = now.Add(priceRetryAfter)
		if status, raw, _, err := k.doJSON(pctx, http.MethodGet, "/models", nil, 2<<20); err == nil && status == http.StatusOK {
			if list, ok := parseMediaModels(raw); ok {
				k.prices.models, k.prices.read, k.prices.next = list, now, now.Add(priceTTL)
			}
		}
	}
	if k.prices.models == nil || !now.Before(k.prices.read.Add(priceStale)) {
		return nil
	}
	return k.prices.models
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

// The model is never configured: every image job and every video clip takes the model with the lowest listed price at
// that moment. Equal prices go by model id, so the choice is stable. A model without a readable price is never chosen.

var (
	errNoList   = &mediaError{code: reasonProviderError, msg: "Kenari's model list can't be read right now, so nothing was started or charged. Try again in a minute."}
	errNoPriced = &mediaError{code: reasonProviderError, msg: "Kenari lists no model with a price for this right now, so nothing was started or charged."}
)

// cheapest runs price over the usable models in id order and returns the one with the lowest price.
func (k *KenariClient) cheapest(ctx context.Context, price func(mediaModel) (int64, bool)) (string, mediaModel, int64, error) {
	models := k.mediaModels(ctx)
	if models == nil {
		return "", mediaModel{}, 0, errNoList
	}
	best, low := "", int64(0)
	for _, id := range slices.Sorted(maps.Keys(models)) {
		if p, ok := price(models[id]); ok && models[id].usable && (best == "" || p < low) {
			best, low = id, p
		}
	}
	if best == "" {
		return "", mediaModel{}, 0, errNoPriced
	}
	return best, models[best], low, nil
}

// cheapestImage is the cheapest image model and its price per image in micro-IDR.
func (k *KenariClient) cheapestImage(ctx context.Context) (string, int64, error) {
	id, _, p, err := k.cheapest(ctx, func(m mediaModel) (int64, bool) {
		return unitPrice(m.lines, "images", "output_image", "image", "")
	})
	return id, p, err
}

type videoPick struct {
	id, resolution string
	durations      []int
	duration       int
	durationKnown  bool
	perSecond      int64 // micro-IDR
}

// cheapestVideo is the video model whose clip would cost least for this request, at the resolution it would make and the
// duration it would be sent. Equal totals go by model id. A model whose total cost cannot be known is chosen only when
// no model has one, ranked by price per second.
func (k *KenariClient) cheapestVideo(ctx context.Context, want string, duration *int) (videoPick, error) {
	models := k.mediaModels(ctx)
	if models == nil {
		return videoPick{}, errNoList
	}
	var best, fallback videoPick
	var low, lowPer int64
	knownTotal, anyPrice := false, false
	for _, id := range slices.Sorted(maps.Keys(models)) {
		m := models[id]
		if !m.usable {
			continue
		}
		tier, per, ok := m.videoTier(want)
		if !ok {
			continue
		}
		seconds, lengthKnown := nearestInt(m.durations, duration)
		total, costKnown := clipCost(per, seconds)
		pick := videoPick{id: id, resolution: tier, durations: m.durations, duration: seconds, durationKnown: lengthKnown, perSecond: per}
		if costKnown && (!knownTotal || total < low) {
			best, low, knownTotal = pick, total, true
		}
		if !anyPrice || per < lowPer {
			fallback, lowPer, anyPrice = pick, per, true
		}
	}
	if knownTotal {
		return best, nil
	}
	if !anyPrice {
		return videoPick{}, errNoPriced
	}
	return fallback, nil
}

// videoTier is the resolution the model would make when asked for want, with its price per second: want itself when the
// model offers it at a known price, else its cheapest one.
func (m mediaModel) videoTier(want string) (tier string, perSecond int64, ok bool) {
	offered := m.resolutions
	if len(offered) == 0 {
		offered = []string{want}
	}
	for _, res := range offered {
		p, known := unitPrice(m.lines, "videos", "output_video", "second", res)
		if !known {
			continue
		}
		if res == want {
			return res, p, true
		}
		if !ok || p < perSecond {
			tier, perSecond, ok = res, p, true
		}
	}
	return tier, perSecond, ok
}

// clipCost is the price of a clip in micro-IDR; false when its length is not known.
func clipCost(perSecond int64, seconds int) (int64, bool) {
	if perSecond == 0 {
		return 0, true
	}
	if seconds <= 0 || perSecond > math.MaxInt64/int64(seconds) {
		return 0, false
	}
	return perSecond * int64(seconds), true
}

// pastSunset reads sunset_at: null or absent is none, a string is RFC3339, a number is Unix seconds. Anything else counts
// as past, so a model that may be gone is not chosen.
func pastSunset(raw json.RawMessage, now time.Time) bool {
	if len(raw) == 0 || string(raw) == "null" {
		return false
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		t, err := time.Parse(time.RFC3339, s)
		return err != nil || !t.After(now)
	}
	var n int64
	return json.Unmarshal(raw, &n) != nil || !time.Unix(n, 0).After(now)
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
