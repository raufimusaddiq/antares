// Live-data holding: until a Query has data, or a value a component reads from it is missing or null, dependent components become TextContent("—"); independent parts stay.
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { blankedSource, findCalls, matchBracket, splitTop, stringLiteral, topStatements, type GateLibrary } from "./validate";
const DASH = 'TextContent("—")';
type Path = { query: string; segs: string[]; pos: number; exempt: boolean }; type Chain = { root: string; segs: string[]; start: number; end: number }; type Local = { name: string; start: number; end: number };
const keyOf = (query: string, segs: string[]) => query + (segs.length ? "." + segs.join(".") : "");
function queryUrl(rhs: string): string | null {
  const m = /^Query\s*\(\s*(["'])[^"']*\1\s*,\s*\{\s*(?:"url"|'url'|url)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/.exec(rhs); return m ? stringLiteral(m[2]) : null;
}
const childCache = new WeakMap<object, Set<string>>();
function childComponents(lib: GateLibrary): Set<string> {
  let names = childCache.get(lib); if (names) return names; names = new Set<string>();
  try {
    const s = lib.toJSONSchema() as any, items = ((s.$defs ?? s.definitions ?? {})[lib.root ?? ""] ?? s)?.properties?.children?.items;
    const add = (v: any): void => { if (!v || typeof v !== "object") return; if (typeof v.$ref === "string") names!.add(v.$ref.split("/").pop()!); Object.values(v).forEach(add); };
    add(items); } catch { /* fall back to every component */ }
  if (!names.size) Object.keys(lib.components).forEach((k) => names!.add(k));
  childCache.set(lib, names); return names;
}
function chainsOf(code: string): Chain[] {
  const out: Chain[] = [], sp = (i: number) => /\s/.test(code[i] ?? ""), re = /\b([A-Za-z_]\w*)\b/g;
  for (let m: RegExpExecArray | null; (m = re.exec(code)); ) {
    const start = m.index!, end = start + m[1].length; let p = start - 1, q = end;
    while (p >= 0 && sp(p)) p--; const prev = p >= 0 ? code[p] : ""; if (prev === ".") continue;
    while (q < code.length && sp(q)) q++;
    if (code[q] === ":" && (prev === "{" || prev === ",")) continue;
    const segs: string[] = []; let j = end;
    for (;;) {
      let k = j; while (k < code.length && sp(k)) k++;
      if (code[k] !== ".") break;
      while (++k < code.length && sp(k)) {}
      const sub = /^[A-Za-z_]\w*/.exec(code.slice(k)); if (!sub) break;
      segs.push(sub[0]); j = k + sub[0].length;
    }
    out.push({ root: m[1], segs, start, end: j }); re.lastIndex = Math.max(end, j);
  }
  return out;
}
function localsOf(rhs: string, code: string): Local[] {
  const out: Local[] = [];
  for (const m of code.matchAll(/@Each\s*\(/g)) {
    const open = code.indexOf("(", m.index!), close = matchBracket(code, open), args = close < 0 ? [] : splitTop(rhs, open + 1, close);
    if (args.length < 3) continue;
    const raw = args[1].text.trim(), name = /^[A-Za-z_]\w*$/.test(raw) ? raw : stringLiteral(raw);
    if (name) out.push({ name, start: args[2].start, end: args[2].end });
  } return out;
}
function pathOk(data: unknown, segs: string[]): boolean {
  const visit = (v: unknown, i: number): boolean => {
    if (i === segs.length) return v !== undefined && v !== null;
    if (v === null || v === undefined) return false;
    if (Array.isArray(v)) return v.length === 0 || v.some((row) => visit(row, i));
    if (typeof v !== "object") return false;
    const rec = v as Record<string, unknown>;
    return Object.prototype.hasOwnProperty.call(rec, segs[i]) && visit(rec[segs[i]], i + 1);
  }; return visit(data, 0);
}
export function holdUntilLive(source: string, liveData: (url: string) => unknown, lib: GateLibrary = openuiChatLibrary): string {
  const comps = new Set(Object.keys(lib.components)), children = childComponents(lib);
  const stmts = topStatements(source).map((s) => {
    const eq = s.text.indexOf("="), after = s.text.slice(eq + 1), rhs = after.trim();
    return { name: s.name, rhs, at: s.start + eq + 1 + after.length - after.trimStart().length, top: findCalls(rhs, comps).find((c) => c.start === 0)?.name ?? null };
  });
  const byName = new Map(stmts.map((s) => [s.name, s])), names = new Set(byName.keys()), queries = new Map<string, string | null>();
  for (const s of stmts) if (/^Query\s*\(/.test(s.rhs)) queries.set(s.name, queryUrl(s.rhs));
  const placeable = (n: string) => { const top = byName.get(n)?.top; return !!top && children.has(top); };
  const aliasCache = new Map<string, { query: string; segs: string[] } | null>(), aliasVisiting = new Set<string>();
  const aliasPath = (name: string): { query: string; segs: string[] } | null => {
    if (aliasCache.has(name)) return aliasCache.get(name)!;
    if (queries.has(name)) return { query: name, segs: [] };
    const st = byName.get(name);
    if (!st || placeable(name) || aliasVisiting.has(name)) return null;
    aliasVisiting.add(name);
    let t = blankedSource(st.rhs).trim();
    while (t.startsWith("(") && matchBracket(t, 0) === t.length - 1) t = t.slice(1, -1).trim();
    const ch = chainsOf(t), c = ch[0];
    let res: { query: string; segs: string[] } | null = null;
    if (ch.length === 1 && t.replace(/\s+/g, "") === c.root + c.segs.map((x) => "." + x).join("")) {
      if (queries.has(c.root)) res = { query: c.root, segs: c.segs };
      else if (names.has(c.root) && !placeable(c.root)) { const inner = aliasPath(c.root); if (inner) res = { query: inner.query, segs: [...inner.segs, ...c.segs] }; }
    }
    aliasVisiting.delete(name); aliasCache.set(name, res); return res;
  };
  const directCache = new Map<string, { paths: Path[]; refs: Array<{ name: string; pos: number }> }>();
  const directOf = (name: string) => {
    const memo = directCache.get(name);
    if (memo) return memo;
    const st = byName.get(name), out = { paths: [] as Path[], refs: [] as Array<{ name: string; pos: number }> };
    if (!st || queries.has(name)) { directCache.set(name, out); return out; }
    const code = blankedSource(st.rhs), locals = localsOf(st.rhs, code);
    const localAt = (n: string, pos: number) => locals.some((l) => l.name === n && pos >= l.start && pos <= l.end);
    const exempt = new Set<string>();
    for (const m of code.matchAll(/([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*(?:===|!==|==|!=)\s*null\b|\bnull\s*(?:===|!==|==|!=)\s*([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)/g)) {
      const raw = m[1] ?? m[2]; if (!raw) continue;
      const [root, ...segs] = raw.replace(/\s+/g, "").split(".");
      if (localAt(root, m.index! + (m[1] ? 0 : m[0].indexOf(raw)))) continue;
      if (queries.has(root)) exempt.add(keyOf(root, segs));
      else if (names.has(root) && !placeable(root)) { const a = aliasPath(root); if (a) exempt.add(keyOf(a.query, [...a.segs, ...segs])); }
    }
    for (const c of chainsOf(code)) {
      if (localAt(c.root, c.start)) continue;
      if (queries.has(c.root)) out.paths.push({ query: c.root, segs: c.segs, pos: c.start, exempt: exempt.has(keyOf(c.root, c.segs)) });
      else if (names.has(c.root) && !placeable(c.root)) {
        const a = aliasPath(c.root);
        if (a) { const segs = [...a.segs, ...c.segs]; out.paths.push({ query: a.query, segs, pos: c.start, exempt: exempt.has(keyOf(a.query, segs)) }); }
        else out.refs.push({ name: c.root, pos: c.start });
      }
    }
    directCache.set(name, out); return out;
  };
  const pathBad = (p: Path): boolean => { const url = queries.get(p.query), data = url ? liveData(url) : undefined; return data === undefined || (!p.exempt && !pathOk(data, p.segs)); };
  const badCache = new Map<string, number[]>(), badVisiting = new Set<string>();
  const badSpans = (name: string): number[] => {
    const memo = badCache.get(name); if (memo) return memo;
    if (badVisiting.has(name)) return []; badVisiting.add(name);
    const spans: number[] = [], d = directOf(name);
    for (const p of d.paths) if (pathBad(p)) spans.push(p.pos);
    for (const r of d.refs) if (badSpans(r.name).length) spans.push(r.pos);
    badVisiting.delete(name);
    const out = [...new Set(spans)].sort((a, b) => a - b);
    badCache.set(name, out); return out;
  };
  const edits: Array<{ start: number; end: number; text: string }> = [];
  for (const s of stmts) {
    if (queries.has(s.name) || !s.top) continue;
    const childTop = children.has(s.top); if (!childTop && s.name !== "root") continue;
    const spans = badSpans(s.name); if (!spans.length) continue;
    const calls = findCalls(s.rhs, comps), selected: Array<{ start: number; end: number }> = [];
    for (const pos of spans) {
      let best: { start: number; end: number } | null = null;
      for (const c of calls) if (children.has(c.name) && c.start <= pos && c.end >= pos && (!best || c.end - c.start < best.end - best.start)) best = c;
      if (best) selected.push({ start: best.start, end: best.end });
    }
    selected.sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: Array<{ start: number; end: number }> = [];
    for (const c of selected) if (!kept.some((k) => k.start <= c.start && k.end >= c.end)) kept.push(c);
    if (kept.length) for (const c of kept) edits.push({ start: s.at + c.start, end: s.at + c.end + 1, text: DASH });
    else if (childTop) edits.push({ start: s.at, end: s.at + s.rhs.length, text: DASH });
    else edits.push({ start: s.at, end: s.at + s.rhs.length, text: `${lib.root ?? "Card"}([${DASH}])` });
  }
  if (!edits.length) return source; edits.sort((a, b) => b.start - a.start);
  let out = source;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}
