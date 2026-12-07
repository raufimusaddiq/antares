package nouride

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

const (
	maxMemoryContentBytes = 32 << 10
	maxMemoryEpisodes     = 25
	maxSkillNameLen       = 64
)

var skillNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// ErrNotFound reports a missing upstream memory episode or resource.
var ErrNotFound = errors.New("nouride: resource not found")

// ValidSkillName reports whether name is safe for a skill route.
func ValidSkillName(name string) bool { return skillNameRE.MatchString(name) }

// MemoryEpisode is one summarized/compacted conversation episode stored by Nouride.
type MemoryEpisode struct {
	ID      string `json:"id"`
	Date    string `json:"date"`
	Summary string `json:"summary"`
	Status  string `json:"status,omitempty"`
}

// Memory holds the assistant's persistent memory entries read from Nouride.
type Memory struct {
	User     []string        `json:"user"`
	Memory   []string        `json:"memory"`
	Partial  []string        `json:"partial"`
	Raw      string          `json:"raw,omitempty"`
	Episodes []MemoryEpisode `json:"episodes,omitempty"`
	Editable bool            `json:"editable,omitempty"`
}

// Memory reads MEMORY.md, people notes, and recent episodes natively from Nouride.
func (c *Client) Memory(ctx context.Context, b Binding) (Memory, error) {
	out := Memory{User: []string{}, Memory: []string{}, Partial: []string{}, Episodes: []MemoryEpisode{}}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/memory/agents/"+defaultAgentID, nil, nil)
	if err != nil {
		return out, err
	}
	var notes struct {
		Content string `json:"content"`
		Exists  bool   `json:"exists"`
	}
	if err := readJSON(resp, &notes, maxAPIResponse); err != nil {
		return out, err
	}
	out.Raw = notes.Content
	out.Editable = true
	if notes.Exists {
		for _, line := range strings.Split(notes.Content, "\n") {
			s := strings.TrimSpace(line)
			s = strings.TrimPrefix(s, "- ")
			s = strings.TrimSpace(s)
			if s == "" || strings.HasPrefix(s, "#") {
				continue
			}
			if len(out.Memory) < maxListed {
				out.Memory = append(out.Memory, clip(s, 4000))
			}
		}
	}

	// Best-effort people summary.
	var ppl struct {
		People []struct {
			Key   string `json:"key"`
			Name  string `json:"name"`
			Facts int    `json:"facts"`
		} `json:"people"`
	}
	if ok, _ := c.getJSON(ctx, b, "/api/control/memory/people", &ppl, maxAPIResponse); ok {
		for _, p := range ppl.People {
			if len(out.User) >= maxListed {
				break
			}
			name := strings.TrimSpace(p.Name)
			if name == "" {
				name = strings.TrimSpace(p.Key)
			}
			if !printable(name) {
				continue
			}
			entry := name
			if p.Facts > 0 {
				entry = fmt.Sprintf("%s (%d facts)", name, p.Facts)
			}
			out.User = append(out.User, clip(entry, 300))
		}
	}

	// Best-effort recent episodes.
	var eps struct {
		Episodes []struct {
			ID      string `json:"id"`
			Date    string `json:"date"`
			Summary string `json:"summary"`
			Status  string `json:"status"`
		} `json:"episodes"`
	}
	if ok, _ := c.getJSON(ctx, b, fmt.Sprintf("/api/control/memory/episodes?limit=%d", maxMemoryEpisodes), &eps, maxAPIResponse); ok {
		for _, e := range eps.Episodes {
			if len(out.Episodes) >= maxMemoryEpisodes {
				break
			}
			if !ValidID(e.ID) {
				continue
			}
			out.Episodes = append(out.Episodes, MemoryEpisode{
				ID:      e.ID,
				Date:    clip(e.Date, 40),
				Summary: clip(e.Summary, 400),
				Status:  clip(e.Status, 40),
			})
		}
	}
	return out, nil
}

// SaveMemory overwrites the assistant's MEMORY.md in the tenant's container.
func (c *Client) SaveMemory(ctx context.Context, b Binding, content string) error {
	if len(content) > maxMemoryContentBytes {
		return fail(CodeBackendUnavailable)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodPost, "/api/control/agents/"+defaultAgentID+"/files/MEMORY.md", nil, map[string]string{
		"content": content,
	})
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.Body.Close()
}

