package chat

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode"
)

// Private memory scoping: what Antares controls is which user container origin,
// token, and Nouride chatId every call carries. These tests prove that against a
// per-profile fake Nouride whose memory is keyed by profile.

// completeRun finishes a run with the fake's answer.
func completeRun(t *testing.T, a *app, p *person, chat, text string) (out string) {
	t.Helper()
	run := p.send(chat, text)
	_, fr := a.hx.runWithInput(t, text)
	s := p.open(run, "")
	recv(t, fr.opens, "upstream stream")
	a.hx.mu.Lock()
	out = fr.output
	a.hx.mu.Unlock()
	b, _ := json.Marshal(map[string]string{"output": out})
	a.hx.push(fr, "run.completed", string(b))
	s.waitFor(t, "run.completed")
	<-s.done
	return out
}

// TestSessionKeyIsPerUserAndSessionIsPerChat verifies distinct Nouride sessions per
// chat and strict per-profile isolation across containers.
func TestSessionKeyIsPerUserAndSessionIsPerChat(t *testing.T) {
	a := newApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	a1, a2, b1 := alice.newChat(), alice.newChat(), bob.newChat()
	completeRun(t, a, alice, a1, "first")
	completeRun(t, a, alice, a2, "second")
	completeRun(t, a, bob, b1, "third")

	for _, r := range a.hx.requests() {
		if r.Profile == alice.profile && r.Auth != alice.key {
			t.Errorf("alice request carried wrong token: %+v", r)
		}
		if r.Profile == bob.profile && r.Auth != bob.key {
			t.Errorf("bob request carried wrong token: %+v", r)
		}
		if r.Profile == alice.profile && (strings.Contains(r.Body, bob.id) || r.Auth == bob.key) {
			t.Errorf("alice call carried bob identity: %+v", r)
		}
		if r.Profile == bob.profile && (strings.Contains(r.Body, alice.id) || r.Auth == alice.key) {
			t.Errorf("bob call carried alice identity: %+v", r)
		}
	}
	sa1, sa2, sb1 := decodeSession(t, a, alice, a1), decodeSession(t, a, alice, a2), decodeSession(t, a, bob, b1)
	if sa1 == sa2 || sa1 == sb1 || sa2 == sb1 {
		t.Errorf("sessions are shared: %s %s %s", sa1, sa2, sb1)
	}
	_ = unicode.IsControl
}

// §5.6: A's memory recalls for A in a new chat; B never recalls it; a different
// key or session offered by the client changes nothing.
func TestMemoryOfOneUserIsNeverRecalledForAnother(t *testing.T) {
	a := newApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	ca1, ca2, cb := alice.newChat(), alice.newChat(), bob.newChat()

	completeRun(t, a, alice, ca1, "remember canary-7f3a-for-alice")
	if got := completeRun(t, a, alice, ca2, "recall as alice"); got != "canary-7f3a-for-alice" {
		t.Errorf("alice in a new chat recalls %q", got)
	}
	if got := completeRun(t, a, bob, cb, "recall as bob"); got != "" {
		t.Errorf("bob recalled %q", got)
	}
	// Bob tries to borrow Alice's identity in every client-controllable place: refused, nothing sent.
	before := len(a.hx.requests())
	for _, h := range []map[string]string{
		{"X-Hermes-Session-Key": "chatui:user:" + alice.id},
		{"X-Hermes-Session-Id": decodeSession(t, a, alice, ca1)},
		{"X-Hermes-Profile": alice.profile},
		{"Authorization": "Bearer " + alice.key},
	} {
		h["Idempotency-Key"] = nextIdem()
		if w := bob.do("POST", "/api/chats/"+cb+"/messages", h, map[string]string{"input": "recall"}); w.Code != 400 {
			t.Errorf("bob with %v: %d", h, w.Code)
		}
	}
	if w := bob.do("POST", "/api/chats/"+cb+"/messages", map[string]string{"Idempotency-Key": nextIdem()}, map[string]string{"input": "x", "hermes_session_id": decodeSession(t, a, alice, ca1)}); w.Code != 400 {
		t.Errorf("session id in the body: %d", w.Code)
	}
	if n := len(a.hx.requests()); n != before {
		t.Errorf("%d request(s) reached Nouride from refused attempts", n-before)
	}
	for _, r := range a.hx.requests() {
		if r.Profile == bob.profile && (strings.Contains(r.Body, alice.id) || r.Auth == alice.key) {
			t.Errorf("Bob's call carried Alice's identity: %+v", r)
		}
	}
}

