package nouride

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"path/filepath"
	"strings"
)

const (
	maxKnowledgeTextBytes = 512 << 10
	maxKnowledgeFileBytes = 10 << 20
	maxDocPathLen         = 256
)

var (
	ErrKnowledgeNotFound = errors.New("nouride: knowledge resource not found")
	ErrKnowledgeBadInput = errors.New("nouride: invalid knowledge request")
)

type KnowledgeCollection struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Documents   int    `json:"documents"`
	Sections    int    `json:"sections"`
}

type KnowledgeDocument struct {
	Path   string `json:"path"`
	Title  string `json:"title,omitempty"`
	Status string `json:"status,omitempty"`
	Bytes  int64  `json:"bytes,omitempty"`
	Note   string `json:"note,omitempty"`
}

type KnowledgeSaved struct {
	Path   string `json:"path"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

type KnowledgeHit struct {
	Collection     string `json:"collection"`
	CollectionName string `json:"collectionName"`
	Path           string `json:"path"`
	Trail          string `json:"trail"`
	Text           string `json:"text"`
}

// ValidDocPath reports whether p is a safe relative document path for Nouride knowledge routes.
func ValidDocPath(p string) bool {
	if p == "" || len(p) > maxDocPathLen || strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return printable(p)
}

func (c *Client) ListKnowledge(ctx context.Context, b Binding) ([]KnowledgeCollection, error) {
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, "/api/control/knowledge", nil, nil)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Collections []KnowledgeCollection `json:"collections"`
	}
	if err := readJSON(resp, &doc, maxAPIResponse); err != nil {
		return nil, err
	}
	out := make([]KnowledgeCollection, 0, len(doc.Collections))
	for _, col := range doc.Collections {
		if len(out) >= maxListed {
			break
		}
		if !ValidID(col.ID) || !printable(col.Name) {
			continue
		}
		out = append(out, KnowledgeCollection{
			ID:          col.ID,
			Name:        clip(col.Name, 200),
			Description: clip(col.Description, 500),
			Documents:   col.Documents,
			Sections:    col.Sections,
		})
	}
	return out, nil
}

func (c *Client) CreateKnowledge(ctx context.Context, b Binding, name, description string) (KnowledgeCollection, error) {
	name = strings.TrimSpace(name)
	description = strings.TrimSpace(description)
	if name == "" || len(name) > 120 || len(description) > 500 {
		return KnowledgeCollection{}, ErrKnowledgeBadInput
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.sendJSON(cctx, b, http.MethodPost, "/api/control/knowledge", map[string]string{
		"name":        name,
		"description": description,
	})
	if err != nil {
		return KnowledgeCollection{}, err
	}
	if resp.StatusCode == http.StatusBadRequest {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return KnowledgeCollection{}, ErrKnowledgeBadInput
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return KnowledgeCollection{}, statusError(resp.StatusCode)
	}
	var raw map[string]any
	if err := readJSON(resp, &raw, maxAPIResponse); err != nil {
		return KnowledgeCollection{}, err
	}
	col := KnowledgeCollection{
		ID:          firstString(raw, "id"),
		Name:        clip(firstString(raw, "name"), 200),
		Description: clip(firstString(raw, "description"), 500),
	}
	if nested, ok := raw["collection"].(map[string]any); ok {
		if col.ID == "" {
			col.ID = firstString(nested, "id")
		}
		if col.Name == "" {
			col.Name = clip(firstString(nested, "name"), 200)
		}
		if col.Description == "" {
			col.Description = clip(firstString(nested, "description"), 500)
		}
	}
	if col.Name == "" {
		col.Name = name
	}
	if col.Description == "" {
		col.Description = description
	}
	return col, nil
}

func (c *Client) DeleteKnowledge(ctx context.Context, b Binding, id string) error {
	if !ValidID(id) {
		return ErrKnowledgeNotFound
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, http.MethodDelete, "/api/control/knowledge/"+url.PathEscape(id), nil, nil, "")
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ErrKnowledgeNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return statusError(resp.StatusCode)
	}
	return nil
}

func (c *Client) ListKnowledgeDocs(ctx context.Context, b Binding, id string) ([]KnowledgeDocument, error) {
	if !ValidID(id) {
		return nil, ErrKnowledgeNotFound
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, http.MethodGet, "/api/control/knowledge/"+url.PathEscape(id)+"/documents", nil, nil, "")
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return nil, ErrKnowledgeNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return nil, statusError(resp.StatusCode)
	}
	var doc struct {
		Documents []KnowledgeDocument `json:"documents"`
	}
	if err := readJSON(resp, &doc, maxAPIResponse); err != nil {
		return nil, err
	}
	out := make([]KnowledgeDocument, 0, len(doc.Documents))
	for _, d := range doc.Documents {
		if len(out) >= maxListed {
			break
		}
		if !ValidDocPath(d.Path) {
			continue
		}
		out = append(out, KnowledgeDocument{
			Path:   d.Path,
			Title:  clip(d.Title, 200),
			Status: clip(d.Status, 40),
			Bytes:  d.Bytes,
			Note:   clip(d.Note, 300),
		})
	}
	return out, nil
}

func (c *Client) AddKnowledgeText(ctx context.Context, b Binding, id, name, text string) ([]KnowledgeSaved, error) {
	if !ValidID(id) {
		return nil, ErrKnowledgeNotFound
	}
	name = strings.TrimSpace(name)
	if name == "" || len(name) > 120 || strings.TrimSpace(text) == "" || len(text) > maxKnowledgeTextBytes {
		return nil, ErrKnowledgeBadInput
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.sendJSON(cctx, b, http.MethodPost, "/api/control/knowledge/"+url.PathEscape(id)+"/documents", map[string]string{
		"name": name,
		"text": text,
	})
	if err != nil {
		return nil, err
	}
	return readKnowledgeSaved(resp)
}

func (c *Client) AddKnowledgeFile(ctx context.Context, b Binding, id, filename string, data []byte) ([]KnowledgeSaved, error) {
	if !ValidID(id) {
		return nil, ErrKnowledgeNotFound
	}
	base := filepath.Base(strings.TrimSpace(filename))
	if base == "" || base == "." || base == ".." || len(data) == 0 || len(data) > maxKnowledgeFileBytes {
		return nil, ErrKnowledgeBadInput
	}
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	h := make(textproto.MIMEHeader)
	safeName := strings.NewReplacer(`"`, "", "\r", "", "\n", "").Replace(base)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="files"; filename="%s"`, safeName))
	h.Set("Content-Type", "application/octet-stream")
	part, err := mw.CreatePart(h)
	if err != nil {
		return nil, fail(CodeBackendUnavailable)
	}
	if _, err := part.Write(data); err != nil {
		return nil, fail(CodeBackendUnavailable)
	}
	if err := mw.Close(); err != nil {
		return nil, fail(CodeBackendUnavailable)
	}

	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.send(cctx, b, http.MethodPost, "/api/control/knowledge/"+url.PathEscape(id)+"/documents", nil, &buf, mw.FormDataContentType())
	if err != nil {
		return nil, err
	}
	return readKnowledgeSaved(resp)
}

