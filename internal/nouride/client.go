package nouride

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/raufimusaddiq/antares/internal/obs"
	"github.com/raufimusaddiq/antares/internal/redact"
)

// API error codes matching Antares' closed vocabulary.
const (
	CodeTenantNotReady     = "TENANT_NOT_READY"
	CodeBackendUnavailable = "BACKEND_UNAVAILABLE"
	CodeUpstreamTimeout    = "UPSTREAM_TIMEOUT"
	CodeRunConflict        = "RUN_CONFLICT"
	CodeRateLimited        = "RATE_LIMITED"
	CodeCapabilityNA       = "CAPABILITY_UNAVAILABLE"
	CodeSteerRefused       = "STEER_REFUSED"
	CodePromptStale        = "PROMPT_STALE"
)

const (
	AgentAssistant          = "assistant"
	AgentBlogCheck          = "blog-check"
	defaultAgentID          = AgentAssistant
	defaultGatewayID        = "web:dashboard"
	defaultContainerPref    = "antares-nouride-"
	defaultPort             = "18254"
	defaultSoulInstructions = "Be helpful, accurate, and concise."

	maxLine            = 256 << 10
	maxEventData       = 128 << 10
	maxOutput          = 1 << 20
	maxAPIResponse     = 1 << 20
	maxMessagesBody    = 24 << 20
	maxTranscriptMsgs  = 20000
	maxMessagesPerPage = 200
	maxTranscriptReads = 2
	maxMessageText     = 200 << 10
	maxToolName        = 80
	maxToolDetail      = 200
	maxToolsPerReply   = 100
	maxSessionKeyLen   = 128
	maxIdempotencyLen  = 128
	callTimeout        = 30 * time.Second
	headerTimeout      = 30 * time.Second
	defaultStreamIdle  = 90 * time.Second
	defaultStreamMax   = 30 * time.Minute
	approvalPollEvery  = 15 * time.Second
)

// Error is a failed Nouride call reduced to a closed code.
type Error struct{ Code string }

func (e *Error) Error() string { return "nouride: " + e.Code }

// CodeOf returns the closed error code for err.
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return CodeUpstreamTimeout
	}
	return CodeBackendUnavailable
}

func fail(code string) error { return &Error{Code: code} }

// Binding is the server-resolved identity for one user's Nouride container.
type Binding struct {
	Profile string
	Key     string
}

func (Binding) String() string   { return "nouride.Binding{redacted}" }
func (Binding) GoString() string { return "nouride.Binding{redacted}" }
func (b Binding) Format(f fmt.State, _ rune) {
	_, _ = f.Write([]byte(b.String()))
}

var idRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

// ValidID reports whether s is safe to place in an upstream path or query.
func ValidID(s string) bool { return idRE.MatchString(s) }

// Client talks to per-user vanilla Nouride containers over /api/control/*.
type Client struct {
	containerPrefix string
	originFor       func(slug string) string
	http            *http.Client
	idle            time.Duration
	call            time.Duration
	maxStream       time.Duration
	transcripts     chan struct{}

	soulMu     sync.Mutex
	soulHashes map[string][32]byte
	soulLocks  map[string]*sync.Mutex
	activeRuns map[string]map[string]int
	agentReady map[string]time.Time
}

// ClientOptions tunes timeouts, origin resolution, and transport overrides.
type ClientOptions struct {
	HTTPClient      *http.Client
	ContainerPrefix string
	OriginFor       func(slug string) string
	StreamIdle      time.Duration
	CallTimeout     time.Duration
	StreamMax       time.Duration
}

// NewClient creates a Nouride Client.
func NewClient(o ClientOptions) *Client {
	prefix := o.ContainerPrefix
	if prefix == "" {
		prefix = defaultContainerPref
	}
	originFn := o.OriginFor
	if originFn == nil {
		originFn = func(slug string) string {
			return "http://" + prefix + slug + ":" + defaultPort
		}
	}
	tr := http.RoundTripper(&http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
		ResponseHeaderTimeout: headerTimeout,
		MaxIdleConnsPerHost:   8,
		IdleConnTimeout:       60 * time.Second,
	})
	if o.HTTPClient != nil && o.HTTPClient.Transport != nil {
		tr = o.HTTPClient.Transport
	}
	c := &Client{
		containerPrefix: prefix,
		originFor:       originFn,
		idle:            o.StreamIdle,
		call:            o.CallTimeout,
		maxStream:       o.StreamMax,
		transcripts:     make(chan struct{}, maxTranscriptReads),
		soulHashes:      make(map[string][32]byte),
		soulLocks:       make(map[string]*sync.Mutex),
		activeRuns:      make(map[string]map[string]int),
		agentReady:      make(map[string]time.Time),
	}
	if c.call <= 0 {
		c.call = callTimeout
	}
	if c.idle <= 0 {
		c.idle = defaultStreamIdle
	}
	if c.maxStream <= 0 {
		c.maxStream = defaultStreamMax
	}
	c.http = &http.Client{Transport: tr, CheckRedirect: noRedirect}
	return c
}

