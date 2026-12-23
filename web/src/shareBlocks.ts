import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { splitMedia } from "./mediaTags";
import { formatNumber } from "./format";

// An answer's Markdown as the blocks the share image draws (#250), and as readable Markdown for whole-reply Copy,
// export and print. Readable text keeps headings, paragraphs with bold/code/links/images, lists, tables, quotes and
// code; OpenUI programs are turned into the same blocks by openui/shareBlocks.ts.

export type Run = { text: string; bold?: boolean; code?: boolean; link?: boolean; strike?: boolean; href?: string; image?: string };
export type Item = { runs: Run[]; depth: number; ordered?: boolean; number?: number; checked?: boolean };
export interface SourceItem {
  title: string;
  sourceName: string;
  url?: string;
}
export type Block =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: "label"; text: string }
  | { kind: "para"; runs: Run[]; muted?: boolean }
  | { kind: "list"; ordered: boolean; start?: number; items: Item[] }
  | { kind: "rows"; rows: [string, string][] }
  | { kind: "table"; head: string[]; rows: string[][]; caption?: string; markdown?: boolean; displayHead?: string[]; displayRows?: string[][] }
  | { kind: "code"; text: string; language?: string }
  | { kind: "quote"; title: string; runs: Run[] }
  | { kind: "chips"; items: string[] }
  | { kind: "bars"; unit: string; category?: string; series: string[]; bars: [string, number[]][] }
  | { kind: "sources"; items: SourceItem[] }
  | { kind: "image"; alt: string; host: string; url?: string }
  | { kind: "media"; label: string }
  | { kind: "rule" };

interface MdNode {
  type: string;
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number;
  lang?: string;
  url?: string;
  identifier?: string;
  label?: string;
  alt?: string;
  checked?: boolean | null;
  children?: MdNode[];
}

const markdown = unified().use(remarkParse).use(remarkGfm);

function definitions(nodes: MdNode[] = [], out: Record<string, string> = {}): Record<string, string> {
  for (const n of nodes) {
    if (n.type === "definition" && typeof n.identifier === "string" && typeof n.url === "string") {
      const key = n.identifier.toLowerCase();
      if (!(key in out)) out[key] = n.url;
    }
    if (n.children) definitions(n.children, out);
  }
  return out;
}

function imageAlt(n: MdNode): string {
  const alt = (n.alt ?? n.children?.flatMap((c) => (c.type === "text" ? [c.value ?? ""] : [])).join("") ?? "").trim();
  return alt || "image";
}

function runs(nodes: MdNode[] = [], style: Omit<Run, "text"> = {}, defs: Record<string, string> = {}): Run[] {
  return nodes.flatMap((n): Run[] => {
    switch (n.type) {
      case "text":
        return [{ text: (n.value ?? "").replace(/\n/g, " "), ...style }];
      case "inlineCode":
        return [{ text: n.value ?? "", ...style, code: true }];
      case "strong":
        return runs(n.children, { ...style, bold: true }, defs);
      case "emphasis":
        return runs(n.children, style, defs);
      case "delete":
        return runs(n.children, { ...style, strike: true }, defs);
      case "link":
        return runs(n.children, { ...style, link: true, href: n.url }, defs);
      case "linkReference": {
        const href = defs[(n.identifier ?? "").toLowerCase()];
        return runs(n.children, { ...style, link: true, ...(href ? { href } : {}) }, defs);
      }
      case "break":
        return [{ text: "\n", ...style }];
      case "image":
        return [{ text: imageAlt(n), ...style, image: n.url }];
      case "imageReference": {
        const url = defs[(n.identifier ?? "").toLowerCase()];
        return [{ text: imageAlt(n), ...style, ...(url ? { image: url } : {}) }];
      }
      case "footnoteReference":
        return [{ text: `[^${n.label ?? n.identifier ?? ""}]`, ...style }];
      default:
        return n.children ? runs(n.children, style, defs) : n.value ? [{ text: n.value, ...style }] : [];
    }
  });
}

const flat = (n: MdNode) =>
  runs([n])
    .map((r) => r.text)
    .join("")
    .trim();
const blank = (rs: Run[]) => rs.every((r) => r.text.trim() === "");

function items(list: MdNode, depth: number, defs: Record<string, string>, top = true): Item[] {
  const ordered = !!list.ordered;
  let number = list.start ?? 1;
  return (list.children ?? []).flatMap((li) => {
    const own: Run[] = [];
    const nested: Item[] = [];
    for (const c of li.children ?? []) {
      if (c.type === "list") nested.push(...items(c, depth + 1, defs, false));
      else own.push(...(own.length > 0 ? [{ text: " " }] : []), ...(c.type === "code" ? [{ text: c.value ?? "", code: true }] : runs(c.children, {}, defs)));
    }
    const item: Item = {
      runs: own,
      depth,
      ...(top ? {} : { ordered }),
      ...(ordered ? { number } : {}),
      ...(typeof li.checked === "boolean" ? { checked: li.checked } : {}),
    };
    number++;
    return blank(own) ? nested : [item, ...nested];
  });
}

