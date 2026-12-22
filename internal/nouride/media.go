package nouride

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const maxMedia = 200 << 20 // matches media-mcp MaxVideoBytes

var (
	ErrMediaNotFound = errors.New("nouride: media not found")
	mediaFileRE      = regexp.MustCompile(`^[a-f0-9]{32}\.(png|jpg|jpeg|webp|gif|mp4|webm|mov)$`)
)

// MediaClient reads per-tenant generated media from tools/media-mcp over its internal bearer-authenticated API.
type MediaClient struct {
	base   *url.URL
	token  string
	client *http.Client
}

// NewMediaClient builds a MediaClient pointing at media-mcp (e.g. http://antares-media-mcp:8760).
func NewMediaClient(baseURL, internalToken string, client *http.Client) (*MediaClient, error) {
	u, err := parseOrigin(baseURL)
	if err != nil {
		return nil, errors.New("nouride: media-mcp URL " + err.Error())
	}
	if len(internalToken) < MinTokenLen {
		return nil, errors.New("nouride: media-mcp internal token must be at least 32 characters")
	}
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}
	c := *client
	c.CheckRedirect = noRedirect
	return &MediaClient{base: &url.URL{Scheme: u.Scheme, Host: u.Host}, token: internalToken, client: &c}, nil
}

// Media fetches a generated media file for slug. The path must strictly be
// "/<slug>/<32-hex>.<ext>"; any cross-tenant slug or malformed path is refused
// locally before any network request is made.
func (m *MediaClient) Media(ctx context.Context, slug, rawPath string) ([]byte, string, error) {
	if !ValidSlug(slug) {
		return nil, "", ErrMediaNotFound
	}
	trimmed := strings.TrimPrefix(rawPath, "/")
	pathSlug, filename, ok := strings.Cut(trimmed, "/")
	if !ok || pathSlug != slug || !mediaFileRE.MatchString(filename) || strings.Contains(filename, "/") {
		return nil, "", ErrMediaNotFound
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.base.String()+"/internal/media/"+url.PathEscape(slug)+"/"+url.PathEscape(filename), nil)
	if err != nil {
		return nil, "", ErrMediaNotFound
	}
	req.Header.Set("Authorization", "Bearer "+m.token)
	resp, err := m.client.Do(req)
	if err != nil {
		return nil, "", transient("media-mcp unreachable")
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return nil, "", ErrMediaNotFound
	case resp.StatusCode != http.StatusOK:
		return nil, "", transient("media-mcp failed to read media")
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxMedia+1))
	if err != nil || len(raw) == 0 || len(raw) > maxMedia {
		return nil, "", ErrMediaNotFound
	}
	return raw, resp.Header.Get("Content-Type"), nil
}
