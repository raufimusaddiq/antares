import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { check } from "./validate";
// @ts-expect-error -- a plain .mjs build script, no type declarations
import { ANTARES_RULES, DROPPED_RULES, IMAGE_RULES, UPSTREAM_FIXES, examples, fixUpstreamLines, generate, library, target } from "../../scripts/openui-prompt.mjs";

describe("the Visualize instruction", () => {
  it("is exactly OpenUI's chat prompt for the pinned library (run node web/scripts/openui-prompt.mjs after an upgrade)", () => {
    // Normalize CRLF: a Windows checkout (core.autocrlf) must not change what this test reads.
    expect(readFileSync(target, "utf8").replace(/\r\n/g, "\n")).toBe(generate());
  }, 60_000); // loads the whole component library

  it("keeps images and uses the library's own image rules", () => {
    expect(library.components.Image).toBeDefined();
    const prompt = generate();
    expect(prompt).not.toContain("Never show images");
    for (const rule of IMAGE_RULES) expect(prompt).toContain(rule);
    expect(prompt).toContain("Addresses (images, links, APIs) must come from the user or a tool result");
    expect(prompt).not.toMatch(/picsum\.photos/i);
    expect(prompt).not.toMatch(/inline mode/i);
    expect(prompt).toContain("An OpenUI reply is only the program:");
  });

  it("does not invite plausible data, dropped library rules or writes", () => {
    const prompt = generate();
    expect(prompt).not.toMatch(/plausible|realistic|mutation/i);
    expect(prompt).not.toMatch(/Interactive Filters|@Set\(|@Reset\(|e\.g\. 30/);
    for (const rule of DROPPED_RULES) expect(prompt).not.toContain(rule);
  });

  it("explains the single public_json Query natively and pins values and images to real sources", () => {
    const prompt = generate();
    expect(prompt).toContain("## Query — Live Data Fetching");
    expect(prompt).toContain("- public_json(url: string)");
    expect(prompt).not.toContain("other_tool");
    expect(prompt).toContain("public_json is the only Query tool");
    expect(prompt).toContain("optional refreshSeconds is 60 or more");
    expect(prompt).toContain("Live data paths: for {regions:[{region,q1}]} write d.regions.region and d.regions.q1 (a field of every row), never d.q1; for a top-level array write d.region.");
    expect(prompt).toContain('8. String concatenation: `"text" + var + "more"`');
    expect(prompt).not.toContain('"text" + $var');
    expect(prompt).toContain("Addresses (images, links, APIs) must come from the user or a tool result");
    expect(prompt).toContain("never build or guess one, even of a well-known public API or picture service");
    expect(prompt).toContain("say so in one plain sentence and ask for it (no form)");
    expect(prompt).toContain("Never write, update, delete or change state on the server");
  });

  it("states media provenance and chart-share rules without growing the instruction", () => {
    const prompt = generate();
    expect(prompt).toContain("put MEDIA:<exact path a tool returned in this conversation> in TextContent only then; never claim a picture otherwise.");
    expect(prompt).toContain("RadialChart, PieChart and SingleStackedBarChart show shares of one whole only; for independent percentages use HorizontalBarChart or MetricIndicator.");
    expect(readFileSync(target, "utf8").length).toBeLessThanOrEqual(40_000);
  });

  it("states live-value, data-shape, table, privacy and language rules", () => {
    const prompt = generate();
    expect(prompt).toContain("defaults are null or empty lists, never example values");
    expect(prompt).toContain("test for null first");
    expect(prompt).toContain("no text about defaults, placeholders, loading or refreshing");
    expect(prompt).toContain("offers Retry on failure and Load data before an unapproved address; no refresh button.");
    expect(prompt).toContain("a list of rows is data.field");
    expect(prompt).toContain("A series with a missing value, or only two points, is a table and not a chart.");
    expect(prompt).toContain("ask for them first in one or two plain sentences instead of assuming numbers");
    expect(prompt).toContain("never add a period, year, status or cause not given");
    expect(prompt).toContain("Reply in the user's language.");
  });

  it("matches what the app actually does and leaves no contradictory upstream line", () => {
    const prompt = generate();
    expect(prompt).not.toMatch(/Every response is a single Card|automatically send their label|Send a message to the assistant|sends text as user message|sends text to the LLM|Returns defaults instantly|rendered immediately before fetch resolves|defaults resolve immediately|may reference \$bindings|Manual refresh:|Refresh all queries:|@Run|the app has one|two-way binding|\$variable declarations/i);
    expect(prompt).not.toContain('Button("Refresh"');
    expect(prompt).toContain("An OpenUI reply is one Card(children)");
    expect(prompt).toContain("Fetch live data with the one public_json tool.");
    expect(prompt).toContain('metrics = Query("public_json", {url: "<literal https address>"}, defaults, refreshSeconds?)');
    expect(prompt).toContain('Second arg: {url: "<literal https address>"} — no variables or bindings');
    expect(prompt).toContain("Third arg: defaults; fields show — until live data arrives");
    expect(prompt).toContain("- First arg: tool name (only public_json)");
    expect(prompt).toContain("Buttons without an action act like @ToAssistant(label).");
    expect(prompt).toContain("@ToAssistant(message: string, context?: any) — Adds a follow-up message to the message box; optional context is hidden data");
    expect(prompt).toContain("Buttons, FollowUpItems, ListItems with @ToAssistant and form submits only add text to the message box as a draft; nothing is sent until the reader sends it.");
    expect(prompt).toContain('Put a space before [n] source markers: "claim [1]", not "claim[1]".');
    expect(prompt).toContain("the app shows its own status, refreshes automatically, and offers Retry on failure and Load data before an unapproved address; no refresh button.");
    expect(readFileSync(target, "utf8").length).toBeLessThanOrEqual(39_985);
  });

  it("fails loudly when an upstream line it corrects changes", () => {
    expect(UPSTREAM_FIXES.length).toBeGreaterThan(0);
    expect(() => fixUpstreamLines("")).toThrow(/expected upstream line/);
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
    for (const rule of ANTARES_RULES) expect(prompt.split(rule).length - 1, rule).toBe(1);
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
