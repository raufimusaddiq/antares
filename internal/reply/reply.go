// Package reply serves the two same-origin endpoints Visualize uses to show web images
// and live OpenUI Query data. Both fetch a public https address through the shared
// public-address-only egress rules; neither trusts an upstream content type or forwards
// credentials or browser headers.
package reply

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/raufimusaddiq/antares/internal/publicnet"
)

const (
	fetchTimeout    = 10 * time.Second
	maxRedirects    = 3
	maxImageBytes   = 8 << 20
	maxAVIFBytes    = 4 << 20
	maxQueryBytes   = 512 << 10
	maxQueryRequest = 16 << 10
	maxImagePixels  = 40_000_000
	userAgent       = "Antares-Fetch/1.0"
)

var (
	errUnsafeURL = errors.New("reply: unsafe address")
	errTooLarge  = errors.New("reply: response too large")
	errUpstream  = errors.New("reply: upstream failed")
)

// Options configures the reply fetch service. Client is the egress client; nil selects
// the public-address-only default. SelfHosts are Antares' own hostnames, never fetched.
type Options struct {
	Client    *http.Client
	Now       func() time.Time
	SelfHosts []string
}

// Service answers the reply-image and reply-query routes.
type Service struct {
	client  *http.Client
	now     func() time.Time
	self    map[string]bool
	timeout time.Duration
}

// New builds the reply service.
func New(o Options) *Service {
	if o.Client == nil {
		o.Client = defaultClient()
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	self := make(map[string]bool)
	for _, h := range o.SelfHosts {
		h = strings.TrimSpace(h)
		if u, err := url.Parse(h); err == nil && u.Hostname() != "" {
			h = u.Hostname()
		}
		h = strings.ToLower(strings.TrimSuffix(h, "."))
		if h != "" {
			self[h] = true
		}
	}
	return &Service{client: o.Client, now: o.Now, self: self, timeout: fetchTimeout}
}

func defaultClient() *http.Client {
	d := publicnet.Dialer(5 * time.Second)
	return &http.Client{
		Timeout: fetchTimeout,
		Transport: &http.Transport{
			DialContext:            d.DialContext,
			Proxy:                  nil,
			TLSHandshakeTimeout:    5 * time.Second,
			DisableKeepAlives:      true,
			DisableCompression:     true,
			MaxResponseHeaderBytes: 64 << 10,
		},
	}
}

// Handlers returns the two guarded routes for auth to mount under Active.
func (s *Service) Handlers() map[string]http.Handler {
	return map[string]http.Handler{
		"GET /api/reply-image":  http.HandlerFunc(s.image),
		"POST /api/reply-query": http.HandlerFunc(s.query),
	}
}

func crossSite(r *http.Request) bool {
	s := r.Header.Get("Sec-Fetch-Site")
	return s != "" && s != "same-origin"
}

func (s *Service) allowedURL(raw string) (*url.URL, bool) {
	if !publicnet.FetchURL(raw) {
		return nil, false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, false
	}
	h := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if h == "" || s.self[h] {
		return nil, false
	}
	return u, true
}

func (s *Service) get(ctx context.Context, u *url.URL, limit int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, errUnsafeURL
	}
	req.Header = http.Header{"User-Agent": {userAgent}}
	c := *s.client
	c.Jar = nil
	c.Timeout = s.timeout
	c.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if len(via) > maxRedirects || next.Method != http.MethodGet {
			return errUpstream
		}
		if _, ok := s.allowedURL(next.URL.String()); !ok {
			return errUpstream
		}
		next.Header = http.Header{"User-Agent": {userAgent}}
		return nil
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, errUpstream
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errUpstream
	}
	if resp.ContentLength > limit {
		return nil, errTooLarge
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, errUpstream
	}
	if int64(len(body)) > limit {
		return nil, errTooLarge
	}
	return body, nil
}

// ---- image ----

func (s *Service) image(w http.ResponseWriter, r *http.Request) {
	if crossSite(r) {
		writeError(w, http.StatusForbidden, "FORBIDDEN", "Cross-site request refused")
		return
	}
	raw := r.URL.Query().Get("url")
	u, ok := s.allowedURL(raw)
	if !ok {
		writeError(w, http.StatusBadRequest, "IMAGE_UNAVAILABLE", "Address cannot be fetched")
		return
	}
	body, err := s.get(r.Context(), u, maxImageBytes)
	if err != nil {
		writeError(w, http.StatusBadGateway, "IMAGE_UNAVAILABLE", "Image could not be fetched")
		return
	}
	ctype, ok := sniffImage(body)
	if !ok || !saneImage(ctype, body) {
		writeError(w, http.StatusBadGateway, "IMAGE_UNAVAILABLE", "Unsupported or invalid image")
		return
	}
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Cache-Control", "private, max-age=86400")
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}

func sniffImage(b []byte) (string, bool) {
	switch {
	case len(b) >= 8 && bytes.Equal(b[:8], []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}):
		return "image/png", true
	case len(b) >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff:
		return "image/jpeg", true
	case len(b) >= 6 && (string(b[:6]) == "GIF87a" || string(b[:6]) == "GIF89a"):
		return "image/gif", true
	case len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
		return "image/webp", true
	case isAVIF(b):
		return "image/avif", true
	}
	return "", false
}

