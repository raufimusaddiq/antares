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
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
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
	opBudget              = 120 * time.Second
	pullBudget            = 5 * time.Minute
	writeSlack            = 30 * time.Second
	imageStateFile        = ".nouride-image"
)

// pullCommandBudget keeps writeSlack of the pull budget for the inspect, persist and activate
// steps that follow it, so a pull that uses its whole slice can still activate.
const pullCommandBudget = pullBudget - writeSlack

var (
	ErrKeyExists = errors.New("profile already exists")
	ErrNoProfile = errors.New("profile not found")

	networkNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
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
}

type imageState struct {
	Configured string `json:"configured"`
	Active     string `json:"active"`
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
	PullTarget  string           `json:"pullTarget"`
	ActiveImage string           `json:"activeImage"`
	ImageID     string           `json:"imageId"`
	Digest      string           `json:"digest"`
	CreatedAt   string           `json:"createdAt"`
	Containers  ContainerSummary `json:"containers"`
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
	if root, err := os.OpenRoot(cfg.TenantsDir); err == nil {
		if b, err := root.ReadFile(imageStateFile); err == nil {
			var st imageState
			if json.Unmarshal(b, &st) == nil && st.Configured == cfg.Image && st.Active != "" && !strings.ContainsAny(st.Active, " \r\n\t") {
				active = st.Active
			}
		}
		_ = root.Close()
	}
	return &Manager{cfg: cfg, runner: r, httpClient: hc, activeImage: active}, nil
}

