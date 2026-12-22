package chat

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/raufimusaddiq/antares/internal/config"
	"github.com/raufimusaddiq/antares/internal/literouter"
)

type fakeGateway struct {
	t             testing.TB
	mu            sync.Mutex
	rows          map[string][]literouter.Row
	failStatus    int
	labelledSince *string
	hits          int
	tenants       []string
	srv           *httptest.Server
}

func newFakeGateway(t testing.TB) *fakeGateway {
	t.Helper()
	f := &fakeGateway{t: t, rows: map[string][]literouter.Row{}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/usage" {
			t.Errorf("gateway request %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer lr-test-key" {
			t.Errorf("gateway auth %q", r.Header.Get("Authorization"))
		}
		f.mu.Lock()
		f.hits++
		tenant := r.URL.Query().Get("tenant")
		f.tenants = append(f.tenants, tenant)
		status := f.failStatus
		rows := append([]literouter.Row(nil), f.rows[tenant]...)
		labelled := f.labelledSince
		f.mu.Unlock()
		if status != 0 {
			http.Error(w, "gateway-error-body-secret", status)
			return
		}
		type wireRow struct {
			Day           string  `json:"day"`
			Tenant        string  `json:"tenant"`
			Model         string  `json:"model"`
			Provider      string  `json:"provider"`
			Calls         int64   `json:"calls"`
			InputTokens   int64   `json:"inputTokens"`
			OutputTokens  int64   `json:"outputTokens"`
			CachedTokens  int64   `json:"cachedTokens"`
			CostUSD       float64 `json:"costUsd"`
			UnpricedCalls int64   `json:"unpricedCalls"`
		}
		out := make([]wireRow, 0, len(rows))
		for _, row := range rows {
			model, provider := row.Model, row.Provider
			if model == "" {
				model = "deepseek-v4-1-flash"
			}
			if provider == "" {
				provider = "kenari"
			}
			out = append(out, wireRow{Day: row.Day, Tenant: tenant, Model: model, Provider: provider, Calls: row.Calls,
				InputTokens: row.InputTokens, OutputTokens: row.OutputTokens, CachedTokens: row.CachedTokens,
				CostUSD: row.CostUSD, UnpricedCalls: row.UnpricedCalls})
		}
		body := map[string]any{"currency": "USD", "dayBoundary": r.URL.Query().Get("dayBoundary"), "since": r.URL.Query().Get("since"), "rows": out, "labelledSince": labelled}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(body)
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeGateway) client() *literouter.Client {
	return literouter.New(f.srv.URL+"/v1", config.Secret("lr-test-key"), nil)
}

func (f *fakeGateway) add(tenant string, row literouter.Row) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows[tenant] = append(f.rows[tenant], row)
}

func (f *fakeGateway) set(tenant string, rows ...literouter.Row) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rows[tenant] = append([]literouter.Row(nil), rows...)
}

func (f *fakeGateway) fail(status int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.failStatus = status
}

func (f *fakeGateway) requests() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hits
}

func (f *fakeGateway) seenTenants() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.tenants...)
}
