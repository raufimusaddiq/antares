import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { createParser, createQueryManager, createStore, evaluateRoot } from "@openuidev/lang-core";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { openuiBlocks } from "./shareBlocks";
import { FILLS, baseData, dataWithFill, dataWithHole, generateCases, type GeneratedCase } from "./unknownGen";

const schema = openuiChatLibrary.toJSONSchema();
const parser = createParser(schema, openuiChatLibrary.root);
const pending = createQueryManager(null).getResult("q");
const fixtureBytes = readFileSync(join(__dirname, "unknownValues.stock.json.gz"));
const stockExpected = JSON.parse(gunzipSync(fixtureBytes).toString("utf8")) as string[];

const GAP = "\u0000gap";
const DASH = "—";
const LEAK = /Symbol\(|\[object Object\]|undefined|NaN|openui-(?:pending|missing)/;

function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "symbol" ? String(v) : v === undefined ? "__undef__" : v));
}

function evalProgram(parsed: any, qValue: unknown): any {
  const ctx = {
    getState: () => undefined,
    resolveRef: (name: string) => (name === "q" ? qValue : undefined),
    functions: {},
    actions: schema.actions,
  };
  return evaluateRoot(parsed, {
    ctx: ctx as any,
    library: openuiChatLibrary as any,
    store: createStore(),
    errors: [],
  });
}

function leafMap(value: unknown, out: Map<string, string>, path = "root"): void {
  if (value === undefined) return;
  if (value === null) {
    out.set(path, GAP);
    return;
  }
  if (typeof value === "symbol") {
    out.set(path, String(value));
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => leafMap(item, out, `${path}[${i}]`));
    return;
  }
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (o.type === "element") {
      leafMap(o.props ?? {}, out, path);
      return;
    }
    if (Array.isArray(o.steps)) {
      if (o.unavailable === true) {
        out.set(`${path}.unavailable`, "true");
        return;
      }
      o.steps.forEach((step: any, i) => leafMap(step, out, `${path}.step[${i}]`));
      return;
    }
    for (const key of Object.keys(o).sort()) {
      if (["partial", "hasDynamicProps", "componentId", "statementId", "typeName", "type"].includes(key)) continue;
      leafMap(o[key], out, `${path}.${key}`);
    }
    return;
  }
  out.set(path, typeof value === "string" ? value : String(value));
}

function piecesOf(root: any): Map<string, string> {
  const out = new Map<string, string>();
  leafMap(root, out);
  return out;
}

function draftOf(root: any): string {
  const text: string[] = [];
  const walk = (value: any) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    if (value.type === "element") return walk(value.props);
    if (Array.isArray(value.steps)) {
      for (const step of value.steps) {
        if (step.type === "continue_conversation") {
          const extra = step.context === undefined ? "" : "\n\n```json\n" + JSON.stringify(step.context, null, 2) + "\n```";
          text.push(`${step.message ?? ""}${extra}`);
        } else if (step.type === "open_url") text.push(String(step.url ?? ""));
      }
      return;
    }
    for (const v of Object.values(value)) walk(v);
  };
  walk(root);
  return text.join("\n");
}

function findLeaks(root: any, draft: string, exportText: string): string[] {
  const found: string[] = [];
  const tree = canonical(root);
  if (/Symbol\(|openui-(?:pending|missing)/.test(tree)) found.push("symbol in tree");
  if (LEAK.test(tree)) found.push(`leak in tree: ${LEAK.exec(tree)?.[0]}`);
  if (LEAK.test(draft)) found.push(`leak in draft: ${LEAK.exec(draft)?.[0]}`);
  if (LEAK.test(exportText)) found.push(`leak in export: ${LEAK.exec(exportText)?.[0]}`);
  return found;
}

function liveValuesManager() {
  let current = new Map<string, unknown>();
  let waiter: (() => void) | null = null;
  const manager = createQueryManager({
    callTool: async (_name: string, args: unknown) => current.get((args as { url?: string })?.url ?? ""),
  } as any);
  manager.activate();
  manager.subscribe(() => waiter?.());
  async function valuesFor(c: GeneratedCase) {
    const holedData = c.hole === "pending" ? null : dataWithHole(c.slot, c.hole);
    const fills = FILLS.map((fill) => dataWithFill(c.slot, fill));
    const base = `https://data.example.org/q/${c.id}`;
    const urls = ["holed", ...fills.map((_, i) => `f${i}`)].map((tag) => `${base}/${tag}`);
    current = new Map([[urls[0], holedData], ...fills.map((d, i) => [urls[i + 1], d] as [string, unknown])]);
    manager.evaluateQueries(urls.map((url, i) => ({
      statementId: `k${i}`,
      toolName: "public_json",
      args: { url },
      defaults: null,
      complete: true,
    })) as any);
    await new Promise<void>((resolve) => {
      const check = () => {
        const snap = manager.getSnapshot() as any;
        if (urls.every((_, i) => snap[`k${i}`] !== undefined) && snap.__openui_loading.length === 0) {
          waiter = null;
          resolve();
        }
      };
      waiter = check;
      check();
    });
    return {
      holed: c.hole === "pending" ? pending : manager.getResult("k0"),
      fills: fills.map((_, i) => manager.getResult(`k${i + 1}`)),
    };
  }
  return { valuesFor, dispose: () => manager.dispose() };
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});

