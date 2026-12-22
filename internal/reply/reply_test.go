package reply

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"hash/crc32"
	"image"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/publicnet"
)

type testDialer struct {
	mu     sync.Mutex
	target string
	ip     net.IP
	seq    []net.IP
	dialed []string
}

func (d *testDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	d.mu.Lock()
	ip := d.ip
	if parsed := net.ParseIP(host); parsed != nil {
		ip = parsed
	}
	if len(d.seq) > 0 {
		ip = d.seq[0]
		d.seq = d.seq[1:]
	}
	d.mu.Unlock()
	if ip == nil || !publicnet.PublicIP(ip) {
		return nil, errors.New("test dialer: refusing non-public address")
	}
	d.mu.Lock()
	d.dialed = append(d.dialed, ip.String())
	d.mu.Unlock()
	var nd net.Dialer
	return nd.DialContext(ctx, "tcp", d.target)
}

func newTestService(t *testing.T, srv *httptest.Server, d *testDialer, self ...string) *Service {
	t.Helper()
	if d.target == "" {
		d.target = srv.Listener.Addr().String()
	}
	tr := &http.Transport{
		Proxy:               nil,
		DisableKeepAlives:   true,
		DisableCompression:  true,
		DialContext:         d.DialContext,
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: true},
		TLSHandshakeTimeout: 2 * time.Second,
	}
	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	svc := New(Options{Client: &http.Client{Transport: tr}, Now: func() time.Time { return now }, SelfHosts: self})
	svc.timeout = 2 * time.Second
	return svc
}

func pngBytes(t *testing.T) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func fakePNG(width, height uint32) []byte {
	var out bytes.Buffer
	out.Write([]byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a})
	chunk := func(typ string, data []byte) {
		_ = binary.Write(&out, binary.BigEndian, uint32(len(data)))
		body := append([]byte(typ), data...)
		out.Write(body)
		_ = binary.Write(&out, binary.BigEndian, crc32.ChecksumIEEE(body))
	}
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], width)
	binary.BigEndian.PutUint32(ihdr[4:8], height)
	ihdr[8], ihdr[9] = 8, 2
	chunk("IHDR", ihdr)
	chunk("IEND", nil)
	return out.Bytes()
}

func imageReq(svc *Service, rawURL string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, "https://antares.test/api/reply-image?url="+url.QueryEscape(rawURL), nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	svc.Handlers()["GET /api/reply-image"].ServeHTTP(w, r)
	return w
}

func queryReq(svc *Service, body string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "https://antares.test/api/reply-query", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	svc.Handlers()["POST /api/reply-query"].ServeHTTP(w, r)
	return w
}

