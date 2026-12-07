# AGENTS.md

- Never deploy, restart services, touch production data/containers, force-push, or merge PRs without owner approval.
- Keep `ghcr.io/nouverse/nouride` vanilla; Antares is a front end, not an LLM/agent clone.
- Never fabricate `unsupported` capabilities or show failed, cancelled, or disconnected runs as completed.
- Foreign-resource refusals must return `404` indistinguishable from not-found; add two-user negative IDOR tests for user-data changes.
- Keep UI changes in step with `docs/design/antares.figcraft`; rebuild `internal/webui/dist` after `web/` edits.
- Verify changes with `go test` and `bun run --cwd web --bun test`.
