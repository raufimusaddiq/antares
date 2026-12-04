# Runbook — security invariants

These are the rules that make Antares safe to run for more than one person. They are not features
and they are not negotiable. A PR that weakens one of them is rejected regardless of what it
delivers.

## 1. Default deny

No approved account with a healthy tenant binding means **no agent backend request**. Every backend call
passes through one gate that checks, in this order:

1. Is the session valid?
2. Is the account approved (not pending, not rejected, not suspended)?
3. Is a tenant container bound to this account?
4. Is that binding verified healthy?

Any "no" returns an error to the client. There is no path that skips the gate, and no cached
response that substitutes for it.

## 2. Identity and authorization are separate

Google authenticates **who you are**. Antares decides **what you may do**. A successful Google
sign-in creates a `pending` account that can do nothing but see its own status. Approval is an
explicit admin action recorded in the audit log.

## 3. The backend selects the profile

A user never supplies a profile name, route prefix, API key, header or session id. If a request
carries one, it is rejected — not ignored, not overridden. This is the single most important rule in
the product: a user-supplied profile name is a cross-tenant read waiting to happen.

## 4. Ownership on every query

Every database query touching user resources enforces ownership in the query itself, not in the
handler above it. A handler that fetches a row and then checks the owner is a handler that will one
day forget.

Negative tests with two test users (A and B) are part of the definition of done for any change that
touches user data. A test that only exercises the happy path proves nothing about isolation.

## 5. Memory isolation is container-enforced

Per-user memory runs inside a **dedicated vanilla Nouride container** per user (`antares-nouride-<slug>`),
managed by host-side `tools/nouride-provisioner` and gated by `nouride.Verifier` before READY (`credential_isolation`,
`session_ownership`, `toolset_policy`, `memory_boundary`, with `exec` prohibited). Media generation runs in
an isolated distroless `tools/media-mcp` container using per-tenant scoped HMAC tokens and `os.OpenRoot`
path confinement, closing the shared-directory media risk.

## 6. Admin is blind by default

An admin can approve, reject, suspend, revoke and see account status and audit metadata. An admin
**cannot** read a user's conversations, memories, files or tool outcomes. If an admin needs to see
content for a support case, that is a separate, logged, user-consented mechanism — not a default
capability.

**Published blog posts are the one exception, and only their published version.** A published post is public (anyone on the
internet can read it), so an admin may list published posts, read what a visitor could read, and take one down with a reason
(specs/004-admin-full-control; four routes under `/api/admin/blog-posts`, the only admin routes that may name posts). An admin
still cannot see a draft, a later unpublished version of a live post, a post check, or who reads what: no admin type carries
those fields, and `TestAdminBlogPostRoutesReturnOnlyPublishedFields` plants them and scans every response. A takedown is a mark
on the post (never a status change), is audited with its reason, and is shown to the author with the reason, never the admin.

## 7. Secrets never leak

- Control tokens, Media MCP tokens/secrets, Google client secrets, session signing keys and push keys come from runtime
  secrets.
- No credential in a log line, an error string, a read model, a URL or a commit.
- Error messages describe the failure, not the credential. A refusal reason that interpolates a
  secret is a leak.
- Test fixtures are sanitized: real shapes, fabricated values.

## 8. Failure is visible

A failed, cancelled, timed-out or disconnected run is never shown as completed. A capability that is
not configured is `unsupported`, not silently missing. The UI's job is to tell the truth about the
backend, including when the backend is broken.

## 9. OpenUI is data, not code

Generative UI markup from the model is rendered through a registered component allowlist. Actions
route back through the secured Go API. Model output is never executed, and never reaches a DOM sink
directly.

## 10. Routes that answer without a session: a shared chat, and published blog posts

`GET /api/shared/{token}` (#250) and the public blog reads (`GET /api/public/blog/posts`, `/{slug}` and `/{slug}/assets/{assetId}`, the blog spec's
Contract: published posts only, never a draft) are the only routes that need no sign-in, and `auth.PublicRoutes` is
the only place another may be added. It reads a copy of a chat that its owner chose to share, never the upstream agent backend. The token is 256 random
bits kept only as a hash; the answer is the title, the date and the turns' role and text, with no account, chat or
profile identity and no media. A link dies when the owner stops or replaces it, deletes the chat, or is no longer
approved, and a dead link answers exactly like one that never existed.

## 11. Resolved risk: per-user containers and isolated `media-mcp`

Under the legacy shared backend, media tools could read paths across profile subdirectories (#161).
With 1-Nouride-per-user containers and isolated `tools/media-mcp` enforcing HMAC tenant tokens (`v1.<slug>.<sig>`)
and `os.OpenRoot("/data/<slug>")`, media tools cannot access any other tenant's files or shared credentials.

**The owner accepted this risk on 2026-11-10 for the invited, approved-user group** (decision recorded on #161): the tools stay on, nothing was
changed in the code, and the fix (move those toolsets into the floor, `hermes.DeniedToolsets`, which turns image, vision and video off for everyone)
stays available in the closed PR #202. It needs the other user's file path, which is not guessable by accident, and no exploitation was observed.
Antares therefore MUST NOT be described as secure for mutually untrusted users (constitution, Additional Constraints); revisit this before
anyone not personally approved by the owner can use it, or when Hermes closes the resolver upstream.

