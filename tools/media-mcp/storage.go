package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

const (
	MaxImageBytes = 25 << 20
	MaxVideoBytes = 200 << 20

	DefaultImageModel = "agnes-image-2-5-flash:free"
	DefaultVideoModel = "veo-3.1-lite"

	modelsFileName = ".models.json"
)

var (
	ErrMediaNotFound  = errors.New("media not found")
	ErrInvalidPayload = errors.New("invalid media payload")

	filenameRE = regexp.MustCompile(`^[a-f0-9]{32}\.(png|jpg|jpeg|webp|gif|mp4|webm|mov)$`)
	modelIDRE  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$`)
)

// ValidFilename reports whether name is a safe generated media filename.
func ValidFilename(name string) bool {
	return filenameRE.MatchString(name)
}

// ValidModelID reports whether id is empty (meaning default) or a valid model identifier.
func ValidModelID(id string) bool {
	return id == "" || modelIDRE.MatchString(id)
}

// ModelsConfig holds the active default image and video generation models.
type ModelsConfig struct {
	ImageModel string `json:"imageModel"`
	VideoModel string `json:"videoModel"`
}

// Store manages per-tenant generated media directories and model configuration.
type Store struct {
	dataDir string
	envImg  string
	envVid  string

	mu     sync.RWMutex
	models ModelsConfig
}

// NewStore initializes a Store at dataDir and loads persisted model settings if present.
func NewStore(dataDir, envImageModel, envVideoModel string) (*Store, error) {
	if !filepath.IsAbs(dataDir) {
		return nil, errors.New("dataDir must be an absolute path")
	}
	if !ValidModelID(envImageModel) || !ValidModelID(envVideoModel) {
		return nil, errors.New("invalid default media model id")
	}
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, err
	}
	s := &Store{
		dataDir: dataDir,
		envImg:  envImageModel,
		envVid:  envVideoModel,
	}
	if err := s.loadModels(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) loadModels() error {
	root, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return err
	}
	defer root.Close()
	raw, err := root.ReadFile(modelsFileName)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	var cfg ModelsConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return err
	}
	if !ValidModelID(cfg.ImageModel) || !ValidModelID(cfg.VideoModel) {
		return errors.New("persisted models config contains invalid model id")
	}
	s.models = cfg
	return nil
}

// Models returns the persisted config, env overrides, and effective resolved models.
func (s *Store) Models() (configured ModelsConfig, effective ModelsConfig) {
	s.mu.RLock()
	configured = s.models
	s.mu.RUnlock()

	effective.ImageModel = firstNonEmpty(configured.ImageModel, s.envImg, DefaultImageModel)
	effective.VideoModel = firstNonEmpty(configured.VideoModel, s.envVid, DefaultVideoModel)
	return configured, effective
}

// SetModels validates and atomically persists default image and video models.
func (s *Store) SetModels(cfg ModelsConfig) error {
	if !ValidModelID(cfg.ImageModel) || !ValidModelID(cfg.VideoModel) {
		return errors.New("invalid model id")
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := writeAtomic(s.dataDir, modelsFileName, raw); err != nil {
		return err
	}
	s.models = cfg
	return nil
}

// SaveImage validates image magic bytes and size, then writes it into the tenant's directory.
func (s *Store) SaveImage(slug string, data []byte) (filename, mediaType string, err error) {
	if !ValidSlug(slug) {
		return "", "", errors.New("invalid slug")
	}
	if len(data) == 0 || len(data) > MaxImageBytes {
		return "", "", ErrInvalidPayload
	}
	mt, ext := detectImageType(data)
	if ext == "" {
		return "", "", ErrInvalidPayload
	}
	name, err := randomMediaName(ext)
	if err != nil {
		return "", "", err
	}
	if err := s.writeTenantFile(slug, name, data); err != nil {
		return "", "", err
	}
	return name, mt, nil
}

// SaveVideo validates video size and content type, then writes it into the tenant's directory.
func (s *Store) SaveVideo(slug string, data []byte, contentType string) (filename, mediaType string, err error) {
	if !ValidSlug(slug) {
		return "", "", errors.New("invalid slug")
	}
	if len(data) == 0 || len(data) > MaxVideoBytes {
		return "", "", ErrInvalidPayload
	}
	mt, ext := normalizeVideoType(contentType, data)
	name, err := randomMediaName(ext)
	if err != nil {
		return "", "", err
	}
	if err := s.writeTenantFile(slug, name, data); err != nil {
		return "", "", err
	}
	return name, mt, nil
}

func (s *Store) writeTenantFile(slug, filename string, data []byte) error {
	if !ValidSlug(slug) || !ValidFilename(filename) {
		return errors.New("invalid tenant file target")
	}
	root, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := root.Mkdir(slug, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	tenantRoot, err := root.OpenRoot(slug)
	if err != nil {
		return err
	}
	defer tenantRoot.Close()

	tmp := ".tmp-" + filename
	f, err := tenantRoot.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil {
		_ = tenantRoot.Remove(tmp)
		return werr
	}
	if cerr != nil {
		_ = tenantRoot.Remove(tmp)
		return cerr
	}
	if err := tenantRoot.Rename(tmp, filename); err != nil {
		_ = tenantRoot.Remove(tmp)
		return err
	}
	return nil
}

// OpenMedia opens a tenant's media file strictly confined to <dataDir>/<slug>/.
// Callers must close the returned file.
func (s *Store) OpenMedia(slug, filename string) (*os.File, fs.FileInfo, string, error) {
	if !ValidSlug(slug) || !ValidFilename(filename) {
		return nil, nil, "", ErrMediaNotFound
	}
	root, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return nil, nil, "", ErrMediaNotFound
	}
	defer root.Close()

	tenantRoot, err := root.OpenRoot(slug)
	if err != nil {
		return nil, nil, "", ErrMediaNotFound
	}
	defer tenantRoot.Close()

	f, err := tenantRoot.Open(filename)
	if err != nil {
		return nil, nil, "", ErrMediaNotFound
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() <= 0 || st.Size() > MaxVideoBytes {
		_ = f.Close()
		return nil, nil, "", ErrMediaNotFound
	}
	mt := mediaTypeForExt(filepath.Ext(filename))
	if mt == "" {
		_ = f.Close()
		return nil, nil, "", ErrMediaNotFound
	}
	return f, st, mt, nil
}

// DeleteTenant removes a tenant's media directory without following symlinks.
func (s *Store) DeleteTenant(slug string) error {
	if !ValidSlug(slug) {
		return errors.New("invalid slug")
	}
	root, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return err
	}
	defer root.Close()
	err = root.RemoveAll(slug)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func writeAtomic(dir, name string, data []byte) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	tmp := ".tmp-" + name
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil {
		_ = root.Remove(tmp)
		return werr
	}
	if cerr != nil {
		_ = root.Remove(tmp)
		return cerr
	}
	if err := root.Rename(tmp, name); err != nil {
		_ = root.Remove(tmp)
		return err
	}
	return nil
}

func randomMediaName(ext string) (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]) + "." + ext, nil
}

func detectImageType(data []byte) (mimeType, ext string) {
	mt := http.DetectContentType(data)
	switch mt {
	case "image/png":
		return "image/png", "png"
	case "image/jpeg":
		return "image/jpeg", "jpg"
	case "image/webp":
		return "image/webp", "webp"
	case "image/gif":
		return "image/gif", "gif"
	default:
		return "", ""
	}
}

func normalizeVideoType(contentType string, data []byte) (mimeType, ext string) {
	base := strings.ToLower(strings.TrimSpace(strings.Split(contentType, ";")[0]))
	switch base {
	case "video/webm":
		return "video/webm", "webm"
	case "video/quicktime":
		return "video/quicktime", "mov"
	case "video/mp4":
		return "video/mp4", "mp4"
	}
	if strings.HasPrefix(http.DetectContentType(data), "video/webm") {
		return "video/webm", "webm"
	}
	return "video/mp4", "mp4"
}

func mediaTypeForExt(ext string) string {
	switch strings.ToLower(ext) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "video/webm"
	case ".mov":
		return "video/quicktime"
	default:
		return ""
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}
