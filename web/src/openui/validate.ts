import "./zodConfig"; // must stay first: see the file
import { createParser } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { outsideUrl } from "./actions";
import { canonicalHttps } from "./reply";

// Gate in front of the renderer for a finished reply (PRD §7.4), over OpenUI's own chat library. The parser
// checks every component and argument against the library's schema; on top of that a block is rendered only if
// it parses with no error, has the library's root, holds no query, mutation or state (no tools are wired to it), and
// stays within the size limits below. Anything else is shown as its source (Block.tsx). A finished program that is
// only structurally short (cut off, a reference to a part never written, a part nothing uses) is still rendered, with
// a note (`degraded`): the safety checks above are the same, and the whole answer as source hid every part that was fine.
// While the reply streams the program is partial, so completeness, parse errors and dangling references wait for
// the end; everything else (root, no query/mutation/state, known components, every limit) is checked on each update
// before anything is rendered. Those failures only grow with more text, so a partial program that fails one is
// final: it is shown as its source at once.

export const MAX_NODES = 600;
export const MAX_VALUES = 10_000; // live/default data values (scalars included); 200 rows x 20 fields is ~4,200
export const MAX_DEPTH = 12;
export const MAX_STATEMENTS = 300;
export const MAX_ARRAY = 200;
export const MAX_TEXT = 20_000;