func codeOf(t *testing.T, w *httptest.ResponseRecorder) string {
	t.Helper()
	var env struct {
		Error struct{ Code string } `json:"error"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &env); err != nil {
		t.Fatalf("not JSON: %d %q", w.Code, w.Body.String())
	}
	return env.Error.Code
}

func TestImageRefusesNonPublicAddressesAtValidationAndDial(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBytes(t))
	}))
	defer srv.Close()

	addrs := []string{
		"10.1.2.3", "172.16.0.9", "192.168.1.4", "127.0.0.1", "169.254.169.254",
		"100.100.100.200", "100.64.0.7", "::1", "fe80::1", "::ffff:127.0.0.1",
		"::ffff:10.0.0.1", "::ffff:100.100.100.200", "192.0.2.1",
	}
	for _, addr := range addrs {
		t.Run(addr+"-host", func(t *testing.T) {
			d := &testDialer{ip: net.ParseIP(addr)}
			svc := newTestService(t, srv, d)
			w := imageReq(svc, "https://blocked.example.test/x.png", nil)
			if w.Code == http.StatusOK || codeOf(t, w) != "IMAGE_UNAVAILABLE" {
				t.Fatalf("resolved %s accepted: %d %s", addr, w.Code, w.Body.String())
			}
			if len(d.dialed) != 0 {
				t.Fatalf("dialer reached %v", d.dialed)
			}
		})
		t.Run(addr+"-literal", func(t *testing.T) {
			d := &testDialer{ip: net.ParseIP("93.184.216.34")}
			svc := newTestService(t, srv, d)
			host := "[" + addr + "]"
			if !strings.Contains(addr, ":") {
				host = addr
			}
			w := imageReq(svc, "https://"+host+"/x.png", nil)
			if w.Code == http.StatusOK || codeOf(t, w) != "IMAGE_UNAVAILABLE" {
				t.Fatalf("literal %s accepted: %d %s", addr, w.Code, w.Body.String())
			}
			if len(d.dialed) != 0 {
				t.Fatalf("dialer reached %v", d.dialed)
			}
		})
	}
	if hits.Load() != 0 {
		t.Fatalf("upstream was reached %d times", hits.Load())
	}
}

func TestImageRefusesDNSRebindingAtDialTime(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Redirect(w, r, "https://rebind.example.test/next.png", http.StatusFound)
	}))
	defer srv.Close()
	d := &testDialer{
		ip:  net.ParseIP("93.184.216.34"),
		seq: []net.IP{net.ParseIP("93.184.216.34"), net.ParseIP("10.0.0.8")},
	}
	svc := newTestService(t, srv, d)
	w := imageReq(svc, "https://rebind.example.test/start.png", nil)
	if w.Code == http.StatusOK || codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("rebinding accepted: %d %s", w.Code, w.Body.String())
	}
	if hits.Load() != 1 {
		t.Fatalf("upstream hits = %d, want 1", hits.Load())
	}
	if len(d.dialed) != 1 || d.dialed[0] != "93.184.216.34" {
		t.Fatalf("dialed = %v", d.dialed)
	}
}

func TestImageRedirectRulesAndOwnHost(t *testing.T) {
	pic := pngBytes(t)
	var calls atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch r.URL.Path {
		case "/ok.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pic)
		case "/to-private":
			http.Redirect(w, r, "https://internal.example.test/x.png", http.StatusFound)
		case "/to-http":
			http.Redirect(w, r, "http://img.example.test/x.png", http.StatusFound)
		case "/loop3":
			http.Redirect(w, r, "/ok.png", http.StatusFound)
		case "/loop4":
			http.Redirect(w, r, "/loop4", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	baseDialer := func() *testDialer { return &testDialer{ip: net.ParseIP("93.184.216.34")} }

	svc := newTestService(t, srv, baseDialer(), "chat.example.test")
	if w := imageReq(svc, "https://chat.example.test/x.png", nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("own host: %d %s", w.Code, w.Body.String())
	}
	if w := imageReq(svc, "http://img.example.test/x.png", nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("http: %d %s", w.Code, w.Body.String())
	}
	if w := imageReq(svc, "https://user:pw@img.example.test/x.png", nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("credentials: %d %s", w.Code, w.Body.String())
	}
	if w := imageReq(svc, "https://img.example.test:8443/x.png", nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("port: %d %s", w.Code, w.Body.String())
	}
	if w := imageReq(svc, "https://img.example.test/"+strings.Repeat("a", 2048), nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("long url: %d %s", w.Code, w.Body.String())
	}
	if w := imageReq(svc, "https://img.example.test/loop4", nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("too many redirects: %d %s", w.Code, w.Body.String())
	}
	if w := imageReq(svc, "https://img.example.test/to-http", nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("redirect to http: %d %s", w.Code, w.Body.String())
	}

	d := baseDialer()
	svcPrivate := newTestService(t, srv, d)
	if w := imageReq(svcPrivate, "https://img.example.test/to-private", nil); codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("redirect to private: %d %s", w.Code, w.Body.String())
	}

	// Three redirects (here one hop to ok, plus chain check) are allowed.
	svcOK := newTestService(t, srv, baseDialer())
	if w := imageReq(svcOK, "https://img.example.test/loop3", nil); w.Code != http.StatusOK {
		t.Fatalf("allowed redirect: %d %s", w.Code, w.Body.String())
	}
}

func TestImageRejectsWrongTypesAndLimits(t *testing.T) {
	pic := pngBytes(t)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ok.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pic)
		case "/wrong":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("hello, not an image"))
		case "/svg":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"))
		case "/large":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(bytes.Repeat([]byte("A"), maxImageBytes+1))
		case "/huge.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(fakePNG(10000, 10000))
		case "/slow":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(pic[:8])
			w.(http.Flusher).Flush()
			<-r.Context().Done()
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	for _, path := range []string{"/wrong", "/svg", "/large", "/huge.png"} {
		d := &testDialer{ip: net.ParseIP("93.184.216.34")}
		svc := newTestService(t, srv, d)
		w := imageReq(svc, "https://img.example.test"+path, nil)
		if w.Code == http.StatusOK || codeOf(t, w) != "IMAGE_UNAVAILABLE" {
			t.Errorf("%s accepted: %d %s", path, w.Code, w.Body.String())
		}
	}
	d := &testDialer{ip: net.ParseIP("93.184.216.34")}
	svc := newTestService(t, srv, d)
	svc.timeout = 100 * time.Millisecond
	start := time.Now()
	w := imageReq(svc, "https://img.example.test/slow", nil)
	if w.Code == http.StatusOK || codeOf(t, w) != "IMAGE_UNAVAILABLE" {
		t.Fatalf("slow body: %d %s", w.Code, w.Body.String())
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("slow body took %v", time.Since(start))
	}
}

func TestImageServesBytesWithLockedDownHeaders(t *testing.T) {
	pic := pngBytes(t)
	var gotMethod, gotUA, gotCookie, gotReferer, gotAuth, gotForwarded string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod, gotUA = r.Method, r.Header.Get("User-Agent")
		gotCookie, gotReferer = r.Header.Get("Cookie"), r.Header.Get("Referer")
		gotAuth, gotForwarded = r.Header.Get("Authorization"), r.Header.Get("X-Forwarded-For")
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write(pic)
	}))
	defer srv.Close()
	d := &testDialer{ip: net.ParseIP("93.184.216.34")}
	svc := newTestService(t, srv, d)
	w := imageReq(svc, "https://93.184.216.34/pic", map[string]string{
		"Cookie": "s=1", "Referer": "https://antares.test/", "Authorization": "Bearer secret", "X-Forwarded-For": "1.2.3.4",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d %s", w.Code, w.Body.String())
	}
	if !bytes.Equal(w.Body.Bytes(), pic) {
		t.Fatal("body changed")
	}
	for k, want := range map[string]string{
		"Content-Type":                 "image/png",
		"X-Content-Type-Options":       "nosniff",
		"Content-Security-Policy":      "default-src 'none'; sandbox",
		"Cross-Origin-Resource-Policy": "same-origin",
		"Cache-Control":                "private, max-age=86400",
	} {
		if g := w.Header().Get(k); g != want {
			t.Errorf("%s = %q, want %q", k, g, want)
		}
	}
	if gotMethod != http.MethodGet || gotUA != userAgent {
		t.Errorf("upstream method/UA = %q %q", gotMethod, gotUA)
	}
	if gotCookie != "" || gotReferer != "" || gotAuth != "" || gotForwarded != "" {
		t.Errorf("leaked headers: cookie=%q referer=%q auth=%q fwd=%q", gotCookie, gotReferer, gotAuth, gotForwarded)
	}

	for _, site := range []string{"cross-site", "same-site"} {
		before := d.dialed
		w := imageReq(svc, "https://93.184.216.34/pic", map[string]string{"Sec-Fetch-Site": site})
		if w.Code != http.StatusForbidden || codeOf(t, w) != "FORBIDDEN" {
			t.Errorf("Sec-Fetch-Site %s: %d %s", site, w.Code, w.Body.String())
		}
		if len(d.dialed) != len(before) {
			t.Errorf("cross-site request hit upstream")
		}
	}
}

func TestQueryPublicJSONAndErrors(t *testing.T) {
	var gotMethod string
	var hits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		gotMethod = r.Method
		switch r.URL.Path {
		case "/data.json":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(`{"ok":true,"items":[1,2,3]}`))
		case "/notjson":
			_, _ = w.Write([]byte("<html>not json</html>"))
		case "/large.json":
			_, _ = w.Write([]byte(`{"pad":"` + strings.Repeat("a", maxQueryBytes) + `"}`))
		}
	}))
	defer srv.Close()
	d := &testDialer{ip: net.ParseIP("93.184.216.34")}
	svc := newTestService(t, srv, d)
	ok := queryReq(svc, `{"tool":"public_json","args":{"url":"https://93.184.216.34/data.json"}}`, nil)
	if ok.Code != http.StatusOK {
		t.Fatalf("query = %d %s", ok.Code, ok.Body.String())
	}
	var out struct {
		Data      json.RawMessage `json:"data"`
		FetchedAt string          `json:"fetchedAt"`
	}
	if err := json.Unmarshal(ok.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if !json.Valid(out.Data) || !strings.Contains(string(out.Data), `"items"`) {
		t.Fatalf("data = %s", out.Data)
	}
	if out.FetchedAt != "2026-12-22T10:00:00Z" {
		t.Fatalf("fetchedAt = %q", out.FetchedAt)
	}
	if gotMethod != http.MethodGet {
		t.Fatalf("upstream method = %q", gotMethod)
	}
	if w := queryReq(svc, `{"tool":"write_thing","args":{}}`, nil); w.Code != http.StatusBadRequest || codeOf(t, w) != "UNKNOWN_TOOL" {
		t.Fatalf("unknown tool: %d %s", w.Code, w.Body.String())
	}
	for _, raw := range []string{
		`{"tool":"public_json","args":{"url":"https://93.184.216.34/notjson"}}`,
		`{"tool":"public_json","args":{"url":"https://93.184.216.34/large.json"}}`,
		`{"tool":"public_json","args":{"url":"http://93.184.216.34/data.json"}}`,
	} {
		w := queryReq(svc, raw, nil)
		if w.Code == http.StatusOK || codeOf(t, w) != "QUERY_FAILED" {
			t.Errorf("query %s = %d %s", raw, w.Code, w.Body.String())
		}
	}
	before := hits.Load()
	if w := queryReq(svc, `{"tool":"public_json","args":{"url":"https://93.184.216.34/data.json"}}`, map[string]string{"Sec-Fetch-Site": "cross-site"}); w.Code != http.StatusForbidden || codeOf(t, w) != "FORBIDDEN" {
		t.Fatalf("cross-site query: %d %s", w.Code, w.Body.String())
	}
	if hits.Load() != before {
		t.Fatal("cross-site query reached upstream")
	}
}

func webpChunk(fourcc string, payload []byte, truncate int) []byte {
	var b bytes.Buffer
	b.WriteString("RIFF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(4+8+len(payload)))
	b.WriteString("WEBP")
	b.WriteString(fourcc)
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(payload)))
	b.Write(payload)
	out := b.Bytes()
	if truncate >= 0 && truncate < len(out) {
		return out[:truncate]
	}
	return out
}

func webpVP8(w, h uint16) []byte {
	p := make([]byte, 10)
	p[3], p[4], p[5] = 0x9d, 0x01, 0x2a
	binary.LittleEndian.PutUint16(p[6:8], w&0x3fff)
	binary.LittleEndian.PutUint16(p[8:10], h&0x3fff)
	return webpChunk("VP8 ", p, -1)
}

func webpVP8L(w, h uint32) []byte {
	p := make([]byte, 5)
	p[0] = 0x2f
	bits := (w - 1) & 0x3fff
	bits |= ((h - 1) & 0x3fff) << 14
	binary.LittleEndian.PutUint32(p[1:5], bits)
	return webpChunk("VP8L", p, -1)
}

func putU24(dst []byte, v uint32) {
	dst[0], dst[1], dst[2] = byte(v), byte(v>>8), byte(v>>16)
}

func webpVP8X(w, h uint32) []byte {
	p := make([]byte, 10)
	putU24(p[4:7], w-1)
	putU24(p[7:10], h-1)
	return webpChunk("VP8X", p, -1)
}

func TestImageWebPHeaderDimensionsAndTruncation(t *testing.T) {
	for _, tc := range []struct {
		name string
		data []byte
		ok   bool
	}{
		{"vp8 ok", webpVP8(1920, 1080), true},
		{"vp8l ok", webpVP8L(1920, 1080), true},
		{"vp8x ok", webpVP8X(1920, 1080), true},
		{"vp8 too many pixels", webpVP8(10000, 5000), false},
		{"vp8l too many pixels", webpVP8L(10000, 5000), false},
		{"vp8x too many pixels", webpVP8X(10000, 5000), false},
		{"vp8x too wide", webpVP8X(100001, 1), false},
		{"vp8 zero width", webpVP8(0, 10), false},
		{"vp8 truncated header", webpVP8(10, 10)[:29], false},
		{"vp8l truncated header", webpVP8L(10, 10)[:23], false},
		{"vp8x truncated header", webpVP8X(10, 10)[:29], false},
		{"unknown chunk", webpChunk("JUNK", make([]byte, 20), -1), false},
		{"truncated riff", []byte("RIFF\x00\x00\x00\x00WEBP"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := saneImage("image/webp", tc.data); got != tc.ok {
				t.Fatalf("saneImage(webp) = %v, want %v", got, tc.ok)
			}
		})
	}
}

func TestImageAVIFSizeLimit(t *testing.T) {
	if saneImage("image/avif", make([]byte, 4<<20+1)) {
		t.Fatal("AVIF over 4 MiB accepted")
	}
	if !saneImage("image/avif", make([]byte, 4<<20)) {
		t.Fatal("AVIF under 4 MiB refused")
	}
}
