package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

const priceFixture = `{"data":[
{"id":"veo-3.1-lite","pricing":{"input":0,"output":0},"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]},
{"id":"gemini-omni-flash","pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":1800000000,"unit":"second","variant":"1080p"},{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"360p"}]},
{"id":"gpt-image-2","pricing_lines":[{"billable":"output_image","endpoint":"images","micro_idr":125000000,"unit":"image","variant":null}]},
{"id":"gift:free","pricing":{"free":true,"input":null}},
{"id":"no-lines","pricing":{"input":0,"output":0}},
{"id":"bad-lines","pricing_lines":"soon"}]}`

func TestMediaCosts(t *testing.T) {
	calls, fail := 0, false
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if fail {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write([]byte(priceFixture))
	}))
	defer up.Close()
	k, err := NewKenariClient(up.URL, "k", KenariOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	video := func(model, res string, secs int, want int64, known bool) {
		t.Helper()
		m, _ := k.mediaModel(ctx, model)
		if got, ok := m.videoCost(res, secs); got != want || ok != known {
			t.Errorf("VideoCost(%s, %s, %d) = %d, %v; want %d, %v", model, res, secs, got, ok, want, known)
		}
	}
	video("veo-3.1-lite", "720p", 8, 4_000_000_000, true)
	video("veo-3.1-lite", "1080p", 8, 0, false)
	video("veo-3.1-lite", "720p", 0, 0, false)
	video("gemini-omni-flash", "1080p", 15, 27_000_000_000, true)
	video("no-lines", "720p", 8, 0, false)
	video("bad-lines", "720p", 8, 0, false)
	video("missing", "720p", 8, 0, false)
	if got, ok := k.ImageCost(ctx, "gpt-image-2"); got != 125_000_000 || !ok {
		t.Errorf("ImageCost = %d, %v", got, ok)
	}
	if got, ok := k.ImageCost(ctx, "gift:free"); got != 0 || !ok {
		t.Errorf("free model = %d, %v", got, ok)
	}
	if _, ok := k.ImageCost(ctx, "no-lines"); ok {
		t.Error("a model without pricing_lines must be unknown, not free")
	}
	if calls != 1 {
		t.Errorf("price list read %d times, want 1", calls)
	}
	fail = true
	k.prices.next = k.prices.next.Add(-2 * priceTTL)
	video("veo-3.1-lite", "720p", 8, 4_000_000_000, true) // a failed refresh keeps the old list
	if calls != 2 {
		t.Errorf("price list read %d times, want 2", calls)
	}
}

func TestFormatIDR(t *testing.T) {
	for in, want := range map[int64]string{0: "Rp 0", 125_000_000: "Rp 125", 4_000_000_000: "Rp 4.000", 175_000: "Rp 1", 1_234_567_000_000: "Rp 1.234.567"} {
		if got := formatIDR(in); got != want {
			t.Errorf("formatIDR(%d) = %q, want %q", in, got, want)
		}
	}
}
