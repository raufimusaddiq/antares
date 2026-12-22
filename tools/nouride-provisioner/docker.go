package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"maps"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultNourideImage is the pinned vanilla Nouride image verified in Phase 0.
	DefaultNourideImage   = "ghcr.io/nouverse/nouride@sha256:2a38803454226c8014a3495df9fbda8b80fc7698926e0c473bd3bb7469da8542"
	DefaultMemoryLimit    = "256m"
	DefaultPidsLimit      = "256"
	DefaultContainerPref  = "antares-nouride-"
	DefaultModel          = "gpt-oss-20b"
	DefaultApprovalsLevel = "careful"
	opBudget              = 180 * time.Second
	pullBudget            = 12 * time.Minute
	writeSlack            = 30 * time.Second
	imageStateFile        = ".nouride-image"
	latestCheckBudget     = 10 * time.Second
	latestCheckTTL        = 15 * time.Minute
	latestRetryTTL        = time.Minute
)

// pullCommandBudget leaves four minutes of pullBudget for the inspect, preflight, persist and
// activate steps that follow a slow pull.
const pullCommandBudget = 8 * time.Minute

var (
	ErrKeyExists        = errors.New("profile already exists")
	ErrNoProfile        = errors.New("profile not found")
	ErrImageCheckFailed = errors.New("new nouride image failed its compatibility check")

	networkNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	digestRE      = regexp.MustCompile(`^[a-z0-9]+:[0-9a-f]{32,}$`)
	prefixRE      = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)
	memoryRE      = regexp.MustCompile(`^[1-9][0-9]{0,5}[bkmgBKMG]?$`)
)

// Runner executes docker CLI commands (no shell).
type Runner interface {
	Run(ctx context.Context, args ...string) (stdout, stderr string, err error)
}

type dockerRunner struct{}

func (dockerRunner) Run(ctx context.Context, args ...string) (string, string, error) {
	cmd := exec.CommandContext(ctx, "docker", args...)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	err := cmd.Run()
	return out.String(), errBuf.String(), err
}

// Config holds validated provisioner runtime settings.
type Config struct {
	Image              string
	Network            string
	TenantsDir         string
	ContainerPrefix    string
	MemoryLimit        string
	PidsLimit          string
	InferenceBaseURL   string
	InferenceAPIKey    string
	DefaultModel       string
	SmallModel         string
	HighModel          string
	FallbackModels     []string
	Timezone           string
	ApprovalsLevel     string
	MediaMCPURL        string
	MediaTokenSecret   []byte
	MediaInternalURL   string
	MediaInternalToken string
	Policy             ResolvedPolicy
}

// Validate checks all configuration fields before the server starts.
func (c *Config) Validate() error {
	if c.Image == "" {
		c.Image = DefaultNourideImage
	}
	if strings.ContainsAny(c.Image, " \r\n\t") {
		return errors.New("PROVISIONER_NOURIDE_IMAGE must not contain whitespace")
	}
	if !networkNameRE.MatchString(c.Network) {
		return errors.New("PROVISIONER_DOCKER_NETWORK is required and must be a valid Docker network name")
	}
	if c.TenantsDir == "" || !filepath.IsAbs(c.TenantsDir) {
		return errors.New("PROVISIONER_TENANTS_DIR must be an absolute path")
	}
	if c.ContainerPrefix == "" {
		c.ContainerPrefix = DefaultContainerPref
	}
	if !prefixRE.MatchString(c.ContainerPrefix) {
		return errors.New("PROVISIONER_CONTAINER_PREFIX must match ^[a-z0-9][a-z0-9_-]{0,31}$")
	}
	if c.MemoryLimit == "" {
		c.MemoryLimit = DefaultMemoryLimit
	}
	if !memoryRE.MatchString(c.MemoryLimit) {
		return errors.New("PROVISIONER_CONTAINER_MEMORY must be a valid docker memory limit (e.g. 256m)")
	}
	if c.PidsLimit == "" {
		c.PidsLimit = DefaultPidsLimit
	}
	if c.DefaultModel == "" {
		c.DefaultModel = DefaultModel
	}
	if !ValidModelID(c.DefaultModel) {
		return errors.New("PROVISIONER_DEFAULT_MODEL is not a valid model id")
	}
	if c.SmallModel != "" && !ValidModelID(c.SmallModel) {
		return errors.New("PROVISIONER_SMALL_MODEL is not a valid model id")
	}
	if c.HighModel != "" && !ValidModelID(c.HighModel) {
		return errors.New("PROVISIONER_HIGH_MODEL is not a valid model id")
	}
	for _, fm := range c.FallbackModels {
		if !ValidModelID(fm) {
			return errors.New("PROVISIONER_FALLBACK_MODELS contains an invalid model id")
		}
	}
	if c.ApprovalsLevel == "" {
		c.ApprovalsLevel = DefaultApprovalsLevel
	}
	if c.ApprovalsLevel != "careful" && c.ApprovalsLevel != "balanced" {
		return errors.New("PROVISIONER_APPROVALS_LEVEL must be careful or balanced")
	}
	base, err := validateHTTPOrigin(c.InferenceBaseURL, true)
	if err != nil {
		return errors.New("PROVISIONER_INFERENCE_BASE_URL " + err.Error())
	}
	c.InferenceBaseURL = base
	if strings.TrimSpace(c.InferenceAPIKey) == "" {
		return errors.New("PROVISIONER_INFERENCE_API_KEY is required")
	}
	if c.MediaMCPURL != "" {
		murl, err := validateHTTPOrigin(c.MediaMCPURL, true)
		if err != nil {
			return errors.New("PROVISIONER_MEDIA_MCP_URL " + err.Error())
		}
		c.MediaMCPURL = murl
		if len(c.MediaTokenSecret) < MinSecretLen {
			return errors.New("PROVISIONER_MEDIA_TOKEN_SECRET must be at least 32 characters when PROVISIONER_MEDIA_MCP_URL is set")
		}
	}
	if c.MediaInternalURL != "" {
		iurl, err := validateHTTPOrigin(c.MediaInternalURL, false)
		if err != nil {
			return errors.New("PROVISIONER_MEDIA_MCP_INTERNAL_URL " + err.Error())
		}
		c.MediaInternalURL = iurl
		if len(c.MediaInternalToken) < MinSecretLen {
			return errors.New("PROVISIONER_MEDIA_MCP_INTERNAL_TOKEN must be at least 32 characters when PROVISIONER_MEDIA_MCP_INTERNAL_URL is set")
		}
	}
	return nil
}

func validateHTTPOrigin(raw string, allowPath bool) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("must be an http(s) URL without credentials, query or fragment")
	}
	if !allowPath && u.Path != "" && u.Path != "/" {
		return "", errors.New("must be a bare origin without a path")
	}
	return strings.TrimRight(u.String(), "/"), nil
}

// Credential is the single-use response returned by /provision and /rotate.
type Credential struct {
	Profile  string `json:"profile"`
	Key      string `json:"key"`
	Endpoint string `json:"endpoint"`
}

func (Credential) String() string   { return "[redacted credential]" }
func (Credential) GoString() string { return "[redacted credential]" }

// Manager provisions, rotates, stops, and deprovisions per-user Nouride containers.
type Manager struct {
	cfg         Config
	runner      Runner
	httpClient  *http.Client
	mu          sync.RWMutex
	activeImage string
	lastUpdate  *ImageLastUpdate
	upgrading   map[string]string
	stateMu     sync.Mutex
	latestMu    sync.Mutex
	latest      registryLatest
}