describe("unknown values: seeded property tests (P-A/P-B/P-C/P-D)", () => {
  it("holds for 3,000 generated programs across three fixed seeds", async () => {
    const cases = generateCases();
    expect(cases).toHaveLength(3000);
    expect(stockExpected).toHaveLength(cases.length);
    expect(fixtureBytes.byteLength).toBeLessThan(300 * 1024);
    const live = liveValuesManager();
    const failures: string[] = [];
    try {
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i];
        const parsed = parser.parse(c.source);
        if (parsed.meta.errors.length) {
          failures.push(`parse seed ${c.seed} #${c.index} tag=${c.tag} ${JSON.stringify(parsed.meta.errors.map((e: any) => e.message))} :: ${c.source}`);
          continue;
        }
        const { holed, fills } = await live.valuesFor(c);
        const holedTree = evalProgram(parsed, holed);
        const fillTrees = fills.map((value) => evalProgram(parsed, value));
        const holedPieces = piecesOf(holedTree);
        const fillPieces = fillTrees.map(piecesOf);
        const fillCanon = fillPieces.map((m) => canonical([...m.entries()]));
        const fillsSame = fillCanon.every((s) => s === fillCanon[0]);
        // P-A: concrete pieces shown with the hole must not guess (dash/gap and null/fallback checks exempt).
        if (!c.nullCheck) {
          for (const [path, value] of holedPieces) {
            if (value === DASH || value === GAP) continue;
            for (const fp of fillPieces) {
              const other = fp.get(path);
              if (other !== undefined && other !== value) {
                failures.push(`P-A seed ${c.seed} #${c.index} hole=${c.hole} tag=${c.tag} path=${path} holed=${JSON.stringify(value)} fill=${JSON.stringify(other)} :: ${c.source}`);
                break;
              }
            }
          }
        }
        // P-B: if every fill shows the same output, the holed output may hide it only for aggregate/filter input.
        if (fillsSame && c.hole !== "pending" && !c.aggregate && !c.nullCheck) {
          if (canonical([...holedPieces.entries()]) !== canonical([...fillPieces[0].entries()])) {
            failures.push(`P-B seed ${c.seed} #${c.index} hole=${c.hole} tag=${c.tag} hidden=${canonical([...fillPieces[0].entries()]).slice(0, 250)} holed=${canonical([...holedPieces.entries()]).slice(0, 250)} :: ${c.source}`);
          }
        }
        // P-C: complete patched data equals stock, both as live query data and as a no-query program.
        const completeTree = evalProgram(parsed, baseData());
        const liveCanon = canonical({ root: completeTree, errors: [] });
        if (liveCanon !== stockExpected[i]) {
          failures.push(`P-C(live) seed ${c.seed} #${c.index} tag=${c.tag} live=${liveCanon.slice(0, 250)} stock=${stockExpected[i].slice(0, 250)} :: ${c.source}`);
        }
        const literal = parser.parse(c.literalSource);
        const patchedLiteral = evalProgram(literal, pending);
        const literalCanon = canonical({ root: patchedLiteral, errors: [] });
        if (literalCanon !== stockExpected[i]) {
          failures.push(`P-C(noquery) seed ${c.seed} #${c.index} tag=${c.tag} patched=${literalCanon.slice(0, 250)} stock=${stockExpected[i].slice(0, 250)} :: ${c.literalSource}`);
        }
        // P-D: no marker/symbol/object coercion/undefined/NaN in props, draft or export.
        const leak = findLeaks(holedTree, draftOf(holedTree), "");
        if (leak.length) failures.push(`P-D seed ${c.seed} #${c.index} hole=${c.hole} tag=${c.tag} ${leak.join("; ")} :: ${c.source}`);
        for (let f = 0; f < fillTrees.length; f++) {
          const lf = findLeaks(fillTrees[f], draftOf(fillTrees[f]), "");
          if (lf.length) {
            failures.push(`P-D(fill ${String(FILLS[f])}) seed ${c.seed} #${c.index} hole=${c.hole} tag=${c.tag} ${lf.join("; ")} :: ${c.source}`);
            break;
          }
        }
        if (i % 31 === 0) {
          const exportText = JSON.stringify(openuiBlocks(c.literalSource));
          const exLeak = findLeaks(completeTree, draftOf(completeTree), exportText);
          if (exLeak.length) failures.push(`P-D(export) seed ${c.seed} #${c.index} tag=${c.tag} ${exLeak.join("; ")} :: ${c.literalSource}`);
          const pendingExport = JSON.stringify(openuiBlocks(c.source));
          if (LEAK.test(pendingExport)) {
            failures.push(`P-D(pendingExport) seed ${c.seed} #${c.index} tag=${c.tag} ${LEAK.exec(pendingExport)?.[0]} :: ${c.source}`);
          }
        }
      }
    } finally {
      live.dispose();
    }
    if (failures.length) {
      const bySeed = new Map<number, number>();
      for (const f of failures) {
        const m = /seed (\d+)/.exec(f)!;
        bySeed.set(Number(m[1]), (bySeed.get(Number(m[1])) || 0) + 1);
      }
      const programOf = (f: string) => f.split(" :: ")[1] ?? f;
      const smallest = [...failures].sort((a, b) => programOf(a).length - programOf(b).length || a.length - b.length)[0];
      throw new Error(
        `property test failures: ${failures.length} (seeds ${JSON.stringify([...bySeed])})\n` +
          failures.slice(0, 25).join("\n") +
          `\nsmallest program: ${smallest}`,
      );
    }
    expect(stockExpected.length).toBeGreaterThanOrEqual(3000);
  }, 60000); // slow CI machines take longer than 15 s on the full generated set
});