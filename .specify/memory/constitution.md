<!--
Sync Impact Report
Version change: 1.2.1 -> 2.0.0 (MAJOR: migrated agent runtime backend from shared Hermes to 1-Nouride-per-user containers + isolated media-mcp)

Previous: 1.2.0 -> 1.2.1
Modified principles: I, II, V and Additional Constraints (Hermes replaced outright by vanilla per-user Nouride containers + host nouride-provisioner + isolated media-mcp; no Docker socket in Antares or media-mcp)
Added sections: none
Removed sections: none
Follow-up TODOs: none.
-->
# Antares Constitution

## Core Principles

### I. Default Deny and Backend-Selected Identity (NON-NEGOTIABLE)
No approved account with a healthy tenant binding means no Nouride request: not degraded, not
cached. The backend alone selects the tenant container and binding; a request that carries a profile name, route
prefix, API key, header or session id is rejected, never ignored or overridden. Every database
query touching user resources enforces ownership in the query itself. An admin can approve, revoke
and suspend but MUST NOT read a user's conversations, memories, files or blog drafts. The one exception is the published
version of a blog post, which is already public: an admin may read it and take it down with a reason, and still MUST NOT see
a draft, a later unpublished version, a post check or who reads what.
The only routes that answer without a session are reads of content its owner chose to make public: a
chat shared by link (`/api/shared/{token}`) and published blog posts (`/b`, `/b/{slug}`,
`/api/public/blog/*`). They never reach Nouride, select exactly the published rows in one query, carry
no account, profile, chat or run identity, are rate limited, and are listed in
`auth.PublicRoutes` / `auth.PublicBlogRoutes`; a kept test fails if any other route is added.
Rationale: a user-supplied profile name is a cross-tenant read; these rules make multi-user safe.

### II. Antares Is a Front End, Not an Agent
Every answer, tool call and piece of generative UI comes from vanilla Nouride (`ghcr.io/nouverse/nouride`). Antares MUST NOT add a second
LLM framework, prompt pipeline or tool executor, MUST NOT call a model provider on the user's
behalf for chat, and MUST NOT fork or modify Nouride source code. Narrow helper calls (titles, summaries) go through the
configured gateway and are never presented as agent work.
Rationale: duplicating Nouride creates two sources of truth and an unreviewed trust boundary.

### III. Honest, Capability-Driven UI
Nothing unconfigured or unsupported is shown as available; "unsupported" is a correct answer and a
fabricated one is not. A failed, cancelled or disconnected run MUST NOT be presented as completed.
Failure is visible to the user.
Rationale: users act on what the screen claims.

### IV. Tests Guard Behaviour (NON-NEGOTIABLE)
A change needs a test that fails before it and passes after. Tests assert what a user, attacker or
caller can observe, one behaviour per test, with shared setup. Security invariants (default deny,
two-user ownership, backend-selected profile, no credential in responses or logs, admin blind, CSP)
and regression tests for owner-reported bugs are never removed. A guard MUST NOT be narrowed, and
a test MUST NOT be skipped or disabled, to get green.
Rationale: untested isolation claims are not isolation.

### V. Small Footprint
Go monolith + SQLite + isolated `media-mcp` + 1-Nouride-per-user containers (`tools/nouride-provisioner` on the host). No Redis, Kafka, Postgres or extra orchestration without a PRD change.
Complexity MUST be justified in the plan.
Rationale: the system is operated by one owner; every moving part is a recurring cost.

## Additional Constraints

- **Secrets:** no credential in a committed file, log, error string, URL or read model. Keys come
  from runtime secrets; `.env.example` holds names and placeholders only; fixtures are sanitized.
- **No security overclaim:** Antares MUST NOT be described as secure for mutually untrusted users
  until the tenant isolation invariant is verified.
- **Nouride API fidelity:** shapes come from recorded fixtures of the deployed version (`docs/nouride/fixtures/`), never guesses.
- **Production boundaries:** no Docker socket access for Antares or `media-mcp`; Antares does not modify
  tenant Nouride data directories; `tools/nouride-provisioner` is the sole Docker-talking component.
- **Stack:** Go server, React/Vite web app; the committed bundle in `internal/webui/dist` MUST be
  rebuilt with the web change (enforced by `TestBundleIsNotStale`).

## Development Workflow

- One ticket, one branch, one worktree, one PR from `origin/main`, merged with a merge commit.
- One commit per review round; never rebase, amend or force-push a branch under review.
- Required checks (including Hermes Review) pass before merge.
- Deploy: back up, release, pull and restart, verify `/api/version`, run the smoke test, clean up
  smoke accounts, never touching real users' accounts.
- Reports state what changed, what was verified and how, and what is open.

## Governance

This constitution supersedes other practices where they conflict. `AGENTS.md` and
`docs/runbooks/security-invariants.md` are its detailed companions; amending a rule there that
this document states requires amending it here in the same PR. Amendments are made by pull request
with a stated rationale and a version bump: MAJOR for removing or redefining a principle, MINOR for
adding one or materially expanding guidance, PATCH for wording. Every plan and PR review MUST
check compliance with Principles I-V; deviations are recorded in the plan with justification. Use
`AGENTS.md` for runtime development guidance.

**Version**: 2.0.0 | **Ratified**: 2026-11-08 | **Last Amended**: 2026-12-04
