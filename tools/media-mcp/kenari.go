package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
)

const (
	defaultPollInterval = 5 * time.Second
	defaultPollDeadline = 15 * time.Minute
	defaultCallTimeout  = 280 * time.Second
	defaultHTTPTimeout  = 5 * time.Minute
	defaultRetryBackoff = 20 * time.Millisecond
	maxRetryBackoff     = 100 * time.Millisecond
	maxConsecutiveRetry = 5
	maxUpstreamJSON     = 48 << 20 // base64 image response can be ~34 MiB
	maxConcurrentJobs   = 4
)

// Fixed result codes and plain user-facing reasons. Raw upstream text, URLs,
// keys and prompts never reach tool errors or logs.
const (
	reasonOK               = "ok"
	reasonContentPolicy    = "content_policy"
	reasonNoCredit         = "no_credit"
	reasonRateLimited      = "rate_limited"
	reasonBadRequest       = "bad_request"
	reasonModelUnavailable = "model_unavailable"
	reasonTimedOut         = "timed_out"
	reasonProviderError    = "provider_error"
	reasonUnknown          = "unknown"
	reasonCanceled         = "canceled"
	reasonSlotBusy         = "slot_busy"
	reasonDailyLimit       = "daily_limit"
	reasonSpendLimit       = "spend_limit"
	reasonStorageError     = "storage_error"
)

var jobIDRE = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

type mediaError struct {
	code string
	msg  string
}

func (e *mediaError) Error() string { return e.msg }

func errorForReason(code string) *mediaError {
	msg := "The media provider reported a provider error."
	switch code {
	case reasonContentPolicy:
		msg = "The media provider refused this request due to content policy."
	case reasonNoCredit:
		msg = "The media provider has no credit remaining."
	case reasonRateLimited:
		msg = "The media provider is rate limited or busy. Try again shortly."
	case reasonBadRequest:
		msg = "The media provider rejected this as a bad request."
	case reasonModelUnavailable:
		msg = "The media model is unavailable."
	case reasonTimedOut:
		msg = "The media provider timed out."
	case reasonUnknown:
		msg = "The media provider failed for an unknown reason."
	case reasonCanceled:
		msg = "The media request was cancelled."
	}
	return &mediaError{code: code, msg: msg}
}

func mediaResultCode(err error) string {
	if err == nil {
		return reasonOK
	}
	var me *mediaError
	if errors.As(err, &me) {
		return me.code
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return reasonTimedOut
	}
	if errors.Is(err, context.Canceled) {
		return reasonCanceled
	}
	return reasonProviderError
}

func userMessage(err error) string {
	var me *mediaError
	if errors.As(err, &me) {
		return me.msg
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return errorForReason(reasonTimedOut).msg
	}
	if errors.Is(err, context.Canceled) {
		return errorForReason(reasonCanceled).msg
	}
	return errorForReason(reasonProviderError).msg
}

func asMediaError(err error) *mediaError {
	var me *mediaError
	if errors.As(err, &me) {
		return me
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return errorForReason(reasonTimedOut)
	}
	if errors.Is(err, context.Canceled) {
		return errorForReason(reasonCanceled)
	}
	return errorForReason(reasonProviderError)
}

func upstreamTokens(raw []byte) string {
	var v map[string]any
	if json.Unmarshal(raw, &v) != nil {
		return ""
	}
	var b strings.Builder
	add := func(x any) {
		if t, ok := x.(string); ok {
			b.WriteString(strings.ToLower(t))
			b.WriteByte(' ')
		}
	}
	add(v["code"])
	add(v["type"])
	add(v["message"])
	switch e := v["error"].(type) {
	case map[string]any:
		add(e["code"])
		add(e["type"])
		add(e["message"])
	case string:
		add(e)
	}
	return b.String()
}

func reasonFromText(text string) string {
	t := strings.ToLower(text)
	has := func(subs ...string) bool {
		for _, s := range subs {
			if strings.Contains(t, s) {
				return true
			}
		}
		return false
	}
	switch {
	case has("content_policy", "content policy", "content-filter", "content_filter", "safety", "moderation", "nsfw", "prohibited", "policy violation", "violates"):
		return reasonContentPolicy
	case has("insufficient_quota", "insufficient quota", "no_credit", "no credit", "credit", "billing", "payment", "quota"):
		return reasonNoCredit
	case has("rate_limit", "rate limit", "too_many_requests", "too many requests", "overloaded", "overload", "busy", "capacity", "throttl"):
		return reasonRateLimited
	case has("model_not_found", "model not found", "model_unavailable", "model unavailable", "model does not exist", "unknown model", "unsupported model", "invalid model"):
		return reasonModelUnavailable
	case has("timeout", "timed out", "timed_out", "deadline"):
		return reasonTimedOut
	case has("invalid_request", "invalid request", "bad_request", "bad request", "validation", "invalid argument", "invalid_argument"):
		return reasonBadRequest
	case has("server_error", "internal_error", "api_error", "provider_error"):
		return reasonProviderError
	}
	return ""
}

