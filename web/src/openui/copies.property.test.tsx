// @vitest-environment jsdom
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { answerMarkdown, projectAnswer } from "../readable";
import { blockToMarkdown, blockToTable, blocksToMarkdown, type Block } from "../shareBlocks";
import { renderShareImage } from "../shareImage";
import { formatNumber } from "../format";
import { PrintTable } from "../ExportChat";
import { Markdown } from "../Markdown";
import { splitMedia } from "../mediaTags";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { splitSegments } from "./segments";
import { generateCases } from "./unknownGen";

// Every reply the app can show, checked against the three readable forms it can be given in: Copy and the Markdown
// download, the printed (PDF) copy, and the words drawn on the share picture. The one rule is the owner's: whatever the
// chat shows, the copies say too. The whole exemption list, and nothing else, is interface chrome:
// - action buttons and the pager inside them, list/follow-up action labels and the "Related Queries" heading;
// - form control placeholders and slider control values (the form's authored label is kept);
// - derived chart percentages ("55.0%" in a pie/radial/stacked legend) and the "X-Axis:"/"Y-Axis:" prefix around an axis
//   name (the name itself is checked, as is every chart label, series name and value);
// - query loading gates, media Load controls, the raw Source note and the screen-reader-only chart table;
// - the Markdown code block's fallback language label "text" (an authored language is kept).
// Brace-enclosed markdown links are compared by their visible label; the URL is still in the Markdown file.

const EVAL_DIR = "/home/ubuntu/.local/share/opencode/files/docs/openui-audit-20261222/eval";

type Case = { label: string; program: string };

function gallery(): Case[] {
  const rows = JSON.parse(gunzipSync(readFileSync("src/openui/gallery.fixture.json.gz")).toString("utf8")) as { component: string; kind: string; program: string }[];
  return rows.map((row, i) => ({ label: "gallery " + i + " " + row.component + " " + row.kind, program: row.program }));
}

function corpus(): Case[] {
  const rows = JSON.parse(gunzipSync(readFileSync("src/openui/corpus.fixture.json.gz")).toString("utf8")) as string[];
  return rows.map((program, i) => ({ label: "corpus " + i, program }));
}

/** The saved evaluation replies, when the audit's directory is on this machine; absent in CI. */
function evaluated(): Case[] {
  if (!existsSync(EVAL_DIR)) return [];
  return readdirSync(EVAL_DIR)
    .filter((name) => /^ok-.+\.json$/.test(name))
    .sort()
    .flatMap((name) => {
      const rows = JSON.parse(readFileSync(join(EVAL_DIR, name), "utf8")) as { text?: unknown }[];
      return rows.flatMap((row, i) => (typeof row.text === "string" && row.text.trim() ? [{ label: name + " " + i, program: row.text }] : []));
    });
}

/** Generated replies from the one generator (seeded, deterministic): the first case of every family and expression
 *  tag — the generator's whole variety — with complete data written in, plus every forty-eighth live-query program. */
function generated(): Case[] {
  const all = generateCases();
  const seen = new Set<string>();
  const tags = new Set<string>();
  const out: Case[] = [];
  const add = (label: string, program: string) => {
    if (seen.has(program)) return;
    seen.add(program);
    out.push({ label, program });
  };
  for (const c of all) {
    const tag = c.family + ":" + c.tag;
    if (tags.has(tag)) continue;
    tags.add(tag);
    add("generated " + c.seed + "/" + c.index + " " + tag + " data", c.literalSource);
  }
  const live = new Set<string>();
  for (const [i, c] of all.entries()) {
    if (i % 48 !== 0 || live.has(c.source)) continue;
    live.add(c.source);
    add("generated " + c.seed + "/" + c.index + " live", c.source);
  }
  return out;
}

// Only interface chrome is skipped; authored labels in buttons (tabs, accordions, sections, chips, option cards) and
// every authored percentage are read as reply text.
const CHROME = [
  ".sr", // the screen-reader-only chart table; chartText checks the chart's labels, series, axes and values
  "svg text[class$='-y-tick']", // a chart's auto-scaled value axis (0, 2, 4 …); every plotted value is checked instead
  "[aria-hidden='true']",
  ".ou-note", // raw source reveal and partial-reply notes
  ".ou-media-gate", // a picture's Load control and host until it is loaded
  ".ou-query-states, .ou-query-state, .ou-query-fetched", // query loading gates
  ".openui-follow-up-block", // follow-up actions and their heading
  ".openui-list-item-action", // a list row's action
  ".openui-button-base, .codehead button", // action buttons, including a chart legend's Show more and Copy
  ".openui-slider-wrapper, .openui-slider-block__controls", // slider handle and value (the authored label stays)
  ".openui-select-trigger:not(.openui-editable-table-select-trigger)", // form select placeholder/value (editable cells are data)
  ".openui-date-picker-renderer-floating-input-container", // date picker placeholder
  ".openui-chart-legend-item-percentage, .openui-stacked-legend__item-value", // derived chart percentages
  "input, textarea, select, option, dialog",
].join(", ");

