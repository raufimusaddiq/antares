package blog

import (
	"context"
	"encoding/json"
	"errors"
	"sync"

	"github.com/raufimusaddiq/antares/internal/nouride"
)

// fakeNouride is the part of Nouride a check talks to, scripted: what each run emits, and what fails. It records every
// call with the binding it was made under, so a test can prove whose assistant did the work.
type fakeNouride struct {
	mu           sync.Mutex
	sessions     int
	runs         []nouride.RunRequest
	bindings     []nouride.Binding
	stopped      []string
	nextRun      int
	discovers    int
	defaultModel nouride.ModelCatalog
	modelErr     error
	deleted      []string
	usage        map[string]any

	// script is what a run's event stream does. nil: finish at once with output.
	script func(ctx context.Context, emit func(name string, data map[string]any) error) error
	// output is the final text of a run that completes.
	output string

	createSessionErr, createRunErr, getRunErr, discoverErr error
	status                                                 nouride.RunStatus
	toolsets                                               []nouride.Toolset
}

func newFake() *fakeNouride {
	return &fakeNouride{toolsets: []nouride.Toolset{{Name: "assistant", Status: nouride.StatusAvailable, Tools: []string{"web_search"}}}}
}

func (f *fakeNouride) note(b nouride.Binding) {
	f.bindings = append(f.bindings, b)
}

func (f *fakeNouride) CreateSession(ctx context.Context, b nouride.Binding) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.note(b)
	if f.createSessionErr != nil {
		return "", f.createSessionErr
	}
	f.sessions++
	return "sess" + string(rune('a'+f.sessions)) + "00000000", nil
}

func (f *fakeNouride) CreateRun(ctx context.Context, b nouride.Binding, r nouride.RunRequest) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.note(b)
	if f.createRunErr != nil {
		return "", f.createRunErr
	}
	f.runs = append(f.runs, r)
	f.nextRun++
	return "run" + string(rune('a'+f.nextRun)) + "00000000", nil
}

func (f *fakeNouride) StreamEvents(ctx context.Context, b nouride.Binding, runID string, fn func(nouride.Event) error) error {
	f.mu.Lock()
	f.note(b)
	script, output := f.script, f.output
	f.mu.Unlock()
	emit := func(name string, data map[string]any) error {
		env := toNourideEnvelope(name, data)
		raw, _ := json.Marshal(env)
		evName := name
		if envName, _ := env["event"].(string); envName != "" {
			evName = envName
		}
		return fn(nouride.Event{Name: evName, Data: raw})
	}
	if script != nil {
		return script(ctx, emit)
	}
	_ = emit("tool.started", map[string]any{"tool": "web_search", "preview": "a query", "tool_call_id": "c1"})
	_ = emit("tool.completed", map[string]any{"tool": "web_search", "preview": "", "error": false, "tool_call_id": "c1"})
	done := map[string]any{"output": output}
	f.mu.Lock()
	if f.usage != nil {
		for k, v := range f.usage {
			done[k] = v
		}
		if _, ok := done["model"]; !ok {
			done["model"] = "gpt-test"
		}
	}
	f.mu.Unlock()
	return emit("run.completed", done)
}

func toNourideEnvelope(name string, data map[string]any) map[string]any {
	d := map[string]any{}
	for k, v := range data {
		d[k] = v
	}
	switch name {
	case "tool.started":
		if _, ok := d["name"]; !ok {
			d["name"] = d["tool"]
		}
		if _, ok := d["callId"]; !ok {
			d["callId"] = d["tool_call_id"]
		}
		if _, ok := d["text"]; !ok {
			d["text"] = d["preview"]
		}
		return map[string]any{"kind": "tool", "data": d}
	case "tool.completed":
		if _, ok := d["callId"]; !ok {
			d["callId"] = d["tool_call_id"]
		}
		if _, ok := d["text"]; !ok {
			d["text"] = d["preview"]
		}
		return map[string]any{"kind": "tool_done", "data": d}
	case "assistant.delta":
		if _, ok := d["text"]; !ok {
			d["text"] = d["delta"]
		}
		return map[string]any{"kind": "reply", "data": d}
	case "approval.request":
		if _, ok := d["approvalId"]; !ok {
			d["approvalId"] = d["request_id"]
		}
		if _, ok := d["text"]; !ok {
			d["text"] = d["command"]
		}
		return map[string]any{"kind": "waiting", "data": d}
	case "reasoning.available":
		return map[string]any{"event": "thinking", "kind": "thinking", "data": d}
	case "run.completed":
		d["phase"] = "end"
		d["status"] = "completed"
		if _, ok := d["reply"]; !ok {
			d["reply"] = d["output"]
		}
		if _, ok := d["inputTokens"]; !ok && d["input_tokens"] != nil {
			d["inputTokens"] = d["input_tokens"]
		}
		if _, ok := d["outputTokens"]; !ok && d["output_tokens"] != nil {
			d["outputTokens"] = d["output_tokens"]
		}
		return map[string]any{"kind": "turn", "data": d}
	case "run.cancelled":
		d["phase"] = "end"
		d["status"] = "cancelled"
		return map[string]any{"kind": "turn", "data": d}
	case "run.failed":
		d["phase"] = "end"
		d["status"] = "error"
		return map[string]any{"kind": "turn", "data": d}
	default:
		return map[string]any{"kind": name, "data": d}
	}
}

func (f *fakeNouride) GetRun(ctx context.Context, b nouride.Binding, runID string) (nouride.RunStatus, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.note(b)
	return f.status, f.getRunErr
}

func (f *fakeNouride) StopRun(ctx context.Context, b nouride.Binding, runID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.note(b)
	f.stopped = append(f.stopped, runID)
	return nil
}

func (f *fakeNouride) DeleteSession(ctx context.Context, b nouride.Binding, sessionID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.note(b)
	f.deleted = append(f.deleted, sessionID)
	return nil
}

func (f *fakeNouride) ModelOptions(ctx context.Context, b nouride.Binding, refresh bool) (nouride.ModelCatalog, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.note(b)
	return f.defaultModel, f.modelErr
}

func (f *fakeNouride) Discover(ctx context.Context, b nouride.Binding) (nouride.Inventory, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.note(b)
	f.discovers++
	if f.discoverErr != nil {
		return nouride.Inventory{}, f.discoverErr
	}
	return nouride.Inventory{Toolsets: f.toolsets}, nil
}

func (f *fakeNouride) snapshot() (sessions int, runs []nouride.RunRequest, bindings []nouride.Binding, stopped []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sessions, append([]nouride.RunRequest(nil), f.runs...), append([]nouride.Binding(nil), f.bindings...), append([]string(nil), f.stopped...)
}

var errBoom = errors.New("boom")