func classifyUpstream(status int, raw []byte) *mediaError {
	code := reasonFromText(upstreamTokens(raw))
	switch status {
	case http.StatusPaymentRequired:
		return errorForReason(reasonNoCredit)
	case http.StatusTooManyRequests, http.StatusServiceUnavailable:
		if code == reasonContentPolicy {
			return errorForReason(code)
		}
		return errorForReason(reasonRateLimited)
	case http.StatusUnauthorized, http.StatusForbidden:
		if code == reasonContentPolicy {
			return errorForReason(code)
		}
		if code != "" {
			return errorForReason(code)
		}
		return errorForReason(reasonProviderError)
	}
	if code != "" {
		return errorForReason(code)
	}
	switch {
	case status == http.StatusRequestTimeout || status == http.StatusGatewayTimeout:
		return errorForReason(reasonTimedOut)
	case status == http.StatusNotFound:
		return errorForReason(reasonModelUnavailable)
	case status == http.StatusBadRequest || status == http.StatusRequestEntityTooLarge || status == http.StatusUnsupportedMediaType || status == http.StatusUnprocessableEntity:
		return errorForReason(reasonBadRequest)
	case status >= 500:
		return errorForReason(reasonProviderError)
	default:
		return errorForReason(reasonUnknown)
	}
}

// classifyJobFailure reads the documented failure_code first; failure_reason is free text, usually Indonesian.
func classifyJobFailure(status, failureCode, reason string) *mediaError {
	switch failureCode {
	case "content_policy":
		return errorForReason(reasonContentPolicy)
	case "unsupported_input":
		return errorForReason(reasonBadRequest)
	case "no_capacity":
		return errorForReason(reasonRateLimited)
	case "timeout":
		return errorForReason(reasonTimedOut)
	case "upstream_error":
		return errorForReason(reasonProviderError)
	}
	if r := reasonFromText(reason); r != "" {
		return errorForReason(r)
	}
	if strings.EqualFold(strings.TrimSpace(status), "expired") {
		return errorForReason(reasonTimedOut)
	}
	return errorForReason(reasonUnknown)
}

func retryableStatus(status int) bool {
	return status == http.StatusTooManyRequests || status == http.StatusInternalServerError ||
		status == http.StatusBadGateway || status == http.StatusServiceUnavailable || status == http.StatusGatewayTimeout
}

// KenariClient calls the upstream OpenAI-compatible Kenari image and video endpoints.
type KenariClient struct {
	base         string
	apiKey       string
	http         *http.Client
	sem          chan struct{}
	pollInterval time.Duration
	pollDeadline time.Duration
	callTimeout  time.Duration
	retryBackoff time.Duration
	prices       mediaPrices
}

// KenariOptions configures timeouts and transport overrides (for tests).
type KenariOptions struct {
	HTTPClient   *http.Client
	PollInterval time.Duration
	PollDeadline time.Duration
	CallTimeout  time.Duration
	RetryBackoff time.Duration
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
		client = &http.Client{Timeout: defaultHTTPTimeout}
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
	ct := opts.CallTimeout
	if ct <= 0 {
		ct = defaultCallTimeout
	}
	rb := opts.RetryBackoff
	if rb <= 0 {
		rb = defaultRetryBackoff
	}
	return &KenariClient{
		base:         strings.TrimRight(u.String(), "/"),
		apiKey:       key,
		http:         &copied,
		sem:          make(chan struct{}, maxConcurrentJobs),
		pollInterval: pi,
		pollDeadline: pd,
		callTimeout:  ct,
		retryBackoff: rb,
	}, nil
}

// CallTimeout is the whole-call deadline used by handlers.
func (k *KenariClient) CallTimeout() time.Duration { return k.callTimeout }

func (k *KenariClient) acquire(ctx context.Context) error {
	select {
	case k.sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return errorForReason(reasonTimedOut)
		}
		return errorForReason(reasonCanceled)
	}
}

const videoLateMsg = "The video was not ready in time. The provider may still finish and charge for it."

