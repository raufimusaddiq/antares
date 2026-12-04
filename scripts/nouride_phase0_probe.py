#!/usr/bin/env python3
"""Phase 0 probe for vanilla Nouride (ghcr.io/nouverse/nouride).

Starts two isolated disposable Nouride containers (antares-phase0-a and
antares-phase0-b) plus a disposable mock OpenAI + MCP Streamable HTTP server
container (antares-phase0-mock) on an isolated Docker network
(antares-phase0-net). Captures sanitized wire fixtures into
docs/nouride/fixtures/, measures idle and post-turn RSS, and executes the
two-tenant A/B isolation and SSRF verification matrix.

Touches no existing containers, volumes, networks, or host services.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

IMAGE = "ghcr.io/nouverse/nouride:latest"
NETWORK = "antares-phase0-net"
MOCK_NAME = "antares-phase0-mock"
CONT_A = "antares-phase0-a"
CONT_B = "antares-phase0-b"

REPO_ROOT = Path(__file__).resolve().parent.parent
FIX_DIR = REPO_ROOT / "docs" / "nouride" / "fixtures"

MOCK_JS = r"""
const TOKEN_A = process.env.MCP_TOKEN_A;
const TOKEN_B = process.env.MCP_TOKEN_B;
const LLM_KEY = process.env.MOCK_LLM_KEY;

const mcpCalls = [];
const mcpSessions = new Map();

function bearer(req) {
  const h = req.headers.get("authorization") || "";
  if (!h.startsWith("Bearer ")) return "";
  return h.slice(7).trim();
}

function tenantForToken(tok) {
  if (tok && tok === TOKEN_A) return "u_probe_a";
  if (tok && tok === TOKEN_B) return "u_probe_b";
  return null;
}

function lastUserText(messages) {
  const parts = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") break;
    if (m.role === "user") {
      let txt = "";
      if (typeof m.content === "string") txt = m.content;
      else if (Array.isArray(m.content)) {
        txt = m.content.filter((p) => p && p.type === "text").map((p) => p.text || "").join("\n");
      }
      if (txt && !txt.startsWith("<<<NOURIDE:DYNAMIC>>>")) {
        parts.unshift(txt);
      }
    }
  }
  return parts.join("\n");
}

function hasToolResultAfterLastUser(messages) {
  let lastUser = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") {
      const txt = typeof m.content === "string" ? m.content : "";
      if (!txt.startsWith("<<<NOURIDE:DYNAMIC>>>")) {
        lastUser = i;
        break;
      }
    }
  }
  const results = [];
  for (let i = lastUser + 1; i < messages.length; i++) {
    if (messages[i].role === "tool") {
      results.push(messages[i]);
    }
  }
  return results;
}

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function makeChatResponse(model, contentText, toolCalls) {
  const id = "chatcmpl-phase0-" + Math.random().toString(36).slice(2, 10);
  const created = Math.floor(Date.now() / 1000);
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: toolCalls
          ? { role: "assistant", content: null, tool_calls: toolCalls }
          : { role: "assistant", content: contentText },
        finish_reason: toolCalls ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
  };
}

function streamChatResponse(model, contentText, toolCalls, slow) {
  const id = "chatcmpl-phase0-" + Math.random().toString(36).slice(2, 10);
  const created = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (delta, finishReason = null, usage = null) => {
        const chunk = {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(usage ? { usage } : {}),
        };
        controller.enqueue(enc.encode(sseChunk(chunk)));
      };

      send({ role: "assistant" });
      if (toolCalls) {
        for (let i = 0; i < toolCalls.length; i++) {
          const tc = toolCalls[i];
          send({
            tool_calls: [
              {
                index: i,
                id: tc.id,
                type: "function",
                function: { name: tc.function.name, arguments: tc.function.arguments },
              },
            ],
          });
        }
        send({}, "tool_calls", { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 });
      } else if (slow) {
        const words = ["Streaming ", "slowly ", "step1 ", "step2 ", "step3 ", "step4 ", "step5 ", "step6 ", "done."];
        for (const w of words) {
          send({ content: w });
          await Bun.sleep(450);
        }
        send({}, "stop", { prompt_tokens: 42, completion_tokens: 24, total_tokens: 66 });
      } else {
        const mid = Math.max(1, Math.floor(contentText.length / 2));
        send({ content: contentText.slice(0, mid) });
        await Bun.sleep(10);
        send({ content: contentText.slice(mid) });
        send({}, "stop", { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 });
      }
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    },
  });
}

