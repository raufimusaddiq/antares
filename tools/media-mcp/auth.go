package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

// MinSecretLen is the minimum accepted length for token-signing and internal secrets.
const MinSecretLen = 32

var slugRE = regexp.MustCompile(`^u_[a-z0-9]{8,32}$`)

// ValidSlug reports whether s is a valid Antares tenant profile slug.
func ValidSlug(s string) bool {
	return slugRE.MatchString(s)
}

// MintTenantToken derives a deterministic, tenant-scoped bearer token for slug.
// Format: v1.<slug>.<base64url(HMAC-SHA256(secret, "media-mcp-tenant:"+slug))>.
func MintTenantToken(secret []byte, slug string) (string, error) {
	if len(secret) < MinSecretLen {
		return "", errors.New("token secret too short")
	}
	if !ValidSlug(slug) {
		return "", errors.New("invalid tenant slug")
	}
	sig := tenantHMAC(secret, slug)
	return "v1." + slug + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// VerifyTenantToken validates token against secret and returns the authenticated tenant slug.
func VerifyTenantToken(secret []byte, token string) (string, bool) {
	if len(secret) < MinSecretLen || token == "" {
		return "", false
	}
	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] != "v1" || !ValidSlug(parts[1]) {
		return "", false
	}
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(gotSig) != sha256.Size {
		return "", false
	}
	wantSig := tenantHMAC(secret, parts[1])
	if !hmac.Equal(gotSig, wantSig) {
		return "", false
	}
	return parts[1], true
}

func tenantHMAC(secret []byte, slug string) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte("media-mcp-tenant:"))
	mac.Write([]byte(slug))
	return mac.Sum(nil)
}

// VerifyInternalToken compares a presented bearer token against the expected internal token.
func VerifyInternalToken(expected []byte, presented string) bool {
	if len(expected) < MinSecretLen || presented == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(presented), expected) == 1
}

// BearerToken extracts a Bearer token from the Authorization header.
func BearerToken(r *http.Request) string {
	auth := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(auth) <= len(prefix) || !strings.EqualFold(auth[:len(prefix)], prefix) {
		return ""
	}
	return strings.TrimSpace(auth[len(prefix):])
}
