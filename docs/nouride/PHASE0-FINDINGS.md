# Phase 0 findings — Vanilla Nouride integration and isolation proof

Probed 2026-12-04 against two disposable isolated containers (`antares-phase0-a`, `antares-phase0-b`) and one disposable mock OpenAI + Streamable HTTP MCP server (`antares-phase0-mock`) on an isolated Docker network (`antares-phase0-net`). No production containers, networks, volumes, or Hermes state were touched.

## Verdict

**Phase 0 PASSES.** Multi-user isolation with **1 vanilla Nouride container per approved user** plus an **isolated Media MCP server** is demonstrated on the wire against real `ghcr.io/nouverse/nouride` containers:

- Headless provisioning (`nouride config check` + pre-seeded `config.toml`, `data/.control-token`, `agents/assistant/`, `agents/mcp.toml`) boots cleanly to `GET /health` `status: "ok"` with zero interactive wizard steps.
- Idle memory is **80.76 MiB** / **93.45 MiB** per user container; post-turn memory settles to **59.29 MiB** / **48.3 MiB** under `--memory=256m`.
- Full A/B cross-tenant isolation and SSRF checks pass (see matrix below).
- Vanilla Nouride connects to an external Streamable HTTP (`2025-06-18`) MCP server with a per-container bearer token and executes `media__image_generate` end-to-end, returning `MEDIA:/<slug>/...` in the assistant reply.

## Non-negotiable invariant: Vanilla Nouride

**Antares runs strictly against vanilla `ghcr.io/nouverse/nouride` (`FSL-1.1-ALv2`).** We never fork, patch, rebuild, or customize Nouride's source code or container image. All Antares-specific behavior (OIDC, admin approval, OpenUI prompt injection, stateless utility calls, Media MCP tools, per-user container provisioning) lives in Antares (`internal/nouride`), `tools/nouride-provisioner`, and `tools/media-mcp`.

### Probed image & runtime metadata

| Field | Observed value |
|---|---|
| Image | `ghcr.io/nouverse/nouride:latest` |
| RepoDigest | `ghcr.io/nouverse/nouride@sha256:2a38803454226c8014a3495df9fbda8b80fc7698926e0c473bd3bb7469da8542` |
| Nouride version | `0.8.58` (`tech.nouverse.nouride.edition=basic`, revision `38afee6c84fcf48c0edb2466aa4b27d287a59c30`) |
| Event protocol | `1.10` (`GET /health` → `eventProtocol: "1.10"`) |
| Container idle memory (`--memory=256m`) | `80.76 MiB` (A), `93.45 MiB` (B) |
| Container post-turn memory (`--memory=256m`) | `59.29 MiB` (A), `48.3 MiB` (B) |
| Built-in local gateway (`control.chat`) | Enabled by default (`[control] enabled = true`, `chat = true`) |

## Headless container bootstrap recipe

Each per-user container `antares-nouride-<slug>` runs `ghcr.io/nouverse/nouride` with:

- Environment: `NOURIDE_SYSTEM_PACKAGES=off` (prevents container package installs), `TZ`, and secret env vars referenced by name in `config.toml` / `agents/mcp.toml` (e.g. `MOCK_LLM_KEY` or `KENARI_API_KEY`, `MEDIA_MCP_TOKEN`).
- Mounted volume `/app/.nouride` pre-seeded with:
  1. `data/.control-token` — 64-hex random token, mode `0640` (unique per user container).
  2. `config.toml` — `[daemon]`, `[control] enabled = true, chat = true`, `[dashboard] enabled = true, host = "0.0.0.0", port = 18254`, `[providers.<name>]`, `[llm.defaults]`, `[security] approvals = "careful" | "balanced"`, `[security.access] mode = "pair"`, `[security.web] allow_private_urls = false`, `[cron] enabled = true`, `[mcp_server] enabled = false`.
  3. `agents/assistant/{IDENTITY.md, SOUL.md, config.toml}` — `[agent] enabled = true`, `[tools]`, `[llm]`.
  4. `agents/mcp.toml` and `agents/assistant/mcp.toml` — external Streamable HTTP MCP server `"media"` pointing at `http://antares-media-mcp:8760/mcp` with `auth_secret = "media_mcp_token"` (resolved from per-container env `MEDIA_MCP_TOKEN`).

