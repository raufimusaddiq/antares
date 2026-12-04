# `tools/nouride-provisioner`

Host-side Docker provisioning helper for Antares. It creates, rotates, stops, and removes per-user **vanilla** `ghcr.io/nouverse/nouride` containers so the `antares` web container never needs Docker socket access.

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | None | Reports `{"status":"ok","revision":"...","modified":bool}`; `503` if Docker is unreachable |
| `POST /provision` | `Bearer PROVISIONER_TOKEN` | Seeds `.nouride` dir + `.control-token`, boots hardened `antares-nouride-<slug>`, waits for `/health`, returns `{"profile","key","endpoint","created_at"}` (`409` if already exists) |
| `POST /rotate` | `Bearer PROVISIONER_TOKEN` | Rotates `.control-token`, refreshes policy/MCP config (preserving `SOUL.md`, `MEMORY.md`, DB), recreates container (`404` if missing) |
| `POST /stop` | `Bearer PROVISIONER_TOKEN` | Stops a managed tenant container without deleting user data |
| `POST /deprovision` | `Bearer PROVISIONER_TOKEN` | Removes container (`antares.managed=true`), deletes tenant media via `media-mcp`, removes tenant directory |

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `PROVISIONER_TOKEN` | Yes (≥32 chars) | — | Bearer token shared with Antares |
| `PROVISIONER_DOCKER_NETWORK` | Yes | — | Private Docker network attached to tenant containers |
| `PROVISIONER_TENANTS_DIR` | Yes (abs path) | — | Host directory holding per-user `.nouride` directories |
| `PROVISIONER_INFERENCE_BASE_URL` | Yes | — | Shared OpenAI-compatible inference base URL |
| `PROVISIONER_INFERENCE_API_KEY` | Yes | — | Shared inference API key (injected as container env, never written to TOML) |
| `PROVISIONER_ADDR` | No | `127.0.0.1:8750` | Listen address (bridge IP on host systemd, never `0.0.0.0`) |
| `PROVISIONER_NOURIDE_IMAGE` | No | Pinned `ghcr.io/nouverse/nouride@sha256:2a388034...` | Vanilla Nouride image reference |
| `PROVISIONER_CONTAINER_PREFIX` | No | `antares-nouride-` | Container name/hostname prefix |
| `PROVISIONER_CONTAINER_MEMORY` | No | `256m` | Per-user container memory cap |
| `PROVISIONER_CONTAINER_PIDS` | No | `256` | Per-user container PIDs cap |
| `PROVISIONER_DEFAULT_MODEL` | No | `gpt-oss-20b` | Default chat model in seeded `config.toml` |
| `PROVISIONER_APPROVALS_LEVEL` | No | `careful` | Nouride `[security] approvals` (`careful` or `balanced`) |
| `PROVISIONER_ALLOWED_TOOLSETS` | No | `web,memory,skills,image_gen,video_gen,notes` | Comma-separated default tenant toolsets |
| `PROVISIONER_MEDIA_MCP_URL` | No | — | Streamable HTTP URL for `media-mcp` (e.g. `http://antares-media-mcp:8760/mcp`) |
| `PROVISIONER_MEDIA_TOKEN_SECRET` | If Media MCP URL set | — | Shared HMAC secret matching `MEDIA_MCP_TOKEN_SECRET` |
| `PROVISIONER_MEDIA_MCP_INTERNAL_URL` | No | — | Base URL for `media-mcp` cleanup (`DELETE /internal/tenants/{slug}`) |
| `PROVISIONER_MEDIA_MCP_INTERNAL_TOKEN` | If Internal URL set | — | Bearer token matching `MEDIA_MCP_INTERNAL_TOKEN` |
| `PROVISIONER_TIMEZONE` | No | — | Optional `TZ` and `[daemon] timezone` |
