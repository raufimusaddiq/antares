package main

import (
	"context"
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
{"id":"gemini-omni-flash","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[3,15],"video_resolutions":["360p","720p","1080p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":1800000000,"unit":"second","variant":"1080p"},{"billable":"output_video","endpoint":"videos","micro_idr":1200000000,"unit":"second","variant":"720p"},{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"360p"}]},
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
	for _, want := range []string{"360p", "720p", "1080p"} {
		if v, err := k.cheapestVideo(ctx, want); err != nil || v.id != "muse-video-2" || v.resolution != "720p" || v.perSecond != 300_000_000 {
			t.Errorf("video at %s = %+v, %v", want, v, err)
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
	if v, err := k.cheapestVideo(ctx, "720p"); err != nil || v.id != "new-video" || v.resolution != "480p" {
		t.Errorf("cheaper video = %+v, %v", v, err)
	}
	// Asked for 1080p that model would cost 900 a second, so the cheapest is another one.
	if v, err := k.cheapestVideo(ctx, "1080p"); err != nil || v.id != "muse-video-2" {
		t.Errorf("video at 1080p = %+v, %v", v, err)
	}

	status = http.StatusBadGateway
	refresh("")
	if id, _, err := k.cheapestImage(ctx); err != nil || id != "new-image:free" {
		t.Errorf("a failed refresh keeps the old list: %s, %v", id, err)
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
