// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { createParser, createQueryManager, createStore, evaluate, evaluateRoot } from "@openuidev/lang-core";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { followUpText, runAction, safeUrl } from "./actions";
import { openuiBlocks } from "./shareBlocks";

const schema = openuiChatLibrary.toJSONSchema();
const parser = createParser(schema, openuiChatLibrary.root);
const pending = createQueryManager(null).getResult("q");
const QUERY = 'q = Query("public_json", {url: "https://data.example.org/q"}, null)';

function ctxOf(values: Record<string, unknown> = {}, state: Record<string, unknown> = {}) {
  return {
    getState: (name: string) => state[name],
    resolveRef: (name: string) => (Object.hasOwn(values, name) ? values[name] : pending),
    functions: {},
    actions: schema.actions,
  };
}

function astOf(expression: string) {
  const result = parser.parse(`root = TextContent(${expression})\n${QUERY}`);
  return (result.root as any).props.text;
}

function valueOf(expression: string, values: Record<string, unknown> = {}, state: Record<string, unknown> = {}) {
  return evaluate(astOf(expression), ctxOf(values, state) as any);
}

const missing = valueOf("r.absent", { r: {} });

function evalProgram(source: string, values: Record<string, unknown> = {}, state: Record<string, unknown> = {}): any {
  const result = parser.parse(source);
  return evaluateRoot(result, {
    ctx: ctxOf(values, state) as any,
    library: openuiChatLibrary as any,
    store: createStore(),
    errors: [],
  });
}

async function liveResult(source: string, data: unknown) {
  const result = parser.parse(source);
  const manager = createQueryManager({ callTool: async () => data } as any);
  const loaded = new Promise<void>((resolve) => {
    const off = manager.subscribe(() => {
      const snap = manager.getSnapshot() as any;
      if (snap.q !== undefined && snap.__openui_loading.length === 0) {
        off();
        resolve();
      }
    });
  });
  const ctx = {
    getState: () => undefined,
    resolveRef: (name: string) => manager.getResult(name),
    functions: {},
    actions: schema.actions,
  };
  manager.activate();
  manager.evaluateStatements(result.queryStatements, ctx as any, {});
  await Promise.race([loaded, new Promise((_, reject) => setTimeout(() => reject(new Error("query timeout")), 500))]);
  const root = evaluateRoot(result, {
    ctx: ctx as any,
    library: openuiChatLibrary as any,
    store: createStore(),
    errors: [],
  });
  return { root, manager };
}

