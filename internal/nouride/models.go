package nouride

import (
	"context"
	"net/http"
)

type ModelCatalog struct {
	Provider, Model string
	Providers       []CatalogProvider
}

type CatalogProvider struct {
	Slug, Name    string
	Current       bool
	Authenticated bool
	Warning       string
	Models        []string
	Caps          map[string]ModelCaps
	Pricing       map[string]ModelPrice
	Quota         []QuotaWindow
	LimitScope    string
	LimitResetsAt string
}

type ModelCaps struct {
	Reasoning *bool `json:"reasoning"`
	Fast      *bool `json:"fast"`
}

type ModelPrice struct {
	Input, Output, Cache string
	Free                 bool
}

type QuotaWindow struct {
	Label       string
	UsedPercent float64
	ResetsAt    string
	Scope       string
}

// ReasoningEfforts lists the effort levels Nouride accepts on /api/control/chat/send.
var ReasoningEfforts = []string{"low", "medium", "high", "xhigh", "max"}

// ModelOptions reads the configured providers and available models for the tenant.
func (c *Client) ModelOptions(ctx context.Context, b Binding, _ bool) (ModelCatalog, error) {
	var st statusDoc
	stOK, stTen := c.getJSON(ctx, b, "/api/control/status", &st, maxAPIResponse)
	if stTen {
		return ModelCatalog{}, fail(CodeTenantNotReady)
	}
	if !stOK {
		return ModelCatalog{}, fail(CodeBackendUnavailable)
	}

	var cat ModelCatalog
	for _, a := range st.Agents {
		if a.ID == defaultAgentID || len(st.Agents) == 1 {
			cat.Provider = a.Provider
			cat.Model = a.Model
			break
		}
	}

	var pv providersDoc
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/providers", nil, nil)
	if err != nil {
		return ModelCatalog{}, err
	}
	if err := readJSON(resp, &pv, maxAPIResponse); err != nil {
		return ModelCatalog{}, err
	}

	for _, p := range pv.Providers {
		if !printable(p.Name) {
			continue
		}
		models, ten, _ := c.probeProviderModels(ctx, b, p.Name)
		if ten {
			return ModelCatalog{}, fail(CodeTenantNotReady)
		}
		cp := CatalogProvider{
			Slug:          p.Name,
			Name:          p.Name,
			Current:       p.Name == cat.Provider,
			Authenticated: len(models) > 0,
			Models:        boundedNames(models, maxModelsPerRow),
		}
		cat.Providers = append(cat.Providers, cp)
	}
	return cat, nil
}