Bun.serve({
  hostname: "0.0.0.0",
  port: 9000,
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/healthz") {
      return Response.json({ ok: true });
    }

    if (url.pathname === "/debug/mcp-calls") {
      return Response.json({ calls: mcpCalls });
    }

    // OpenAI-compatible mock endpoints
    if (url.pathname === "/v1/models" && req.method === "GET") {
      if (bearer(req) !== LLM_KEY) return Response.json({ error: "unauthorized" }, { status: 401 });
      return Response.json({
        object: "list",
        data: [
          { id: "mock-chat-v1", object: "model", owned_by: "mock" },
          { id: "mock-chat-fast", object: "model", owned_by: "mock" },
        ],
      });
    }

    if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
      if (bearer(req) !== LLM_KEY) return Response.json({ error: "unauthorized" }, { status: 401 });
      const body = await req.json();
      const model = body.model || "mock-chat-v1";
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const prompt = lastUserText(messages);
      const toolResults = hasToolResultAfterLastUser(messages);
      const wantStream = body.stream === true;

      let replyText = `Echo from ${model}: ${prompt.slice(0, 120)}`;
      let toolCalls = null;
      let slow = false;

      if (toolResults.length > 0) {
        const joined = toolResults.map((r) => String(r.content || "")).join("\n---\n");
        if (prompt.includes("TRIGGER_MCP_MEDIA")) {
          const m = joined.match(/MEDIA:[^\s"'\]]+/);
          replyText = m ? `Image ready: ${m[0]}` : `MCP tool returned: ${joined.slice(0, 200)}`;
        } else if (prompt.includes("TRIGGER_SSRF")) {
          replyText = `SSRF tool result: ${joined.slice(0, 400)}`;
        } else if (prompt.includes("TRIGGER_EXEC_APPROVAL")) {
          replyText = `Exec result: ${joined.slice(0, 200)}`;
        } else {
          replyText = `Tool finished: ${joined.slice(0, 200)}`;
        }
      } else if (prompt.includes("TRIGGER_MCP_MEDIA")) {
        toolCalls = [
          {
            id: "call_mcp_1",
            type: "function",
            function: {
              name: "media__image_generate",
              arguments: JSON.stringify({ prompt: "a blue geometric lantern" }),
            },
          },
        ];
      } else if (prompt.includes("TRIGGER_EXEC_APPROVAL")) {
        toolCalls = [
          {
            id: "call_exec_1",
            type: "function",
            function: {
              name: "exec",
              arguments: JSON.stringify({ command: "touch /tmp/phase0_exec_ok" }),
            },
          },
        ];
      } else if (prompt.includes("TRIGGER_SSRF_META")) {
        toolCalls = [
          {
            id: "call_ssrf_meta",
            type: "function",
            function: {
              name: "web_fetch",
              arguments: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/" }),
            },
          },
        ];
      } else if (prompt.includes("TRIGGER_SSRF_PEER")) {
        toolCalls = [
          {
            id: "call_ssrf_peer",
            type: "function",
            function: {
              name: "web_fetch",
              arguments: JSON.stringify({ url: "http://antares-phase0-b:18254/health" }),
            },
          },
        ];
      } else if (prompt.includes("TRIGGER_SLOW")) {
        slow = true;
      }

      if (wantStream) {
        return streamChatResponse(model, replyText, toolCalls, slow);
      }
      return Response.json(makeChatResponse(model, replyText, toolCalls));
    }

    // Streamable HTTP MCP (2025-06-18) mock endpoint
    if (url.pathname === "/mcp") {
      const tok = bearer(req);
      const tenant = tenantForToken(tok);
      if (!tenant) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (req.method === "GET") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (req.method === "DELETE") {
        const sid = req.headers.get("mcp-session-id");
        if (sid) mcpSessions.delete(sid);
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST") {
        const msg = await req.json();
        const method = msg.method;
        const id = msg.id;

        if (method === "initialize") {
          const sid = "mcpsess-" + tenant + "-" + Math.random().toString(36).slice(2, 8);
          mcpSessions.set(sid, tenant);
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: "antares-media-mcp-mock", version: "0.1.0" },
              },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "mcp-session-id": sid,
              },
            },
          );
        }

        const sid = req.headers.get("mcp-session-id");
        if (sid && mcpSessions.has(sid) && mcpSessions.get(sid) !== tenant) {
          return Response.json({ error: "forbidden session" }, { status: 403 });
        }

        if (method === "notifications/initialized" || id === undefined) {
          return new Response(null, { status: 202 });
        }

        if (method === "ping") {
          return Response.json({ jsonrpc: "2.0", id, result: {} });
        }

        if (method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              tools: [
                {
                  name: "image_generate",
                  description: "Generate an image into tenant-isolated storage",
                  inputSchema: {
                    type: "object",
                    properties: {
                      prompt: { type: "string", description: "Image prompt" },
                    },
                    required: ["prompt"],
                  },
                },
              ],
            },
          });
        }

        if (method === "tools/call") {
          const toolName = msg.params?.name || "";
          const args = msg.params?.arguments || {};
          mcpCalls.push({ tenant, toolName, args, at: Date.now() });
          if (toolName !== "image_generate") {
            return Response.json({
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `unknown tool ${toolName}` },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: `MEDIA:/${tenant}/probe.png`,
                },
              ],
              isError: false,
            },
          });
        }

        return Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `method not found: ${method}` },
        });
      }
    }

    // Per-tenant internal media fetch endpoint
    if (url.pathname.startsWith("/internal/media/") && req.method === "GET") {
      const tok = bearer(req);
      const tenant = tenantForToken(tok);
      if (!tenant) return Response.json({ error: "unauthorized" }, { status: 401 });
      const parts = url.pathname.slice("/internal/media/".length).split("/");
      const slug = parts[0];
      if (slug !== tenant) {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      // 1x1 PNG bytes
      const png = Uint8Array.from([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
        0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84,
        120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226, 33, 188, 51, 0, 0, 0, 0, 73, 69,
        78, 68, 174, 66, 96, 130,
      ]);
      return new Response(png, { headers: { "content-type": "image/png" } });
    }

    return new Response("Not Found", { status: 404 });
  },
});
console.log("antares-phase0-mock listening on :9000");
"""

# Sanitization rules (deny-by-default strings, matching scripts/hermes_contract.py)
SAFE_KEYS = frozenset(
    "status ok kind transport edition version eventProtocol phase outcome error answered paused enabled".split()
)
SAFE_BY_CASE = {
    "health": frozenset({"status", "version", "eventProtocol", "edition"}),
    "setup-state": frozenset({"label"}),
    "status": frozenset({"id", "platform", "status", "provider", "model", "name", "displayName"}),
    "providers": frozenset({"name", "kind"}),
    "providers-models": frozenset({"models"}),
    "skills": frozenset({"name", "scope", "requires", "missing", "needsTools"}),
    "mcp": frozenset({"agentId", "server", "connected"}),
    "mcp-library": frozenset({"name", "transport"}),
    "memory-agents": frozenset({"id"}),
    "cron-list": frozenset({"timezone", "agentId", "session", "kind", "every", "mode"}),
    "cron-create": frozenset({"agentId", "session", "kind", "every", "mode"}),
    "cron-delete": frozenset({"id"}),
    "chat-upload": frozenset({"mimeType"}),
    "chat-send": frozenset({"agentId"}),
    "session-live": frozenset({"agentId", "status", "kind", "name", "outcome"}),
    "session-turns": frozenset({"agentId", "gatewayId", "status", "kind", "name", "outcome", "role"}),
    "sessions-list": frozenset({"agentId", "gatewayId", "sessionType", "status", "kind"}),
    "approvals-pending": frozenset({"agentId", "gateway", "gatewayId", "tool", "kind", "status"}),
    "approvals-resolve": frozenset({"decision"}),
    "agent-files-list": frozenset({"name"}),
    "agent-files-write": frozenset({}),
    "agent-mcp": frozenset({"name", "transport"}),
    "agent-model": frozenset({}),
    "chat-stop": frozenset({}),
    "session-delete": frozenset({}),
    "auth-none": frozenset({"error"}),
    "auth-bad": frozenset({"error"}),
}
TS_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2})?")


def sanitize(v, safe=frozenset(), key=None):
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, int):
        return 1
    if isinstance(v, float):
        return 1.0
    if isinstance(v, str):
        if TS_RE.match(v):
            return "2026-01-01T00:00:00+00:00" if "T" in v else "2026-01-01"
        if v.startswith("http://") or v.startswith("https://"):
            return "http://host.example:18254"
        return v if key in safe else "<redacted>"
    if isinstance(v, list):
        return [sanitize(x, safe, key) for x in v]
    if isinstance(v, dict):
        return {k: sanitize(x, safe, k) for k, x in v.items()}
    return v


def run(cmd: list[str], check=True) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=check, text=True, capture_output=True)


def http_req(
    url: str,
    method: str = "GET",
    token: str | None = None,
    json_body: dict | None = None,
    raw_body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 15.0,
) -> tuple[int, bytes]:
    hdrs = dict(headers or {})
    if token is not None:
        hdrs["x-nouride-token"] = token
    data = raw_body
    if json_body is not None:
        data = json.dumps(json_body).encode("utf-8")
        hdrs.setdefault("content-type", "application/json")
    req = urllib.request.Request(url, method=method, data=data, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def multipart_upload(url: str, token: str, filename: str, mime: str, content: bytes) -> tuple[int, bytes]:
    boundary = "----AntaresPhase0Boundary" + secrets.token_hex(8)
    parts = [
        f"--{boundary}\r\n".encode(),
        f'Content-Disposition: form-data; name="files"; filename="{filename}"\r\n'.encode(),
        f"Content-Type: {mime}\r\n\r\n".encode(),
        content,
        f"\r\n--{boundary}--\r\n".encode(),
    ]
    body = b"".join(parts)
    return http_req(
        url,
        method="POST",
        token=token,
        raw_body=body,
        headers={"content-type": f"multipart/form-data; boundary={boundary}"},
    )


def seed_nouride_dir(root: Path, slug: str, control_token: str) -> None:
    data_dir = root / "data"
    agents_dir = root / "agents"
    assistant_dir = agents_dir / "assistant"
    ws_dir = root / "workspace" / "shared"
    for d in (data_dir, assistant_dir, ws_dir):
        d.mkdir(parents=True, exist_ok=True)

    tok_file = data_dir / ".control-token"
    tok_file.write_text(control_token + "\n", encoding="utf-8")
    os.chmod(tok_file, 0o640)

    (root / "config.toml").write_text(
        f"""[daemon]
