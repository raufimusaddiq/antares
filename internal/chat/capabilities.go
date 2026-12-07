package chat

import (
	"context"
	"net/http"
	"time"

	"github.com/raufimusaddiq/antares/internal/nouride"
)

// capabilities answers GET /api/capabilities: what the assistant can do for
// this account, discovered live under the caller's own binding. Nothing is defaulted here, so an
// account without a healthy binding gets no inventory (default deny) and a capability the assistant did not
// confirm is reported unsupported.
func (s *Service) capabilities(w http.ResponseWriter, r *http.Request) {
	uid, _ := user(r)
	b, _, err := s.gate(r.Context(), uid)
	if err != nil {
		upstreamError(w, err)
		return
	}
	inv, err := s.discover(r.Context(), b)
	if err != nil {
		upstreamError(w, err)
		return
	}
	jobs := nouride.Capability{ID: "jobs", Label: "Scheduled tasks", Status: nouride.StatusAvailable}
	if !s.jobs {
		jobs = nouride.Capability{ID: "jobs", Label: "Scheduled tasks", Status: nouride.StatusUnsupported, Reason: "Switched off on this server until their isolation is proven on the deployed assistant"}
	}
	inv.Capabilities = append(inv.Capabilities, jobs)
	writeJSON(w, http.StatusOK, inv)
}

// capsTTL is how long a discovered inventory may be reused for the same profile. Discovery is several
// round trips to Nouride and its answer changes only when the container or its credentials do, so a
// short reuse removes the cost from every page load. The key is the backend-selected profile, never
// anything a request supplies, and the gate runs before the cache: a revoked, suspended or unbound
// account never reaches it, so a cached inventory can never outlive the right to ask for one.
const capsTTL = 30 * time.Second

type capsEntry struct {
	inv nouride.Inventory
	at  time.Time
}

// discover returns the binding's inventory, reusing one discovered within capsTTL. The caller gets its
// own copy: the jobs capability edits it, and the cached one must not change.
func (s *Service) discover(ctx context.Context, b nouride.Binding) (nouride.Inventory, error) {
	s.capsMu.Lock()
	e, ok := s.caps[b.Profile]
	s.capsMu.Unlock()
	if ok && s.now().Sub(e.at) < capsTTL {
		return cloneInv(e.inv), nil
	}
	inv, err := s.hx.Discover(ctx, b)
	if err != nil {
		return inv, err
	}
	s.capsMu.Lock()
	if s.caps == nil {
		s.caps = map[string]capsEntry{}
	}
	s.caps[b.Profile] = capsEntry{inv: inv, at: s.now()}
	s.capsMu.Unlock()
	return cloneInv(inv), nil
}

// cloneInv copies every slice a caller may edit, nested ones included. Empty slices stay non-nil: the
// browser's parser and the golden fixture both expect [] rather than null.
func cloneInv(inv nouride.Inventory) nouride.Inventory {
	out := nouride.Inventory{
		Capabilities: append([]nouride.Capability{}, inv.Capabilities...),
		Toolsets:     append([]nouride.Toolset{}, inv.Toolsets...),
		Providers:    append([]nouride.Provider{}, inv.Providers...),
		Skills:       append([]nouride.Skill{}, inv.Skills...),
	}
	for i := range out.Toolsets {
		out.Toolsets[i].Tools = append([]string{}, inv.Toolsets[i].Tools...)
	}
	for i := range out.Providers {
		out.Providers[i].Models = append([]string{}, inv.Providers[i].Models...)
	}
	for i := range out.Skills {
		if len(inv.Skills[i].Missing) > 0 {
			out.Skills[i].Missing = append([]string{}, inv.Skills[i].Missing...)
		}
		if len(inv.Skills[i].MissingTools) > 0 {
			out.Skills[i].MissingTools = append([]string{}, inv.Skills[i].MissingTools...)
		}
	}
	if inv.Runtime != nil {
		rt := *inv.Runtime
		out.Runtime = &rt
	}
	return out
}
