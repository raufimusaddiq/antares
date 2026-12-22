package config

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
)

var goodKey = base64.StdEncoding.EncodeToString([]byte(strings.Repeat("k", 32)))

// googleOK is the fabricated Google/origin configuration every valid fixture needs.
var googleOK = map[string]string{
	"ANTARES_GOOGLE_CLIENT_ID":     "client-id.example.test",
	"ANTARES_GOOGLE_CLIENT_SECRET": "fabricated-client-secret",
	"ANTARES_PUBLIC_ORIGIN":        "https://chat.example.test",
	"ANTARES_PROVISIONER_URL":      "http://provisioner.example.test:8750",
	"ANTARES_PROVISIONER_TOKEN":    "fabricated-provisioner-token-0123456789",
	"ANTARES_MODELS_URL":           "http://literouter.example.test:20128/v1/models",
}

// env layers m over a valid Google configuration; raw is for tests of its absence.
func env(m map[string]string) func(string) string {
	return func(k string) string {
		if v, ok := m[k]; ok {
			return v
		}
		return googleOK[k]
	}
}

func raw(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func TestLoadRefusesMissingRequired(t *testing.T) {
	_, err := Load(env(nil))
	if err == nil || !strings.Contains(err.Error(), "ANTARES_DB_PATH") || !strings.Contains(err.Error(), "ANTARES_SECRET_KEY") {
		t.Fatalf("want both missing vars named, got %v", err)
	}
}

func TestLoadRejectsBadKey(t *testing.T) {
	for _, k := range []string{"not-base64!!", base64.StdEncoding.EncodeToString([]byte("short"))} {
		if _, err := Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": k})); err == nil {
			t.Errorf("key %q should be refused", k)
		}
	}
}

func TestLoadAdminPairTogether(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey, "ANTARES_ADMIN_GOOGLE_SUB": "sub-1"}
	if _, err := Load(env(base)); err == nil {
		t.Fatal("sub without email should be refused")
	}
	base["ANTARES_ADMIN_EMAIL"] = "admin@example.test"
	c, err := Load(env(base))
	if err != nil || !c.BootstrapAdmin() {
		t.Fatalf("want bootstrap configured, got %v %v", c, err)
	}
}

func TestSecretNeverPrints(t *testing.T) {
	c, err := Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}))
	if err != nil {
		t.Fatal(err)
	}
	out := fmt.Sprintf("%v %+v %#v %s %q", c, c, c, c.GoogleClientSecret, c.GoogleClientSecret)
	for _, secret := range []string{"kkkk", goodKey, googleOK["ANTARES_GOOGLE_CLIENT_SECRET"]} {
		if strings.Contains(out, secret) {
			t.Fatalf("secret leaked: %s", out)
		}
	}
}

func TestLoadRequiresAbsoluteDBPath(t *testing.T) {
	for _, p := range []string{"antares.db", "./data/a.db", "../a.db"} {
		_, err := Load(env(map[string]string{"ANTARES_DB_PATH": p, "ANTARES_SECRET_KEY": goodKey}))
		if err == nil || !strings.Contains(err.Error(), "absolute") {
			t.Errorf("%q should be refused as non-absolute: %v", p, err)
		}
	}
}

func TestSecretNeverLeaksThroughAnyVerbOrEncoder(t *testing.T) {
	raw := []byte(strings.Repeat("k", 32))
	cfg, err := Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, v := range []string{"%v", "%+v", "%#v", "%s", "%q", "%x", "%X", "%d", "%08b", "%o", "%T%v"} {
		out = append(out, fmt.Sprintf(v, cfg.SecretKey), fmt.Sprintf(v, cfg), fmt.Sprintf(v, &cfg))
	}
	j, _ := json.Marshal(cfg.SecretKey)
	jc, _ := json.Marshal(cfg)
	out = append(out, string(j), string(jc))
	var buf bytes.Buffer
	slog.New(slog.NewJSONHandler(&buf, nil)).Info("x", "key", cfg.SecretKey, "cfg", cfg)
	slog.New(slog.NewTextHandler(&buf, nil)).Info("x", "key", cfg.SecretKey)
	out = append(out, buf.String())
	hexKey := fmt.Sprintf("%x", raw)
	for _, s := range out {
		for _, bad := range []string{goodKey, hexKey, string(raw), "107 107 107", "[107"} {
			if strings.Contains(s, bad) {
				t.Errorf("secret leaked as %q in %q", bad, s)
			}
		}
	}
}