func readKnowledgeSaved(resp *http.Response) ([]KnowledgeSaved, error) {
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return nil, ErrKnowledgeNotFound
	}
	if resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusRequestEntityTooLarge {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return nil, ErrKnowledgeBadInput
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		return nil, statusError(resp.StatusCode)
	}
	var out struct {
		Saved []KnowledgeSaved `json:"saved"`
	}
	if err := readJSON(resp, &out, maxAPIResponse); err != nil {
		return nil, err
	}
	return out.Saved, nil
}

func (c *Client) DeleteKnowledgeDoc(ctx context.Context, b Binding, id, docPath string) error {
	if !ValidID(id) {
		return ErrKnowledgeNotFound
	}
	if !ValidDocPath(docPath) {
		return ErrKnowledgeBadInput
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	path := "/api/control/knowledge/" + url.PathEscape(id) + "/documents?path=" + url.QueryEscape(docPath)
	resp, err := c.send(cctx, b, http.MethodDelete, path, nil, nil, "")
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return ErrKnowledgeNotFound
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return statusError(resp.StatusCode)
	}
	return nil
}

func (c *Client) SearchKnowledge(ctx context.Context, b Binding, query, collectionID string) ([]KnowledgeHit, error) {
	query = strings.TrimSpace(query)
	if query == "" || len(query) > 300 {
		return nil, ErrKnowledgeBadInput
	}
	u := "/api/control/knowledge/search?q=" + url.QueryEscape(query)
	if collectionID != "" {
		if !ValidID(collectionID) {
			return nil, ErrKnowledgeBadInput
		}
		u += "&collection=" + url.QueryEscape(collectionID)
	}
	cctx, cancel := c.withTimeout(ctx)
	defer cancel()
	resp, err := c.do(cctx, b, http.MethodGet, u, nil, nil)
	if err != nil {
		return nil, err
	}
	var doc struct {
		Hits []KnowledgeHit `json:"hits"`
	}
	if err := readJSON(resp, &doc, maxAPIResponse); err != nil {
		return nil, err
	}
	out := make([]KnowledgeHit, 0, len(doc.Hits))
	for _, h := range doc.Hits {
		if len(out) >= 20 {
			break
		}
		out = append(out, KnowledgeHit{
			Collection:     clip(h.Collection, 128),
			CollectionName: clip(h.CollectionName, 200),
			Path:           clip(h.Path, maxDocPathLen),
			Trail:          clip(h.Trail, 300),
			Text:           clip(h.Text, 1200),
		})
	}
	return out, nil
}
