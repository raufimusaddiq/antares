package chat

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/raufimusaddiq/antares/internal/nouride"
)

func readFixture(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func readFixtureNoT(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		panic(err)
	}
	return string(b)
}

// serveDiscovery configures the fake Nouride with captured fixtures.
func serveDiscovery(a *app, statusBody string) {
	a.hx.mu.Lock()
	defer a.hx.mu.Unlock()
	a.hx.canned["/api/control/status"] = statusBody
	a.hx.canned["/api/control/providers"] = readFixtureNoT("../../docs/nouride/fixtures/providers.body.json")
	a.hx.canned["/api/control/providers/mock/models"] = readFixtureNoT("../../docs/nouride/fixtures/providers-models.body.json")
	a.hx.canned["/api/control/providers/nougate-openai/models"] = `{"ok":false,"models":[]}`
	a.hx.canned["/api/control/providers/nougate-anthropic/models"] = `{"ok":false,"models":[]}`
	a.hx.canned["/api/control/mcp"] = readFixtureNoT("../../docs/nouride/fixtures/mcp.body.json")
	a.hx.canned["/api/control/skills"] = readFixtureNoT("../../docs/nouride/fixtures/skills.body.json")
}

func decodeInv(t *testing.T, body string) nouride.Inventory {
	t.Helper()
	var inv nouride.Inventory
	if err := json.Unmarshal([]byte(body), &inv); err != nil {
		t.Fatalf("%v: %s", err, body)
	}
	return inv
}

func capByID(inv nouride.Inventory, id string) nouride.Capability {
	for _, c := range inv.Capabilities {
		if c.ID == id {
			return c
		}
	}
	return nouride.Capability{}
}

func TestCapabilitiesReportsWhatBackendConfirmsAndNoMore(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))

	w := alice.get("/api/capabilities")
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	inv := decodeInv(t, w.Body.String())
	if got := capByID(inv, nouride.CapSkills); got.Status != nouride.StatusAvailable {
		t.Errorf("skills = %+v", got)
	}
	if got := capByID(inv, nouride.CapSettings); got.Status != nouride.StatusUnsupported || got.Reason == "" {
		t.Errorf("settings = %+v", got)
	}
	if got := capByID(inv, nouride.CapClarify); got.Status != nouride.StatusUnsupported || got.Reason == "" {
		t.Errorf("clarify = %+v", got)
	}
	for _, r := range a.hx.requests() {
		if r.Method != "GET" || r.Profile != alice.profile || r.Auth != alice.key {
			t.Errorf("unexpected backend request %+v", r)
		}
	}
	if strings.Contains(w.Body.String(), alice.key) || strings.Contains(w.Body.String(), alice.profile) {
		t.Error("the inventory leaked the binding")
	}
}

func TestCapabilitiesUnconfiguredIsUnsupportedNotAvailable(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	a.hx.mu.Lock()
	a.hx.canned["/api/control/status"] = `{"status":"ok","agents":[]}`
	a.hx.canned["/api/control/providers"] = `{"providers":[]}`
	a.hx.canned["/api/control/mcp"] = `{"servers":[]}`
	a.hx.canned["/api/control/skills"] = `{"agents":[]}`
	a.hx.mu.Unlock()
	inv := decodeInv(t, alice.get("/api/capabilities").Body.String())
	for _, id := range []string{nouride.CapSkills, nouride.CapModels, nouride.CapModelLock, nouride.CapToolProgress, nouride.CapSettings, nouride.CapToolsets, nouride.CapApprovals, nouride.CapChatDelete, nouride.CapSteer} {
		c := capByID(inv, id)
		if c.Status != nouride.StatusUnsupported || c.Reason == "" {
			t.Errorf("%s = %+v, want unsupported with a reason", id, c)
		}
	}
	if len(inv.Skills) != 0 || len(inv.Providers) != 0 || len(inv.Toolsets) != 0 {
		t.Errorf("items listed for unsupported capabilities: %+v", inv)
	}
}

