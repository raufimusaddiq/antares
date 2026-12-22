package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	defaultPollInterval = 5 * time.Second
	defaultPollDeadline = 15 * time.Minute
	defaultCallTimeout  = 90 * time.Second
	maxUpstreamJSON     = 48 << 20 // base64 image response can be ~34 MiB
	maxConcurrentJobs   = 4
)

var jobIDRE = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

// KenariClient calls the upstream OpenAI-compatible Kenari image and video endpoints.
type KenariClient struct {
	base         string
	apiKey       string
	http         *http.Client
	sem          chan struct{}
	pollInterval time.Duration
	pollDeadline time.Duration
	prices       mediaPrices
}

// KenariOptions configures timeouts and transport overrides (for tests).
type KenariOptions struct {
	HTTPClient   *http.Client
	PollInterval time.Duration
	PollDeadline time.Duration
}

// NewKenariClient constructs a KenariClient after validating baseURL and apiKey.
func NewKenariClient(baseURL, apiKey string, opts KenariOptions) (*KenariClient, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return nil, errors.New("upstream base URL must be an http(s) URL without credentials")
	}
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return nil, errors.New("upstream API key is required")
	}
	client := opts.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Minute}
	}
	copied := *client
	copied.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	pi := opts.PollInterval
	if pi <= 0 {
		pi = defaultPollInterval
	}
	pd := opts.PollDeadline
	if pd <= 0 {
		pd = defaultPollDeadline
	}
	return &KenariClient{
		base:         strings.TrimRight(u.String(), "/"),
		apiKey:       key,
		http:         &copied,
		sem:          make(chan struct{}, maxConcurrentJobs),
		pollInterval: pi,
		pollDeadline: pd,
	}, nil
}

func (k *KenariClient) acquire(ctx context.Context) error {
	select {
	case k.sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return errors.New("request cancelled while waiting for media capacity")
	}
}

func (k *KenariClient) release() { <-k.sem }

func (k *KenariClient) doJSON(ctx context.Context, method, path string, body any, limit int64) (int, []byte, string, error) {
	var rd io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, "", errors.New("failed to encode request")
		}
		rd = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, k.base+path, rd)
	if err != nil {
		return 0, nil, "", errors.New("failed to build upstream request")
	}
	req.Header.Set("Authorization", "Bearer "+k.apiKey)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := k.http.Do(req)
	if err != nil {
		// Never format url.Error directly because it embeds the upstream URL.
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return 0, nil, "", errors.New("upstream media request timed out")
		}
		return 0, nil, "", errors.New("upstream media provider unreachable")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return resp.StatusCode, nil, resp.Header.Get("Content-Type"), errors.New("upstream media response truncated")
	}
	if int64(len(raw)) > limit {
		return resp.StatusCode, nil, resp.Header.Get("Content-Type"), errors.New("upstream media response exceeded size limit")
	}
	return resp.StatusCode, raw, resp.Header.Get("Content-Type"), nil
}

