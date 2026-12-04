package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"
)

const (
	mcpLatestVersion = "2025-06-18"
	maxMCPBody       = 64 << 10
	maxMCPSessions   = 1024
	mcpSessionTTL    = 2 * time.Hour
)

var supportedMCPVersions = map[string]bool{
	"2025-06-18": true,
	"2025-03-26": true,
	"2024-11-05": true,
}

func negotiateMCPVersion(requested string) string {
	if supportedMCPVersions[requested] {
		return requested
	}
	return mcpLatestVersion
}

type mcpSession struct {
	slug     string
	lastSeen time.Time
}

// MCPHandler serves Streamable HTTP MCP (2025-06-18) authenticated per tenant.
type MCPHandler struct {
	tokenSecret []byte
	store       *Store
	kenari      *KenariClient

	mu       sync.Mutex
	sessions map[string]mcpSession
}

// NewMCPHandler creates an MCPHandler backed by store and kenari.
func NewMCPHandler(tokenSecret []byte, store *Store, kenari *KenariClient) *MCPHandler {
	return &MCPHandler{
		tokenSecret: tokenSecret,
		store:       store,
		kenari:      kenari,
		sessions:    make(map[string]mcpSession),
	}
}

func (m *MCPHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	slug, ok := VerifyTenantToken(m.tokenSecret, BearerToken(r))
	if !ok {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	switch r.Method {
	case http.MethodGet:
		w.Header().Set("Allow", "POST, DELETE")
		writeJSONError(w, http.StatusMethodNotAllowed, "SSE stream not offered (listChanged=false)")
		return
	case http.MethodDelete:
		sid := r.Header.Get("Mcp-Session-Id")
		if sid != "" {
			if status := m.deleteSession(sid, slug); status != 0 {
				writeJSONError(w, status, "forbidden")
				return
			}
		}
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodPost:
	default:
		w.Header().Set("Allow", "POST, DELETE")
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxMCPBody)
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "request body unreadable or too large")
		return
	}

	var req struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Method  string          `json:"method"`
		Params  json.RawMessage `json:"params"`
	}
	if json.Unmarshal(raw, &req) != nil || req.JSONRPC != "2.0" || req.Method == "" {
		writeJSONError(w, http.StatusBadRequest, "invalid JSON-RPC 2.0 request")
		return
	}

	if req.Method == "initialize" {
		m.handleInitialize(w, slug, req.ID, req.Params)
		return
	}

	if sid := r.Header.Get("Mcp-Session-Id"); sid != "" {
		if !m.touchSession(sid, slug) {
			writeJSONError(w, http.StatusForbidden, "forbidden session")
			return
		}
	}

	// JSON-RPC notification (no id) -> 202 Accepted.
	if len(req.ID) == 0 || string(req.ID) == "null" {
		w.WriteHeader(http.StatusAccepted)
		return
	}

	switch req.Method {
	case "ping":
		writeRPCResult(w, req.ID, map[string]any{})
	case "tools/list":
		writeRPCResult(w, req.ID, map[string]any{"tools": mcpToolDefinitions()})
	case "tools/call":
		m.handleToolCall(r.Context(), w, slug, req.ID, req.Params)
	default:
		writeRPCError(w, req.ID, -32601, "method not found")
	}
}

func (m *MCPHandler) handleInitialize(w http.ResponseWriter, slug string, id, rawParams json.RawMessage) {
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	_ = json.Unmarshal(rawParams, &params)
	version := negotiateMCPVersion(params.ProtocolVersion)

	sid, err := m.createSession(slug)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "could not allocate session")
		return
	}
	w.Header().Set("Mcp-Session-Id", sid)
	writeRPCResult(w, id, map[string]any{
		"protocolVersion": version,
		"capabilities": map[string]any{
			"tools": map[string]any{
				"listChanged": false,
			},
		},
		"serverInfo": map[string]any{
			"name":    "antares-media-mcp",
			"version": "1.0.0",
		},
	})
}

