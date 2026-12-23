// @vitest-environment jsdom
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { answerMarkdown, needsProjection, projectAnswer } from "../readable";
import { blockToMarkdown, blockToTable, type Block } from "../shareBlocks";
import { renderShareImage } from "../shareImage";
import { formatNumber } from "../format";
import { ExportChat, PrintList, PrintTable } from "../ExportChat";

const getMessagesMock = vi.hoisted(() => vi.fn());
vi.mock("../chatApi", async (orig) => ({ ...(await orig<typeof import("../chatApi")>()), getMessages: (...args: unknown[]) => getMessagesMock(...args) }));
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

/** Markdown text cases the saved replies lack: split lists, mixed nesting, ticks, quoted code and lists, table links
 *  and `2*3*4`-style text. */
function extras(): Case[] {
  const markdown = (text: string) => `root = Card([x])\nx = MarkDownRenderer(${JSON.stringify(text)})`;
  return [
    { label: "extra split numbered lists", program: markdown("1. Open the panel\n\n```sh\nrun-one\n```\n\n2. Copy the key\n\n```sh\nrun-two\n```\n\n3. Restart it") },
    { label: "extra nested mixed lists", program: markdown("1. Prepare\n   - water\n   - flour\n2. Bake\n\nThen:\n\n- Phase A\n  1. first\n  2. second") },
    { label: "extra task ticks", program: markdown("- [x] Paid rent\n- [ ] Paid water") },
    { label: "extra quoted lists and code", program: markdown("> Run this:\n>\n> ```sh\n> restart-server\n> ```\n>\n> - alpha\n> - [x] done\n> - [ ] open") },
    { label: "extra markdown table link and product", program: `root = Card([x])\nx = TextContent(${JSON.stringify("| Doc | Rule |\n|---|---|\n| [Guide](https://docs.example.org/g) | 2*3*4 |")})` },
    { label: "extra table signed numbers and product", program: 'root = Card([t])\nt = Table([Col("Value",[-12,12,1.5,15]),Col("Rule",["2*3*4","*.log","*.tmp","-2.5"])])' },
  ];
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
    if (b.kind === "table") out.push(...(b.caption ? b.caption.split(" — ") : []), ...(b.displayHead ?? b.head), ...(b.displayRows ?? b.rows).flat());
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

/** Numbers as written, keeping sign, decimal value, percent and product structure. `6000000` and `6.000.000`,
 *  and `1.234,5` and `1234.5`, are the same number; `-12` is not `12`, `1.5%` is not `15`, and `2*3*4` is not `234`. */
function numberValue(raw: string): string {
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(raw)) return raw.replace(/[.,]/g, "");
  const groupedDecimal = /^(\d{1,3}(?:[.,]\d{3})+)[.,](\d+)$/.exec(raw);
  if (groupedDecimal) return groupedDecimal[1].replace(/[.,]/g, "") + "." + groupedDecimal[2];
  return raw.replace(",", ".");
}

const NUM = /(?<![\p{L}\p{N}:/._-])([-−+]?)(\d+(?:[.,]\d+)*)((?:\s*[*×]\s*[-−+]?\d+(?:[.,]\d+)*)*)(\s*%)?(?![\p{L}\p{N}])/gu;

/** Every standalone number or product in the text, canonicalised so signs, values, percentages and asterisks count. */
function numbersOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.normalize("NFKC").matchAll(NUM)) {
    const sign = m[1] === "−" ? "-" : m[1];
    const first = numberValue(m[2]);
    const rest = m[3].replace(/\s+/g, "").replace(/×/g, "*");
    out.push(sign + first + rest + (m[4] ? "%" : ""));
  }
  return out;
}

/** Whether every number the chat shows is in the copy with the same sign, value, percent and product signs. */
function hasNumbers(copy: string, expected: string[]): boolean {
  const got = new Set(numbersOf(copy));
  return expected.every((n) => got.has(n));
}

type Marker = { depth: number; kind: "ul" | "ol"; number?: number; tick?: "x" | " " };

function markerKey(m: Marker, withDepth = true): string {
  return (withDepth ? m.depth + ":" : "") + m.kind + (m.number === undefined ? "" : ":" + m.number) + (m.tick === undefined ? "" : ":[" + m.tick + "]");
}

/** Every marker the chat shows appears in order in the copy; a copy may also hold content from a hidden tab. */
function hasMarkers(got: Marker[], expected: Marker[]): boolean {
  let from = 0;
  for (const marker of expected) {
    const key = markerKey(marker);
    const at = got.findIndex((m, i) => i >= from && markerKey(m) === key);
    if (at < 0) return false;
    from = at + 1;
  }
  return true;
}