func (c *Client) origin(b Binding) (string, error) {
	if !ValidSlug(b.Profile) || b.Key == "" {
		return "", fail(CodeTenantNotReady)
	}
	raw := strings.TrimRight(c.originFor(b.Profile), "/")
	if _, err := parseOrigin(raw); err != nil {
		return "", fail(CodeBackendUnavailable)
	}
	return raw, nil
}

func (c *Client) withTimeout(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, c.call)
}

func (c *Client) send(ctx context.Context, b Binding, method, path string, hdr map[string]string, body io.Reader, contentType string) (*http.Response, error) {
	base, err := c.origin(b)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, base+path, body)
	if err != nil {
		return nil, fail(CodeBackendUnavailable)
	}
	req.Header.Set("x-nouride-token", b.Key)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, transportError(ctx, err)
	}
	return resp, nil
}

func (c *Client) sendJSON(ctx context.Context, b Binding, method, path string, body any) (*http.Response, error) {
	var rd io.Reader
	ct := ""
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, fail(CodeBackendUnavailable)
		}
		rd = bytes.NewReader(raw)
		ct = "application/json"
	}
	began := time.Now()
	resp, err := c.send(ctx, b, method, path, nil, rd, ct)
	obs.Upstream(time.Since(began))
	return resp, err
}

func (c *Client) do(ctx context.Context, b Binding, method, path string, hdr map[string]string, body any) (*http.Response, error) {
	var rd io.Reader
	ct := ""
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, fail(CodeBackendUnavailable)
		}
		rd = bytes.NewReader(raw)
		ct = "application/json"
	}
	began := time.Now()
	resp, err := c.send(ctx, b, method, path, hdr, rd, ct)
	obs.Upstream(time.Since(began))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp, nil
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	return nil, statusError(resp.StatusCode)
}

func transportError(ctx context.Context, err error) error {
	if ctx.Err() != nil && !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return ctx.Err()
	}
	var ne net.Error
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &ne) && ne.Timeout()) {
		return fail(CodeUpstreamTimeout)
	}
	return fail(CodeBackendUnavailable)
}

func statusError(status int) error {
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return fail(CodeTenantNotReady)
	case http.StatusTooManyRequests:
		return fail(CodeRateLimited)
	case http.StatusConflict:
		return fail(CodeRunConflict)
	case http.StatusRequestTimeout, http.StatusGatewayTimeout:
		return fail(CodeUpstreamTimeout)
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented:
		return fail(CodeCapabilityNA)
	default:
		return fail(CodeBackendUnavailable)
	}
}

func readJSON(resp *http.Response, v any, limit int64) error {
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(raw)) > limit {
		return fail(CodeBackendUnavailable)
	}
	if json.Unmarshal(raw, v) != nil {
		return fail(CodeBackendUnavailable)
	}
	return nil
}

// CreateSession verifies the tenant's Nouride container accepts their token
// and mints a fresh Antares chat ID (`ant_<hex>`).
func (c *Client) CreateSession(ctx context.Context, b Binding) (string, error) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/status", nil, nil)
	if err != nil {
		return "", err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxAPIResponse))
	resp.Body.Close()

	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", fail(CodeBackendUnavailable)
	}
	return "ant_" + hex.EncodeToString(buf[:]), nil
}

var ErrSessionGone = errors.New("nouride: session not found upstream")

// SessionDeleteAdvertised reports that vanilla Nouride supports session deletion
// after verifying the binding is ready.
func (c *Client) SessionDeleteAdvertised(ctx context.Context, b Binding) (bool, error) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/status", nil, nil)
	if err != nil {
		return false, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxAPIResponse))
	resp.Body.Close()
	return true, nil
}

func nourideSessionID(chatOrSessionID string) string {
	return nourideSessionIDFor(defaultAgentID, chatOrSessionID)
}

func nourideSessionIDFor(agentID, chatOrSessionID string) string {
	if strings.HasPrefix(chatOrSessionID, "ses_") {
		return chatOrSessionID
	}
	if agentID == "" {
		agentID = defaultAgentID
	}
	return "ses_" + agentID + ":" + defaultGatewayID + ":" + chatOrSessionID
}

// SessionForRun returns the Nouride session ID matching the agent that executed runID.
func SessionForRun(runID, sessionID string) string {
	agentID, _, _, ok := parseRunIDFull(runID)
	if !ok || agentID == defaultAgentID {
		return sessionID
	}
	return nourideSessionIDFor(agentID, chatIDFrom(sessionID))
}

func chatIDFrom(id string) string {
	if strings.HasPrefix(id, "nr.") {
		if _, chatID, _, ok := parseRunIDFull(id); ok {
			return chatID
		}
	}
	for _, ag := range []string{AgentAssistant, AgentBlogCheck} {
		sesPrefix := "ses_" + ag + ":" + defaultGatewayID + ":"
		if strings.HasPrefix(id, sesPrefix) {
			return strings.TrimPrefix(id, sesPrefix)
		}
	}
	return id
}

func parseRunID(runID string) (chatID string, sinceSeq int64, ok bool) {
	_, chatID, sinceSeq, ok = parseRunIDFull(runID)
	return chatID, sinceSeq, ok
}