/** Text the chat shows: the reply's own words, without interface chrome. */
function visibleText(root: Element): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node): number {
      const parent = (node.parentElement ?? null) as Element | null;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(CHROME)) return NodeFilter.FILTER_REJECT;
      if (parent.classList.contains("openui-chart-legend-axis-label")) return NodeFilter.FILTER_REJECT;
      // A table's pager count ("1 / 5") is chrome: the copies carry every row, not a page position.
      if (parent.tagName === "SPAN" && !parent.className && /^\d+ \/ \d+$/.test((parent.textContent ?? "").trim())) return NodeFilter.FILTER_REJECT;
      if (parent.closest(".codehead") && (node.textContent ?? "").trim() === "text") return NodeFilter.FILTER_REJECT;
      return (node.textContent ?? "").trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) out.push((n.textContent ?? "").trim());
  return out;
}

/** The chart's own data, as the requirement lists it: labels, series names, axis labels and every value. */
function chartText(blocks: Block[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === "table") out.push(...(b.caption ? b.caption.split(" — ") : []), ...b.head, ...b.rows.flat());
    else if (b.kind === "bars") out.push(b.unit, b.category ?? "", ...b.series, ...b.bars.flatMap(([label, values]) => [label, ...values.map((v) => formatNumber(v))]));
  }
  return out;
}

/** One comparable form: case-folded, without markup, and without the separators a grouped number carries. */
function norm(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\p{S}\p{P}\s]+/gu, "");
}

/** Markdown whose links read as their visible label (a URL autolinked to itself stays one URL, not two). */
function unwrapLinks(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}

/** The tokens a reply must carry everywhere: at least one letter or digit. A token cut short with an ellipsis
 *  in the chat keeps only the part that was shown. */
function tokens(lines: string[]): string[] {
  return [...new Set(lines)]
    .map((t) => t.replace(/\s+/g, " ").replace(/…$/, "").trim())
    .filter((t) => /[\p{L}\p{N}]/u.test(t));
}

function renderReply(text: string) {
  const segments = splitSegments(splitMedia(text).text);
  return render(
    <ReplyContext.Provider value={{ reply: null, trusted: [], live: true }}>
      {segments.map((s, i) => (s.kind === "md" ? <Markdown key={i} text={s.text} /> : <RichBlock key={i} source={s.source} />))}
    </ReplyContext.Provider>,
  );
}

/** The text of a rendered print turn, with the implicit numbers and bullets of its lists written in. */
function printText(el: Element): string {
  const walk = (node: Element): string => {
    if (node.tagName === "OL" || node.tagName === "UL") {
      return [...node.children].map((item, i) => (node.tagName === "OL" ? `${i + 1}. ` : "- ") + walk(item)).join("\n");
    }
    return [...node.childNodes].map((child) => (child.nodeType === 3 ? child.textContent ?? "" : walk(child as Element))).join("");
  };
  return walk(el);
}

const stubCanvasContext = () => {
  HTMLCanvasElement.prototype.getContext = ((() => ({ measureText: (t: string) => ({ width: String(t).length * 7 }) })) as unknown) as typeof HTMLCanvasElement.prototype.getContext;
};

