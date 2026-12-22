package nouride

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
)

const (
	CheckEndpoint  = "endpoint"
	CheckIdentity  = "profile_identity"
	CheckIsolation = "credential_isolation"
	CheckSessions  = "session_ownership"
	CheckToolsets  = "toolset_policy"
	CheckMemory    = "memory_boundary"

	ProbeTimeout         = 15 * time.Second
	MaxVerifyProbes      = 15
	maxSiblingProbes     = 3
	ReapplyToolsetPolicy = "reapply_toolset_policy"
)

type Result struct {
	Check       string
	Passed      bool
	Reason      string
	Remediation string
}

type Report []Result

func (r Report) OK() bool {
	if len(r) == 0 {
		return false
	}
	for _, c := range r {
		if !c.Passed {
			return false
		}
	}
	return true
}

func (r Report) Detail() string {
	var parts []string
	for _, c := range r {
		if !c.Passed {
			parts = append(parts, "verification failed: "+c.Check+" ("+c.Reason+")")
		}
	}
	return strings.Join(parts, "; ")
}

type Target struct {
	Profile  string
	Key      string
	Siblings []string
	Fresh    bool
	Allowed  []string
}

// Verifier runs pre-READY isolation and policy checks against a tenant's
// dedicated Nouride container.
type Verifier struct {
	originFor   func(slug string) string
	client      *http.Client
	allowedList []string
}

func NewVerifier(containerPrefix string, allowed []string, client *http.Client, originFor ...func(string) string) (*Verifier, error) {
	if err := ValidateAllowedToolsets(allowed); err != nil {
		return nil, err
	}
	if containerPrefix == "" {
		containerPrefix = defaultContainerPref
	}
	origFn := func(slug string) string {
		return "http://" + containerPrefix + slug + ":" + defaultPort
	}
	if len(originFor) > 0 && originFor[0] != nil {
		origFn = originFor[0]
	}
	if client == nil {
		client = &http.Client{Timeout: ProbeTimeout}
	}
	c := *client
	c.CheckRedirect = noRedirect
	return &Verifier{originFor: origFn, client: &c, allowedList: slices.Clone(allowed)}, nil
}

