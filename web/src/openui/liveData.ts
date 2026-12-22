// Native live-data holding: while a Query has no live result, dependent components are
// replaced with TextContent("—"); independent parts stay. Once live, the source is
// returned unchanged, byte for byte. No expression parser and no operator rewriting.
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { canonicalHttps } from "./reply";
import { blankedSource, findCalls, matchBracket, rhsOf, splitTop, stringLiteral, topStatements, type GateLibrary } from "./validate";
export type Shape = { fields: Record<string, Shape | null> } | { first: Shape | null } | null;
const QUERY = new Set(["Query"]);
const DASH = 'TextContent("—")';
function shapeOf(raw: string): Shape {
  let t = raw.trim();
  while (t.startsWith("(") && matchBracket(t, 0) === t.length - 1) t = t.slice(1, -1).trim();
  if ((!t.startsWith("{") && !t.startsWith("[")) || matchBracket(t, 0) !== t.length - 1) return null;
  const segs = splitTop(t, 1, t.length - 1);
  if (t.startsWith("[")) return segs.length ? { first: shapeOf(segs[0].text) } : null;
  const fields: Record<string, Shape> = {};
  for (const seg of segs) {
    const m = /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*)\s*:/.exec(seg.text);
    if (!m) continue;
    const rawKey = seg.text.slice(0, m[0].length - 1).trim();
    const key = /^["']/.test(rawKey) ? stringLiteral(rawKey) : rawKey;
    if (key !== null) fields[key] = shapeOf(seg.text.slice(m[0].length));
  }
  return { fields };
}

function queryArgs(rhs: string): { url: string | null; defaults?: string } | null {
  const call = findCalls(rhs, QUERY).find((c) => c.start === 0);
  if (!call) return null;
  const args = splitTop(rhs, call.open + 1, call.end);
  const obj = args[1]?.text ?? "";
  let url: string | null = null;
  if (obj.startsWith("{") && matchBracket(obj, 0) === obj.length - 1) {
    for (const seg of splitTop(obj, 1, obj.length - 1)) {
      const m = /^(?:"url"|'url'|url)\s*:\s*([\s\S]+)$/.exec(seg.text);
      if (m) url = stringLiteral(m[1]);
    }
  }
  return { url, defaults: args[2]?.text };
}

export function queryDefaultsShapes(source: string): Map<string, Shape> {
  const out = new Map<string, Shape>();
  for (const s of topStatements(source)) {
    const q = queryArgs(rhsOf(s.text));
    if (q?.url && q.defaults) out.set(canonicalHttps(q.url) ?? q.url, shapeOf(q.defaults));
  }
  return out;
}

function lacks(shape: Shape | undefined, data: unknown): boolean {
  if (!shape || data === null) return false;
  if ("fields" in shape) {
    const entries = Object.entries(shape.fields);
    if (!entries.length) return false;
    if (typeof data !== "object" || Array.isArray(data)) return true;
    const rec = data as Record<string, unknown>;
    return entries.some(([k, sub]) => !(k in rec) || rec[k] === undefined || lacks(sub, rec[k]));
  }
  if (!Array.isArray(data)) return true;
  return data.length > 0 && lacks(shape.first, data[0]);
}
export const missingDefaultKeys = lacks;
const childCache = new WeakMap<object, Set<string>>();
function childComponents(lib: GateLibrary): Set<string> {
  let names = childCache.get(lib);
  if (names) return names;
  names = new Set<string>();
  try {
    const schema = lib.toJSONSchema() as any;
    const defs = schema.$defs ?? schema.definitions ?? {};
    const items = (defs[lib.root ?? ""] ?? schema)?.properties?.children?.items;
    const visit = (v: unknown): void => {
      if (!v || typeof v !== "object") return;
      const r = (v as { $ref?: unknown }).$ref;
      if (typeof r === "string") names!.add(r.split("/").pop()!);
      for (const val of Object.values(v)) visit(val);
    };
    visit(items);
  } catch { /* fall back to every component */ }
  if (!names.size) for (const k of Object.keys(lib.components)) names.add(k);
  childCache.set(lib, names);
  return names;
}

export function holdUntilLive(source: string, isLiveUrl: (url: string) => boolean, lib: GateLibrary = openuiChatLibrary): string {
  const comps = new Set(Object.keys(lib.components));
  const children = childComponents(lib);
  const stmts = topStatements(source).map((s) => {
    const eq = s.text.indexOf("=");
    const after = s.text.slice(eq + 1);
    const rhs = after.trim();
    return { name: s.name, rhs, at: s.start + eq + 1 + after.length - after.trimStart().length, top: findCalls(rhs, comps).find((c) => c.start === 0)?.name ?? null };
  });
  const byName = new Map(stmts.map((s) => [s.name, s]));
  const names = new Set(byName.keys());
  const ids = new Map(stmts.map((s) => [s.name, new Set([...blankedSource(s.rhs).matchAll(/\b([A-Za-z_]\w*)\b/g)].map((m) => m[1]))]));
  const queries = new Map<string, string | null>();
  for (const s of stmts) if (/^Query\s*\(/.test(s.rhs)) queries.set(s.name, queryArgs(s.rhs)?.url ?? null);
  const isLive = (q: string) => { const u = queries.get(q); return !!u && isLiveUrl(u); };
  const deps = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  const depsOf = (name: string): Set<string> => {
    const memo = deps.get(name);
    if (memo || visiting.has(name)) return memo ?? new Set();
    visiting.add(name);
    const out = new Set<string>();
    for (const id of ids.get(name) ?? []) {
      if (queries.has(id)) out.add(id);
      else if (names.has(id)) for (const q of depsOf(id)) out.add(q);
    }
    visiting.delete(name);
    deps.set(name, out);
    return out;
  };
  for (const s of stmts) depsOf(s.name);
  const stmtBad = (n: string) => [...(deps.get(n) ?? [])].some((q) => !isLive(q));
  const placeable = (n: string) => { const top = byName.get(n)?.top; return !!top && children.has(top); };
  const ownBad = (n: string) => [...(ids.get(n) ?? [])].some((id) => (queries.has(id) ? !isLive(id) : names.has(id) && !placeable(id) && stmtBad(id)));
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const s of stmts) {
    if (queries.has(s.name) || !s.top || !ownBad(s.name)) continue;
    const childTop = children.has(s.top);
    if (!childTop && s.name !== "root") continue;
    const calls = findCalls(s.rhs, comps);
    const selected: Array<{ start: number; end: number }> = [];
    for (const m of blankedSource(s.rhs).matchAll(/\b([A-Za-z_]\w*)\b/g)) {
      const id = m[1];
      if (!((queries.has(id) && !isLive(id)) || (names.has(id) && !placeable(id) && stmtBad(id)))) continue;
      let best: { start: number; end: number } | null = null;
      for (const c of calls) {
        if (!children.has(c.name) || c.start > m.index! || c.end < m.index!) continue;
        if (!best || c.end - c.start < best.end - best.start) best = { start: c.start, end: c.end };
      }
      if (best) selected.push(best);
    }
    selected.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: Array<{ start: number; end: number }> = [];
    for (const c of selected) if (!kept.some((k) => k.start <= c.start && k.end >= c.end)) kept.push(c);
    if (kept.length) for (const c of kept) edits.push({ start: s.at + c.start, end: s.at + c.end + 1, text: DASH });
    else if (childTop) edits.push({ start: s.at, end: s.at + s.rhs.length, text: DASH });
    else edits.push({ start: s.at, end: s.at + s.rhs.length, text: `${lib.root ?? "Card"}([${DASH}])` });
  }
  if (!edits.length) return source;
  edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}
