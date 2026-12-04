#!/usr/bin/env python3
"""Capture sanitized Nouride API fixtures, or check the live API against them.

  NOURIDE_BASE_URL=http://127.0.0.1:18254 NOURIDE_CONTROL_TOKEN=... python3 -I scripts/nouride_contract.py capture [--accept]
  NOURIDE_BASE_URL=http://127.0.0.1:18254 NOURIDE_CONTROL_TOKEN=... python3 -I scripts/nouride_contract.py check

The control token is read from the environment (sent via `x-nouride-token`),
never printed or written. Every number and timestamp in a fixture is
fabricated; only shapes are real.

`check` is the API contract test. It fails when a status code differs, a key is
added or removed, a value changes type, or a list changes length or item shape
(order is ignored). Captured strings are deny-by-default redacted (SAFE_KEYS).
An unreachable Nouride daemon is also a failure. Offline self-test:
  python3 -I -m unittest -v scripts/test_nouride_contract.py
"""
import difflib
import json
import os
import re
import shutil
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

FIX = Path(__file__).resolve().parent.parent / "docs" / "nouride" / "fixtures"

# name, method, path, auth ("owner" | "none" | "bad")
CASES = [
    ("health", "GET", "/health", "none"),
    ("setup-state", "GET", "/api/control/setup/state", "none"),
    ("auth-none", "GET", "/api/control/status", "none"),
    ("auth-bad", "GET", "/api/control/status", "bad"),
    ("status", "GET", "/api/control/status", "owner"),
    ("providers", "GET", "/api/control/providers", "owner"),
    ("skills", "GET", "/api/control/skills", "owner"),
    ("mcp", "GET", "/api/control/mcp", "owner"),
    ("mcp-library", "GET", "/api/control/mcp/library", "owner"),
    ("memory-agents", "GET", "/api/control/memory/agents", "owner"),
    ("cron-list", "GET", "/api/control/cron?all=1", "owner"),
    ("sessions-list", "GET", "/api/control/sessions", "owner"),
]

# Deny by default: any string is replaced with "<redacted>" unless its key is
# explicitly allowlisted here for API-defined identifiers and enums.
SAFE_KEYS = frozenset(
    "status ok kind transport edition version eventProtocol phase outcome error answered paused enabled".split()
)
SAFE_BY_CASE = {
    "health": frozenset({"status", "version", "eventProtocol", "edition"}),
    "setup-state": frozenset({"label"}),
    "status": frozenset({"id", "platform", "status", "provider", "model", "name", "displayName"}),
    "providers": frozenset({"name", "kind"}),
    "skills": frozenset({"name", "scope", "requires", "missing", "needsTools"}),
    "mcp": frozenset({"agentId", "server", "connected"}),
    "mcp-library": frozenset({"name", "transport"}),
    "memory-agents": frozenset({"id"}),
    "cron-list": frozenset({"timezone", "agentId", "session", "kind", "every", "mode"}),
    "sessions-list": frozenset({"agentId", "gatewayId", "sessionType", "status", "kind"}),
    "auth-none": frozenset({"error"}),
    "auth-bad": frozenset({"error"}),
}
TS = re.compile(r"^\d{4}-\d\d-\d\d(T\d\d:\d\d:\d\d)?")


class Unreachable(Exception):
    pass


def call(base, key, method, path, auth):
    headers = {}
    if auth == "owner":
        headers["x-nouride-token"] = key
    elif auth == "bad":
        headers["x-nouride-token"] = "0" * 64
    req = urllib.request.Request(base + path, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except (urllib.error.URLError, OSError) as e:
        raise Unreachable("%s %s: %s" % (method, path, type(e).__name__))


def sanitize(v, safe=frozenset(), key=None):
    """Keep shape, fabricate values: numbers -> 1/1.0, timestamps and URLs -> constants,
    and every string whose key is not in `safe` -> "<redacted>" (deny by default)."""
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, int):
        return 1
    if isinstance(v, float):
        return 1.0
    if isinstance(v, str):
        if TS.match(v):
            return "2026-01-01T00:00:00+00:00" if "T" in v else "2026-01-01"
        if v.startswith("http://") or v.startswith("https://"):
            return "http://host.example:18254"
        return v if key in safe else "<redacted>"
    if isinstance(v, list):
        return [sanitize(x, safe, key) for x in v]
    return {k: sanitize(x, safe, k) for k, x in v.items()}


