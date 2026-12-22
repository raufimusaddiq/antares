package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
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
	s, err := NewStore(dir)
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
	reloaded, err := NewStore(dir)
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
		_, _ = w.Write([]byte(`{"data":[{"id":"test-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[8],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`))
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
	if isErr || !strings.Contains(text, "\nModel: test-video. Estimated cost: Rp 4.000.") {
		t.Fatalf("first video: %q", text)
	}
	before := posts.Load()
	text, isErr, _ = callTool(t, h.ts.URL, tok, "video_generate", args)
	if !isErr || !strings.Contains(text, "Rp 5.000") || posts.Load() != before {
		t.Fatalf("second video: err=%v posts=%d->%d %q", isErr, before, posts.Load(), text)
	}
}

// A video whose cost cannot be worked out is never sent: not when the price list cannot be read, and not when the list
// has a price but no length for the clip. A length the caller gives is then used and priced.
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
	const noLengths = `{"data":[{"id":"test-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`
	const noPrices = `{"data":[{"id":"test-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_resolutions":["720p"]}]}`
	for _, c := range []struct {
		name  string
		list  func(http.ResponseWriter)
		args  map[string]any
		want  string
		posts int32
	}{
		{"list unreadable", func(w http.ResponseWriter) { w.WriteHeader(http.StatusBadGateway) }, map[string]any{"prompt": "a cat"}, "can't be read right now", 0},
		{"no priced video model", func(w http.ResponseWriter) { _, _ = w.Write([]byte(noPrices)) }, map[string]any{"prompt": "a cat"}, "lists no model with a price", 0},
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

// With no settings there is no daily limit.
func TestNoDailyLimitsByDefault(t *testing.T) {
	for _, k := range []string{"MEDIA_MCP_DAILY_IMAGES", "MEDIA_MCP_DAILY_VIDEOS", "MEDIA_MCP_DAILY_IDR"} {
		t.Setenv(k, "")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(testModelList)) })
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

func TestVideoResultStatesClipLengthUsedForPricing(t *testing.T) {
	const models = `{"data":[{"id":"muse-video-2","endpoints":["videos"],"modalities":{"input":["text"]},"video_durations":[10],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":300000000,"unit":"second","variant":"720p"}]}]}`
	const noLengths = `{"data":[{"id":"test-video","endpoints":["videos"],"modalities":{"input":["text"]},"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`
	for _, c := range []struct {
		name, list, want, forbid string
		args                     map[string]any
	}{
		{"nearest listed clip length", models, "\nClip length: 10s.\nModel: muse-video-2. Estimated cost: Rp 3.000.", "", map[string]any{"prompt": "a cat", "duration": 5}},
		{"unknown length is silent", noLengths, "\nModel: test-video. Estimated cost: unknown.", "Clip length", map[string]any{"prompt": "a cat"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			mux := http.NewServeMux()
			mux.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(c.list)) })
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
			text, isErr, _ := callTool(t, h.ts.URL, tok, "video_generate", c.args)
			if isErr || !strings.HasPrefix(text, "Generated video: MEDIA:/u_alice001/") || !strings.Contains(text, c.want) || (c.forbid != "" && strings.Contains(text, c.forbid)) {
				t.Fatalf("result = %q", text)
			}
		})
	}
}

