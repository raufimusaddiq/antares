package nouride

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type verifierFakeState struct {
	healthCode   int
	healthBody   string
	statusCode   int
	acceptEmpty  bool
	acceptZeros  bool
	agentPresent bool
	agentEnabled bool
	everyTool    bool
	tools        []string
	extraAgents  []map[string]any
	sessCode     int
	sessBody     string
	memCode      int
	sibCode      int
}

func defaultVerifierFakeState() verifierFakeState {
	return verifierFakeState{
		healthCode:   http.StatusOK,
		healthBody:   `{"status":"ok","eventProtocol":"1.10"}`,
		statusCode:   http.StatusOK,
		agentPresent: true,
		agentEnabled: true,
		tools:        []string{"web_search", "web_fetch", "memory_read", "notes"},
		sessCode:     http.StatusOK,
		sessBody:     `{"sessions":[],"total":0}`,
		memCode:      http.StatusOK,
	}
}

func startVerifierPair(t *testing.T, state *verifierFakeState, token string) (primaryURL, siblingURL string) {
	t.Helper()
	zeroTok := strings.Repeat("0", 64)
	primary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(state.healthCode)
			_, _ = w.Write([]byte(state.healthBody))
			return
		}
		got := r.Header.Get("x-nouride-token")
		authed := got == token ||
			(got == "" && state.acceptEmpty) ||
			(got == zeroTok && state.acceptZeros)
		if !authed {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/api/control/status":
			w.WriteHeader(state.statusCode)
			if state.statusCode != http.StatusOK {
				return
			}
			agents := []map[string]any{}
			if state.agentPresent {
				agents = append(agents, map[string]any{
					"id":        defaultAgentID,
					"enabled":   state.agentEnabled,
					"everyTool": state.everyTool,
					"tools":     state.tools,
				})
			}
			agents = append(agents, state.extraAgents...)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "ready",
				"agents": agents,
			})
		case "/api/control/sessions":
			w.WriteHeader(state.sessCode)
			_, _ = w.Write([]byte(state.sessBody))
		case "/api/control/memory/agents/" + defaultAgentID:
			w.WriteHeader(state.memCode)
			_, _ = w.Write([]byte(`{"id":"assistant","content":"","exists":false}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(primary.Close)

	sib := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if state.sibCode != 0 {
			w.WriteHeader(state.sibCode)
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(sib.Close)
	return primary.URL, sib.URL
}

func assertReportFailsCheck(t *testing.T, rep Report, wantCheck, wantRemediation, key string) {
	t.Helper()
	if rep.OK() {
		t.Fatalf("expected failure in %s, got passing report: %+v", wantCheck, rep)
	}
	if strings.Contains(rep.Detail(), key) && key != "" {
		t.Fatalf("report leaked secret key: %q", rep.Detail())
	}
	for _, r := range rep {
		if !r.Passed {
			if r.Check != wantCheck {
				t.Fatalf("failed check = %q (%s), want %q", r.Check, r.Reason, wantCheck)
			}
			if wantRemediation != "" && r.Remediation != wantRemediation {
				t.Fatalf("check %s remediation = %q, want %q", r.Check, r.Remediation, wantRemediation)
			}
			return
		}
	}
	t.Fatalf("report not OK yet no failed check found: %+v", rep)
}

func TestVerifierIsolationAndPolicyCases(t *testing.T) {
	if (Report{}).OK() {
		t.Fatal("empty Report.OK() must be false")
	}

	const key = "tok-a-secret-0123456789abcdef01234567"

	t.Run("passes fresh tenant and rejects foreign sibling", func(t *testing.T) {
		st := defaultVerifierFakeState()
		pURL, sURL := startVerifierPair(t, &st, key)
		v, err := NewVerifier("", DefaultAllowedToolsets, nil, func(slug string) string {
			if slug == "u_alice001" {
				return pURL
			}
			return sURL
		})
		if err != nil {
			t.Fatal(err)
		}
		rep := v.Verify(context.Background(), Target{
			Profile:  "u_alice001",
			Key:      key,
			Siblings: []string{"u_bob00001"},
			Fresh:    true,
		})
		if !rep.OK() {
			t.Fatalf("expected pass, got %s", rep.Detail())
		}
	})

	t.Run("passes when sibling rejects with 403 or is unreachable", func(t *testing.T) {
		st := defaultVerifierFakeState()
		st.sibCode = http.StatusForbidden
		pURL, sURL := startVerifierPair(t, &st, key)
		sibDown := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		sibDownURL := sibDown.URL
		sibDown.Close()

		v, err := NewVerifier("", DefaultAllowedToolsets, nil, func(slug string) string {
			switch slug {
			case "u_alice001":
				return pURL
			case "u_bob00001":
				return sURL
			default:
				return sibDownURL
			}
		})
		if err != nil {
			t.Fatal(err)
		}
		rep := v.Verify(context.Background(), Target{
			Profile:  "u_alice001",
			Key:      key,
			Siblings: []string{"u_bob00001", "u_charlie1"},
		})
		if !rep.OK() {
			t.Fatalf("expected pass with 403 + unreachable sibling, got %s", rep.Detail())
		}
	})

	cases := []struct {
		name            string
		target          Target
		mutate          func(*verifierFakeState)
		wantCheck       string
		wantRemediation string
		wantPass        bool
	}{
		{
			name:      "invalid slug",
			target:    Target{Profile: "default", Key: key},
			wantCheck: CheckIdentity,
		},
		{
			name:      "empty key",
			target:    Target{Profile: "u_alice001", Key: ""},
			wantCheck: CheckIdentity,
		},
		{
			name:      "health non-200",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.healthCode = http.StatusServiceUnavailable },
			wantCheck: CheckEndpoint,
		},
		{
			name:      "health bad status field",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.healthBody = `{"status":"booting","eventProtocol":"1.10"}` },
			wantCheck: CheckEndpoint,
		},
		{
			name:      "health incompatible event protocol",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.healthBody = `{"status":"ok","eventProtocol":"2.0"}` },
			wantCheck: CheckEndpoint,
		},
		{
			name:      "status rejects token",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.statusCode = http.StatusUnauthorized },
			wantCheck: CheckIdentity,
		},
		{
			name:      "assistant agent missing",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.agentPresent = false },
			wantCheck: CheckIdentity,
		},
		{
			name:      "assistant agent disabled",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.agentEnabled = false },
			wantCheck: CheckIdentity,
		},
		{
			name:      "unauthenticated request not refused",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.acceptEmpty = true },
			wantCheck: CheckIsolation,
		},
		{
			name:      "zero token not refused",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.acceptZeros = true },
			wantCheck: CheckIsolation,
		},
		{
			name:      "sibling accepts foreign token",
			target:    Target{Profile: "u_alice001", Key: key, Siblings: []string{"u_bob00001"}},
			mutate:    func(s *verifierFakeState) { s.sibCode = http.StatusOK },
			wantCheck: CheckIsolation,
		},
		{
			name:      "sibling returns 500 instead of 401/403",
			target:    Target{Profile: "u_alice001", Key: key, Siblings: []string{"u_bob00001"}},
			mutate:    func(s *verifierFakeState) { s.sibCode = http.StatusInternalServerError },
			wantCheck: CheckIsolation,
		},
		{
			name:      "sessions endpoint error",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.sessCode = http.StatusInternalServerError },
			wantCheck: CheckSessions,
		},
		{
			name:      "fresh tenant already has sessions",
			target:    Target{Profile: "u_alice001", Key: key, Fresh: true},
			mutate:    func(s *verifierFakeState) { s.sessBody = `{"sessions":[{"id":"s1"}],"total":1}` },
			wantCheck: CheckSessions,
		},
		{
			name:     "non-fresh tenant allows existing sessions",
			target:   Target{Profile: "u_alice001", Key: key, Fresh: false},
			mutate:   func(s *verifierFakeState) { s.sessBody = `{"sessions":[{"id":"s1"}],"total":1}` },
			wantPass: true,
		},
		{
			name:            "exec enabled",
			target:          Target{Profile: "u_alice001", Key: key},
			mutate:          func(s *verifierFakeState) { s.tools = append(s.tools, "exec") },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:            "everyTool wildcard enabled",
			target:          Target{Profile: "u_alice001", Key: key},
			mutate:          func(s *verifierFakeState) { s.everyTool = true },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:            "file read without files policy",
			target:          Target{Profile: "u_alice001", Key: key, Allowed: []string{"web", "memory", "skills", "image_gen", "video_gen", "notes"}},
			mutate:          func(s *verifierFakeState) { s.tools = append(s.tools, "read") },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:     "file tools pass when files policy granted",
			target:   Target{Profile: "u_alice001", Key: key, Allowed: []string{"web", "files"}},
			mutate:   func(s *verifierFakeState) { s.tools = []string{"web_search", "read", "write", "edit"} },
			wantPass: true,
		},
		{
			name:            "schedule without cron policy",
			target:          Target{Profile: "u_alice001", Key: key},
			mutate:          func(s *verifierFakeState) { s.tools = append(s.tools, "schedule") },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:     "schedule passes when cron policy granted",
			target:   Target{Profile: "u_alice001", Key: key, Allowed: []string{"cron"}},
			mutate:   func(s *verifierFakeState) { s.tools = []string{"schedule"} },
			wantPass: true,
		},
		{
			name:            "web_search without web policy",
			target:          Target{Profile: "u_alice001", Key: key, Allowed: []string{"notes"}},
			mutate:          func(s *verifierFakeState) { s.tools = []string{"notes", "web_search"} },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:            "notes without notes policy",
			target:          Target{Profile: "u_alice001", Key: key, Allowed: []string{"web"}},
			mutate:          func(s *verifierFakeState) { s.tools = []string{"web_search", "notes"} },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:            "memory_read without memory policy",
			target:          Target{Profile: "u_alice001", Key: key, Allowed: []string{"web"}},
			mutate:          func(s *verifierFakeState) { s.tools = []string{"web_search", "memory_read"} },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:            "unexpected delegate tool fails closed",
			target:          Target{Profile: "u_alice001", Key: key},
			mutate:          func(s *verifierFakeState) { s.tools = append(s.tools, "delegate") },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:     "skills-only policy allows empty tools",
			target:   Target{Profile: "u_alice001", Key: key, Allowed: []string{"skills"}},
			mutate:   func(s *verifierFakeState) { s.tools = nil },
			wantPass: true,
		},
		{
			name:            "skills-only policy refuses leaked memory_read",
			target:          Target{Profile: "u_alice001", Key: key, Allowed: []string{"skills"}},
			mutate:          func(s *verifierFakeState) { s.tools = []string{"memory_read"} },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:   "0.8.70 memory and person names pass",
			target: Target{Profile: "u_alice001", Key: key},
			mutate: func(s *verifierFakeState) {
				s.tools = []string{"web_search", "web_fetch", "memory", "memory_write", "person", "notes"}
			},
			wantPass: true,
		},
		{
			name:   "tools the daemon hands every agent pass",
			target: Target{Profile: "u_alice001", Key: key, Allowed: []string{"web"}},
			mutate: func(s *verifierFakeState) {
				s.tools = append([]string{"web_search", "web_fetch"}, daemonHandedTools...)
			},
			wantPass: true,
		},
		{
			name:   "0.8.70's first-start list fails without notes and cron policy",
			target: Target{Profile: "u_alice001", Key: key, Allowed: []string{"web"}},
			mutate: func(s *verifierFakeState) {
				s.tools = append([]string{"web_search", "notes", "schedule"}, daemonHandedTools...)
			},
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:            "unknown memory tool still fails closed",
			target:          Target{Profile: "u_alice001", Key: key},
			mutate:          func(s *verifierFakeState) { s.tools = []string{"web_search", "memory_export"} },
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:            "denied exec in target Allowed fails closed",
			target:          Target{Profile: "u_alice001", Key: key, Allowed: []string{"web", "exec"}},
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:   "secondary agent with denied tool fails closed",
			target: Target{Profile: "u_alice001", Key: key},
			mutate: func(s *verifierFakeState) {
				s.extraAgents = []map[string]any{{"id": "blog-check", "enabled": true, "everyTool": false, "tools": []string{"web_search", "exec"}}}
			},
			wantCheck:       CheckToolsets,
			wantRemediation: ReapplyToolsetPolicy,
		},
		{
			name:   "secondary blog-check agent with web-only tools passes",
			target: Target{Profile: "u_alice001", Key: key},
			mutate: func(s *verifierFakeState) {
				s.extraAgents = []map[string]any{{"id": "blog-check", "enabled": true, "everyTool": false, "tools": []string{"web_search", "web_fetch"}}}
			},
			wantPass: true,
		},
		{
			name:      "memory endpoint unreachable or 500",
			target:    Target{Profile: "u_alice001", Key: key},
			mutate:    func(s *verifierFakeState) { s.memCode = http.StatusInternalServerError },
			wantCheck: CheckMemory,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := defaultVerifierFakeState()
			if tc.mutate != nil {
				tc.mutate(&st)
			}
			pURL, sURL := startVerifierPair(t, &st, key)
			v, err := NewVerifier("", DefaultAllowedToolsets, nil, func(slug string) string {
				if slug == "u_alice001" {
					return pURL
				}
				return sURL
			})
			if err != nil {
				t.Fatal(err)
			}
			rep := v.Verify(context.Background(), tc.target)
			if tc.wantPass {
				if !rep.OK() {
					t.Fatalf("expected pass, got %s", rep.Detail())
				}
				return
			}
			assertReportFailsCheck(t, rep, tc.wantCheck, tc.wantRemediation, key)
		})
	}
}