// ActiveImage returns the image reference used for provisioning and recreating tenant containers.
func (m *Manager) ActiveImage() string {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.activeImage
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
	}
	if id, created, digest, err := m.inspectImage(ctx, active); err == nil {
		st.ImageID = id
		st.CreatedAt = created
		st.Digest = digest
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

// PullImage pulls the configured Nouride pull target, persists its resolved digest, and activates it.
func (m *Manager) PullImage(ctx context.Context) (ImageUpdateResult, error) {
	prevActive := m.ActiveImage()
	prevID, _, _, _ := m.inspectImage(ctx, prevActive)

	target := pullTarget(m.cfg.Image)
	pctx, cancel := context.WithTimeout(ctx, pullCommandBudget)
	defer cancel()
	if _, _, err := m.runner.Run(pctx, "pull", target); err != nil {
		return ImageUpdateResult{}, errors.New("failed to pull nouride image")
	}

	imageID, created, digest, err := m.inspectImage(ctx, target)
	if err != nil || imageID == "" {
		return ImageUpdateResult{}, errors.New("failed to inspect pulled nouride image")
	}
	nextActive := digest
	if nextActive == "" {
		nextActive = target
	}

	root, err := os.OpenRoot(m.cfg.TenantsDir)
	if err != nil {
		return ImageUpdateResult{}, err
	}
	defer root.Close()
	data, err := json.Marshal(imageState{Configured: m.cfg.Image, Active: nextActive})
	if err != nil {
		return ImageUpdateResult{}, err
	}
	if err := writeRootFileAtomic(root, imageStateFile, append(data, '\n'), 0o640); err != nil {
		return ImageUpdateResult{}, fmt.Errorf("persist active image: %w", err)
	}

	m.mu.Lock()
	m.activeImage = nextActive
	m.mu.Unlock()

	return ImageUpdateResult{
		PullTarget:  target,
		ActiveImage: nextActive,
		ImageID:     imageID,
		Digest:      digest,
		CreatedAt:   created,
		Updated:     imageID != "" && prevID != "" && imageID != prevID,
	}, nil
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

	key, err := newHexKey()
	if err != nil {
		return Credential{}, errors.New("key generation failed")
	}
	if err := m.seedTenantDir(slug, key, pol, true); err != nil {
		if errors.Is(err, fs.ErrPermission) {
			if rerr := m.reclaimTenantDir(ctx, slug); rerr == nil {
				err = m.seedTenantDir(slug, key, pol, true)
			}
		}
		if err != nil {
			return Credential{}, fmt.Errorf("update tenant config: %w", err)
		}
	}
	_ = m.stopContainer(ctx, slug)
	_ = m.forceRemoveContainer(ctx, slug)
	if err := m.startContainer(ctx, slug, pol); err != nil {
		return Credential{}, err
	}
	if err := m.waitHealthy(ctx, slug); err != nil {
		return Credential{}, err
	}
	return Credential{Profile: slug, Key: key, Endpoint: m.Endpoint(slug)}, nil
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

func (m *Manager) startContainer(ctx context.Context, slug string, pol ResolvedPolicy) error {
	name := m.ContainerName(slug)
	tenantHostDir := filepath.Join(m.cfg.TenantsDir, slug)

	args := []string{
		"run", "-d",
		"--name", name,
		"--hostname", name,
		"--network", m.cfg.Network,
		"--restart", "unless-stopped",
		"--memory", m.cfg.MemoryLimit,
		"--pids-limit", m.cfg.PidsLimit,
		"--label", "antares.managed=true",
		"--label", "antares.tenant=" + slug,
		"--security-opt", "no-new-privileges:true",
		"--cap-drop", "ALL",
		// DAC_OVERRIDE is required briefly at boot for Nouride's root entrypoint to traverse and
		// chown host-seeded 0750/0640 dirs to bun:bun before `exec su-exec bun` drops all caps.
		"--cap-add", "DAC_OVERRIDE",
		"--cap-add", "CHOWN",
		"--cap-add", "SETUID",
		"--cap-add", "SETGID",
		"--cap-add", "FOWNER",
		"-v", tenantHostDir + ":/app/.nouride",
		"-e", "NOURIDE_SYSTEM_PACKAGES=off",
		"-e", "KENARI_API_KEY=" + m.cfg.InferenceAPIKey,
	}
	if m.cfg.Timezone != "" {
		args = append(args, "-e", "TZ="+m.cfg.Timezone)
	}
	if m.cfg.MediaMCPURL != "" && pol.MediaMCPOn {
		mcpTok, err := MintMediaToken(m.cfg.MediaTokenSecret, slug)
		if err != nil {
			return err
		}
		args = append(args, "-e", "MEDIA_MCP_TOKEN="+mcpTok)
	}
	args = append(args, m.ActiveImage())

	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	_, _, err := m.runner.Run(cctx, args...)
	if err != nil {
		return errors.New("failed to start nouride container")
	}
	return nil
}

func (m *Manager) waitHealthy(ctx context.Context, slug string) error {
	name := m.ContainerName(slug)
	deadline := time.Now().Add(45 * time.Second)
	for {
		if time.Now().After(deadline) || ctx.Err() != nil {
			return errors.New("nouride container did not become healthy in time")
		}
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, _, err := m.runner.Run(
			cctx,
			"exec", name,
			"bun", "-e", `const r=await fetch("http://127.0.0.1:18254/health");const j=await r.json();if(!r.ok||j.status!=="ok")process.exit(1);`,
		)
		cancel()
		if err == nil {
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

func (m *Manager) reclaimTenantDir(ctx context.Context, slug string) error {
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	target := filepath.Join(m.cfg.TenantsDir, slug)
	chownArg := fmt.Sprintf("%d:%d", os.Getuid(), os.Getgid())
	_, _, err := m.runner.Run(cctx, "run", "--rm", "--entrypoint", "chown", "-v", target+":/target", m.ActiveImage(), "-R", chownArg, "/target")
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
	var llmExtra strings.Builder
	if m.cfg.SmallModel != "" {
		fmt.Fprintf(&llmExtra, "small_model = %q\n", m.cfg.SmallModel)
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

[llm.defaults]
provider = "kenari"
model = %q
%smax_tokens = 0

[llm.limits]
max_tokens_per_turn = 1048576

[security]
approvals = %q

[security.access]
mode = "pair"

[security.web]
allow_private_urls = false

[cron]
enabled = %t

[mcp_server]
enabled = false
`, "antares-"+slug, tzLine, m.cfg.InferenceBaseURL, m.cfg.DefaultModel, llmExtra.String(), m.cfg.ApprovalsLevel, pol.CronEnabled))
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
	return renderPackConfig("Assistant", "🤖", m.cfg.DefaultModel, pol.NourideTools)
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
