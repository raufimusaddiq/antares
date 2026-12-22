import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { check } from "./validate";
// @ts-expect-error -- a plain .mjs build script, no type declarations
import { DROPPED_RULES, examples, generate, library, target } from "../../scripts/openui-prompt.mjs";

describe("the Visualize instruction", () => {
  it("is exactly OpenUI's chat prompt for the pinned library (run node web/scripts/openui-prompt.mjs after an upgrade)", () => {
    // Normalize CRLF: a Windows checkout (core.autocrlf) must not change what this test reads.
    expect(readFileSync(target, "utf8").replace(/\r\n/g, "\n")).toBe(generate());
  }, 60_000); // loads the whole component library

  it("does not invite plausible data or keep dropped library rules", () => {
    const prompt = generate();
    expect(prompt).not.toMatch(/plausible|realistic/i);
    for (const rule of DROPPED_RULES) expect(prompt).not.toContain(rule);
    expect(library.components.Image).toBeUndefined();
  });

  it("has valid OpenUI examples with zero parser errors", () => {
    expect(examples.length).toBeGreaterThanOrEqual(2);
    expect(examples.length).toBeLessThanOrEqual(3);
    for (const example of examples) {
      expect(check(example)).toEqual({ ok: true });
    }
  });
});