// DeleteMemoryEpisode forgets a single conversation episode in the tenant's container.
func (c *Client) DeleteMemoryEpisode(ctx context.Context, b Binding, id string) error {
	if !ValidID(id) {
		return ErrNotFound
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, http.MethodDelete, "/api/control/memory/episodes/"+url.PathEscape(id), nil, nil, "")
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return statusError(resp.StatusCode)
	}
	return nil
}

// SetSkillEnabled enables or disables a skill for the tenant's assistant agent.
func (c *Client) SetSkillEnabled(ctx context.Context, b Binding, name string, enabled bool) error {
	if len(name) > maxSkillNameLen || !ValidSkillName(name) {
		return ErrNotFound
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, http.MethodPost, "/api/control/skills/"+url.PathEscape(name)+"/agents/"+defaultAgentID, nil,
		strings.NewReader(fmt.Sprintf(`{"enabled":%t}`, enabled)), "application/json")
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ErrNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return statusError(resp.StatusCode)
	}
	return nil
}

// Skills lists the skills offered by the tenant's Nouride container, preferring
// the per-agent endpoint (which reports enabled/toggleable) and falling back to /skills.
func (c *Client) Skills(ctx context.Context, b Binding) ([]Skill, error) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	if resp, err := c.do(cctx, b, http.MethodGet, "/api/control/agents/"+defaultAgentID+"/skills", nil, nil); err == nil {
		var agentDoc struct {
			Skills []struct {
				Name         string   `json:"name"`
				Description  string   `json:"description"`
				Scope        string   `json:"scope"`
				Enabled      *bool    `json:"enabled"`
				Toggleable   bool     `json:"toggleable"`
				Missing      []string `json:"missing"`
				MissingTools []string `json:"missingTools"`
			} `json:"skills"`
		}
		if readJSON(resp, &agentDoc, maxAPIResponse) == nil {
			out := make([]Skill, 0, len(agentDoc.Skills))
			hasReadiness := false
			for _, s := range agentDoc.Skills {
				if len(out) >= maxListed {
					break
				}
				if printable(s.Name) {
					missing := nilIfEmpty(boundedNames(s.Missing, 20))
					missingTools := nilIfEmpty(boundedNames(s.MissingTools, 20))
					if len(missing) > 0 || len(missingTools) > 0 {
						hasReadiness = true
					}
					out = append(out, Skill{
						Name:         s.Name,
						Description:  clip(s.Description, 300),
						Category:     clip(s.Scope, 60),
						Enabled:      s.Enabled,
						Toggleable:   s.Toggleable,
						Missing:      missing,
						MissingTools: missingTools,
					})
				}
			}
			if !hasReadiness && len(out) > 0 {
				if pooled, perr := c.pooledSkills(ctx, b); perr == nil && len(pooled) > 0 {
					byName := make(map[string]Skill, len(pooled))
					for _, ps := range pooled {
						byName[ps.Name] = ps
					}
					for i := range out {
						if ps, ok := byName[out[i].Name]; ok {
							out[i].Missing = ps.Missing
							out[i].MissingTools = ps.MissingTools
						}
					}
				}
			}
			return out, nil
		}
	} else if CodeOf(err) == CodeTenantNotReady {
		return nil, err
	}

	return c.pooledSkills(ctx, b)
}

func (c *Client) pooledSkills(ctx context.Context, b Binding) ([]Skill, error) {
	cctx2, cancel2 := c.withTimeout(ctx)
	defer cancel2()
	resp, err := c.do(cctx2, b, http.MethodGet, "/api/control/skills", nil, nil)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Agents []struct {
			AgentID string `json:"agentId"`
			Skills  []struct {
				Name         string   `json:"name"`
				Description  string   `json:"description"`
				Scope        string   `json:"scope"`
				Missing      []string `json:"missing"`
				MissingTools []string `json:"missingTools"`
			} `json:"skills"`
		} `json:"agents"`
	}
	if err := readJSON(resp, &doc, maxAPIResponse); err != nil {
		return nil, err
	}
	out := []Skill{}
	for _, a := range doc.Agents {
		if a.AgentID != defaultAgentID && len(doc.Agents) > 1 {
			continue
		}
		for _, s := range a.Skills {
			if len(out) >= maxListed {
				break
			}
			if printable(s.Name) {
				out = append(out, Skill{
					Name:         s.Name,
					Description:  clip(s.Description, 300),
					Category:     clip(s.Scope, 60),
					Missing:      nilIfEmpty(boundedNames(s.Missing, 20)),
					MissingTools: nilIfEmpty(boundedNames(s.MissingTools, 20)),
				})
			}
		}
		break
	}
	return out, nil
}

func nilIfEmpty(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	return in
}
