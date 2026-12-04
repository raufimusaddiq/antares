# `tools/media-mcp`

Standalone, isolated Go Streamable HTTP MCP (`2025-06-18`) server for Kenari image and video generation (`image_generate`, `video_generate`), designed to run in its own distroless container alongside per-user vanilla Nouride containers.

## Security Boundaries

- **Per-tenant MCP bearer tokens (`POST /mcp`, `DELETE /mcp`):** Each Nouride container receives an HMAC-SHA256 token scoped to its tenant slug (`v1.<slug>.<sig>`), derived from `MEDIA_MCP_TOKEN_SECRET`. Tenant tokens cannot access `/internal/*`, cannot access another tenant's `Mcp-Session-Id` (`403`), and write only into `/data/<slug>/`.
- **Internal Antares token (`/internal/*`):** Antares uses `MEDIA_MCP_INTERNAL_TOKEN` to fetch generated media bytes (`GET /internal/media/{slug}/{filename}` with `Range` support, `nosniff`, `private, no-store`, and `sandbox` CSP), manage default models (`GET|PUT /internal/config/models`), and delete tenant media on deprovision (`DELETE /internal/tenants/{slug}`).
- **Path & symlink confinement:** All per-tenant reads and writes are confined via `os.OpenRoot` with strict slug (`^u_[a-z0-9]{8,32}$`) and random 32-hex filename validation.
- **No upstream credential leakage:** `MEDIA_MCP_UPSTREAM_API_KEY` and internal secrets never leave this container and are never echoed in tool errors or HTTP responses.

## Environment Variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `MEDIA_MCP_TOKEN_SECRET` | Yes (≥32 chars) | — | HMAC key for per-tenant `/mcp` bearer tokens |
| `MEDIA_MCP_INTERNAL_TOKEN` | Yes (≥32 chars) | — | Bearer token for `/internal/*` endpoints |
| `MEDIA_MCP_UPSTREAM_BASE_URL` | Yes | — | Kenari OpenAI-compatible base URL (e.g. `https://kenari.id/v1`) |
| `MEDIA_MCP_UPSTREAM_API_KEY` | Yes | — | Upstream Kenari API key |
| `MEDIA_MCP_DATA_DIR` | No | `/data` | Absolute path for per-tenant media files and `.models.json` |
| `MEDIA_MCP_ADDR` | No | `:8760` | Listen address |
| `MEDIA_MCP_IMAGE_MODEL` | No | `agnes-image-2-5-flash:free` | Fallback default image model when unset in `.models.json` |
| `MEDIA_MCP_VIDEO_MODEL` | No | `veo-3.1-lite` | Fallback default video model when unset in `.models.json` |

## Build & Test

```bash
cd tools/media-mcp
go test -race -cover ./...
docker build -t antares-media-mcp:local .
```