function hasSymbol(value: unknown, seen = new Set<unknown>()): boolean {
  if (typeof value === "symbol") return true;
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some((item) => hasSymbol(item, seen));
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("unknown values from live query data", () => {
  it("converts null array elements at any depth in getResult, caches the copy, and keeps null object fields", async () => {
    const data = {
      nums: [5, null, 15],
      checks: [true, null, false],
      rows: [{ name: "A", score: 5 }, { name: "B" }, { name: "C", score: 15 }],
      deep: { values: [1, null, [2, null]] },
      nullable: { field: null },
    };
    const source = `root = Card([t])\nt = TextContent(q.v)\n${QUERY}`;
    const { manager } = await liveResult(source, data);
    const got = manager.getResult("q") as any;
    expect(got).not.toBe(data);
    expect(manager.getResult("q")).toBe(got);
    expect(typeof got.nums[1]).toBe("symbol");
    expect(typeof got.deep.values[1]).toBe("symbol");
    expect(typeof got.deep.values[2][1]).toBe("symbol");
    expect(got.checks[1]).toBe(missing);
    expect(got.nullable.field).toBeNull();
    expect(got.rows[1]).toEqual({ name: "B" });
    manager.dispose();
  });

  it("never lets null array entries become zero, a boolean branch, or a share", async () => {
    const data = {
      nums: [5, null, 15],
      checks: [true, null, false],
      rows: [{ name: "A", score: 5 }, { name: "B" }, { name: "C", score: 15 }],
    };
    const source = `root = Card([x])\nx = TextContent("x")\n${QUERY}`;
    const { manager } = await liveResult(source, data);
    const values = { q: manager.getResult("q") };
    for (const expression of ["@Sum(q.nums)", "@Avg(q.nums)", "@Min(q.nums)", "@Max(q.nums)"]) {
      expect(valueOf(expression, values)).toBe(missing);
    }
    for (const name of ["Round", "Abs", "Floor", "Ceil"]) {
      const rounded = valueOf(`@${name}(q.nums, 1)`, values) as any;
      expect(Array.isArray(rounded)).toBe(true);
      expect(rounded[0]).toBe(5);
      expect(rounded[2]).toBe(15);
      expect(rounded[1]).toBe(missing);
    }
    const table = evalProgram(`root = Card([tbl])\ntbl = Table([Col("Rounded", @Round(q.nums, 1))])\n${QUERY}`, values);
    expect(table.props.children[0].props.columns[0].props.data).toEqual([5, "—", 15]);

    const list = evalProgram(`root = Card([l])\nl = ListBlock(@Each(q.checks, flag, ListItem(flag ? "Paid" : "Not paid")))\n${QUERY}`, values);
    expect(list.props.children[0].props.items.map((item: any) => item.props.title)).toEqual(["Paid", "—", "Not paid"]);

    const charts = evalProgram(`root = Card([p, r, s, b, l, a])\np = PieChart(q.rows.name, q.rows.score)\nr = RadialChart(q.rows.name, q.rows.score)\ns = SingleStackedBarChart(q.rows.name, q.rows.score)\nb = BarChart(["A", "B", "C"], [Series("Cost", q.rows.score)])\nl = LineChart(["A", "B", "C"], [Series("Cost", q.rows.score)])\na = AreaChart(["A", "B", "C"], [Series("Cost", q.rows.score)])\n${QUERY}`, values);
    for (const i of [0, 1, 2]) {
      expect(charts.props.children[i].typeName).toBe("TextContent");
      expect(charts.props.children[i].props.text).toBe("—");
    }
    for (const i of [3, 4, 5]) {
      expect(charts.props.children[i].props.series[0].props.values).toEqual([5, null, 15]);
    }
    manager.dispose();
  });

  it("unavailable actions keep the component visible, draft nothing, and use native disabled", async () => {
    const add = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { name: "A" }, fetchedAt: "2026-12-22T10:00:00Z" }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const source = [
      'root = Card([b, l, form, ib])',
      QUERY,
      'b = Buttons([Button("Track order", @ToAssistant("Track " + q.orderId)), Button("Keep", @ToAssistant("Keep"))])',
      'l = ListBlock([ListItem("Row", "Review", null, "Review", @ToAssistant("Use " + q.orderId))])',
      'form = Form("f", Buttons([Button("Submit", @ToAssistant("Submit", {id: q.orderId}))]), [])',
      'ib = IconButton("Go", Icon("settings", "tools"), @ToAssistant("Go " + q.orderId))',
    ].join("\n");
    const view = render(
      <ReplyContext.Provider value={{ reply: add, trusted: ["https://data.example.org/q"], live: true }}>
        <RichBlock source={source} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(view.container.textContent).toContain("Fetched at"));
    expect(view.container.textContent).not.toContain("Symbol(");
    const track = view.container.querySelectorAll("button");
    expect(track.length).toBeGreaterThanOrEqual(1);
    const button = [...track].find((b) => b.textContent === "Track order")!;
    expect(button).toBeTruthy();
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(add).not.toHaveBeenCalled();
    const submit = [...track].find((b) => b.textContent === "Submit")!;
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(add).not.toHaveBeenCalled();
    const go = [...track].find((b) => b.getAttribute("aria-label") === "Go")!;
    expect(go).toBeTruthy();
    expect(go.disabled).toBe(true);
    fireEvent.click(go);
    expect(add).not.toHaveBeenCalled();
    const keep = [...track].find((b) => b.textContent === "Keep")!;
    expect(keep.disabled).toBe(false);
    fireEvent.click(keep);
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith("Keep");
    expect(view.container.textContent).toContain("Row");
    expect(view.container.querySelectorAll('[role="button"]')).toHaveLength(0);
    const tree = evalProgram(source, { q: {} });
    expect(hasSymbol(tree)).toBe(false);
    expect(JSON.stringify(tree, (_k, v) => (typeof v === "symbol" ? String(v) : v))).not.toContain("Symbol(");
    view.unmount();
  });

  it("guards marker values and marker text in actions.ts", () => {
    const reply = vi.fn();
    const symbol = Symbol("openui-missing");
    const msgEvent = { type: "continue_conversation", params: { message: "Track " + String(symbol) }, humanFriendlyMessage: "", formState: {} };
    expect(followUpText(msgEvent)).toBeNull();
    expect(runAction("continue_conversation", msgEvent, { reply })).toEqual({ ok: false, reason: "invalid payload" });
    const contextEvent = { type: "continue_conversation", params: { message: "Track", context: { id: symbol } }, humanFriendlyMessage: "Track", formState: {} };
    expect(followUpText(contextEvent)).toBeNull();
    expect(runAction("continue_conversation", contextEvent, { reply })).toEqual({ ok: false, reason: "invalid payload" });
    expect(followUpText({ type: "continue_conversation", params: { message: "Track", context: { id: missing } }, humanFriendlyMessage: "Track", formState: {} })).toBeNull();
    expect(safeUrl({ params: { url: symbol } })).toBeNull();
    expect(reply).not.toHaveBeenCalled();
  });

  it("shows string length and indexing as stock does", () => {
    const source = [
      "root = Card([a, b, c, d])",
      'code = "AB12"',
      'person = "Max"',
      'a = TextContent("Length: " + code.length)',
      'b = TextContent("Initial: " + person[0])',
      'c = TextContent("Loaded length: " + q.code.length)',
      'd = TextContent("Loaded initial: " + q.person[0])',
      QUERY,
    ].join("\n");
    const tree = evalProgram(source, { q: { code: "AB12", person: "Max" } });
    expect(tree.props.children.map((c: any) => c.props.text)).toEqual(["Length: 4", "Initial: M", "Loaded length: 4", "Loaded initial: M"]);
    const types = evalProgram(source);
    expect(types.props.children.map((c: any) => c.props.text)).toEqual(["Length: 4", "Initial: M", "—", "—"]);
  });

  it("First/Last only read the selected element", () => {
    const values = { q: { rows: [{ score: 5 }, {}, { score: 15 }] } };
    expect(valueOf("@First(q.rows.score)", values)).toBe(5);
    expect(valueOf("@Last(q.rows.score)", values)).toBe(15);
    expect(valueOf("q.rows.score", values)).toEqual([5, missing, 15]);
    expect(valueOf("@First(q.rows).score", values)).toBe(5);
    expect(valueOf("@Last(q.rows.score)", { q: { rows: [{}, { score: 15 }] } })).toBe(15);
    expect(valueOf("@First(q.rows.score)", { q: { rows: [{}, { score: 15 }] } })).toBe(missing);
  });

  it("matches stock nullish equality for non-marker values, including unset state", () => {
    const source = 'root = Card([a, b, c, d])\na = TextContent($val == null ? "none" : "some")\nb = TextContent($val != null ? "some" : "none")\nc = TextContent(0 == null ? "none" : "some")\nd = TextContent({x:1}.y == null ? "none" : "some")';
    expect(evalProgram(source).props.children.map((c: any) => c.props.text)).toEqual(["none", "none", "some", "none"]);
    expect(evalProgram(source, {}, { $val: 0 }).props.children.map((c: any) => c.props.text)).toEqual(["some", "some", "some", "none"]);
    expect(evalProgram(source, {}, { $val: null }).props.children.map((c: any) => c.props.text)).toEqual(["none", "none", "some", "none"]);
  });

  it("Count of a wrapped pending @Each is pending, and normal Count still counts", () => {
    const source = `root = Card([a, b])\na = TextContent("Wrapped: " + @Count([@Each(q.rows, i, i.name)]))\nb = TextContent("Rows: " + @Count(q.rows))\n${QUERY}`;
    expect(evalProgram(source, { q: pending }).props.children.map((c: any) => c.props.text)).toEqual(["—", "—"]);
    expect(evalProgram(source, { q: { rows: [{ name: "A" }, { name: "B" }, { name: "C" }] } }).props.children.map((c: any) => c.props.text)).toEqual(["Wrapped: 3", "Rows: 3"]);
    expect(valueOf("@Count([@Each(q.rows, i, i.name)])", { q: pending })).toBe(pending);
    expect(valueOf("@Count([@Each(q.rows, i, i.name)])", { q: { rows: [{ name: "A" }, { name: "B" }, { name: "C" }] } })).toBe(3);
    expect(valueOf("@Count(q.nums)", { q: { nums: [5, missing, 15] } })).toBe(3);
    const exported = JSON.stringify(openuiBlocks(source));
    expect(exported).not.toContain("Wrapped: 1");
    expect(exported).toContain("—");
  });

  it("does not convert arrays containing markers to strings or numbers", () => {
    const values = { q: { nums: [5, missing, 15], rows: [{ score: 5 }, {}, { score: 15 }] } };
    const source = `root = Card([a, b, c])\na = TextContent("Scores: " + q.rows.score)\nb = TextContent("Total: " + (q.nums * 2))\nc = TextContent("Neg: " + (-q.nums))\n${QUERY}`;
    const tree = evalProgram(source, values);
    expect(tree.props.children.map((c: any) => c.props.text)).toEqual(["—", "—", "—"]);
    expect(valueOf('"Scores: " + q.rows.score', values)).toBe(missing);
    expect(valueOf("q.nums * 2", values)).toBe(missing);
    expect(valueOf("-q.nums", values)).toBe(missing);
  });

  it("preserves Carousel slide grouping while still flattening a list loop", () => {
    const carousel = evalProgram('root = Card([c])\nc = Carousel([[TextContent("A " + (3+4)), TextContent("A2")], [TextContent("B"), TextContent("B2")]], "card")');
    const slides = carousel.props.children[0].props.children;
    expect(slides).toHaveLength(2);
    expect(slides.map((slide: any[]) => slide.map((el: any) => el.props.text))).toEqual([["A 7", "A2"], ["B", "B2"]]);
    const dynamic = evalProgram('root = Card([c])\nc = Carousel(@Each(q.slides, s, [TextContent(s.a), TextContent(s.b)]), "card")\n' + QUERY, { q: { slides: [{ a: "A", b: "A2" }, { a: "B", b: "B2" }] } });
    expect(dynamic.props.children[0].props.children).toHaveLength(2);
    const wrapped = evalProgram('root = Card([c])\nc = Carousel([@Each(q.slides, s, [TextContent(s.a), TextContent(s.b)])], "card")\n' + QUERY, { q: { slides: [{ a: "A", b: "A2" }, { a: "B", b: "B2" }] } });
    expect(wrapped.props.children[0].props.children).toHaveLength(1);
    const list = evalProgram('root = Card([l])\nl = ListBlock([@Each(q.rows, r, ListItem(r.name))])\n' + QUERY, { q: { rows: [{ name: "A" }, { name: "B" }] } });
    expect(list.props.children[0].props.items).toHaveLength(2);
  });
});
