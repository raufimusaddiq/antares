package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

type contractTarget struct {
	Origin string `json:"origin"`
	Slug   string `json:"slug"`
	Key    string `json:"key"`
}

func contractInspectID(t *testing.T, ctx context.Context, r Runner, ref string) string {
	t.Helper()
	cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	out, _, err := r.Run(cctx, "image", "inspect", "--format", "{{.Id}}", ref)
	if err != nil {
		t.Fatalf("inspect %s: %v", ref, err)
	}
	id := strings.TrimSpace(out)
	if id == "" {
		t.Fatalf("inspect %s returned empty id", ref)
	}
	return id
}

func contractOrigin(t *testing.T, ctx context.Context, r Runner, container string) string {
	t.Helper()
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, _, err := r.Run(cctx, "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", container)
	if err != nil {
		t.Fatalf("inspect container address: %v", err)
	}
	fields := strings.Fields(out)
	if len(fields) == 0 || fields[0] == "" {
		t.Fatalf("container has no bridge address")
	}
	return "http://" + fields[0] + ":18254"
}

func contractGet(ctx context.Context, url, key string) (int, []byte, error) {
	cctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, nil, err
	}
	if key != "" {
		req.Header.Set("x-nouride-token", key)
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, body, err
}

func contractHealthy(ctx context.Context, origin string) error {
	code, body, err := contractGet(ctx, origin+"/health", "")
	if err != nil {
		return err
	}
	if code != http.StatusOK {
		return fmt.Errorf("health HTTP %d", code)
	}
	var health struct {
		Status        string `json:"status"`
		EventProtocol string `json:"eventProtocol"`
	}
	if err := json.Unmarshal(body, &health); err != nil {
		return fmt.Errorf("decode health: %w", err)
	}
	if health.Status != "ok" || !strings.HasPrefix(health.EventProtocol, "1.") {
		return fmt.Errorf("health not ok")
	}
	return nil
}

func contractSessionsOK(ctx context.Context, origin, key string) error {
	code, _, err := contractGet(ctx, origin+"/api/control/sessions", key)
	if err != nil {
		return err
	}
	if code != http.StatusOK {
		return fmt.Errorf("sessions HTTP %d", code)
	}
	return nil
}

func contractTools(t *testing.T, body []byte, agent string) []string {
	t.Helper()
	var status struct {
		Agents []struct {
			ID    string   `json:"id"`
			Tools []string `json:"tools"`
		} `json:"agents"`
	}
	if err := json.Unmarshal(body, &status); err != nil {
		t.Fatal(err)
	}
	for _, a := range status.Agents {
		if a.ID == agent {
			return a.Tools
		}
	}
	t.Fatalf("no %s in control status", agent)
	return nil
}

func contractExec(t *testing.T, ctx context.Context, r Runner, container, script string) string {
	t.Helper()
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	out, stderr, err := r.Run(cctx, "exec", "-u", "1000", container, "bun", "-e", script)
	if err != nil {
		t.Fatalf("exec in %s: %v %s", container, err, stderr)
	}
	return strings.TrimSpace(out)
}