func parseRunIDFull(runID string) (agentID, chatID string, sinceSeq int64, ok bool) {
	if strings.HasPrefix(runID, "nr.") {
		rest := strings.TrimPrefix(runID, "nr.")
		if strings.HasPrefix(rest, AgentBlogCheck+".") {
			agentID = AgentBlogCheck
			rest = strings.TrimPrefix(rest, AgentBlogCheck+".")
		} else {
			agentID = defaultAgentID
		}
		idx := strings.LastIndex(rest, ".")
		if idx <= 0 || idx >= len(rest)-1 {
			return "", "", 0, false
		}
		seq, err := strconv.ParseInt(rest[idx+1:], 10, 64)
		if err != nil || seq < 0 {
			return "", "", 0, false
		}
		chat := rest[:idx]
		if !ValidID(chat) {
			return "", "", 0, false
		}
		return agentID, chat, seq, true
	}
	if ValidID(runID) {
		return defaultAgentID, chatIDFrom(runID), 0, true
	}
	return "", "", 0, false
}

// DeleteSession deletes the upstream Nouride session.
func (c *Client) DeleteSession(ctx context.Context, b Binding, sessionID string) error {
	if !ValidID(sessionID) {
		return fail(CodeBackendUnavailable)
	}
	target := nourideSessionID(sessionID)
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, http.MethodDelete, "/api/control/sessions/"+url.PathEscape(target), nil, nil, "")
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return ErrSessionGone
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return statusError(resp.StatusCode)
	}
	var out struct {
		OK bool `json:"ok"`
	}
	if err := readJSON(resp, &out, 4096); err != nil || !out.OK {
		return fail(CodeBackendUnavailable)
	}
	return nil
}

// Image is one validated raster image to attach to a turn.
type Image struct {
	MediaType string
	Data      []byte
}

// RunRequest describes one turn sent to a tenant's Nouride container.
type RunRequest struct {
	SessionID      string
	Agent          string
	Input          string
	SessionKey     string
	IdempotencyKey string
	Provider       string
	Model          string
	Reasoning      string
	ServiceTier    string
	Instructions   string
	Images         []Image
}

func resolveAgentID(agent string) (string, bool) {
	if agent == "" {
		return AgentAssistant, true
	}
	if agent == AgentAssistant || agent == AgentBlogCheck {
		return agent, true
	}
	return "", false
}

const agentReadyTTL = 5 * time.Minute

func (c *Client) hasAgent(ctx context.Context, b Binding, agentID string) bool {
	key := b.Profile + ":" + agentID
	now := time.Now()
	c.soulMu.Lock()
	exp, ok := c.agentReady[key]
	if ok && now.Before(exp) {
		c.soulMu.Unlock()
		return true
	}
	if ok {
		delete(c.agentReady, key)
	}
	c.soulMu.Unlock()
	var st statusDoc
	okStatus, _ := c.getJSON(ctx, b, "/api/control/status", &st, maxAPIResponse)
	if !okStatus {
		return false
	}
	for _, a := range st.Agents {
		if a.ID == agentID && a.Enabled {
			c.soulMu.Lock()
			c.agentReady[key] = time.Now().Add(agentReadyTTL)
			c.soulMu.Unlock()
			return true
		}
	}
	return false
}

func (c *Client) invalidateAgent(profile, agentID string) {
	key := profile + ":" + agentID
	c.soulMu.Lock()
	delete(c.agentReady, key)
	delete(c.soulHashes, key)
	c.soulMu.Unlock()
}

// CreateRun uploads any attached images, optionally syncs SOUL.md instructions,
// records the event cursor, and starts a turn via POST /api/control/chat/send.
func (c *Client) CreateRun(ctx context.Context, b Binding, r RunRequest) (string, error) {
	agentID, okAgent := resolveAgentID(r.Agent)
	if !okAgent || !ValidID(r.SessionID) || (r.Input == "" && len(r.Images) == 0) || len(r.SessionKey) > maxSessionKeyLen || len(r.IdempotencyKey) > maxIdempotencyLen {
		return "", fail(CodeBackendUnavailable)
	}
	chatID := chatIDFrom(r.SessionID)

	var attachments []map[string]string
	if len(r.Images) > 0 {
		uploaded, err := c.uploadImages(ctx, b, r.Images)
		if err != nil {
			return "", err
		}
		attachments = uploaded
	}

	if agentID == AgentBlogCheck && !c.hasAgent(ctx, b, AgentBlogCheck) {
		agentID = AgentAssistant
	}

	runID, err := c.createRunForAgent(ctx, b, r, agentID, chatID, attachments)
	if err != nil && agentID == AgentBlogCheck && CodeOf(err) == CodeCapabilityNA {
		c.invalidateAgent(b.Profile, AgentBlogCheck)
		return c.createRunForAgent(ctx, b, r, AgentAssistant, chatID, attachments)
	}
	return runID, err
}