// endedEarly says why a finished context stopped the job: cancelled by the caller, or out of time.
func endedEarly(ctx context.Context, lateMsg string) *mediaError {
	if errors.Is(ctx.Err(), context.Canceled) {
		return errorForReason(reasonCanceled)
	}
	if lateMsg == "" {
		return errorForReason(reasonTimedOut)
	}
	return &mediaError{code: reasonTimedOut, msg: lateMsg}
}

func (k *KenariClient) release() { <-k.sem }

func (k *KenariClient) sleep(ctx context.Context, attempt int) error {
	d := k.retryBackoff * time.Duration(attempt)
	if d > maxRetryBackoff {
		d = maxRetryBackoff
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return endedEarly(ctx, "")
	case <-t.C:
		return nil
	}
}

func (k *KenariClient) doJSON(ctx context.Context, method, path string, body any, limit int64) (int, []byte, string, error) {
	var gotConn atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { gotConn.Store(true) },
	})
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
		var me *mediaError
		var ne interface{ Timeout() bool }
		switch {
		case errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
			me = errorForReason(reasonTimedOut)
		case errors.Is(ctx.Err(), context.Canceled):
			me = errorForReason(reasonCanceled)
		default:
			me = errorForReason(reasonProviderError)
		}
		if !gotConn.Load() {
			return 0, nil, "", me
		}
		return 0, nil, "", unclearCreate{me}
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return resp.StatusCode, nil, resp.Header.Get("Content-Type"), errorForReason(reasonTimedOut)
		}
		if errors.Is(ctx.Err(), context.Canceled) {
			return resp.StatusCode, nil, resp.Header.Get("Content-Type"), errorForReason(reasonCanceled)
		}
		return resp.StatusCode, nil, resp.Header.Get("Content-Type"), errorForReason(reasonProviderError)
	}
	if int64(len(raw)) > limit {
		return resp.StatusCode, nil, resp.Header.Get("Content-Type"), errorForReason(reasonProviderError)
	}
	return resp.StatusCode, raw, resp.Header.Get("Content-Type"), nil
}

// unclearCreate marks a creation transport failure after the request may have reached the provider.
type unclearCreate struct{ err error }

func (e unclearCreate) Error() string { return e.err.Error() }
func (e unclearCreate) Unwrap() error { return e.err }

// createOutcomeCounts reports whether a create response was accepted or may have been.
func createOutcomeCounts(status int, err error) bool {
	if status >= 200 && status < 300 {
		return true
	}
	switch status {
	case http.StatusRequestTimeout, http.StatusBadGateway, http.StatusGatewayTimeout, 520, 521, 522, 523, 524:
		return true
	}
	if status != 0 {
		return false
	}
	var u unclearCreate
	return errors.As(err, &u)
}

// jobHooks tie a job to the tenant's limits. Any of them may be nil.
type jobHooks struct {
	MustPrice bool                               // a rupiah limit is set, so a video whose cost is unknown must not start
	Reserve   func(cost int64, known bool) error // before the provider is called; an error stops the job
	Accepted  func()                             // the provider took the job
	Refunded  func()                             // the provider reported a failure it does not charge for
}

func (h jobHooks) reserve(cost int64, known bool) error {
	if h.Reserve == nil {
		return nil
	}
	return h.Reserve(cost, known)
}

func (h jobHooks) accepted() {
	if h.Accepted != nil {
		h.Accepted()
	}
}

func (h jobHooks) refunded() {
	if h.Refunded != nil {
		h.Refunded()
	}
}

// GenerateImage calls Kenari POST /images/generations and returns raw image bytes.
func (k *KenariClient) GenerateImage(ctx context.Context, model, prompt, aspectRatio string) ([]byte, error) {
	data, _, err := k.GenerateImageJob(ctx, model, prompt, aspectRatio, jobHooks{})
	return data, err
}

