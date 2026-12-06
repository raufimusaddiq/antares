# Antares

Multi-user web chat front end for per-user **Nouride** containers (`ghcr.io/nouverse/nouride`).
Go monolith + embedded React/Vite SPA (`web/`, built to `internal/webui/dist`) + SQLite + isolated `tools/media-mcp` + host `tools/nouride-provisioner`.

```sh
make test
make threat
npm --prefix web run typecheck && npm --prefix web test
npm --prefix web run build
```