func (c *Client) createRunForAgent(ctx context.Context, b Binding, r RunRequest, agentID, chatID string, attachments []map[string]string) (string, error) {
	soulKey := b.Profile + ":" + agentID
	pm := c.profileSoulLock(soulKey)
	pm.Lock()
	defer pm.Unlock()

	if err := c.prepareSoulLocked(ctx, b, agentID, soulKey, r.Instructions); err != nil {
		return "", err
	}

	// Register approval watcher before dispatching so Nouride parks on approvals.
	c.noteApprovalWatcher(ctx, b)

	sinceSeq, err := c.latestEventSeq(ctx, b)
	if err != nil {
		return "", err
	}

	payload := map[string]any{
		"chatId": chatID,
		"agent":  agentID,
	}
	if r.Input != "" {
		payload["text"] = r.Input
	}
	if len(attachments) > 0 {
		payload["attachments"] = attachments
	}
	if r.Model != "" {
		payload["model"] = r.Model
	}
	if effort := mapEffort(r.Reasoning); effort != "" {
		payload["effort"] = effort
	}

	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodPost, "/api/control/chat/send", nil, payload)
	if err != nil {
		return "", err
	}
	var out struct {
		SessionID string `json:"sessionId"`
		ChatID    string `json:"chatId"`
	}
	if err := readJSON(resp, &out, maxAPIResponse); err != nil {
		return "", err
	}
	if out.ChatID != "" && ValidID(out.ChatID) {
		chatID = out.ChatID
	}
	var runID string
	if agentID == AgentBlogCheck {
		runID = fmt.Sprintf("nr.%s.%s.%d", agentID, chatID, sinceSeq)
	} else {
		runID = fmt.Sprintf("nr.%s.%d", chatID, sinceSeq)
	}
	c.markRunActive(soulKey, runID)
	return runID, nil
}

func (c *Client) prepareSoulLocked(ctx context.Context, b Binding, agentID, soulKey, instructions string) error {
	if instructions != "" {
		return c.syncSoulIfChangedLocked(ctx, b, agentID, soulKey, instructions)
	}
	if !c.hasActiveRunLocked(ctx, b, soulKey) {
		c.soulMu.Lock()
		_, hadSoul := c.soulHashes[soulKey]
		c.soulMu.Unlock()
		if !hadSoul {
			c.seedSoulHashLocked(ctx, b, agentID, soulKey)
			c.soulMu.Lock()
			_, hadSoul = c.soulHashes[soulKey]
			c.soulMu.Unlock()
		}
		if hadSoul {
			return c.syncSoulIfChangedLocked(ctx, b, agentID, soulKey, defaultSoulInstructions)
		}
	}
	return nil
}

func mapEffort(r string) string {
	switch strings.ToLower(strings.TrimSpace(r)) {
	case "minimal", "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh":
		return "xhigh"
	case "max", "ultra":
		return "max"
	default:
		return ""
	}
}

func (c *Client) profileSoulLock(profile string) *sync.Mutex {
	c.soulMu.Lock()
	defer c.soulMu.Unlock()
	if c.soulLocks == nil {
		c.soulLocks = make(map[string]*sync.Mutex)
	}
	m, ok := c.soulLocks[profile]
	if !ok {
		m = &sync.Mutex{}
		c.soulLocks[profile] = m
	}
	return m
}

const maxActiveRunProbeFailures = 3

func (c *Client) markRunActive(profile, runID string) {
	c.soulMu.Lock()
	defer c.soulMu.Unlock()
	if c.activeRuns == nil {
		c.activeRuns = make(map[string]map[string]int)
	}
	runs := c.activeRuns[profile]
	if runs == nil {
		runs = make(map[string]int)
		c.activeRuns[profile] = runs
	}
	runs[runID] = 0
}

func (c *Client) markRunDone(profile, runID string) {
	c.soulMu.Lock()
	defer c.soulMu.Unlock()
	runs := c.activeRuns[profile]
	if runs == nil {
		return
	}
	delete(runs, runID)
	if len(runs) == 0 {
		delete(c.activeRuns, profile)
	}
}

func (c *Client) resetRunProbeFailures(profile, runID string) {
	c.soulMu.Lock()
	defer c.soulMu.Unlock()
	if runs := c.activeRuns[profile]; runs != nil {
		if _, ok := runs[runID]; ok {
			runs[runID] = 0
		}
	}
}

func (c *Client) noteRunProbeFailure(profile, runID string) bool {
	c.soulMu.Lock()
	defer c.soulMu.Unlock()
	runs := c.activeRuns[profile]
	if runs == nil {
		return true
	}
	n, ok := runs[runID]
	if !ok {
		return true
	}
	n++
	if n >= maxActiveRunProbeFailures {
		delete(runs, runID)
		if len(runs) == 0 {
			delete(c.activeRuns, profile)
		}
		return true
	}
	runs[runID] = n
	return false
}

func (c *Client) activeRunIDs(profile string) []string {
	c.soulMu.Lock()
	defer c.soulMu.Unlock()
	runs := c.activeRuns[profile]
	if len(runs) == 0 {
		return nil
	}
	ids := make([]string, 0, len(runs))
	for id := range runs {
		ids = append(ids, id)
	}
	return ids
}

func (c *Client) hasActiveRunLocked(ctx context.Context, b Binding, soulKey string) bool {
	ids := c.activeRunIDs(soulKey)
	for _, id := range ids {
		st, err := c.GetRun(ctx, b, id)
		if errors.Is(err, ErrRunGone) || (err == nil && st.Terminal()) {
			continue
		}
		if err == nil {
			c.resetRunProbeFailures(soulKey, id)
			return true
		}
		if c.noteRunProbeFailure(soulKey, id) {
			continue
		}
		return true
	}
	return false
}