func TestCapabilitiesDefaultDeny(t *testing.T) {
	a := newApp(t)
	serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))
	for who, p := range map[string]*person{
		"pending":    a.account("pend", "USER", "PENDING", "UNPROVISIONED"),
		"suspended":  a.account("susp", "USER", "SUSPENDED", "DISABLED"),
		"no binding": a.account("nobind", "USER", "APPROVED", "UNPROVISIONED"),
	} {
		if w := p.get("/api/capabilities"); w.Code < 400 || w.Code >= 500 || strings.Contains(w.Body.String(), "capabilities\":[") {
			t.Errorf("%s: %d %s", who, w.Code, w.Body.String())
		}
	}
	if n := len(a.hx.requests()); n != 0 {
		t.Errorf("%d request(s) reached upstream for accounts that may not use it", n)
	}
	alice := a.user("alice")
	a.hx.mu.Lock()
	a.hx.keys[alice.profile] = "rotated-away"
	a.hx.mu.Unlock()
	if w := alice.get("/api/capabilities"); w.Code != 409 || errCode(t, w) != "TENANT_NOT_READY" {
		t.Errorf("refused binding: %d %s", w.Code, w.Body.String())
	}
}

// The exact bytes a browser receives for an empty/unreadable catalog must be the
// golden file the web tests parse (web/src/testdata/capabilities-empty.test.json):
// one fixture crossing the server-to-client boundary from both sides.
func TestCapabilitiesEmptyCatalogsMatchTheClientGolden(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	a.hx.mu.Lock()
	a.hx.canned["/api/control/status"] = `{"status":"ok","agents":[]}`
	a.hx.canned["/api/control/providers"] = `{"providers":[]}`
	a.hx.canned["/api/control/mcp"] = `{"servers":[]}`
	a.hx.canned["/api/control/skills"] = `{"agents":[]}`
	a.hx.mu.Unlock()
	w := alice.get("/api/capabilities")
	if w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	var got, want any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(readFixture(t, "../../web/src/testdata/capabilities-empty.test.json")), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("server answer differs from the client golden:\n got  %s\n want %s", w.Body.String(), readFixture(t, "../../web/src/testdata/capabilities-empty.test.json"))
	}
}

// A second page load within capsTTL must not repeat the discovery round trips.
func TestCapabilitiesRepeatCallIsServedFromTheCache(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))

	first := alice.get("/api/capabilities")
	if first.Code != 200 {
		t.Fatalf("%d %s", first.Code, first.Body.String())
	}
	n := len(a.hx.requests())
	second := alice.get("/api/capabilities")
	if second.Code != 200 {
		t.Fatalf("%d %s", second.Code, second.Body.String())
	}
	if got := len(a.hx.requests()); got != n {
		t.Errorf("second call made %d more upstream request(s); want the cached inventory", got-n)
	}
	if first.Body.String() != second.Body.String() {
		t.Error("the cached answer differs from the first")
	}
}

// The cached inventory is not shared with callers: an edit to the returned copy, nested slices
// included, must not reach the next answer.
func TestCapabilitiesCachedInventoryIsNotSharedWithCallers(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))
	b := nouride.Binding{Profile: alice.profile, Key: alice.key}

	first, err := a.svc.discover(context.Background(), b)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Capabilities) == 0 || len(first.Toolsets) == 0 || len(first.Toolsets[0].Tools) == 0 || len(first.Providers) == 0 || len(first.Providers[0].Models) == 0 {
		t.Fatalf("fixture has nothing nested to mutate: %+v", first)
	}
	wantCap, wantName := first.Capabilities[0].Status, first.Toolsets[0].Name
	wantTool, wantModel := first.Toolsets[0].Tools[0], first.Providers[0].Models[0]
	first.Capabilities[0].Status = nouride.StatusUnsupported
	first.Toolsets[0].Name = "edited"
	first.Toolsets[0].Tools[0] = "edited"
	first.Providers[0].Models[0] = "edited"

	n := len(a.hx.requests())
	second, err := a.svc.discover(context.Background(), b)
	if err != nil {
		t.Fatal(err)
	}
	if got := len(a.hx.requests()); got != n {
		t.Fatal("a second discovery ran; want the cached answer")
	}
	if second.Capabilities[0].Status != wantCap || second.Toolsets[0].Name != wantName || second.Toolsets[0].Tools[0] != wantTool || second.Providers[0].Models[0] != wantModel {
		t.Errorf("a caller's edits reached the cache: %+v", second)
	}
}