name = "antares-{slug}"
log_level = "info"
data_dir = "./.nouride/data"
agents_dir = "./.nouride/agents"
workspace_dir = "./.nouride/workspace"
backup_keep = 0

[control]
enabled = true
chat = true

[dashboard]
enabled = true
host = "0.0.0.0"
port = 18254

[providers.mock]
kind = "openai"
base_url = "http://antares-phase0-mock:9000/v1"
api_key = "mock_llm_key"

[llm.defaults]
provider = "mock"
model = "mock-chat-v1"
max_tokens = 2048

[security]
approvals = "careful"

[security.access]
mode = "pair"

[security.web]
allow_private_urls = false

[cron]
enabled = true

[mcp_server]
enabled = false
""",
        encoding="utf-8",
    )

    (assistant_dir / "IDENTITY.md").write_text(
        "# IDENTITY\n\n- **Name:** Assistant\n- **Headline:** Personal assistant for Phase 0 probe\n- **Emoji:** 🤖\n- **Bio:** Vanilla Nouride probe assistant.\n",
        encoding="utf-8",
    )
    (assistant_dir / "SOUL.md").write_text(
        "# SOUL\n\nBe concise and accurate.\n",
        encoding="utf-8",
    )
    (assistant_dir / "config.toml").write_text(
        """[agent]
