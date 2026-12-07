package nouride

import (
	"context"
	"net/http"
	"net/url"
	"sync"
)

const (
	StatusAvailable   = "available"
	StatusUnsupported = "unsupported"
)

const (
	CapModels       = "models"
	CapModelLock    = "model_lock"
	CapSettings     = "settings"
	CapToolsets     = "toolsets"
	CapSkills       = "skills"
	CapToolProgress = "tool_progress"
	CapApprovals    = "run_approvals"
	CapClarify      = "clarification"
	CapRegenerate   = "regenerate"
	CapEditTurn     = "edit_turn"
	CapRewind       = "rewind"
	CapChatDelete   = "chat_delete"
	CapSteer        = "steer"
	CapCompaction   = "compaction"
)

const (
	maxModelsPerRow = 200
	maxListed       = 500
)

type Capability struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

type Toolset struct {
	Name   string   `json:"name"`
	Status string   `json:"status"`
	Reason string   `json:"reason,omitempty"`
	Tools  []string `json:"tools"`
	// ToolCount is what an MCP server reports; its tools/list names are not exposed by the backend.
	ToolCount int `json:"toolCount,omitempty"`
}

type Provider struct {
	Slug        string   `json:"slug"`
	Name        string   `json:"name"`
	Models      []string `json:"models"`
	TotalModels int      `json:"totalModels"`
}

type Skill struct {
	Name         string   `json:"name"`
	Description  string   `json:"description"`
	Category     string   `json:"category"`
	Enabled      *bool    `json:"enabled,omitempty"`
	Toggleable   bool     `json:"toggleable,omitempty"`
	Missing      []string `json:"missing,omitempty"`
	MissingTools []string `json:"missingTools,omitempty"`
}

type AgentRuntime struct {
	ContextWindow   int    `json:"contextWindow,omitempty"`
	Effort          string `json:"effort,omitempty"`
	Missions        int    `json:"missions,omitempty"`
	MissionsWaiting int    `json:"missionsWaiting,omitempty"`
	Jobs            int    `json:"jobs,omitempty"`
	Waiting         int    `json:"waiting,omitempty"`
	InFlight        int    `json:"inFlight,omitempty"`
	Helpers         int    `json:"helpers,omitempty"`
}

type Inventory struct {
	Capabilities []Capability  `json:"capabilities"`
	Toolsets     []Toolset     `json:"toolsets"`
	Providers    []Provider    `json:"providers"`
	Skills       []Skill       `json:"skills"`
	Runtime      *AgentRuntime `json:"runtime,omitempty"`
}

type statusDoc struct {
	Status  string `json:"status"`
	Durable struct {
		InFlight int `json:"inFlight"`
		Waiting  int `json:"waiting"`
	} `json:"durable"`
	Helpers []any `json:"helpers"`
	Agents  []struct {
		ID        string   `json:"id"`
		Enabled   bool     `json:"enabled"`
		EveryTool bool     `json:"everyTool"`
		Provider  string   `json:"provider"`
		Model     string   `json:"model"`
		Tools     []string `json:"tools"`
		Effort    *string  `json:"effort"`
		EffortDef *string  `json:"effortDefault"`
		Activity  struct {
			Jobs            int `json:"jobs"`
			Missions        int `json:"missions"`
			MissionsWaiting int `json:"missionsWaiting"`
			Waiting         int `json:"waiting"`
		} `json:"activity"`
		ContextWindow struct {
			Tokens int `json:"tokens"`
		} `json:"contextWindow"`
	} `json:"agents"`
}

type providersDoc struct {
	Providers []struct {
		Name string `json:"name"`
		Kind string `json:"kind"`
	} `json:"providers"`
}

type mcpDoc struct {
	Servers []struct {
		AgentID   string `json:"agentId"`
		Server    string `json:"server"`
		Connected bool   `json:"connected"`
		Tools     int    `json:"tools"`
	} `json:"servers"`
}