func TestUnclearCreationOutcomeCounts(t *testing.T) {
	const imageCost = int64(125_000_000)
	const videoCost = int64(4_000_000_000)
	const models = `{"data":[{"id":"agnes-image-2-5-flash:free","modalities":{"input":["text"]},"pricing_lines":[{"billable":"output_image","endpoint":"images","micro_idr":125000000,"unit":"image","variant":null}]},{"id":"veo-3.1-lite","modalities":{"input":["text"]},"video_durations":[8],"video_resolutions":["720p"],"pricing_lines":[{"billable":"output_video","endpoint":"videos","micro_idr":500000000,"unit":"second","variant":"720p"}]}]}`
	outcomes := []struct {
		name    string
		mode    string
		status  int
		counted bool
		want    string
	}{
		{"timeout_after_request", "timeout", 0, true, "timed out"},
		{"connection_closed", "close", 0, true, "provider error"},
		{"gateway_timeout_504", "status", 504, true, "timed out"},
		{"bad_gateway_502", "status", 502, true, "provider error"},
		{"body_cut_after_200", "truncated", 0, true, "provider error"},
		{"bad_request_400", "status", 400, false, "bad request"},
		{"rate_limited_429", "status", 429, false, "rate limited or busy"},
		{"server_error_500", "status", 500, false, "provider error"},
		{"unavailable_503", "status", 503, false, "rate limited or busy"},
		{"connection_refused", "refused", 0, false, "provider error"},
	}
	for _, kind := range []string{"image", "video"} {
		for _, oc := range outcomes {
			t.Run(kind+"/"+oc.name, func(t *testing.T) {
				t.Setenv("MEDIA_MCP_DAILY_IMAGES", "1")
				t.Setenv("MEDIA_MCP_DAILY_VIDEOS", "1")
				t.Setenv("MEDIA_MCP_DAILY_IDR", "5000")
				var posts atomic.Int32
				unblock := make(chan struct{})
				defer close(unblock)
				mux := http.NewServeMux()
				mux.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) {
					_, _ = w.Write([]byte(models))
				})
				path := "/images/generations"
				if kind == "video" {
					path = "/videos/generations"
				}
				mux.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
					posts.Add(1)
					switch oc.mode {
					case "timeout":
						<-unblock
					case "close":
						if hj, ok := w.(http.Hijacker); ok {
							if conn, _, err := hj.Hijack(); err == nil {
								_ = conn.Close()
								return
							}
						}
						w.WriteHeader(http.StatusBadGateway)
					case "status":
						w.WriteHeader(oc.status)
						_, _ = w.Write([]byte(`{"error":{"message":"test"}}`))
					case "truncated":
						w.Header().Set("Content-Length", "100")
						w.WriteHeader(http.StatusOK)
						_, _ = w.Write([]byte("{"))
						if f, ok := w.(http.Flusher); ok {
							f.Flush()
						}
					}
				})
				var h *harness
				if oc.mode == "refused" {
					dead := httptest.NewServer(http.NotFoundHandler())
					base := dead.URL
					dead.Close()
					dir := t.TempDir()
					store, err := NewStore(dir)
					if err != nil {
						t.Fatal(err)
					}
					kenari, err := NewKenariClient(base, testUpstreamKey, KenariOptions{})
					if err != nil {
						t.Fatal(err)
					}
					srv := NewServer(testTokenSecret, testInternalToken, store, kenari, "testrev")
					ts := httptest.NewServer(srv)
					t.Cleanup(ts.Close)
					h = &harness{srv: srv, store: store, dataDir: dir, ts: ts}
					if cached, ok := parseMediaModels([]byte(models)); ok {
						h.srv.mcp.kenari.prices.models = cached
						h.srv.mcp.kenari.prices.read = time.Now()
						h.srv.mcp.kenari.prices.next = time.Now().Add(time.Hour)
					}
				} else {
					opts := KenariOptions{}
					if oc.mode == "timeout" {
						opts.CallTimeout = 150 * time.Millisecond
					}
					h = newHarnessWithOptions(t, mux, opts)
				}
				tok, err := MintTenantToken(testTokenSecret, alice)
				if err != nil {
					t.Fatal(err)
				}
				tool := kind + "_generate"
				text, isErr, raw := callTool(t, h.ts.URL, tok, tool, map[string]any{"prompt": "a cat"})
				if !isErr || strings.HasPrefix(text, "Generated") {
					t.Fatalf("want failure, got isErr=%v text=%q raw=%s", isErr, text, raw)
				}
				if !strings.Contains(strings.ToLower(text), oc.want) {
					t.Fatalf("message=%q want %q", text, oc.want)
				}
				wantPosts := int32(1)
				if oc.mode == "refused" {
					wantPosts = 0
				}
				if posts.Load() != wantPosts {
					t.Fatalf("posts=%d want %d", posts.Load(), wantPosts)
				}
				wantCount, wantSpent := 0, int64(0)
				if oc.counted {
					wantCount = 1
					if kind == "image" {
						wantSpent = imageCost
					} else {
						wantSpent = videoCost
					}
				}
				u := spent(t, h.store, alice)
				gotCount := u.Images
				if kind == "video" {
					gotCount = u.Videos
				}
				if gotCount != wantCount || u.SpentMicroIDR != wantSpent {
					t.Fatalf("usage=%+v want count=%d spent=%d", u, wantCount, wantSpent)
				}
				if oc.counted {
					text, isErr, _ = callTool(t, h.ts.URL, tok, tool, map[string]any{"prompt": "second"})
					if !isErr || !strings.Contains(strings.ToLower(text), "daily "+kind+" generation limit") {
						t.Fatalf("second request: isErr=%v text=%q", isErr, text)
					}
					if posts.Load() != wantPosts {
						t.Fatalf("second request reached provider: posts=%d", posts.Load())
					}
				}
			})
		}
	}

	// A TLS certificate failure and a context cancelled before the call never obtained a connection, so nothing counts.
	for _, kind := range []string{"image", "video"} {
		t.Run(kind+"/untrusted_tls_cert", func(t *testing.T) {
			var posts, accepted atomic.Int32
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				posts.Add(1)
				w.WriteHeader(http.StatusOK)
			}))
			defer srv.Close()
			k, err := NewKenariClient(srv.URL, testUpstreamKey, KenariOptions{})
			if err != nil {
				t.Fatal(err)
			}
			hooks := jobHooks{Accepted: func() { accepted.Add(1) }}
			var callErr error
			if kind == "image" {
				_, _, callErr = k.GenerateImageJob(context.Background(), "a cat", "1:1", hooks)
			} else {
				_, _, _, callErr = k.GenerateVideoJob(context.Background(), "a cat", "16:9", "720p", nil, hooks)
			}
			var u unclearCreate
			if callErr == nil || errors.As(callErr, &u) || accepted.Load() != 0 || posts.Load() != 0 {
				t.Fatalf("err=%v unclear=%v accepted=%d posts=%d", callErr, errors.As(callErr, &u), accepted.Load(), posts.Load())
			}
		})
		t.Run(kind+"/cancelled_before_call", func(t *testing.T) {
			var posts, accepted atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				posts.Add(1)
				w.WriteHeader(http.StatusOK)
			}))
			defer srv.Close()
			k, err := NewKenariClient(srv.URL, testUpstreamKey, KenariOptions{})
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			hooks := jobHooks{Accepted: func() { accepted.Add(1) }}
			var callErr error
			if kind == "image" {
				_, _, callErr = k.GenerateImageJob(ctx, "a cat", "1:1", hooks)
			} else {
				_, _, _, callErr = k.GenerateVideoJob(ctx, "a cat", "16:9", "720p", nil, hooks)
			}
			var u unclearCreate
			if callErr == nil || errors.As(callErr, &u) || accepted.Load() != 0 || posts.Load() != 0 {
				t.Fatalf("err=%v unclear=%v accepted=%d posts=%d", callErr, errors.As(callErr, &u), accepted.Load(), posts.Load())
			}
		})
	}
}