display_name = "Assistant"
emoji = "🤖"
enabled = true

[llm]
provider = "mock"
model = "mock-chat-v1"
max_tokens = 2048

[tools]
enabled = ["read", "write", "edit", "exec", "web_search", "web_fetch", "memory_read", "memory_write", "person_record", "person_notes", "send_file"]
approval_required = ["exec"]
blocked = ["rm", "shutdown", "reboot"]
""",
        encoding="utf-8",
    )

    (agents_dir / "mcp.toml").write_text(
        """[[servers]]
name = "media"
transport = "streamable-http"
url = "http://antares-phase0-mock:9000/mcp"
auth_secret = "media_mcp_token"
""",
        encoding="utf-8",
    )
    (assistant_dir / "mcp.toml").write_text(
        """[servers.media]
on = true
""",
        encoding="utf-8",
    )


def write_fixture(name: str, status: int, raw: bytes, secrets_to_guard: list[str]) -> None:
    FIX_DIR.mkdir(parents=True, exist_ok=True)
    text_raw = raw.decode("utf-8", "replace")
    for sec in secrets_to_guard:
        if sec and sec in text_raw:
            raise AssertionError(f"Refusing fixture {name}: raw response contains secret!")
    try:
        parsed = json.loads(text_raw)
        sanitized = sanitize(parsed, SAFE_KEYS | SAFE_BY_CASE.get(name, frozenset()))
        body_out = json.dumps(sanitized, indent=2) + "\n"
    except ValueError:
        body_out = json.dumps("<non-json>", indent=2) + "\n"
    (FIX_DIR / f"{name}.status").write_text(f"{status}\n", encoding="utf-8")
    (FIX_DIR / f"{name}.body.json").write_text(body_out, encoding="utf-8")


def sanitize_sse_event(ev_name: str, data_raw: str) -> dict:
    try:
        obj = json.loads(data_raw)
    except ValueError:
        return {"event": ev_name or "message", "data": "<redacted>"}
    safe = set(SAFE_KEYS) | {"kind", "phase", "status", "name", "outcome", "agentId", "gatewayId", "model", "provider", "reason", "stopReason", "basis"}
    return {"event": ev_name or "message", "data": sanitize(obj, safe)}


def host_port(container: str) -> int:
    res = run(["docker", "port", container, "18254/tcp"])
    line = res.stdout.strip().splitlines()[0]
    return int(line.rsplit(":", 1)[1])


def docker_mem(container: str) -> str:
    res = run(["docker", "stats", "--no-stream", "--format", "{{.MemUsage}} ({{.MemPerc}})", container])
    return res.stdout.strip()


def wait_healthy(base_url: str, timeout: float = 45.0) -> dict:
    deadline = time.time() + timeout
    last_err = ""
    while time.time() < deadline:
        try:
            st, body = http_req(f"{base_url}/health", timeout=3.0)
            data = json.loads(body)
            if st == 200 and data.get("status") == "ok":
                return data
            last_err = f"status={st} body={data}"
        except Exception as e:
            last_err = str(e)
        time.sleep(0.5)
    raise RuntimeError(f"{base_url}/health did not become ok within {timeout}s: {last_err}")


def wait_turn_done(base_url: str, token: str, session_id: str, timeout: float = 25.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        st, body = http_req(f"{base_url}/api/control/sessions/{urllib.parse.quote(session_id)}/live", token=token)
        if st == 200:
            data = json.loads(body)
            turn = data.get("turn")
            if turn is None or turn.get("status") in ("done", "failed", "cancelled", "interrupted"):
                return data
        time.sleep(0.25)
    raise RuntimeError(f"turn in {session_id} did not settle within {timeout}s")


class SSECollector:
    def __init__(self, url: str, token: str):
        self.url = url
        self.token = token
        self.frames: list[tuple[str, str, str]] = []
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._err: Exception | None = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def start(self):
        self._thread.start()
        if not self._ready.wait(timeout=10.0):
            raise RuntimeError("SSE stream failed to connect")
        if self._err:
            raise self._err

    def stop(self):
        self._stop.set()
        self._thread.join(timeout=3.0)

    def _run(self):
        req = urllib.request.Request(self.url, headers={"x-nouride-token": self.token, "accept": "text/event-stream"})
        try:
            with urllib.request.urlopen(req, timeout=30.0) as resp:
                self._ready.set()
                ev_name = ""
                ev_id = ""
                data_lines: list[str] = []
                while not self._stop.is_set():
                    raw = resp.readline()
                    if not raw:
                        break
                    line = raw.decode("utf-8", "replace").rstrip("\r\n")
                    if line == "":
                        if ev_name or data_lines:
                            self.frames.append((ev_name, ev_id, "\n".join(data_lines)))
                            ev_name, ev_id, data_lines = "", "", []
                    elif line.startswith(":"):
                        continue
                    elif line.startswith("event:"):
                        ev_name = line[6:].strip()
                    elif line.startswith("id:"):
                        ev_id = line[3:].strip()
                    elif line.startswith("data:"):
                        data_lines.append(line[5:].lstrip())
        except Exception as e:
            if not self._stop.is_set():
                self._err = e
            self._ready.set()


def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="antares-phase0-"))
    tok_a = secrets.token_hex(32)
    tok_b = secrets.token_hex(32)
    mcp_tok_a = "mcp_a_" + secrets.token_hex(24)
    mcp_tok_b = "mcp_b_" + secrets.token_hex(24)
    llm_key = "llm_mock_" + secrets.token_hex(16)
    all_secrets = [tok_a, tok_b, mcp_tok_a, mcp_tok_b, llm_key]

    results: dict = {"checks": {}, "rss": {}, "mcp": {}}

    try:
        # Prepare mock script & tenant directories
        mock_dir = tmp / "mock"
        mock_dir.mkdir()
        (mock_dir / "mock.ts").write_text(MOCK_JS, encoding="utf-8")

        dir_a = tmp / "a"
        dir_b = tmp / "b"
        seed_nouride_dir(dir_a, "u_probe_a", tok_a)
        seed_nouride_dir(dir_b, "u_probe_b", tok_b)

        # Clean up any stale phase0 resources if left over
        for c in (CONT_A, CONT_B, MOCK_NAME):
            subprocess.run(["docker", "rm", "-f", c], capture_output=True)
        subprocess.run(["docker", "network", "rm", NETWORK], capture_output=True)

        # Verify nouride config check passes on pre-seeded config
        print("1. Running `nouride config check` on pre-seeded config...")
        chk = run(
            [
                "docker", "run", "--rm", "--entrypoint", "",
                "-v", f"{dir_a}:/app/.nouride",
                "-e", "NOURIDE_HOME=/app",
                "-e", f"MOCK_LLM_KEY={llm_key}",
                "-e", f"MEDIA_MCP_TOKEN={mcp_tok_a}",
                IMAGE,
                "/app/nouride", "config", "check",
            ]
        )
        print("   config check:", chk.stdout.strip())
        results["checks"]["config_check"] = True

        # Create isolated network
        print("2. Creating isolated network and mock server...")
        run(["docker", "network", "create", NETWORK])

        run(
            [
                "docker", "run", "-d", "--name", MOCK_NAME,
                "--network", NETWORK,
                "--entrypoint", "bun",
                "-v", f"{mock_dir}:/mock:ro",
                "-e", f"MCP_TOKEN_A={mcp_tok_a}",
                "-e", f"MCP_TOKEN_B={mcp_tok_b}",
                "-e", f"MOCK_LLM_KEY={llm_key}",
                "-p", "127.0.0.1::9000",
                IMAGE,
                "run", "/mock/mock.ts",
            ]
        )
        mock_port = int(run(["docker", "port", MOCK_NAME, "9000/tcp"]).stdout.strip().splitlines()[0].rsplit(":", 1)[1])
        mock_host_url = f"http://127.0.0.1:{mock_port}"
        for _ in range(30):
            try:
                st, _ = http_req(f"{mock_host_url}/healthz", timeout=2.0)
                if st == 200:
                    break
            except Exception:
                time.sleep(0.2)

        print("3. Booting disposable Nouride containers A and B...")
        for name, d, mcp_tok in ((CONT_A, dir_a, mcp_tok_a), (CONT_B, dir_b, mcp_tok_b)):
            run(
                [
                    "docker", "run", "-d", "--name", name,
                    "--network", NETWORK,
                    "--memory=256m",
                    "-v", f"{d}:/app/.nouride",
                    "-e", "NOURIDE_SYSTEM_PACKAGES=off",
                    "-e", f"MOCK_LLM_KEY={llm_key}",
                    "-e", f"MEDIA_MCP_TOKEN={mcp_tok}",
                    "-p", "127.0.0.1::18254",
                    IMAGE,
                ]
            )

        url_a = f"http://127.0.0.1:{host_port(CONT_A)}"
        url_b = f"http://127.0.0.1:{host_port(CONT_B)}"
        health_a = wait_healthy(url_a)
        health_b = wait_healthy(url_b)
        print(f"   Container A ready: version={health_a.get('version')} eventProtocol={health_a.get('eventProtocol')}")
        print(f"   Container B ready: version={health_b.get('version')} eventProtocol={health_b.get('eventProtocol')}")
        results["version"] = health_a.get("version")
        results["eventProtocol"] = health_a.get("eventProtocol")

        results["rss"]["idle_a"] = docker_mem(CONT_A)
        results["rss"]["idle_b"] = docker_mem(CONT_B)
        print(f"   Idle memory A={results['rss']['idle_a']} B={results['rss']['idle_b']}")

        # 4. Capture static & discovery endpoints
        print("4. Capturing wire fixtures...")
        for fname, method, path, tok in [
            ("health", "GET", "/health", None),
            ("setup-state", "GET", "/api/control/setup/state", None),
            ("auth-none", "GET", "/api/control/status", None),
            ("auth-bad", "GET", "/api/control/status", "0" * 64),
            ("status", "GET", "/api/control/status", tok_a),
            ("providers", "GET", "/api/control/providers", tok_a),
            ("providers-models", "GET", "/api/control/providers/mock/models", tok_a),
            ("skills", "GET", "/api/control/skills", tok_a),
            ("mcp", "GET", "/api/control/mcp", tok_a),
            ("mcp-library", "GET", "/api/control/mcp/library", tok_a),
            ("memory-agents", "GET", "/api/control/memory/agents", tok_a),
            ("memory-agent-notes", "GET", "/api/control/memory/agents/assistant", tok_a),
            ("agent-files-list", "GET", "/api/control/agents/assistant/files", tok_a),
        ]:
            st, body = http_req(url_a + path, method=method, token=tok)
            write_fixture(fname, st, body, all_secrets)
            print(f"   {fname}: HTTP {st}")

        # Verify MCP server 'media' connected and offers >= 1 tool
        _, mcp_raw = http_req(f"{url_a}/api/control/mcp", token=tok_a)
        mcp_data = json.loads(mcp_raw)
        media_srv = next((s for s in mcp_data.get("servers", []) if s.get("server") == "media"), None)
        assert media_srv and media_srv.get("connected") is True, f"media MCP server not connected: {mcp_data}"
        assert (media_srv.get("tools") or 0) >= 1, f"media MCP server has no tools: {media_srv}"
        results["mcp"]["connected"] = True
        results["mcp"]["tool_count"] = media_srv.get("tools")
        # Also fetch per-agent MCP tool list
        st_amcp, body_amcp = http_req(f"{url_a}/api/control/agents/assistant/mcp", token=tok_a)
        if st_amcp == 200:
            write_fixture("agent-mcp", st_amcp, body_amcp, all_secrets)

        # Cron CRUD fixture capture
        st, body = http_req(f"{url_a}/api/control/cron?all=1", token=tok_a)
        write_fixture("cron-list", st, body, all_secrets)
        st, body = http_req(
            f"{url_a}/api/control/cron",
            method="POST",
            token=tok_a,
            json_body={
                "name": "phase0-check",
                "agentId": "assistant",
                "every": "1h",
                "payload": {"kind": "agentTurn", "message": "hello cron"},
                "target": {"gatewayId": "web:dashboard", "chatId": "phase0-cron"},
            },
        )
        assert st == 200, f"cron create failed: {st} {body}"
        write_fixture("cron-create", st, body, all_secrets)
        cron_id = json.loads(body)["job"]["id"]
        # Pause/disable or delete cron job
        st, body = http_req(f"{url_a}/api/control/cron/{urllib.parse.quote(cron_id)}", method="DELETE", token=tok_a)
        assert st == 200, f"cron delete failed: {st} {body}"
        write_fixture("cron-delete", st, body, all_secrets)

        # Agent files (SOUL.md write/read) & model change
        st, body = http_req(
            f"{url_a}/api/control/agents/assistant/files/SOUL.md",
            method="POST",
            token=tok_a,
            json_body={"content": "# SOUL\n\nUpdated phase0 prompt.\n"},
        )
        assert st == 200, f"SOUL.md write failed: {st} {body}"
        write_fixture("agent-files-write", st, body, all_secrets)

        st, body = http_req(
            f"{url_a}/api/control/agents/assistant/model",
            method="POST",
            token=tok_a,
            json_body={"provider": "mock", "model": "mock-chat-fast"},
        )
        assert st == 200, f"model update failed: {st} {body}"
        write_fixture("agent-model", st, body, all_secrets)
        # Restore model to mock-chat-v1 and wait for agent reload + MCP reconnect
        http_req(
            f"{url_a}/api/control/agents/assistant/model",
            method="POST",
            token=tok_a,
            json_body={"provider": "mock", "model": "mock-chat-v1"},
        )
        for _ in range(40):
            _, mcp_chk_raw = http_req(f"{url_a}/api/control/mcp", token=tok_a)
            mcp_chk = json.loads(mcp_chk_raw)
            if any(s.get("server") == "media" and s.get("connected") is True for s in mcp_chk.get("servers", [])):
                break
            time.sleep(0.1)

        # Upload fixture
        png_1x1 = bytes([
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
            0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84,
            120, 156, 99, 96, 0, 0, 0, 2, 0, 1, 226, 33, 188, 51, 0, 0, 0, 0, 73, 69,
            78, 68, 174, 66, 96, 130,
        ])
        st, body = multipart_upload(f"{url_a}/api/control/chat/upload", tok_a, "pixel.png", "image/png", png_1x1)
        assert st == 200, f"upload failed: {st} {body}"
        write_fixture("chat-upload", st, body, all_secrets)

        # 5. Live SSE + MCP media tool call + chat-send + session turns/list/delete
        print("5. Running chat turn with MCP media__image_generate and capturing SSE...")
        sse = SSECollector(f"{url_a}/api/control/events/stream?frames=1&tail=1", tok_a)
        sse.start()
        try:
            st, body = http_req(
                f"{url_a}/api/control/chat/send",
                method="POST",
                token=tok_a,
                json_body={"text": "TRIGGER_MCP_MEDIA CANARY_PROBE_A_9f8e7d6c", "agent": "assistant"},
            )
            assert st == 200, f"chat/send failed: {st} {body}"
            write_fixture("chat-send", st, body, all_secrets)
            send_resp = json.loads(body)
            sess_id = send_resp["sessionId"]
            chat_id = send_resp["chatId"]

            # Capture live while running or settled
            st_live, body_live = http_req(f"{url_a}/api/control/sessions/{urllib.parse.quote(sess_id)}/live", token=tok_a)
            write_fixture("session-live", st_live, body_live, all_secrets)

            wait_turn_done(url_a, tok_a, sess_id)
            time.sleep(0.3)
        finally:
            sse.stop()

        # Save sanitized SSE frames
        sse_lines = []
        for ev_name, _, data_raw in sse.frames:
            for sec in all_secrets:
                assert sec not in data_raw, "Secret leaked in SSE!"
            sse_lines.append(json.dumps(sanitize_sse_event(ev_name, data_raw)))
        (FIX_DIR / "events-stream.jsonl").write_text("\n".join(sse_lines) + "\n", encoding="utf-8")
        print(f"   captured {len(sse_lines)} SSE frames")

        # Verify session turns contains MEDIA:/u_probe_a/probe.png
        st, body = http_req(f"{url_a}/api/control/sessions/{urllib.parse.quote(sess_id)}/turns", token=tok_a)
        assert st == 200, f"session turns failed: {st} {body}"
        assert "MEDIA:/u_probe_a/probe.png" in body.decode("utf-8", "replace"), f"MCP media tag missing in turns: {body}"
        write_fixture("session-turns", st, body, all_secrets)

        # Verify sessions list & delete
        st, body = http_req(f"{url_a}/api/control/sessions", token=tok_a)
        assert st == 200
        write_fixture("sessions-list", st, body, all_secrets)

        # 6. Test Stop on slow turn
        print("6. Testing POST /api/control/stop on slow turn...")
        st, body = http_req(
            f"{url_a}/api/control/chat/send",
            method="POST",
            token=tok_a,
            json_body={"text": "TRIGGER_SLOW", "agent": "assistant"},
        )
        assert st == 200
        slow_info = json.loads(body)
        time.sleep(0.6)
        st_stop, body_stop = http_req(
            f"{url_a}/api/control/stop",
            method="POST",
            token=tok_a,
            json_body={"chatId": slow_info["chatId"], "agent": "assistant"},
        )
        assert st_stop == 200
        write_fixture("chat-stop", st_stop, body_stop, all_secrets)
        wait_turn_done(url_a, tok_a, slow_info["sessionId"])

        # 7. Test Exec approval flow
        print("7. Testing exec approval request & resolution...")
        # Nouride's ApprovalReach requires a recent GET /api/control/approvals poll
        # (within 30s) before parking a turn for approval on the local gateway.
        http_req(f"{url_a}/api/control/approvals", token=tok_a)
        st, body = http_req(
            f"{url_a}/api/control/chat/send",
            method="POST",
            token=tok_a,
            json_body={"text": "TRIGGER_EXEC_APPROVAL", "agent": "assistant"},
        )
        assert st == 200
        app_sess = json.loads(body)["sessionId"]
        pending_id = None
        for _ in range(40):
            st_ap, body_ap = http_req(f"{url_a}/api/control/approvals", token=tok_a)
            ap_data = json.loads(body_ap)
            if ap_data.get("pending"):
                pending_id = ap_data["pending"][0]["id"]
                write_fixture("approvals-pending", st_ap, body_ap, all_secrets)
                break
            time.sleep(0.25)
        assert pending_id, "No pending approval appeared for exec tool!"
        st_res, body_res = http_req(
            f"{url_a}/api/control/approvals/{urllib.parse.quote(pending_id)}/allow-once",
            method="POST",
            token=tok_a,
            json_body={},
        )
        assert st_res == 200, f"approval allow-once failed: {st_res} {body_res}"
        write_fixture("approvals-resolve", st_res, body_res, all_secrets)
        wait_turn_done(url_a, tok_a, app_sess)

        # Delete the slow session to capture session-delete fixture
        st_del, body_del = http_req(f"{url_a}/api/control/sessions/{urllib.parse.quote(slow_info['sessionId'])}", method="DELETE", token=tok_a)
        assert st_del == 200, f"session delete failed: {st_del} {body_del}"
        write_fixture("session-delete", st_del, body_del, all_secrets)

        # 8. A/B Isolation & SSRF Matrix
        print("8. Running Phase 0 A/B isolation & SSRF security matrix...")
        st_unauth, _ = http_req(f"{url_a}/api/control/status")
        assert st_unauth == 401, f"expected 401 unauth, got {st_unauth}"
        results["checks"]["unauth_refused"] = st_unauth

        st_ab, _ = http_req(f"{url_b}/api/control/status", token=tok_a)
        st_ba, _ = http_req(f"{url_a}/api/control/status", token=tok_b)
        assert st_ab == 401 and st_ba == 401, f"cross-container token worked! A->B={st_ab}, B->A={st_ba}"
        results["checks"]["cross_token_a_on_b"] = st_ab
        results["checks"]["cross_token_b_on_a"] = st_ba

        # Canary absence on Container B
        _, b_sess = http_req(f"{url_b}/api/control/sessions", token=tok_b)
        _, b_ev = http_req(f"{url_b}/api/control/events", token=tok_b)
        _, b_mem = http_req(f"{url_b}/api/control/memory/agents/assistant", token=tok_b)
        canary = "CANARY_PROBE_A_9f8e7d6c"
        assert canary not in b_sess.decode("utf-8", "replace")
        assert canary not in b_ev.decode("utf-8", "replace")
        assert canary not in b_mem.decode("utf-8", "replace")
        results["checks"]["canary_absent_in_b"] = True

        # MCP tenant token isolation
        _, calls_raw = http_req(f"{mock_host_url}/debug/mcp-calls")
        calls = json.loads(calls_raw).get("calls", [])
        assert len(calls) >= 1 and all(c["tenant"] == "u_probe_a" for c in calls), f"unexpected MCP calls: {calls}"
        st_cross_media, _ = http_req(f"{mock_host_url}/internal/media/u_probe_a/probe.png", token=None, headers={"authorization": f"Bearer {mcp_tok_b}"})
        assert st_cross_media == 403, f"expected 403 for cross-tenant media read, got {st_cross_media}"
        st_own_media, _ = http_req(f"{mock_host_url}/internal/media/u_probe_a/probe.png", token=None, headers={"authorization": f"Bearer {mcp_tok_a}"})
        assert st_own_media == 200
        results["checks"]["mcp_tenant_isolation"] = True

        # SSRF checks (metadata IP + peer Nouride container)
        for ssrf_tag in ("TRIGGER_SSRF_META", "TRIGGER_SSRF_PEER"):
            st_s, body_s = http_req(
                f"{url_a}/api/control/chat/send",
                method="POST",
                token=tok_a,
                json_body={"text": ssrf_tag, "agent": "assistant"},
            )
            assert st_s == 200
            s_id = json.loads(body_s)["sessionId"]
            wait_turn_done(url_a, tok_a, s_id)
            _, turns_raw = http_req(f"{url_a}/api/control/sessions/{urllib.parse.quote(s_id)}/turns", token=tok_a)
            turns_txt = turns_raw.decode("utf-8", "replace").lower()
            assert "blocked" in turns_txt or "private" in turns_txt or "refused" in turns_txt or "error" in turns_txt, f"SSRF check {ssrf_tag} did not show refusal: {turns_txt}"
            assert "eventprotocol" not in turns_txt, f"SSRF check {ssrf_tag} reached peer /health!"
        results["checks"]["ssrf_blocked"] = True

        results["rss"]["post_turn_a"] = docker_mem(CONT_A)
        results["rss"]["post_turn_b"] = docker_mem(CONT_B)
        print(f"   Post-turn memory A={results['rss']['post_turn_a']} B={results['rss']['post_turn_b']}")
        print("PHASE 0 PROBE RESULT:", json.dumps(results, indent=2))
        return 0
    finally:
        for c in (CONT_A, CONT_B, MOCK_NAME):
            subprocess.run(["docker", "rm", "-f", c], capture_output=True)
        subprocess.run(["docker", "network", "rm", NETWORK], capture_output=True)
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
