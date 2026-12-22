package nouride

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

var slugRE = regexp.MustCompile(`^u_[a-z0-9]{8,32}$`)

// ValidSlug reports whether s is a valid Antares tenant slug.
func ValidSlug(s string) bool { return slugRE.MatchString(s) }

const (
	maxHelperBody = 1 << 20
	HelperTimeout = 210 * time.Second
	// PullTimeout outlasts the provisioner's own pull budget plus its write slack so the client
	// still receives the result after a slow pull activates.
	PullTimeout = 13 * time.Minute
	MinTokenLen = 32
)

var (
	ErrRetryable      = errors.New("nouride: transient failure")
	ErrPermanent      = errors.New("nouride: permanent failure")
	ErrKeyExists      = errors.New("nouride: profile already exists")
	ErrNotProvisioned = errors.New("nouride: profile or key missing")
	ErrUnsupported    = errors.New("nouride: operation unsupported by provisioner")
	ErrCheckFailed    = errors.New("nouride: new image failed its compatibility check")
)

// Failure is a classified provisioner failure with a fixed vocabulary detail.
type Failure struct {
	Class  error
	Detail string
}

func (f *Failure) Error() string { return f.Detail }
func (f *Failure) Unwrap() error { return f.Class }

func transient(detail string) *Failure { return &Failure{ErrRetryable, detail} }
func permanent(detail string) *Failure { return &Failure{ErrPermanent, detail} }

// Credential is what nouride-provisioner returns once on /provision or /rotate.
type Credential struct {
	Profile  string
	Key      string
	Endpoint string
}

func (Credential) String() string   { return "[redacted credential]" }
func (Credential) GoString() string { return "[redacted credential]" }
func (c Credential) Format(f fmt.State, _ rune) {
	_, _ = f.Write([]byte("[redacted credential]"))
}

// Tenant toolset policy lists mirrored with tools/nouride-provisioner/policy.go.
var (
	DeniedToolsets         = []string{"exec"}
	KnownToolsets          = []string{"web", "memory", "skills", "image_gen", "video_gen", "notes", "files", "cron", "exec"}
	OfferedToolsets        = []string{"web", "memory", "skills", "image_gen", "video_gen", "notes", "files", "cron"}
	DefaultAllowedToolsets = []string{"web", "memory", "skills", "image_gen", "video_gen", "notes", "files"}
)

var toolsetTools = map[string][]string{
	"web":       {"web_search", "web_fetch"},
	"memory":    {"memory_read", "memory_write", "memory_search", "person_record", "person_notes", "memory", "person"},
	"notes":     {"notes"},
	"files":     {"read", "write", "edit", "grep"},
	"cron":      {"schedule"},
	"image_gen": {"media__image_generate"},
	"video_gen": {"media__video_generate"},
	"skills":    nil,
}

// daemonHandedTools are held by every Nouride agent with a tool, whatever its list says. 0.8.70
// writes all of them onto each list at its first start. Two of them are also policy toolsets.
var daemonHandedTools = []string{"ask_agent", "attachment_read", "mission", "work", "persona", "skill_root", "notes", "schedule"}

// handedByDaemon reports whether tool is on an agent's list because the daemon hands it out. notes
// and schedule count only as part of the full set; alone they are a grant the policy must allow.
func handedByDaemon(tool string, list []string) bool {
	if !slices.Contains(daemonHandedTools, tool) {
		return false
	}
	if tool != "notes" && tool != "schedule" {
		return true
	}
	return !slices.ContainsFunc(daemonHandedTools, func(t string) bool { return !slices.Contains(list, t) })
}

// ExpectedToolsForToolsets returns the exact allow-list of assistant tools
// permitted when allowed is granted.
func ExpectedToolsForToolsets(allowed []string) map[string]bool {
	out := make(map[string]bool)
	for _, ts := range allowed {
		for _, tool := range toolsetTools[ts] {
			out[tool] = true
		}
	}
	return out
}

func ValidateOfferedToolsets(names []string) error {
	if len(names) == 0 {
		return errors.New("allowed toolsets must not be empty")
	}
	for i, n := range names {
		if !slices.Contains(OfferedToolsets, n) {
			return errors.New("toolset " + safeName(n) + " is not offered to tenants")
		}
		if slices.Contains(names[:i], n) {
			return errors.New("toolset " + safeName(n) + " is listed twice")
		}
	}
	return nil
}

func ValidateAllowedToolsets(names []string) error {
	if len(names) == 0 {
		return errors.New("allowed toolsets must not be empty")
	}
	for _, n := range names {
		if slices.Contains(DeniedToolsets, n) {
			return errors.New("toolset " + safeName(n) + " is denied for tenants")
		}
		if !slices.Contains(KnownToolsets, n) {
			return errors.New("toolset " + safeName(n) + " is not a known toolset")
		}
	}
	return nil
}

