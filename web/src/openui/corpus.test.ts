// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createParser } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { check, recover } from "./validate";

const parser = createParser(openuiChatLibrary.toJSONSchema(), openuiChatLibrary.root);
const programs = JSON.parse(
  gunzipSync(readFileSync(join(__dirname, "corpus.fixture.json.gz"))).toString("utf8"),
) as string[];
const schema = openuiChatLibrary.toJSONSchema() as any;
const defs = schema.$defs ?? schema.definitions ?? {};
const enumValues = new Set<string>();
for (const def of Object.values(defs) as any[]) {
  for (const prop of Object.values(def?.properties ?? {}) as any[]) {
    for (const v of Array.isArray(prop?.enum) ? prop.enum : []) if (typeof v === "string") enumValues.add(v);
  }
}
// Invalid chart variants are style words, not visible text.
const styleWords = new Set([...enumValues, "linear"]);

function parse(src: string): any {
  try {
    return parser.parse(src);
  } catch {
    return null;
  }
}

function tablesBalanced(root: unknown): boolean {
  let ok = true;
  const walk = (v: unknown): void => {
    if (!ok) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const n = v as any;
    if (n.type === "element") {
      if (n.typeName === "Table") {
        const cols = n.props?.columns;
        if (!Array.isArray(cols)) ok = false;
        else {
          const lengths = new Set<number>();
          for (const col of cols) {
            const data = col?.props?.data;
            if (!Array.isArray(data)) ok = false;
            else lengths.add(data.length);
          }
          if (lengths.size > 1) ok = false;
        }
      }
      for (const val of Object.values(n.props ?? {})) walk(val);
      return;
    }
    for (const val of Object.values(v as any)) walk(val);
  };
  walk(root);
  return ok;
}

function reachable(root: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string" || typeof v === "number") {
      out.add(String(v));
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (!v || typeof v !== "object") return;
    const n = v as any;
    if (n.type === "element") {
      for (const val of Object.values(n.props ?? {})) walk(val);
      return;
    }
    for (const val of Object.values(n)) walk(val);
  };
  walk(root);
  return out;
}

function literals(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/"(?:[^"\\\n]|\\.)*"/g)) {
    try {
      out.push(JSON.parse(m[0]) as string);
    } catch {
      out.push(m[0].slice(1, -1));
    }
  }
  return out;
}

describe("finished-reply corpus (gallery and real model outputs)", () => {
  it("the fixture is small and holds the real programs", () => {
    expect(programs.length).toBeGreaterThan(250);
    expect(readFileSync(join(__dirname, "corpus.fixture.json.gz")).byteLength).toBeLessThan(120 * 1024);
  });

  it("returns every clean program byte for byte", () => {
    let clean = 0;
    for (const src of programs) {
      const before = parse(src);
      if (!before) continue;
      const m = before.meta;
      if (m.errors.length !== 0 || m.unresolved.length !== 0 || m.orphaned.length !== 0) continue;
      if (!tablesBalanced(before.root)) continue;
      clean++;
      const got = recover(src);
      expect(got.program, src.slice(0, 120)).toBe(src);
    }
    expect(clean).toBeGreaterThan(250);
  });

  it("loses no visible text in every other program, unless the safety gate refuses it", () => {
    let other = 0;
    for (const src of programs) {
      const before = parse(src);
      const m = before?.meta;
      const clean =
        !!before &&
        m.errors.length === 0 &&
        m.unresolved.length === 0 &&
        m.orphaned.length === 0 &&
        tablesBalanced(before.root);
      if (clean) continue;
      other++;
      const got = recover(src);
      if (!got.ok || got.outcome === "rejected" || !check(got.program).ok) continue;
      const after = parse(got.program);
      expect(after?.root, src.slice(0, 120)).toBeTruthy();
      const have = reachable(after.root);
      const lost = [...new Set(literals(src))].filter(
        (s) => s.trim() !== "" && !styleWords.has(s) && !/^https?:\/\//.test(s) && !have.has(s),
      );
      expect(lost, src.slice(0, 120)).toEqual([]);
    }
    expect(other).toBeGreaterThan(0);
  });
});

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const TEXT_POOL = ["café", "日本語", "αβγ", "Привет", "🚀 launch", "€ 20", "naïve résumé", "数据"];