function fakeCanvas() {
  vi.stubGlobal("Path2D", class { constructor(_d?: string) {} });
  const calls: string[] = [];
  let font = "10px sans-serif";
  const size = () => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 16);
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(["png"], { type: "image/png" })),
  };
  const noop = () => {};
  const ctx: Record<string, unknown> = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "canvas") return canvas;
        if (prop === "measureText") return (text: string) => ({ width: String(text).length * size() * 0.58 });
        if (prop === "fillText") return (text: string) => { if (canvas.width === 1080) calls.push(String(text)); };
        if (prop === "createLinearGradient") return () => ({ addColorStop: noop });
        if (prop === "font") return font;
        return noop;
      },
      set(_t, prop, value) {
        if (prop === "font") font = String(value);
        return true;
      },
    },
  );
  const original = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    if (String(tag).toLowerCase() === "canvas") return canvas as unknown as HTMLCanvasElement;
    return original(tag, options);
  }) as typeof document.createElement);
  return calls;
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
  Element.prototype.scrollTo = () => {};
  stubCanvasContext();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: {}, fetchedAt: "2026-12-22T10:00:00Z" }), { status: 200, headers: { "Content-Type": "application/json" } })));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("every visible value reaches the copies, the print and the picture", () => {
  it("carries each replied value into Copy/Markdown, the print tree and the share picture", async () => {
    // Every source's program is kept; a program that appears twice (the gallery programs are also in the corpus,
    // and saved evaluation sets repeat) is rendered and checked once, with all its labels named on a failure.
    const byProgram = new Map<string, string[]>();
    for (const c of [...gallery(), ...corpus(), ...generated(), ...evaluated()]) {
      const labels = byProgram.get(c.program) ?? [];
      if (!labels.includes(c.label)) labels.push(c.label);
      byProgram.set(c.program, labels);
    }
    const cases: Case[] = [...byProgram.entries()].map(([program, labels]) => ({
      label: labels[0] + (labels.length > 1 ? " (+" + (labels.length - 1) + ")" : ""),
      program,
    }));
    expect(cases.length).toBeGreaterThan(500);

    const failures: string[] = [];
    const perCase: { label: string; program: string; lines: string[]; blocks: Block[] }[] = [];
    for (const c of cases) {
      const view = renderReply(c.program);
      await act(async () => {});
      const lines = visibleText(view.container);
      cleanup();
      const blocks = await projectAnswer(c.program);
      perCase.push({ label: c.label, program: c.program, lines: [...lines, ...chartText(blocks)], blocks });
    }

    // Copy and the Markdown download for each reply.
    for (const c of perCase) {
      const hasOpenUi = splitSegments(splitMedia(c.program).text).some((s) => s.kind === "openui");
      const markdown = norm(unwrapLinks(hasOpenUi ? blocksToMarkdown(c.blocks) : await answerMarkdown(c.program)));
      for (const token of tokens(c.lines)) {
        const n = norm(token);
        if (n && !markdown.includes(n)) failures.push(c.label + ": Markdown lacks " + JSON.stringify(token));
      }
    }

    // The printed copy: the same blocks, rendered by the print tree's own PrintTable and Markdown, a batch at a time.
    const printTurns: string[] = [];
    for (let start = 0; start < perCase.length; start += 250) {
      const batch = perCase.slice(start, start + 250);
      const view = render(
        <div className="print-root">
          {batch.map((c, i) => (
            <section key={i} className="print-turn assistant">
              {c.blocks.map((b, j) => {
                const table = blockToTable(b);
                return table ? <PrintTable key={j} head={table.head} rows={table.rows} caption={table.caption} /> : <Markdown key={j} text={blockToMarkdown(b)} />;
              })}
            </section>
          ))}
        </div>,
      );
      const printed = [...view.container.querySelectorAll(".print-turn.assistant")].map((turn) => norm(printText(turn)));
      expect(printed).toHaveLength(batch.length);
      printTurns.push(...printed);
      cleanup();
    }
    expect(printTurns).toHaveLength(cases.length);
    perCase.forEach((c, i) => {
      for (const token of tokens(c.lines)) {
        const n = norm(token);
        if (n && !printTurns[i].includes(n)) failures.push(c.label + ": print lacks " + JSON.stringify(token));
      }
    });

    // The share picture, drawn from the same reply.
    for (const c of perCase) {
      const calls = fakeCanvas();
      const drawn = await renderShareImage("Show reply", c.program, new Date("2026-12-22T00:00:00Z"));
      expect(drawn, c.label).not.toBeNull();
      if (!drawn) continue;
      expect(drawn.cut, c.label + " shortens its picture instead of drawing every value").toBe(false);
      const pictured = norm(calls.join("\n"));
      for (const token of tokens(c.lines)) {
        const n = norm(token);
        if (n && !pictured.includes(n)) failures.push(c.label + ": picture lacks " + JSON.stringify(token));
      }
      vi.restoreAllMocks();
      stubCanvasContext();
    }

    expect(failures).toEqual([]);
  }, 3_600_000);

  it("reads authored labels and percentages as reply text, and skips only chrome", async () => {
    const programs = [
      'root = Card([t])\nt = Tabs([a, b])\na = TabItem("a", "Overview 42", [TextContent("A")])\nb = TabItem("b", "Costs", [TextContent("B")])',
      'root = Card([a])\na = Accordion([x])\nx = AccordionItem("x", "How does it expire?", [TextContent("Soon")])',
      'root = Card([c])\nc = Chips("tools", "single", [ChipItem("f", "Figma")])',
      'root = Card([t])\nt = Table([Col("Share", ["50%", "25%"])])',
      'root = Card([p])\np = PieChart(["A", "B"], [45, 55])',
      'root = Card([f])\nf = Form("x", Buttons([Button("Go", @ToAssistant("Go"))]), [FormControl("Plan", Select("plan", [SelectItem("a", "A")], "Select an option"))])',
    ];
    const seen: string[][] = [];
    for (const program of programs) {
      const view = renderReply(program);
      await act(async () => {});
      seen.push(visibleText(view.container));
      cleanup();
    }
    const all = seen.flat();
    for (const authored of ["Overview 42", "Costs", "How does it expire?", "Figma", "50%", "25%"]) expect(all).toContain(authored);
    for (const chrome of ["45.0", "%", "Select an option", "Go"]) expect(all).not.toContain(chrome);
  });
});
