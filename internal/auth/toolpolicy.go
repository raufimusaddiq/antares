package auth

import (
	"encoding/json"
	"io"
	"log"
	"net/http"
	"slices"

	"github.com/raufimusaddiq/antares/internal/nouride"
	"github.com/raufimusaddiq/antares/internal/store"
)

// Admin → Assistant tools: which assistant toolsets every account has (docs/runbooks/tenant-toolsets.md). An admin
// chooses among nouride.OfferedToolsets; the floor (nouride.DeniedToolsets) is listed, locked, with the reason.
// Saving re-verifies every ready account, which applies the change.

type toolCopy struct{ label, description string }

var toolText = map[string]toolCopy{
	"web":       {"Web search", "Search the web and read pages."},
	"image_gen": {"Image generation", "Make pictures through the isolated media service."},
	"video_gen": {"Video generation", "Make short videos through the isolated media service."},
	"skills":    {"Skills", "Save and reuse step-by-step skills in the person's own workspace."},
	"memory":    {"Memory", "Remember facts across chats, separately for each person."},
	"notes":     {"Notes", "Keep workspace notes inside the person's own container."},
	"files":     {"Workspace files", "Read, search, and organize files inside the person's own container."},
	"cron":      {"Scheduled tasks", "Schedule recurring assistant runs inside the person's own container."},
}

// Why a toolset can never be turned on for accounts (the floor), in plain words.
var lockedWhy = map[string]string{
	"exec": "Shell command execution is disabled by policy.",
}

const notReviewed = "Disabled by server policy."

type toolView struct {
	Name        string `json:"name"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	State       string `json:"state"` // on, off, or locked
	Reason      string `json:"reason,omitempty"`
}

type toolPolicyView struct {
	Tools       []toolView `json:"tools"`
	Custom      bool       `json:"custom"` // false: the server's configured default applies
	Reverifying *int       `json:"reverifying,omitempty"`
}

func (a *Auth) toolPolicyView(r *http.Request) (toolPolicyView, error) {
	names, _, err := store.TenantToolPolicy(r.Context(), a.db)
	if err != nil {
		return toolPolicyView{}, err
	}
	v := toolPolicyView{Custom: names != nil}
	if names == nil {
		names = a.tools
	}
	for _, n := range nouride.OfferedToolsets {
		state := "off"
		if slices.Contains(names, n) {
			state = "on"
		}
		v.Tools = append(v.Tools, toolView{Name: n, Label: toolText[n].label, Description: toolText[n].description, State: state})
	}
	for _, n := range nouride.KnownToolsets {
		if slices.Contains(nouride.OfferedToolsets, n) {
			continue
		}
		why, floor := lockedWhy[n]
		if !floor {
			why = notReviewed
		}
		// A default that still enables an unoffered toolset says so: it is on until an admin saves a policy.
		state := "locked"
		if !v.Custom && slices.Contains(names, n) {
			state = "on"
		}
		v.Tools = append(v.Tools, toolView{Name: n, Label: n, State: state, Reason: why})
	}
	return v, nil
}

func (a *Auth) adminToolPolicy(w http.ResponseWriter, r *http.Request) {
	v, err := a.toolPolicyView(r)
	if err != nil {
		log.Printf("auth: tool policy: %v", err)
		a.apiError(w, r, http.StatusInternalServerError, "INTERNAL", "Something went wrong")
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (a *Auth) adminSetToolPolicy(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4<<10)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	var body struct {
		Allowed []string `json:"allowed"`
	}
	if dec.Decode(&body) != nil || dec.Decode(&struct{}{}) != io.EOF || body.Allowed == nil {
		a.apiError(w, r, http.StatusBadRequest, "INVALID_REQUEST", "Body must be {\"allowed\": [tool names]} and nothing else")
		return
	}
	if err := nouride.ValidateOfferedToolsets(body.Allowed); err != nil {
		a.apiError(w, r, http.StatusBadRequest, "INVALID_REQUEST", "Choose at least one tool, each from the offered list, once")
		return
	}
	actor, _ := UserFrom(r.Context())
	ids, err := store.SetTenantToolPolicy(r.Context(), a.db, actor.ID, body.Allowed, newRequestID(), a.now())
	if err != nil {
		a.adminError(w, r, err)
		return
	}
	if a.tenants != nil {
		for _, id := range ids {
			a.tenants.Kick(id)
		}
	}
	v, err := a.toolPolicyView(r)
	if err != nil {
		a.apiError(w, r, http.StatusInternalServerError, "INTERNAL", "Something went wrong")
		return
	}
	n := len(ids)
	v.Reverifying = &n
	writeJSON(w, http.StatusOK, v)
}
