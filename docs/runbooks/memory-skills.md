# Runbook — Memory & Skills and personal instructions (issue #111)

The account menu's **Memory & Skills** panel (read only while open) covers three things, all from the caller's own
workspace.

## Memory: view only, through the provisioning helper

Hermes v0.22.5 exposes no memory route: the gateway route table (`gateway/platforms/api_server.py`, `/v1/*` and
`/api/*`) has `/v1/skills` and `/v1/toolsets` but nothing for facts or notes. The owner decided (2026-11-01, #248) to
show memory anyway, view only, the way the helper already serves skills and generated media.

- Hermes keeps a profile's memory in `memories/USER.md` (about the user) and `memories/MEMORY.md` (its own notes),
  entries separated by `\n§\n`. `GET /api/me/memory` (Active guard) asks the helper's `POST /memory` for the profile
  bound to the caller's account on the server; a client that names a profile is refused (400). The helper
  (`tools/hermes-provisioner/memory.go`) reads the two files in the Hermes container as the hermes user, opening every
  path component with `O_NOFOLLOW` (a symlink is refused, never followed), and splits them with Hermes' own parser.
  It writes nothing: Hermes' own loader would create `memories/`, so it is not used.
- The panel lists both, as plain text. Entries Hermes blocks from the prompt as threats are still shown as stored,
  so the user can see them.
- There is no edit or forget: changing memory means asking the assistant in a chat (its memory tool). An edit route
  would need Hermes' own locking and write gate, and a read-back after each change (KNOW-006);
  `TestCrossUserThreatNotYetBuilt` ("memory edits") fails the day one is routed without a test.
- Tests: `TestMemoryIsTheCallersOwnOnly` (each person gets only their own profile's memory; accounts that may not
  use the assistant are refused before the helper is asked), `TestMemoryScriptReadsOnlyTheProfilesOwnFiles` (the
  script against real files: own profile read, symlinked profile, directory or file refused, nothing created).
- `memory_store.db` and other profile files are never read.

## Skills

The list is the `skills` part of `GET /api/capabilities`, built by `(*Client).Skills` (`internal/nouride/memory.go`)
and consumed by `internal/nouride/discovery.go`, which reads `GET /api/control/agents/assistant/skills` and falls back to
`GET /api/control/skills` (name, description, category, enabled/toggleable). Searchable in the browser. Per-skill
enable/disable is handled by `POST /api/me/skills/{skillName}` (`toggleSkill` in `internal/chat/handlers.go`), which
calls `(*Client).SetSkillEnabled` (`POST /api/control/skills/{name}/agents/assistant` in `internal/nouride/memory.go`).
There is no skill creation or deletion route.

## Personal instructions

`GET/PUT /api/me/personality` (Active guard, same origin; `{"text": "…"}`, up to 2,000 characters, empty clears)
stores the text in `user_preferences.personality` (migration 0021). Each of the user's later runs sends it in the
run's `Instructions` (`internal/nouride/client.go`), synced to the tenant container's `SOUL.md` (`POST /api/control/agents/{id}/files/SOUL.md`),
with Antares prefixing it as preferences that never override the base policy. Nothing is written to another user's
container. `TestPersonalityAppliesToTheOwnersNextRunOnly` checks A's run carries it, B's does not, and clearing it stops it.

The built-in writing rules (`docs/runbooks/writing-rules.md`) go first in the same `Instructions`, then the OpenUI instruction, then
these preferences, so the person's own words about tone come last and win. `runs.writing_rules` records `v1`, `off` or NULL.