type registryLatest struct {
	target    string
	digest    string
	checkedAt string
	expires   time.Time
}

// ImageLastUpdate records the outcome of the latest image update attempt.
type ImageLastUpdate struct {
	At      string `json:"at"`
	Outcome string `json:"outcome"`
	Reason  string `json:"reason"`
}

type imageState struct {
	Configured string           `json:"configured"`
	Active     string           `json:"active"`
	LastUpdate *ImageLastUpdate `json:"lastUpdate,omitempty"`
	// Upgrading maps a tenant to the image ID it ran before an upgrade that has not settled yet.
	// While an entry exists its database copy is complete and nobody has used the new image, so
	// putting the copy back loses nothing.
	Upgrading map[string]string `json:"upgrading,omitempty"`
}

// ContainerSummary reports aggregate managed Nouride container counts.
type ContainerSummary struct {
	Total    int `json:"total"`
	Running  int `json:"running"`
	UpToDate int `json:"upToDate"`
	Outdated int `json:"outdated"`
}

// ImageStatus describes the active Nouride image and managed container rollouts.
type ImageStatus struct {
	PullTarget      string           `json:"pullTarget"`
	ActiveImage     string           `json:"activeImage"`
	ImageID         string           `json:"imageId"`
	Digest          string           `json:"digest"`
	CreatedAt       string           `json:"createdAt"`
	LatestDigest    string           `json:"latestDigest"`
	LatestCheckedAt string           `json:"latestCheckedAt"`
	UpdateAvailable *bool            `json:"updateAvailable"`
	Containers      ContainerSummary `json:"containers"`
	LastUpdate      *ImageLastUpdate `json:"lastUpdate,omitempty"`
}

// ImageUpdateResult is returned by POST /image/update.
type ImageUpdateResult struct {
	PullTarget  string `json:"pullTarget"`
	ActiveImage string `json:"activeImage"`
	ImageID     string `json:"imageId"`
	Digest      string `json:"digest"`
	CreatedAt   string `json:"createdAt"`
	Updated     bool   `json:"updated"`
}

func pullTarget(configured string) string {
	ref := configured
	if i := strings.IndexByte(ref, '@'); i >= 0 {
		ref = ref[:i]
	}
	lastSlash := strings.LastIndexByte(ref, '/')
	if !strings.Contains(ref[lastSlash+1:], ":") {
		return ref + ":latest"
	}
	return ref
}

// NewManager initializes a Manager after validating cfg and creating TenantsDir.
func NewManager(cfg Config, r Runner, hc *http.Client) (*Manager, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if r == nil {
		r = dockerRunner{}
	}
	if hc == nil {
		hc = &http.Client{
			Timeout: 15 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	if err := os.MkdirAll(cfg.TenantsDir, 0o750); err != nil {
		return nil, err
	}
	probe, err := os.CreateTemp(cfg.TenantsDir, ".write-probe-*")
	if err != nil {
		return nil, fmt.Errorf("PROVISIONER_TENANTS_DIR is not writable (check systemd ReadWritePaths): %w", err)
	}
	probeName := probe.Name()
	_ = probe.Close()
	_ = os.Remove(probeName)
	active := cfg.Image
	var lastUpdate *ImageLastUpdate
	var upgrading map[string]string
	if root, err := os.OpenRoot(cfg.TenantsDir); err == nil {
		if b, err := root.ReadFile(imageStateFile); err == nil {
			var st imageState
			if json.Unmarshal(b, &st) == nil {
				upgrading = st.Upgrading
				if st.Configured == cfg.Image && st.Active != "" && !strings.ContainsAny(st.Active, " \r\n\t") {
					active = st.Active
					lastUpdate = st.LastUpdate
				}
			}
		}
		_ = root.Close()
	}
	return &Manager{cfg: cfg, runner: r, httpClient: hc, activeImage: active, lastUpdate: lastUpdate, upgrading: upgrading}, nil
}

// ActiveImage returns the image reference used for provisioning and recreating tenant containers.
func (m *Manager) ActiveImage() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.activeImage
}

func (m *Manager) LastUpdate() *ImageLastUpdate {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.lastUpdate == nil {
		return nil
	}
	cp := *m.lastUpdate
	return &cp
}

func nowRFC3339() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// updateState applies fn to the persisted state, writing the file before memory changes.
func (m *Manager) updateState(fn func(*imageState)) error {
	m.stateMu.Lock()
	defer m.stateMu.Unlock()
	m.mu.RLock()
	st := imageState{Configured: m.cfg.Image, Active: m.activeImage, LastUpdate: m.lastUpdate, Upgrading: maps.Clone(m.upgrading)}
	m.mu.RUnlock()
	fn(&st)

	root, err := os.OpenRoot(m.cfg.TenantsDir)
	if err != nil {
		return err
	}
	defer root.Close()
	data, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := writeRootFileAtomic(root, imageStateFile, append(data, '\n'), 0o640); err != nil {
		return err
	}
	m.mu.Lock()
	m.activeImage, m.lastUpdate, m.upgrading = st.Active, st.LastUpdate, st.Upgrading
	m.mu.Unlock()
	return nil
}

func (m *Manager) recordLastUpdate(outcome, reason string) {
	if err := m.updateState(func(st *imageState) {
		st.LastUpdate = &ImageLastUpdate{At: nowRFC3339(), Outcome: outcome, Reason: reason}
	}); err != nil {
		log.Printf("record image update outcome %s/%s: %v", outcome, reason, err)
	}
}

func (m *Manager) unsettledUpgrade(slug string) string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.upgrading[slug]
}

// markUpgrade records the image a tenant upgrades from; an empty oldImageID settles the upgrade.
func (m *Manager) markUpgrade(slug, oldImageID string) error {
	if m.unsettledUpgrade(slug) == oldImageID {
		return nil
	}
	return m.updateState(func(st *imageState) {
		if oldImageID == "" {
			delete(st.Upgrading, slug)
			return
		}
		if st.Upgrading == nil {
			st.Upgrading = map[string]string{}
		}
		st.Upgrading[slug] = oldImageID
	})
}

func (m *Manager) ContainerName(slug string) string {
	return m.cfg.ContainerPrefix + slug
}

func (m *Manager) Endpoint(slug string) string {
	return "http://" + m.ContainerName(slug) + ":18254"
}

func (m *Manager) Reachable(ctx context.Context) bool {
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, _, err := m.runner.Run(cctx, "info", "--format", "{{.ServerVersion}}")
	return err == nil
}

func (m *Manager) inspectImage(ctx context.Context, ref string) (id, created, digest string, err error) {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.runner.Run(cctx, "image", "inspect", "--format", "{{.Id}}|{{.Created}}|{{range .RepoDigests}}{{.}} {{end}}", ref)
	if err != nil {
		return "", "", "", err
	}
	parts := strings.SplitN(strings.TrimSpace(out), "|", 3)
	if len(parts) < 2 {
		return "", "", "", errors.New("unexpected image inspect output")
	}
	id = strings.TrimSpace(parts[0])
	created = strings.TrimSpace(parts[1])
	if len(parts) == 3 {
		if fields := strings.Fields(parts[2]); len(fields) > 0 {
			digest = fields[0]
		}
	}
	return id, created, digest, nil
}