func TestLoadRefusesMissingGoogleConfig(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	_, err := Load(raw(base))
	if err == nil {
		t.Fatal("startup without Google configuration must fail; there is no degraded mode")
	}
	for _, name := range []string{"ANTARES_GOOGLE_CLIENT_ID", "ANTARES_GOOGLE_CLIENT_SECRET", "ANTARES_PUBLIC_ORIGIN"} {
		if !strings.Contains(err.Error(), name) {
			t.Errorf("error should name %s: %v", name, err)
		}
		one := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
		for k, v := range googleOK {
			if k != name {
				one[k] = v
			}
		}
		if _, err := Load(raw(one)); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("missing %s alone must refuse startup, got %v", name, err)
		}
	}
}

func TestLoadPublicOriginMustBeBareHTTPS(t *testing.T) {
	for _, bad := range []string{"http://chat.example.test", "https://chat.example.test/app", "https://chat.example.test?x=1",
		"https://u:p@chat.example.test", "chat.example.test", "https://"} {
		if _, err := Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey, "ANTARES_PUBLIC_ORIGIN": bad})); err == nil {
			t.Errorf("origin %q accepted", bad)
		}
	}
	c, err := Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey, "ANTARES_PUBLIC_ORIGIN": "https://Chat.Example.test/"}))
	if err != nil || c.PublicOrigin != "https://chat.example.test" {
		t.Fatalf("origin = %q, err %v", c.PublicOrigin, err)
	}
}

func TestLoadNourideAndProvisionerSettings(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	c, err := Load(env(base))
	if err != nil {
		t.Fatal(err)
	}
	if c.NourideContainerPrefix != "antares-nouride-" || c.ProvisionerURL != "http://provisioner.example.test:8750" || len(c.TenantToolsets) == 0 || c.MediaMCPConfigured() {
		t.Fatalf("config = %+v", c)
	}
	for _, name := range []string{"ANTARES_PROVISIONER_URL", "ANTARES_PROVISIONER_TOKEN"} {
		m := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
		for k, v := range googleOK {
			m[k] = v
		}
		m[name] = ""
		if _, err := Load(raw(m)); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("missing %s: %v", name, err)
		}
	}
	for name, v := range map[string]string{
		"ANTARES_NOURIDE_CONTAINER_PREFIX": "BAD/prefix",
		"ANTARES_PROVISIONER_URL":          "http://user:pw@host:8750",
		"ANTARES_PROVISIONER_TOKEN":        "too-short",
	} {
		m := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey, name: v}
		if _, err := Load(env(m)); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s=%q accepted: %v", name, v, err)
		}
	}
}

func TestMediaMCPIsAllOrNothingAndNeverPrints(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	tok := "fabricated-media-mcp-internal-token-0123456789"
	for name, kv := range map[string]map[string]string{
		"url only":   {"ANTARES_MEDIA_MCP_URL": "http://antares-media-mcp:8760"},
		"token only": {"ANTARES_MEDIA_MCP_INTERNAL_TOKEN": tok},
		"bad url":    {"ANTARES_MEDIA_MCP_URL": "http://antares-media-mcp:8760/path", "ANTARES_MEDIA_MCP_INTERNAL_TOKEN": tok},
		"short tok":  {"ANTARES_MEDIA_MCP_URL": "http://antares-media-mcp:8760", "ANTARES_MEDIA_MCP_INTERNAL_TOKEN": "short"},
	} {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		for k, v := range kv {
			m[k] = v
		}
		if _, err := Load(env(m)); err == nil {
			t.Errorf("%s was accepted", name)
		} else if strings.Contains(err.Error(), tok) {
			t.Errorf("%s error leaked token", name)
		}
	}
	base["ANTARES_MEDIA_MCP_URL"] = "http://antares-media-mcp:8760/"
	base["ANTARES_MEDIA_MCP_INTERNAL_TOKEN"] = tok
	c, err := Load(env(base))
	if err != nil || !c.MediaMCPConfigured() || c.MediaMCPURL != "http://antares-media-mcp:8760" {
		t.Fatalf("valid media-mcp config: %+v err=%v", c, err)
	}
	b, _ := json.Marshal(c)
	var out bytes.Buffer
	slog.New(slog.NewTextHandler(&out, nil)).Info("cfg", "c", c, "tok", c.MediaMCPInternalToken)
	for _, s := range []string{fmt.Sprintf("%v %+v %#v %s %x", c, c, c, c.MediaMCPInternalToken, c.MediaMCPInternalToken), string(b), out.String()} {
		if strings.Contains(s, tok) {
			t.Fatalf("media-mcp token leaked: %s", s)
		}
	}
}