// Policy carries the tenant policy forwarded to nouride-provisioner.
type Policy struct {
	Toolsets   []string
	ImageModel string
	VideoModel string
}

var mediaModelID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$`)

// ValidMediaModel reports whether s is empty (the default) or a valid model id.
func ValidMediaModel(s string) bool { return s == "" || mediaModelID.MatchString(s) }

func parseOrigin(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil ||
		(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("must be an http(s) origin with no path, query or credentials")
	}
	return u, nil
}

// ValidateOrigin reports whether raw is a valid http(s) origin.
func ValidateOrigin(raw string) error {
	_, err := parseOrigin(raw)
	return err
}

func noRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// Helper is a client for tools/nouride-provisioner.
type Helper struct {
	base   *url.URL
	token  string
	client *http.Client
}

// NewHelper builds a client for tools/nouride-provisioner at baseURL.
func NewHelper(baseURL, token string, client *http.Client) (*Helper, error) {
	u, err := parseOrigin(baseURL)
	if err != nil {
		return nil, errors.New("nouride: provisioner URL " + err.Error())
	}
	if len(token) < MinTokenLen {
		return nil, errors.New("nouride: provisioner token must be at least 32 characters")
	}
	if client == nil {
		client = &http.Client{Timeout: HelperTimeout}
	}
	c := *client
	c.CheckRedirect = noRedirect
	return &Helper{base: &url.URL{Scheme: u.Scheme, Host: u.Host}, token: token, client: &c}, nil
}

func (h *Helper) Provision(ctx context.Context, slug string, p Policy) (Credential, error) {
	return h.issue(ctx, "/provision", slug, p)
}

func (h *Helper) Rotate(ctx context.Context, slug string, p Policy) (Credential, error) {
	return h.issue(ctx, "/rotate", slug, p)
}

func (h *Helper) Stop(ctx context.Context, slug string) error {
	return h.action(ctx, "/stop", slug)
}

func (h *Helper) Deprovision(ctx context.Context, slug string) error {
	return h.action(ctx, "/deprovision", slug)
}

// ContainerSummary reports aggregate managed Nouride container counts from the provisioner.
type ContainerSummary struct {
	Total    int `json:"total"`
	Running  int `json:"running"`
	UpToDate int `json:"upToDate"`
	Outdated int `json:"outdated"`
}

// LastUpdate records the outcome of the most recent image pull or rollout.
type LastUpdate struct {
	At      string `json:"at"`
	Outcome string `json:"outcome"`
	Reason  string `json:"reason"`
}

// ImageStatus describes the active Nouride image and managed container rollout state.
type ImageStatus struct {
	PullTarget  string           `json:"pullTarget"`
	ActiveImage string           `json:"activeImage"`
	ImageID     string           `json:"imageId"`
	Digest      string           `json:"digest"`
	CreatedAt   string           `json:"createdAt"`
	Containers  ContainerSummary `json:"containers"`
	LastUpdate  *LastUpdate      `json:"lastUpdate,omitempty"`
}

// ImageUpdateResult is returned by the provisioner's POST /image/update.
type ImageUpdateResult struct {
	PullTarget  string `json:"pullTarget"`
	ActiveImage string `json:"activeImage"`
	ImageID     string `json:"imageId"`
	Digest      string `json:"digest"`
	CreatedAt   string `json:"createdAt"`
	Updated     bool   `json:"updated"`
}

// ImageStatus queries GET /image on nouride-provisioner.
func (h *Helper) ImageStatus(ctx context.Context) (ImageStatus, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, h.base.String()+"/image", nil)
	if err != nil {
		return ImageStatus{}, permanent("could not build helper request")
	}
	req.Header.Set("Authorization", "Bearer "+h.token)
	resp, err := h.client.Do(req)
	if err != nil {
		return ImageStatus{}, transient("provisioning helper unreachable")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxHelperBody+1))
	if err != nil || len(raw) > maxHelperBody {
		return ImageStatus{}, transient("provisioning helper sent an unreadable response")
	}
	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusNotFound:
		return ImageStatus{}, &Failure{errors.Join(ErrPermanent, ErrUnsupported), "provisioning helper does not support image updates"}
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return ImageStatus{}, permanent("provisioning helper refused our token")
	default:
		return ImageStatus{}, transient("provisioning helper failed")
	}
	var out ImageStatus
	if json.Unmarshal(raw, &out) != nil {
		return ImageStatus{}, transient("provisioning helper sent an unreadable response")
	}
	return out, nil
}

// PullImage calls POST /image/update on nouride-provisioner with the pull timeout.
func (h *Helper) PullImage(ctx context.Context) (ImageUpdateResult, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.base.String()+"/image/update", bytes.NewReader([]byte("{}")))
	if err != nil {
		return ImageUpdateResult{}, permanent("could not build helper request")
	}
	req.Header.Set("Authorization", "Bearer "+h.token)
	req.Header.Set("Content-Type", "application/json")

	c := *h.client
	if c.Timeout < PullTimeout {
		c.Timeout = PullTimeout
	}
	resp, err := c.Do(req)
	if err != nil {
		return ImageUpdateResult{}, transient("provisioning helper unreachable")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxHelperBody+1))
	if err != nil || len(raw) > maxHelperBody {
		return ImageUpdateResult{}, transient("provisioning helper sent an unreadable response")
	}
	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusNotFound:
		return ImageUpdateResult{}, &Failure{errors.Join(ErrPermanent, ErrUnsupported), "provisioning helper does not support image updates"}
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return ImageUpdateResult{}, permanent("provisioning helper refused our token")
	case resp.StatusCode == http.StatusUnprocessableEntity:
		return ImageUpdateResult{}, &Failure{errors.Join(ErrPermanent, ErrCheckFailed), "new nouride image failed its compatibility check"}
	case resp.StatusCode == http.StatusBadRequest:
		return ImageUpdateResult{}, permanent("provisioning helper rejected the request")
	default:
		return ImageUpdateResult{}, transient("provisioning helper failed")
	}
	var out ImageUpdateResult
	if json.Unmarshal(raw, &out) != nil {
		return ImageUpdateResult{}, transient("provisioning helper sent an unreadable response")
	}
	return out, nil
}

func (h *Helper) action(ctx context.Context, path, slug string) error {
	if !ValidSlug(slug) {
		return permanent("invalid profile name")
	}
	body, _ := json.Marshal(map[string]string{"slug": slug})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.base.String()+path, bytes.NewReader(body))
	if err != nil {
		return permanent("could not build helper request")
	}
	req.Header.Set("Authorization", "Bearer "+h.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.client.Do(req)
	if err != nil {
		return transient("provisioning helper unreachable")
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	switch {
	case resp.StatusCode == http.StatusOK:
		return nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return permanent("provisioning helper refused our token")
	case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusNotFound:
		return permanent("provisioning helper rejected the request")
	default:
		return transient("provisioning helper failed")
	}
}

func (h *Helper) issue(ctx context.Context, path, slug string, p Policy) (Credential, error) {
	if !ValidSlug(slug) {
		return Credential{}, permanent("invalid profile name")
	}
	if p.Toolsets != nil && ValidateOfferedToolsets(p.Toolsets) != nil {
		return Credential{}, permanent("invalid tenant tool policy")
	}
	if !ValidMediaModel(p.ImageModel) || !ValidMediaModel(p.VideoModel) {
		return Credential{}, permanent("invalid media model")
	}
	reqBody := struct {
		Slug       string   `json:"slug"`
		Toolsets   []string `json:"toolsets,omitempty"`
		ImageModel string   `json:"imageModel,omitempty"`
		VideoModel string   `json:"videoModel,omitempty"`
	}{slug, p.Toolsets, p.ImageModel, p.VideoModel}
	body, _ := json.Marshal(reqBody)
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, h.base.String()+path, bytes.NewReader(body))
	if err != nil {
		return Credential{}, permanent("could not build helper request")
	}
	hr.Header.Set("Authorization", "Bearer "+h.token)
	hr.Header.Set("Content-Type", "application/json")
	resp, err := h.client.Do(hr)
	if err != nil {
		return Credential{}, transient("provisioning helper unreachable")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxHelperBody+1))
	if err != nil || len(raw) > maxHelperBody {
		return Credential{}, transient("provisioning helper sent an unreadable response")
	}
	switch {
	case resp.StatusCode == http.StatusOK:
	case resp.StatusCode == http.StatusConflict && path == "/provision":
		return Credential{}, ErrKeyExists
	case path == "/rotate" && (resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusConflict):
		return Credential{}, &Failure{errors.Join(ErrPermanent, ErrNotProvisioned), "provisioning helper reported a missing profile or key"}
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return Credential{}, permanent("provisioning helper refused our token")
	case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusConflict:
		return Credential{}, permanent("provisioning helper rejected the request")
	default:
		return Credential{}, transient("provisioning helper failed")
	}
	var out struct {
		Profile  string `json:"profile"`
		Key      string `json:"key"`
		Endpoint string `json:"endpoint"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return Credential{}, transient("provisioning helper sent an unreadable response")
	}
	if out.Profile != slug {
		return Credential{}, permanent("provisioning helper answered for a different profile")
	}
	if len(out.Key) < 16 || strings.ContainsAny(out.Key, " \r\n\t") {
		return Credential{}, permanent("provisioning helper returned no usable key")
	}
	return Credential{Profile: out.Profile, Key: out.Key, Endpoint: out.Endpoint}, nil
}