// ImageStatus reports the active Nouride image and aggregate managed container rollout counts.
func (m *Manager) ImageStatus(ctx context.Context) (ImageStatus, error) {
	active := m.ActiveImage()
	st := ImageStatus{
		PullTarget:  pullTarget(m.cfg.Image),
		ActiveImage: active,
		LastUpdate:  m.LastUpdate(),
	}
	if id, created, digest, err := m.inspectImage(ctx, active); err == nil {
		st.ImageID = id
		st.CreatedAt = created
		st.Digest = digest
	}
	st.LatestDigest, st.LatestCheckedAt = m.registryLatestDigest(ctx, st.PullTarget)
	if st.Digest == "" { // no local digest means no comparison was made
		st.LatestCheckedAt = ""
	}
	if st.LatestDigest != "" && st.Digest != "" {
		available := digestPart(st.LatestDigest) != digestPart(st.Digest)
		st.UpdateAvailable = &available
	}

	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.runner.Run(cctx, "ps", "-a", "--filter", "label=antares.managed=true", "--format", "{{.ID}}")
	if err != nil {
		return ImageStatus{}, errors.New("failed to list managed containers")
	}
	ids := strings.Fields(out)
	if len(ids) == 0 {
		return st, nil
	}

	ictx, icancel := context.WithTimeout(ctx, 10*time.Second)
	defer icancel()
	args := append([]string{"inspect", "--format", "{{.Image}}|{{.State.Running}}"}, ids...)
	iout, _, err := m.runner.Run(ictx, args...)
	if err != nil {
		return ImageStatus{}, errors.New("failed to inspect managed containers")
	}
	for _, line := range strings.Split(strings.TrimSpace(iout), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "|", 2)
		if len(parts) != 2 {
			continue
		}
		st.Containers.Total++
		if parts[1] == "true" {
			st.Containers.Running++
		}
		if st.ImageID != "" {
			if parts[0] == st.ImageID {
				st.Containers.UpToDate++
			} else {
				st.Containers.Outdated++
			}
		}
	}
	return st, nil
}

// registryLatestDigest returns the registry's current top-level digest for pullTarget, cached for
// latestCheckTTL (a failure for latestRetryTTL). A failure leaves the digest unknown (empty) without failing ImageStatus.
func (m *Manager) registryLatestDigest(ctx context.Context, target string) (digest, checkedAt string) {
	m.latestMu.Lock()
	if m.latest.target == target && time.Now().Before(m.latest.expires) {
		digest, checkedAt = m.latest.digest, m.latest.checkedAt
		m.latestMu.Unlock()
		return digest, checkedAt
	}
	m.latestMu.Unlock()

	cctx, cancel := context.WithTimeout(ctx, latestCheckBudget)
	digest, err := m.queryRegistryDigest(cctx, target)
	cancel()
	checkedAt = ""
	if err != nil {
		log.Printf("registry check for %s: %v", target, err)
		digest = ""
	} else if digest != "" {
		checkedAt = nowRFC3339()
	}
	m.latestMu.Lock()
	ttl := latestCheckTTL
	if digest == "" {
		ttl = latestRetryTTL
	}
	m.latest = registryLatest{target: target, digest: digest, checkedAt: checkedAt, expires: time.Now().Add(ttl)}
	m.latestMu.Unlock()
	return digest, checkedAt
}

// queryRegistryDigest asks the registry for the digest of the tag Docker pulls. RepoDigests holds
// the top-level manifest (or multi-arch index) digest Docker resolved for the pull; accepting index
// media types here and reading Docker-Content-Digest compares the same top-level object, never a
// platform-specific child manifest.
func (m *Manager) queryRegistryDigest(ctx context.Context, target string) (string, error) {
	host, repo, tag, err := parseRegistryRef(target)
	if err != nil {
		return "", err
	}
	accept := strings.Join([]string{
		"application/vnd.oci.image.index.v1+json",
		"application/vnd.docker.distribution.manifest.list.v2+json",
		"application/vnd.oci.image.manifest.v1+json",
		"application/vnd.docker.distribution.manifest.v2+json",
	}, ", ")
	manifestURL := "https://" + host + "/v2/" + repo + "/manifests/" + url.PathEscape(tag)
	hc := m.httpClient
	if hc == nil {
		hc = &http.Client{Timeout: latestCheckBudget}
	}
	head := func(token string) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodHead, manifestURL, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("Accept", accept)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		return hc.Do(req)
	}
	resp, err := head("")
	if err != nil {
		return "", err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		challenge := resp.Header.Get("Www-Authenticate")
		_ = resp.Body.Close()
		token, terr := registryToken(ctx, hc, challenge)
		if terr != nil {
			return "", terr
		}
		resp, err = head(token)
		if err != nil {
			return "", err
		}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("registry answered %d", resp.StatusCode)
	}
	digest := strings.TrimSpace(resp.Header.Get("Docker-Content-Digest"))
	if !digestRE.MatchString(digest) {
		return "", errors.New("registry returned no digest")
	}
	return digest, nil
}

func registryToken(ctx context.Context, hc *http.Client, header string) (string, error) {
	challenge := strings.TrimSpace(header)
	if len(challenge) < 7 || !strings.EqualFold(challenge[:7], "Bearer ") {
		return "", errors.New("unsupported registry challenge")
	}
	params := authParams(challenge[7:])
	realm := params["realm"]
	u, err := url.Parse(realm)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return "", errors.New("registry challenge has no usable realm")
	}
	q := u.Query()
	if v := params["service"]; v != "" {
		q.Set("service", v)
	}
	if v := params["scope"]; v != "" {
		q.Set("scope", v)
	}
	u.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", err
	}
	resp, err := hc.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("registry token answered %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return "", err
	}
	var out struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return "", errors.New("registry token answer is unreadable")
	}
	token := out.Token
	if token == "" {
		token = out.AccessToken
	}
	if token == "" {
		return "", errors.New("registry returned no token")
	}
	return token, nil
}

func authParams(s string) map[string]string {
	out := map[string]string{}
	for len(s) > 0 {
		s = strings.TrimLeft(s, " ,")
		if s == "" {
			break
		}
		eq := strings.IndexByte(s, '=')
		if eq <= 0 {
			break
		}
		key := strings.ToLower(strings.TrimSpace(s[:eq]))
		s = s[eq+1:]
		var val string
		if strings.HasPrefix(s, `"`) {
			var b strings.Builder
			i := 1
			for i < len(s) {
				if s[i] == '\\' && i+1 < len(s) {
					b.WriteByte(s[i+1])
					i += 2
					continue
				}
				if s[i] == '"' {
					i++
					break
				}
				b.WriteByte(s[i])
				i++
			}
			val = b.String()
			s = s[i:]
		} else if i := strings.IndexByte(s, ','); i >= 0 {
			val = strings.TrimSpace(s[:i])
			s = s[i+1:]
		} else {
			val = strings.TrimSpace(s)
			s = ""
		}
		out[key] = val
	}
	return out
}

