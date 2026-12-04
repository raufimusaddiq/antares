package chat

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/raufimusaddiq/antares/internal/writing"
)

// ownInstructions are a run's instructions without the built-in writing rules every run carries first (specs/005-antislop-writing;
// writing_rules_test.go tests those): what the chat's own settings and the person's preferences added. "" when nothing.
func ownInstructions(t *testing.T, body map[string]any) string {
	t.Helper()
	instr, _ := body["instructions"].(string)
	rules := writing.Text()
	if instr != rules && !strings.HasPrefix(instr, rules+"\n\n") {
		t.Fatalf("a run without the writing rules first: %q", instr)
	}
	return strings.TrimPrefix(strings.TrimPrefix(instr, rules), "\n\n")
}

// runBodyFor returns the POST /api/control/chat/send body Nouride received for this input,
// enriched with "instructions" from the synced SOUL.md for that profile.
func runBodyFor(t *testing.T, a *app, input string) map[string]any {
	t.Helper()
	a.hx.runWithInput(t, input)
	a.hx.mu.Lock()
	defer a.hx.mu.Unlock()
	for _, r := range a.hx.reqs {
		if r.Method == "POST" && r.Path == "/api/control/chat/send" && strings.Contains(r.Body, input) {
			var b map[string]any
			if err := json.Unmarshal([]byte(r.Body), &b); err != nil {
				t.Fatal(err)
			}
			soul := a.hx.souls[r.Profile]
			instr := strings.TrimSuffix(strings.TrimPrefix(soul, "# SOUL\n\n"), "\n")
			b["instructions"] = instr
			return b
		}
	}
	t.Fatalf("no run body for %q", input)
	return nil
}

// #111, LLM-ACC-012: A's personality reaches A's next run as Hermes' per-run instructions, framed as lower priority
// than the profile's own prompt, and only A's profile receives it; B's runs carry none. Clearing it stops it.
func TestPersonalityAppliesToTheOwnersNextRunOnly(t *testing.T) {
	a := newApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	if w := alice.do("PUT", "/api/me/personality", nil, map[string]string{"text": "  Answer in Indonesian. Be brief.  "}); w.Code != 200 {
		t.Fatalf("put: %d %s", w.Code, w.Body.String())
	}
	if got := decodeBody[personalityView](t, alice.get("/api/me/personality")); got.Text != "Answer in Indonesian. Be brief." || got.Max != maxPersonality {
		t.Fatalf("read back: %+v", got)
	}
	if got := decodeBody[personalityView](t, bob.get("/api/me/personality")); got.Text != "" {
		t.Fatalf("bob sees %q", got.Text)
	}
	alice.send(alice.newPlainChat(), "alice asks")
	body := runBodyFor(t, a, "alice asks")
	instr := ownInstructions(t, body)
	if !strings.HasPrefix(instr, personalityPrefix) || !strings.HasSuffix(instr, "Answer in Indonesian. Be brief.") {
		t.Errorf("alice's run instructions: %q", instr)
	}
	bob.send(bob.newPlainChat(), "bob asks")
	if i := ownInstructions(t, runBodyFor(t, a, "bob asks")); i != "" {
		t.Errorf("bob's run carries instructions: %v", i)
	}
	alice.do("PUT", "/api/me/personality", nil, map[string]string{"text": ""})
	alice.send(alice.newPlainChat(), "alice again")
	if i := ownInstructions(t, runBodyFor(t, a, "alice again")); i != "" {
		t.Errorf("cleared personality still sent: %v", i)
	}
}

func TestPersonalityInputIsStrict(t *testing.T) {
	a := newApp(t)
	alice := a.user("alice")
	for name, body := range map[string]any{
		"missing":      map[string]any{},
		"too long":     map[string]string{"text": strings.Repeat("x", maxPersonality+1)},
		"not a string": map[string]any{"text": 5},
		"server field": map[string]any{"text": "x", "profile": "u_other"},
	} {
		if w := alice.do("PUT", "/api/me/personality", nil, body); w.Code != 400 {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	if got := decodeBody[personalityView](t, alice.get("/api/me/personality")); got.Text != "" {
		t.Errorf("a refused write changed it: %q", got.Text)
	}
}
