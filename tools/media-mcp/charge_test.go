package main

import (
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

const alice, bob = "u_alice001", "u_bob00001"

func spent(t *testing.T, s *Store, slug string) tenantUsage {
	t.Helper()
	u, err := s.readUsage(slug)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestReserveChargeLimits(t *testing.T) {
	t.Setenv("MEDIA_MCP_DAILY_IDR", "5000")
	dir := t.TempDir()
	s, err := NewStore(dir, "", "")
	if err != nil {
		t.Fatal(err)
	}
	const video, image = 4_000_000_000, 125_000_000
	v, err := s.ReserveCharge(alice, "video", video, true)
	if err != nil {
		t.Fatal(err)
	}
	// A job still waiting for the provider already holds its amount.
	if _, err := s.ReserveCharge(alice, "image", 1_100_000_000, true); err == nil || !strings.Contains(err.Error(), "Rp 5.000") {
		t.Fatalf("over the limit while another job is pending: %v", err)
	}
	if _, err := s.ReserveCharge(bob, "video", video, true); err != nil {
		t.Fatalf("another tenant is not affected: %v", err)
	}
	v.Accept()
	v.Accept()
	v.Release()
	if u := spent(t, s, alice); u.Videos != 1 || u.SpentMicroIDR != video {
		t.Fatalf("after accept: %+v", u)
	}
	i, err := s.ReserveCharge(alice, "image", image, true)
	if err != nil {
		t.Fatal(err)
	}
	i.Release() // refused by the provider: nothing is counted or held
	if len(s.pending) != 1 {
		t.Fatalf("pending = %v, want bob's only", s.pending)
	}
	if u := spent(t, s, alice); u.Images != 0 || u.SpentMicroIDR != video {
		t.Fatalf("after release: %+v", u)
	}
	if _, err := s.ReserveCharge(alice, "video", 0, false); err != nil {
		t.Fatalf("an unknown price is left to the count limit: %v", err)
	}
	reloaded, err := NewStore(dir, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := reloaded.ReserveCharge(alice, "video", video, true); err == nil {
		t.Fatal("the amount spent must survive a restart")
	}
	v.Refund()
	v.Refund()
	if u := spent(t, s, alice); u.Videos != 0 || u.SpentMicroIDR != 0 {
		t.Fatalf("after refund: %+v", u)
	}
}

func TestSpendLimitStopsTheJobBeforeTheProvider(t *testing.T) {
	t.Setenv("MEDIA_MCP_DAILY_IDR", "5000")
	var posts atomic.Int32
	var failure atomic.Value
	failure.Store("")
	mux := http.NewServeMux()
	mux.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"data":[{"id":"veo-3.1-lite","video_durations":[8],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`))
	})
	mux.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_1", "status": "rendering"})
	})
	mux.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		if code := failure.Load().(string); code != "" {
			writeJSON(w, http.StatusOK, map[string]any{"status": "failed", "failure_code": code, "failure_reason": "Kapasitas sedang penuh, coba lagi."})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
	})
	mux.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"))
	})
	h := newHarnessWithOptions(t, mux, KenariOptions{})
	tok, err := MintTenantToken(testTokenSecret, alice)
	if err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"prompt": "a cat"}

	for code, want := range map[string]string{"no_capacity": reasonRateLimited, "content_policy": reasonContentPolicy, "unsupported_input": reasonBadRequest, "timeout": reasonTimedOut, "upstream_error": reasonProviderError, "new_code": reasonUnknown} {
		failure.Store(code)
		text, isErr, _ := callTool(t, h.ts.URL, tok, "video_generate", args)
		if !isErr || text != errorForReason(want).msg {
			t.Fatalf("failure_code %s: %q", code, text)
		}
		if u := spent(t, h.store, alice); u.Videos != 0 || u.SpentMicroIDR != 0 {
			t.Fatalf("a failed render is refunded: %+v", u)
		}
	}

	failure.Store("")
	text, isErr, _ := callTool(t, h.ts.URL, tok, "video_generate", args)
	if isErr || !strings.Contains(text, "\nEstimated cost: Rp 4.000.") {
		t.Fatalf("first video: %q", text)
	}
	before := posts.Load()
	text, isErr, _ = callTool(t, h.ts.URL, tok, "video_generate", args)
	if !isErr || !strings.Contains(text, "Rp 5.000") || posts.Load() != before {
		t.Fatalf("second video: err=%v posts=%d->%d %q", isErr, before, posts.Load(), text)
	}
}

// A video whose cost cannot be worked out is never sent: not when the price list cannot be read, the model is missing
// or has no pricing lines, or the list has a price but no length for the clip. A length the caller gives is then used and priced.
func TestVideoWithUnknownCostIsNotStarted(t *testing.T) {
	t.Setenv("MEDIA_MCP_DAILY_IDR", "5000")
	var posts atomic.Int32
	var lastBody atomic.Value
	list := func(w http.ResponseWriter) {}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) { list(w) })
	mux.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		raw, _ := io.ReadAll(r.Body)
		lastBody.Store(string(raw))
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": map[string]any{"message": "stop here"}})
	})
	tok, err := MintTenantToken(testTokenSecret, alice)
	if err != nil {
		t.Fatal(err)
	}
	const noLengths = `{"data":[{"id":"veo-3.1-lite","video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`
	for _, c := range []struct {
		name  string
		list  func(http.ResponseWriter)
		args  map[string]any
		want  string
		posts int32
	}{
		{"list unreadable", func(w http.ResponseWriter) { w.WriteHeader(http.StatusBadGateway) }, map[string]any{"prompt": "a cat"}, "prices can't be read", 0},
		{"model missing from list", func(w http.ResponseWriter) {
			_, _ = w.Write([]byte(`{"data":[{"id":"other-model","pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`))
		}, map[string]any{"prompt": "a cat"}, "can't be worked out", 0},
		{"model without pricing lines", func(w http.ResponseWriter) {
			_, _ = w.Write([]byte(`{"data":[{"id":"veo-3.1-lite","video_resolutions":["720p"]}]}`))
		}, map[string]any{"prompt": "a cat"}, "can't be worked out", 0},
		{"no length anywhere", func(w http.ResponseWriter) { _, _ = w.Write([]byte(noLengths)) }, map[string]any{"prompt": "a cat"}, "can't be worked out", 0},
		{"over the limit by the given length", func(w http.ResponseWriter) { _, _ = w.Write([]byte(noLengths)) }, map[string]any{"prompt": "a cat", "duration": 12}, "Rp 5.000", 0},
		{"given length is used", func(w http.ResponseWriter) { _, _ = w.Write([]byte(noLengths)) }, map[string]any{"prompt": "a cat", "duration": 6}, "", 1},
	} {
		posts.Store(0)
		list = c.list
		h := newHarnessWithOptions(t, mux, KenariOptions{})
		text, isErr, _ := callTool(t, h.ts.URL, tok, "video_generate", c.args)
		if !isErr || !strings.Contains(text, c.want) || posts.Load() != c.posts {
			t.Errorf("%s: err=%v posts=%d %q", c.name, isErr, posts.Load(), text)
		}
		if u := spent(t, h.store, alice); u.Videos != 0 || u.SpentMicroIDR != 0 {
			t.Errorf("%s: counted %+v", c.name, u)
		}
	}
	if b, _ := lastBody.Load().(string); !strings.Contains(b, `"duration":6`) {
		t.Errorf("body = %s", b)
	}
}

// With no settings there is no daily limit, and an unreadable price list does not stop a video.
func TestNoDailyLimitsByDefault(t *testing.T) {
	for _, k := range []string{"MEDIA_MCP_DAILY_IMAGES", "MEDIA_MCP_DAILY_VIDEOS", "MEDIA_MCP_DAILY_IDR"} {
		t.Setenv(k, "")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusBadGateway) })
	mux.HandleFunc("POST /videos/generations", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"id": "vid_1"})
	})
	mux.HandleFunc("GET /videos/{id}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "done"})
	})
	mux.HandleFunc("GET /videos/{id}/content", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(sampleMP4)
	})
	h := newHarnessWithOptions(t, mux, KenariOptions{})
	tok, err := MintTenantToken(testTokenSecret, alice)
	if err != nil {
		t.Fatal(err)
	}
	for i := range 5 {
		if text, isErr, _ := callTool(t, h.ts.URL, tok, "video_generate", map[string]any{"prompt": "a cat"}); isErr {
			t.Fatalf("video %d: %q", i+1, text)
		}
	}
	if u := spent(t, h.store, alice); u.Videos != 5 {
		t.Fatalf("still counted: %+v", u)
	}
	if err := h.store.writeUsage(alice, tenantUsage{Day: utcDay(), Images: 5000, Videos: 5000, SpentMicroIDR: 1 << 50}); err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"image", "video"} {
		if err := h.store.CheckDailyLimit(alice, kind); err != nil {
			t.Errorf("%s: %v", kind, err)
		}
		if _, err := h.store.ReserveCharge(alice, kind, 27_000_000_000, true); err != nil {
			t.Errorf("%s charge: %v", kind, err)
		}
	}
}