func parseRegistryRef(ref string) (registry, repo, tag string, err error) {
	ref = strings.TrimSpace(ref)
	if ref == "" || strings.ContainsAny(ref, " \t\r\n") {
		return "", "", "", errors.New("invalid image reference")
	}
	if i := strings.IndexByte(ref, '@'); i >= 0 {
		ref = ref[:i]
	}
	slash := strings.LastIndexByte(ref, '/')
	colon := strings.LastIndexByte(ref, ':')
	tag = "latest"
	if colon > slash {
		tag = ref[colon+1:]
		ref = ref[:colon]
	}
	if tag == "" || strings.ContainsAny(tag, "/") {
		return "", "", "", errors.New("invalid image tag")
	}
	firstSlash := strings.IndexByte(ref, '/')
	if firstSlash < 0 {
		registry, repo = "registry-1.docker.io", "library/"+ref
	} else {
		first := ref[:firstSlash]
		if strings.ContainsAny(first, ".:") || first == "localhost" {
			registry, repo = first, ref[firstSlash+1:]
			if registry == "docker.io" || registry == "index.docker.io" {
				registry = "registry-1.docker.io"
			}
		} else {
			registry, repo = "registry-1.docker.io", ref
			if !strings.Contains(repo, "/") {
				repo = "library/" + repo
			}
		}
	}
	if registry == "" || repo == "" || strings.ContainsAny(repo, " \t\r\n") {
		return "", "", "", errors.New("invalid image reference")
	}
	return registry, repo, tag, nil
}

func digestPart(s string) string {
	if i := strings.LastIndexByte(s, '@'); i >= 0 {
		return s[i+1:]
	}
	return s
}

// PullImage pulls the configured Nouride pull target, preflights it, persists its resolved
// digest, and activates it.
func (m *Manager) PullImage(ctx context.Context) (ImageUpdateResult, error) {
	prevActive := m.ActiveImage()

	target := pullTarget(m.cfg.Image)
	pctx, cancel := context.WithTimeout(ctx, pullCommandBudget)
	_, _, err := m.runner.Run(pctx, "pull", target)
	cancel()
	if err != nil {
		m.recordLastUpdate("failed", "pull_failed")
		return ImageUpdateResult{}, errors.New("failed to pull nouride image")
	}

	imageID, created, digest, err := m.inspectImage(ctx, target)
	if err != nil || imageID == "" {
		m.recordLastUpdate("failed", "inspect_failed")
		return ImageUpdateResult{}, errors.New("failed to inspect pulled nouride image")
	}
	if err := m.preflight(ctx, imageID); err != nil {
		if ctx.Err() != nil {
			m.recordLastUpdate("failed", "check_unfinished")
			return ImageUpdateResult{}, errors.New("nouride image check ran out of time")
		}
		log.Printf("nouride image %s rejected: %v", imageID, err)
		m.recordLastUpdate("failed", "check_failed")
		return ImageUpdateResult{}, ErrImageCheckFailed
	}
	nextActive := digest
	if nextActive == "" {
		nextActive = target
	}
	if err := m.updateState(func(st *imageState) {
		st.Active = nextActive
		st.LastUpdate = &ImageLastUpdate{At: nowRFC3339(), Outcome: "ok"}
	}); err != nil {
		return ImageUpdateResult{}, fmt.Errorf("persist active image: %w", err)
	}

	return ImageUpdateResult{
		PullTarget:  target,
		ActiveImage: nextActive,
		ImageID:     imageID,
		Digest:      digest,
		CreatedAt:   created,
		Updated:     nextActive != prevActive,
	}, nil
}

const preflightScript = `const tok=(await Bun.file("/app/.nouride/data/.control-token").text()).trim();
const base="http://127.0.0.1:18254";
const get=async(p,h)=>{const r=await fetch(base+p,h?{headers:{"x-nouride-token":tok}}:{});let b=null;try{b=await r.json()}catch{}return {code:r.status,body:b}};
const health=await get("/health",false);
const status=await get("/api/control/status",true);
const memory=await get("/api/control/memory/agents/assistant",true);
console.log(JSON.stringify({health:{code:health.code,body:health.body&&{status:health.body.status,eventProtocol:health.body.eventProtocol}},status:{code:status.code,body:{agents:(status.body&&status.body.agents||[]).map(a=>({id:a.id,enabled:a.enabled===true,everyTool:a.everyTool===true,tools:a.tools||[]}))}},memory:{code:memory.code}}));`

// legacyTools are the pre-0.8.70 names; preflight still accepts them from an older image,
// but configs only write the current names.
var legacyTools = []string{"memory_read", "memory_search", "person_record", "person_notes"}

// legacyAliases maps a current memory/person tool to the old names it replaced.
var legacyAliases = map[string][]string{
	"memory": {"memory_read", "memory_search"},
	"person": {"person_record", "person_notes"},
}

// preflightGrantedTools is what the preflight tenant's assistant is given: every offered toolset.
var preflightGrantedTools = func() []string {
	pol, err := ResolvePolicy(offeredToolsets)
	if err != nil {
		panic(err)
	}
	return pol.NourideTools
}()

// preflightAcceptedTools mirrors what Antares' verifier accepts: the granted tools under either
// name, the media server's tools, and the tools the daemon hands every agent.
var preflightAcceptedTools = func() map[string]bool {
	out := map[string]bool{"media__image_generate": true, "media__video_generate": true}
	for _, tool := range slices.Concat(preflightGrantedTools, legacyTools, assistantHandedTools) {
		out[tool] = true
	}
	return out
}()