function blocks(nodes: MdNode[] = [], defs: Record<string, string> = {}): Block[] {
  return nodes.flatMap((n): Block[] => {
    switch (n.type) {
      case "heading":
        return [{ kind: "heading", level: Math.min(6, Math.max(1, n.depth ?? 1)) as 1 | 2 | 3 | 4 | 5 | 6, text: flat(n) }];
      case "paragraph":
      case "html": {
        const r = n.type === "html" ? [{ text: n.value ?? "" }] : runs(n.children, {}, defs);
        return blank(r) ? [] : [{ kind: "para", runs: r }];
      }
      case "footnoteDefinition": {
        const r = runs(n.children, {}, defs);
        if (blank(r)) return [];
        return [{ kind: "para", runs: [{ text: `[^${n.label ?? n.identifier ?? ""}]: ` }, ...r] }];
      }
      case "list": {
        const its = items(n, 0, defs);
        // A bare marker ("5." or "-") parses as a list with an empty item; the chat still shows the marker itself.
        if (its.length === 0) return [{ kind: "para", runs: [{ text: n.ordered ? `${n.start ?? 1}.` : "-" }] }];
        return [{ kind: "list", ordered: !!n.ordered, ...(n.ordered ? { start: n.start ?? 1 } : {}), items: its }];
      }
      case "code":
        return [{ kind: "code", text: n.value ?? "", ...(n.lang ? { language: n.lang } : {}) }];
      case "blockquote":
        return [{ kind: "quote", title: "", runs: blocksToRuns(blocks(n.children ?? [], defs)) }];
      case "table": {
        const [head, ...rest] = (n.children ?? []).map((row) => (row.children ?? []).map((cell) => ({ md: runsMarkdown(runs(cell.children, {}, defs)), plain: flat(cell) })));
        return head ? [{
          kind: "table",
          head: head.map((c) => c.md),
          rows: rest.map((row) => row.map((c) => c.md)),
          displayHead: head.map((c) => c.plain),
          displayRows: rest.map((row) => row.map((c) => c.plain)),
          markdown: true,
        }] : [];
      }
      case "thematicBreak":
        return [{ kind: "rule" }];
      default:
        return [];
    }
  });
}

/** An answer's Markdown as blocks to draw. */
export function mdBlocks(text: string): Block[] {
  const children = (markdown.runSync(markdown.parse(splitMedia(text).text)) as MdNode).children ?? [];
  return blocks(children, definitions(children));
}

function codeFence(text: string, language?: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return fence + (language ?? "") + "\n" + text.replace(/\n$/, "") + "\n" + fence;
}