func (c *Client) seedSoulHashLocked(ctx context.Context, b Binding, agentID, soulKey string) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/agents/"+agentID+"/files/SOUL.md", nil, nil)
	if err != nil {
		return
	}
	var out struct {
		Content string `json:"content"`
	}
	if err := readJSON(resp, &out, maxAPIResponse); err != nil || out.Content == "" {
		return
	}
	sum := sha256.Sum256([]byte(out.Content))
	c.soulMu.Lock()
	if c.soulHashes == nil {
		c.soulHashes = make(map[string][32]byte)
	}
	c.soulHashes[soulKey] = sum
	c.soulMu.Unlock()
}

func (c *Client) syncSoulIfChangedLocked(ctx context.Context, b Binding, agentID, soulKey, instructions string) error {
	content := "# SOUL\n\n" + strings.TrimSpace(instructions) + "\n"
	sum := sha256.Sum256([]byte(content))

	c.soulMu.Lock()
	prev, ok := c.soulHashes[soulKey]
	c.soulMu.Unlock()
	if ok && prev == sum {
		return nil
	}

	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodPost, "/api/control/agents/"+agentID+"/files/SOUL.md", nil, map[string]string{
		"content": content,
	})
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()

	c.soulMu.Lock()
	if c.soulHashes == nil {
		c.soulHashes = make(map[string][32]byte)
	}
	c.soulHashes[soulKey] = sum
	c.soulMu.Unlock()

	c.waitMCPReady(ctx, b)
	return nil
}

