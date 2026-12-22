package nouride

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"
)

func TestNourideLiveContractVerifier(t *testing.T) {
	path := os.Getenv("NOURIDE_CONTRACT_TARGET")
	if path == "" {
		t.Skip("NOURIDE_CONTRACT_TARGET is required")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read contract target: %v", err)
	}
	var target struct {
		Origin string `json:"origin"`
		Slug   string `json:"slug"`
		Key    string `json:"key"`
	}
	if err := json.Unmarshal(raw, &target); err != nil {
		t.Fatalf("decode contract target: %v", err)
	}
	if target.Origin == "" || !ValidSlug(target.Slug) || target.Key == "" {
		t.Fatal("contract target is incomplete")
	}
	v, err := NewVerifier("", OfferedToolsets, nil, func(string) string { return target.Origin })
	if err != nil {
		t.Fatalf("NewVerifier: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	rep := v.Verify(ctx, Target{Profile: target.Slug, Key: target.Key, Allowed: OfferedToolsets})
	if !rep.OK() {
		t.Fatalf("live verifier rejected upgraded tenant: %s", rep.Detail())
	}
}