// GenerateImage calls Kenari POST /images/generations and returns raw image bytes.
func (k *KenariClient) GenerateImage(ctx context.Context, model, prompt, aspectRatio string) ([]byte, error) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return nil, errors.New("prompt is required")
	}
	if err := k.acquire(ctx); err != nil {
		return nil, err
	}
	defer k.release()

	callCtx, cancel := context.WithTimeout(ctx, defaultCallTimeout)
	defer cancel()

	reqBody := map[string]any{
		"model":           model,
		"prompt":          prompt,
		"size":            sizeForAspect(aspectRatio),
		"n":               1,
		"response_format": "b64_json",
	}
	status, raw, _, err := k.doJSON(callCtx, http.MethodPost, "/images/generations", reqBody, maxUpstreamJSON)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("image provider returned HTTP %d", status)
	}
	var out struct {
		Data []struct {
			B64 string `json:"b64_json"`
			URL string `json:"url"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || len(out.Data) == 0 {
		return nil, errors.New("image provider returned no image data")
	}
	b64 := strings.TrimSpace(out.Data[0].B64)
	if b64 == "" && strings.HasPrefix(out.Data[0].URL, "data:image/") {
		if _, after, ok := strings.Cut(out.Data[0].URL, ";base64,"); ok {
			b64 = strings.TrimSpace(after)
		}
	}
	if b64 == "" {
		return nil, errors.New("image provider returned empty image payload")
	}
	imgBytes, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		imgBytes, err = base64.RawStdEncoding.DecodeString(b64)
		if err != nil {
			return nil, errors.New("image provider returned invalid base64 payload")
		}
	}
	if len(imgBytes) == 0 || len(imgBytes) > MaxImageBytes {
		return nil, errors.New("generated image size out of bounds")
	}
	return imgBytes, nil
}

// GenerateVideo runs Kenari's async video generation workflow and returns clip bytes + content type.
func (k *KenariClient) GenerateVideo(ctx context.Context, model, prompt, aspectRatio, resolution string, duration *int) ([]byte, string, error) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return nil, "", errors.New("prompt is required")
	}
	if err := k.acquire(ctx); err != nil {
		return nil, "", err
	}
	defer k.release()

	aspect := normalizeVideoAspect(aspectRatio)
	res := normalizeResolution(resolution)

	durations, resolutions := k.videoLimits(ctx, model)
	body := map[string]any{
		"model":        model,
		"prompt":       prompt,
		"aspect_ratio": aspect,
	}
	if d, ok := nearestInt(durations, duration); ok {
		body["duration"] = d
	}
	if len(resolutions) > 0 {
		if containsString(resolutions, res) {
			body["resolution"] = res
		} else {
			body["resolution"] = resolutions[0]
		}
	} else if res != "" {
		body["resolution"] = res
	}

	createCtx, cancelCreate := context.WithTimeout(ctx, 60*time.Second)
	status, raw, _, err := k.doJSON(createCtx, http.MethodPost, "/videos/generations", body, 1<<20)
	cancelCreate()
	if err != nil {
		return nil, "", err
	}
	if status < 200 || status >= 300 {
		return nil, "", fmt.Errorf("video provider refused request (HTTP %d)", status)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &created); err != nil || !jobIDRE.MatchString(created.ID) {
		return nil, "", errors.New("video provider returned invalid job id")
	}

	deadline := time.Now().Add(k.pollDeadline)
	for {
		if time.Now().After(deadline) {
			return nil, "", errors.New("video generation did not finish in time")
		}
		select {
		case <-ctx.Done():
			return nil, "", errors.New("video generation cancelled")
		case <-time.After(k.pollInterval):
		}

		pollCtx, cancelPoll := context.WithTimeout(ctx, 30*time.Second)
		pStatus, pRaw, _, pErr := k.doJSON(pollCtx, http.MethodGet, "/videos/"+url.PathEscape(created.ID), nil, 1<<20)
		cancelPoll()
		if pErr != nil {
			return nil, "", pErr
		}
		if pStatus == http.StatusTooManyRequests || pStatus == http.StatusServiceUnavailable {
			continue
		}
		if pStatus < 200 || pStatus >= 300 {
			return nil, "", fmt.Errorf("video provider poll failed (HTTP %d)", pStatus)
		}
		var job struct {
			Status string `json:"status"`
			Reason string `json:"failure_reason"`
		}
		if err := json.Unmarshal(pRaw, &job); err != nil {
			return nil, "", errors.New("video provider returned unreadable job status")
		}
		switch job.Status {
		case "done":
			goto download
		case "failed", "expired":
			return nil, "", fmt.Errorf("video generation %s", job.Status)
		}
	}

download:
	dlCtx, cancelDL := context.WithTimeout(ctx, 3*time.Minute)
	defer cancelDL()
	cStatus, clip, ct, err := k.doJSON(dlCtx, http.MethodGet, "/videos/"+url.PathEscape(created.ID)+"/content", nil, MaxVideoBytes)
	if err != nil {
		return nil, "", err
	}
	if cStatus < 200 || cStatus >= 300 || len(clip) == 0 {
		return nil, "", fmt.Errorf("failed to download generated video (HTTP %d)", cStatus)
	}
	return clip, ct, nil
}

func (k *KenariClient) videoLimits(ctx context.Context, model string) (durations []int, resolutions []string) {
	lCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	status, raw, _, err := k.doJSON(lCtx, http.MethodGet, "/models", nil, 2<<20)
	if err != nil || status < 200 || status >= 300 {
		return nil, nil
	}
	var out struct {
		Data []struct {
			ID               string   `json:"id"`
			VideoDurations   []int    `json:"video_durations"`
			VideoResolutions []string `json:"video_resolutions"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return nil, nil
	}
	for _, m := range out.Data {
		if m.ID == model {
			return m.VideoDurations, m.VideoResolutions
		}
	}
	return nil, nil
}

func sizeForAspect(aspect string) string {
	switch strings.ToLower(strings.TrimSpace(aspect)) {
	case "portrait", "9:16":
		return "1024x1792"
	case "landscape", "16:9":
		return "1792x1024"
	case "4:3":
		return "1024x768"
	case "3:4":
		return "768x1024"
	default:
		return "1024x1024"
	}
}

func normalizeVideoAspect(aspect string) string {
	switch strings.ToLower(strings.TrimSpace(aspect)) {
	case "9:16", "portrait":
		return "9:16"
	case "1:1", "square":
		return "1:1"
	default:
		return "16:9"
	}
}

func normalizeResolution(res string) string {
	switch strings.ToLower(strings.TrimSpace(res)) {
	case "360p", "720p", "1080p":
		return strings.ToLower(strings.TrimSpace(res))
	default:
		return "720p"
	}
}

func nearestInt(allowed []int, want *int) (int, bool) {
	if len(allowed) == 0 {
		if want == nil {
			return 0, false
		}
		return *want, true
	}
	if want == nil {
		return allowed[0], true
	}
	best := allowed[0]
	bestDiff := int(math.Abs(float64(best - *want)))
	for _, d := range allowed[1:] {
		diff := int(math.Abs(float64(d - *want)))
		if diff < bestDiff || (diff == bestDiff && d < best) {
			best = d
			bestDiff = diff
		}
	}
	return best, true
}

func containsString(list []string, target string) bool {
	for _, v := range list {
		if v == target {
			return true
		}
	}
	return false
}