func TestProvisionerTokenNeverPrints(t *testing.T) {
	c, err := Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}))
	if err != nil {
		t.Fatal(err)
	}
	tok := "fabricated-provisioner-token-0123456789"
	b, _ := json.Marshal(c)
	var out bytes.Buffer
	slog.New(slog.NewTextHandler(&out, nil)).Info("cfg", "c", c)
	for _, s := range []string{fmt.Sprintf("%v %+v %#v %s", c, c, c, c.ProvisionerToken), string(b), out.String()} {
		if strings.Contains(s, tok) {
			t.Fatalf("provisioner token leaked: %s", s)
		}
	}
}

// A typo must stop Antares at startup and name the offender, not start cleanly
// and crashloop the provisioner (which refuses the same names).
func TestTenantToolsetPolicyRejectsUnknownNames(t *testing.T) {
	m := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey, "ANTARES_TENANT_ALLOWED_TOOLSETS": "web,visoin"}
	_, err := Load(env(m))
	if err == nil || !strings.Contains(err.Error(), "ANTARES_TENANT_ALLOWED_TOOLSETS") || !strings.Contains(err.Error(), "visoin") {
		t.Fatalf("unknown toolset accepted or unnamed: %v", err)
	}
	// An allow-list with no names is refused too, as the provisioner refuses it.
	for _, empty := range []string{",", " ", " , "} {
		m["ANTARES_TENANT_ALLOWED_TOOLSETS"] = empty
		if _, err := Load(env(m)); err == nil || !strings.Contains(err.Error(), "must not be empty") {
			t.Errorf("%q accepted: %v", empty, err)
		}
	}
}

func TestTenantToolsetPolicyIsConfigurableButNotPastTheFloor(t *testing.T) {
	m := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey, "ANTARES_TENANT_ALLOWED_TOOLSETS": "web, memory ,notes"}
	c, err := Load(env(m))
	if err != nil || strings.Join(c.TenantToolsets, ",") != "web,memory,notes" {
		t.Fatalf("narrowed policy: %v %v", c.TenantToolsets, err)
	}
	for _, bad := range []string{"web,exec", "exec"} {
		m["ANTARES_TENANT_ALLOWED_TOOLSETS"] = bad
		if _, err := Load(env(m)); err == nil || !strings.Contains(err.Error(), "ANTARES_TENANT_ALLOWED_TOOLSETS") {
			t.Errorf("%q accepted: %v", bad, err)
		}
	}
}

