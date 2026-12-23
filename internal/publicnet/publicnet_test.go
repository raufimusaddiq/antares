package publicnet

import (
	"encoding/json"
	"os"
	"testing"
)

type httpsAddressCase struct {
	URL       string  `json:"url"`
	Fetch     bool    `json:"fetch"`
	Canonical *string `json:"canonical"`
}

// The same table is read by web/src/openui/reply.test.ts, so the client's canonicalHttps and the
// server's FetchURL cannot drift apart.
func TestFetchURLSharedAddressCases(t *testing.T) {
	raw, err := os.ReadFile("testdata/https_addresses.json")
	if err != nil {
		t.Fatalf("read shared addresses: %v", err)
	}
	var fixture struct {
		Cases []httpsAddressCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse shared addresses: %v", err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("shared address table is empty")
	}
	for _, c := range fixture.Cases {
		if got := FetchURL(c.URL); got != c.Fetch {
			t.Errorf("FetchURL(%q) = %v, want %v", c.URL, got, c.Fetch)
		}
		if c.Fetch {
			if _, ok := parseHTTPS(c.URL); !ok {
				t.Errorf("parseHTTPS(%q) refused an allowed address", c.URL)
			}
			if c.Canonical == nil {
				t.Errorf("case %q is allowed but has no canonical form", c.URL)
			}
		}
	}
}