// §5.6: invalid per-profile key fails closed; no other credential is tried.
func TestWrongProfileKeyFailsClosedWithoutFallback(t *testing.T) {
	a := newApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	chat := bob.newChat()
	// Hermes now expects a different key for Bob's profile than the one Antares holds.
	a.hx.mu.Lock()
	a.hx.keys[bob.profile] = "rotated-elsewhere-key-0123456789"
	a.hx.mu.Unlock()
	before := len(a.hx.requests())
	run := bob.send(chat, "hello")
	eventually(t, func() bool { return bob.runStatus(run) == "FAILED" }, "the run to fail")
	if w := bob.get("/api/chats/" + chat + "/messages"); w.Code < 400 || strings.Contains(w.Body.String(), `"messages":[`) {
		t.Errorf("history with a rejected key: %d %s", w.Code, w.Body.String())
	}
	for _, r := range a.hx.requests()[before:] {
		if r.Auth != bob.key {
			t.Errorf("a different credential was tried: %q on %s", r.Auth, r.Path)
		}
		if r.Profile != bob.profile {
			t.Errorf("a different profile was tried: %s", r.Profile)
		}
	}
	_ = alice
}

// §5.6: A and B stream at the same time; neither sees the other's events or text.
func TestSimultaneousStreamsNeverCross(t *testing.T) {
	a := newApp(t)
	alice, bob := a.user("alice"), a.user("bobby")
	ca, cb := alice.newChat(), bob.newChat()
	ra, rb := alice.send(ca, "alice asks"), bob.send(cb, "bob asks")
	_, fa := a.hx.runWithInput(t, "alice asks")
	_, fb := a.hx.runWithInput(t, "bob asks")
	sa, sb := alice.open(ra, ""), bob.open(rb, "")
	recv(t, fa.opens, "alice's upstream")
	recv(t, fb.opens, "bob's upstream")
	for i := 0; i < 20; i++ { // interleaved deltas
		a.hx.push(fa, "assistant.delta", `{"delta":"A`+string(rune('a'+i))+` "}`)
		a.hx.push(fb, "assistant.delta", `{"delta":"B`+string(rune('a'+i))+` "}`)
	}
	a.hx.push(fa, "run.completed", `{}`)
	a.hx.push(fb, "run.completed", `{}`)
	sa.waitFor(t, "run.completed")
	sb.waitFor(t, "run.completed")
	if strings.Contains(sa.text(), "B") || strings.Contains(sb.text(), "A") {
		t.Errorf("text crossed: alice %q bob %q", sa.text(), sb.text())
	}
	if !strings.HasPrefix(sa.text(), "Aa Ab ") || !strings.HasPrefix(sb.text(), "Ba Bb ") {
		t.Errorf("deltas lost or reordered: %q / %q", sa.text(), sb.text())
	}
	for _, e := range sa.events() {
		if strings.Contains(e.Data, rb) || strings.Contains(e.Data, cb) {
			t.Errorf("alice's stream carries bob's ids: %s", e.Data)
		}
	}
	// Bob cannot subscribe to Alice's run, even while it streams.
	if w := bob.get("/api/runs/" + ra + "/events"); w.Code != 404 {
		t.Errorf("bob subscribed to alice's run: %d", w.Code)
	}
}
