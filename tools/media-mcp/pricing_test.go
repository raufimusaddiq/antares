package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// The shape and prices of Kenari's list on 2026-12-22, plus rows that must never be chosen.
const priceFixture = `{"data":[
{"id":"veo-3.1-lite","endpoints":["videos"],"modalities":{"input":["text"]},"pricing":{"input":0,"output":0},"video_durations":[8],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]},
{"id":"muse-video-2","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[10],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":300000000,"unit":"second","variant":"720p"}]},
{"id":"gemini-omni-flash","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[3,4,5,6,7,8,9,10,11,12,13,14,15],"video_resolutions":["360p","720p","1080p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":1800000000,"unit":"second","variant":"1080p"},{"billable":"output_video","endpoint":"videos","micro_idr":1200000000,"unit":"second","variant":"720p"},{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"360p"}]},
{"id":"gpt-image-2","endpoints":["images"],"modalities":{"input":["text","image"]},"pricing_lines":[{"billable":"output_image","endpoint":"images","micro_idr":125000000,"unit":"image","variant":null}]},
{"id":"nano-banana-2-lite","endpoints":["images"],"modalities":{"input":["text"]},"pricing_lines":[{"billable":"output_image","endpoint":"images","micro_idr":150000000,"unit":"image","variant":null}]},
{"id":"edit-only","endpoints":["images","videos"],"modalities":{"input":["image"]},"pricing_lines":[{"billable":"output_image","endpoint":"images","micro_idr":1000000,"unit":"image","variant":null},{"billable":"output_video","endpoint":"videos","micro_idr":1000000,"unit":"second","variant":null}]},
{"id":"gone","endpoints":["images"],"modalities":{"input":["text"]},"sunset_at":"2026-01-01T00:00:00Z","pricing_lines":[{"billable":"output_image","endpoint":"images","micro_idr":1000000,"unit":"image","variant":null}]},
{"id":"chat:free","endpoints":["chat"],"modalities":{"input":["text"]},"pricing":{"free":true,"input":null}},
{"id":"no-lines","endpoints":["images","videos"],"modalities":{"input":["text"]},"pricing":{"input":0,"output":0}},
{"id":"bad-lines","endpoints":["images"],"modalities":{"input":["text"]},"pricing_lines":"soon"}EXTRA]}`

func TestTheCheapestListedModelIsPicked(t *testing.T) {
	calls, extra, status := 0, "", http.StatusBadGateway
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		_, _ = w.Write([]byte(strings.Replace(priceFixture, "EXTRA", extra, 1)))
	}))
	defer up.Close()
	k, err := NewKenariClient(up.URL, "k", KenariOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	refresh := func(row string) { extra, k.prices.next = row, time.Time{} }

	if _, _, err := k.cheapestImage(ctx); err != errNoList {
		t.Fatalf("no list read yet: %v", err)
	}
	status = http.StatusOK
	refresh("")
	calls = 0
	if id, cost, err := k.cheapestImage(ctx); err != nil || id != "gpt-image-2" || cost != 125_000_000 {
		t.Errorf("image = %s, %d, %v", id, cost, err)
	}
	three, ten := 3, 10
	for _, c := range []struct {
		want, id, resolution string
		duration             *int
		seconds              int
		perSecond            int64
	}{
		{"720p", "muse-video-2", "720p", nil, 10, 300_000_000},
		{"360p", "gemini-omni-flash", "360p", &three, 3, 500_000_000},
		{"720p", "muse-video-2", "720p", &ten, 10, 300_000_000},
	} {
		if v, err := k.cheapestVideo(ctx, c.want, c.duration); err != nil || v.id != c.id || v.resolution != c.resolution || v.duration != c.seconds || !v.durationKnown || v.perSecond != c.perSecond {
			t.Errorf("video at %s for %v s = %+v, %v", c.want, c.duration, v, err)
		}
	}
	if calls != 1 {
		t.Errorf("list read %d times, want 1", calls)
	}

	// The choice follows the list: a new cheaper or free model is taken, without any setting.
	refresh(`,{"id":"new-image:free","endpoints":["images"],"modalities":{"input":["text"]},"pricing":{"free":true}},{"id":"new-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[5],"video_resolutions":["480p","1080p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":900000000,"unit":"second","variant":"1080p"},{"billable":"output_video","endpoint":"videos","micro_idr":100000000,"unit":"second","variant":"480p"}]}`)
	if id, cost, err := k.cheapestImage(ctx); err != nil || id != "new-image:free" || cost != 0 {
		t.Errorf("free image = %s, %d, %v", id, cost, err)
	}
	if v, err := k.cheapestVideo(ctx, "720p", nil); err != nil || v.id != "new-video" || v.resolution != "480p" || v.duration != 5 {
		t.Errorf("cheaper video = %+v, %v", v, err)
	}
	// Asked for 1080p that model would cost Rp4500 for its 5 s clip, so muse-video-2 is cheaper.
	if v, err := k.cheapestVideo(ctx, "1080p", nil); err != nil || v.id != "muse-video-2" {
		t.Errorf("video at 1080p = %+v, %v", v, err)
	}

	status = http.StatusBadGateway
	refresh("")
	if id, _, err := k.cheapestImage(ctx); err != nil || id != "new-image:free" {
		t.Errorf("a failed refresh keeps the old list: %s, %v", id, err)
	}
}