// An image field (src, bgImageSrc, a gallery's or list item's image) and every Markdown image may only name an
// absolute https address outside Antares, with no user or password: the gate rewrites it to the same-origin
// /api/reply-image?url=... route, which fetches with no cookies and serves a validated raster; the strict CSP keeps
// img-src 'self'. http, data:, relative and same-origin addresses stay refused. Other addresses the reader can follow
// (url/href fields and Markdown links) must pass outsideUrl: absolute http(s), no user or password, never Antares
// itself; a mailto: link is also allowed there. Links and images are found by parsing each string the way the
// library's renderer does (remark + GFM), so inline, reference, <autolink> and bare-URL links are all seen. While
// streaming, an address that is still only a prefix of "https://" is let through until more arrives.
const IMAGE_FIELD = /^src$|Src$/;
const URL_FIELD = /^url$|Url$|^href$/;
const markdown = unified().use(remarkParse).use(remarkGfm);
// Only text with one of these can hold a Markdown link or image; anything else skips the parse.
const MAY_LINK = /[[<:]|www\./i;
const IMAGE_BAD = "images must be absolute https addresses outside Antares";

function urlOk(url: string, partial: boolean): boolean {
  const u = url.toLowerCase();
  if (partial && ("https://".startsWith(u) || "http://".startsWith(u))) return true;
  return outsideUrl(url) !== null;
}

function imageUrlOk(url: string, partial: boolean): boolean {
  const raw = url.trim();
  if (raw === "") return true; // Image's optional src may be absent/empty
  const lower = raw.toLowerCase();
  if (partial) {
    if ("https://".startsWith(lower)) return true;
    if (!lower.startsWith("https://")) return false;
    try {
      const u = new URL(raw);
      if (u.username || u.password || u.origin === window.location.origin) return false;
    } catch {
      // still arriving
    }
    return true;
  }
  return canonicalHttps(raw) !== null;
}

export function proxyImageUrl(raw: string): string {
  return `/api/reply-image?url=${encodeURIComponent(raw)}`;
}

interface MdNode {
  type: string;
  url?: string;
  identifier?: string;
  alt?: string;
  children?: MdNode[];
}

const mdIdentifier = (n: MdNode) => (n.identifier ?? "").toLowerCase();

/** Every image node and definition used by an image reference, with its address. */
function markdownImageNodes(tree: MdNode): MdNode[] {
  const refs = new Set<string>();
  const all: MdNode[] = [];
  const walk = (n: MdNode) => {
    if (n.type === "image" && typeof n.url === "string") all.push(n);
    if (n.type === "imageReference") refs.add(mdIdentifier(n));
    for (const c of n.children ?? []) walk(c);
  };
  walk(tree);
  const nodes = [...all];
  const walkDef = (n: MdNode) => {
    if (n.type === "definition" && typeof n.url === "string" && refs.has(mdIdentifier(n))) nodes.push(n);
    for (const c of n.children ?? []) walkDef(c);
  };
  walkDef(tree);
  return nodes;
}

/** The first thing wrong with the links and images of a piece of Markdown, or null. */
function markdownProblem(text: string, partial: boolean): string | null {
  if (!MAY_LINK.test(text)) return null;
  const tree = markdown.runSync(markdown.parse(text)) as MdNode;
  const nodes = markdownImageNodes(tree);
  for (const n of nodes) {
    if (typeof n.url === "string" && !imageUrlOk(n.url, partial)) return IMAGE_BAD;
  }
  const walk = (n: MdNode): string | null => {
    if (n.type === "link" && typeof n.url === "string") {
      if (!/^mailto:/i.test(n.url) && !urlOk(n.url, partial)) return "links must be absolute http(s) addresses outside Antares";
    } else if (n.type === "definition" && typeof n.url === "string") {
      const isImage = nodes.includes(n);
      if (!isImage && !/^mailto:/i.test(n.url) && !urlOk(n.url, partial)) return "links must be absolute http(s) addresses outside Antares";
    }
    for (const c of n.children ?? []) {
      const bad = walk(c);
      if (bad) return bad;
    }
    return null;
  };
  return walk(tree);
}

/** Parser errors about one argument's shape, which OpenUI handles by leaving that value out. */
const TOLERATED = new Set(["type-mismatch", "excess-args"]);

export type Verdict = { ok: true; degraded?: string } | { ok: false; reason: string };

/** What the gate needs of a library: the chat library for chat replies, the read-only one (readerLibrary.ts) for published posts. */
export interface GateLibrary {
  toJSONSchema(): Parameters<typeof createParser>[0];
  root?: string;
  components: Record<string, unknown>;
}

interface Ast {
  k?: string;
  v?: unknown;
  n?: string;
  name?: string;
  args?: Ast[];
  els?: Ast[];
  entries?: Array<[string, Ast]>;
}

const QUERY_TOOL = "public_json";

function queryUrlOk(raw: string, partial: boolean): boolean {
  if (partial) {
    const lower = raw.trim().toLowerCase();
    if ("https://".startsWith(lower)) return true;
    if (!lower.startsWith("https://")) return false;
    try {
      const u = new URL(raw.trim());
      if (u.username || u.password || u.origin === window.location.origin) return false;
    } catch {
      // still arriving
    }
    return true;
  }
  return canonicalHttps(raw) !== null;
}

function astDataProblem(node: Ast | null | undefined, partial: boolean, depth = 0, count = { n: 0 }): string | null {
  if (!node || typeof node !== "object") return null;
  if (++count.n > MAX_VALUES) return "too many values";
  if (depth > MAX_DEPTH) return "nested too deeply";
  switch (node.k) {
    case "Str": {
      const v = typeof node.v === "string" ? node.v : "";
      if (v.length > MAX_TEXT) return "text too long";
      return markdownProblem(v, partial);
    }
    case "Arr": {
      const els = Array.isArray(node.els) ? node.els : [];
      if (els.length > MAX_ARRAY) return "list too long";
      for (const el of els) {
        const bad = astDataProblem(el, partial, depth + 1, count);
        if (bad) return bad;
      }
      return null;
    }
    case "Obj": {
      const entries = Array.isArray(node.entries) ? node.entries : [];
      if (entries.length > MAX_ARRAY) return "list too long";
      for (const [, val] of entries) {
        const bad = astDataProblem(val, partial, depth + 1, count);
        if (bad) return bad;
      }
      return null;
    }
    default:
      return null;
  }
}

/** Why the queries of a program are refused, or null. Only Query("public_json", {url: literal https}, defaults, refresh). */
function queryProblem(statements: readonly any[], partial: boolean): string | null {
  for (const q of statements) {
    const tool = q.toolAST as Ast | null;
    if (!tool) {
      if (partial) continue;
      return "only public_json queries are allowed";
    }
    if (tool.k !== "Str" || typeof tool.v !== "string") return "only public_json queries are allowed";
    if (partial ? !QUERY_TOOL.startsWith(tool.v) : tool.v !== QUERY_TOOL) return "only public_json queries are allowed";
    const args = q.argsAST as Ast | null;
    if (!args) {
      if (!partial) return "query args must name a literal https url";
    } else if (args.k !== "Obj") {
      if (!partial) return "query args must name a literal https url";
    } else {
      const entries = Array.isArray(args.entries) ? args.entries : [];
      if (partial) {
        for (const [k, node] of entries) {
          if (k && k !== "url") return "query args must be {url: literal https address}";
          if (k === "url" && node?.k === "Str" && typeof node.v === "string" && !queryUrlOk(node.v, true)) {
            return "query url must be an absolute https address outside Antares";
          }
        }
        continue;
      }
      if (entries.length !== 1 || entries[0]?.[0] !== "url") return "query args must be {url: literal https address}";
      const urlNode = entries[0][1];
      if (!urlNode || urlNode.k !== "Str" || typeof urlNode.v !== "string") return "query args must name a literal https url";
      if (!queryUrlOk(urlNode.v, false)) return "query url must be an absolute https address outside Antares";
    }
    if (partial) {
      const refresh = q.refreshAST as Ast | null;
      if (refresh && refresh.k === "Num" && typeof refresh.v === "number" && refresh.v < 0) {
        return "query refresh must be a number of seconds";
      }
      continue;
    }
    const defaultsBad = astDataProblem(q.defaultsAST as Ast | null, false);
    if (defaultsBad) return defaultsBad;
    const refresh = q.refreshAST as Ast | null;
    if (refresh) {
      if (refresh.k !== "Num" || typeof refresh.v !== "number" || !Number.isFinite(refresh.v) || refresh.v < 0) {
        return "query refresh must be a number of seconds";
      }
    }
  }
  return null;
}

const PLAIN_LITERAL = /^(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')$/;

/** A plain quoted string literal and nothing else (no concatenation, reference or call). */
function plainStringLiteral(text: string): string | null {
  const t = text.trim();
  return PLAIN_LITERAL.test(t) ? stringLiteral(t) : null;
}

/** Inline a Query url that names one top-level plain string literal statement; anything dynamic is left as written. */
function inlineQueryUrlLiterals(source: string): string {
  const defs = new Map<string, { text: string; count: number }>();
  for (const s of topStatements(source)) {
    const prev = defs.get(s.name);
    defs.set(s.name, { text: s.text, count: (prev?.count ?? 0) + 1 });
  }
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const inlined = new Set<string>();
  for (const call of findCalls(source, new Set(["Query"]))) {
    const args = splitTop(source, call.open + 1, call.end);
    if (args.length < 2) continue;
    const obj = args[1]!;
    if (!obj.text.startsWith("{") || matchBracket(source, obj.start) + 1 !== obj.end) continue;
    for (const seg of splitTop(source, obj.start + 1, obj.end - 1)) {
      if (!/^(?:"url"|'url'|url)\s*:/.test(source.slice(seg.start, seg.end))) continue;
      const rest = source.slice(seg.start, seg.end);
      const colon = rest.indexOf(":");
      let at = seg.start + colon + 1;
      while (at < seg.end && /\s/.test(source[at]!)) at++;
      const value = source.slice(at, seg.end).trim();
      if (!/^[A-Za-z_]\w*$/.test(value)) continue;
      const def = defs.get(value);
      if (!def || def.count !== 1) continue;
      const rhs = rhsOf(def.text);
      if (plainStringLiteral(rhs) === null) continue;
      edits.push({ start: at, end: seg.end, text: rhs.trim() });
      inlined.add(value);
    }
  }
  if (edits.length === 0) return source;
  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  const removals: Array<{ start: number; end: number }> = [];
  for (const name of inlined) {
    const st = topStatements(out).find((s) => s.name === name);
    if (!st) continue;
    if (countName(out, name, [[st.start, st.start + st.name.length]]) !== 0) continue;
    removals.push({ start: st.rawStart, end: st.lineEnd });
  }
  removals.sort((a, b) => b.start - a.start);
  for (const rm of removals) out = out.slice(0, rm.start) + out.slice(rm.end);
  return out;
}

/** The source-level part of "literal https url": a query argument cannot hide behind a named value. */
function sourceQueryProblem(source: string): string | null {
  for (const call of findCalls(source, new Set(["Query"]))) {
    const args = splitTop(source, call.open + 1, call.end);
    if (args.length < 2 || args.length > 4) return "query needs a literal tool and args";
    if (stringLiteral(args[0].text) !== QUERY_TOOL) return "only public_json queries are allowed";
    const obj = args[1].text.trim();
    if (!obj.startsWith("{") || matchBracket(obj, 0) !== obj.length - 1) return "query args must be a literal {url: https address}";
    const inner = splitTop(obj, 1, obj.length - 1);
    if (inner.length !== 1) return "query args must be {url: literal https address}";
    const m = /^(?:"url"|url)\s*:\s*([\s\S]+)$/.exec(inner[0].text);
    if (!m) return "query args must be {url: literal https address}";
    const url = stringLiteral(m[1].trim());
    if (url === null || !queryUrlOk(url, false)) return "query url must be an absolute https address outside Antares";
  }
  return null;
}

const parsers = new WeakMap<object, ReturnType<typeof createParser>>();
function parserFor(lib: GateLibrary): ReturnType<typeof createParser> {
  let p = parsers.get(lib);
  if (!p) {
    p = createParser(lib.toJSONSchema(), lib.root);
    parsers.set(lib, p);
  }
  return p;
}

interface Node {
  type?: unknown;
  typeName?: unknown;
  props?: Record<string, unknown>;
}

// A model often writes a Card's sources as a statement of their own (`sources = [{title, sourceName, url}, …]`) and
// then lists it among the Card's children or never uses it, instead of passing it as the Card's second argument. The
// library drops it from the children (the sources vanish) and the gate refuses an unused one (the whole answer is shown
// as source). attachSources moves that statement into the second argument. It is kept only if the result parses as a
// Card that has those sources and no error the original did not have; otherwise the original is returned unchanged.
const STATEMENT = /^[A-Za-z_]\w*\s*=/m;

export function attachSources(source: string, lib: GateLibrary = openuiChatLibrary): string {
  const start = source.search(/^root\s*=\s*Card\(/m);
  if (start < 0) return source;
  const line = source.indexOf("\n", start) + 1 || source.length; // the next statement starts on a later line
  const after = source.slice(line).search(STATEMENT);
  const end = after < 0 ? source.length : line + after;
  const root = /^root\s*=\s*Card\(\s*\[([\s\S]*)\]\s*\)\s*$/.exec(source.slice(start, end).trimEnd() + "\n");
  if (!root) return source; // not a one-argument Card([...])
  const def = /^([A-Za-z_]\w*)\s*=\s*\[\s*\{/m.exec(source);
  if (!def) return source;
  const name = def[1];
  // Used only by its own definition, and at most once more among the root's children.
  const uses = source.match(new RegExp(`\\b${name}\\b`, "g"))?.length ?? 0;
  const inner = root[1].trimEnd().replace(/,\s*$/, "");
  const children = inner.replace(new RegExp(`(^|,)\\s*${name}\\s*(?=,|$)`), "").replace(/^\s*,/, "").trimEnd();
  const listed = children !== inner;
  if (uses !== (listed ? 2 : 1)) return source;
  const fixed = source.slice(0, start) + `root = Card([${children}\n], ${name})\n` + source.slice(end);
  const parser = parserFor(lib);
  try {
    const was = parser.parse(source).meta.errors.length;
    const r = parser.parse(fixed);
    if (!Array.isArray(r.root?.props?.sources) || r.meta.errors.length > was || r.meta.orphaned.length > 0) return source;
  } catch {
    return source;
  }
  return fixed;
}

// A model sometimes names a statement one thing and refers to it by another (`s5t = …` listed as `z5t`), writes a
// statement no parent lists, names a part inside a list (`[t1 = TextContent("…")]`, which OpenUI does not read as a
// definition, so the part is lost), or leaves a call open inside a list. repair first closes such a call (balance), then
// re-links: inner names are dropped, so the part stays where it is written; when the references that resolve to nothing
// and the outermost unused statements are equal in number, each reference is renamed to the statement in the same order;
// statements still unused are placed in the root Card after the child written just before them, so the answer keeps the
// order the model wrote it in. A step is kept only if it leaves fewer such problems and no new parse error. A fully
// repaired program is shown as if it had been written right; what cannot be repaired is named by check(). A reply that
// is really cut off is left alone: its missing parts were never written.
export function repair(source: string, lib: GateLibrary = openuiChatLibrary): { program: string } {
  return { program: recover(source, lib).program };
}

// Kept below as the original stepwise structural helpers recover() builds on.
function legacyRepair(source: string, lib: GateLibrary = openuiChatLibrary): string {
  let program = attachSources(source, lib);
  const p = parserFor(lib);
  const read = (src: string) => {
    try {
      const m = p.parse(src).meta;
      return { m, n: m.unresolved.length + m.orphaned.length };
    } catch {
      return null;
    }
  };
  let best = read(program);
  if (best?.m.incomplete) {
    const closed = balance(program);
    const r = read(closed);
    if (r && !r.m.incomplete && r.m.errors.length <= best.m.errors.length) [best, program] = [r, closed];
  }
  // A nested list where one child is expected (`Card([a, [b, c], d])`) is dropped by the parser; flatten it in place.
  if (best && !best.m.incomplete && best.m.errors.some((e) => GOT_ARRAY.test(e.message))) {
    const flat = flatten(program, (src) => read(src));
    if (flat) [best, program] = [flat.read, flat.program];
  }
  if (best && !best.m.incomplete && best.m.errors.length > 0) {
    const fixedText = repairTextVariant(program);
    if (fixedText !== program) {
      const r = read(fixedText);
      if (r && r.m.errors.length < best.m.errors.length && r.n <= best.n) [best, program] = [r, fixedText];
    }
  }
  if (!best || best.n === 0 || best.m.incomplete) return program;
  const step = (next: string | null) => {
    const r = next === null ? null : read(next);
    if (r && best && r.n < best.n && r.m.errors.length <= best.m.errors.length) [best, program] = [r, next!];
  };
  step(unnest(program));
  const dangling = [...best.m.unresolved].sort((a, b) => firstUse(program, a) - firstUse(program, b));
  const loose = outermost(program, best.m.orphaned);
  if (dangling.length > 0 && dangling.length === loose.length) step(rename(program, new Map(dangling.map((d, i) => [d, loose[i]]))));
  // A source the model defined but did not list joins the root's sources; any other unused part goes in the card.
  const isSource = (n: string) => /^\s*\{/.test(statement(program, n).text);
  const sources = outermost(program, best.m.orphaned).filter(isSource);
  if (sources.length > 0) step(addSources(program, sources));
  const left = outermost(program, best.m.orphaned).filter((n) => !isSource(n));
  if (left.length > 0) {
    const placed = placeInRoot(sanitizeOrphanStatements(program, left, lib), left);
    if (placed) step(placed);
  }
  return program;
}

// The parser reports a list written where one child is expected as `... but got array` and leaves the whole list out.
// Lists are legitimately nested elsewhere (a Table's rows), so flatten only while the parser reports that error, one
// nested list at a time, and keep a step only if it leaves fewer parse errors and no more unplaced or unwritten parts.
const GOT_ARRAY = /but got array$/;

/** Start and end (the brackets themselves) of each list written directly inside another list, outside string literals. */
function nestedLists(src: string): Array<[number, number]> {
  const found: Array<[number, number]> = [];
  const open: Array<{ c: string; at: number; nested: boolean }> = [];
  let prev = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      LITERAL.lastIndex = i;
      const lit = LITERAL.exec(src);
      if (!lit || lit.index !== i) break;
      i += lit[0].length - 1;
      prev = '"';
      continue;
    }
    if (c in CLOSER) open.push({ c, at: i, nested: c === "[" && open[open.length - 1]?.c === "[" && (prev === "," || prev === "[") });
    else if (")]}".includes(c)) {
      const top = open.pop();
      if (top?.nested && c === "]") found.push([top.at, i]);
    }
    if (!/\s/.test(c)) prev = c;
  }
  return found.sort((a, b) => a[0] - b[0]);
}

/** The items of the list written at `start`..`end`, with every list nested inside it opened up too, as one comma-separated text. */
function itemsOf(src: string, start: number, end: number): string {
  let inner = src.slice(start + 1, end);
  // Outermost lists only, last first, so earlier offsets stay valid.
  const lists = nestedLists(`[${inner}]`);
  for (const [s, e] of lists.filter(([s, e]) => !lists.some(([a, b]) => a < s && b > e)).reverse()) {
    const items = itemsOf(`[${inner}]`, s, e);
    inner = inner.slice(0, s - 1) + items + inner.slice(e);
  }
  return inner.trim().replace(/,$/, "").trim();
}

function flatten<R extends { m: { errors: { message: string }[] }; n: number }>(
  program: string,
  read: (src: string) => R | null,
): { program: string; read: R } | null {
  let best = read(program);
  let changed = false;
  // Outermost lists first: opening one opens everything inside it, so the lists inside it are not tried on their own.
  for (let pass = 0; best && pass < 50; pass++) {
    const cur = best;
    if (!cur.m.errors.some((e) => GOT_ARRAY.test(e.message))) break;
    let next: { program: string; read: R } | null = null;
    const lists = nestedLists(program);
    for (const [start, end] of lists) {
      if (lists.some(([s, e]) => s < start && e > end)) continue;
      const inner = itemsOf(program, start, end);
      let head = program.slice(0, start);
      let tail = program.slice(end + 1);
      if (inner === "") {
        if (/^\s*,/.test(tail)) tail = tail.replace(/^\s*,/, "");
        else head = head.replace(/,\s*$/, "");
      }
      const src = head + inner + tail;
      const r = read(src);
      if (r && r.m.errors.length < cur.m.errors.length && r.n <= cur.n) {
        next = { program: src, read: r };
        break;
      }
    }
    if (!next) break;
    [program, best] = [next.program, next.read];
    changed = true;
  }
  return changed && best ? { program, read: best } : null;
}

const TEXT_SINGLE_ARG = /\b((?:Bold)?Text)(\s*\(\s*)("(?:[^"\\\n]|\\.)*")/g;

// A model sometimes writes 1-arg `Text("RTX 4060")` or `BoldText("RTX 4060")` instead of `Text("text", "RTX 4060")`.
// Rewrite outside string literals only when the first argument is not already "text" or "number".
function repairTextVariant(src: string): string {
  const fixChunk = (chunk: string) =>
    chunk.replace(TEXT_SINGLE_ARG, (full, fn, open, firstArg) =>
      firstArg === '"text"' || firstArg === '"number"' ? full : `${fn}${open}"text", ${firstArg}`,
    );
  let out = "";
  let last = 0;
  for (const m of src.matchAll(LITERAL)) {
    const prefix = src.slice(last, m.index);
    // Check if this string literal is immediately preceded by `Text(` or `BoldText(` outside any literal.
    const callPrefix = /\b(?:Bold)?Text(\s*\(\s*)$/.exec(prefix);
    if (callPrefix && m[0] !== '"text"' && m[0] !== '"number"') {
      out += fixChunk(prefix) + '"text", ' + m[0];
    } else {
      out += fixChunk(prefix) + m[0];
    }
    last = m.index + m[0].length;
  }
  return out + fixChunk(src.slice(last));
}


// A model sometimes prefixes a statement reference with `$` (`$w.city` where `w = ...` is a statement). OpenUI
// reads an undeclared `$w` as state and the gate refuses the whole reply. Replace it with the plain statement name
// outside string literals, unless `$name` is declared as state or used as a reactive form binding.
const DOLLAR_BINDING_PROPS: Record<string, string[]> = {
  Callout: ["visible"],
  Input: ["value"],
  TextArea: ["value"],
  Select: ["value"],
  DatePicker: ["value"],
  Slider: ["value"],
  CheckBoxGroup: ["value"],
  RadioGroup: ["value"],
  SwitchGroup: ["value"],
};

function dollarFormBindings(source: string, lib: GateLibrary): Set<string> {
  const names = new Set(Object.keys(DOLLAR_BINDING_PROPS).filter((name) => name in lib.components));
  const out = new Set<string>();
  if (names.size === 0) return out;
  const order = propertyOrder(lib);
  for (const call of findCalls(source, names)) {
    const props = order.get(call.name);
    if (!props) continue;
    const reactive = DOLLAR_BINDING_PROPS[call.name] ?? [];
    for (const [i, seg] of splitTop(source, call.open + 1, call.end).entries()) {
      const raw = source.slice(seg.start, seg.end);
      const named = /^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(raw);
      const prop = named ? named[1] : props[i];
      if (!prop || !reactive.includes(prop)) continue;
      for (const m of blankedSource(named ? named[2] : raw).matchAll(/\$([A-Za-z_]\w*)/g)) out.add(m[1]);
    }
  }
  return out;
}

function repairDollarNames(source: string, lib: GateLibrary): string {
  const statements = new Set(topStatements(source).map((s) => s.name));
  if (statements.size === 0) return source;
  const declared = new Set<string>();
  for (const m of blankedSource(source).matchAll(/(?:^|\n)[ \t]*\$([A-Za-z_]\w*)\s*=/g)) declared.add(m[1]);
  const bindings = dollarFormBindings(source, lib);
  const fix = (chunk: string) =>
    chunk.replace(/\$([A-Za-z_]\w*)/g, (full, name: string) =>
      statements.has(name) && !declared.has(name) && !bindings.has(name) ? name : full,
    );
  let out = "";
  let last = 0;
  for (let i = 0; i < source.length; ) {
    const c = source[i];
    if (c === '"' || c === "'") {
      out += fix(source.slice(last, i));
      const end = skipString(source, i);
      out += source.slice(i, end + 1);
      i = end + 1;
      last = i;
    } else i++;
  }
  return out + fix(source.slice(last));
}

const STRAY_TYPE_WORDS = new Set(["string", "number", "action", "text", "boolean"]);

function objectField(expr: string, field: string): string | null {
  const t = expr.trim();
  if (!t.startsWith("{")) return null;
  const close = matchBracket(t, 0);
  if (close !== t.length - 1) return null;
  for (const seg of splitTop(t, 1, close)) {
    const m = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z_]\w*))\s*:\s*([\s\S]+)$/.exec(seg.text);
    const key = m?.[1] ?? m?.[2] ?? m?.[3];
    if (m && key === field) return m[4].trim();
  }
  return null;
}

function hasLeftRight(expr: string): boolean {
  return objectField(expr, "left") !== null && objectField(expr, "right") !== null;
}

function isTotalRow(expr: string, stmts: Map<string, string>): boolean {
  const left = objectField(expr, "left");
  if (left === null) return false;
  const lit = stringLiteral(resolveExpr(left, stmts));
  return lit !== null && /^(?:grand\s+)?total\b|^jumlah\b/i.test(lit.trim());
}

function appendArrayItems(expr: string, extra: string[]): string | null {
  const t = expr.trim();
  if (!t.startsWith("[")) return null;
  const close = matchBracket(t, 0);
  if (close !== t.length - 1) return null;
  const inner = t.slice(1, close).trim();
  return "[" + (inner ? inner + ", " : "") + extra.join(", ") + "]";
}

function repairEntityLists(source: string, lib: GateLibrary): string {
  if (!("EntityList" in lib.components)) return source;
  let src = source;
  for (let pass = 0; pass < 40; pass++) {
    let changed = false;
    for (const call of findCalls(src, new Set(["EntityList"]))) {
      const segs = splitTop(src, call.open + 1, call.end);
      if (segs.length <= 1) continue;
      const args = segs.map((s) => s.text.trim());
      if (args.some((a) => /^[A-Za-z_]\w*\s*:/.test(a))) continue;
      const needs = args.length > 4 || args.slice(2).some((a) => stringLiteral(a) !== null);
      if (!needs) continue;
      const stmts = new Map(topStatements(src).map((s) => [s.name, rhsOf(s.text)] as const));
      let rowsExpr = args[0] ?? "[]";
      const sizeExpr = args[1];
      let headerExpr: string | undefined;
      let footerExpr: string | undefined;
      const headerStrings: string[] = [];
      const extraObjects: string[] = [];
      let ok = true;
      let localChange = false;
      for (let i = 2; i < args.length; i++) {
        const arg = args[i]!;
        const lit = stringLiteral(arg);
        if (lit !== null) {
          if (STRAY_TYPE_WORDS.has(lit)) {
            localChange = true;
            continue;
          }
          if (headerStrings.length < 2) {
            headerStrings.push(arg);
            localChange = true;
            continue;
          }
          ok = false;
          break;
        }
        const resolved = resolveExpr(arg, stmts);
        if (hasLeftRight(resolved)) {
          if (i === 2 && !headerExpr && headerStrings.length === 0) {
            headerExpr = arg;
            continue;
          }
          if (i === 3 && !footerExpr && extraObjects.length === 0) {
            footerExpr = arg;
            continue;
          }
          extraObjects.push(arg);
          localChange = true;
          continue;
        }
        if (i === 2 && !headerExpr && headerStrings.length === 0) {
          headerExpr = arg;
          continue;
        }
        if (i === 3 && !footerExpr) {
          footerExpr = arg;
          continue;
        }
        ok = false;
        break;
      }
      if (!ok || !localChange) continue;
      if (headerStrings.length > 0) {
        if (headerStrings.length !== 2 || headerExpr) continue;
        headerExpr = `{left: ${headerStrings[0]}, right: ${headerStrings[1]}}`;
      }
      const extraRows: string[] = [];
      for (const extra of extraObjects) {
        if (isTotalRow(resolveExpr(extra, stmts), stmts) && !footerExpr) footerExpr = extra;
        else extraRows.push(extra);
      }
      if (footerExpr && !headerExpr) {
        extraRows.push(footerExpr);
        footerExpr = undefined;
      }
      if (extraRows.length > 0) {
        const appended = appendArrayItems(rowsExpr, extraRows);
        if (appended === null) continue;
        rowsExpr = appended;
      }
      const out = [rowsExpr];
      if (sizeExpr !== undefined) out.push(sizeExpr);
      if (headerExpr) out.push(headerExpr);
      if (footerExpr) out.push(footerExpr);
      const replacement = "EntityList(" + out.join(", ") + ")";
      if (replacement === src.slice(call.start, call.end + 1)) continue;
      src = src.slice(0, call.start) + replacement + src.slice(call.end + 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return src;
}

const LITERAL = /"(?:[^"\\\n]|\\.)*"/g;
/** The program with every string literal emptied, so a name inside text is never taken for a reference. */
const code = (src: string) => src.replace(LITERAL, '""');
const firstUse = (src: string, name: string) => code(src).search(new RegExp(`\\b${name}\\b`));

/** The text of statement `name`, up to the next statement. */
function statement(src: string, name: string): { at: number; text: string } {
  const m = new RegExp(`^${name}\\s*=`, "m").exec(src);
  if (!m) return { at: -1, text: "" };
  const rest = src.slice(m.index + m[0].length);
  const next = rest.search(STATEMENT);
  return { at: m.index, text: next < 0 ? rest : rest.slice(0, next) };
}

/** The unused statements no other unused statement refers to, in the order they were written. */
function outermost(src: string, orphaned: readonly string[]): string[] {
  const bodies = orphaned.map((n) => code(statement(src, n).text));
  return orphaned
    .filter((n) => !bodies.some((b) => new RegExp(`\\b${n}\\b`).test(b)))
    .sort((a, b) => statement(src, a).at - statement(src, b).at);
}

/** Renames references outside string literals. */
function rename(src: string, names: Map<string, string>): string {
  const ref = new RegExp(`\\b(${[...names.keys()].join("|")})\\b`, "g");
  let out = "";
  let last = 0;
  for (const m of src.matchAll(LITERAL)) {
    out += src.slice(last, m.index).replace(ref, (n) => names.get(n)!) + m[0];
    last = m.index + m[0].length;
  }
  return out + src.slice(last).replace(ref, (n) => names.get(n)!);
}

// A model sometimes leaves a call open and closes the list around it (`TextContent("…",\n])`). OpenUI then reads the
// rest of the reply as part of that call, as if the reply were cut off. balance closes what was left open where a later
// closing bracket shows it ended (dropping a trailing comma). A closer with no opener, and brackets still open at the
// end (a reply really cut off), are left as they are.
const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
function balance(src: string): string {
  const open: string[] = [];
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"') {
      LITERAL.lastIndex = i;
      const lit = LITERAL.exec(src);
      if (!lit || lit.index !== i) return out + src.slice(i);
      out += lit[0];
      i += lit[0].length - 1;
      continue;
    }
    if (c in CLOSER) open.push(c);
    else if (")]}".includes(c)) {
      const at = open.map((o) => CLOSER[o]).lastIndexOf(c);
      if (at >= 0) {
        while (open.length - 1 > at) out = out.replace(/,\s*$/, "") + CLOSER[open.pop()!];
        open.pop();
      }
    }
    out += c;
  }
  return out;
}

// A name written inside a list or call, before a component: `[t1 = TextContent(`, `, f1 = FollowUpItem(`.
const INNER_NAME = /([[(,]\s*)[A-Za-z_]\w*\s*=\s*(?=[A-Z]\w*\s*\()/g;

/** Drops names written inside lists and calls, outside string literals. */
function unnest(src: string): string {
  let out = "";
  let last = 0;
  for (const m of src.matchAll(LITERAL)) {
    out += src.slice(last, m.index).replace(INNER_NAME, "$1") + m[0];
    last = m.index + m[0].length;
  }
  return out + src.slice(last).replace(INNER_NAME, "$1");
}

/** The program with `names` added to the root Card's sources list (a list of names), or given as its sources when the
 * Card has none; null otherwise. */
function addSources(src: string, names: string[]): string | null {
  const root = statement(src, "root");
  if (root.at < 0) return null;
  const from = src.indexOf(root.text, root.at);
  const list = /\],\s*\[([\w\s,]*)\]\s*\)\s*$/.exec(root.text);
  if (list) {
    const at = from + list.index + list[0].indexOf("[", 1) + 1 + list[1].length;
    return src.slice(0, at) + (list[1].trim() ? ", " : "") + names.join(", ") + src.slice(at);
  }
  const bare = /\]\s*\)\s*$/.exec(root.text);
  if (!bare) return null;
  const at = from + bare.index + 1;
  return src.slice(0, at) + `, [${names.join(", ")}]` + src.slice(at);
}

