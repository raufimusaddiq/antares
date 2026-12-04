package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"errors"
)

// MinSecretLen is the minimum accepted length for token-signing secrets.
const MinSecretLen = 32

// MintMediaToken derives a tenant-scoped bearer token matching tools/media-mcp/auth.go.
// Format: v1.<slug>.<base64url(HMAC-SHA256(secret, "media-mcp-tenant:"+slug))>.
func MintMediaToken(secret []byte, slug string) (string, error) {
	if len(secret) < MinSecretLen {
		return "", errors.New("media token secret must be at least 32 characters")
	}
	if !ValidSlug(slug) {
		return "", errors.New("invalid tenant slug")
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte("media-mcp-tenant:"))
	mac.Write([]byte(slug))
	return "v1." + slug + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil)), nil
}