func isAVIF(b []byte) bool {
	if len(b) < 16 || string(b[4:8]) != "ftyp" {
		return false
	}
	isBrand := func(s string) bool { return s == "avif" || s == "avis" }
	if isBrand(string(b[8:12])) {
		return true
	}
	end := len(b)
	if size := int(binary.BigEndian.Uint32(b[:4])); size >= 16 && size <= len(b) {
		end = size
	}
	for off := 16; off+4 <= end; off += 4 {
		if isBrand(string(b[off : off+4])) {
			return true
		}
	}
	return false
}

func webpSize(b []byte) (int, int, bool) {
	if len(b) < 20 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WEBP" {
		return 0, 0, false
	}
	chunkSize := int64(binary.LittleEndian.Uint32(b[16:20]))
	if chunkSize > int64(len(b)-20) {
		return 0, 0, false
	}
	switch string(b[12:16]) {
	case "VP8 ":
		if chunkSize < 10 || b[23] != 0x9d || b[24] != 0x01 || b[25] != 0x2a {
			return 0, 0, false
		}
		w := int(binary.LittleEndian.Uint16(b[26:28]) & 0x3fff)
		h := int(binary.LittleEndian.Uint16(b[28:30]) & 0x3fff)
		return w, h, true
	case "VP8L":
		if chunkSize < 5 || b[20] != 0x2f {
			return 0, 0, false
		}
		bits := binary.LittleEndian.Uint32(b[21:25])
		return int(bits&0x3fff) + 1, int((bits>>14)&0x3fff) + 1, true
	case "VP8X":
		if chunkSize < 10 {
			return 0, 0, false
		}
		w := int(uint32(b[24])|uint32(b[25])<<8|uint32(b[26])<<16) + 1
		h := int(uint32(b[27])|uint32(b[28])<<8|uint32(b[29])<<16) + 1
		return w, h, true
	}
	return 0, 0, false
}

func saneImage(ctype string, b []byte) bool {
	var width, height int
	switch ctype {
	case "image/png":
		c, err := png.DecodeConfig(bytes.NewReader(b))
		if err != nil {
			return false
		}
		width, height = c.Width, c.Height
	case "image/jpeg":
		c, err := jpeg.DecodeConfig(bytes.NewReader(b))
		if err != nil {
			return false
		}
		width, height = c.Width, c.Height
	case "image/gif":
		c, err := gif.DecodeConfig(bytes.NewReader(b))
		if err != nil {
			return false
		}
		width, height = c.Width, c.Height
	case "image/webp":
		w, h, ok := webpSize(b)
		if !ok {
			return false
		}
		width, height = w, h
	case "image/avif":
		return len(b) <= maxAVIFBytes
	default:
		return true
	}
	return width > 0 && height > 0 && int64(width) <= 100000 && int64(height) <= 100000 &&
		int64(width)*int64(height) <= maxImagePixels
}

// ---- query ----

type queryRequest struct {
	Tool string          `json:"tool"`
	Args json.RawMessage `json:"args"`
}

type queryResponse struct {
	Data      json.RawMessage `json:"data"`
	FetchedAt string          `json:"fetchedAt"`
}

type queryError struct {
	status int
	code   string
	msg    string
}

type toolFunc func(context.Context, *Service, json.RawMessage) (any, *queryError)

// queryTools is the closed read-only tool table. Every tool is a GET and has no way to
// send custom headers or change upstream state.
var queryTools = map[string]toolFunc{
	"public_json": toolPublicJSON,
}

func (s *Service) query(w http.ResponseWriter, r *http.Request) {
	if crossSite(r) {
		writeError(w, http.StatusForbidden, "FORBIDDEN", "Cross-site request refused")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxQueryRequest)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var req queryRequest
	if err := dec.Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Expected a JSON query")
		return
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST", "Expected a single JSON object")
		return
	}
	tool, ok := queryTools[req.Tool]
	if !ok {
		writeError(w, http.StatusBadRequest, "UNKNOWN_TOOL", "Unknown query tool")
		return
	}
	data, qe := tool(r.Context(), s, req.Args)
	if qe != nil {
		writeError(w, qe.status, qe.code, qe.msg)
		return
	}
	writeJSON(w, http.StatusOK, data)
}

func toolPublicJSON(ctx context.Context, s *Service, args json.RawMessage) (any, *queryError) {
	var in struct {
		URL string `json:"url"`
	}
	bad := func(status int) *queryError {
		return &queryError{status: status, code: "QUERY_FAILED", msg: "Could not read public JSON"}
	}
	if len(args) == 0 {
		return nil, bad(http.StatusBadRequest)
	}
	dec := json.NewDecoder(bytes.NewReader(args))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || in.URL == "" {
		return nil, bad(http.StatusBadRequest)
	}
	u, ok := s.allowedURL(in.URL)
	if !ok {
		return nil, bad(http.StatusBadRequest)
	}
	body, err := s.get(ctx, u, maxQueryBytes)
	if err != nil {
		return nil, bad(http.StatusBadGateway)
	}
	if !json.Valid(body) {
		return nil, bad(http.StatusBadGateway)
	}
	return queryResponse{Data: json.RawMessage(body), FetchedAt: s.now().UTC().Format(time.RFC3339)}, nil
}

// ---- responses ----

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, msg string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{
		"code": code, "message": msg, "requestId": requestID(),
	}})
}

func requestID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return "req_" + hex.EncodeToString(b)
}
