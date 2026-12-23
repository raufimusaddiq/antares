import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { canonicalHttps } from "./reply";

// The same table is read by internal/publicnet/publicnet_test.go: client and server rules must agree.
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), "../internal/publicnet/testdata/https_addresses.json"), "utf8"),
) as { cases: Array<{ url: string; fetch: boolean; canonical: string | null }> };

describe("canonicalHttps (shared with publicnet.FetchURL)", () => {
  it.each(fixture.cases)("$url", ({ url, fetch, canonical }) => {
    expect(canonicalHttps(url)).toBe(canonical);
    expect(canonicalHttps(url) !== null).toBe(fetch);
  });

  it("rejects dangerous schemes in mixed case, with whitespace or control characters, or as entities", () => {
    const bad = [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "DATA:text/html,x",
      "vbscript:msgbox(1)",
      "VBScript:msgbox(1)",
      "file:///etc/passwd",
      "File:///etc/passwd",
      "javascript&#58;alert(1)",
      "&#106;avascript:alert(1)",
    ];
    for (const url of bad) expect(canonicalHttps(url), url).toBeNull();
  });
});