/** List markers read from rendered DOM (chat or print), with nesting depth, numbers and ticks. */
function domMarkers(root: Element, includeQuoted = true): Marker[] {
  const out: Marker[] = [];
  for (const el of [...root.querySelectorAll("li, .openui-list-item-indicator-number, .openui-step-number-inner")]) {
    if (el.closest(CHROME)) continue;
    if (el.closest(".ou-gallery-captions")) continue;
    if (!includeQuoted && el.closest("blockquote")) continue;
    if (el.tagName !== "LI") {
      const number = Number((el.textContent ?? "").trim());
      if (Number.isInteger(number) && number > 0) out.push({ depth: 0, kind: "ol", number });
      continue;
    }
    const li = el;
    const list = li.parentElement;
    if (!list || (list.tagName !== "UL" && list.tagName !== "OL")) continue;
    let depth = 0;
    for (let el = list.parentElement; el && root.contains(el); el = el.parentElement) {
      if (el.tagName === "UL" || el.tagName === "OL") depth++;
    }
    const kind = list.tagName === "OL" ? "ol" : "ul";
    const number = kind === "ol" ? Number(list.getAttribute("start") ?? 1) + [...list.children].filter((c) => c.tagName === "LI").indexOf(li) : undefined;
    const text = (li.firstChild?.textContent ?? li.textContent ?? "").trim();
    const tick = /^\[([ xX])\]/.exec(text);
    out.push({ depth, kind, ...(number !== undefined ? { number } : {}), ...(tick ? { tick: tick[1].toLowerCase() === "x" ? ("x" as const) : (" " as const) } : {}) });
  }
  return out;
}