/** Puts names among the root Card's children, each after the child written just before it, or null if the root is not `Card([...]`. */
function placeInRoot(src: string, names: string[]): string | null {
  const open = /^root\s*=\s*Card\(\s*\[/m.exec(src);
  if (!open) return null;
  const start = open.index + open[0].length;
  const items: string[] = [];
  let depth = 1;
  let from = start;
  let end = -1;
  for (let i = start; i < src.length && end < 0; i++) {
    const c = src[i];
    if (c === '"') {
      LITERAL.lastIndex = i;
      const lit = LITERAL.exec(src);
      if (!lit || lit.index !== i) return null;
      i += lit[0].length - 1;
    } else if ("[({".includes(c)) depth++;
    else if ("])}".includes(c) && --depth === 0) end = i;
    if ((c === "," && depth === 1) || end === i) {
      items.push(src.slice(from, i).trim());
      from = i + 1;
    }
  }
  if (end < 0) return null;
  const kids = items.filter(Boolean);
  // An unnamed child is written on the root's own line.
  const at = (k: string) => (/^[A-Za-z_]\w*$/.test(k) ? statement(src, k).at : open.index);
  for (const name of names) {
    const mine = at(name);
    let after = -1;
    kids.forEach((k, i) => {
      const a = at(k);
      if (a >= 0 && a < mine && (after < 0 || a >= at(kids[after]))) after = i;
    });
    kids.splice(after + 1, 0, name);
  }
  return src.slice(0, start) + kids.join(", ") + src.slice(end);
}

export function check(source: string, partial = false, lib: GateLibrary = openuiChatLibrary): Verdict {
  // Antares' own first component set (v1, before native OpenUI) had a Stack root, which this library lacks (the
  // parser drops it); such a block is shown as source, labelled as such.
  if (/^\s*root\s*=\s*Stack\s*\(/.test(source)) return { ok: false, reason: "made by an earlier version of rich replies" };
  let r;
  try {
    r = parserFor(lib).parse(source);
  } catch {
    return { ok: false, reason: "parse error" };
  }
  const m = r.meta;
  let degraded: string | undefined;
  if (!r.root) return partial ? { ok: true } : { ok: false, reason: "no root" };
  if (r.root.typeName !== lib.root) return { ok: false, reason: `root must be ${lib.root}` };
  if (r.rootExpression) return { ok: false, reason: "computed root" };
  // An unknown component is dropped by the parser and only reported here; more text cannot fix it.
  const unknown = m.errors.find((e) => e.code === "unknown-component");
  if (unknown) return { ok: false, reason: "invalid: unknown-component" };
  if (!partial) {
    // An argument of the wrong type, or one too many, is dropped by OpenUI and the rest renders; showing the whole
    // answer as source for that hid good content (a model's SectionItem with one mistyped field). Any other parse error
    // (an unknown function, no root) still falls back to source.
    const fatal = m.errors.find((e) => !TOLERATED.has(e.code));
    if (fatal) return { ok: false, reason: `invalid: ${fatal.code}` };
    // What the renderer leaves out here is named in the note, and the source is one click away (Block.tsx).
    if (m.incomplete) degraded = "the reply was cut off";
    else if (m.unresolved.length > 0) degraded = "it refers to a part that was never written";
    else if (m.orphaned.length > 0) degraded = "a part was not placed in the card";
  }
  if (m.statementCount > MAX_STATEMENTS) return { ok: false, reason: "too many statements" };
  if (r.mutationStatements.length > 0) return { ok: false, reason: "mutations are not allowed" };
  const queryBad = queryProblem(r.queryStatements, partial) ?? (partial ? null : sourceQueryProblem(source));
  if (queryBad) return { ok: false, reason: queryBad };
  if (Object.keys(r.stateDeclarations).length > 0) return { ok: false, reason: "state is not allowed" };

  const known = new Set(Object.keys(lib.components));
  let nodes = 0;
  const visit = (v: unknown, depth: number, key = ""): string | null => {
    if (typeof v === "string") {
      if (v.length > MAX_TEXT) return "text too long";
      if (IMAGE_FIELD.test(key) && v.trim() !== "" && !imageUrlOk(v, partial)) return IMAGE_BAD;
      if (URL_FIELD.test(key) && !urlOk(v, partial)) return "links must be absolute http(s) addresses outside Antares";
      const bad = markdownProblem(v, partial);
      if (bad) return bad;
      return null;
    }
    if (Array.isArray(v)) {
      if (v.length > MAX_ARRAY) return "list too long";
      for (const x of v) {
        const bad = visit(x, depth, key);
        if (bad) return bad;
      }
      return null;
    }
    if (typeof v !== "object" || v === null) return null;
    const raw = v as Record<string, unknown>;
    const astKind = typeof raw.k === "string" ? raw.k : null;
    if (astKind) {
      // Runtime expressions (ternaries, inline components, Each, etc.) are checked with the same
      // string, link, image, depth and node rules as static trees.
      if (astKind === "Str") {
        return visit(typeof raw.v === "string" ? raw.v : "", depth, key);
      }
      if (astKind === "Comp") {
        const name = String(raw.name ?? "");
        if (known.has(name)) {
          if (++nodes > MAX_NODES) return "too many components";
          if (depth > MAX_DEPTH) return "nested too deeply";
          const mapped = raw.mappedProps && typeof raw.mappedProps === "object" ? raw.mappedProps as Record<string, unknown> : null;
          if (mapped) {
            for (const [k, val] of Object.entries(mapped)) {
              const inner = visit(val, depth + 1, k);
              if (inner) return inner;
            }
          } else if (Array.isArray(raw.args)) {
            for (const arg of raw.args) {
              const inner = visit(arg, depth + 1, "");
              if (inner) return inner;
            }
          }
          return null;
        }
        if (Array.isArray(raw.args)) {
          for (const arg of raw.args) {
            const inner = visit(arg, depth + 1, "");
            if (inner) return inner;
          }
        }
        return null;
      }
      if (astKind === "Arr") {
        const els = Array.isArray(raw.els) ? raw.els : [];
        if (els.length > MAX_ARRAY) return "list too long";
        for (const el of els) {
          const inner = visit(el, depth + 1, key);
          if (inner) return inner;
        }
        return null;
      }
      if (astKind === "Obj") {
        const entries = Array.isArray(raw.entries) ? raw.entries as Array<[string, unknown]> : [];
        if (entries.length > MAX_ARRAY) return "list too long";
        for (const [k, val] of entries) {
          const inner = visit(val, depth + 1, k);
          if (inner) return inner;
        }
        return null;
      }
      if (astKind === "Member") {
        const inner = visit(raw.obj, depth + 1, "");
        return inner;
      }
      if (astKind === "Index") {
        return visit(raw.obj, depth + 1, "") ?? visit(raw.index, depth + 1, "");
      }
      if (astKind === "RuntimeRef" || astKind === "Null" || astKind === "Raw") return null;
      if (astKind === "Call" && Array.isArray(raw.args)) {
        for (const arg of raw.args) {
          const inner = visit(arg, depth + 1, "");
          if (inner) return inner;
        }
        return null;
      }
      for (const [k, val] of Object.entries(raw)) {
        if (["k", "op", "field", "n", "type"].includes(k)) continue;
        const inner = visit(val, depth + 1, key);
        if (inner) return inner;
      }
      return null;
    }
    const n = v as Node;
    if (n.type === "element") {
      if (!known.has(String(n.typeName))) return `component ${String(n.typeName)}`;
      if (++nodes > MAX_NODES) return "too many components";
      if (depth > MAX_DEPTH) return "nested too deeply";
      for (const [k, val] of Object.entries(n.props ?? {})) {
        const inner = visit(val, depth + 1, k);
        if (inner) return inner;
      }
      return null;
    }
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const inner = visit(val, depth, k);
      if (inner) return inner;
    }
    return null;
  };
  const bad = visit(r.root, 1);
  if (bad) return { ok: false, reason: bad };
  return degraded ? { ok: true, degraded } : { ok: true };
}


/** True once a streaming program has at least one visible value to show; until then the app status stands in. */
export function streamingHasContent(source: string, lib: GateLibrary = openuiChatLibrary): boolean {
  try {
    const r = parserFor(lib).parse(source);
    return !!r?.root && collectVisible(r.root).some((s) => s.trim() !== "");
  } catch {
    return false;
  }
}

/** Whether a finished program holds a Query() (used to hide projected data on read-only pages). */
export function hasQueryStatements(source: string, lib: GateLibrary = openuiChatLibrary): boolean {
  try {
    return parserFor(lib).parse(source).queryStatements.length > 0;
  } catch {
    return false;
  }
}

/** Validate fetched query data against the same text, link and image rules before the Renderer sees it. */
export function sanitizeQueryData(data: unknown): unknown {
  let count = 0;
  const walk = (v: unknown, depth: number): unknown => {
    if (++count > MAX_VALUES) throw new Error("Live data has too many values");
    if (depth > MAX_DEPTH) throw new Error("Live data is nested too deeply");
    if (typeof v === "string") {
      if (v.length > MAX_TEXT) throw new Error("Live data text is too long");
      // A dangerous-looking prefix in plain text is just text; every sink (Markdown link/image, picture,
      // source, action) validates its own URL before using it. Only Markdown links/images are checked here.
      const bad = markdownProblem(v, false);
      if (bad) throw new Error("Live data was refused");
      return v;
    }
    if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
    if (Array.isArray(v)) {
      if (v.length > MAX_ARRAY) throw new Error("Live data list is too long");
      return v.map((x) => walk(x, depth + 1));
    }
    if (typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>);
      if (entries.length > MAX_ARRAY) throw new Error("Live data list is too long");
      const out: Record<string, unknown> = {};
      for (const [k, val] of entries) {
        // Define every key as an own data property: a JSON "__proto__" key must not change the prototype.
        Object.defineProperty(out, k, { value: walk(val, depth + 1), writable: true, enumerable: true, configurable: true });
      }
      return out;
    }
    return null;
  };
  return walk(data, 0);
}

// ---------------------------------------------------------------------------
// Finished-reply recovery (audit package C). Structural repair happens on the
// source text; the result is still an ordinary OpenUI program for the native
// Renderer. Every accepted candidate passes the same safety gate and may not
// drop visible content, remap sources or activate a previously unreachable
// control or link.

export type RecoveryOutcome = "clean" | "recovered" | "partial" | "rejected";

export interface RecoveryDiagnostic {
  code: string;
  message: string;
  component?: string;
  path?: string;
  statementId?: string;
}

export interface Recovery {
  ok: boolean;
  program: string;
  root: unknown;
  diagnostics: RecoveryDiagnostic[];
  outcome: RecoveryOutcome;
  verdict: Verdict;
  degraded?: string;
  reason?: string;
  fallback: string;
}

interface Seg {
  start: number;
  end: number;
  text: string;
}

interface TopStmt extends Seg {
  name: string;
  rawStart: number;
  lineEnd: number;
}

const CONTROL_COMPONENTS = new Set([
  "Button", "Buttons", "Form", "FormControl", "Input", "TextArea", "Select", "SelectItem", "DatePicker", "Slider",
  "CheckBoxGroup", "CheckBoxItem", "RadioGroup", "RadioItem", "SwitchGroup", "SwitchItem", "Chips", "ChipItem",
  "OptionCards", "OptionCard", "IconButton", "EditableTable", "FollowUpBlock", "FollowUpItem", "Tabs", "TabItem",
  "Accordion", "AccordionItem", "Carousel", "ListItem",
]);
const CONSUMED_CONTROL = new Set([
  "FormControl", "Input", "TextArea", "Select", "SelectItem", "Button", "Buttons", "Form", "OptionCards", "OptionCard",
  "Chips", "ChipItem", "CheckBoxGroup", "CheckBoxItem", "RadioGroup", "RadioItem", "SwitchGroup", "SwitchItem",
  "DatePicker", "Slider",
]);
const HEADINGS = new Set(["CardHeader", "InlineHeader"]);
const LIST_LIKE = new Set(["ListBlock", "FollowUpBlock", "Buttons"]);

const VALUE_CONTENT_TYPES = new Set(["Text", "BoldText", "MetricIndicatorInline", "MetricIndicatorWithStrikethrough", "Slice"]);

function collectContent(root: unknown): { all: string[]; byType: Map<string, string[]> } {
  const all: string[] = [];
  const byType = new Map<string, string[]>();
  const keyOk = (key: string, type: string) => {
    if (/^action/i.test(key)) return false;
    if (["k", "op", "field", "n", "type", "refType", "fn"].includes(key)) return false;
    if (key === "value") return VALUE_CONTENT_TYPES.has(type);
    if (STYLE_KEYS.has(key)) return false;
    if (/^src$|Src$/.test(key)) return false;
    return true;
  };
  const collectElement = (el: any): void => {
    if (!el || typeof el !== "object") return;
    const type = String(el.typeName);
    const own: string[] = [];
    const walkValue = (v: unknown, key: string): void => {
      if (typeof v === "string") {
        if (v.trim() !== "" && keyOk(key, type)) own.push(v);
        return;
      }
      if (typeof v === "number") {
        if (keyOk(key, type)) own.push(String(v));
        return;
      }
      if (Array.isArray(v)) {
        for (const x of v) walkValue(x, key);
        return;
      }
      if (!v || typeof v !== "object") return;
      const n = v as any;
      if (n.type === "element") {
        collectElement(n);
        return;
      }
      for (const [k, val] of Object.entries(n)) walkValue(val, k);
    };
    for (const [k, val] of Object.entries((el.props as any) ?? {})) walkValue(val, k);
    if (own.length > 0) {
      let arr = byType.get(type);
      if (!arr) {
        arr = [];
        byType.set(type, arr);
      }
      arr.push(...own);
      all.push(...own);
    }
  };
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const n = v as any;
    if (n.type === "element") {
      collectElement(n);
      return;
    }
    for (const val of Object.values(n)) walk(val);
  };
  walk(root);
  return { all, byType };
}

