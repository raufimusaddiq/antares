package chat

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/raufimusaddiq/antares/internal/nouride"
)

// #248: each person sees only the memory of the container bound to their own account. Nothing the client sends picks a
// profile, and accounts that may not use the assistant are refused before Nouride is contacted.
func TestMemoryIsTheCallersOwnOnly(t *testing.T) {
	a := newApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	a.hx.mu.Lock()
	a.hx.memDoc[alice.profile] = `{"content":"## Notes\n- ALICE-FACT\n- alice note\n","exists":true}`
	a.hx.memDoc[bob.profile] = `{"content":"## Notes\n- BOB-FACT\n","exists":true}`
	a.hx.mu.Unlock()
	for _, c := range []struct {
		p          *person
		want, leak string
	}{{alice, "ALICE-FACT", "BOB-FACT"}, {bob, "BOB-FACT", "ALICE-FACT"}} {
		w := c.p.get("/api/me/memory")
		var m nouride.Memory
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil || len(m.Memory) == 0 || m.Memory[0] != c.want || strings.Contains(w.Body.String(), c.leak) {
			t.Errorf("%s: %d %s", c.p.sub, w.Code, w.Body.String())
		}
		// Naming a profile is refused outright, before Nouride is contacted.
		if w := c.p.get("/api/me/memory?slug=u_aliceprofile&profile=u_bobbyprofile"); w.Code != 400 || strings.Contains(w.Body.String(), c.leak) {
			t.Errorf("%s naming a profile: %d %s", c.p.sub, w.Code, w.Body.String())
		}
	}

	before := len(a.hx.requests())
	for who, p := range map[string]*person{
		"pending":    a.account("pend", "USER", "PENDING", "UNPROVISIONED"),
		"suspended":  a.account("susp", "USER", "SUSPENDED", "DISABLED"),
		"no binding": a.account("nobind", "USER", "APPROVED", "UNPROVISIONED"),
	} {
		if w := p.get("/api/me/memory"); w.Code < 400 || w.Code >= 500 {
			t.Errorf("%s: %d %s", who, w.Code, w.Body.String())
		}
	}
	if got := len(a.hx.requests()) - before; got != 0 {
		t.Errorf("%d upstream call(s) sent for accounts that may not use the assistant", got)
	}

	a.hx.mu.Lock()
	a.hx.failNext["GET /api/control/memory/agents/assistant"] = 503
	a.hx.mu.Unlock()
	if w := alice.get("/api/me/memory"); w.Code != 503 || strings.Contains(w.Body.String(), "ALICE-FACT") {
		t.Errorf("upstream failure: %d %s", w.Code, w.Body.String())
	}
}