/** List markers as written in Markdown (Copy and the Markdown download). */
function markdownMarkers(text: string): Marker[] {
  const out: Marker[] = [];
  let fence = false;
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(?:>\s*)*```/.test(raw)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const m = /^(\s*)(?:>\s*)?([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?/.exec(raw);
    if (!m) continue;
    const ordered = /\d/.test(m[2]);
    out.push({
      depth: Math.round(m[1].replace(/\t/g, "  ").length / 2),
      kind: ordered ? "ol" : "ul",
      ...(ordered ? { number: Number(m[2].replace(/[.)]/, "")) } : {}),
      ...(m[3] === undefined ? {} : { tick: m[3].toLowerCase() === "x" ? ("x" as const) : (" " as const) }),
    });
  }
  return out;
}

/** List markers the block projection kept. */
function blockMarkers(blocks: Block[]): Marker[] {
  const out: Marker[] = [];
  for (const b of blocks) {
    if (b.kind !== "list") continue;
    const counters: number[] = [];
    for (const item of b.items) {
      const ordered = item.ordered ?? b.ordered;
      let number: number | undefined;
      if (ordered) {
        if (item.number !== undefined) number = item.number;
        else {
          const base = item.depth === 0 ? b.start ?? 1 : 1;
          number = counters[item.depth] === undefined ? base : counters[item.depth] + 1;
        }
        counters[item.depth] = number;
      }
      out.push({
        depth: item.depth,
        kind: ordered ? "ol" : "ul",
        ...(number !== undefined ? { number } : {}),
        ...(item.checked !== undefined ? { tick: item.checked ? ("x" as const) : (" " as const) } : {}),
      });
    }
  }
  return out;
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
  const meta: { text: string; x: number; y: number; font: string }[] = [];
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
        if (prop === "fillText") return (text: string, x: number, y: number) => { if (canvas.width === 1080) { calls.push(String(text)); meta.push({ text: String(text), x: Number(x), y: Number(y), font }); } };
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
  return { calls, meta };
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
    for (const c of [...gallery(), ...corpus(), ...generated(), ...evaluated(), ...extras()]) {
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
    const perCase: { label: string; program: string; hasOpenUi: boolean; lines: string[]; markers: Marker[]; topMarkers: Marker[]; blocks: Block[] }[] = [];
    for (const c of cases) {
      const view = renderReply(c.program);
      await act(async () => {});
      const lines = visibleText(view.container);
      const markers = domMarkers(view.container);
      const topMarkers = domMarkers(view.container, false);
      cleanup();
      const blocks = await projectAnswer(c.program);
      const hasOpenUi = splitSegments(splitMedia(c.program).text).some((s) => s.kind === "openui");
      perCase.push({ label: c.label, program: c.program, hasOpenUi, lines: [...lines, ...chartText(blocks)], markers, topMarkers, blocks });
    }

    // Copy and the Markdown download for each reply.
    for (const c of perCase) {
      const raw = await answerMarkdown(c.program);
      const markdown = norm(unwrapLinks(raw));
      for (const token of tokens(c.lines)) {
        const n = norm(token);
        if (n && !markdown.includes(n)) failures.push(c.label + ": Markdown lacks " + JSON.stringify(token));
      }
      const mdMarkers = markdownMarkers(raw);
      if (c.markers.length > 0 && !hasMarkers(mdMarkers, c.markers)) failures.push(c.label + ": Markdown list markers " + JSON.stringify(mdMarkers) + " != chat " + JSON.stringify(c.markers));
    }

    // The printed copy: plain replies through the chat's Markdown, rich replies through the shared blocks.
    const printTurns: string[] = [];
    const printMarkers: Marker[][] = [];
    for (let start = 0; start < perCase.length; start += 250) {
      const batch = perCase.slice(start, start + 250);
      const view = render(
        <div className="print-root">
          {batch.map((c, i) => (
            <section key={i} className="print-turn assistant">
              {!needsProjection(c.program) ? (
                <Markdown text={c.program} />
              ) : (
                c.blocks.map((b, j) => {
                  const table = blockToTable(b);
                  return table ? <PrintTable key={j} {...table} /> : b.kind === "list" ? <PrintList key={j} block={b} /> : <Markdown key={j} text={blockToMarkdown(b)} />;
                })
              )}
            </section>
          ))}
        </div>,
      );
      const turns = [...view.container.querySelectorAll(".print-turn.assistant")];
      expect(turns).toHaveLength(batch.length);
      const printed = turns.map((turn) => norm(printText(turn)));
      printTurns.push(...printed);
      printMarkers.push(...turns.map((turn) => domMarkers(turn, false)));
      cleanup();
    }
    expect(printTurns).toHaveLength(cases.length);
    perCase.forEach((c, i) => {
      for (const token of tokens(c.lines)) {
        const n = norm(token);
        if (n && !printTurns[i].includes(n)) failures.push(c.label + ": print lacks " + JSON.stringify(token));
      }
      const expected = c.hasOpenUi ? c.topMarkers : c.markers;
      if (c.markers.length > 0 && !hasMarkers(printMarkers[i], expected)) failures.push(c.label + ": print list markers " + JSON.stringify(printMarkers[i]) + " != chat " + JSON.stringify(expected));
    });

    // The share picture, drawn from the same reply.
    for (const c of perCase) {
      const { calls, meta } = fakeCanvas();
      const drawn = await renderShareImage("Show reply", c.program, new Date("2026-12-22T00:00:00Z"));
      expect(drawn, c.label).not.toBeNull();
      if (!drawn) continue;
      expect(drawn.cut, c.label + " shortens its picture instead of drawing every value").toBe(false);
      const pictured = norm(calls.join("\n"));
      for (const token of tokens(c.lines)) {
        const n = norm(token);
        if (n && !pictured.includes(n)) failures.push(c.label + ": picture lacks " + JSON.stringify(token));
      }
      const drawnNumbers = meta
        .filter((call) => call.font.startsWith("700 18px") && /^\d+$/.test(call.text))
        .map((call) => ({ depth: Math.round((call.x - 150) / 44), number: Number(call.text) }));
      const pictureText = meta.map((call) => call.text).join("\n");
      for (const marker of c.topMarkers) {
        if (marker.kind === "ol" && marker.number !== undefined) {
          if (!drawnNumbers.some((n) => n.depth === marker.depth && n.number === marker.number)) failures.push(c.label + ": picture lacks ordered marker " + markerKey(marker));
        }
        if (marker.tick !== undefined && !pictureText.includes(`[${marker.tick}]`)) failures.push(c.label + ": picture lacks tick [" + marker.tick + "]");
      }
      vi.restoreAllMocks();
      stubCanvasContext();
    }

    expect(failures).toEqual([]);
  }, 600_000);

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

describe("Markdown replies keep list markers, ticks, quote contents and exact values in every copy", () => {
  const md = (text: string) => `root = Card([x])\nx = MarkDownRenderer(${JSON.stringify(text)})`;

  async function printed(text: string): Promise<Element> {
    getMessagesMock.mockResolvedValueOnce({ ok: true, value: { turns: [{ seq: 0, role: "assistant", text }], nextCursor: "", total: 1 } });
    const print = vi.spyOn(window, "print").mockImplementation(() => {});
    const before = print.mock.calls.length;
    const view = render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(print.mock.calls.length).toBe(before + 1), { timeout: 10_000 });
    const turn = document.body.querySelector(".print-root .print-turn.assistant")!.cloneNode(true) as Element;
    act(() => void window.dispatchEvent(new Event("afterprint")));
    view.unmount();
    return turn;
  }

  const split: Marker[] = [
    { depth: 0, kind: "ol", number: 1 },
    { depth: 0, kind: "ol", number: 2 },
    { depth: 0, kind: "ol", number: 3 },
  ];
  const nested: Marker[] = [
    { depth: 0, kind: "ol", number: 1 },
    { depth: 1, kind: "ul" },
    { depth: 1, kind: "ul" },
    { depth: 0, kind: "ol", number: 2 },
    { depth: 0, kind: "ul" },
    { depth: 1, kind: "ol", number: 1 },
    { depth: 1, kind: "ol", number: 2 },
  ];

  const listCases: { label: string; program: string; markers: Marker[]; ordered: { depth: number; number: number }[] }[] = [
    {
      label: "split numbered lists",
      program: md("1. Open the panel\n\n```sh\nrun-one\n```\n\n2. Copy the key\n\n```sh\nrun-two\n```\n\n3. Restart it"),
      markers: split,
      ordered: [
        { depth: 0, number: 1 },
        { depth: 0, number: 2 },
        { depth: 0, number: 3 },
      ],
    },
    {
      label: "nested mixed lists",
      program: md("1. Prepare\n   - water\n   - flour\n2. Bake\n\nThen:\n\n- Phase A\n  1. first\n  2. second"),
      markers: nested,
      ordered: [
        { depth: 0, number: 1 },
        { depth: 0, number: 2 },
        { depth: 1, number: 1 },
        { depth: 1, number: 2 },
      ],
    },
    {
      label: "task ticks",
      program: md("- [x] Paid rent\n- [ ] Paid water"),
      markers: [
        { depth: 0, kind: "ul", tick: "x" },
        { depth: 0, kind: "ul", tick: " " },
      ],
      ordered: [],
    },
  ];

  it.each(listCases)("$label: Copy, Markdown, PDF and picture keep kind, number, tick and depth", async (c) => {
    const chatView = renderReply(c.program);
    await act(async () => {});
    expect(domMarkers(chatView.container)).toEqual(c.markers);
    cleanup();

    expect(blockMarkers(await projectAnswer(c.program))).toEqual(c.markers);
    expect(markdownMarkers(await answerMarkdown(c.program))).toEqual(c.markers);

    expect(domMarkers(await printed(c.program))).toEqual(c.markers);

    const { meta } = fakeCanvas();
    expect(await renderShareImage("Show reply", c.program, new Date("2026-12-22T00:00:00Z"))).not.toBeNull();
    const drawnNumbers = meta
      .filter((call) => call.font.startsWith("700 18px") && /^\d+$/.test(call.text))
      .map((call) => ({ depth: Math.round((call.x - 150) / 44), number: Number(call.text) }));
    expect(drawnNumbers).toEqual(c.ordered);
    const picture = meta.map((call) => call.text).join("\n");
    for (const expected of c.markers) {
      if (expected.tick === undefined) continue;
      expect(picture, expected.tick).toContain(`[${expected.tick}]`);
    }
    vi.restoreAllMocks();
    stubCanvasContext();
  });

  it("keeps lists, ticks and code inside a quote in Copy, Markdown, PDF and picture", async () => {
    const program = md("> Run this:\n>\n> ```sh\n> restart-server\n> ```\n>\n> - alpha\n> - [x] done\n> - [ ] open");
    const chatView = renderReply(program);
    await act(async () => {});
    expect(domMarkers(chatView.container)).toEqual([
      { depth: 0, kind: "ul" },
      { depth: 0, kind: "ul", tick: "x" },
      { depth: 0, kind: "ul", tick: " " },
    ]);
    cleanup();

    const copy = await answerMarkdown(program);
    expect(copy).toContain("restart-server");
    expect(copy).toContain("alpha");
    expect(copy).toContain("[x] done");
    expect(copy).toContain("[ ] open");
    expect(markdownMarkers(copy)).toEqual([
      { depth: 0, kind: "ul" },
      { depth: 0, kind: "ul", tick: "x" },
      { depth: 0, kind: "ul", tick: " " },
    ]);

    const print = await printed(program);
    expect(print.textContent).toContain("restart-server");
    expect(print.textContent).toContain("- alpha");
    expect(print.textContent).toContain("[x] done");
    expect(print.textContent).toContain("[ ] open");

    const { meta } = fakeCanvas();
    expect(await renderShareImage("Show reply", program, new Date("2026-12-22T00:00:00Z"))).not.toBeNull();
    const picture = meta.map((call) => call.text).join("\n");
    for (const text of ["restart-server", "- alpha", "- [x] done", "- [ ] open"]) expect(picture).toContain(text);
    vi.restoreAllMocks();
    stubCanvasContext();
  });

  it("compares numbers with their sign and whole tokens in every copy", async () => {
    expect(numbersOf("-12")).toEqual(["-12"]);
    expect(numbersOf("12")).toEqual(["12"]);
    expect(hasNumbers("12", ["-12"])).toBe(false);
    expect(hasNumbers("15", ["5"])).toBe(false);
    expect(hasNumbers("234", ["2*3*4"])).toBe(false);
    expect(hasNumbers("1.5%", ["15"])).toBe(false);
    expect(hasNumbers("-12", ["-12"])).toBe(true);
    expect(hasNumbers("6.000.000", ["6000000"])).toBe(true);
    expect(hasNumbers("1.234,5", ["1234.5"])).toBe(true);

    const program = ["root = Card([t])", 't = Table([Col("Value",[-12,12,1.5,15]),Col("Rule",["2*3*4","*.log","*.tmp","-2.5"])])'].join("\n");
    const chatView = renderReply(program);
    await act(async () => {});
    const chat = visibleText(chatView.container).join("\n");
    cleanup();
    for (const value of ["-12", "12", "1,5", "15", "2*3*4", "*.log"]) expect(chat).toContain(value);
    const expected = numbersOf(chat);
    for (const value of ["-12", "12", "1.5", "15", "2*3*4"]) expect(expected).toContain(value);

    const markdown = await answerMarkdown(program);
    expect(hasNumbers(markdown, expected)).toBe(true);

    const { calls } = fakeCanvas();
    expect(await renderShareImage("Show reply", program, new Date("2026-12-22T00:00:00Z"))).not.toBeNull();
    expect(hasNumbers(calls.join("\n"), expected)).toBe(true);
    vi.restoreAllMocks();
    stubCanvasContext();

    const turn = await printed(program);
    const cells = [...turn.querySelectorAll("th, td")].map((cell) => cell.textContent ?? "").join("\n");
    expect(hasNumbers(cells, expected), JSON.stringify({ expected, got: numbersOf(cells), cells })).toBe(true);
  });

  it("keeps a rich Markdown table's link address in Copy and PDF", async () => {
    const program = `root = Card([x])\nx = TextContent(${JSON.stringify("| Doc | Rule |\n|---|---|\n| [Guide](https://docs.example.org/g) | **ok** |")})`;
    const copy = await answerMarkdown(program);
    expect(copy).toContain("[Guide](https://docs.example.org/g)");
    expect(copy).toContain("**ok**");
    const turn = await printed(program);
    expect(turn.querySelector("a")?.getAttribute("href")).toBe("https://docs.example.org/g");
    expect(turn.querySelector("a")?.textContent).toBe("Guide");
    expect(turn.querySelector("strong")?.textContent).toBe("ok");
  });

  it("prints a plain Markdown reply exactly as the chat renders it", async () => {
    const reply = [
      "1. Prepare",
      "   - water",
      "   - flour",
      "2. Bake",
      "",
      "- [x] Paid rent",
      "- [ ] Paid water",
      "",
      "> Run this:",
      ">",
      "> - alpha",
      "> - beta",
      "",
      "| Doc | Rule |",
      "|---|---|",
      "| [Guide](https://docs.example.org/g) | **ok** 2*3 and 4*5 |",
      "",
      "2*3*4 on its own",
      "",
      "The figure is 12.[^1]",
      "",
      "[^1]: Counted in May 2026.",
    ].join("\n");
    const turn = await printed(reply);
    const chat = render(<Markdown text={reply} />);
    expect(turn.querySelector(".md")!.outerHTML).toBe(chat.container.firstElementChild!.outerHTML);
    expect(turn.querySelector("a")?.getAttribute("href")).toBe("https://docs.example.org/g");
    expect(turn.textContent).toContain("[x] Paid rent");
    expect(turn.textContent).toContain("Counted in May 2026.");
    expect(turn.textContent).toContain("- alpha");
  });
});