def safe_for(name):
    return SAFE_KEYS | SAFE_BY_CASE.get(name, frozenset())


def shape(v):
    if isinstance(v, bool):
        return "bool"
    if v is None:
        return "null"
    if isinstance(v, int):
        return "int"
    if isinstance(v, float):
        return "float"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return sorted((shape(x) for x in v), key=json.dumps)
    return {k: shape(x) for k, x in sorted(v.items())}


def compare(name, status, data, want_status, want):
    """Return a list of contract violations for one case (empty when it holds)."""
    if status != want_status:
        return ["%s: status %d, fixture %d" % (name, status, want_status)]
    if shape(sanitize(data, safe_for(name))) != shape(want):
        return ["%s: response shape differs from fixture" % name]
    return []


def parse(body):
    try:
        return json.loads(body)
    except ValueError:
        return body.decode("utf-8", "replace")


def write_fixtures(directory, name, status, data):
    directory.mkdir(parents=True, exist_ok=True)
    (directory / (name + ".status")).write_text("%d\n" % status)
    (directory / (name + ".body.json")).write_text(json.dumps(data, indent=2) + "\n")


def diff_fixtures(scratch):
    """Unified diff of freshly captured fixtures against the committed baseline ('' when equal)."""
    out = []
    for f in sorted(scratch.iterdir()):
        old = FIX / f.name
        before = old.read_text().splitlines(True) if old.exists() else []
        out.extend(
            difflib.unified_diff(
                before,
                f.read_text().splitlines(True),
                "baseline/" + f.name,
                "captured/" + f.name,
            )
        )
    return "".join(out)


def main():
    args = sys.argv[1:]
    accept = "--accept" in args
    args = [a for a in args if a != "--accept"]
    mode = args[0] if args else ""
    base = os.environ.get("NOURIDE_BASE_URL", "http://127.0.0.1:18254").rstrip("/")
    key = os.environ.get("NOURIDE_CONTROL_TOKEN", "")
    if mode not in ("capture", "check") or not key or (accept and mode != "capture"):
        sys.exit(__doc__)
    bad = []
    scratch = Path(tempfile.mkdtemp(prefix="nouride-capture-"))
    try:
        for name, method, path, auth in CASES:
            try:
                status, body = call(base, key, method, path, auth)
            except Unreachable as e:
                sys.exit("CONTRACT BROKEN: Nouride unreachable: %s" % e)
            data = parse(body)
            if key in json.dumps(data):
                sys.exit("refusing: response contains the control token (%s)" % name)
            if mode == "capture":
                write_fixtures(scratch, name, status, sanitize(data, safe_for(name)))
                continue
            try:
                want_status = int((FIX / (name + ".status")).read_text())
                want = json.loads((FIX / (name + ".body.json")).read_text())
            except (OSError, ValueError) as e:
                bad.append("%s: fixture missing or unreadable (%s)" % (name, type(e).__name__))
                continue
            problems = compare(name, status, data, want_status, want)
            bad.extend(problems)
            if not problems:
                print("ok", name)
        if bad:
            sys.exit("CONTRACT BROKEN:\n  " + "\n  ".join(bad))
        if mode == "capture":
            changes = diff_fixtures(scratch)
            if not changes:
                print("captured fixtures are identical to the baseline")
            elif accept:
                FIX.mkdir(parents=True, exist_ok=True)
                for f in scratch.iterdir():
                    (FIX / f.name).write_text(f.read_text())
                print(changes)
                print("baseline REPLACED (--accept). Review the diff above before committing.")
            else:
                print(changes)
                sys.exit(
                    "baseline NOT changed. If this API change is intended, review the diff and re-run "
                    "capture with --accept."
                )
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == "__main__":
    main()
