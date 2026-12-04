package nouride

import (
	"bytes"
	"context"
	"encoding/json"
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

// MediaClient reads per-tenant generated media and manages default media models
// on tools/media-mcp over its internal bearer-authenticated API.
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

// MediaModelsView reflects media-mcp's /internal/config/models payload.
type MediaModelsView struct {
	ImageModel          string `json:"imageModel"`
	VideoModel          string `json:"videoModel"`
	EffectiveImageModel string `json:"effectiveImageModel"`
	EffectiveVideoModel string `json:"effectiveVideoModel"`
	DefaultImageModel   string `json:"defaultImageModel"`
	DefaultVideoModel   string `json:"defaultVideoModel"`
}

func (m *MediaClient) GetModels(ctx context.Context) (MediaModelsView, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.base.String()+"/internal/config/models", nil)
	if err != nil {
		return MediaModelsView{}, permanent("could not build media-mcp request")
	}
	req.Header.Set("Authorization", "Bearer "+m.token)
	resp, err := m.client.Do(req)
	if err != nil {
		return MediaModelsView{}, transient("media-mcp unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return MediaModelsView{}, transient("media-mcp failed to read models")
	}
	var out MediaModelsView
	if json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&out) != nil {
		return MediaModelsView{}, transient("media-mcp sent unreadable models")
	}
	return out, nil
}

func (m *MediaClient) SetModels(ctx context.Context, imageModel, videoModel string) (MediaModelsView, error) {
	if !ValidMediaModel(imageModel) || !ValidMediaModel(videoModel) {
		return MediaModelsView{}, permanent("invalid media model")
	}
	body, _ := json.Marshal(map[string]string{"imageModel": imageModel, "videoModel": videoModel})
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, m.base.String()+"/internal/config/models", bytes.NewReader(body))
	if err != nil {
		return MediaModelsView{}, permanent("could not build media-mcp request")
	}
	req.Header.Set("Authorization", "Bearer "+m.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := m.client.Do(req)
	if err != nil {
		return MediaModelsView{}, transient("media-mcp unreachable")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusBadRequest {
		return MediaModelsView{}, permanent("media-mcp rejected model ids")
	}
	if resp.StatusCode != http.StatusOK {
		return MediaModelsView{}, transient("media-mcp failed to update models")
	}
	var out MediaModelsView
	if json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&out) != nil {
		return MediaModelsView{}, transient("media-mcp sent unreadable models")
	}
	return out, nil
}