func (m *MCPHandler) handleToolCall(ctx context.Context, w http.ResponseWriter, slug string, id, rawParams json.RawMessage) {
	var params struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
	}
	if json.Unmarshal(rawParams, &params) != nil || params.Name == "" {
		writeRPCError(w, id, -32602, "invalid params")
		return
	}

	_, effModels := m.store.Models()

	switch params.Name {
	case "image_generate":
		var args struct {
			Prompt      string `json:"prompt"`
			AspectRatio string `json:"aspect_ratio"`
		}
		if len(params.Arguments) > 0 && json.Unmarshal(params.Arguments, &args) != nil {
			writeToolError(w, id, "invalid arguments for image_generate")
			return
		}
		imgBytes, err := m.kenari.GenerateImage(ctx, effModels.ImageModel, args.Prompt, args.AspectRatio)
		if err != nil {
			writeToolError(w, id, err.Error())
			return
		}
		filename, _, err := m.store.SaveImage(slug, imgBytes)
		if err != nil {
			writeToolError(w, id, "generated image could not be stored")
			return
		}
		writeToolSuccess(w, id, "Generated image: MEDIA:/"+slug+"/"+filename)

	case "video_generate":
		var args struct {
			Prompt      string `json:"prompt"`
			AspectRatio string `json:"aspect_ratio"`
			Resolution  string `json:"resolution"`
			Duration    *int   `json:"duration"`
		}
		if len(params.Arguments) > 0 && json.Unmarshal(params.Arguments, &args) != nil {
			writeToolError(w, id, "invalid arguments for video_generate")
			return
		}
		vidBytes, ct, err := m.kenari.GenerateVideo(ctx, effModels.VideoModel, args.Prompt, args.AspectRatio, args.Resolution, args.Duration)
		if err != nil {
			writeToolError(w, id, err.Error())
			return
		}
		filename, _, err := m.store.SaveVideo(slug, vidBytes, ct)
		if err != nil {
			writeToolError(w, id, "generated video could not be stored")
			return
		}
		writeToolSuccess(w, id, "Generated video: MEDIA:/"+slug+"/"+filename)

	default:
		writeRPCError(w, id, -32601, "unknown tool")
	}
}

func (m *MCPHandler) createSession(slug string) (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	sid := "mcpsess_" + hex.EncodeToString(buf[:])
	now := time.Now()

	m.mu.Lock()
	defer m.mu.Unlock()
	m.sweepLocked(now)
	if len(m.sessions) >= maxMCPSessions {
		var oldestID string
		var oldestTime time.Time
		for k, v := range m.sessions {
			if oldestID == "" || v.lastSeen.Before(oldestTime) {
				oldestID, oldestTime = k, v.lastSeen
			}
		}
		if oldestID != "" {
			delete(m.sessions, oldestID)
		}
	}
	m.sessions[sid] = mcpSession{slug: slug, lastSeen: now}
	return sid, nil
}

func (m *MCPHandler) touchSession(sid, slug string) bool {
	now := time.Now()
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sid]
	if !ok {
		return true // allow stateless or restarted-server calls when bearer token is valid
	}
	if sess.slug != slug {
		return false
	}
	if now.Sub(sess.lastSeen) > mcpSessionTTL {
		delete(m.sessions, sid)
		return true
	}
	sess.lastSeen = now
	m.sessions[sid] = sess
	return true
}

func (m *MCPHandler) deleteSession(sid, slug string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	sess, ok := m.sessions[sid]
	if !ok {
		return 0
	}
	if sess.slug != slug {
		return http.StatusForbidden
	}
	delete(m.sessions, sid)
	return 0
}

func (m *MCPHandler) sweepLocked(now time.Time) {
	for k, v := range m.sessions {
		if now.Sub(v.lastSeen) > mcpSessionTTL {
			delete(m.sessions, k)
		}
	}
}

func mcpToolDefinitions() []map[string]any {
	return []map[string]any{
		{
			"name":        "image_generate",
			"description": "Generate an image from a text prompt and return a MEDIA: reference.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"prompt": map[string]any{
						"type":        "string",
						"description": "Detailed text description of the image to generate.",
					},
					"aspect_ratio": map[string]any{
						"type":        "string",
						"description": "Optional aspect ratio: 1:1, 16:9, 9:16, 4:3, 3:4, square, landscape, or portrait.",
					},
				},
				"required": []string{"prompt"},
			},
		},
		{
			"name":        "video_generate",
			"description": "Generate a short video clip from a text prompt and return a MEDIA: reference.",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"prompt": map[string]any{
						"type":        "string",
						"description": "Detailed text description of the video to generate.",
					},
					"aspect_ratio": map[string]any{
						"type":        "string",
						"description": "Optional aspect ratio: 16:9, 9:16, or 1:1.",
					},
					"resolution": map[string]any{
						"type":        "string",
						"description": "Optional resolution: 360p, 720p, or 1080p.",
					},
					"duration": map[string]any{
						"type":        "integer",
						"description": "Optional target duration in seconds.",
					},
				},
				"required": []string{"prompt"},
			},
		},
	}
}

func writeRPCResult(w http.ResponseWriter, id json.RawMessage, result any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	})
}

func writeRPCError(w http.ResponseWriter, id json.RawMessage, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error": map[string]any{
			"code":    code,
			"message": msg,
		},
	})
}

func writeToolSuccess(w http.ResponseWriter, id json.RawMessage, text string) {
	writeRPCResult(w, id, map[string]any{
		"content": []map[string]any{
			{"type": "text", "text": text},
		},
		"isError": false,
	})
}

func writeToolError(w http.ResponseWriter, id json.RawMessage, text string) {
	writeRPCResult(w, id, map[string]any{
		"content": []map[string]any{
			{"type": "text", "text": text},
		},
		"isError": true,
	})
}
