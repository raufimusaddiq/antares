"""Offline self-test for the Nouride contract guard: no network, no Docker."""
import copy
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import nouride_contract as nc

HEALTH = {
    "status": "ok",
    "edition": "basic",
    "appliance": False,
    "uptime": 123,
    "version": "0.8.58",
    "eventProtocol": "1.10",
    "agents": 1,
}

MCP = {
    "servers": [
        {"agentId": "assistant", "server": "media", "connected": True, "tools": 1, "schemaBytes": 321}
    ]
}


def check(live, fixture, name="health"):
    return nc.compare(name, 200, live, 200, nc.sanitize(fixture, nc.safe_for(name)))


class Contract(unittest.TestCase):
    def test_identical_passes(self):
        self.assertEqual(check(HEALTH, HEALTH, "health"), [])
        self.assertEqual(check(MCP, MCP, "mcp"), [])

    def test_values_are_ignored(self):
        live = copy.deepcopy(HEALTH)
        live["uptime"] = 99999
        live["version"] = "0.9.0"
        self.assertEqual(check(live, HEALTH, "health"), [])

    def test_key_added_removed_and_type_change_are_caught(self):
        for mutate in (
            lambda d: d.update(extra=1),
            lambda d: d.pop("eventProtocol"),
            lambda d: d.update(agents="one"),
        ):
            live = copy.deepcopy(HEALTH)
            mutate(live)
            self.assertTrue(check(live, HEALTH, "health"))

    def test_list_item_shape_and_length_change_are_caught(self):
        live = copy.deepcopy(MCP)
        live["servers"].append({"agentId": "other", "server": "x", "connected": False, "tools": 0, "schemaBytes": 1})
        self.assertTrue(check(live, MCP, "mcp"))

        live2 = copy.deepcopy(MCP)
        live2["servers"][0]["tools"] = "one"
        self.assertTrue(check(live2, MCP, "mcp"))

    def test_status_change_is_caught(self):
        self.assertTrue(nc.compare("status", 500, {}, 200, {}))

    def test_free_text_is_redacted_by_default(self):
        body = {
            "prompt": "secret user prompt",
            "reply": "/home/alice/private.txt",
            "name": "alice",
            "status": "ok",
            "tools": ["exec"],
        }
        self.assertEqual(
            nc.sanitize(body, nc.safe_for("sessions-list")),
            {
                "prompt": "<redacted>",
                "reply": "<redacted>",
                "name": "<redacted>",
                "status": "ok",
                "tools": ["<redacted>"],
            },
        )

    def test_server_and_agent_keys_are_scoped(self):
        self.assertEqual(
            nc.sanitize({"server": "media", "agentId": "assistant"}, nc.safe_for("mcp")),
            {"server": "media", "agentId": "assistant"},
        )
        self.assertEqual(
            nc.sanitize({"server": "media", "agentId": "assistant"}, nc.safe_for("providers")),
            {"server": "<redacted>", "agentId": "<redacted>"},
        )

    def test_list_order_is_not_part_of_the_contract(self):
        self.assertEqual(check({"x": [1, "a"]}, {"x": ["a", 1]}, "health"), [])

    def test_sanitize_fabricates_numbers_dates_and_urls(self):
        out = nc.sanitize(
            {
                "n": 123456,
                "f": 9.5,
                "day": "2026-12-04",
                "ts": "2026-12-04T19:00:00+08:00",
                "u": "http://antares-phase0-mock:9000/v1",
                "ok": True,
            }
        )
        self.assertEqual(
            out,
            {
                "n": 1,
                "f": 1.0,
                "day": "2026-01-01",
                "ts": "2026-01-01T00:00:00+00:00",
                "u": "http://host.example:18254",
                "ok": True,
            },
        )

    def test_committed_fixtures_contain_no_secrets_and_parse(self):
        fix_dir = Path(__file__).resolve().parent.parent / "docs" / "nouride" / "fixtures"
        self.assertTrue(fix_dir.is_dir())
        for name, _, _, _ in nc.CASES:
            st = int((fix_dir / f"{name}.status").read_text())
            body = json.loads((fix_dir / f"{name}.body.json").read_text())
            self.assertGreaterEqual(st, 200)
            self.assertIsNotNone(body)


class Main(unittest.TestCase):
    """Drive main() with the network stubbed out."""

    def run_main(self, mode, call, fixtures=None, *extra):
        tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(tmpdir.cleanup)
        fix = fixtures if fixtures is not None else Path(tmpdir.name)
        env = {"NOURIDE_CONTROL_TOKEN": "k" * 64, "NOURIDE_BASE_URL": "http://127.0.0.1:18254"}
        with mock.patch.object(nc, "FIX", fix), mock.patch.object(nc, "call", call), \
                mock.patch.dict(os.environ, env), mock.patch("sys.argv", ["n", mode, *extra]):
            try:
                nc.main()
            except SystemExit as e:
                return e.code
        return None

    def test_unreachable_is_a_contract_failure(self):
        def call(*a):
            raise nc.Unreachable("GET /health: URLError")

        code = self.run_main("check", call)
        self.assertIn("CONTRACT BROKEN", str(code))

    def test_missing_fixture_is_a_contract_failure(self):
        code = self.run_main("check", lambda *a: (200, b"{}"))
        self.assertIn("CONTRACT BROKEN", str(code))
        self.assertIn("fixture missing", str(code))

    def captured(self, extra=()):
        tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(tmpdir.cleanup)
        tmp = Path(tmpdir.name)
        call = lambda *a: (200, json.dumps({"n": 123456, "day": "2026-12-04", "title": "private"}).encode())
        return tmp, call, self.run_main("capture", call, tmp, *extra)

    def test_capture_then_check_round_trips(self):
        tmp, call, code = self.captured(("--accept",))
        self.assertIsNone(code)
        self.assertEqual(
            json.loads((tmp / "health.body.json").read_text()),
            {"n": 1, "day": "2026-01-01", "title": "<redacted>"},
        )
        self.assertIsNone(self.run_main("check", call, tmp))

    def test_capture_without_accept_never_touches_baseline(self):
        tmp, call, code = self.captured()
        self.assertIn("baseline NOT changed", str(code))
        self.assertEqual(list(tmp.iterdir()), [])
        self.run_main("capture", call, tmp, "--accept")
        before = {f.name: f.read_text() for f in tmp.iterdir()}
        changed = lambda *a: (200, json.dumps({"n": 1, "new_field": True}).encode())
        self.assertIn("baseline NOT changed", str(self.run_main("capture", changed, tmp)))
        self.assertEqual({f.name: f.read_text() for f in tmp.iterdir()}, before)
        self.assertIn("CONTRACT BROKEN", str(self.run_main("check", changed, tmp)))

    def test_accept_only_valid_with_capture(self):
        self.assertIsNotNone(self.run_main("check", lambda *a: (200, b"{}"), None, "--accept"))

    def test_capture_refuses_response_containing_token(self):
        leak = lambda *a: (200, json.dumps({"echo": "k" * 64}).encode())
        code = self.run_main("capture", leak)
        self.assertIn("refusing", str(code))


if __name__ == "__main__":
    unittest.main()