func validatePreflightOutput(raw []byte) error {
	var out struct {
		Health struct {
			Code int `json:"code"`
			Body struct {
				Status        string `json:"status"`
				EventProtocol string `json:"eventProtocol"`
			} `json:"body"`
		} `json:"health"`
		Status struct {
			Code int `json:"code"`
			Body struct {
				Agents []struct {
					ID        string   `json:"id"`
					Enabled   bool     `json:"enabled"`
					EveryTool bool     `json:"everyTool"`
					Tools     []string `json:"tools"`
				} `json:"agents"`
			} `json:"body"`
		} `json:"status"`
		Memory struct {
			Code int `json:"code"`
		} `json:"memory"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return errors.New("probe output is not the expected JSON")
	}
	if h := out.Health; h.Code != http.StatusOK || h.Body.Status != "ok" || !strings.HasPrefix(h.Body.EventProtocol, "1.") {
		return fmt.Errorf("health answered %d with event protocol %q", h.Code, h.Body.EventProtocol)
	}
	if out.Status.Code != http.StatusOK {
		return fmt.Errorf("control status answered %d", out.Status.Code)
	}
	assistant := false
	for _, agent := range out.Status.Body.Agents {
		if !agent.Enabled {
			continue
		}
		if agent.EveryTool {
			return fmt.Errorf("agent %q has every tool", agent.ID)
		}
		for _, tool := range agent.Tools {
			if !preflightAcceptedTools[tool] {
				return fmt.Errorf("agent %q lists unknown tool %q", agent.ID, tool)
			}
		}
		if agent.ID != "assistant" {
			continue
		}
		assistant = true
		for _, tool := range preflightGrantedTools {
			found := slices.Contains(agent.Tools, tool)
			for _, alias := range legacyAliases[tool] {
				if slices.Contains(agent.Tools, alias) {
					found = true
				}
			}
			if !found {
				return fmt.Errorf("assistant lost granted tool %q", tool)
			}
		}
	}
	if !assistant {
		return errors.New("assistant is missing or disabled")
	}
	if out.Memory.Code != http.StatusOK {
		return fmt.Errorf("memory answered %d", out.Memory.Code)
	}
	return nil
}

// preflightSlug is fixed so a run cut short is cleaned up by the next one. Image updates are
// serialised, and the API refuses this slug.
const preflightSlug = "u_preflight"

// preflight boots a candidate image on a throwaway tenant without network access and checks the
// contract Antares relies on.
func (m *Manager) preflight(ctx context.Context, image string) error {
	if err := m.runPreflight(ctx, image); err != nil {
		return fmt.Errorf("%w: %v", ErrImageCheckFailed, err)
	}
	return nil
}

func (m *Manager) runPreflight(ctx context.Context, image string) error {
	clean := func(ctx context.Context) error {
		return errors.Join(m.forceRemoveContainer(ctx, preflightSlug), m.removeTenantDir(ctx, preflightSlug))
	}
	if err := clean(ctx); err != nil {
		return err
	}
	defer func() {
		cctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 45*time.Second)
		defer cancel()
		if err := clean(cctx); err != nil {
			log.Printf("remove preflight tenant: %v", err)
		}
	}()

	pol, err := ResolvePolicy(offeredToolsets)
	if err != nil {
		return err
	}
	key, err := newHexKey()
	if err != nil {
		return errors.New("key generation failed")
	}
	if err := m.seedTenantDir(preflightSlug, key, pol, false); err != nil {
		return err
	}
	if err := m.startPreflightContainer(ctx, preflightSlug, image, pol); err != nil {
		return err
	}
	if err := m.waitHealthy(ctx, preflightSlug); err != nil {
		return err
	}
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, _, err := m.runner.Run(cctx, "exec", m.ContainerName(preflightSlug), "bun", "-e", preflightScript)
	if err != nil {
		return errors.New("probe did not run")
	}
	return validatePreflightOutput([]byte(out))
}

func (m *Manager) Exists(ctx context.Context, slug string) (bool, error) {
	if err := ValidateSlug(slug); err != nil {
		return false, err
	}
	root, err := os.OpenRoot(m.cfg.TenantsDir)
	if err == nil {
		defer root.Close()
		if _, err := root.Stat(slug); err == nil {
			return true, nil
		}
	}
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.runner.Run(cctx, "inspect", "--format", "{{.State.Status}}", m.ContainerName(slug))
	if err == nil && strings.TrimSpace(out) != "" {
		return true, nil
	}
	return false, nil
}

// Provision creates a brand-new per-user Nouride container and returns its control token once.
func (m *Manager) Provision(ctx context.Context, slug string, pol ResolvedPolicy) (Credential, error) {
	if err := ValidateSlug(slug); err != nil {
		return Credential{}, err
	}
	exists, err := m.Exists(ctx, slug)
	if err != nil {
		return Credential{}, err
	}
	if exists {
		return Credential{}, ErrKeyExists
	}

	key, err := newHexKey()
	if err != nil {
		return Credential{}, errors.New("key generation failed")
	}
	if err := m.seedTenantDir(slug, key, pol, false); err != nil {
		_ = m.removeTenantDir(ctx, slug)
		return Credential{}, fmt.Errorf("seed tenant config: %w", err)
	}
	if err := m.startContainer(ctx, slug, pol); err != nil {
		_ = m.forceRemoveContainer(ctx, slug)
		_ = m.removeTenantDir(ctx, slug)
		return Credential{}, err
	}
	if err := m.waitHealthy(ctx, slug); err != nil {
		_ = m.forceRemoveContainer(ctx, slug)
		_ = m.removeTenantDir(ctx, slug)
		return Credential{}, err
	}
	if err := m.reapplyPolicy(ctx, slug, key, pol, m.ActiveImage()); err != nil {
		_ = m.forceRemoveContainer(ctx, slug)
		_ = m.removeTenantDir(ctx, slug)
		return Credential{}, err
	}
	return Credential{Profile: slug, Key: key, Endpoint: m.Endpoint(slug)}, nil
}

// Rotate replaces the control token and refreshes policy/MCP config while keeping user state.
func (m *Manager) Rotate(ctx context.Context, slug string, pol ResolvedPolicy) (Credential, error) {
	if err := ValidateSlug(slug); err != nil {
		return Credential{}, err
	}
	exists, err := m.Exists(ctx, slug)
	if err != nil {
		return Credential{}, err
	}
	if !exists {
		return Credential{}, ErrNoProfile
	}
	if err := m.verifyManagedIfPresent(ctx, slug); err != nil {
		return Credential{}, err
	}

	activeRef := m.ActiveImage()
	unsettled := m.unsettledUpgrade(slug)
	oldImageID, err := m.containerImageID(ctx, slug)
	if err != nil {
		return Credential{}, err
	}
	upgrade := false
	if oldImageID != "" {
		// An active image that cannot be read counts as different: the upgrade path is the safe one.
		activeID, _, _, err := m.inspectImage(ctx, activeRef)
		upgrade = err != nil || activeID != oldImageID
	}
	if unsettled != "" && oldImageID != "" && !upgrade && m.healthy(ctx, slug) {
		// The upgrade worked and only settling it was cut short. Scheduled jobs may have run since,
		// so the copy is stale.
		if err := m.markUpgrade(slug, ""); err != nil {
			return Credential{}, fmt.Errorf("settle upgrade: %w", err)
		}
		m.removeDBCopy(ctx, slug, unsettled)
		unsettled = ""
	}

	key, err := newHexKey()
	if err != nil {
		return Credential{}, errors.New("key generation failed")
	}
	if err := m.seedTenantPreservingSoul(ctx, slug, key, pol, activeRef); err != nil {
		return Credential{}, fmt.Errorf("update tenant config: %w", err)
	}
	cred := Credential{Profile: slug, Key: key, Endpoint: m.Endpoint(slug)}

	if unsettled != "" {
		// An earlier upgrade was cut short, so the database may be migrated or half restored. Not
		// when the old image's container is there: it is removed before the database changes and
		// created again only after the restore.
		if err := m.fallBack(ctx, slug, key, pol, unsettled, oldImageID != unsettled); err != nil {
			return Credential{}, err
		}
		return cred, nil
	}
	if !upgrade {
		if oldImageID == "" {
			// Without a container nothing tells which image ran last, so there is none to fall back
			// to. The copy is the restore point if this image cannot use the database.
			if err := m.runTenantHelper(ctx, slug, activeRef, keepDBScript); err != nil {
				return Credential{}, fmt.Errorf("copy tenant database: %w", err)
			}
		}
		_ = m.stopContainer(ctx, slug)
		_ = m.forceRemoveContainer(ctx, slug)
		if err := m.startHealthy(ctx, slug, pol, activeRef); err != nil {
			return Credential{}, err
		}
		if oldImageID == "" {
			// This can be the image's first start for the tenant.
			if err := m.reapplyPolicy(ctx, slug, key, pol, activeRef); err != nil {
				return Credential{}, err
			}
			m.removeDBCopy(ctx, slug, activeRef)
		}
		return cred, nil
	}

	// The old container stays until the copy is recorded: it is what tells a retry the old image.
	if err := m.stopContainer(ctx, slug); err != nil {
		return Credential{}, err
	}
	err = m.runTenantHelper(ctx, slug, oldImageID, backupDBScript)
	if err == nil {
		err = m.markUpgrade(slug, oldImageID)
	}
	if err != nil {
		log.Printf("tenant %s keeps its image, database copy failed: %v", slug, err)
		// Started again rather than recreated, so there is never a moment without a container to
		// tell a retry the old image.
		if err := m.startAgain(ctx, slug); err != nil {
			return Credential{}, err
		}
		m.recordLastUpdate("kept_old", "copy_failed")
		return cred, nil
	}

	err = m.forceRemoveContainer(ctx, slug)
	if err == nil {
		err = m.startHealthy(ctx, slug, pol, activeRef)
	}
	if err == nil {
		err = m.reapplyPolicy(ctx, slug, key, pol, activeRef)
	}
	if err != nil {
		log.Printf("tenant %s goes back to its old image: %v", slug, err)
		if err := m.fallBack(ctx, slug, key, pol, oldImageID, true); err != nil {
			return Credential{}, err
		}
		return cred, nil
	}
	if err := m.markUpgrade(slug, ""); err != nil {
		return Credential{}, fmt.Errorf("settle upgrade: %w", err)
	}
	m.removeDBCopy(ctx, slug, oldImageID)
	return cred, nil
}

// fallBack puts a tenant back on the image and database it had before an unsettled upgrade. Every
// step can be repeated: the upgrade stays unsettled until the old image is healthy again.
func (m *Manager) fallBack(ctx context.Context, slug, key string, pol ResolvedPolicy, oldImageID string, restore bool) error {
	_ = m.stopContainer(ctx, slug)
	if err := m.forceRemoveContainer(ctx, slug); err != nil {
		return err
	}
	if restore {
		if err := m.runTenantHelper(ctx, slug, oldImageID, restoreDBScript); err != nil {
			return fmt.Errorf("restore tenant database: %w", err)
		}
	}
	// The new image may have rewritten the agent configs.
	if err := m.seedTenantPreservingSoul(ctx, slug, key, pol, oldImageID); err != nil {
		return fmt.Errorf("update tenant config: %w", err)
	}
	if err := m.startHealthy(ctx, slug, pol, oldImageID); err != nil {
		return err
	}
	if err := m.markUpgrade(slug, ""); err != nil {
		return fmt.Errorf("settle upgrade: %w", err)
	}
	m.recordLastUpdate("kept_old", "tenant_kept_old")
	m.removeDBCopy(ctx, slug, oldImageID)
	return nil
}

func (m *Manager) startHealthy(ctx context.Context, slug string, pol ResolvedPolicy, image string) error {
	if err := m.startContainerImage(ctx, slug, pol, image); err != nil {
		return err
	}
	return m.waitHealthy(ctx, slug)
}

func (m *Manager) startAgain(ctx context.Context, slug string) error {
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if _, _, err := m.runner.Run(cctx, "start", m.ContainerName(slug)); err != nil {
		return errors.New("failed to start nouride container")
	}
	return m.waitHealthy(ctx, slug)
}

// reapplyPolicy writes the configs again after an image's first start for a tenant. Nouride 0.8.70
// adds the tools it hands out to every list at that start, once: notes and schedule whatever the
// policy says, and all of them to blog-check, which is meant to have web tools only.
func (m *Manager) reapplyPolicy(ctx context.Context, slug, key string, pol ResolvedPolicy, image string) error {
	if err := m.stopContainer(ctx, slug); err != nil {
		return err
	}
	if err := m.seedTenantPreservingSoul(ctx, slug, key, pol, image); err != nil {
		return fmt.Errorf("update tenant config: %w", err)
	}
	return m.startAgain(ctx, slug)
}

// seedTenantPreservingSoul rewrites the tenant's config; image runs the chown when the container
// user owns the files.
func (m *Manager) seedTenantPreservingSoul(ctx context.Context, slug, key string, pol ResolvedPolicy, image string) error {
	err := m.seedTenantDir(slug, key, pol, true)
	if err != nil && errors.Is(err, fs.ErrPermission) {
		if rerr := m.reclaimTenantDir(ctx, slug, image); rerr == nil {
			err = m.seedTenantDir(slug, key, pol, true)
		}
	}
	return err
}

// containerImageID returns the image ID of the tenant's container, or "" when it has none.
func (m *Manager) containerImageID(ctx context.Context, slug string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, stderr, err := m.runner.Run(cctx, "inspect", "--format", "{{.Image}}", m.ContainerName(slug))
	if err != nil {
		if strings.Contains(strings.ToLower(stderr), "no such") {
			return "", nil
		}
		return "", errors.New("failed to inspect tenant container")
	}
	return strings.TrimSpace(out), nil
}

const (
	// The copy gets its final name only once complete.
	backupDBScript = `set -e
cd /target
rm -rf .nouride-db-backup .nouride-db-backup.tmp
mkdir -m 700 .nouride-db-backup.tmp
cp -p data/nouride.db .nouride-db-backup.tmp/
for f in nouride.db-wal nouride.db-shm; do
  if [ -f "data/$f" ]; then cp -p "data/$f" .nouride-db-backup.tmp/; fi
done
sync
mv .nouride-db-backup.tmp .nouride-db-backup`
	// A tenant that never started has no database, and a copy from an earlier failed try is the
	// older, better one.
	keepDBScript = `cd /target
if [ ! -f data/nouride.db ] || [ -f .nouride-db-backup/nouride.db ]; then exit 0; fi
` + backupDBScript
	restoreDBScript = `set -e
cd /target
[ -f .nouride-db-backup/nouride.db ]
rm -f data/nouride.db data/nouride.db-wal data/nouride.db-shm
cp -p .nouride-db-backup/nouride.db* data/
chown 1000:1000 data/nouride.db*
sync`
	cleanupDBScript = `rm -rf /target/.nouride-db-backup /target/.nouride-db-backup.tmp`
)

func (m *Manager) removeDBCopy(ctx context.Context, slug, image string) {
	if err := m.runTenantHelper(ctx, slug, image, cleanupDBScript); err != nil {
		log.Printf("tenant %s database copy was not removed: %v", slug, err)
	}
}

// dbCopyBudget is generous for tenant databases, which are tens of megabytes. A copy or restore that
// also runs out of opBudget is repeated from the start by the next rotate.
const dbCopyBudget = 90 * time.Second

func (m *Manager) runTenantHelper(ctx context.Context, slug, image, script string) error {
	name := m.ContainerName(slug) + ".db"
	target := filepath.Join(m.cfg.TenantsDir, slug)
	cctx, cancel := context.WithTimeout(ctx, dbCopyBudget)
	defer cancel()
	_, _, err := m.runner.Run(cctx, "run", "--rm", "--name", name, "--network", "none", "--entrypoint", "sh", "-v", target+":/target", image, "-c", script)
	if err != nil {
		// Killing the docker client leaves the helper running; it must not touch the files later.
		rctx, rcancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer rcancel()
		_, _, _ = m.runner.Run(rctx, "rm", "-f", name)
		return errors.New("tenant helper command failed")
	}
	return nil
}

// Stop halts a managed tenant container without deleting its data.
func (m *Manager) Stop(ctx context.Context, slug string) error {
	if err := ValidateSlug(slug); err != nil {
		return err
	}
	if err := m.verifyManagedIfPresent(ctx, slug); err != nil {
		return err
	}
	return m.stopContainer(ctx, slug)
}

// Deprovision removes the tenant container, media files, and tenant directory.
func (m *Manager) Deprovision(ctx context.Context, slug string) error {
	if err := ValidateSlug(slug); err != nil {
		return err
	}
	if err := m.verifyManagedIfPresent(ctx, slug); err != nil {
		return err
	}
	if err := m.forceRemoveContainer(ctx, slug); err != nil {
		return err
	}
	if err := m.deleteMediaBucket(ctx, slug); err != nil {
		return err
	}
	// Before the directory: a mark without its database copy could never be settled.
	if err := m.markUpgrade(slug, ""); err != nil {
		return err
	}
	return m.removeTenantDir(ctx, slug)
}

func (m *Manager) verifyManagedIfPresent(ctx context.Context, slug string) error {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, _, err := m.runner.Run(cctx, "inspect", "--format", "{{index .Config.Labels \"antares.managed\"}}|{{index .Config.Labels \"antares.tenant\"}}", m.ContainerName(slug))
	if err != nil {
		return nil // container absent
	}
	parts := strings.SplitN(strings.TrimSpace(out), "|", 2)
	if len(parts) != 2 || parts[0] != "true" || parts[1] != slug {
		return errors.New("refusing to touch unmanaged container")
	}
	return nil
}

func (m *Manager) stopContainer(ctx context.Context, slug string) error {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	_, stderr, err := m.runner.Run(cctx, "stop", "-t", "10", m.ContainerName(slug))
	if err != nil && !strings.Contains(strings.ToLower(stderr), "no such container") {
		return errors.New("failed to stop tenant container")
	}
	return nil
}

func (m *Manager) forceRemoveContainer(ctx context.Context, slug string) error {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	_, stderr, err := m.runner.Run(cctx, "rm", "-f", m.ContainerName(slug))
	if err != nil && !strings.Contains(strings.ToLower(stderr), "no such container") {
		return errors.New("failed to remove tenant container")
	}
	return nil
}

func (m *Manager) containerRunArgs(name, tenantHostDir, slug, image, network, restart, inferenceKey string, pol ResolvedPolicy, managed bool) ([]string, error) {
	args := []string{
		"run", "-d",
		"--name", name,
		"--hostname", name,
		"--network", network,
	}
	if restart != "" {
		args = append(args, "--restart", restart)
	}
	args = append(args,
		"--memory", m.cfg.MemoryLimit,
		"--pids-limit", m.cfg.PidsLimit,
	)
	if managed {
		args = append(args,
			"--label", "antares.managed=true",
			"--label", "antares.tenant="+slug,
		)
	}
	args = append(args,
		"--security-opt", "no-new-privileges:true",
		"--cap-drop", "ALL",
		// DAC_OVERRIDE is required briefly at boot for Nouride's root entrypoint to traverse and
		// chown host-seeded 0750/0640 dirs to bun:bun before `exec su-exec bun` drops all caps.
		"--cap-add", "DAC_OVERRIDE",
		"--cap-add", "CHOWN",
		"--cap-add", "SETUID",
		"--cap-add", "SETGID",
		"--cap-add", "FOWNER",
		"-v", tenantHostDir+":/app/.nouride",
		"-e", "NOURIDE_SYSTEM_PACKAGES=off",
		"-e", "KENARI_API_KEY="+inferenceKey,
	)
	if m.cfg.Timezone != "" {
		args = append(args, "-e", "TZ="+m.cfg.Timezone)
	}
	if m.cfg.MediaMCPURL != "" && pol.MediaMCPOn {
		mcpTok, err := MintMediaToken(m.cfg.MediaTokenSecret, slug)
		if err != nil {
			return nil, err
		}
		args = append(args, "-e", "MEDIA_MCP_TOKEN="+mcpTok)
	}
	args = append(args, image)
	return args, nil
}

func (m *Manager) startContainer(ctx context.Context, slug string, pol ResolvedPolicy) error {
	return m.startContainerImage(ctx, slug, pol, m.ActiveImage())
}

func (m *Manager) startContainerImage(ctx context.Context, slug string, pol ResolvedPolicy, image string) error {
	name := m.ContainerName(slug)
	args, err := m.containerRunArgs(name, filepath.Join(m.cfg.TenantsDir, slug), slug, image, m.cfg.Network, "unless-stopped", m.cfg.InferenceAPIKey, pol, true)
	if err != nil {
		return err
	}
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if _, _, err := m.runner.Run(cctx, args...); err != nil {
		return errors.New("failed to start nouride container")
	}
	return nil
}

func (m *Manager) startPreflightContainer(ctx context.Context, slug string, image string, pol ResolvedPolicy) error {
	name := m.ContainerName(slug)
	args, err := m.containerRunArgs(name, filepath.Join(m.cfg.TenantsDir, slug), slug, image, "none", "", "sk-preflight-dummy", pol, false)
	if err != nil {
		return err
	}
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if _, _, err := m.runner.Run(cctx, args...); err != nil {
		return errors.New("failed to start preflight container")
	}
	return nil
}

func (m *Manager) healthy(ctx context.Context, slug string) bool {
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, _, err := m.runner.Run(
		cctx,
		"exec", m.ContainerName(slug),
		"bun", "-e", `const r=await fetch("http://127.0.0.1:18254/health");const j=await r.json();if(!r.ok||j.status!=="ok")process.exit(1);`,
	)
	return err == nil
}

func (m *Manager) waitHealthy(ctx context.Context, slug string) error {
	deadline := time.Now().Add(45 * time.Second)
	for {
		if time.Now().After(deadline) || ctx.Err() != nil {
			return errors.New("nouride container did not become healthy in time")
		}
		if m.healthy(ctx, slug) {
			return nil
		}
		select {
		case <-ctx.Done():
			return errors.New("nouride container health check cancelled")
		case <-time.After(500 * time.Millisecond):
		}
	}
}

func (m *Manager) deleteMediaBucket(ctx context.Context, slug string) error {
	if m.cfg.MediaInternalURL == "" {
		return nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, m.cfg.MediaInternalURL+"/internal/tenants/"+url.PathEscape(slug), nil)
	if err != nil {
		return errors.New("failed to build media cleanup request")
	}
	req.Header.Set("Authorization", "Bearer "+m.cfg.MediaInternalToken)
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return errors.New("media-mcp unreachable during deprovision")
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	return fmt.Errorf("media-mcp cleanup failed (HTTP %d)", resp.StatusCode)
}

func (m *Manager) seedTenantDir(slug, controlToken string, pol ResolvedPolicy, preserveSoul bool) error {
	root, err := os.OpenRoot(m.cfg.TenantsDir)
	if err != nil {
		return err
	}
	defer root.Close()

	if err := root.Mkdir(slug, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	tRoot, err := root.OpenRoot(slug)
	if err != nil {
		return err
	}
	defer tRoot.Close()

	for _, sub := range []string{"data", "agents", "agents/assistant", "agents/blog-check", "workspace", "workspace/shared"} {
		if err := tRoot.Mkdir(sub, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
			return err
		}
	}

	if err := writeRootFileAtomic(tRoot, "config.toml", m.renderDaemonConfig(slug, pol), 0o640); err != nil {
		return err
	}
	if err := writeRootFileAtomic(tRoot, "agents/assistant/IDENTITY.md", renderIdentityMD(), 0o640); err != nil {
		return err
	}
	if !preserveSoul || fileMissing(tRoot, "agents/assistant/SOUL.md") {
		if err := writeRootFileAtomic(tRoot, "agents/assistant/SOUL.md", renderSoulMD(), 0o640); err != nil {
			return err
		}
	}
	if err := writeRootFileAtomic(tRoot, "agents/assistant/config.toml", m.renderAgentConfig(pol), 0o640); err != nil {
		return err
	}
	if err := writeRootFileAtomic(tRoot, "agents/blog-check/IDENTITY.md", renderBlogCheckIdentityMD(), 0o640); err != nil {
		return err
	}
	if !preserveSoul || fileMissing(tRoot, "agents/blog-check/SOUL.md") {
		if err := writeRootFileAtomic(tRoot, "agents/blog-check/SOUL.md", renderSoulMD(), 0o640); err != nil {
			return err
		}
	}
	if err := writeRootFileAtomic(tRoot, "agents/blog-check/config.toml", m.renderBlogCheckConfig(pol), 0o640); err != nil {
		return err
	}
	if m.cfg.MediaMCPURL != "" {
		if err := writeRootFileAtomic(tRoot, "agents/mcp.toml", m.renderMCPLibrary(), 0o640); err != nil {
			return err
		}
		if err := writeRootFileAtomic(tRoot, "agents/assistant/mcp.toml", renderAgentMCP(pol.MediaMCPOn), 0o640); err != nil {
			return err
		}
		if err := writeRootFileAtomic(tRoot, "agents/blog-check/mcp.toml", renderAgentMCP(false), 0o640); err != nil {
			return err
		}
	}
	if err := writeRootFileAtomic(tRoot, "data/.control-token", []byte(controlToken+"\n"), 0o640); err != nil {
		return err
	}
	return nil
}

func (m *Manager) reclaimTenantDir(ctx context.Context, slug, image string) error {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	target := filepath.Join(m.cfg.TenantsDir, slug)
	chownArg := fmt.Sprintf("%d:%d", os.Getuid(), os.Getgid())
	_, _, err := m.runner.Run(cctx, "run", "--rm", "--entrypoint", "chown", "-v", target+":/target", image, "-R", chownArg, "/target")
	return err
}

func (m *Manager) removeTenantDir(ctx context.Context, slug string) error {
	root, err := os.OpenRoot(m.cfg.TenantsDir)
	if err != nil {
		return err
	}
	defer root.Close()

	err = root.RemoveAll(slug)
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	// If container UID 1000 owns inner files, clear contents via disposable container, then remove directory.
	if errors.Is(err, fs.ErrPermission) {
		cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		target := filepath.Join(m.cfg.TenantsDir, slug)
		_, _, derr := m.runner.Run(cctx, "run", "--rm", "--entrypoint", "sh", "-v", target+":/cleanup", m.ActiveImage(), "-c", "rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?* 2>/dev/null || true")
		if derr != nil {
			return errors.New("failed to clean tenant directory")
		}
		if err2 := root.RemoveAll(slug); err2 != nil && !errors.Is(err2, fs.ErrNotExist) {
			return err2
		}
		return nil
	}
	return err
}

func fileMissing(root *os.Root, rel string) bool {
	_, err := root.Stat(rel)
	return errors.Is(err, fs.ErrNotExist)
}

func writeRootFileAtomic(root *os.Root, rel string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(rel)
	base := filepath.Base(rel)
	targetRoot := root
	if dir != "." {
		sub, err := root.OpenRoot(dir)
		if err != nil {
			return err
		}
		defer sub.Close()
		targetRoot = sub
	}
	tmp := ".tmp-" + base
	f, err := targetRoot.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil {
		_ = targetRoot.Remove(tmp)
		return werr
	}
	if cerr != nil {
		_ = targetRoot.Remove(tmp)
		return cerr
	}
	if err := targetRoot.Rename(tmp, base); err != nil {
		_ = targetRoot.Remove(tmp)
		return err
	}
	return nil
}

func (m *Manager) renderDaemonConfig(slug string, pol ResolvedPolicy) []byte {
	tzLine := ""
	if m.cfg.Timezone != "" {
		tzLine = fmt.Sprintf("timezone = %q\n", m.cfg.Timezone)
	}
	var llmExtra, contextExtra strings.Builder
	if m.cfg.SmallModel != "" {
		fmt.Fprintf(&llmExtra, "small_model = %q\n", m.cfg.SmallModel)
		contextExtra.WriteString("\n[llm.context]\nsummary_model = \"small\"\n")
	}
	if m.cfg.HighModel != "" {
		fmt.Fprintf(&llmExtra, "high_model = %q\n", m.cfg.HighModel)
	}
	if len(m.cfg.FallbackModels) > 0 {
		fb := make([]string, len(m.cfg.FallbackModels))
		for i, model := range m.cfg.FallbackModels {
			fb[i] = fmt.Sprintf(`{ provider = "kenari", model = %q }`, model)
		}
		fmt.Fprintf(&llmExtra, "fallbacks = [%s]\n", strings.Join(fb, ", "))
	}
	return []byte(fmt.Sprintf(`[daemon]
name = %q
log_level = "info"
data_dir = "./.nouride/data"
agents_dir = "./.nouride/agents"
workspace_dir = "./.nouride/workspace"
%sbackup_keep = 0

[control]
enabled = true
chat = true

[dashboard]
enabled = true
host = "0.0.0.0"
port = 18254

[providers.kenari]
kind = "openai"
base_url = %q
api_key = "kenari_api_key"
identify = true
headers = { "x-tenant" = %q }

[llm.defaults]
provider = "kenari"
model = %q
%smax_tokens = 0
%s
[llm.limits]
max_tokens_per_turn = 1048576

[security]
approvals = %q
tool_timeout_ms = 300000

[security.access]
mode = "pair"

[security.web]
allow_private_urls = false

[cron]
enabled = %t

[mcp_server]
enabled = false
`, "antares-"+slug, tzLine, m.cfg.InferenceBaseURL, slug, m.cfg.DefaultModel, llmExtra.String(), contextExtra.String(), m.cfg.ApprovalsLevel, pol.CronEnabled))
}

func renderIdentityMD() []byte {
	return []byte("# IDENTITY\n\n- **Name:** Assistant\n- **Headline:** Personal Antares assistant\n- **Emoji:** 🤖\n- **Bio:** Private personal assistant provisioned by Antares.\n")
}

func renderBlogCheckIdentityMD() []byte {
	return []byte("# IDENTITY\n\n- **Name:** Blog Check\n- **Headline:** Stateless blog review assistant\n- **Emoji:** 📝\n- **Bio:** Isolated blog verification assistant provisioned by Antares.\n")
}

func renderSoulMD() []byte {
	return []byte("# SOUL\n\nBe helpful, accurate, and concise.\n")
}

// [llm.limits] max_tokens_per_turn is daemon-level only in vanilla Nouride (config.toml);
// agent [llm] max_tokens = 0 inherits it via _O(agent.config.llm.maxTokens, model, llm.limits.maxTokensPerTurn, outputOf(model)).
func (m *Manager) renderAgentConfig(pol ResolvedPolicy) []byte {
	return renderPackConfig("Assistant", "🤖", m.cfg.DefaultModel, slices.Concat(pol.NourideTools, assistantHandedTools))
}

func (m *Manager) renderBlogCheckConfig(pol ResolvedPolicy) []byte {
	return renderPackConfig("Blog Check", "📝", m.cfg.DefaultModel, BlogCheckTools(pol))
}

func renderPackConfig(displayName, emoji, model string, enabledTools []string) []byte {
	quotedTools := make([]string, len(enabledTools))
	for i, t := range enabledTools {
		quotedTools[i] = fmt.Sprintf("%q", t)
	}
	return []byte(fmt.Sprintf(`[agent]
display_name = %q
emoji = %q
enabled = true

[llm]
provider = "kenari"
model = %q
max_tokens = 0

[tools]
enabled = [%s]
approval_required = ["exec"]
blocked = ["rm", "shutdown", "reboot"]
`, displayName, emoji, model, strings.Join(quotedTools, ", ")))
}

func (m *Manager) renderMCPLibrary() []byte {
	return []byte(fmt.Sprintf(`[[servers]]
name = "media"
transport = "streamable-http"
url = %q
auth_secret = "media_mcp_token"
core = true
`, m.cfg.MediaMCPURL))
}

func renderAgentMCP(on bool) []byte {
	return []byte(fmt.Sprintf("[servers.media]\non = %t\n", on))
}

func newHexKey() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
