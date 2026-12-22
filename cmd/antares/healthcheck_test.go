package main

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/raufimusaddiq/antares/internal/config"
)

func TestHealthcheck(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		ok     bool
	}{{"ready", 200, true}, {"unavailable", 503, false}} {
		t.Run(tc.name, func(t *testing.T) {
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/readyz" {
					t.Errorf("probed %s, want /readyz", r.URL.Path)
				}
				w.WriteHeader(tc.status)
			}))
			defer ts.Close()
			err := healthcheck(context.Background(), strings.TrimPrefix(ts.URL, "http://"))
			if (err == nil) != tc.ok {
				t.Fatalf("err = %v, want ok=%v", err, tc.ok)
			}
		})
	}
	if err := healthcheck(context.Background(), "127.0.0.1:1"); err == nil {
		t.Fatal("nothing listening must fail")
	}
}

func TestModelsURLIsRequiredAtStartup(t *testing.T) {
	vals := map[string]string{
		"ANTARES_DB_PATH":              "/tmp/antares-test.sqlite",
		"ANTARES_SECRET_KEY":           base64.StdEncoding.EncodeToString(make([]byte, 32)),
		"ANTARES_GOOGLE_CLIENT_ID":     "cid",
		"ANTARES_GOOGLE_CLIENT_SECRET": "csec",
		"ANTARES_PUBLIC_ORIGIN":        "https://antares.example.test",
		"ANTARES_PROVISIONER_URL":      "http://provisioner.example.test:8750",
		"ANTARES_PROVISIONER_TOKEN":    "fabricated-provisioner-token-0123456789",
	}
	if _, err := config.Load(func(k string) string { return vals[k] }); err == nil || !strings.Contains(err.Error(), "ANTARES_MODELS_URL") {
		t.Fatalf("missing ANTARES_MODELS_URL: %v", err)
	}
	vals["ANTARES_MODELS_URL"] = "http://literouter.example.test:20128/v1/models"
	cfg, err := config.Load(func(k string) string { return vals[k] })
	if err != nil || cfg.ModelsURL != vals["ANTARES_MODELS_URL"] {
		t.Fatalf("cfg.ModelsURL = %q, err=%v", cfg.ModelsURL, err)
	}
}