// GenerateImageJob generates an image and reports its price and acceptance through hooks.
// Creation is never retried after it reaches the provider.
func (k *KenariClient) GenerateImageJob(ctx context.Context, model, prompt, aspectRatio string, hooks jobHooks) ([]byte, string, error) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return nil, "", &mediaError{code: reasonBadRequest, msg: "Prompt is required."}
	}
	callCtx, cancel := context.WithTimeout(ctx, k.callTimeout)
	defer cancel()
	if err := k.acquire(callCtx); err != nil {
		return nil, "", err
	}
	defer k.release()

	if err := hooks.reserve(k.ImageCost(callCtx, model)); err != nil {
		return nil, "", err
	}
	reqBody := map[string]any{
		"model":           model,
		"prompt":          prompt,
		"size":            sizeForAspect(aspectRatio),
		"n":               1,
		"response_format": "b64_json",
	}
	status, raw, _, err := k.doJSON(callCtx, http.MethodPost, "/images/generations", reqBody, maxUpstreamJSON)
	if createOutcomeCounts(status, err) {
		hooks.accepted()
	}
	if err != nil {
		return nil, "", err
	}
	if status < 200 || status >= 300 {
		return nil, "", classifyUpstream(status, raw)
	}
	var out struct {
		Data []struct {
			B64 string `json:"b64_json"`
			URL string `json:"url"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || len(out.Data) == 0 {
		return nil, "", &mediaError{code: reasonProviderError, msg: "The media provider returned no image data."}
	}
	b64 := strings.TrimSpace(out.Data[0].B64)
	if b64 == "" && strings.HasPrefix(out.Data[0].URL, "data:image/") {
		if _, after, ok := strings.Cut(out.Data[0].URL, ";base64,"); ok {
			b64 = strings.TrimSpace(after)
		}
	}
	if b64 == "" {
		return nil, "", &mediaError{code: reasonProviderError, msg: "The media provider returned an empty image."}
	}
	imgBytes, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		imgBytes, err = base64.RawStdEncoding.DecodeString(b64)
		if err != nil {
			return nil, "", &mediaError{code: reasonProviderError, msg: "The media provider returned an invalid image."}
		}
	}
	if len(imgBytes) == 0 || len(imgBytes) > MaxImageBytes {
		return nil, "", &mediaError{code: reasonProviderError, msg: "The generated image size was out of bounds."}
	}
	return imgBytes, "", nil
}

// GenerateVideo runs Kenari's async video generation workflow and returns clip bytes + content type.
func (k *KenariClient) GenerateVideo(ctx context.Context, model, prompt, aspectRatio, resolution string, duration *int) ([]byte, string, error) {
	data, ct, _, err := k.GenerateVideoJob(ctx, model, prompt, aspectRatio, resolution, duration, jobHooks{})
	return data, ct, err
}

// GenerateVideoJob runs Kenari's async video workflow, returning the provider job id.
// Creation is never retried; polling and download retry transient failures up to five times.
func (k *KenariClient) GenerateVideoJob(ctx context.Context, model, prompt, aspectRatio, resolution string, duration *int, hooks jobHooks) ([]byte, string, string, error) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return nil, "", "", &mediaError{code: reasonBadRequest, msg: "Prompt is required."}
	}
	callCtx, cancel := context.WithTimeout(ctx, k.callTimeout)
	defer cancel()
	if err := k.acquire(callCtx); err != nil {
		return nil, "", "", err
	}
	defer k.release()

	aspect := normalizeVideoAspect(aspectRatio)
	res := normalizeResolution(resolution)

	info, read := k.mediaModel(callCtx, model)
	if !read && hooks.MustPrice { // without the list neither the length nor the price is known, so the rupiah limit could not be applied
		return nil, "", "", &mediaError{code: reasonProviderError, msg: "Video prices can't be read right now, so the video was not started. Nothing was charged. Try again in a minute."}
	}
	resolutions := info.resolutions
	body := map[string]any{
		"model":        model,
		"prompt":       prompt,
		"aspect_ratio": aspect,
	}
	if d, ok := nearestInt(info.durations, duration); ok {
		body["duration"] = d
	} else if duration != nil && *duration > 0 {
		body["duration"] = *duration // the list names no lengths for this model: let the provider judge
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

	seconds, _ := body["duration"].(int)
	tier, _ := body["resolution"].(string)
	cost, known := info.videoCost(tier, seconds)
	if !known && hooks.MustPrice { // no price for this clip (or none listed for the model): never run it past the rupiah limit
		return nil, "", "", &mediaError{code: reasonBadRequest, msg: "The cost of this video can't be worked out, so it was not started. Give a duration in seconds and a resolution the model supports."}
	}
	if err := hooks.reserve(cost, known); err != nil {
		return nil, "", "", err
	}

	createCtx, cancelCreate := context.WithTimeout(callCtx, 60*time.Second)
	status, raw, _, err := k.doJSON(createCtx, http.MethodPost, "/videos/generations", body, 1<<20)
	cancelCreate()
	if createOutcomeCounts(status, err) {
		hooks.accepted()
	}
	if err != nil {
		return nil, "", "", err
	}
	if status < 200 || status >= 300 {
		return nil, "", "", classifyUpstream(status, raw)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &created); err != nil || !jobIDRE.MatchString(created.ID) {
		return nil, "", "", &mediaError{code: reasonProviderError, msg: "The video provider returned an invalid job id."}
	}
	jobID := created.ID

	deadline := time.Now().Add(k.pollDeadline)
	if dl, ok := callCtx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	var pollFailures int
	var lastPollErr *mediaError
	var done bool
pollLoop:
	for {
		if !time.Now().Before(deadline) {
			return nil, "", jobID, &mediaError{code: reasonTimedOut, msg: videoLateMsg}
		}
		wait := k.pollInterval
		if rem := time.Until(deadline); rem < wait {
			wait = rem
		}
		if wait < 0 {
			wait = 0
		}
		timer := time.NewTimer(wait)
		select {
		case <-callCtx.Done():
			timer.Stop()
			return nil, "", jobID, endedEarly(callCtx, videoLateMsg)
		case <-timer.C:
		}

		pollCtx, cancelPoll := context.WithTimeout(callCtx, 30*time.Second)
		pStatus, pRaw, _, pErr := k.doJSON(pollCtx, http.MethodGet, "/videos/"+url.PathEscape(jobID), nil, 1<<20)
		cancelPoll()
		if pErr != nil {
			if callCtx.Err() != nil {
				return nil, "", jobID, endedEarly(callCtx, videoLateMsg)
			}
			pollFailures++
			lastPollErr = asMediaError(pErr)
			if pollFailures >= maxConsecutiveRetry {
				return nil, "", jobID, lastPollErr
			}
			if err := k.sleep(callCtx, pollFailures); err != nil {
				return nil, "", jobID, err
			}
			continue
		}
		if retryableStatus(pStatus) {
			pollFailures++
			lastPollErr = classifyUpstream(pStatus, pRaw)
			if pollFailures >= maxConsecutiveRetry {
				return nil, "", jobID, lastPollErr
			}
			if err := k.sleep(callCtx, pollFailures); err != nil {
				return nil, "", jobID, err
			}
			continue
		}
		if pStatus < 200 || pStatus >= 300 {
			return nil, "", jobID, classifyUpstream(pStatus, pRaw)
		}
		pollFailures = 0
		var job struct {
			Status        string `json:"status"`
			FailureCode   string `json:"failure_code"`
			FailureReason string `json:"failure_reason"`
		}
		if err := json.Unmarshal(pRaw, &job); err != nil {
			return nil, "", jobID, &mediaError{code: reasonProviderError, msg: "The video provider returned unreadable job status."}
		}
		switch strings.ToLower(strings.TrimSpace(job.Status)) {
		case "done", "completed", "succeeded":
			done = true
			break pollLoop
		case "failed", "expired", "cancelled", "canceled":
			hooks.refunded()
			return nil, "", jobID, classifyJobFailure(job.Status, job.FailureCode, job.FailureReason)
		}
	}
	if !done {
		return nil, "", jobID, &mediaError{code: reasonTimedOut, msg: videoLateMsg}
	}

	var dlFailures int
	var lastDLErr *mediaError
	for {
		dlCtx, cancelDL := context.WithTimeout(callCtx, 3*time.Minute)
		cStatus, clip, ct, err := k.doJSON(dlCtx, http.MethodGet, "/videos/"+url.PathEscape(jobID)+"/content", nil, MaxVideoBytes)
		cancelDL()
		if err != nil {
			if callCtx.Err() != nil {
				return nil, "", jobID, endedEarly(callCtx, "The video download timed out.")
			}
			dlFailures++
			lastDLErr = asMediaError(err)
			if dlFailures >= maxConsecutiveRetry {
				return nil, "", jobID, lastDLErr
			}
			if err := k.sleep(callCtx, dlFailures); err != nil {
				return nil, "", jobID, err
			}
			continue
		}
		if retryableStatus(cStatus) {
			dlFailures++
			lastDLErr = classifyUpstream(cStatus, clip)
			if dlFailures >= maxConsecutiveRetry {
				return nil, "", jobID, lastDLErr
			}
			if err := k.sleep(callCtx, dlFailures); err != nil {
				return nil, "", jobID, err
			}
			continue
		}
		if cStatus < 200 || cStatus >= 300 {
			return nil, "", jobID, classifyUpstream(cStatus, clip)
		}
		if len(clip) == 0 {
			return nil, "", jobID, &mediaError{code: reasonProviderError, msg: "The video provider returned empty video data."}
		}
		return clip, ct, jobID, nil
	}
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