// The cache is bounded: once capsTTL has passed, discovery runs again.
func TestCapabilitiesCacheExpires(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))

	alice.get("/api/capabilities")
	n := len(a.hx.requests())
	a.svc.now = func() time.Time { return time.Now().Add(capsTTL) }
	if w := alice.get("/api/capabilities"); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	if got := len(a.hx.requests()); got == n {
		t.Error("an expired cache was reused; want a fresh discovery")
	}
}

// The gate runs before the cache: an account that loses its right to ask never sees a cached inventory.
func TestCapabilitiesCacheNeverOutlivesTheRightToAsk(t *testing.T) {
	for name, lose := range map[string]string{
		"suspended":       `UPDATE users SET approval_status = 'SUSPENDED' WHERE id = ?`,
		"binding revoked": `UPDATE tenant_bindings SET status = 'DISABLED' WHERE user_id = ?`,
		"unbound":         `DELETE FROM tenant_bindings WHERE user_id = ?`,
	} {
		t.Run(name, func(t *testing.T) {
			a := newApp(t)
			alice := a.user("alice")
			serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))
			if w := alice.get("/api/capabilities"); w.Code != 200 {
				t.Fatalf("%d %s", w.Code, w.Body.String())
			}
			if _, err := a.db.Exec(lose, alice.id); err != nil {
				t.Fatal(err)
			}
			if w := alice.get("/api/capabilities"); w.Code < 400 || w.Code >= 500 || strings.Contains(w.Body.String(), `"capabilities"`) {
				t.Errorf("%s: got %d %s", name, w.Code, w.Body.String())
			}
		})
	}
}

// A cached inventory belongs to one profile: another account's call still reads under its own binding.
func TestCapabilitiesCacheIsPerProfile(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	bob := a.user("bob")
	serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))

	alice.get("/api/capabilities")
	n := len(a.hx.requests())
	if w := bob.get("/api/capabilities"); w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	fresh := a.hx.requests()[n:]
	if len(fresh) == 0 {
		t.Fatal("bob was served alice's cached inventory")
	}
	for _, r := range fresh {
		if r.Profile != bob.profile || r.Auth != bob.key {
			t.Errorf("bob's discovery used %+v", r)
		}
	}
}

// A secondary read refused yields TENANT_NOT_READY and no inventory.
func TestCapabilitiesSecondaryRefusalIsTenantNotReady(t *testing.T) {
	for _, path := range []string{"/api/control/status", "/api/control/providers", "/api/control/mcp", "/api/control/skills"} {
		for _, st := range []int{401, 403} {
			a := newApp(t)
			alice := a.user("alice")
			serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))
			a.hx.mu.Lock()
			a.hx.failNext["GET "+path] = st // one-shot; each route is read once
			a.hx.mu.Unlock()
			w := alice.get("/api/capabilities")
			if w.Code != 409 || errCode(t, w) != "TENANT_NOT_READY" || strings.Contains(w.Body.String(), `"capabilities"`) {
				t.Errorf("%s %d: %d %s", path, st, w.Code, w.Body.String())
			}
		}
	}
}

func TestCapabilitiesIncludesSkillReadinessAndRuntime(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	serveDiscovery(a, readFixture(t, "../../docs/nouride/fixtures/status.body.json"))

	w1 := alice.get("/api/capabilities")
	if w1.Code != 200 {
		t.Fatalf("%d %s", w1.Code, w1.Body.String())
	}
	inv1 := decodeInv(t, w1.Body.String())
	if inv1.Runtime == nil || inv1.Runtime.Missions != 1 || inv1.Runtime.Jobs != 1 {
		t.Fatalf("expected runtime telemetry, got %+v", inv1.Runtime)
	}
	var foundDiag bool
	for _, sk := range inv1.Skills {
		if sk.Name == "diagrams" {
			foundDiag = true
			if len(sk.Missing) != 1 || sk.Missing[0] != "dot" {
				t.Fatalf("diagrams missing = %v, want [dot]", sk.Missing)
			}
		}
	}
	if !foundDiag {
		t.Fatal("expected diagrams skill in inventory")
	}

	// Second call hits cache and must return an independent clone.
	w2 := alice.get("/api/capabilities")
	if w2.Code != 200 {
		t.Fatalf("%d %s", w2.Code, w2.Body.String())
	}
	inv2 := decodeInv(t, w2.Body.String())
	if inv2.Runtime == nil || inv2.Runtime.Missions != 1 {
		t.Fatalf("cached runtime mismatch: %+v", inv2.Runtime)
	}
}