func TestVAPIDIsAllOrNothing(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	with := func(kv ...string) func(string) string {
		m := map[string]string{}
		for k, v := range base {
			m[k] = v
		}
		for i := 0; i < len(kv); i += 2 {
			m[kv[i]] = kv[i+1]
		}
		return env(m)
	}
	key := base64.RawURLEncoding.EncodeToString([]byte(strings.Repeat("v", 32)))

	c, err := Load(with())
	if err != nil || c.PushConfigured() {
		t.Fatalf("no VAPID settings: configured=%v err=%v", c.PushConfigured(), err)
	}
	c, err = Load(with("ANTARES_VAPID_PRIVATE_KEY", key, "ANTARES_VAPID_SUBJECT", "mailto:ops@example.test"))
	if err != nil || !c.PushConfigured() || len(c.VAPIDPrivateKey) != 32 {
		t.Fatalf("valid VAPID settings: %v", err)
	}
	if strings.Contains(fmt.Sprintf("%v %+v %s", c.VAPIDPrivateKey, c, c.VAPIDPrivateKey), strings.Repeat("v", 8)) {
		t.Error("the VAPID private key is printable")
	}
	for name, kv := range map[string][]string{
		"key only":     {"ANTARES_VAPID_PRIVATE_KEY", key},
		"subject only": {"ANTARES_VAPID_SUBJECT", "mailto:ops@example.test"},
		"short key":    {"ANTARES_VAPID_PRIVATE_KEY", "AAAA", "ANTARES_VAPID_SUBJECT", "mailto:ops@example.test"},
		"bad subject":  {"ANTARES_VAPID_PRIVATE_KEY", key, "ANTARES_VAPID_SUBJECT", "ops@example.test"},
	} {
		if _, err := Load(with(kv...)); err == nil {
			t.Errorf("%s was accepted", name)
		} else if strings.Contains(err.Error(), key) {
			t.Errorf("%s: the error repeats the key", name)
		}
	}
}

func TestRequestLimitsConfiguration(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	c, err := Load(env(base))
	if err != nil || c.Limits != (Limits{RunsPerMinute: 30, MessagesPerMinute: 60, UploadsPerMinute: 10, ArtifactsPerMinute: 60, HistoryPerMinute: 240, DraftWritesPerMinute: 240, SSEConnections: 4}) {
		t.Fatalf("defaults = %+v, %v", c.Limits, err)
	}
	for _, tc := range []struct {
		name  string
		value func(Limits) int
	}{
		{"ANTARES_RUNS_PER_MINUTE", func(l Limits) int { return l.RunsPerMinute }},
		{"ANTARES_MESSAGES_PER_MINUTE", func(l Limits) int { return l.MessagesPerMinute }},
		{"ANTARES_UPLOADS_PER_MINUTE", func(l Limits) int { return l.UploadsPerMinute }},
		{"ANTARES_ARTIFACTS_PER_MINUTE", func(l Limits) int { return l.ArtifactsPerMinute }},
		{"ANTARES_HISTORY_PER_MINUTE", func(l Limits) int { return l.HistoryPerMinute }},
		{"ANTARES_DRAFT_WRITES_PER_MINUTE", func(l Limits) int { return l.DraftWritesPerMinute }},
		{"ANTARES_SSE_CONNECTIONS", func(l Limits) int { return l.SSEConnections }},
	} {
		base[tc.name] = "2"
		c, err = Load(env(base))
		if err != nil || tc.value(c.Limits) != 2 {
			t.Fatalf("override %s: %+v, %v", tc.name, c.Limits, err)
		}
		for _, bad := range []string{"0", "-1", "1.5", "unlimited", "9999999999999999999999999"} {
			base[tc.name] = bad
			if _, err := Load(env(base)); err == nil || !strings.Contains(err.Error(), tc.name) {
				t.Errorf("%s=%s accepted or unnamed: %v", tc.name, bad, err)
			}
		}
		delete(base, tc.name)
	}
}

// #146: the provider key is optional, loaded as a Secret, and rendered by no verb, encoder or logger.
func TestKenariAPIKeyIsOptionalAndNeverPrints(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	c, err := Load(env(base))
	if err != nil || len(c.KenariAPIKey) != 0 {
		t.Fatalf("without the variable: err=%v key=%d bytes", err, len(c.KenariAPIKey))
	}
	key := "kn-fabricated-provider-key-0123456789"
	base["ANTARES_KENARI_API_KEY"] = "  " + key + "\n"
	c, err = Load(env(base))
	if err != nil || string(c.KenariAPIKey) != key {
		t.Fatalf("with the variable: err=%v", err)
	}
	b, _ := json.Marshal(c)
	var out bytes.Buffer
	slog.New(slog.NewTextHandler(&out, nil)).Info("cfg", "c", c, "k", c.KenariAPIKey)
	for _, s := range []string{fmt.Sprintf("%v %+v %#v %s %x", c, c, c, c.KenariAPIKey, c.KenariAPIKey), string(b), out.String()} {
		if strings.Contains(s, key) {
			t.Fatalf("provider key leaked: %s", s)
		}
	}
}

