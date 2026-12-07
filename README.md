# Antares

Multi-user web chat front end for per-user **Nouride** containers (`ghcr.io/nouverse/nouride`).
Go monolith + embedded React/Vite SPA (`web/`, built to `internal/webui/dist`) + SQLite + isolated `tools/media-mcp` + host `tools/nouride-provisioner`.

```sh
make test
make threat
bun run --cwd web --bun typecheck && bun run --cwd web --bun test
bun run --cwd web --bun build
```