func videoPricingClient(t *testing.T, list string) *KenariClient {
	t.Helper()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(list))
	}))
	t.Cleanup(up.Close)
	k, err := NewKenariClient(up.URL, "k", KenariOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestCheapestVideoChoosesByClipTotal(t *testing.T) {
	ctx := context.Background()
	t.Run("free model without lengths wins", func(t *testing.T) {
		k := videoPricingClient(t, `{"data":[
{"id":"a-paid","endpoints":["videos"],"modalities":{"input":["text"]},"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]},
{"id":"z-free","endpoints":["videos"],"modalities":{"input":["text"]},"pricing":{"free":true}}
]}`)
		if v, err := k.cheapestVideo(ctx, "720p", nil); err != nil || v.id != "z-free" {
			t.Fatalf("video = %+v, %v; want free model", v, err)
		}
	})
	t.Run("equal totals go by id", func(t *testing.T) {
		k := videoPricingClient(t, `{"data":[
{"id":"b-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[8],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":100000000,"unit":"second","variant":"720p"}]},
{"id":"a-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[8],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":100000000,"unit":"second","variant":"720p"}]}
]}`)
		if v, err := k.cheapestVideo(ctx, "720p", nil); err != nil || v.id != "a-video" {
			t.Fatalf("video = %+v, %v; want lower id", v, err)
		}
	})
	t.Run("without a known total lowest price per second wins", func(t *testing.T) {
		k := videoPricingClient(t, `{"data":[
{"id":"a-expensive","endpoints":["videos"],"modalities":{"input":["text"]},"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]},
{"id":"z-cheap","endpoints":["videos"],"modalities":{"input":["text"]},"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":300000000,"unit":"second","variant":"720p"}]}
]}`)
		if v, err := k.cheapestVideo(ctx, "720p", nil); err != nil || v.id != "z-cheap" || v.perSecond != 300_000_000 {
			t.Fatalf("video = %+v, %v; want lowest per second", v, err)
		}
	})
}

func TestGenerateVideoJobUsesRequestedDurationWhenUnlisted(t *testing.T) {
	var posted struct {
		Model    string `json:"model"`
		Duration *int   `json:"duration"`
	}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/models":
			_, _ = w.Write([]byte(`{"data":[{"id":"test-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`))
		case r.Method == http.MethodPost && r.URL.Path == "/videos/generations":
			_ = json.NewDecoder(r.Body).Decode(&posted)
			_, _ = w.Write([]byte(`{"id":"vid_1"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/videos/vid_1":
			_, _ = w.Write([]byte(`{"status":"done"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/videos/vid_1/content":
			_, _ = w.Write(sampleMP4)
		default:
			http.NotFound(w, r)
		}
	}))
	defer up.Close()
	k, err := NewKenariClient(up.URL, "k", KenariOptions{PollInterval: time.Millisecond, PollDeadline: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	six := 6
	var cost int64
	var known bool
	clip, _, jobID, err := k.GenerateVideoJob(context.Background(), "a cat", "16:9", "720p", &six, jobHooks{
		Reserve: func(c int64, k bool) error { cost, known = c, k; return nil },
	})
	if err != nil || jobID != "vid_1" || len(clip) != len(sampleMP4) {
		t.Fatalf("GenerateVideoJob = %d bytes, %q, %v", len(clip), jobID, err)
	}
	if posted.Duration == nil || *posted.Duration != 6 {
		t.Fatalf("posted duration = %v, want 6", posted.Duration)
	}
	if !known || cost != 6*500_000_000 {
		t.Fatalf("reserved cost = %d known=%v, want 6 s at the per-second price", cost, known)
	}
}

func TestPriceListLifetimeAndStaleAfterFailedRefresh(t *testing.T) {
	status := http.StatusOK
	calls := 0
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		_, _ = w.Write([]byte(strings.Replace(priceFixture, "EXTRA", "", 1)))
	}))
	defer up.Close()
	k, err := NewKenariClient(up.URL, "k", KenariOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if id, _, err := k.cheapestImage(ctx); err != nil || id != "gpt-image-2" {
		t.Fatalf("initial = %s, %v", id, err)
	}
	if priceTTL != 5*time.Minute || priceStale != 15*time.Minute {
		t.Fatalf("list lifetimes = %s fresh, %s stale; want 5m and 15m", priceTTL, priceStale)
	}
	if got := k.prices.next.Sub(k.prices.read); got != priceTTL {
		t.Fatalf("fresh lifetime = %s, want %s", got, priceTTL)
	}
	calls = 0
	if _, _, err := k.cheapestImage(ctx); err != nil || calls != 0 {
		t.Fatalf("fresh list reread: calls=%d err=%v", calls, err)
	}

	status = http.StatusBadGateway
	k.prices.read = time.Now().Add(-priceTTL - time.Second)
	k.prices.next = k.prices.read.Add(priceTTL)
	if id, _, err := k.cheapestImage(ctx); err != nil || id != "gpt-image-2" || calls != 1 {
		t.Fatalf("failed refresh after lifetime = %s, calls=%d, %v", id, calls, err)
	}
	if wait := time.Until(k.prices.next); wait <= 0 || wait > priceRetryAfter {
		t.Fatalf("retry pause = %s, want up to %s", wait, priceRetryAfter)
	}
	if id, _, err := k.cheapestImage(ctx); err != nil || id != "gpt-image-2" || calls != 1 {
		t.Fatalf("retry before pause = %s, calls=%d, %v", id, calls, err)
	}

	k.prices.read = time.Now().Add(-priceStale + time.Minute)
	if id, _, err := k.cheapestImage(ctx); err != nil || id != "gpt-image-2" {
		t.Fatalf("stale list under %s = %s, %v", priceStale, id, err)
	}
	k.prices.read = time.Now().Add(-priceStale - time.Second)
	if _, _, err := k.cheapestImage(ctx); err != errNoList {
		t.Fatalf("list over %s old = %v, want %v", priceStale, err, errNoList)
	}
	calls = 0
	k.prices.next = time.Time{}
	if _, _, err := k.cheapestImage(ctx); err != errNoList || calls != 1 {
		t.Fatalf("stale list retry = calls=%d err=%v", calls, err)
	}

	status = http.StatusOK
	k.prices.next = time.Time{}
	if id, _, err := k.cheapestImage(ctx); err != nil || id != "gpt-image-2" || calls != 2 {
		t.Fatalf("recovered list = %s, calls=%d, %v", id, calls, err)
	}
}

func TestClipCost(t *testing.T) {
	for _, c := range []struct {
		perSecond int64
		seconds   int
		want      int64
		known     bool
	}{{300_000_000, 10, 3_000_000_000, true}, {300_000_000, 0, 0, false}, {0, 0, 0, true}, {1 << 62, 8, 0, false}} {
		if got, known := clipCost(c.perSecond, c.seconds); got != c.want || known != c.known {
			t.Errorf("clipCost(%d, %d) = %d, %v", c.perSecond, c.seconds, got, known)
		}
	}
}

func TestFormatIDR(t *testing.T) {
	for in, want := range map[int64]string{0: "Rp 0", 125_000_000: "Rp 125", 4_000_000_000: "Rp 4.000", 175_000: "Rp 1", 1_234_567_000_000: "Rp 1.234.567"} {
		if got := formatIDR(in); got != want {
			t.Errorf("formatIDR(%d) = %q, want %q", in, got, want)
		}
	}
}