function runMarkdown(r: Run): string {
  if (r.image) return `![${r.text}](${r.image})`;
  let out = r.text;
  if (r.code) {
    const longest = Math.max(0, ...[...out.matchAll(/`+/g)].map((m) => m[0].length));
    const tick = "`".repeat(Math.max(1, longest + 1));
    out = `${tick}${out}${tick}`;
  }
  if (r.bold && out.trim() !== "") out = `**${out}**`;
  if (r.strike && out.trim() !== "") out = `~~${out}~~`;
  if (r.link && r.href) out = `[${out}](${r.href})`;
  return out;
}

function runsMarkdown(rs: Run[]): string {
  return rs.map(runMarkdown).join("");
}

function listNumber(item: Item, ordered: boolean, counters: number[], start = 1): number | undefined {
  if (!ordered) return undefined;
  let n = item.number;
  if (n === undefined) {
    const base = item.depth === 0 ? start : 1;
    n = counters[item.depth] === undefined ? base : counters[item.depth] + 1;
  }
  counters[item.depth] = n;
  return n;
}

function listMarker(item: Item, blockOrdered: boolean, counters: number[], start = 1): string {
  const n = listNumber(item, item.ordered ?? blockOrdered, counters, start);
  return n === undefined ? "- " : `${n}. `;
}

function tickText(item: Item): string {
  return item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
}

function listLines(b: Extract<Block, { kind: "list" }>, indent = "  "): Run[] {
  const counters: number[] = [];
  return b.items.flatMap((item, i) => [
    ...(i > 0 ? [{ text: "\n" }] : []),
    { text: indent.repeat(item.depth) + listMarker(item, b.ordered, counters, b.start) + tickText(item) },
    ...item.runs,
  ]);
}

/** Blocks as plain runs with line breaks, keeping list markers and task ticks. */
export function blocksToRuns(bs: Block[]): Run[] {
  const out: Run[] = [];
  const add = (rs: Run[]) => {
    if (rs.length === 0) return;
    if (out.length > 0) out.push({ text: "\n" });
    out.push(...rs);
  };
  for (const b of bs) {
    switch (b.kind) {
      case "para":
        add(b.runs);
        break;
      case "label":
      case "heading":
        add([{ text: b.text, bold: true }]);
        break;
      case "list":
        add(listLines(b));
        break;
      case "code":
        b.text.split("\n").forEach((line) => add([{ text: line, code: true }]));
        break;
      case "quote":
        add(b.runs);
        break;
      case "table":
        [b.head, ...b.rows].forEach((row) => add([{ text: row.join(" | ") }]));
        break;
      case "rows":
        b.rows.forEach(([k, v]) => add([{ text: `${k}: ${v}` }]));
        break;
      case "chips":
        add([{ text: b.items.join(", ") }]);
        break;
      default:
        add([{ text: blockToMarkdown(b) }]);
        break;
    }
  }
  return out;
}

function labelText(s: string): string {
  return s.replace(/[\[\]]/g, "\$&");
}

function tableCell(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|");
}

function tableMarkdown(head: string[], rows: string[][], caption?: string): string {
  const cols = Math.max(head.length, ...rows.map((r) => r.length), 0);
  const h = Array.from({ length: cols }, (_, i) => tableCell(head[i] ?? "") || " ");
  const lines = ["| " + h.join(" | ") + " |", "|" + Array.from({ length: cols }, () => "---").join("|") + "|"];
  for (const r of rows) lines.push("| " + Array.from({ length: cols }, (_, i) => tableCell(r[i] ?? "")).join(" | ") + " |");
  return (caption ? `**${caption}**\n\n` : "") + lines.join("\n");
}

/** A table block's shape, also for a bar chart's drawn bars: printed as an accessible table with its caption. */
export function blockToTable(b: Block): { head: string[]; rows: string[][]; caption?: string; markdown?: boolean } | null {
  if (b.kind === "table") return { head: b.head, rows: b.rows, ...(b.caption ? { caption: b.caption } : {}), ...(b.markdown ? { markdown: true } : {}) };
  if (b.kind === "bars") {
    const names = b.series.map((s, i) => s || (b.series.length === 1 ? "Value" : `Series ${i + 1}`));
    const rows = b.bars.map(([label, values]) => [label, ...values.map((v) => formatNumber(v))]);
    const caption = [b.category ? `Category: ${b.category}` : "", b.unit ? `Unit: ${b.unit}` : ""].filter(Boolean).join(" — ") || undefined;
    return { head: ["Label", ...names], rows, ...(caption ? { caption } : {}) };
  }
  return null;
}

/** One block as readable Markdown, so Copy, export, PDF and the picture speak the same words. */
export function blockToMarkdown(b: Block): string {
  switch (b.kind) {
    case "heading":
      return "#".repeat(b.level) + " " + b.text;
    case "label":
      return "**" + b.text + "**";
    case "para":
      return runsMarkdown(b.runs);
    case "list": {
      const counters: number[] = [];
      return b.items
        .map((item) => {
          const indent = "  ".repeat(item.depth);
          const marker = listMarker(item, b.ordered, counters, b.start) + tickText(item);
          return indent + marker + runsMarkdown(item.runs);
        })
        .join("\n");
    }
    case "rows":
      return b.rows.map(([k, v]) => `**${k}:** ${v}`).join("\n");
    case "table":
    case "bars": {
      const t = blockToTable(b)!;
      return tableMarkdown(t.head, t.rows, t.caption);
    }
    case "code":
      return codeFence(b.text, b.language);
    case "quote":
      return (b.title ? `> **${b.title}**\n` : "") + runsMarkdown(b.runs).split("\n").map((l) => `> ${l}`).join("\n");
    case "chips":
      return b.items.map((x) => `- ${x}`).join("\n");
    case "sources":
      return "### Sources\n\n" + b.items.map((s, i) => {
        const title = s.title || s.sourceName || `Source ${i + 1}`;
        const suffix = s.title && s.sourceName ? ` — ${s.sourceName}` : "";
        const text = s.url ? `[${labelText(title)}](${s.url})${suffix}` : [s.title, s.sourceName].filter(Boolean).join(" — ") || title;
        return `${i + 1}. ${text}`;
      }).join("\n");
    case "image": {
      const label = [b.alt, b.host].filter(Boolean).join(" — ") || "Image";
      return b.url ? `![${labelText(label)}](${b.url})` : label;
    }
    case "media":
      return b.label;
    case "rule":
      return "---";
  }
}

/** Blocks in order as readable Markdown. */
export function blocksToMarkdown(blocks: Block[]): string {
  return blocks
    .map(blockToMarkdown)
    .filter((s) => s.trim() !== "")
    .join("\n\n")
    .trim();
}