function isEmptyElement(el: any): boolean {
  if (!el || typeof el !== "object" || el.type !== "element") return true;
  const t = String(el.typeName);
  const p = (el.props as any) ?? {};
  if (t === "FollowUpItem") return typeof p.text === "string" && p.text.trim() === "";
  if (t === "Button") return typeof p.label === "string" && p.label.trim() === "";
  if (t === "ListItem") {
    const title = typeof p.title === "string" ? p.title : "";
    const subtitle = typeof p.subtitle === "string" ? p.subtitle : "";
    return title.trim() === "" && subtitle.trim() === "";
  }
  if (t === "TextContent" || t === "MarkDownRenderer") return typeof p.text === "string" && p.text.trim() === "";
  if (LIST_LIKE.has(t)) {
    const items = p.items ?? p.buttons;
    return !Array.isArray(items) || items.length === 0;
  }
  return false;
}

function emptyControlIssues(root: unknown): number {
  let n = 0;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const e = v as any;
    if (e.type === "element") {
      const t = String(e.typeName);
      const p = (e.props as any) ?? {};
      if (LIST_LIKE.has(t)) {
        const items = p.items ?? p.buttons ?? [];
        if (Array.isArray(items)) {
          if (items.length === 0) n++;
          for (const it of items) if (!it || isEmptyElement(it)) n++;
        }
      } else if (isEmptyElement(e)) n++;
      for (const val of Object.values(p)) walk(val);
      return;
    }
    for (const val of Object.values(v as any)) walk(val);
  };
  walk(root);
  return n;
}

function redundantIssues(root: unknown): number {
  const card = root as any;
  if (!card || card.type !== "element" || card.typeName !== "Card") return 0;
  const children = (card.props as any)?.children;
  if (!Array.isArray(children)) return 0;
  let n = 0;
  const seen = new Set<string>();
  for (const c of children) {
    if (c?.type === "element" && c.typeName === "ListBlock") {
      let sig = "";
      try {
        sig = JSON.stringify(c.props ?? {});
      } catch {
        sig = String(c);
      }
      if (seen.has(sig)) n++;
      else seen.add(sig);
    }
  }
  const meaningful = (c: any): boolean => {
    if (!c || c.type !== "element") return false;
    const t = String(c.typeName);
    if (HEADINGS.has(t)) return false;
    if (LIST_LIKE.has(t)) {
      const items = (c.props as any)?.items ?? (c.props as any)?.buttons;
      return Array.isArray(items) && items.length > 0;
    }
    if (t === "TextContent" || t === "MarkDownRenderer") {
      const s = (c.props as any)?.text;
      return typeof s === "string" && s.trim() !== "";
    }
    return true;
  };
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (c?.type === "element" && HEADINGS.has(String(c.typeName)) && !children.slice(i + 1).some(meaningful)) n++;
  }
  return n;
}

function tableProblems(root: unknown): number {
  let n = 0;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const e = v as Node;
    if (e.type === "element") {
      if (e.typeName === "Table") {
        const cols = (e.props as any)?.columns;
        if (!Array.isArray(cols)) n++;
        else {
          for (const col of cols) {
            const data = (col as any)?.props?.data;
            if (!Array.isArray(data)) n++;
          }
        }
      }
      for (const val of Object.values((e.props as any) ?? {})) walk(val);
      return;
    }
    for (const val of Object.values(v as any)) walk(val);
  };
  walk(root);
  return n;
}

interface ParseState {
  result: any;
  ok: boolean;
  errors: number;
  unresolved: number;
  orphaned: number;
  incomplete: boolean;
  states: number;
  tableBad: number;
  empties: number;
  redundant: number;
  content: string[];
  byType: Map<string, string[]>;
}

function parseState(source: string, parser: ReturnType<typeof createParser>, preparsed?: any): ParseState {
  let result: any = preparsed ?? null;
  if (preparsed === undefined) {
    try {
      result = parser.parse(source);
    } catch {
      result = null;
    }
  }
  if (!result?.root) {
    return {
      result,
      ok: false,
      errors: 1_000_000,
      unresolved: 1_000_000,
      orphaned: 1_000_000,
      incomplete: true,
      states: 1_000_000,
      tableBad: 1_000_000,
      empties: 1_000_000,
      redundant: 1_000_000,
      content: [],
      byType: new Map(),
    };
  }
  const meta = result.meta ?? {};
  const content = collectContent(result.root);
  return {
    result,
    ok: true,
    errors: Array.isArray(meta.errors) ? meta.errors.length : 0,
    unresolved: Array.isArray(meta.unresolved) ? meta.unresolved.length : 0,
    orphaned: Array.isArray(meta.orphaned) ? meta.orphaned.length : 0,
    incomplete: !!meta.incomplete,
    states: Object.keys(result.stateDeclarations ?? {}).length,
    tableBad: tableProblems(result.root),
    empties: emptyControlIssues(result.root),
    redundant: redundantIssues(result.root),
    content: content.all,
    byType: content.byType,
  };
}

function stateBetter(after: ParseState, before: ParseState): boolean {
  if (!after.ok) return false;
  if (after.errors !== before.errors) return after.errors < before.errors;
  if (after.incomplete !== before.incomplete) return !after.incomplete && before.incomplete;
  if (after.unresolved !== before.unresolved) return after.unresolved < before.unresolved;
  if (after.orphaned !== before.orphaned) return after.orphaned < before.orphaned;
  if (after.states !== before.states) return after.states < before.states;
  if (after.tableBad !== before.tableBad) return after.tableBad < before.tableBad;
  if (after.empties !== before.empties) return after.empties < before.empties;
  if (after.redundant !== before.redundant) return after.redundant < before.redundant;
  return false;
}

function stepContentOk(before: ParseState, after: ParseState, allowComponentChange = false): boolean {
  const afterAll = new Set(after.content);
  for (const v of before.content) if (!afterAll.has(v)) return false;
  if (allowComponentChange) return true;
  for (const [type, values] of before.byType) {
    if (values.length === 0) continue;
    const have = new Set(after.byType.get(type) ?? []);
    for (const v of new Set(values)) if (!have.has(v)) return false;
  }
  return true;
}

function selectLastCompleteProgram(source: string, lib: GateLibrary): string {
  const all = topStatements(source);
  const roots = all.filter((s) => s.name === "root");
  if (roots.length <= 1) return source;
  const parser = parserFor(lib);
  for (let i = roots.length - 1; i >= 0; i--) {
    const root = roots[i];
    const end = i + 1 < roots.length ? roots[i + 1].rawStart : source.length;
    // Latest definition of each name written in this version (before the next root if there is one).
    const defs = new Map<string, TopStmt>();
    for (const st of all) {
      if (st.name === "root" || st.rawStart >= end) continue;
      defs.set(st.name, st);
    }
    // The final root plus the latest statements it reaches, so a version that writes its root last keeps its parts.
    const chosen = new Map<number, TopStmt>([[root.rawStart, root]]);
    const queue = [root];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const st = queue.pop()!;
      for (const m of blankedSource(rhsOf(st.text)).matchAll(/\b([A-Za-z_]\w*)\b/g)) {
        const name = m[1];
        if (seen.has(name)) continue;
        seen.add(name);
        const def = defs.get(name);
        if (!def || chosen.has(def.rawStart)) continue;
        chosen.set(def.rawStart, def);
        queue.push(def);
      }
    }
    const candidate = [...chosen.values()].sort((a, b) => a.rawStart - b.rawStart).map((s) => s.text).join("\n");
    if (!candidate) continue;
    try {
      const r = parser.parse(candidate);
      const meta = r?.meta;
      const unresolved = Array.isArray(meta?.unresolved) ? meta.unresolved.length : 0;
      const readable = r?.root ? collectVisible(r.root).some((s) => s.trim() !== "") : false;
      if (r?.root && !meta?.incomplete && unresolved === 0 && readable) return candidate;
    } catch {
      // try an earlier program
    }
  }
  return source;
}