func unsupported(id, label, reason string) Capability {
	return Capability{ID: id, Label: label, Status: StatusUnsupported, Reason: reason}
}

func available(id, label string) Capability {
	return Capability{ID: id, Label: label, Status: StatusAvailable}
}

func (c *Client) getJSON(ctx context.Context, b Binding, path string, v any, limit int64) (ok, tenant bool) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, path, nil, nil)
	if err != nil {
		return false, CodeOf(err) == CodeTenantNotReady
	}
	return readJSON(resp, v, limit) == nil, false
}

// Discover reads the tenant's Nouride status, providers/models, skills, and MCP
// connections, returning an honest capability-driven Inventory.
func (c *Client) Discover(ctx context.Context, b Binding) (Inventory, error) {
	inv := Inventory{Toolsets: []Toolset{}, Providers: []Provider{}, Skills: []Skill{}}

	var (
		st          statusDoc
		stOK, stTen bool
		pv          providersDoc
		pvOK, pvTen bool
		mc          mcpDoc
		mcOK, mcTen bool
		sk          []Skill
		skErr       error
	)

	var wg sync.WaitGroup
	wg.Add(4)
	go func() { defer wg.Done(); stOK, stTen = c.getJSON(ctx, b, "/api/control/status", &st, maxAPIResponse) }()
	go func() {
		defer wg.Done()
		pvOK, pvTen = c.getJSON(ctx, b, "/api/control/providers", &pv, maxAPIResponse)
	}()
	go func() { defer wg.Done(); mcOK, mcTen = c.getJSON(ctx, b, "/api/control/mcp", &mc, maxAPIResponse) }()
	go func() { defer wg.Done(); sk, skErr = c.Skills(ctx, b) }()
	wg.Wait()

	if stTen || pvTen || mcTen || (skErr != nil && CodeOf(skErr) == CodeTenantNotReady) {
		return Inventory{}, fail(CodeTenantNotReady)
	}

	// Probe models for each declared provider without gating on hasCredential.
	if pvOK {
		for _, p := range pv.Providers {
			if len(inv.Providers) >= maxListed || !printable(p.Name) {
				break
			}
			models, tenant, err := c.probeProviderModels(ctx, b, p.Name)
			if tenant {
				return Inventory{}, fail(CodeTenantNotReady)
			}
			if err != nil || len(models) == 0 {
				continue
			}
			bounded := boundedNames(models, maxModelsPerRow)
			inv.Providers = append(inv.Providers, Provider{
				Slug:        p.Name,
				Name:        p.Name,
				Models:      bounded,
				TotalModels: len(models),
			})
		}
	}

	// Build toolsets from agent tools + MCP connections.
	var agentTools []string
	agentReady := false
	var runtime *AgentRuntime
	if stOK {
		for _, a := range st.Agents {
			if a.ID == defaultAgentID || len(st.Agents) == 1 {
				agentReady = a.Enabled
				agentTools = a.Tools
				if agentReady {
					var effort string
					if a.Effort != nil && printable(*a.Effort) {
						effort = *a.Effort
					} else if a.EffortDef != nil && printable(*a.EffortDef) {
						effort = *a.EffortDef
					}
					rt := AgentRuntime{
						ContextWindow:   a.ContextWindow.Tokens,
						Effort:          effort,
						Missions:        a.Activity.Missions,
						MissionsWaiting: a.Activity.MissionsWaiting,
						Jobs:            a.Activity.Jobs,
						Waiting:         a.Activity.Waiting + st.Durable.Waiting,
						InFlight:        st.Durable.InFlight,
						Helpers:         len(st.Helpers),
					}
					if rt != (AgentRuntime{}) {
						runtime = &rt
					}
				}
				break
			}
		}
	}
	inv.Runtime = runtime
	if len(agentTools) > 0 {
		inv.Toolsets = append(inv.Toolsets, Toolset{
			Name:   "assistant",
			Status: StatusAvailable,
			Tools:  boundedNames(agentTools, 100),
		})
	}
	if mcOK {
		for _, srv := range mc.Servers {
			ts := Toolset{Name: "mcp:" + srv.Server, Status: StatusUnsupported, Tools: []string{}, ToolCount: srv.Tools}
			if srv.Connected && srv.Tools > 0 {
				ts.Status = StatusAvailable
			} else if !srv.Connected {
				ts.Reason = "MCP server is not connected"
			} else {
				ts.Reason = "MCP server reported no tools"
			}
			inv.Toolsets = append(inv.Toolsets, ts)
		}
	}
	if skErr == nil {
		inv.Skills = sk
	}

	modelsCap := unsupported(CapModels, "Model choices", "The assistant reported no reachable provider models")
	if len(inv.Providers) > 0 {
		modelsCap = available(CapModels, "Model choices")
	}
	toolsetsCap := unsupported(CapToolsets, "Tools", "The assistant reported no enabled tools")
	if len(inv.Toolsets) > 0 {
		toolsetsCap = available(CapToolsets, "Tools")
	}
	skillsCap := unsupported(CapSkills, "Skills", "The assistant reported no installed skills")
	if len(inv.Skills) > 0 {
		skillsCap = available(CapSkills, "Skills")
	}

	progressCap := unsupported(CapToolProgress, "Live tool progress", "The assistant is not ready")
	approvalsCap := unsupported(CapApprovals, "Run approvals", "The assistant is not ready")
	deleteCap := unsupported(CapChatDelete, "Delete conversations", "The assistant is not ready")
	steerCap := unsupported(CapSteer, "Steer a running reply", "The assistant is not ready")
	lockCap := unsupported(CapModelLock, "Per-chat model", "The assistant is not ready")

	if stOK && agentReady {
		progressCap = available(CapToolProgress, "Live tool progress")
		approvalsCap = available(CapApprovals, "Run approvals")
		deleteCap = available(CapChatDelete, "Delete conversations")
		steerCap = available(CapSteer, "Steer a running reply")
		lockCap = available(CapModelLock, "Per-chat model")
	}

	settingsCap := unsupported(CapSettings, "Change backend settings", "Managed by Antares provisioning policy")
	clarifyCap := unsupported(CapClarify, "Clarification prompts", "The assistant does not expose interactive clarification prompts")
	regenCap := unsupported(CapRegenerate, "Regenerate an answer", "The assistant has no route to retry an answer; start a new chat instead")
	editCap := unsupported(CapEditTurn, "Edit an earlier message", "The assistant has no route to branch a chat at an earlier message")
	rewindCap := unsupported(CapRewind, "Rewind the last turn", "The assistant has no route to remove the last turn")
	compactCap := unsupported(CapCompaction, "Compact the conversation", "The assistant compacts context automatically; manual compaction route is not exposed")

	inv.Capabilities = []Capability{
		modelsCap, lockCap, settingsCap, toolsetsCap, skillsCap,
		progressCap, approvalsCap, clarifyCap, regenCap, editCap,
		rewindCap, deleteCap, steerCap, compactCap,
	}
	return inv, nil
}

func (c *Client) probeProviderModels(ctx context.Context, b Binding, providerName string) (models []string, tenant bool, err error) {
	var out struct {
		OK     bool     `json:"ok"`
		Models []string `json:"models"`
	}
	ok, ten := c.getJSON(ctx, b, "/api/control/providers/"+url.PathEscape(providerName)+"/models", &out, maxAPIResponse)
	if ten {
		return nil, true, fail(CodeTenantNotReady)
	}
	if !ok || !out.OK {
		return nil, false, nil
	}
	return out.Models, false, nil
}

func printable(s string) bool {
	if s == "" || len(s) > 200 {
		return false
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func boundedNames(in []string, max int) []string {
	out := []string{}
	for _, s := range in {
		if len(out) >= max {
			break
		}
		if printable(s) {
			out = append(out, s)
		}
	}
	return out
}
