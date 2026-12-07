package nouride

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func fixtureBytes(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "docs", "nouride", "fixtures", name))
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}
	return b
}

func TestPhase0SSEFixturesNormalize(t *testing.T) {
	raw := fixtureBytes(t, "events-stream.jsonl")
	sc := bufio.NewScanner(strings.NewReader(string(raw)))
	var kinds []Kind
	for sc.Scan() {
		var frame struct {
			Event string          `json:"event"`
			Data  json.RawMessage `json:"data"`
		}
		if err := json.Unmarshal(sc.Bytes(), &frame); err != nil {
			t.Fatalf("unmarshal fixture line: %v", err)
		}
		name := frame.Event
		if name == "message" {
			name = ""
		}
		n := Normalize(Event{Name: name, Data: frame.Data})
		kinds = append(kinds, n.Kind)
		if n.Kind == KindToolStarted && n.Label != "media__image_generate" {
			t.Fatalf("unexpected tool label: %q", n.Label)
		}
		if n.Kind == KindTerminal && n.State != StateCompleted {
			t.Fatalf("unexpected terminal state: %q", n.State)
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	want := map[Kind]bool{
		KindThinking:      false,
		KindToolStarted:   false,
		KindToolCompleted: false,
		KindDelta:         false,
		KindTerminal:      false,
	}
	for _, k := range kinds {
		if _, ok := want[k]; ok {
			want[k] = true
		}
	}
	for k, seen := range want {
		if !seen {
			t.Fatalf("fixture stream did not produce expected kind %v (got %v)", k, kinds)
		}
	}
}

func TestPhase0RESTFixturesDecode(t *testing.T) {
	statusBody := fixtureBytes(t, "status.body.json")
	providersBody := fixtureBytes(t, "providers.body.json")
	modelsBody := fixtureBytes(t, "providers-models.body.json")
	skillsBody := fixtureBytes(t, "skills.body.json")
	mcpBody := fixtureBytes(t, "mcp.body.json")
	turnsBody := fixtureBytes(t, "session-turns.body.json")
	memBody := fixtureBytes(t, "memory-agent-notes.body.json")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/control/status":
			_, _ = w.Write(statusBody)
		case "/api/control/providers":
			_, _ = w.Write(providersBody)
		case "/api/control/providers/mock/models":
			_, _ = w.Write(modelsBody)
		case "/api/control/providers/nougate-openai/models", "/api/control/providers/nougate-anthropic/models":
			_, _ = w.Write([]byte(`{"ok":false,"models":[]}`))
		case "/api/control/skills":
			_, _ = w.Write(skillsBody)
		case "/api/control/mcp":
			_, _ = w.Write(mcpBody)
		case "/api/control/sessions/ses_assistant:web:dashboard:chat1/turns":
			_, _ = w.Write(turnsBody)
		case "/api/control/memory/agents/assistant":
			_, _ = w.Write(memBody)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := NewClient(ClientOptions{OriginFor: func(string) string { return srv.URL }})
	b := Binding{Profile: "u_alice001", Key: "tok-alice-secret"}

	inv, err := c.Discover(context.Background(), b)
	if err != nil {
		t.Fatalf("Discover: %v", err)
	}
	if len(inv.Providers) != 1 || inv.Providers[0].Slug != "mock" || len(inv.Providers[0].Models) != 2 {
		t.Fatalf("unexpected providers: %+v", inv.Providers)
	}
	if len(inv.Skills) == 0 {
		t.Fatal("expected skills from fixture")
	}
	bySkill := map[string]Skill{}
	for _, sk := range inv.Skills {
		bySkill[sk.Name] = sk
	}
	if !slices.Equal(bySkill["diagrams"].Missing, []string{"dot"}) {
		t.Fatalf("diagrams missing = %v, want [dot]", bySkill["diagrams"].Missing)
	}
	if !slices.Equal(bySkill["document-authoring"].Missing, []string{"tectonic", "pandoc"}) {
		t.Fatalf("document-authoring missing = %v, want [tectonic pandoc]", bySkill["document-authoring"].Missing)
	}
	if len(bySkill["document-reading"].MissingTools) == 0 {
		t.Fatalf("expected document-reading missingTools from fixture")
	}
	if inv.Runtime == nil || inv.Runtime.Missions != 1 || inv.Runtime.Jobs != 1 || inv.Runtime.ContextWindow != 1 {
		t.Fatalf("unexpected runtime: %+v", inv.Runtime)
	}
	if len(inv.Toolsets) < 2 {
		t.Fatalf("expected assistant + mcp toolsets, got %+v", inv.Toolsets)
	}
	mcp := inv.Toolsets[len(inv.Toolsets)-1]
	if mcp.Name != "mcp:media" || mcp.Status != StatusAvailable || mcp.ToolCount != 1 {
		t.Fatalf("expected connected mcp:media to report its 1 tool, got %+v", mcp)
	}

	cat, err := c.ModelOptions(context.Background(), b, false)
	if err != nil {
		t.Fatalf("ModelOptions: %v", err)
	}
	if cat.Provider != "mock" || cat.Model != "mock-chat-v1" {
		t.Fatalf("unexpected default model: %+v", cat)
	}

	msgs, err := c.Transcript(context.Background(), b, "chat1")
	if err != nil {
		t.Fatalf("Transcript: %v", err)
	}
	if len(msgs) != 2 || msgs[0].Role != "user" || msgs[1].Role != "assistant" || len(msgs[1].Tools) != 1 {
		t.Fatalf("unexpected transcript: %+v", msgs)
	}

	mem, err := c.Memory(context.Background(), b)
	if err != nil {
		t.Fatalf("Memory: %v", err)
	}
	if mem.Memory == nil {
		t.Fatal("expected non-nil Memory slice")
	}
}