function recoverUncached(input: string, lib: GateLibrary = openuiChatLibrary): Recovery {
  const parser = parserFor(lib);
  const parse = (src: string): any => {
    try {
      return parser.parse(src);
    } catch {
      return null;
    }
  };
  const diagnosticsOf = (r: any): RecoveryDiagnostic[] =>
    (r?.meta?.errors ?? []).map((e: any) => ({
      code: String(e.code ?? "parse"),
      message: String(e.message ?? ""),
      component: e.component,
      path: e.path,
      statementId: e.statementId,
    }));
  let inputBefore = parse(input);
  let inputVerdict = check(input, false, lib);
  const inputDiagnostics = diagnosticsOf(inputBefore);
  let literalized = false;
  if (!inputVerdict.ok) {
    const inlined = inlineQueryUrlLiterals(input);
    if (inlined !== input) {
      const inlinedVerdict = check(inlined, false, lib);
      if (inlinedVerdict.ok) {
        input = inlined;
        inputBefore = parse(input);
        inputVerdict = inlinedVerdict;
        literalized = true;
      }
    }
  }
  const inputRecoverable =
    inputVerdict.ok ||
    /^invalid: (missing-required|null-required)$/.test(inputVerdict.reason) ||
    inputVerdict.reason === "state is not allowed";
  if (!inputRecoverable) {
    return {
      ok: false,
      program: input,
      root: inputBefore?.root ?? null,
      diagnostics: inputDiagnostics,
      outcome: "rejected",
      verdict: inputVerdict,
      reason: inputVerdict.ok ? "no readable content" : inputVerdict.reason,
      fallback: "",
    };
  }
  const inputState = parseState(input, parser, inputBefore);
  const inputClean =
    inputState.ok &&
    inputState.errors === 0 &&
    inputState.incomplete === false &&
    inputState.unresolved === 0 &&
    inputState.orphaned === 0 &&
    inputState.tableBad === 0 &&
    inputState.empties === 0 &&
    inputState.redundant === 0 &&
    inputVerdict.ok &&
    !inputVerdict.degraded;
  if (inputClean) {
    return {
      ok: true,
      program: input,
      root: inputBefore.root,
      diagnostics: inputDiagnostics,
      outcome: literalized ? "recovered" : "clean",
      verdict: inputVerdict,
      fallback: collectVisible(inputBefore?.root).join("\n"),
    };
  }
  const source = selectLastCompleteProgram(input, lib);
  const original = source;
  const before = source === input ? inputBefore : parse(source);
  const beforeVerdict = source === input ? inputVerdict : check(source, false, lib);
  const diagnostics = source === input ? inputDiagnostics : diagnosticsOf(before);
  const recoverable =
    beforeVerdict.ok ||
    /^invalid: (missing-required|null-required)$/.test(beforeVerdict.reason) ||
    beforeVerdict.reason === "state is not allowed";
  if (!recoverable) {
    return {
      ok: false,
      program: original,
      root: before?.root ?? null,
      diagnostics,
      outcome: "rejected",
      verdict: beforeVerdict,
      reason: beforeVerdict.reason,
      fallback: "",
    };
  }
  let program = original;
  let state = source === input ? inputState : parseState(program, parser);
  const fastContent = collectVisible(before?.root);
  if (
    state.ok &&
    state.errors === 0 &&
    state.incomplete === false &&
    state.unresolved === 0 &&
    state.orphaned === 0 &&
    state.tableBad === 0 &&
    state.empties === 0 &&
    state.redundant === 0 &&
    beforeVerdict.ok &&
    !beforeVerdict.degraded
  ) {
    return {
      ok: true,
      program: original,
      root: before.root,
      diagnostics,
      outcome: literalized ? "recovered" : "clean",
      verdict: beforeVerdict,
      fallback: fastContent.join("\n"),
    };
  }
  const accept = (candidate: string, allowComponentChange = false): boolean => {
    if (candidate === program) return false;
    const next = parseState(candidate, parser);
    if (!next.ok || !stateBetter(next, state)) return false;
    if (!stepContentOk(state, next, allowComponentChange)) return false;
    program = candidate;
    state = next;
    return true;
  };
  for (let pass = 0; pass < 12; pass++) {
    let changed = false;
    const apply = (fn: () => string, allowComponentChange = false) => {
      if (accept(fn(), allowComponentChange)) changed = true;
    };
    apply(() => attachSources(program, lib));
    apply(() => fixNamedArguments(program, lib));
    apply(() => repairDollarNames(program, lib));
    apply(() => repairEntityLists(program, lib));
    apply(() => repairTextVariant(program));
    apply(() => repairMissingClosers(program));
    apply(() => recoverForms(program, lib), true);
    apply(() => hoistInnerAssignments(program));
    apply(() => repairIconStrings(program, lib));
    apply(() => repairOptionalEnums(program, lib));
    apply(() => repairArrayProps(program, lib));
    apply(() => flattenTableColumns(program));
    apply(() => cleanEmptyControls(program));
    for (let inner = 0; inner < 32; inner++) {
      const repaired = legacyRepair(program, lib);
      if (!accept(repaired)) break;
      changed = true;
    }
    apply(() => recoverTables(program, lib), true);
    apply(() => cleanupRoot(program, lib));
    if (!changed) break;
  }
  const after = parse(program);
  const verdict = check(program, false, lib);
  if (!verdict.ok || !after?.root) {
    return {
      ok: false,
      program,
      root: after?.root ?? null,
      diagnostics,
      outcome: "rejected",
      verdict,
      reason: verdict.ok ? "no readable content" : verdict.reason,
      fallback: "",
    };
  }
  const reason = structuralReason(program, after.meta);
  const afterStrings = collectVisible(after.root);
  const beforeContent = collectContent(before?.root).all;
  const afterContent = collectContent(after.root).all;
  const sourceMappingOk = sourcesPreserved(before?.root, after.root);
  const contentOk = multisetContains(afterContent, beforeContent);
  const beforeCodes = new Set<string>((before?.meta?.errors ?? []).map((e: any) => String(e.code)));
  const newError = (after.meta.errors ?? []).some((e: any) => !beforeCodes.has(String(e.code)));
  const interactiveOk = multisetContains(collectInteractive(before?.root), collectInteractive(after.root));
  const hasBody = afterContent.length > 0 || afterStrings.length > 0;
  if (!contentOk || !sourceMappingOk || newError || !interactiveOk || !hasBody) {
    return {
      ok: false,
      program,
      root: after.root,
      diagnostics,
      outcome: "rejected",
      verdict,
      reason: !contentOk
        ? "repair would drop written content"
        : !sourceMappingOk
          ? "repair would change sources"
          : newError
            ? "repair introduced a new structure error"
            : !interactiveOk
              ? "repair would activate an unreachable control or link"
              : "no readable content",
      fallback: "",
    };
  }
  const outcome: RecoveryOutcome = reason ? "partial" : program !== original || literalized ? "recovered" : "clean";
  return {
    ok: true,
    program,
    root: after.root,
    diagnostics,
    outcome,
    verdict: reason ? { ok: true, degraded: reason } : { ok: true },
    degraded: reason,
    fallback: afterContent.join("\n"),
  };
}

const recoverCache = new WeakMap<object, Map<string, Recovery>>();
const RECOVER_CACHE_MAX = 64;

/** Checked finished-reply recovery, cached by program and library so re-mounting a scrolled rich reply is cheap. */
export function recover(input: string, lib: GateLibrary = openuiChatLibrary): Recovery {
  let bySource = recoverCache.get(lib);
  if (!bySource) {
    bySource = new Map();
    recoverCache.set(lib, bySource);
  }
  const hit = bySource.get(input);
  if (hit) return hit;
  const got = recoverUncached(input, lib);
  if (bySource.size >= RECOVER_CACHE_MAX) {
    const first = bySource.keys().next().value;
    if (first !== undefined) bySource.delete(first);
  }
  bySource.set(input, got);
  return got;
}

export const finish = recover;

function structuralReason(_program: string, meta: any): string | undefined {
  if (meta.incomplete) return "the reply was cut off";
  if (meta.unresolved.length > 0) return "it refers to a part that was never written";
  if (meta.orphaned.length > 0) return "a part was not placed in the card";
  return undefined;
}

function skipString(src: string, i: number): number {
  const q = src[i];
  let j = i + 1;
  while (j < src.length) {
    if (src[j] === "\\") {
      j += 2;
      continue;
    }
    if (src[j] === q) return j;
    j++;
  }
  return src.length - 1;
}

const PAIR: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set([")", "]", "}"]);

export function matchBracket(src: string, open: number): number {
  if (!(src[open] in PAIR)) return -1;
  const stack: string[] = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = skipString(src, i);
      continue;
    }
    if (c in PAIR) stack.push(PAIR[c]);
    else if (CLOSERS.has(c)) {
      if (c === stack[stack.length - 1]) {
        stack.pop();
        if (stack.length === 0) return i;
      }
    }
  }
  return -1;
}

export function splitTop(src: string, start: number, end: number): Seg[] {
  const out: Seg[] = [];
  let depth = 0;
  let segStart = start;
  const push = (a: number, b: number) => {
    let s = a;
    let e = b;
    while (s < e && /\s/.test(src[s])) s++;
    while (e > s && /\s/.test(src[e - 1])) e--;
    if (e > s) out.push({ start: s, end: e, text: src.slice(s, e) });
  };
  for (let i = start; i < end; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = Math.min(skipString(src, i), end - 1);
      continue;
    }
    if (c in PAIR) depth++;
    else if (CLOSERS.has(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && (c === "," || c === "\n")) {
      push(segStart, i);
      segStart = i + 1;
    }
  }
  push(segStart, end);
  return out;
}

export function findCalls(src: string, names?: Set<string>): Array<{ name: string; start: number; open: number; end: number }> {
  const calls: Array<{ name: string; start: number; open: number; end: number }> = [];
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = skipString(src, i) + 1;
      continue;
    }
    const prev = i > 0 ? src[i - 1] : "";
    if (/[A-Za-z_]/.test(c) && (i === 0 || !/[A-Za-z0-9_$.@"']/.test(prev))) {
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      const name = src.slice(i, j);
      let k = j;
      while (k < src.length && /\s/.test(src[k])) k++;
      if (src[k] === "(" && (!names || names.has(name))) {
        const close = matchBracket(src, k);
        if (close >= 0) calls.push({ name, start: i, open: k, end: close });
      }
      i = j;
      continue;
    }
    i++;
  }
  return calls;
}

function blankRange(chars: string[], from: number, to: number) {
  for (let i = Math.max(0, from); i < Math.min(chars.length, to); i++) if (chars[i] !== "\n") chars[i] = " ";
}

export function blankedSource(src: string, ranges: Array<[number, number]> = []): string {
  const chars = src.split("");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const e = skipString(src, i);
      blankRange(chars, i, e + 1);
      i = e;
    }
  }
  for (const [a, b] of ranges) blankRange(chars, a, b);
  return chars.join("");
}

function countName(src: string, name: string, ranges: Array<[number, number]> = []): number {
  const code = blankedSource(src, ranges);
  let count = 0;
  for (const m of code.matchAll(new RegExp("\\b" + name + "\\b", "g"))) {
    const at = m.index ?? 0;
    let before = at - 1;
    while (before >= 0 && /\s/.test(code[before])) before--;
    if (code[before] === ".") continue;
    let after = at + name.length;
    while (after < code.length && /\s/.test(code[after])) after++;
    if (code[after] === ":" && code[before] !== "?") {
      const lineStart = code.lastIndexOf("\n", at - 1) + 1;
      const atLineStart = code.slice(lineStart, at).trim() === "";
      if (atLineStart || code[before] === "{" || code[before] === "," || code[before] === "(") continue;
    }
    count++;
  }
  return count;
}

export function topStatements(src: string): TopStmt[] {
  const out: TopStmt[] = [];
  const push = (rawStart: number, rawEnd: number) => {
    let a = rawStart;
    let b = rawEnd;
    while (a < b && /\s/.test(src[a])) a++;
    while (b > a && /\s/.test(src[b - 1])) b--;
    if (b <= a) return;
    const text = src.slice(a, b);
    const m = /^([A-Za-z_]\w*)\s*=/.exec(text);
    if (!m) return;
    out.push({ name: m[1], start: a, end: b, text, rawStart, lineEnd: Math.min(src.length, rawEnd + 1) });
  };
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = skipString(src, i);
      continue;
    }
    if (c in PAIR) stack.push(c);
    else if (CLOSERS.has(c)) stack.pop();
    else if (c === "\n" && stack.length === 0) {
      push(start, i);
      start = i + 1;
    }
  }
  push(start, src.length);
  return out;
}

export function rhsOf(text: string): string {
  const eq = text.indexOf("=");
  return eq < 0 ? "" : text.slice(eq + 1).trim();
}

export function stringLiteral(text: string): string | null {
  const t = text.trim();
  if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') {
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  }
  if (t.length >= 2 && t[0] === "'" && t[t.length - 1] === "'") {
    let out = "";
    for (let i = 1; i < t.length - 1; i++) {
      const c = t[i];
      if (c === "\\" && i + 1 < t.length - 1) {
        const n = t[++i];
        out += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
      } else out += c;
    }
    return out;
  }
  return null;
}

const propOrderCache = new WeakMap<object, Map<string, string[]>>();
function propertyOrder(lib: GateLibrary): Map<string, string[]> {
  let cached = propOrderCache.get(lib);
  if (cached) return cached;
  cached = new Map();
  try {
    const schema = lib.toJSONSchema() as any;
    const defs = schema.$defs ?? schema.definitions ?? {};
    for (const name of Object.keys(lib.components)) {
      const d = defs[name];
      if (d?.properties) cached.set(name, Object.keys(d.properties));
    }
  } catch {
    // ignore
  }
  propOrderCache.set(lib, cached);
  return cached;
}

interface ArgSpec {
  name: string;
  required: boolean;
  enumValues?: string[];
  defaultValue?: string;
  icon: boolean;
  array: boolean;
}

const argSpecCache = new WeakMap<object, Map<string, ArgSpec[]>>();
function argSpecs(lib: GateLibrary): Map<string, ArgSpec[]> {
  let cached = argSpecCache.get(lib);
  if (cached) return cached;
  cached = new Map();
  try {
    const schema = lib.toJSONSchema() as any;
    const defs = schema.$defs ?? schema.definitions ?? {};
    for (const name of Object.keys(lib.components)) {
      const d = defs[name];
      if (!d?.properties) continue;
      const req = new Set<string>(Array.isArray(d.required) ? d.required : []);
      const specs: ArgSpec[] = [];
      for (const [prop, raw] of Object.entries(d.properties as Record<string, any>)) {
        const p = raw && typeof raw === "object" ? raw : {};
        const refs = [p.$ref, ...(Array.isArray(p.anyOf) ? p.anyOf.map((x: any) => x?.$ref) : [])].filter(Boolean);
        const enums = Array.isArray(p.enum) ? p.enum.filter((x: any) => typeof x === "string") as string[] : undefined;
        const defaultValue = enums && typeof p.default === "string" && enums.includes(p.default) ? p.default : undefined;
        specs.push({
          name: prop,
          required: req.has(prop) && defaultValue === undefined,
          enumValues: enums && enums.length > 0 ? enums : undefined,
          defaultValue,
          icon: refs.some((r: string) => /(?:^|\/)Icon$/.test(r)),
          array: p.type === "array" || (Array.isArray(p.anyOf) && p.anyOf.some((x: any) => x?.type === "array")),
        });
      }
      cached.set(name, specs);
    }
  } catch {
    // ignore
  }
  argSpecCache.set(lib, cached);
  return cached;
}