function genProgram(seed: number): string {
  const r = rng(seed);
  let uid = 0;
  const stmts: string[] = [];
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const str = () => JSON.stringify(pick(TEXT_POOL) + " " + Math.floor(r() * 1000));
  const arr = (xs: string[]) => "[" + xs.join(", ") + "]";
  const def = (prefix: string, rhs: string) => {
    const name = prefix + ++uid;
    stmts.push(name + " = " + rhs);
    return name;
  };
  const maybeArray = (vals: string[], chance = 0.4) => {
    const inline = arr(vals);
    if (r() >= chance) return inline;
    const base = def("data", inline);
    if (r() < 0.25) return def("data", base);
    return base;
  };
  const children: string[] = [def("hdr", "CardHeader(" + str() + ", " + str() + ")"), def("txt", "TextContent(" + str() + ")")];

  // Table: inline or referenced columns and data arrays, with chains and unicode values.
  const rows = 1 + Math.floor(r() * 3);
  const cols: string[] = [];
  for (let c = 0; c < 1 + Math.floor(r() * 3); c++) {
    const values = Array.from({ length: rows }, (_, i) => (r() < 0.5 ? String(Math.floor(r() * 100) + i) : str()));
    const data = maybeArray(values);
    const col = "Col(" + str() + ", " + data + ")";
    cols.push(r() < 0.4 ? def("col", col) : col);
  }
  children.push(r() < 0.4 ? def("table", "Table(" + def("cols", arr(cols)) + ")") : def("table", "Table(" + arr(cols) + ")"));

  // Bar chart: inline or referenced labels, series arrays and value arrays.
  const labelVals = Array.from({ length: 1 + Math.floor(r() * 4) }, () => str());
  const labels = maybeArray(labelVals);
  const series: string[] = [];
  for (let s = 0; s < 1 + Math.floor(r() * 2); s++) {
    const vals = Array.from({ length: labelVals.length }, () => String(Math.floor(r() * 50)));
    const ser = "Series(" + str() + ", " + maybeArray(vals) + ")";
    series.push(r() < 0.35 ? def("series", ser) : ser);
  }
  const seriesExpr = r() < 0.4 ? def("seriesList", arr(series)) : arr(series);
  const variant = pick(["grouped", "stacked"]);
  children.push(def("chart", "BarChart(" + labels + ", " + seriesExpr + ", " + JSON.stringify(variant) + ", " + str() + ", " + str() + ")"));

  // List with referenced/inline items and optional variant/size.
  const items: string[] = [];
  for (let i = 0; i < 1 + Math.floor(r() * 3); i++) {
    const item = "ListItem(" + str() + ", " + str() + ")";
    items.push(r() < 0.35 ? def("item", item) : item);
  }
  const itemExpr = r() < 0.4 ? def("items", arr(items)) : arr(items);
  const listArgs = [itemExpr];
  if (r() < 0.75) {
    listArgs.push(JSON.stringify(pick(["number", "image"])));
    if (r() < 0.4) listArgs.push(JSON.stringify(pick(["default", "small"])));
  }
  children.push(def("list", "ListBlock(" + listArgs.join(", ") + ")"));

  let sources = "";
  if (r() < 0.35) {
    const src = "[{title: " + str() + ", sourceName: " + str() + ', url: "https://example.com/' + uid + '"}]';
    sources = ", " + (r() < 0.5 ? def("sources", src) : src);
  }
  const root = "root = Card(" + arr(children) + sources + ")";
  for (let i = stmts.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [stmts[i], stmts[j]] = [stmts[j]!, stmts[i]!];
  }
  return root + "\n" + stmts.join("\n");
}

function genTableProgram(seed: number): string {
  const r = rng(seed * 7 + 3);
  let uid = 0;
  const stmts: string[] = [];
  const str = () => JSON.stringify(TEXT_POOL[Math.floor(r() * TEXT_POOL.length)]! + " " + Math.floor(r() * 100));
  const arr = (xs: string[]) => "[" + xs.join(", ") + "]";
  const def = (prefix: string, rhs: string) => {
    const name = prefix + ++uid;
    stmts.push(name + " = " + rhs);
    return name;
  };
  const rows = 1 + Math.floor(r() * 3);
  const cols: string[] = [];
  for (let c = 0; c < 1 + Math.floor(r() * 2); c++) {
    const vals = Array.from({ length: rows }, (_, i) => (r() < 0.5 ? String(Math.floor(r() * 9) + i) : str()));
    let data = arr(vals);
    if (r() < 0.5) {
      data = def("data", data);
      if (r() < 0.25) data = def("data", data);
    }
    const col = "Col(" + str() + ", " + data + ")";
    cols.push(r() < 0.4 ? def("col", col) : col);
  }
  const table =
    r() < 0.45
      ? def("table", "Table(" + def("cols", arr(cols)) + ")")
      : def("table", "Table(" + arr(cols) + ")");
  const txt = def("txt", "TextContent(" + str() + ")");
  const hdr = def("hdr", "CardHeader(" + str() + ", " + str() + ")");
  // Keep definitions after the root in a varying order.
  for (let i = stmts.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [stmts[i], stmts[j]] = [stmts[j]!, stmts[i]!];
  }
  return "root = Card([" + hdr + ", " + txt + ", " + table + "])\n" + stmts.join("\n");
}

function countTables(root: unknown): number {
  let n = 0;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
    } else if (v && typeof v === "object") {
      const e = v as any;
      if (e.type === "element") {
        if (e.typeName === "Table") n++;
        for (const val of Object.values(e.props ?? {})) walk(val);
      } else {
        for (const val of Object.values(v)) walk(val);
      }
    }
  };
  walk(root);
  return n;
}

describe("generated valid programs", () => {
  it("returns tables, charts, cards and lists with inline/referenced arrays, reordered statements and unicode unchanged", () => {
    for (let seed = 1; seed <= 120; seed++) {
      const src = genProgram(seed);
      const before = parse(src);
      expect(before?.meta.errors, src.slice(0, 120)).toEqual([]);
      expect(before?.meta.unresolved, src.slice(0, 120)).toEqual([]);
      expect(before?.meta.orphaned, src.slice(0, 120)).toEqual([]);
      expect(tablesBalanced(before?.root), src.slice(0, 120)).toBe(true);
      expect(recover(src).program, src.slice(0, 120)).toBe(src);
    }
  });
});

describe("streaming prefixes", () => {
  it("never throws and never turns a table into another component across 30 programs", { timeout: 30_000 }, () => {
    for (let seed = 1; seed <= 30; seed++) {
      const src = genTableProgram(seed);
      for (let i = 1; i <= src.length; i++) {
        const prefix = src.slice(0, i);
        let got: ReturnType<typeof recover> | undefined;
        expect(() => {
          got = recover(prefix);
        }, prefix).not.toThrow();
        expect(() => check(prefix, true), prefix).not.toThrow();
        const before = parse(prefix);
        if (before?.root && countTables(before.root) > 0 && got?.ok && check(got.program).ok) {
          const after = parse(got.program);
          expect(after?.root ? countTables(after.root) : 0, prefix).toBeGreaterThan(0);
        }
      }
    }
  });
});