func TestModelsCatalogueConfig(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	if _, err := Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey, "ANTARES_MODELS_URL": ""})); err == nil || !strings.Contains(err.Error(), "ANTARES_MODELS_URL is required") {
		t.Fatalf("missing ANTARES_MODELS_URL: %v", err)
	}
	c, err := Load(env(base))
	if err != nil || c.ModelsURL != "http://literouter.example.test:20128/v1/models" || c.TitleBaseURL != "" {
		t.Fatalf("default fixture: err=%v url=%q titleBase=%q", err, c.ModelsURL, c.TitleBaseURL)
	}
	m := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey,
		"ANTARES_MODELS_URL": "http://literouter:20128/v1/models", "ANTARES_MODELS_API_KEY": " lr-fabricated-key-0123456789 "}
	c, err = Load(env(m))
	if err != nil || c.ModelsURL != "http://literouter:20128/v1/models" || string(c.ModelsAPIKey) != "lr-fabricated-key-0123456789" {
		t.Fatalf("custom: err=%v url=%q", err, c.ModelsURL)
	}
	if strings.Contains(fmt.Sprintf("%v %+v", c, c.ModelsAPIKey), "lr-fabricated") {
		t.Fatal("models key leaked")
	}
	for _, bad := range []string{"ftp://x/v1/models", "http://u:p@x/v1/models", "http://x/v1/models?k=1", "not a url"} {
		m["ANTARES_MODELS_URL"] = bad
		if _, err := Load(env(m)); err == nil || !strings.Contains(err.Error(), "ANTARES_MODELS_URL") {
			t.Errorf("%q accepted: %v", bad, err)
		}
	}
	for models, want := range map[string]string{
		"http://literouter:20128/v1/models":  "http://literouter:20128/v1",
		"https://ai.example.test/v1/models/": "https://ai.example.test/v1",
	} {
		c, err = Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey,
			"ANTARES_MODELS_URL": models, "ANTARES_TITLE_API_KEY": "fabricated-title-key"}))
		if err != nil || c.TitleBaseURL != want {
			t.Errorf("title base from %q: err=%v got=%q want %q", models, err, c.TitleBaseURL, want)
		}
	}
	for _, good := range []string{"http://literouter:20128/v1/", "https://ai.example.test/v1"} {
		c, err = Load(env(map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey,
			"ANTARES_TITLE_BASE_URL": good, "ANTARES_TITLE_API_KEY": "fabricated-title-key"}))
		if err != nil || c.TitleBaseURL != strings.TrimRight(good, "/") {
			t.Errorf("%q: err=%v got=%q", good, err, c.TitleBaseURL)
		}
	}
	for _, bad := range []string{"ftp://x/v1", "http://u:p@x/v1", "http://x/v1?k=1", "http://x/v1#frag"} {
		m["ANTARES_TITLE_BASE_URL"] = bad
		if _, err := Load(env(m)); err == nil || !strings.Contains(err.Error(), "ANTARES_TITLE_BASE_URL") {
			t.Errorf("%q accepted: %v", bad, err)
		}
	}
}

func TestIDRPerUSDConfig(t *testing.T) {
	base := map[string]string{"ANTARES_DB_PATH": "/x/a.db", "ANTARES_SECRET_KEY": goodKey}
	c, err := Load(env(base))
	if err != nil || c.IDRPerUSD != 18000 {
		t.Fatalf("default: %v %v", c.IDRPerUSD, err)
	}
	base["ANTARES_IDR_PER_USD"] = " 15500.5 "
	c, err = Load(env(base))
	if err != nil || c.IDRPerUSD != 15500.5 {
		t.Fatalf("override: %v %v", c.IDRPerUSD, err)
	}
	for _, bad := range []string{"0", "-1", "NaN", "Inf", "abc"} {
		base["ANTARES_IDR_PER_USD"] = bad
		if _, err := Load(env(base)); err == nil || !strings.Contains(err.Error(), "ANTARES_IDR_PER_USD") {
			t.Errorf("%q accepted or unnamed: %v", bad, err)
		}
	}
}