function replaceArgValue(source: string, seg: Seg, prop: ArgSpec | undefined, value: string): string | null {
  if (!prop) return null;
  const raw = source.slice(seg.start, seg.end);
  const named = /^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(raw);
  if (named) {
    if (named[1] !== prop.name) return null;
    const valueRaw = named[2];
    const at = seg.start + raw.length - valueRaw.length;
    return source.slice(0, at) + value + source.slice(seg.end);
  }
  const trimmed = raw.trim();
  const at = seg.start + raw.indexOf(trimmed);
  return source.slice(0, at) + value + source.slice(at + trimmed.length);
}

const ICON_CATEGORIES = new Set([
  "accessibility", "account", "animals", "arrows", "brands", "buildings", "charts", "communication", "connectivity",
  "cursors", "design", "development", "devices", "emoji", "files", "finance", "food-beverage", "gaming", "home",
  "layout", "mail", "math", "medical", "multimedia", "nature", "navigation", "notifications", "people", "photography",
  "science", "seasons", "security", "shapes", "shopping", "social", "sports", "sustainability", "text", "time", "tools",
  "transportation", "travel", "weather",
]);

function iconCategory(name: string): string {
  const n = name.toLowerCase();
  const rules: Array<[RegExp, string]> = [
    [/copy|clipboard|file|folder|document|archive|save|disk/, "files"],
    [/skip|arrow|chevron|move|forward|back|refresh|rotate|undo|redo/, "arrows"],
    [/clock|timer|calendar|hourglass|history/, "time"],
    [/dollar|coin|currency|wallet|credit|bank|money|price/, "finance"],
    [/shield|lock|key|check|success|alert|warning|ban|x-circle|circle-x/, "security"],
    [/user|people|person|contact|group/, "account"],
    [/mail|inbox|send/, "mail"],
    [/phone|device|monitor|screen|laptop|cpu|server/, "devices"],
    [/code|terminal|git|branch|bug/, "development"],
    [/chart|graph|trending|activity|pulse|gauge/, "charts"],
    [/heart|medical|health|pill|stethoscope/, "medical"],
    [/star|heart|smile|emoji/, "emoji"],
    [/home|house|building|office/, "home"],
    [/truck|car|bus|train|plane|ship|bike/, "transportation"],
    [/cart|bag|shop|store|tag/, "shopping"],
    [/globe|map|pin|compass|navigation/, "navigation"],
    [/bell|notification/, "notifications"],
    [/wifi|signal|network|bluetooth/, "connectivity"],
    [/sun|cloud|rain|snow|wind|moon/, "weather"],
    [/leaf|tree|flower|plant/, "nature"],
  ];
  for (const [re, category] of rules) if (re.test(n) && ICON_CATEGORIES.has(category)) return category;
  return "shapes";
}

