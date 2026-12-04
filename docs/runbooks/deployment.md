# Runbook — deployment

How Antares runs, and what a coding agent may and may not touch.

## Topology

```
browser  ──►  Caddy (edge)  ──►  antares (Go, API + static + SQLite)
                                      │
                                      ├──►  antares-nouride-<slug> (1 vanilla Nouride container per user)
                                      └──►  antares-media-mcp (isolated Go Media MCP container)
```

The browser talks only to Antares. Per-user Nouride containers and `antares-media-mcp` are reachable
only over the private container network (`nouride_edge`). No backend credential ever reaches a browser.

## Containers

- **`antares`** — one Go binary serving the API, the built React bundle and an embedded SQLite
  database. No Docker socket. No direct filesystem access to tenant or media storage.
- **`antares-nouride-<slug>`** — one vanilla `ghcr.io/nouverse/nouride` container per user, managed by
  `tools/nouride-provisioner` on the host. Antares never modifies Nouride source code.
- **`antares-media-mcp`** — isolated distroless Go Streamable HTTP MCP server (`tools/media-mcp`)
  serving Kenari image/video tools (`image_generate`, `video_generate`) with per-tenant scoped HMAC bearer tokens.

## Configuration

All configuration comes from the environment. `docs/` and `.env.example` list variable **names**;
values live in runtime secrets and never in the repository.

At minimum: Google OIDC client id/secret and redirect URL, session signing key, provisioner URL and
bearer token, the admin bootstrap mechanism, and the public base URL (plus `ANTARES_MEDIA_MCP_*` when
media generation is enabled).

## What a coding agent may do

- Build the image, run it locally, run the test suite.
- Write and read deployment documentation.
- Open a PR that changes the deployment contract, for review.

## What a coding agent may not do — ask the owner first

- Deploy to any environment, restart any service, or change a Caddy route.
- Touch production Nouride containers, `media-mcp`, host volumes, or `/opt/antares`.
- Rotate a secret, or write one anywhere it could be committed.
- Run anything against production data.

The concrete artifacts (Dockerfile, compose file, systemd unit, operator sequence) are in `deploy/`;
see `deploy/README.md`.

## Health and rollback

`/healthz` says the process is up. `/readyz` says the SQLite database answers and is at the current schema; it does not
look at tenant containers, the provisioner, or `media-mcp`. Neither says anything about whether a user can chat, and a deploy is not
verified by them, by the container being "up", by `systemctl is-active`, by a green release workflow or by `READY` rows.

**The gate is the smoke test (`docs/runbooks/smoke-test.md`): `antares-smoke --url <origin>` exiting `0`.** It signs in
with real sessions, makes a tenant prove its own credential and toolset policy, sends a chat and requires a non-empty
assistant reply, and checks that an unapproved account cannot chat, a revoked one loses access immediately and two
users cannot read each other's chats. A deploy is reported as done only with that exit code and its JSON result. Any
other result (`1` failed, `2` incomplete) means "not deployed": do not announce it, and roll back unless the failing
step is understood and the owner accepts it.

The provisioning helper is deployed separately from the image (see below). Its `/health` reports the
`vcs.revision` it was built from, and a deploy is **failed** unless `deploy/verify-helper-revision.sh <deployed sha>`
passes: a stale helper answers `200` and looks healthy (#50).

Rollback is redeploying the previous image tag. Keep the previous tag until the new one is verified.

## Backups

The SQLite database is the only state Antares owns. Back it up before a migration, and verify a
restore at least once per phase — an untested backup is a hope, not a backup.
Commands, restore and corruption recovery: [`backup-restore.md`](backup-restore.md).

## Provisioning helper

Per-user vanilla Nouride containers are created by `tools/nouride-provisioner/`, a small Go service that runs
**on the host** (not in the `antares` container, which stays Docker-socket-free). It manages per-user
`antares-nouride-<slug>` containers and exposes `/provision`, `/rotate`, `/stop`, `/deprovision`, and `/health` over HTTP.

- **Token:** `PROVISIONER_TOKEN` is read from the service's environment, supplied by the host's
  secret store or a root-owned `EnvironmentFile` outside the repository. The same value is given to
  Antares as a runtime secret. There is no default; the service will not start without it.
- **Network:** bind to an address reachable from the `antares` container only (default
  `127.0.0.1:8750`; change `PROVISIONER_ADDR` for the container bridge) and never expose it at the edge.
- **User:** a normal host user in the `docker` group; nothing more.
- **Scope:** it refuses `default` and any slug not matching `^u_[a-z0-9]{8,32}$`.
- **Lifecycle:** account suspension automatically pauses scheduled jobs and calls `POST /stop` so the suspended user's container is halted while preserving its volume for reactivation (`POST /rotate`). Full deletion (`POST /deprovision`, which removes the container, tenant directory, and Media MCP bucket) is operator-manual for real accounts (or driven by `scripts/smoke_fixtures.py` for synthetic smoke fixtures).
- Returned tokens are stored sealed by Antares in its secret store; the helper logs none.

### Deploying the helper (every deploy)

The helper is not in the container image; nothing rebuilds it but the operator. In this order, because
the running process holds the old inode:

1. `cd tools/nouride-provisioner && go build -o /tmp/nouride-provisioner .` (from a dedicated checkout, `git checkout --detach <sha> && git clean -fdx`: any untracked file makes Go stamp `modified=true` and the verify step fails)
2. `systemctl stop nouride-provisioner`
3. `install -m 0755 -o root -g root /tmp/nouride-provisioner /opt/antares/bin/nouride-provisioner`
4. `systemctl start nouride-provisioner`
5. `deploy/verify-helper-revision.sh <deployed sha>` must pass.

`deploy/install-provisioner.sh` performs 2-5 and enforces that `/opt/antares` and `/opt/antares/bin` are
`root:root 0755` (so `antares-prov` can traverse to `ExecStart`) while the env files stay `600 root:root`.
A coding agent does not run any of this; it is the operator's step (see above).
