import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { check } from "./validate";
// @ts-expect-error -- a plain .mjs build script, no type declarations
import { ANTARES_RULES, DROPPED_RULES, IMAGE_RULES, examples, generate, library, shortLibrary, target } from "../../scripts/openui-prompt.mjs";

const variants = ["full", "short"] as const;

describe("the Visualize instruction", () => {
  it("is exactly OpenUI's chat prompt for the pinned library (run node web/scripts/openui-prompt.mjs after an upgrade)", () => {
    // Normalize CRLF: a Windows checkout (core.autocrlf) must not change what this test reads.
    expect(readFileSync(target, "utf8").replace(/\r\n/g, "\n")).toBe(generate());
    expect(generate("full")).toBe(generate());
  }, 60_000); // loads the whole component library

  it("keeps images in both variants and uses the library's own image rules", () => {
    expect(library.components.Image).toBeDefined();
    expect(shortLibrary.components.Image).toBeDefined();
    expect(shortLibrary.components.Form).toBeUndefined();
    for (const variant of variants) {
      const prompt = generate(variant);
      expect(prompt).not.toContain("Never show images");
      for (const rule of IMAGE_RULES) expect(prompt, variant).toContain(rule);
      expect(prompt, variant).toContain("An image address may come only from the user or a tool result.");
      expect(prompt, variant).not.toMatch(/picsum\.photos/i);
      expect(prompt, variant).not.toMatch(/inline mode/i);
      expect(prompt, variant).toContain("An OpenUI reply is only the program:");
    }
  });

  it("does not invite plausible data, dropped library rules or writes", () => {
    for (const variant of variants) {
      const prompt = generate(variant);
      expect(prompt, variant).not.toMatch(/plausible|realistic|mutation/i);
      expect(prompt, variant).not.toMatch(/Interactive Filters|@Set\(|@Reset\(|e\.g\. 30/);
      for (const rule of DROPPED_RULES) expect(prompt, variant).not.toContain(rule);
    }
  });

  it("explains the single public_json Query natively and pins values and images to real sources", () => {
    for (const variant of variants) {
      const prompt = generate(variant);
      expect(prompt, variant).toContain("## Query — Live Data Fetching");
      expect(prompt, variant).toContain("- public_json(url: string)");
      expect(prompt, variant).not.toContain("other_tool");
      expect(prompt, variant).toContain("public_json is the only Query tool");
      expect(prompt, variant).toContain("optional refreshSeconds is 60 or more");
      expect(prompt, variant).toContain("Never invent an address.");
      expect(prompt, variant).toContain("Never write, update, delete or change state on the server");
    }
  });

  it("adds the common-mistake lines once without duplicating a library rule", () => {
    const prompt = generate();
    const lines = [
      "IconText's first argument is an Icon(...), not a string.",
      'BarChart variant is "grouped" or "stacked"; "linear" is for lines.',
      'Text needs variant and value: Text("text", "...").',
      "Table takes the Col items directly: Table([col1, col2]).",
      "Comparing the same facts for 2 or more things is a Table.",
      "Put code in CodeBlock when it is inside a card.",
    ];
    for (const line of lines) {
      expect(prompt.split(line).length - 1, line).toBe(1);
      expect(ANTARES_RULES).toContain(line);
    }
    expect(new Set(ANTARES_RULES).size).toBe(ANTARES_RULES.length);
  });

  it("short drops rules about left-out components while full keeps them", () => {
    const formRule = "Every Form MUST have EXACTLY ONE submit Button";
    expect(generate("full")).toContain(formRule);
    expect(generate("short")).not.toContain(formRule);
    expect(generate("short")).not.toBe(generate("full"));
  });

  it("has four valid OpenUI examples with zero parser errors (Table, chart, OverviewCardBlock with Icon, Steps)", () => {
    expect(examples.length).toBe(4);
    const all = examples.join("\n\n");
    for (const needed of ["= Table(", "= LineChart(", "= OverviewCardBlock(", "= Icon(", "= Steps("]) expect(all).toContain(needed);
    for (const example of examples) {
      expect(check(example)).toEqual({ ok: true });
    }
  });
});