func TestNourideLiveContract(t *testing.T) {
	oldRef := os.Getenv("NOURIDE_CONTRACT_OLD")
	newRef := os.Getenv("NOURIDE_CONTRACT_NEW")
	if oldRef == "" || newRef == "" {
		t.Skip("NOURIDE_CONTRACT_OLD and NOURIDE_CONTRACT_NEW are required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	r := dockerRunner{}
	for _, ref := range []string{oldRef, newRef} {
		pctx, pcancel := context.WithTimeout(ctx, 10*time.Minute)
		if _, stderr, err := r.Run(pctx, "pull", ref); err != nil {
			pcancel()
			t.Fatalf("pull %s: %v %s", ref, err, stderr)
		}
		pcancel()
	}

	pol, err := ResolvePolicy(offeredToolsets)
	if err != nil {
		t.Fatalf("ResolvePolicy: %v", err)
	}
	// Not t.TempDir: container files belong to another user, and the last container outlives the test.
	tenantsDir, err := os.MkdirTemp("", "antares-contract-*")
	if err != nil {
		t.Fatal(err)
	}
	const prefix = "antares-contract-"
	const slug = "u_contract001"
	cfg := Config{
		Image:            oldRef,
		Network:          "bridge",
		TenantsDir:       tenantsDir,
		ContainerPrefix:  prefix,
		MemoryLimit:      "256m",
		PidsLimit:        "256",
		InferenceBaseURL: "http://198.51.100.10:20128/v1",
		InferenceAPIKey:  "sk-contract-dummy-not-a-secret",
		DefaultModel:     "gpt-oss-20b",
		ApprovalsLevel:   "careful",
		Policy:           pol,
		// As in production; the server itself is out of reach, as it is for every preflight.
		MediaMCPURL:      "http://media.invalid:8760/mcp",
		MediaTokenSecret: []byte("contract-media-secret-not-a-real-one-00"),
	}
	oldMgr, err := NewManager(cfg, r, nil)
	if err != nil {
		t.Fatalf("NewManager old: %v", err)
	}
	oldID := contractInspectID(t, ctx, r, oldRef)
	newID := contractInspectID(t, ctx, r, newRef)

	brokenRef := "antares-nouride-contract-broken:test"
	buildDir := t.TempDir()
	// Migrates the database, notes the schema it reached, but never answers on the expected port.
	brokenScript := `sed -i 's/^port = 18254$/port = 18255/' /app/.nouride/config.toml || exit 1
bun --smol --no-install run nouride.bundle.js start &
sleep 20
bun -e 'import {Database} from "bun:sqlite";console.log(new Database("/app/.nouride/data/nouride.db",{readonly:true}).query("pragma user_version").get().user_version)' > /app/.nouride/data/broken-schema
wait
`
	if err := os.WriteFile(filepath.Join(buildDir, "broken.sh"), []byte(brokenScript), 0o644); err != nil {
		t.Fatal(err)
	}
	dockerfile := "FROM " + newRef + "\nCOPY broken.sh /broken.sh\nCMD [\"sh\", \"/broken.sh\", \"start\"]\n"
	dockerfilePath := filepath.Join(buildDir, "Dockerfile")
	if err := os.WriteFile(dockerfilePath, []byte(dockerfile), 0o600); err != nil {
		t.Fatal(err)
	}
	bctx, bcancel := context.WithTimeout(ctx, 5*time.Minute)
	if _, stderr, err := r.Run(bctx, "build", "-t", brokenRef, "-f", dockerfilePath, buildDir); err != nil {
		bcancel()
		t.Fatalf("build broken image: %v %s", err, stderr)
	}
	bcancel()
	t.Cleanup(func() {
		cctx, ccancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer ccancel()
		_, _, _ = r.Run(cctx, "rmi", "-f", brokenRef)
	})
	brokenID := contractInspectID(t, ctx, r, brokenRef)

	cred, err := oldMgr.Provision(ctx, slug, pol)
	if err != nil {
		t.Fatalf("provision old: %v", err)
	}
	leave := os.Getenv("NOURIDE_CONTRACT_OUT") != ""
	t.Cleanup(func() {
		if leave {
			return
		}
		cctx, ccancel := context.WithTimeout(context.Background(), time.Minute)
		defer ccancel()
		_ = oldMgr.Deprovision(cctx, slug)
		_ = os.RemoveAll(tenantsDir)
	})

	containerName := oldMgr.ContainerName(slug)
	oldOrigin := contractOrigin(t, ctx, r, containerName)
	if err := contractHealthy(ctx, oldOrigin); err != nil {
		t.Fatalf("provisioned old tenant unhealthy: %v", err)
	}
	cfgText := contractExec(t, ctx, r, containerName, `console.log(await Bun.file("/app/.nouride/config.toml").text())`)
	if !strings.Contains(cfgText, "identify = true") || !strings.Contains(cfgText, `headers = { "x-tenant" = "`+slug+`" }`) {
		t.Fatalf("tenant config missing x-tenant labeling/identify: %s", cfgText)
	}
	if code, _, err := contractGet(ctx, oldOrigin+"/api/control/status", cred.Key); err != nil || code != http.StatusOK {
		t.Fatalf("old tenant token rejected: code=%d err=%v", code, err)
	}

	const markDB = `import {Database} from "bun:sqlite";const d=new Database("/app/.nouride/data/nouride.db");d.run("create table antares_probe(v text)");d.run("insert into antares_probe values('kept')");console.log(d.query("pragma user_version").get().user_version)`
	const readDB = `import {Database} from "bun:sqlite";const d=new Database("/app/.nouride/data/nouride.db",{readonly:true});console.log(d.query("pragma user_version").get().user_version+" "+d.query("select v from antares_probe").get().v)`
	oldSchema := contractExec(t, ctx, r, containerName, markDB)

	for name, id := range map[string]string{"old": oldID, "new": newID} {
		if err := oldMgr.preflight(ctx, id); err != nil {
			t.Fatalf("preflight %s failed: %v", name, err)
		}
	}

	brokenCfg := cfg
	brokenCfg.Image = brokenRef
	brokenMgr, err := NewManager(brokenCfg, r, nil)
	if err != nil {
		t.Fatalf("NewManager broken: %v", err)
	}
	fallbackCred, err := brokenMgr.Rotate(ctx, slug, pol)
	if err != nil {
		t.Fatalf("rotate broken should fall back to old: %v", err)
	}
	fallbackOrigin := contractOrigin(t, ctx, r, containerName)
	if err := contractHealthy(ctx, fallbackOrigin); err != nil {
		t.Fatalf("fallback old tenant unhealthy: %v", err)
	}
	if err := contractSessionsOK(ctx, fallbackOrigin, fallbackCred.Key); err != nil {
		t.Fatalf("fallback old DB/token unusable: %v", err)
	}

	if got := contractExec(t, ctx, r, containerName, readDB); got != oldSchema+" kept" {
		t.Fatalf("database after fallback = %q, want schema %s with the marker row", got, oldSchema)
	}
	reached, err := strconv.Atoi(contractExec(t, ctx, r, containerName, `console.log((await Bun.file("/app/.nouride/data/broken-schema").text()).trim())`))
	if before, _ := strconv.Atoi(oldSchema); err != nil || reached <= before {
		t.Fatalf("broken image reached schema %d (err=%v), want it to migrate past %s", reached, err, oldSchema)
	}
	if id, err := brokenMgr.containerImageID(ctx, slug); err != nil || id != oldID {
		t.Fatalf("fallback runs image %q (err=%v), want %q", id, err, oldID)
	}

	newCfg := cfg
	newCfg.Image = newRef
	newMgr, err := NewManager(newCfg, r, nil)
	if err != nil {
		t.Fatalf("NewManager new: %v", err)
	}
	newCred, err := newMgr.Rotate(ctx, slug, pol)
	if err != nil {
		t.Fatalf("rotate new failed: %v", err)
	}
	if got := contractExec(t, ctx, r, containerName, readDB); !strings.HasSuffix(got, " kept") || got == oldSchema+" kept" {
		t.Fatalf("database after upgrade = %q, want a newer schema than %s with the marker row", got, oldSchema)
	}
	if code, body, err := contractGet(ctx, contractOrigin(t, ctx, r, containerName)+"/api/control/status", newCred.Key); err != nil || code != http.StatusOK {
		t.Fatalf("status after upgrade: code=%d err=%v", code, err)
	} else if tools := contractTools(t, body, "blog-check"); !slices.Equal(tools, []string{"web_search", "web_fetch"}) {
		t.Errorf("blog-check tools = %v, want web only", tools)
	}
	// A later policy change writes the configs again; 0.8.70 adds the handed tools only once.
	newCred, err = newMgr.Rotate(ctx, slug, pol)
	if err != nil {
		t.Fatalf("second rotate on new failed: %v", err)
	}
	newOrigin := contractOrigin(t, ctx, r, containerName)
	if code, body, err := contractGet(ctx, newOrigin+"/api/control/status", newCred.Key); err != nil || code != http.StatusOK {
		t.Fatalf("status after second rotate: code=%d err=%v", code, err)
	} else {
		tools := contractTools(t, body, "assistant")
		for _, tool := range slices.Concat([]string{"memory", "person", "memory_write", "notes", "schedule"}, assistantHandedTools) {
			if !slices.Contains(tools, tool) {
				t.Errorf("assistant lost %q after a second rotate: %v", tool, tools)
			}
		}
		if tools := contractTools(t, body, "blog-check"); !slices.Equal(tools, []string{"web_search", "web_fetch"}) {
			t.Errorf("blog-check tools = %v, want web only", tools)
		}
		for _, old := range []string{"memory_read", "memory_search", "person_record", "person_notes"} {
			if slices.Contains(tools, old) {
				t.Errorf("assistant still lists a retired name %q: %v", old, tools)
			}
		}
	}
	if err := contractHealthy(ctx, newOrigin); err != nil {
		t.Fatalf("new tenant unhealthy: %v", err)
	}
	if err := contractSessionsOK(ctx, newOrigin, newCred.Key); err != nil {
		t.Fatalf("new tenant DB/token unusable: %v", err)
	}

	webOnly, err := ResolvePolicy([]string{"web"})
	if err != nil {
		t.Fatal(err)
	}
	const webSlug = "u_contract002"
	webCred, err := newMgr.Provision(ctx, webSlug, webOnly)
	if err != nil {
		t.Fatalf("provision web-only tenant: %v", err)
	}
	code, body, err := contractGet(ctx, contractOrigin(t, ctx, r, newMgr.ContainerName(webSlug))+"/api/control/status", webCred.Key)
	if err != nil || code != http.StatusOK {
		t.Fatalf("web-only status: code=%d err=%v", code, err)
	}
	if tools := contractTools(t, body, "assistant"); !slices.Contains(tools, "web_search") || slices.Contains(tools, "notes") || slices.Contains(tools, "schedule") {
		t.Errorf("web-only assistant tools = %v, want no notes or schedule", tools)
	}
	if tools := contractTools(t, body, "blog-check"); !slices.Equal(tools, []string{"web_search", "web_fetch"}) {
		t.Errorf("blog-check tools = %v, want web only", tools)
	}
	if err := newMgr.Deprovision(ctx, webSlug); err != nil {
		t.Fatalf("remove web-only tenant: %v", err)
	}

	activeBefore := newMgr.ActiveImage()
	if err := newMgr.preflight(ctx, brokenID); !errors.Is(err, ErrImageCheckFailed) {
		t.Fatalf("preflight broken err=%v want ErrImageCheckFailed", err)
	}
	if newMgr.ActiveImage() != activeBefore {
		t.Fatalf("failed preflight changed active image")
	}
	entries, err := os.ReadDir(tenantsDir)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	if len(names) != 2 {
		t.Fatalf("preflight left tenant directories behind: %v", names)
	}

	outPath := os.Getenv("NOURIDE_CONTRACT_OUT")
	if outPath == "" {
		return
	}
	target := contractTarget{Origin: newOrigin, Slug: slug, Key: newCred.Key}
	raw, err := json.Marshal(target)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(outPath, append(raw, '\n'), 0o600); err != nil {
		t.Fatalf("write contract target: %v", err)
	}
}
