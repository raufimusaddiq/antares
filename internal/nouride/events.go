package nouride

import (
	"encoding/json"
	"strings"

	"github.com/raufimusaddiq/antares/internal/redact"
)

// Kind is what an upstream SSE frame means to Antares.
type Kind int

const (
	KindIgnore Kind = iota
	KindDelta
	KindToolStarted
	KindToolCompleted
	KindApproval
	KindClarify
	KindPromptSettled
	KindThinking
	KindStatus
	KindTerminal
)

// Normalized is one upstream frame in Antares' closed vocabulary.
type Normalized struct {
	Kind       Kind
	Text       string
	ToolID     string
	Label      string
	Summary    string
	Failed     bool
	DurationMs *int64
	State      string
	Output     string
	Intr       bool
	Usage      *Usage

	PromptID string
	Gen      *int64
	Detail   string
	Choices  []string
}

const (
	maxDelta   = 64 << 10
	maxLabel   = 200
	maxSummary = 2000
	maxPrompt  = 2000
)

// Normalize maps a Nouride Event Protocol 1.10 SSE frame to Antares' closed
// vocabulary. Unknown or private frames (hello, gap, bye, reasoning, context,
// audit, steer, etc.) return KindIgnore.
func Normalize(ev Event) Normalized {
	var raw map[string]any
	if len(ev.Data) > 0 {
		_ = json.Unmarshal(ev.Data, &raw)
	}
	evName := strings.ToLower(strings.TrimSpace(ev.Name))
	if evName == "thinking" {
		return Normalized{Kind: KindThinking}
	}
	if evName == "hello" || evName == "reset" || evName == "gap" || evName == "bye" {
		return Normalized{Kind: KindIgnore}
	}

	kindStr, _ := raw["kind"].(string)
	data, _ := raw["data"].(map[string]any)
	if data == nil {
		return Normalized{Kind: KindIgnore}
	}

	switch strings.ToLower(kindStr) {
	case "reply":
		if txt, ok := data["text"].(string); ok && txt != "" {
			return Normalized{Kind: KindDelta, Text: clip(txt, maxDelta)}
		}
	case "tool":
		id := firstValidID(data, "callId", "toolCallId", "id")
		name := clip(firstString(data, "name", "tool"), maxLabel)
		detail := clip(redact.Clean(firstString(data, "text")), maxLabel)
		return Normalized{Kind: KindToolStarted, ToolID: id, Label: name, Detail: detail}
	case "tool_done":
		id := firstValidID(data, "callId", "toolCallId", "id")
		failed, _ := data["error"].(bool)
		if outcome, _ := data["outcome"].(string); outcome != "" && outcome != "ok" {
			failed = true
		}
		summary := clip(redact.Clean(firstString(data, "text")), maxSummary)
		return Normalized{Kind: KindToolCompleted, ToolID: id, Summary: summary, Failed: failed}
	case "waiting":
		pid := firstValidID(data, "approvalId", "requestId", "id")
		name := clip(firstString(data, "name", "tool"), maxLabel)
		text := clip(redact.Clean(firstString(data, "text")), maxPrompt)
		return Normalized{
			Kind:     KindApproval,
			PromptID: pid,
			Label:    name,
			Text:     text,
			Choices:  parseApprovalChoices(data),
		}
	case "compact":
		phase, _ := data["phase"].(string)
		switch strings.ToLower(phase) {
		case "start", "trimmed", "pruned":
			return Normalized{Kind: KindStatus, Text: "Compacting conversation…"}
		case "done":
			return Normalized{Kind: KindStatus, Text: ""}
		}
	case "retry":
		reason, _ := data["reason"].(string)
		if strings.ToLower(reason) == "fallback" {
			return Normalized{Kind: KindStatus, Text: "Retrying with fallback model…"}
		}
		return Normalized{Kind: KindStatus, Text: "Retrying request…"}
	case "turn":
		phase, _ := data["phase"].(string)
		if strings.ToLower(phase) != "end" {
			return Normalized{Kind: KindIgnore}
		}
		rawStatus, _ := data["status"].(string)
		st, intr := reduceState(rawStatus)
		out := clip(firstString(data, "reply", "output", "text"), maxOutput)
		// Nouride caps turn-end `reply` at 4000 chars while reporting full `replyChars`;
		// clear truncated previews so callers fall back to accumulated deltas or /turns.
		if rc, ok := data["replyChars"].(float64); ok && int(rc) > len([]rune(out)) {
			out = ""
		}
		return Normalized{
			Kind:   KindTerminal,
			State:  st,
			Output: out,
			Intr:   intr,
			Usage:  parseTurnUsage(data),
		}
	}
	return Normalized{Kind: KindIgnore}
}

func firstValidID(d map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := d[k].(string); ok && ValidID(s) {
			return s
		}
	}
	return ""
}

func firstString(d map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := d[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

func clip(s string, n int) string {
	if len(s) > n {
		s = s[:n]
	}
	return strings.ToValidUTF8(s, "")
}

func parseApprovalChoices(d map[string]any) []string {
	raw, ok := d["choices"].([]any)
	if !ok || len(raw) == 0 {
		return []string{"once", "deny"}
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		s, ok := item.(string)
		if !ok {
			continue
		}
		if s == "allow-once" {
			s = "once"
		}
		out = append(out, s)
	}
	if len(out) == 0 {
		return []string{"once", "deny"}
	}
	return out
}
