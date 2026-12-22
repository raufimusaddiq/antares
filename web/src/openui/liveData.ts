// Live-data holding: until a Query has data, or a value a component reads from it is missing or null,
// dependent components become TextContent("—"); independent parts stay.
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import {
  blankedSource,
  findCalls,
  matchBracket,
  splitTop,
  stringLiteral,
  topStatements,
  type GateLibrary,
} from "./validate";

const DASH = 'TextContent("—")';
const EMPTY = 'TextContent("")';
const QUERY_URL =
  /^Query\s*\(\s*(["'])[^"']*\1\s*,\s*\{\s*(?:"url"|'url'|url)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/;

// A segment is an object key, a literal array/object index, or null for a dynamic index.
type Segment = string | number | null;

type QueryPath = { query: string; segs: Segment[] };
type Path = QueryPath & { pos: number; exempt: boolean };
type Chain = { root: string; segs: Segment[]; start: number; end: number };
type Local = { name: string; start: number; end: number };

function pathKey(query: string, segs: Segment[]): string {
  return JSON.stringify([query, ...segs]);
}

function queryUrl(rhs: string): string | null {
  const match = QUERY_URL.exec(rhs);
  return match ? stringLiteral(match[2]) : null;
}

const childCache = new WeakMap<object, Set<string>>();

function collectRefs(value: unknown, names: Set<string>): void {
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.$ref === "string") {
    const name = record.$ref.split("/").pop();
    if (name) names.add(name);
  }
  for (const child of Object.values(record)) collectRefs(child, names);
}

function childComponents(lib: GateLibrary): Set<string> {
  const cached = childCache.get(lib);
  if (cached) return cached;
  const names = new Set<string>();
  try {
    const schema = lib.toJSONSchema() as Record<string, any>;
    const defs = schema.$defs ?? schema.definitions ?? {};
    const root = defs[lib.root ?? ""] ?? schema;
    collectRefs(root?.properties?.children?.items, names);
  } catch {
    // Fall back to every component.
  }
  if (names.size === 0) {
    for (const name of Object.keys(lib.components)) names.add(name);
  }
  childCache.set(lib, names);
  return names;
}

function nextNonSpace(text: string, from: number): number {
  let index = from;
  while (index < text.length && /\s/.test(text[index])) index++;
  return index;
}

function previousNonSpace(text: string, from: number): string {
  let index = from - 1;
  while (index >= 0 && /\s/.test(text[index])) index--;
  return index >= 0 ? text[index] : "";
}

function indexSegment(source: string, open: number, close: number): Segment {
  const raw = source.slice(open + 1, close).trim();
  if (/^-?\d+$/.test(raw)) return Number(raw);
  return stringLiteral(raw);
}

function parseChainSegments(
  source: string,
  masked: string,
  from: number,
): { segs: Segment[]; end: number } {
  const segs: Segment[] = [];
  let pos = from;
  for (;;) {
    const next = nextNonSpace(masked, pos);
    if (masked[next] === ".") {
      const nameStart = nextNonSpace(masked, next + 1);
      const match = /^[A-Za-z_]\w*/.exec(masked.slice(nameStart));
      if (!match) break;
      segs.push(match[0]);
      pos = nameStart + match[0].length;
      continue;
    }
    if (masked[next] === "[") {
      const close = matchBracket(source, next);
      if (close < 0) break;
      segs.push(indexSegment(source, next, close));
      pos = close + 1;
      continue;
    }
    break;
  }
  return { segs, end: pos };
}

function chainsOf(source: string, masked: string = source): Chain[] {
  const chains: Chain[] = [];
  const identifier = /\b([A-Za-z_]\w*)\b/g;
  for (const match of masked.matchAll(identifier)) {
    const root = match[1];
    const start = match.index!;
    const rootEnd = start + root.length;
    const prev = previousNonSpace(masked, start);
    if (prev === ".") continue;
    const next = nextNonSpace(masked, rootEnd);
    if (masked[next] === ":" && (prev === "{" || prev === ",")) continue;
    const { segs, end } = parseChainSegments(source, masked, rootEnd);
    chains.push({ root, segs, start, end });
  }
  return chains;
}

function localsOf(rhs: string, masked: string): Local[] {
  const locals: Local[] = [];
  for (const match of masked.matchAll(/@Each\s*\(/g)) {
    const open = masked.indexOf("(", match.index!);
    const close = matchBracket(masked, open);
    if (close < 0) continue;
    const args = splitTop(rhs, open + 1, close);
    if (args.length < 3) continue;
    const raw = args[1].text.trim();
    const name = /^[A-Za-z_]\w*$/.test(raw) ? raw : stringLiteral(raw);
    if (name) locals.push({ name, start: args[2].start, end: args[2].end });
  }
  return locals;
}

function pathOk(data: unknown, segs: Segment[], index = 0): boolean {
  if (index === segs.length) return data !== undefined && data !== null;
  if (data === null || data === undefined) return false;
  const segment = segs[index];
  if (Array.isArray(data)) {
    if (segment === null) {
      return data.length > 0 && data.some((row) => pathOk(row, segs, index + 1));
    }
    if (typeof segment === "number") {
      const present = Number.isInteger(segment) && segment >= 0 && segment < data.length;
      return present && pathOk(data[segment], segs, index + 1);
    }
    // A member name on an array applies to every row; an empty array has no bad row.
    return data.length === 0 || data.some((row) => pathOk(row, segs, index));
  }
  if (typeof data !== "object") return false;
  const record = data as Record<string, unknown>;
  if (segment === null) {
    return Object.keys(record).some((key) => pathOk(record[key], segs, index + 1));
  }
  const key = String(segment);
  return Object.prototype.hasOwnProperty.call(record, key) && pathOk(record[key], segs, index + 1);
}

type StatementInfo = {
  name: string;
  rhs: string;
  at: number;
  top: string | null;
  rawStart: number;
  lineEnd: number;
};

interface Analysis {
  stmts: StatementInfo[];
  queries: Map<string, string | null>;
  comps: Set<string>;
  children: Set<string>;
  rootName: string;
  badSpans(pathBad: (path: Path) => boolean): (name: string) => number[];
}

function trimOuterParens(source: string, masked: string): { source: string; masked: string } {
  let start = 0;
  let end = source.length;
  const trim = () => {
    while (start < end && /\s/.test(masked[start])) start++;
    while (end > start && /\s/.test(masked[end - 1])) end--;
  };
  trim();
  while (start < end && source[start] === "(" && matchBracket(source, start) === end - 1) {
    start++;
    end--;
    trim();
  }
  return { source: source.slice(start, end), masked: masked.slice(start, end) };
}

function comparedToNull(masked: string, chain: Chain): boolean {
  const before = masked.slice(0, chain.start);
  const after = masked.slice(chain.end);
  return /\bnull\s*(?:==|!=)\s*$/.test(before) || /^\s*(?:==|!=)\s*null\b/.test(after);
}

function analyze(source: string, lib: GateLibrary): Analysis {
  const comps = new Set(Object.keys(lib.components));
  const children = childComponents(lib);
  const stmts = topStatements(source).map((stmt): StatementInfo => {
    const eq = stmt.text.indexOf("=");
    const after = stmt.text.slice(eq + 1);
    const rhs = after.trim();
    return {
      name: stmt.name,
      rhs,
      at: stmt.start + eq + 1 + after.length - after.trimStart().length,
      top: findCalls(rhs, comps).find((call) => call.start === 0)?.name ?? null,
      rawStart: stmt.rawStart,
      lineEnd: stmt.lineEnd,
    };
  });
  const byName = new Map(stmts.map((stmt) => [stmt.name, stmt]));
  const names = new Set(byName.keys());
  const queries = new Map<string, string | null>();
  for (const stmt of stmts) {
    if (/^Query\s*\(/.test(stmt.rhs)) queries.set(stmt.name, queryUrl(stmt.rhs));
  }

  const placeable = (name: string): boolean => {
    const top = byName.get(name)?.top;
    return !!top && children.has(top);
  };

  const aliasable = (name: string): boolean => names.has(name) && !placeable(name);

  const aliasCache = new Map<string, QueryPath | null>();
  const aliasVisiting = new Set<string>();

  function aliasPath(name: string): QueryPath | null {
    if (aliasCache.has(name)) return aliasCache.get(name)!;
    if (queries.has(name)) return { query: name, segs: [] };
    const stmt = byName.get(name);
    if (!stmt || placeable(name) || aliasVisiting.has(name)) return null;
    aliasVisiting.add(name);
    const expression = trimOuterParens(stmt.rhs, blankedSource(stmt.rhs));
    const chains = chainsOf(expression.source, expression.masked);
    const chain = chains[0];
    let result: QueryPath | null = null;
    if (
      chains.length === 1 &&
      chain.start === 0 &&
      chain.end === expression.masked.length
    ) {
      result = resolveReference(chain.root, chain.segs);
    }
    aliasVisiting.delete(name);
    aliasCache.set(name, result);
    return result;
  }

  function resolveReference(root: string, segs: Segment[]): QueryPath | null {
    if (queries.has(root)) return { query: root, segs };
    if (!aliasable(root)) return null;
    const alias = aliasPath(root);
    if (!alias) return null;
    return { query: alias.query, segs: [...alias.segs, ...segs] };
  }

  const directCache = new Map<
    string,
    { paths: Path[]; refs: Array<{ name: string; pos: number }> }
  >();

  function directOf(name: string): {
    paths: Path[];
    refs: Array<{ name: string; pos: number }>;
  } {
    const cached = directCache.get(name);
    if (cached) return cached;
    const stmt = byName.get(name);
    const result = { paths: [] as Path[], refs: [] as Array<{ name: string; pos: number }> };
    if (!stmt || queries.has(name)) {
      directCache.set(name, result);
      return result;
    }
    const masked = blankedSource(stmt.rhs);
    const locals = localsOf(stmt.rhs, masked);
    const localAt = (localName: string, pos: number): boolean =>
      locals.some((local) => local.name === localName && pos >= local.start && pos <= local.end);
    const chains = chainsOf(stmt.rhs, masked);
    const exempt = new Set<string>();
    for (const chain of chains) {
      if (localAt(chain.root, chain.start)) continue;
      if (!comparedToNull(masked, chain)) continue;
      const resolved = resolveReference(chain.root, chain.segs);
      if (resolved) exempt.add(pathKey(resolved.query, resolved.segs));
    }
    for (const chain of chains) {
      if (localAt(chain.root, chain.start)) continue;
      const resolved = resolveReference(chain.root, chain.segs);
      if (resolved) {
        const key = pathKey(resolved.query, resolved.segs);
        result.paths.push({
          query: resolved.query,
          segs: resolved.segs,
          pos: chain.start,
          exempt: exempt.has(key),
        });
        continue;
      }
      if (aliasable(chain.root)) result.refs.push({ name: chain.root, pos: chain.start });
    }
    directCache.set(name, result);
    return result;
  }

  function badSpans(pathBad: (path: Path) => boolean): (name: string) => number[] {
    const badCache = new Map<string, number[]>();
    const visiting = new Set<string>();
    const spansFor = (name: string): number[] => {
      const cached = badCache.get(name);
      if (cached) return cached;
      if (visiting.has(name)) return [];
      visiting.add(name);
      const spans: number[] = [];
      const direct = directOf(name);
      for (const path of direct.paths) {
        if (pathBad(path)) spans.push(path.pos);
      }
      for (const ref of direct.refs) {
        if (spansFor(ref.name).length > 0) spans.push(ref.pos);
      }
      visiting.delete(name);
      const out = [...new Set(spans)].sort((a, b) => a - b);
      badCache.set(name, out);
      return out;
    };
    return spansFor;
  }

  return { stmts, queries, comps, children, rootName: lib.root ?? "Card", badSpans };
}

function componentEdits(
  analysis: Analysis,
  badSpans: (name: string) => number[],
  replacement: string,
): Array<{ start: number; end: number; text: string }> {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const stmt of analysis.stmts) {
    if (analysis.queries.has(stmt.name) || !stmt.top) continue;
    const childTop = analysis.children.has(stmt.top);
    if (!childTop && stmt.name !== "root") continue;
    const spans = badSpans(stmt.name);
    if (!spans.length) continue;
    const calls = findCalls(stmt.rhs, analysis.comps);
    const selected: Array<{ start: number; end: number }> = [];
    for (const pos of spans) {
      let best: { start: number; end: number } | null = null;
      for (const call of calls) {
        if (!analysis.children.has(call.name)) continue;
        if (call.start > pos || call.end < pos) continue;
        if (!best || call.end - call.start < best.end - best.start) best = call;
      }
      if (best) selected.push({ start: best.start, end: best.end });
    }
    selected.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: Array<{ start: number; end: number }> = [];
    for (const candidate of selected) {
      const contained = kept.some(
        (outer) => outer.start <= candidate.start && outer.end >= candidate.end,
      );
      if (!contained) kept.push(candidate);
    }
    if (kept.length) {
      for (const call of kept) {
        edits.push({
          start: stmt.at + call.start,
          end: stmt.at + call.end + 1,
          text: replacement,
        });
      }
    } else if (childTop) {
      edits.push({ start: stmt.at, end: stmt.at + stmt.rhs.length, text: replacement });
    } else {
      edits.push({
        start: stmt.at,
        end: stmt.at + stmt.rhs.length,
        text: `${analysis.rootName}([${replacement}])`,
      });
    }
  }
  return edits;
}

function applyEdits(
  source: string,
  edits: Array<{ start: number; end: number; text: string }>,
): string {
  if (!edits.length) return source;
  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

export function holdUntilLive(
  source: string,
  liveData: (url: string) => unknown,
  lib: GateLibrary = openuiChatLibrary,
): string {
  const analysis = analyze(source, lib);
  const pathBad = (path: Path): boolean => {
    const url = analysis.queries.get(path.query);
    const data = url ? liveData(url) : undefined;
    if (data === undefined) return true;
    return !path.exempt && !pathOk(data, path.segs);
  };
  return applyEdits(source, componentEdits(analysis, analysis.badSpans(pathBad), DASH));
}

/** The program without its queries or any component that depends on them: what an offline copy may show. */
export function withoutLiveData(
  source: string,
  lib: GateLibrary = openuiChatLibrary,
): string {
  const analysis = analyze(source, lib);
  const edits = componentEdits(analysis, analysis.badSpans(() => true), EMPTY);
  for (const stmt of analysis.stmts) {
    if (analysis.queries.has(stmt.name)) {
      edits.push({ start: stmt.rawStart, end: stmt.lineEnd, text: "" });
    }
  }
  return applyEdits(source, edits);
}