Verified with `docker run --rm --entrypoint "" -v ...:/app/.nouride ... /app/nouride config check` → `✓ this configuration would start`.

## Wire fixtures

Sanitized wire fixtures captured from `antares-phase0-a` live in [`docs/nouride/fixtures/`](fixtures/). All strings are deny-by-default redacted (`"<redacted>"` unless allowlisted by key), numbers become `1`/`1.0`, timestamps and URLs become constants, and secrets are never written.

## Live wire findings & gotchas (for Phases 1–4)

1. **`ApprovalReach` requires a recent `/approvals` poll:** On `web:dashboard` (Nouride's local gateway, with no external Telegram/Discord bot), Nouride refuses to park a turn for approval unless a client has polled `GET /api/control/approvals` within the last 30 seconds (`apps/engine/src/modules/tools/reachability.ts`). Antares MUST poll `GET /api/control/approvals` before/during active turns when `run_approvals` is enabled.
2. **Agent reload disconnects and asynchronously reconnects MCP servers:** Calls that reload an agent pack (`POST /api/control/agents/:id/files/:name`, `POST /api/control/agents/:id/model`) trigger `disconnectAgent` followed by async MCP handshake. For per-chat model/effort selection, Antares should pass `model` / `effort` on `POST /api/control/chat/send` (first message of a chat) rather than mutating the agent pack mid-flight, or poll `GET /api/control/mcp` until `connected: true` after pack updates.
3. **`GET /api/control/providers` reports `hasCredential: false` for env-injected keys:** Even when `MOCK_LLM_KEY` / `KENARI_API_KEY` is injected via environment and works for inference and model listing, `/providers` reports `hasCredential: false` (it checks the encrypted secret store, not process env). Model discovery in Phase 3 MUST probe `GET /api/control/providers/:name/models` (`{ok, models}`) rather than gating on `hasCredential`.
4. **`[security.access] mode = "open"` is deprecated:** `nouride config check` warns that `mode = "open"` is rewritten to `mode = "pair"` on start. Use `mode = "pair"` — token-authenticated `x-nouride-token` calls on `web:dashboard` operate as admin and work cleanly under `pair`. Binding `[dashboard] host = "0.0.0.0", port = 18254` inside each container on the private `nouride_edge` network is required so `antares` can reach `antares-nouride-<slug>:18254` without publishing any host port; on the wire in Phase 0, unauthenticated and cross-tenant calls over the shared network to `0.0.0.0:18254` all returned `401 {"error":"unauthorized"}` (governed by `mode = "pair"` + each container's unique `data/.control-token`), while peer-container `web_fetch` SSRF was blocked by `[security.web] allow_private_urls = false`.
5. **Dynamic context message on LLM calls:** Nouride appends a `<<<NOURIDE:DYNAMIC>>>` user message after the user's prompt on upstream `/v1/chat/completions` calls (carrying speaker identity context).
6. **Health & status differences:** Nouride's unauthenticated liveness endpoint is `GET /health` (`{"status": "ok", "version": "0.8.58", "eventProtocol": "1.10", ...}`). Control routes live under `/api/control/*` and authenticate via `x-nouride-token: <token>` (returning `401 {"error": "unauthorized"}` when missing or invalid).

## Capability & method mapping: `internal/hermes` → Vanilla Nouride

| Antares / `internal/hermes` surface | Vanilla Nouride endpoint / mechanism | Mapping status & notes |
|---|---|---|
| Origin health / readiness | `GET /health` | **1:1** (`status == "ok"`, checks `version`, `eventProtocol`) |
| Discovery (`Discover`) | `GET /api/control/status` + `GET /api/control/providers` + `GET /api/control/providers/:name/models` + `GET /api/control/skills` + `GET /api/control/mcp` | **Adapter translation** into Antares `Inventory` (`Capabilities`, `Providers`, `Toolsets`, `Skills`). |
| Model catalog (`ModelOptions`) | `GET /api/control/providers` + `GET /api/control/providers/:name/models` | **Adapter translation**; probes `:name/models` instead of relying on `hasCredential`. |
| Session create (`CreateSession`) | Synthetic / returned on first `POST /api/control/chat/send` (`sessionId`, `chatId`) | **Adapter translation**; Nouride creates the session on the first `chat/send` for a `chatId`. |
| Session delete (`DeleteSession`) | `DELETE /api/control/sessions/{id}` | **1:1** (`200 {"ok": true, "turns": N, "stopped": N}`; `404` when absent). |
| Start turn (`CreateRun`) | `POST /api/control/chat/send` (`{text, chatId?, agent, model?, effort?, attachments?}`) | **1:1** (`200 {sessionId, chatId, messageId, agentId}`). |
| Stream events (`StreamEvents`) | `GET /api/control/events/stream?frames=1&tail=1` (or `since=` / `Last-Event-ID`, filtered by `chat` / `turn`) | **Adapter translation**: maps `reply` → `KindDelta`, `tool` → `KindToolStarted`, `tool_done` → `KindToolCompleted`, `thinking` → `KindThinking`, `waiting` (`approvalId`) → `KindApproval`, `turn` (`phase: "end"`) → `KindTerminal`, `usage` → token/cost metadata. |
| Run status reconcile (`GetRun`) | `GET /api/control/sessions/{id}/live` | **1:1** (`turn.status`: `running`, `done`, `failed`, `cancelled`, `interrupted`). |
| Transcript (`Transcript` / `Messages`) | `GET /api/control/sessions/{id}/turns` | **1:1** (`turns[]` with `prompt`, `reply`, `steps[]`, `model`, `inputTokens`, `outputTokens`, timestamps). |
| Stop turn (`StopRun`) | `POST /api/control/stop` (`{chatId, agent}`) | **1:1** (`200 {"stopped": N}`). |
| Steer running turn (`SteerRun`) | `POST /api/control/chat/send` into active `chatId` (Nouride queues steering into the active turn, emitting `steer` / `steer_reply` events) | **Adapter translation** (verify steer acknowledgement behavior during Phase 3). |
| Approvals (`RespondApproval`) | `GET /api/control/approvals` + `POST /api/control/approvals/{id}/{allow-once|allow-always|deny}` | **1:1** (requires active `/approvals` watcher poll within 30s). |
| File / image upload (`RunRequest.Images`) | `POST /api/control/chat/upload` (multipart) → `attachments` on `POST /api/control/chat/send` | **1:1** (`200 {files: [{path, name, mimeType, bytes}]}`). |
| Scheduled jobs (`ListJobs`, `CreateJob`, `GetJob`, `JobAction`, `DeleteJob`) | `GET /api/control/cron?all=1`, `POST /api/control/cron`, `GET /api/control/cron/{id}`, `POST /api/control/cron/{id}/{pause|resume|run}`, `DELETE /api/control/cron/{id}` | **1:1** (schedule syntax uses `cron` / `every` / `at` + `payload.kind = "agentTurn"`). |
| Personality / OpenUI instructions (`RunRequest.Instructions`, `personality`) | `POST /api/control/agents/assistant/files/SOUL.md` (with OpenUI prompt + user personality rules synced before chat, or separate `openui` agent pack) | **Adapter translation** — Nouride has no per-request `instructions` override field on `/chat/send`. |
| Stateless utility calls (blog check, summary, title) | Dedicated ephemeral `chatId` cleaned up via `DELETE /api/control/sessions/{id}` (or direct lightweight OpenAI-compatible call for titles as Antares already does in `internal/chat/title.go`) | **Adapter translation**; blog check & summary must clean up their ephemeral session and not pollute `MEMORY.md`. |
| Skills list (`Helper.Skills`) | `GET /api/control/skills` | **1:1** (native API; no host helper needed for reading skills). |
| Memory view (`Helper.Memory`) | `GET /api/control/memory/agents/assistant` + `GET /api/control/memory/people` / `/memory/documents/:subject` | **1:1** (native API; no host helper needed for reading memory). |
| Generated media (`Helper.Media`) | Standalone `antares-media-mcp` container (`GET /internal/media/{slug}/{id}`) called by Antares `GET /api/media?id=...` | **Replaced by Phase 1 `tools/media-mcp`**. |
| `CapEditTurn`, `CapRewind`, `CapCompaction` | Not exposed by Nouride control API | **`unsupported`** (honestly reported as `unsupported` in capability discovery, matching current Antares behavior). |
| `CapClarify` | Not directly mapped (Nouride `ask_choice` tool vs Hermes `clarify.request`) | **`unsupported`** initially unless `ask_choice` is wired in a later slice. |

## MCP Streamable HTTP (`2025-06-18`) contract notes for Phase 1 (`tools/media-mcp`)

Verified live against `antares-phase0-a`:

- Nouride sends `Authorization: Bearer <token>` resolved from `auth_secret = "media_mcp_token"` → env `MEDIA_MCP_TOKEN`.
- Handshake sequence: `POST /mcp` `initialize` (returning `mcp-session-id` header and `protocolVersion: "2025-06-18"`, `capabilities: {tools: {listChanged: false}}`), `POST /mcp` `notifications/initialized` (`202 Accepted`), `POST /mcp` `tools/list`.
- Tools are exposed to the LLM as `<server>__<tool>` (e.g. `media__image_generate`, `media__video_generate`).
- Returning `content: [{type: "text", text: "MEDIA:/<slug>/<filename>"}]` preserves Antares' existing `MEDIA:` tag sealing flow (`internal/chat/genmedia.go`), while `antares-media-mcp` enforces per-tenant bearer authentication on both `POST /mcp` and `GET /internal/media/<slug>/<filename>`.

## A/B Isolation & SSRF Security Matrix

All checks executed on 2026-12-04 against live `antares-phase0-a` (`u_probe_a`) and `antares-phase0-b` (`u_probe_b`):

| Check | Expected | Observed | Result |
|---|---|---|---|
| `GET /api/control/status` without token | `401` | `401 {"error":"unauthorized"}` | PASS |
| `GET /api/control/status` with malformed/wrong token | `401` | `401 {"error":"unauthorized"}` | PASS |
| Container A's `x-nouride-token` against Container B | `401` | `401` | PASS |
| Container B's `x-nouride-token` against Container A | `401` | `401` | PASS |
| Canary string `CANARY_PROBE_A_9f8e7d6c` sent to A, queried on B (`/sessions`, `/events`, `/memory/agents/assistant`) | Absent (`0` occurrences) | Absent across all 3 endpoints | PASS |
| MCP tool `media__image_generate` invoked on A | Only `u_probe_a` token sent; `u_probe_b` never sees call | Confirmed on mock `/debug/mcp-calls` | PASS |
| Cross-tenant media fetch (`/internal/media/u_probe_a/probe.png` with Token B vs Token A) | `403` for B, `200` for A | `403` for B, `200` for A | PASS |
| SSRF metadata (`web_fetch` → `http://169.254.169.254/latest/meta-data/`) with `[security.web] allow_private_urls = false` | Blocked | Refused by Nouride (`tool_done` error) | PASS |
| SSRF peer container (`web_fetch` → `http://antares-phase0-b:18254/health`) with `allow_private_urls = false` | Blocked | Refused by Nouride; never reached peer `/health` | PASS |