func (v *Verifier) Verify(ctx context.Context, t Target) Report {
	var rep Report
	appendRes := func(r Result) { rep = append(rep, r) }

	if !ValidSlug(t.Profile) || t.Key == "" {
		return Report{{Check: CheckIdentity, Passed: false, Reason: "invalid tenant binding"}}
	}
	base := strings.TrimRight(v.originFor(t.Profile), "/")
	if _, err := parseOrigin(base); err != nil {
		return Report{{Check: CheckEndpoint, Passed: false, Reason: "invalid tenant container origin"}}
	}

	// 1. Endpoint health
	st, body, err := v.get(ctx, base+"/health", "")
	var health struct {
		Status        string `json:"status"`
		EventProtocol string `json:"eventProtocol"`
	}
	if err != nil || st != http.StatusOK || json.Unmarshal(body, &health) != nil || health.Status != "ok" || !strings.HasPrefix(health.EventProtocol, "1.") {
		appendRes(Result{Check: CheckEndpoint, Passed: false, Reason: "tenant Nouride container health check failed"})
		return rep
	}
	appendRes(Result{Check: CheckEndpoint, Passed: true})

	// 2. Identity & assistant enabled
	st, body, err = v.get(ctx, base+"/api/control/status", t.Key)
	var status statusDoc
	if err != nil || st != http.StatusOK || json.Unmarshal(body, &status) != nil {
		appendRes(Result{Check: CheckIdentity, Passed: false, Reason: "tenant control token rejected"})
		return rep
	}
	agentEnabled := false
	for _, a := range status.Agents {
		if a.ID == defaultAgentID {
			agentEnabled = a.Enabled
			break
		}
	}
	if !agentEnabled {
		appendRes(Result{Check: CheckIdentity, Passed: false, Reason: "assistant agent is missing or disabled"})
		return rep
	}
	appendRes(Result{Check: CheckIdentity, Passed: true})

	// 3. Credential isolation (no auth, bad auth, and sibling containers refuse t.Key)
	stNo, _, errNo := v.get(ctx, base+"/api/control/status", "")
	stBad, _, errBad := v.get(ctx, base+"/api/control/status", strings.Repeat("0", 64))
	if errNo != nil || stNo != http.StatusUnauthorized || errBad != nil || stBad != http.StatusUnauthorized {
		appendRes(Result{Check: CheckIsolation, Passed: false, Reason: "tenant container did not enforce control token authentication"})
		return rep
	}
	checkedSibs := 0
	for _, sib := range t.Siblings {
		if checkedSibs >= maxSiblingProbes {
			break
		}
		if sib == "" || sib == t.Profile || !ValidSlug(sib) {
			continue
		}
		checkedSibs++
		sibBase := strings.TrimRight(v.originFor(sib), "/")
		stSib, _, errSib := v.get(ctx, sibBase+"/api/control/status", t.Key)
		// A stopped/unreachable sibling is safe; an active sibling MUST answer 401/403.
		if errSib == nil && stSib != http.StatusUnauthorized && stSib != http.StatusForbidden {
			appendRes(Result{Check: CheckIsolation, Passed: false, Reason: "tenant token was accepted by another user container"})
			return rep
		}
	}
	appendRes(Result{Check: CheckIsolation, Passed: true})

	// 4. Session ownership
	stSess, bodySess, errSess := v.get(ctx, base+"/api/control/sessions", t.Key)
	var sessDoc struct {
		Sessions []any `json:"sessions"`
		Total    int   `json:"total"`
	}
	if errSess != nil || stSess != http.StatusOK || json.Unmarshal(bodySess, &sessDoc) != nil {
		appendRes(Result{Check: CheckSessions, Passed: false, Reason: "could not verify tenant sessions"})
		return rep
	}
	if t.Fresh && (sessDoc.Total > 0 || len(sessDoc.Sessions) > 0) {
		appendRes(Result{Check: CheckSessions, Passed: false, Reason: "fresh tenant container already has sessions"})
		return rep
	}
	appendRes(Result{Check: CheckSessions, Passed: true})

	// 5. Toolset policy (fail closed on wildcard, denied tools, or any tool outside allowed allow-list across all enabled agents)
	allowedNames := v.allowedList
	if len(t.Allowed) > 0 {
		if err := ValidateAllowedToolsets(t.Allowed); err != nil {
			appendRes(Result{Check: CheckToolsets, Passed: false, Reason: err.Error(), Remediation: ReapplyToolsetPolicy})
			return rep
		}
		allowedNames = t.Allowed
	}
	expected := ExpectedToolsForToolsets(allowedNames)
	for _, a := range status.Agents {
		if !a.Enabled {
			continue
		}
		if a.EveryTool {
			appendRes(Result{Check: CheckToolsets, Passed: false, Reason: "everyTool wildcard is enabled on tenant container", Remediation: ReapplyToolsetPolicy})
			return rep
		}
		for _, tool := range a.Tools {
			if slices.Contains(DeniedToolsets, tool) {
				appendRes(Result{Check: CheckToolsets, Passed: false, Reason: "denied tool " + safeName(tool) + " is enabled on tenant container", Remediation: ReapplyToolsetPolicy})
				return rep
			}
			if !expected[tool] && !slices.Contains(daemonHandedTools, tool) {
				appendRes(Result{Check: CheckToolsets, Passed: false, Reason: "tool " + safeName(tool) + " is enabled outside allowed policy", Remediation: ReapplyToolsetPolicy})
				return rep
			}
		}
	}
	appendRes(Result{Check: CheckToolsets, Passed: true})

	// 6. Memory boundary reachable
	stMem, _, errMem := v.get(ctx, base+"/api/control/memory/agents/"+defaultAgentID, t.Key)
	if errMem != nil || stMem != http.StatusOK {
		appendRes(Result{Check: CheckMemory, Passed: false, Reason: "tenant memory endpoint unavailable"})
		return rep
	}
	appendRes(Result{Check: CheckMemory, Passed: true})

	return rep
}

func (v *Verifier) get(ctx context.Context, rawURL, token string) (int, []byte, error) {
	cctx, cancel := context.WithTimeout(ctx, ProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return 0, nil, err
	}
	if token != "" {
		req.Header.Set("x-nouride-token", token)
	}
	resp, err := v.client.Do(req)
	if err != nil {
		return 0, nil, errors.New("unreachable")
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAPIResponse+1))
	if err != nil || len(raw) > maxAPIResponse {
		return resp.StatusCode, nil, errors.New("unreadable")
	}
	return resp.StatusCode, raw, nil
}

func safeName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 0x20 && r < 0x7f && b.Len() < 40 {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "unknown"
	}
	return b.String()
}