function repairIconStrings(source: string, lib: GateLibrary): string {
  const specs = argSpecs(lib);
  const names = new Set(specs.keys());
  let src = source;
  for (let pass = 0; pass < 80; pass++) {
    let changed = false;
    for (const call of findCalls(src, names)) {
      const args = specs.get(call.name)!;
      const segs = splitTop(src, call.open + 1, call.end);
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        const raw = src.slice(seg.start, seg.end);
        const named = /^([A-Za-z_]\w*)\s*:/.exec(raw);
        const prop = named ? args.find((a) => a.name === named[1]) : args[i];
        if (!prop?.icon) continue;
        const valueRaw = named ? raw.slice(raw.indexOf(":") + 1).trim() : raw.trim();
        const lit = stringLiteral(valueRaw);
        if (lit === null) continue;
        const replacement = "Icon(" + valueRaw + ", " + JSON.stringify(iconCategory(lit)) + ")";
        const next = replaceArgValue(src, seg, prop, replacement);
        if (next && next !== src) {
          src = next;
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
    if (!changed) break;
  }
  return src;
}

function repairOptionalEnums(source: string, lib: GateLibrary): string {
  const specs = argSpecs(lib);
  const names = new Set(specs.keys());
  const parser = parserFor(lib);
  const badness = (src: string): number => {
    try {
      const m = parser.parse(src).meta;
      return m.errors.length * 1000 + m.unresolved.length * 10 + m.orphaned.length;
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  };
  let src = source;
  for (let pass = 0; pass < 80; pass++) {
    let changed = false;
    for (const call of findCalls(src, names)) {
      const args = specs.get(call.name)!;
      const segs = splitTop(src, call.open + 1, call.end);
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        const raw = src.slice(seg.start, seg.end);
        const named = /^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(raw);
        const prop = named ? args.find((a) => a.name === named[1]) : args[i];
            if (!prop || prop.required || !prop.enumValues?.length || call.name === "Col") continue;
        const valueRaw = named ? named[2].trim() : raw.trim();
        const lit = stringLiteral(valueRaw);
        if (lit === null || prop.enumValues.includes(lit)) continue;
        const fallback = prop.defaultValue ?? prop.enumValues[0];
        let next = replaceArgValue(src, seg, prop, JSON.stringify(fallback));
        if (!named && !prop.required) {
          const inserted = replaceArgValue(src, seg, prop, JSON.stringify(fallback) + ", " + valueRaw);
          if (inserted && next && badness(inserted) < badness(next)) next = inserted;
        }
        if (next && next !== src) {
          src = next;
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
    if (!changed) break;
  }
  return src;
}

function repairArrayProps(source: string, lib: GateLibrary): string {
  const specs = argSpecs(lib);
  const names = new Set(specs.keys());
  let src = source;
  for (let pass = 0; pass < 60; pass++) {
    let changed = false;
    for (const call of findCalls(src, names)) {
      const args = specs.get(call.name)!;
      const segs = splitTop(src, call.open + 1, call.end);
      const stmts = new Map(topStatements(src).map((s) => [s.name, rhsOf(s.text)] as const));
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        const raw = src.slice(seg.start, seg.end);
        const named = /^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(raw);
        const prop = named ? args.find((a) => a.name === named[1]) : args[i];
        if (!prop?.array) continue;
        const valueRaw = named ? named[2].trim() : raw.trim();
        const resolved = resolveExpr(valueRaw, stmts);
        if (resolved.startsWith("[") || arrayLiteralItems(resolved) !== null) continue;
        if (!leadingCall(resolved)) continue;
        const next = replaceArgValue(src, seg, prop, "[" + valueRaw + "]");
        if (next && next !== src) {
          src = next;
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
    if (!changed) break;
  }
  return src;
}

function resolveExpr(expr: string, stmts: Map<string, string>, seen = new Set<string>()): string {
  let t = expr.trim();
  while (/^[A-Za-z_]\w*$/.test(t) && stmts.has(t) && !seen.has(t)) {
    seen.add(t);
    t = (stmts.get(t) ?? "").trim();
  }
  return t;
}

function arrayLiteralItems(expr: string): string[] | null {
  const t = expr.trim();
  if (!t.startsWith("[")) return null;
  const close = matchBracket(t, 0);
  if (close !== t.length - 1) return null;
  return splitTop(t, 1, close).map((s) => s.text);
}

function resolvedArrayItems(expr: string, stmts: Map<string, string>, seen = new Set<string>()): string[] | null {
  const resolved = resolveExpr(expr, stmts, seen);
  const items = arrayLiteralItems(resolved);
  if (!items) return null;
  const out: string[] = [];
  for (const raw of items) {
    const item = raw.trim();
    const inner = resolveExpr(item, stmts, new Set(seen));
    const nested = arrayLiteralItems(inner);
    if (nested) {
      const sub = resolvedArrayItems(item, stmts, new Set(seen));
      if (sub) out.push(...sub);
      else out.push(...nested);
    } else out.push(item);
  }
  return out;
}

function flattenTableColumns(source: string): string {
  let src = source;
  for (let pass = 0; pass < 40; pass++) {
    let changed = false;
    for (const call of findCalls(src, new Set(["Table"]))) {
      const args = splitTop(src, call.open + 1, call.end);
      if (args.length === 0) continue;
      const first = args[0];
      const raw = first.text.trim();
      if (!raw.startsWith("[")) continue;
      const open = first.start + src.slice(first.start, first.end).indexOf("[");
      const close = matchBracket(src, open);
      if (close < 0) continue;
      const stmts = new Map(topStatements(src).map((s) => [s.name, rhsOf(s.text)] as const));
      const items = splitTop(src, open + 1, close);
      const hasNested = items.some((item) => {
        const inner = resolveExpr(item.text, stmts);
        return inner !== item.text.trim() && arrayLiteralItems(inner) !== null || arrayLiteralItems(inner) !== null && item.text.trim().startsWith("[");
      });
      if (!hasNested) continue;
      const expanded = resolvedArrayItems(src.slice(open, close + 1), stmts);
      if (!expanded) continue;
      if (items.length === 1 && /^[A-Za-z_]\w*$/.test(items[0].text.trim()) && arrayLiteralItems(resolveExpr(items[0].text, stmts))) {
        src = src.slice(0, open) + items[0].text.trim() + src.slice(close + 1);
      } else {
        const replacement = "[" + expanded.join(", ") + "]";
        src = src.slice(0, open) + replacement + src.slice(close + 1);
      }
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return src;
}

function analyzeColumn(raw: string, stmts: Map<string, string>): { label: string; values: string[]; array: boolean } | null {
  const expr = resolveExpr(raw, stmts);
  const c = leadingCall(expr, "Col");
  if (!c || c.args.length < 2) return null;
  const labelExpr = resolveExpr(c.args[0] ?? "", stmts);
  if (/^[A-Za-z_]\w*$/.test(labelExpr)) return null;
  const labelLit = stringLiteral(labelExpr);
  const label = labelLit !== null ? labelLit : cellText(labelExpr);
  const dataExpr = c.args[1] ?? "";
  const dataResolved = resolveExpr(dataExpr, stmts);
  if (!dataResolved || /^[A-Za-z_]\w*$/.test(dataResolved)) return null;
  const dataItems = arrayLiteralItems(dataResolved);
  if (dataItems === null && stringLiteral(dataResolved) === null && !/^(?:-?\d+(?:\.\d+)?|true|false|null)$/.test(dataResolved)) return null;
  if (dataItems !== null) {
    const values = dataItems.map((rawItem) => {
      const item = resolveExpr(rawItem, stmts);
      const lit = stringLiteral(item);
      return lit !== null ? lit : cellText(item);
    });
    return { label, values, array: true };
  }
  let args = c.args.slice(1);
  if (args.length >= 2) {
    const last = stringLiteral(resolveExpr(args[args.length - 1], stmts));
    if (last === "string" || last === "number" || last === "action") args = args.slice(0, -1);
  }
  const values = args.map((rawArg) => {
    const item = resolveExpr(rawArg, stmts);
    const lit = stringLiteral(item);
    return lit !== null ? lit : cellText(item);
  });
  return { label, values, array: false };
}

function fixNamedArguments(source: string, lib: GateLibrary): string {
  let src = source;
  const order = propertyOrder(lib);
  const names = new Set(order.keys());
  for (let pass = 0; pass < 80; pass++) {
    let changed = false;
    for (const call of findCalls(src, names)) {
      const props = order.get(call.name)!;
      const segs = splitTop(src, call.open + 1, call.end);
      const positional: string[] = [];
      const named = new Map<string, string>();
      let hasNamed = false;
      let bad = false;
      for (const seg of segs) {
        const m = /^([A-Za-z_]\w*)\s*:\s*([\s\S]+)$/.exec(seg.text);
        if (m) {
          if (!props.includes(m[1]) || named.has(m[1])) {
            bad = true;
            break;
          }
          named.set(m[1], m[2].trim());
          hasNamed = true;
        } else positional.push(seg.text);
      }
      if (!hasNamed || bad) continue;
      const slots: Array<string | undefined> = Array(props.length).fill(undefined);
      let conflict = false;
      positional.forEach((v, i) => {
        if (i >= props.length || slots[i] !== undefined) conflict = true;
        else slots[i] = v;
      });
      for (const [k, v] of named) {
        const i = props.indexOf(k);
        if (i < 0 || slots[i] !== undefined) conflict = true;
        else slots[i] = v;
      }
      if (conflict) continue;
      let last = slots.length - 1;
      while (last >= 0 && slots[last] === undefined) last--;
      const args = slots.slice(0, last + 1).map((v) => (v === undefined ? "null" : v));
      const replacement = call.name + "(" + args.join(", ") + ")";
      src = src.slice(0, call.start) + replacement + src.slice(call.end + 1);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return src;
}

interface InnerDef {
  name: string;
  nameStart: number;
  end: number;
  rhs: string;
}

function findInnerDefs(src: string): InnerDef[] {
  const defs: InnerDef[] = [];
  const stack: string[] = [];
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = skipString(src, i) + 1;
      continue;
    }
    if (c in PAIR) {
      stack.push(c);
      i++;
      continue;
    }
    if (CLOSERS.has(c)) {
      stack.pop();
      i++;
      continue;
    }
    if (stack.length > 0 && /[A-Za-z_]/.test(c) && (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1]))) {
      const m = /^([A-Za-z_]\w*)[ \t]*=[ \t]*(?=[A-Z][A-Za-z0-9_]*[ \t]*\()/.exec(src.slice(i));
      if (m) {
        const name = m[1];
        const rhsStart = i + m[0].length;
        const paren = src.indexOf("(", rhsStart);
        const close = matchBracket(src, paren);
        if (close >= 0) {
          defs.push({ name, nameStart: i, end: close + 1, rhs: src.slice(rhsStart, close + 1) });
          i = close + 1;
          continue;
        }
      }
      let j = i + 1;
      while (j < src.length && /[A-Za-z0-9_]/.test(src[j])) j++;
      i = j;
      continue;
    }
    i++;
  }
  return defs;
}

function hoistInnerAssignments(source: string): string {
  const defs = findInnerDefs(source);
  if (defs.length === 0) return source;
  const stmts = topStatements(source);
  const topNames = new Set(stmts.map((s) => s.name));
  const byName = new Map<string, InnerDef[]>();
  for (const d of defs) {
    const list = byName.get(d.name) ?? [];
    list.push(d);
    byName.set(d.name, list);
  }
  const replacements: Array<{ start: number; end: number; text: string }> = [];
  const appended: string[] = [];
  for (const [name, list] of byName) {
    const same = list.every((d) => d.rhs.trim() === list[0].rhs.trim());
    const occurrences = countName(
      source,
      name,
      list.map((d) => [d.nameStart, d.nameStart + d.name.length] as [number, number]),
    );
    let useRef = false;
    if (same) {
      if (topNames.has(name)) {
        const existing = stmts.find((s) => s.name === name)!;
        useRef = rhsOf(existing.text) === list[0].rhs.trim();
      } else if (occurrences > 0) {
        useRef = true;
        appended.push(name + " = " + list[0].rhs.trim());
      }
    }
    for (const d of list) {
      replacements.push({ start: d.nameStart, end: d.end, text: useRef ? name : d.rhs.trim() });
    }
  }
  replacements.sort((a, b) => b.start - a.start);
  let out = source;
  for (const r of replacements) out = out.slice(0, r.start) + r.text + out.slice(r.end);
  if (appended.length > 0) out = out.replace(/\s*$/, "") + "\n\n" + appended.join("\n") + "\n";
  return out;
}

interface LeadingCall {
  name: string;
  args: string[];
  open: number;
  close: number;
}

function leadingCall(text: string, expected?: string): LeadingCall | null {
  const m = /^\s*([A-Z][A-Za-z0-9_]*)\s*\(/.exec(text);
  if (!m) return null;
  if (expected && m[1] !== expected) return null;
  const open = text.indexOf("(", m.index);
  const close = matchBracket(text, open);
  if (close < 0) return null;
  const args = splitTop(text, open + 1, close).map((s) => s.text);
  return { name: m[1], args, open, close };
}

function resolvesToCall(src: string, expr: string, expected: string): boolean {
  const t = expr.trim();
  if (leadingCall(t, expected)) return true;
  if (/^[A-Za-z_]\w*$/.test(t)) {
    const st = topStatements(src).find((s) => s.name === t);
    return !!st && !!leadingCall(rhsOf(st.text), expected);
  }
  return false;
}

function inertMarkdown(text: string): string {
  return text
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/</g, "\\<")
    .replace(/>/g, "\\>")
    .replace(/https?:\/\//gi, (m) => m.replace(":", "\\:"))
    .replace(/www\./gi, (m) => m.replace(".", "\\."));
}

function formText(source: string, args: string[], refs: Set<string>): string {
  const question = args[0] ? stringLiteral(args[0]) : null;
  const stmts = new Map(topStatements(source).map((s) => [s.name, s] as const));
  const lines: string[] = [];
  if (question !== null && question.trim()) lines.push(question.trim());
  const fieldsExpr = args[2] ?? "";
  const list = (() => {
    const t = fieldsExpr.trim();
    if (t.startsWith("[")) {
      const close = matchBracket(t, 0);
      if (close > 0) return splitTop(t, 1, close).map((s) => s.text);
      return [];
    }
    if (/^[A-Za-z_]\w*$/.test(t) && stmts.has(t)) {
      refs.add(t);
      const rhs = rhsOf(stmts.get(t)!.text);
      if (rhs.startsWith("[")) {
        const close = matchBracket(rhs, 0);
        if (close > 0) return splitTop(rhs, 1, close).map((s) => s.text);
      }
    }
    return [];
  })();
  for (const f of list) {
    let expr = f.trim();
    if (/^[A-Za-z_]\w*$/.test(expr) && stmts.has(expr)) {
      refs.add(expr);
      expr = rhsOf(stmts.get(expr)!.text);
    }
    const fc = leadingCall(expr, "FormControl");
    if (!fc) continue;
    const label = fc.args[0] ? stringLiteral(fc.args[0]) ?? "" : "";
    const hint = fc.args[2] ? stringLiteral(fc.args[2]) ?? "" : "";
    let inputExpr = (fc.args[1] ?? "").trim();
    let placeholder = "";
    if (/^[A-Za-z_]\w*$/.test(inputExpr) && stmts.has(inputExpr)) {
      refs.add(inputExpr);
      inputExpr = rhsOf(stmts.get(inputExpr)!.text);
    }
    const inp = leadingCall(inputExpr);
    if (inp && (inp.name === "Input" || inp.name === "TextArea")) placeholder = inp.args[1] ? stringLiteral(inp.args[1]) ?? "" : "";
    let line = label.trim();
    if (line && placeholder.trim()) line += ": " + placeholder.trim();
    else if (!line && placeholder.trim()) line = placeholder.trim();
    if (hint.trim()) line = line ? line + " — " + hint.trim() : hint.trim();
    if (line) lines.push(line);
  }
  return lines.join("\n\n");
}

function isMalformedForm(source: string, args: string[]): boolean {
  if (!args[0] || stringLiteral(args[0]) === null) return true;
  const buttons = args[1] ?? "";
  if (!resolvesToCall(source, buttons, "Buttons")) return true;
  const fields = (args[2] ?? "").trim();
  if (!fields) return true;
  if (fields.startsWith("[")) {
    const close = matchBracket(fields, 0);
    return close !== fields.length - 1;
  }
  if (/^[A-Za-z_]\w*$/.test(fields)) {
    const st = topStatements(source).find((s) => s.name === fields);
    if (!st) return true;
    const rhs = rhsOf(st.text);
    return !(rhs.startsWith("[") && matchBracket(rhs, 0) === rhs.length - 1);
  }
  return true;
}

function pruneConsumed(source: string, refs: Set<string>): string {
  let src = source;
  for (let pass = 0; pass < 20; pass++) {
    let removed = false;
    const stmts = topStatements(src);
    for (const st of stmts) {
      if (!refs.has(st.name)) continue;
      const call = leadingCall(rhsOf(st.text));
      if (!call || !CONSUMED_CONTROL.has(call.name)) continue;
      if (countName(src, st.name, [[st.start, st.start + st.name.length]]) !== 0) continue;
      src = src.slice(0, st.rawStart) + src.slice(st.lineEnd);
      removed = true;
      break;
    }
    if (!removed) break;
  }
  return src;
}

function recoverForms(source: string, _lib: GateLibrary): string {
  let src = source;
  for (let pass = 0; pass < 40; pass++) {
    let changed = false;
    for (const call of findCalls(src, new Set(["Form"]))) {
      const args = splitTop(src, call.open + 1, call.end).map((s) => s.text);
      if (!isMalformedForm(src, args)) continue;
      const refs = new Set<string>();
      const text = formText(src, args, refs);
      if (!text.trim()) continue;
      const replacement = "TextContent(" + JSON.stringify(inertMarkdown(text)) + ")";
      src = src.slice(0, call.start) + replacement + src.slice(call.end + 1);
      src = pruneConsumed(src, refs);
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return src;
}

function componentArgArray(src: string, call: { open: number; end: number }): { open: number; close: number; segs: Seg[] } | null {
  const args = splitTop(src, call.open + 1, call.end);
  if (args.length === 0) return null;
  const first = args[0];
  const text = first.text.trim();
  if (!text.startsWith("[")) return null;
  const open = src.indexOf("[", first.start);
  if (open < 0) return null;
  const close = matchBracket(src, open);
  if (close < 0 || close > call.end) return null;
  return { open, close, segs: splitTop(src, open + 1, close) };
}

function callExprText(expr: string, stmts: Map<string, TopStmt>): string {
  const t = expr.trim();
  if (/^[A-Za-z_]\w*$/.test(t) && stmts.has(t)) return rhsOf(stmts.get(t)!.text);
  return t;
}

function isEmptyListItem(expr: string, stmts: Map<string, TopStmt>, kind: string): boolean {
  const t = expr.trim();
  if (!t || t === "null") return true;
  const expanded = callExprText(t, stmts);
  const call = leadingCall(expanded);
  if (!call) return false;
  if (kind === "suggestions") {
    if (call.name !== "FollowUpItem") return false;
    const text = call.args[0] !== undefined ? stringLiteral(call.args[0]) : null;
    return text !== null && text.trim() === "";
  }
  if (kind === "buttons") {
    if (call.name !== "Button") return false;
    const label = call.args[0] !== undefined ? stringLiteral(call.args[0]) : null;
    return label !== null && label.trim() === "";
  }
  if (call.name === "ListItem") {
    const title = call.args[0] !== undefined ? stringLiteral(call.args[0]) : "";
    const subtitle = call.args[1] !== undefined ? stringLiteral(call.args[1]) : "";
    return title !== null && subtitle !== null && String(title ?? "").trim() === "" && String(subtitle ?? "").trim() === "";
  }
  return false;
}

function removeCallExpression(src: string, call: { start: number; open: number; end: number }): string {
  const stmts = topStatements(src);
  for (const st of stmts) {
    if (st.start <= call.start && st.end >= call.end) {
      const eq = src.indexOf("=", st.start);
      let r = eq + 1;
      while (r < st.end && /\s/.test(src[r])) r++;
      if (r === call.start && st.end === call.end + 1) {
        return src.slice(0, call.start) + "null" + src.slice(call.end + 1);
      }
    }
  }
  const stack: Array<{ c: string; at: number }> = [];
  for (let i = 0; i < call.start; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = skipString(src, i);
      continue;
    }
    if (c in PAIR) stack.push({ c, at: i });
    else if (CLOSERS.has(c)) stack.pop();
  }
  const top = stack[stack.length - 1];
  if (top && top.c === "[") {
    const close = matchBracket(src, top.at);
    if (close > 0) {
      const segs = splitTop(src, top.at + 1, close);
      const seg = segs.find((s) => s.start === call.start && s.end === call.end + 1);
      if (seg) {
        const left = segs.filter((s) => s !== seg).map((s) => s.text).join(", ");
        return src.slice(0, top.at + 1) + left + src.slice(close);
      }
    }
  }
  return src.slice(0, call.start) + "null" + src.slice(call.end + 1);
}

function cleanEmptyControls(source: string): string {
  let src = source;
  for (let pass = 0; pass < 80; pass++) {
    let changed = false;
    const stmts = new Map(topStatements(src).map((s) => [s.name, s] as const));
    for (const call of findCalls(src, LIST_LIKE)) {
      const kind = call.name === "FollowUpBlock" ? "suggestions" : call.name === "Buttons" ? "buttons" : "list";
      const arr = componentArgArray(src, call);
      if (!arr) {
        const args = splitTop(src, call.open + 1, call.end);
        if (args.length === 0 || (args.length === 1 && args[0].text.trim() === "[]")) {
          src = removeCallExpression(src, call);
          changed = true;
          break;
        }
        continue;
      }
      const kept = arr.segs.filter((s) => !isEmptyListItem(s.text, stmts, kind));
      if (kept.length === 0) {
        src = removeCallExpression(src, call);
        changed = true;
        break;
      }
      if (kept.length !== arr.segs.length) {
        src = src.slice(0, arr.open + 1) + kept.map((s) => s.text).join(", ") + src.slice(arr.close);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  return src;
}

function cellText(raw: string): string {
  const t = raw.trim();
  const s = stringLiteral(t);
  if (s !== null) return s;
  if (t === "null") return "";
  if (/^(true|false|-?\d+(?:\.\d+)?)$/.test(t)) return t;
  const parts: string[] = [];
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '"' || c === "'") {
      const e = skipString(t, i);
      const lit = stringLiteral(t.slice(i, e + 1));
      if (lit !== null) parts.push(lit);
      i = e;
    }
  }
  return parts.join(" ") || t;
}

function recoverTables(source: string, lib: GateLibrary): string {
  if (!("SectionBlock" in lib.components) || !("SectionItem" in lib.components) || !("ListBlock" in lib.components) || !("ListItem" in lib.components)) return source;
  // A valid program with valid tables passes through table recovery byte for byte.
  let parsed: any = null;
  try {
    parsed = parserFor(lib).parse(source);
  } catch {
    parsed = null;
  }
  if (
    parsed &&
    parsed.meta.errors.length === 0 &&
    parsed.meta.unresolved.length === 0 &&
    parsed.meta.orphaned.length === 0
  ) {
    return source;
  }
  if (parsed?.meta?.incomplete) return source;
  let src = source;
  for (let pass = 0; pass < 40; pass++) {
    let changed = false;
    for (const call of findCalls(src, new Set(["Table"]))) {
      const args = splitTop(src, call.open + 1, call.end);
      if (args.length === 0) continue;
      const stmts = new Map(topStatements(src).map((s) => [s.name, rhsOf(s.text)] as const));
      const cols = resolvedArrayItems(args[0].text, stmts);
      if (!cols || cols.length === 0) continue;
      const parsedCols: Array<{ label: string; values: string[]; array: boolean }> = [];
      for (const col of cols) {
        const info = analyzeColumn(col, stmts);
        if (!info) {
          parsedCols.length = 0;
          break;
        }
        parsedCols.push(info);
      }
      if (parsedCols.length === 0) continue;
      if (!parsedCols.some((p) => !p.array)) continue;
      const sections = parsedCols.map((col) => {
        const content = col.values.length
          ? "[ListBlock([" + col.values.map((v) => "ListItem(" + JSON.stringify(v) + ")").join(", ") + "])]"
          : "[]";
        return "SectionItem(" + JSON.stringify(col.label) + ", " + JSON.stringify(col.label) + ", " + content + ")";
      });
      const replacement = "SectionBlock([" + sections.join(", ") + "], false)";
      let next = src.slice(0, call.start) + replacement + src.slice(call.end + 1);
      const touched = new Set<string>();
      const addRefs = (text: string) => {
        for (const m of blankedSource(text).matchAll(/\b([A-Za-z_]\w*)\b/g)) touched.add(m[1]);
      };
      addRefs(src.slice(call.start, call.end + 1));
      for (let guard = 0; guard < 50; guard++) {
        const map = new Map(topStatements(next).map((s) => [s.name, s] as const));
        let removed = false;
        for (const name of [...touched]) {
          if (name === "root") continue;
          const st = map.get(name);
          if (!st) continue;
          if (countName(next, name, [[st.start, st.start + name.length]]) !== 0) continue;
          addRefs(rhsOf(st.text));
          next = next.slice(0, st.rawStart) + next.slice(st.lineEnd);
          touched.delete(name);
          removed = true;
          break;
        }
        if (!removed) break;
      }
      src = next;
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return src;
}

function rootChildrenArray(src: string): { arrOpen: number; arrClose: number; segs: Seg[] } | null {
  const root = topStatements(src).find((s) => s.name === "root");
  if (!root) return null;
  const eq = src.indexOf("=", root.start);
  let r = eq + 1;
  while (r < root.end && /\s/.test(src[r])) r++;
  const m = /^Card\s*\(/.exec(src.slice(r));
  if (!m) return null;
  const open = r + m[0].length - 1;
  const close = matchBracket(src, open);
  if (close < 0) return null;
  const args = splitTop(src, open + 1, close);
  if (args.length === 0) return null;
  const first = args[0];
  if (!first.text.trim().startsWith("[")) return null;
  const arrOpen = src.indexOf("[", first.start);
  const arrClose = matchBracket(src, arrOpen);
  if (arrOpen < 0 || arrClose < 0 || arrClose > close) return null;
  return { arrOpen, arrClose, segs: splitTop(src, arrOpen + 1, arrClose) };
}

function rebuildRootChildren(src: string, arrOpen: number, arrClose: number, keep: Seg[]): string {
  return src.slice(0, arrOpen + 1) + keep.map((s) => s.text).join(", ") + src.slice(arrClose);
}

function removeUnreferencedStatements(src: string, names: Set<string>): string {
  let out = src;
  for (const name of names) {
    const st = topStatements(out).find((s) => s.name === name);
    if (!st) continue;
    if (countName(out, name, [[st.start, st.start + st.name.length]]) === 0) {
      out = out.slice(0, st.rawStart) + out.slice(st.lineEnd);
    }
  }
  return out;
}

function isEmptyComponentText(call: LeadingCall): boolean {
  if (call.name === "ListBlock" || call.name === "FollowUpBlock" || call.name === "Buttons") {
    const first = call.args[0] ?? "";
    if (!first.trim().startsWith("[")) return true;
    const open = first.indexOf("[");
    const close = matchBracket(first, open);
    if (close < 0) return false;
    return splitTop(first, open + 1, close).length === 0;
  }
  if (call.name === "TextContent" || call.name === "MarkDownRenderer") {
    const s = call.args[0] !== undefined ? stringLiteral(call.args[0]) : null;
    return s !== null && s.trim() === "";
  }
  return false;
}

function compactCode(src: string): string {
  let out = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const e = skipString(src, i);
      out += src.slice(i, e + 1);
      i = e;
      continue;
    }
    if (!/\s/.test(c)) out += c;
  }
  return out;
}

function repairMissingClosers(source: string): string {
  // A Col written without its closing paren before a sibling Col: Col(..., data,
  // Col(...)). Close the previous call before the comma that separates columns.
  return source.replace(/(\])([ \t]*,[ \t]*\n[ \t]*)(?=Col\s*\()/g, "$1)$2");
}

function cleanupRoot(source: string, _lib: GateLibrary): string {
  let src = source;
  for (let pass = 0; pass < 12; pass++) {
    const root = rootChildrenArray(src);
    if (!root) break;
    const stmts = new Map(topStatements(src).map((s) => [s.name, s] as const));
    const seen = new Map<string, number>();
    const drop = new Set<number>();
    const droppedNames = new Set<string>();
    root.segs.forEach((seg, i) => {
      const t = seg.text.trim();
      let sig: string | null = null;
      let refName: string | undefined;
      if (/^[A-Za-z_]\w*$/.test(t) && stmts.has(t)) {
        refName = t;
        const rhs = rhsOf(stmts.get(t)!.text);
        if (rhs.startsWith("ListBlock(")) sig = compactCode(rhs);
      } else if (t.startsWith("ListBlock(")) sig = compactCode(t);
      if (!sig) return;
      if (seen.has(sig)) {
        drop.add(i);
        if (refName) droppedNames.add(refName);
      } else seen.set(sig, i);
    });
    if (drop.size === 0) break;
    const keep = root.segs.filter((_, i) => !drop.has(i));
    src = rebuildRootChildren(src, root.arrOpen, root.arrClose, keep);
    src = removeUnreferencedStatements(src, droppedNames);
  }
  for (let pass = 0; pass < 20; pass++) {
    const root = rootChildrenArray(src);
    if (!root) break;
    const stmts = new Map(topStatements(src).map((s) => [s.name, s] as const));
    const info = root.segs.map((seg) => {
      const t = seg.text.trim();
      let component: string | undefined;
      let refName: string | undefined;
      if (/^[A-Za-z_]\w*$/.test(t) && stmts.has(t)) {
        refName = t;
        component = leadingCall(rhsOf(stmts.get(t)!.text))?.name;
      } else component = leadingCall(t)?.name;
      let meaningful = false;
      if (component && !HEADINGS.has(component)) {
        if (refName) {
          const st = stmts.get(refName)!;
          const call = leadingCall(rhsOf(st.text));
          meaningful = call ? !isEmptyComponentText(call) : false;
        } else {
          const call = leadingCall(t);
          meaningful = call ? !isEmptyComponentText(call) : true;
        }
      }
      return { heading: !!component && HEADINGS.has(component), meaningful, refName };
    });
    let removeAt = -1;
    for (let i = 0; i < info.length; i++) {
      if (!info[i].heading) continue;
      if (i >= info.length - 1) continue;
      const hasBody = info.slice(i + 1).some((x) => x.meaningful);
      if (!hasBody) {
        removeAt = i;
        break;
      }
    }
    if (removeAt < 0) break;
    const removedName = info[removeAt].refName;
    const keep = root.segs.filter((_, i) => i !== removeAt);
    src = rebuildRootChildren(src, root.arrOpen, root.arrClose, keep);
    if (removedName) src = removeUnreferencedStatements(src, new Set([removedName]));
  }
  return src;
}

function sanitizeOrphanStatements(source: string, names: string[], _lib: GateLibrary): string {
  let src = source;
  const stmts = new Map(topStatements(src).map((s) => [s.name, s] as const));
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const name of names) {
    const st = stmts.get(name);
    if (!st) continue;
    const expr = rhsOf(st.text);
    const exprStart = st.end - expr.length;
    const call = leadingCall(expr);
    if (!call) continue;
    const hasAction = /@[A-Z][A-Za-z0-9_]*\s*\(/.test(blankedSource(expr));
    const control = CONTROL_COMPONENTS.has(call.name) || hasAction || /(?:^|[\s,])action\s*:/.test(expr);
    if (!control) {
      if (call.name === "TextContent" || call.name === "MarkDownRenderer") {
        const text = call.args[0] !== undefined ? stringLiteral(call.args[0]) : null;
        if (text !== null && MAY_LINK.test(text) && markdownProblem(text, false) === null) {
          const replacement = "TextContent(" + JSON.stringify(inertMarkdown(text)) + ")";
          edits.push({ start: exprStart, end: st.end, text: replacement });
        }
      }
      continue;
    }
    const text = orphanText(source, call);
    if (!text.trim()) continue;
    const replacement = "TextContent(" + JSON.stringify(inertMarkdown(text)) + ")";
    edits.push({ start: exprStart, end: st.end, text: replacement });
  }
  edits.sort((a, b) => b.start - a.start);
  for (const e of edits) src = src.slice(0, e.start) + e.text + src.slice(e.end);
  return src;
}

function orphanText(source: string, call: LeadingCall): string {
  const stmts = new Map(topStatements(source).map((s) => [s.name, s] as const));
  const lines: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim()) lines.push(v.trim());
  };
  const walk = (expr: string, depth = 0): void => {
    if (depth > 4) return;
    const t = expr.trim();
    const expanded = callExprText(t, stmts);
    const c = leadingCall(expanded);
    if (!c) {
      const lit = stringLiteral(t);
      if (lit !== null) add(lit);
      return;
    }
    switch (c.name) {
      case "Button":
      case "FollowUpItem":
      case "OptionCard":
      case "TabItem":
        add(c.args[0] !== undefined ? stringLiteral(c.args[0]) ?? "" : "");
        break;
      case "ListItem": {
        const title = c.args[0] !== undefined ? stringLiteral(c.args[0]) ?? "" : "";
        const subtitle = c.args[1] !== undefined ? stringLiteral(c.args[1]) ?? "" : "";
        if (title) add(title);
        if (subtitle) add(subtitle);
        break;
      }
      case "FormControl": {
        const label = c.args[0] !== undefined ? stringLiteral(c.args[0]) ?? "" : "";
        const hint = c.args[2] !== undefined ? stringLiteral(c.args[2]) ?? "" : "";
        if (label) add(label);
        if (hint) add(hint);
        walk(c.args[1] ?? "", depth + 1);
        break;
      }
      case "Input":
      case "TextArea": {
        const p = c.args[1] !== undefined ? stringLiteral(c.args[1]) ?? "" : "";
        add(p);
        break;
      }
      case "Select": {
        for (const arg of c.args.slice(1)) {
          if (arg.trim().startsWith("[")) {
            const open = arg.indexOf("[");
            const close = matchBracket(arg, open);
            if (close > 0) for (const s of splitTop(arg, open + 1, close)) walk(s.text, depth + 1);
          }
        }
        break;
      }
      case "Buttons":
      case "FollowUpBlock":
      case "ListBlock":
      case "SectionBlock": {
        const first = c.args[0] ?? "";
        if (first.trim().startsWith("[")) {
          const open = first.indexOf("[");
          const close = matchBracket(first, open);
          if (close > 0) for (const s of splitTop(first, open + 1, close)) walk(s.text, depth + 1);
        }
        break;
      }
      case "Form": {
        const q = c.args[0] !== undefined ? stringLiteral(c.args[0]) ?? "" : "";
        if (q) add(q);
        walk(c.args[2] ?? "[]", depth + 1);
        break;
      }
      case "SectionItem":
      case "StepsItem":
        add(c.args[1] !== undefined ? stringLiteral(c.args[1]) ?? "" : "");
        walk(c.args[2] ?? "[]", depth + 1);
        break;
      default: {
        for (const arg of c.args) {
          const lit = stringLiteral(arg);
          if (lit !== null) add(lit);
        }
      }
    }
  };
  walk(call.name + "(" + call.args.join(", ") + ")");
  return lines.join("\n");
}

function multisetContains(have: string[], need: string[]): boolean {
  const counts = new Map<string, number>();
  for (const v of have) counts.set(v, (counts.get(v) ?? 0) + 1);
  for (const v of need) {
    const n = counts.get(v) ?? 0;
    if (n <= 0) return false;
    counts.set(v, n - 1);
  }
  return true;
}

const STYLE_KEYS = new Set([
  "variant", "size", "type", "direction", "align", "justify", "gap", "wrap", "isFoldable", "language", "rightVariant",
  "name", "id", "className", "icon", "color", "value", "layout", "orientation", "position", "stackGroups", "role",
]);

function collectVisible(root: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown, key: string) => {
    if (typeof v === "string") {
      if (v.trim() !== "" && !STYLE_KEYS.has(key) && !/^src$|Src$/.test(key) && !/^action/i.test(key)) out.push(v);
      return;
    }
    if (typeof v === "number") {
      if (!STYLE_KEYS.has(key)) out.push(String(v));
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, key);
      return;
    }
    if (v && typeof v === "object") {
      const n = v as Record<string, unknown>;
      if (n.type === "element") {
        for (const [k, val] of Object.entries((n.props as Record<string, unknown>) ?? {})) {
          if (STYLE_KEYS.has(k) || /^action/i.test(k) || k === "sources") continue;
          walk(val, k);
        }
        return;
      }
      for (const [k, val] of Object.entries(n)) {
        if (STYLE_KEYS.has(k) || /^action/i.test(k)) continue;
        walk(val, k);
      }
    }
  };
  walk(root, "");
  return out;
}

function collectSources(root: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const n = v as Record<string, unknown>;
    if (n.type === "element") {
      const props = (n.props as Record<string, unknown>) ?? {};
      if (n.typeName === "Card" && Array.isArray(props.sources)) {
        for (const s of props.sources) {
          if (s && typeof s === "object") {
            const o = s as Record<string, unknown>;
            out.push(JSON.stringify([o.title, o.sourceName, o.url]));
          }
        }
      }
      for (const val of Object.values(props)) walk(val);
      return;
    }
    for (const val of Object.values(n)) walk(val);
  };
  walk(root);
  return out;
}

function sourcesPreserved(before: unknown, after: unknown): boolean {
  return multisetContains(collectSources(after), collectSources(before));
}

function markdownLinkUrls(text: string): string[] {
  if (!MAY_LINK.test(text) || markdownProblem(text, false) !== null) return [];
  const urls: string[] = [];
  try {
    const walk = (n: MdNode) => {
      if ((n.type === "link" || n.type === "definition") && typeof n.url === "string") urls.push(n.url);
      for (const c of n.children ?? []) walk(c);
    };
    walk(markdown.runSync(markdown.parse(text)) as MdNode);
  } catch {
    // no links
  }
  return urls;
}

const INTERACTIVE_TYPES = new Set([
  "Button", "Form", "FormControl", "Input", "TextArea", "Select", "DatePicker", "Slider", "CheckBoxGroup", "RadioGroup",
  "SwitchGroup", "Chips", "OptionCards", "IconButton", "EditableTable", "FollowUpItem", "Tabs", "Accordion", "Carousel",
]);

function actionKey(v: unknown): string {
  if (v === undefined || v === null) return "";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function collectInteractive(root: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const n = v as Record<string, unknown>;
    if (n.type !== "element") {
      for (const val of Object.values(n)) walk(val);
      return;
    }
    const props = (n.props as Record<string, unknown>) ?? {};
    const type = String(n.typeName);
    if (type === "TextContent" || type === "MarkDownRenderer") {
      if (typeof props.text === "string") for (const u of markdownLinkUrls(props.text)) out.push("link:" + u);
    }
    if (type === "ListItem" && props.action != null) {
      out.push("ListItem:" + String(props.title ?? "") + ":" + actionKey(props.action));
    } else if (INTERACTIVE_TYPES.has(type)) {
      let label = "";
      if (typeof props.label === "string") label = props.label;
      else if (typeof props.text === "string") label = props.text;
      else if (typeof props.name === "string") label = props.name;
      else if (typeof props.trigger === "string") label = props.trigger;
      out.push(type + ":" + label + ":" + actionKey(props.action));
    } else if (props.action != null) {
      out.push(type + ":" + String(props.title ?? props.label ?? "") + ":" + actionKey(props.action));
    }
    for (const [k, val] of Object.entries(props)) {
      if (k === "sources" || k === "action") continue;
      walk(val);
    }
  };
  walk(root);
  return out;
}