func (c *Client) waitMCPReady(ctx context.Context, b Binding) {
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		cctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		resp, err := c.do(cctx, b, http.MethodGet, "/api/control/mcp", nil, nil)
		cancel()
		if err != nil {
			return
		}
		var out struct {
			Servers []struct {
				Connected bool `json:"connected"`
			} `json:"servers"`
		}
		if readJSON(resp, &out, 64<<10) != nil {
			return
		}
		if len(out.Servers) == 0 {
			return
		}
		allUp := true
		for _, s := range out.Servers {
			if !s.Connected {
				allUp = false
				break
			}
		}
		if allUp {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (c *Client) uploadImages(ctx context.Context, b Binding, images []Image) ([]map[string]string, error) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for i, im := range images {
		ext := extForMIME(im.MediaType)
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="files"; filename="upload_%d.%s"`, i+1, ext))
		h.Set("Content-Type", im.MediaType)
		part, err := mw.CreatePart(h)
		if err != nil {
			return nil, fail(CodeBackendUnavailable)
		}
		if _, err := part.Write(im.Data); err != nil {
			return nil, fail(CodeBackendUnavailable)
		}
	}
	if err := mw.Close(); err != nil {
		return nil, fail(CodeBackendUnavailable)
	}

	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, http.MethodPost, "/api/control/chat/upload", nil, &buf, mw.FormDataContentType())
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return nil, statusError(resp.StatusCode)
	}
	var out struct {
		Files []struct {
			Path     string `json:"path"`
			Name     string `json:"name"`
			MimeType string `json:"mimeType"`
		} `json:"files"`
	}
	if err := readJSON(resp, &out, maxAPIResponse); err != nil {
		return nil, err
	}
	attached := make([]map[string]string, 0, len(out.Files))
	for _, f := range out.Files {
		if f.Path != "" {
			attached = append(attached, map[string]string{
				"path":     f.Path,
				"mimeType": f.MimeType,
				"filename": f.Name,
			})
		}
	}
	return attached, nil
}

func extForMIME(mt string) string {
	switch strings.ToLower(strings.TrimSpace(mt)) {
	case "image/jpeg":
		return "jpg"
	case "image/gif":
		return "gif"
	case "image/webp":
		return "webp"
	default:
		return "png"
	}
}

func (c *Client) latestEventSeq(ctx context.Context, b Binding) (int64, error) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/events?newest=1&limit=1", nil, nil)
	if err != nil {
		return 0, err
	}
	var out struct {
		Latest int64 `json:"latest"`
	}
	if err := readJSON(resp, &out, 64<<10); err != nil {
		return 0, err
	}
	return out.Latest, nil
}

func (c *Client) noteApprovalWatcher(ctx context.Context, b Binding) {
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/approvals", nil, nil)
	if err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
	}
}

// Upstream run states, reduced.
const (
	StateRunning   = "running"
	StateCompleted = "completed"
	StateFailed    = "failed"
	StateCancelled = "cancelled"
	StateUnknown   = "unknown"
)

var ErrRunGone = errors.New("nouride: run not found upstream")

// RunStatus is Nouride's view of one turn.
type RunStatus struct {
	State       string
	Output      string
	Interrupted bool
	Usage       *Usage
}

func (s RunStatus) Terminal() bool {
	return s.State == StateCompleted || s.State == StateFailed || s.State == StateCancelled
}

func reduceState(raw string) (state string, interrupted bool) {
	switch strings.ToLower(raw) {
	case "running", "queued", "pending", "started", "in_progress", "waiting":
		return StateRunning, false
	case "done", "completed", "complete", "succeeded", "success":
		return StateCompleted, false
	case "failed", "error", "errored":
		return StateFailed, false
	case "interrupted":
		return StateFailed, true
	case "cancelled", "canceled", "stopped":
		return StateCancelled, false
	}
	return StateUnknown, false
}

// GetRun reads the active or latest turn status for runID.
func (c *Client) GetRun(ctx context.Context, b Binding, runID string) (RunStatus, error) {
	agentID, chatID, _, ok := parseRunIDFull(runID)
	if !ok {
		return RunStatus{}, fail(CodeBackendUnavailable)
	}
	soulKey := b.Profile + ":" + agentID
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	sid := nourideSessionIDFor(agentID, chatID)
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/sessions/"+url.PathEscape(sid)+"/live", nil, nil)
	if err != nil {
		if CodeOf(err) == CodeCapabilityNA {
			c.markRunDone(soulKey, runID)
			return RunStatus{}, ErrRunGone
		}
		return RunStatus{}, err
	}
	var live struct {
		Turn *struct {
			Status       string  `json:"status"`
			Reply        string  `json:"reply"`
			Model        string  `json:"model"`
			InputTokens  float64 `json:"inputTokens"`
			OutputTokens float64 `json:"outputTokens"`
		} `json:"turn"`
	}
	if err := readJSON(resp, &live, maxOutput+maxAPIResponse); err != nil {
		return RunStatus{}, err
	}
	if live.Turn != nil {
		st, intr := reduceState(live.Turn.Status)
		out := live.Turn.Reply
		if len(out) > maxOutput {
			out = ""
		}
		var u *Usage
		if live.Turn.InputTokens > 0 || live.Turn.OutputTokens > 0 {
			u = &Usage{Input: int64(live.Turn.InputTokens), Output: int64(live.Turn.OutputTokens), Model: live.Turn.Model}
		}
		res := RunStatus{State: st, Output: out, Interrupted: intr, Usage: u}
		if res.Terminal() {
			c.markRunDone(soulKey, runID)
		}
		return res, nil
	}

	// Fallback to /turns after the live turn settles and leaves /live.
	tctx, tcancel := c.withTimeout(ctx)
	defer tcancel()
	tresp, err := c.do(tctx, b, http.MethodGet, "/api/control/sessions/"+url.PathEscape(sid)+"/turns", nil, nil)
	if err != nil {
		return RunStatus{}, err
	}
	var turns struct {
		Turns []struct {
			Status       string  `json:"status"`
			Reply        string  `json:"reply"`
			Model        string  `json:"model"`
			InputTokens  float64 `json:"inputTokens"`
			OutputTokens float64 `json:"outputTokens"`
		} `json:"turns"`
	}
	if err := readJSON(tresp, &turns, maxMessagesBody); err != nil {
		return RunStatus{}, err
	}
	if len(turns.Turns) == 0 {
		c.markRunDone(soulKey, runID)
		return RunStatus{}, ErrRunGone
	}
	last := turns.Turns[len(turns.Turns)-1]
	st, intr := reduceState(last.Status)
	out := last.Reply
	if len(out) > maxOutput {
		out = ""
	}
	var u *Usage
	if last.InputTokens > 0 || last.OutputTokens > 0 {
		u = &Usage{Input: int64(last.InputTokens), Output: int64(last.OutputTokens), Model: last.Model}
	}
	res := RunStatus{State: st, Output: out, Interrupted: intr, Usage: u}
	if res.Terminal() {
		c.markRunDone(soulKey, runID)
	}
	return res, nil
}

// StopOutcome is Nouride's answer to POST /api/control/stop: how many turns it stopped. Reported is false when the
// answer had no stopped field (older Nouride), which callers keep treating as an accepted stop.
type StopOutcome struct {
	Stopped  int
	Reported bool
}

// StopRunOutcome sends POST /api/control/stop and returns its stopped count.
func (c *Client) StopRunOutcome(ctx context.Context, b Binding, runID string) (StopOutcome, error) {
	agentID, chatID, _, ok := parseRunIDFull(runID)
	if !ok {
		return StopOutcome{}, fail(CodeBackendUnavailable)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodPost, "/api/control/stop", nil, map[string]string{
		"chatId": chatID,
		"agent":  agentID,
	})
	if err != nil {
		return StopOutcome{}, err
	}
	raw, rerr := io.ReadAll(io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if rerr != nil {
		return StopOutcome{}, fail(CodeBackendUnavailable)
	}
	var out struct {
		Stopped *int `json:"stopped"`
	}
	var outcome StopOutcome
	if json.Unmarshal(raw, &out) == nil && out.Stopped != nil {
		outcome.Reported = true
		outcome.Stopped = *out.Stopped
	}
	if !outcome.Reported || outcome.Stopped > 0 {
		c.markRunDone(b.Profile+":"+agentID, runID)
	}
	return outcome, nil
}

// StopRun cancels any running turn for the chat via POST /api/control/stop. A refused stop (stopped: 0) checks the
// run once: a finished run is not an error, one still running is. An answer without the field behaves as before.
func (c *Client) StopRun(ctx context.Context, b Binding, runID string) error {
	outcome, err := c.StopRunOutcome(ctx, b, runID)
	if err != nil {
		return err
	}
	if outcome.Reported && outcome.Stopped <= 0 {
		if st, gerr := c.GetRun(ctx, b, runID); gerr == nil && st.Terminal() {
			return nil
		}
		return fail(CodeRunConflict)
	}
	return nil
}

// SteerRun sends guidance into a currently running turn.
func (c *Client) SteerRun(ctx context.Context, b Binding, runID, text string) error {
	agentID, chatID, _, ok := parseRunIDFull(runID)
	if !ok {
		return fail(CodeBackendUnavailable)
	}
	st, err := c.GetRun(ctx, b, runID)
	if err != nil {
		if errors.Is(err, ErrRunGone) {
			return fail(CodeSteerRefused)
		}
		return err
	}
	if st.State != StateRunning {
		return fail(CodeSteerRefused)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodPost, "/api/control/chat/send", nil, map[string]string{
		"chatId": chatID,
		"agent":  agentID,
		"text":   text,
	})
	if err != nil {
		if CodeOf(err) == CodeRunConflict {
			return fail(CodeSteerRefused)
		}
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.Body.Close()
}

// RespondApproval resolves a pending Nouride approval via POST /api/control/approvals/{id}/{decision}.
func (c *Client) RespondApproval(ctx context.Context, b Binding, runID, requestID string, _ *int64, choice string) error {
	if _, _, ok := parseRunID(runID); !ok || !ValidID(requestID) {
		return fail(CodeBackendUnavailable)
	}
	var decision string
	switch strings.ToLower(strings.TrimSpace(choice)) {
	case "once", "allow-once":
		decision = "allow-once"
	case "always", "allow-always":
		decision = "allow-always"
	case "deny", "reject":
		decision = "deny"
	default:
		return fail(CodeCapabilityNA)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodPost, "/api/control/approvals/"+url.PathEscape(requestID)+"/"+decision, nil, map[string]any{})
	if err != nil {
		if CodeOf(err) == CodeRunConflict {
			return fail(CodePromptStale)
		}
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.Body.Close()
}

// Advertises reports whether the tenant's backend exposes the named control endpoint.
func (c *Client) Advertises(ctx context.Context, b Binding, endpoint string) (bool, error) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/status", nil, nil)
	if err != nil {
		return false, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxAPIResponse))
	resp.Body.Close()
	return endpoint == "run_approval", nil
}

// RespondClarify returns CAPABILITY_UNAVAILABLE because vanilla Nouride has no clarification prompt route.
func (c *Client) RespondClarify(context.Context, Binding, string, string, *int64, string) error {
	return fail(CodeCapabilityNA)
}

// Event is one raw upstream SSE frame.
type Event struct {
	Name string
	Data []byte
}

// StreamEvents streams Nouride events for runID until the turn ends, fn returns
// an error, or ctx cancels.
func (c *Client) StreamEvents(ctx context.Context, b Binding, runID string, fn func(Event) error) error {
	agentID, chatID, sinceSeq, ok := parseRunIDFull(runID)
	if !ok {
		return fail(CodeBackendUnavailable)
	}
	parent := ctx
	ctx, cancel := context.WithTimeout(ctx, c.maxStream)
	defer cancel()
	idle := time.AfterFunc(c.idle, cancel)
	defer idle.Stop()

	// Keep ApprovalReach active while the turn is running.
	go func() {
		t := time.NewTicker(approvalPollEvery)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				c.noteApprovalWatcher(ctx, b)
			}
		}
	}()

	q := fmt.Sprintf("/api/control/events/stream?frames=1&chat=%s&gateway=%s&since=%d",
		url.QueryEscape(chatID), url.QueryEscape(defaultGatewayID), sinceSeq)
	resp, err := c.do(ctx, b, http.MethodGet, q, map[string]string{"Accept": "text/event-stream"}, nil)
	if err != nil {
		return streamErr(parent, ctx, err)
	}
	defer resp.Body.Close()
	if !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		return fail(CodeBackendUnavailable)
	}

	rd := bufio.NewReaderSize(resp.Body, 32<<10)
	var name string
	var data []byte
	flush := func() (done bool, err error) {
		if name == "" && data == nil {
			return false, nil
		}
		ev := Event{Name: name, Data: bytes.TrimSuffix(data, []byte("\n"))}
		name, data = "", nil
		terminal := Normalize(ev).Kind == KindTerminal
		if terminal {
			c.markRunDone(b.Profile+":"+agentID, runID)
		}
		if err := fn(ev); err != nil {
			return false, err
		}
		return terminal, nil
	}

	for {
		line, err := readLine(rd)
		idle.Reset(c.idle)
		if err != nil {
			if errors.Is(err, io.EOF) {
				_, ferr := flush()
				return ferr
			}
			return streamErr(parent, ctx, err)
		}
		switch {
		case line == "":
			done, ferr := flush()
			if ferr != nil {
				return ferr
			}
			if done {
				return nil
			}
		case strings.HasPrefix(line, ":"), strings.HasPrefix(line, "id:"), strings.HasPrefix(line, "retry:"):
			// comment, cursor, or retry directive
		case strings.HasPrefix(line, "event:"):
			name = strings.TrimSpace(line[len("event:"):])
		case strings.HasPrefix(line, "data:"):
			chunk := strings.TrimPrefix(line[len("data:"):], " ")
			if len(data)+len(chunk)+1 > maxEventData {
				return fail(CodeBackendUnavailable)
			}
			data = append(data, chunk...)
			data = append(data, '\n')
		}
	}
}

func streamErr(parent, ctx context.Context, err error) error {
	var e *Error
	if errors.As(err, &e) {
		return err
	}
	if parent.Err() != nil {
		return parent.Err()
	}
	if ctx.Err() != nil {
		return fail(CodeUpstreamTimeout)
	}
	return transportError(ctx, err)
}

func readLine(rd *bufio.Reader) (string, error) {
	var buf []byte
	for {
		part, isPrefix, err := rd.ReadLine()
		if err != nil {
			return "", err
		}
		if len(buf)+len(part) > maxLine {
			return "", fail(CodeBackendUnavailable)
		}
		buf = append(buf, part...)
		if !isPrefix {
			return string(buf), nil
		}
	}
}

// Message is one transcript turn reduced for the chat UI.
type Message struct {
	Seq         int          `json:"seq"`
	ID          string       `json:"id,omitempty"`
	Role        string       `json:"role"`
	Text        string       `json:"text"`
	CreatedAt   string       `json:"createdAt,omitempty"`
	Ref         string       `json:"ref,omitempty"`
	Tools       []ToolCall   `json:"tools,omitempty"`
	Images      int          `json:"images,omitempty"`
	Attachments []Attachment `json:"attachments,omitempty"`
}

type ToolCall struct {
	Name   string `json:"name"`
	Detail string `json:"detail,omitempty"`
}

type Attachment struct {
	AssetID   string `json:"assetId"`
	MediaType string `json:"mediaType"`
	Available bool   `json:"available"`
}

var ErrHistoryTooLarge = fail(CodeBackendUnavailable)

// Messages returns the newest limit transcript turns.
func (c *Client) Messages(ctx context.Context, b Binding, sessionID string, limit int) ([]Message, bool, error) {
	if limit <= 0 || limit > maxMessagesPerPage {
		limit = 50
	}
	all, err := c.Transcript(ctx, b, sessionID)
	if err != nil {
		return nil, false, err
	}
	if len(all) > limit {
		return all[len(all)-limit:], true, nil
	}
	return all, false, nil
}

// Transcript reads the session's turns from GET /api/control/sessions/{id}/turns.
func (c *Client) Transcript(ctx context.Context, b Binding, sessionID string) ([]Message, error) {
	if !ValidID(sessionID) {
		return nil, fail(CodeBackendUnavailable)
	}
	select {
	case c.transcripts <- struct{}{}:
		defer func() { <-c.transcripts }()
	case <-ctx.Done():
		return nil, fail(CodeUpstreamTimeout)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	sid := nourideSessionID(sessionID)
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/sessions/"+url.PathEscape(sid)+"/turns", nil, nil)
	if err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxMessagesBody+1))
	resp.Body.Close()
	if err != nil || len(raw) > maxMessagesBody {
		return nil, fail(CodeBackendUnavailable)
	}

	var doc struct {
		Earlier []struct {
			Role      string `json:"role"`
			Content   string `json:"content"`
			Timestamp int64  `json:"timestamp"`
		} `json:"earlier"`
		Turns []struct {
			ID        string `json:"id"`
			Prompt    string `json:"prompt"`
			Reply     string `json:"reply"`
			StartedAt int64  `json:"startedAt"`
			EndedAt   int64  `json:"endedAt"`
			Steps     []struct {
				Kind string `json:"kind"`
				Name string `json:"name"`
				Text string `json:"text"`
			} `json:"steps"`
		} `json:"turns"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil, fail(CodeBackendUnavailable)
	}
	var msgs []Message
	appendMsg := func(role, id, text string, ts int64, tools []ToolCall) error {
		if len(msgs) >= maxTranscriptMsgs {
			return ErrHistoryTooLarge
		}
		if len(text) > maxMessageText {
			text = text[:maxMessageText]
		}
		m := Message{
			Seq:   len(msgs),
			Role:  role,
			Text:  strings.ToValidUTF8(text, ""),
			Tools: tools,
		}
		if ValidID(id) {
			m.ID = id
		}
		if ts > 0 {
			m.CreatedAt = time.UnixMilli(ts).UTC().Format(time.RFC3339)
		}
		msgs = append(msgs, m)
		return nil
	}

	for _, e := range doc.Earlier {
		if e.Role != "user" && e.Role != "assistant" {
			continue
		}
		if err := appendMsg(e.Role, "", e.Content, e.Timestamp, nil); err != nil {
			return nil, err
		}
	}
	for _, t := range doc.Turns {
		if err := appendMsg("user", "", t.Prompt, t.StartedAt, nil); err != nil {
			return nil, err
		}
		var tools []ToolCall
		for _, st := range t.Steps {
			if st.Kind == "tool" && st.Name != "" && len(tools) < maxToolsPerReply {
				tools = append(tools, ToolCall{
					Name:   clip(st.Name, maxToolName),
					Detail: clip(redact.Clean(st.Text), maxToolDetail),
				})
			}
		}
		ts := t.EndedAt
		if ts == 0 {
			ts = t.StartedAt
		}
		if err := appendMsg("assistant", t.ID, t.Reply, ts, tools); err != nil {
			return nil, err
		}
	}
	return msgs, nil
}
