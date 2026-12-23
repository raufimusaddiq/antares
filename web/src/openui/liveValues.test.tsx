// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import { createParser, createQueryManager, createStore, evaluate, evaluateRoot } from "@openuidev/lang-core";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";

const schema = openuiChatLibrary.toJSONSchema();
const parser = createParser(schema, openuiChatLibrary.root);
const pending = createQueryManager(null).getResult("q");
const actions = schema.actions;
const QUERIES = [
  'q = Query("public_json", {url: "https://data.example.org/q"}, null)',
  'r = Query("public_json", {url: "https://data.example.org/r"}, null)',
].join("\n");

function ctxOf(values: Record<string, unknown>) {
  return {
    getState: () => undefined,
    resolveRef: (name: string) => values[name],
    functions: {},
    actions,
  };
}

function astOf(expression: string): any {
  const result = parser.parse(`root = TextContent(${expression})\n${QUERIES}`);
  return (result.root as any).props.text;
}

function valueOf(expression: string, values: Record<string, unknown> = {}): any {
  return evaluate(astOf(expression), ctxOf(values) as any);
}

const missing = valueOf("r.absent", { r: {} });

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});

function evalProgram(source: string, values: Record<string, unknown> = {}): any {
  const result = parser.parse(source);
  return evaluateRoot(result, {
    ctx: ctxOf(values) as any,
    library: openuiChatLibrary as any,
    store: createStore(),
    errors: [],
  });
}

function textOf(node: any): unknown {
  return node?.props?.text;
}

describe("unknown live values through the real parser and evaluator", () => {
  it("keeps PENDING and MISSING markers through member and index reads", () => {
    expect(valueOf("q", { q: pending })).toBe(pending);
    expect(valueOf("q.a", { q: pending })).toBe(pending);
    expect(valueOf("q.length", { q: pending })).toBe(pending);
    expect(valueOf("q[0].a", { q: pending })).toBe(pending);
    expect(missing).not.toBe(pending);
    expect(missing).not.toBe(null);
    expect(valueOf("q.a", { q: {} })).toBe(missing);
    expect(valueOf("q.a", { q: { a: null } })).toBe(missing);
    expect(valueOf("q.a", { q: { a: undefined } })).toBe(missing);
    expect(valueOf("q[2]", { q: [1, 2] })).toBe(missing);
    expect(valueOf("q[1]", { q: [1, null] })).toBe(missing);
    expect(valueOf("q.a", { q: { a: 0 } })).toBe(0);
    expect(valueOf("q.a", { q: { a: false } })).toBe(false);
    expect(valueOf('q.a', { q: { a: "" } })).toBe("");
  });

  it("maps a member over an array per row, keeps positions, and keeps .length", () => {
    const rows = [{ name: "A" }, { other: 1 }, { name: null }, { name: "C" }];
    const mapped = valueOf("q.rows.name", { q: { rows } });
    expect(Array.isArray(mapped)).toBe(true);
    expect(mapped).toEqual(["A", missing, missing, "C"]);
    expect(valueOf("q.rows.length", { q: { rows } })).toBe(4);
    expect(valueOf("q.missing.length", { q: {} })).toBe(missing);
  });

  it("treats MISSING as null only in == and != null and keeps PENDING pending", () => {
    expect(valueOf("q.a == null", { q: {} })).toBe(true);
    expect(valueOf("null == q.a", { q: {} })).toBe(true);
    expect(valueOf("q.a != null", { q: {} })).toBe(false);
    expect(valueOf("null != q.a", { q: { a: null } })).toBe(false);
    expect(valueOf("q.a == null", { q: { a: 0 } })).toBe(false);
    expect(valueOf("q.a == null", { q: pending })).toBe(pending);
    expect(valueOf("q.a != null", { q: pending })).toBe(pending);
    expect(valueOf("q.a == 1", { q: {} })).toBe(missing);
    expect(valueOf("q.a != 1", { q: {} })).toBe(missing);
  });

  it("returns the marker from any other binary or unary operator, PENDING winning", () => {
    for (const expression of [
      "q.a + 1",
      "q.a - 1",
      "q.a * 2",
      "q.a / 2",
      "q.a > 1",
      "q.a < 1",
      "q.a == 1",
      "q.a != 1",
      "!q.a",
      "-q.a",
    ]) {
      expect(valueOf(expression, { q: {} })).toBe(missing);
    }
    expect(valueOf("q.a + r.b", { q: pending, r: {} })).toBe(pending);
    expect(valueOf("q.a + r.b", { q: {}, r: pending })).toBe(pending);
    expect(valueOf("!r.b", { r: pending })).toBe(pending);
  });

  it("short-circuits && on a falsy real left and propagates a marker left", () => {
    expect(valueOf("0 && q.a", { q: pending })).toBe(0);
    expect(valueOf("false && q.a", { q: pending })).toBe(false);
    expect(valueOf('"" && q.a', { q: pending })).toBe("");
    expect(valueOf("null && q.a", { q: pending })).toBe(null);
    expect(valueOf("q.a && 5", { q: pending })).toBe(pending);
    expect(valueOf("q.a && 5", { q: {} })).toBe(missing);
    expect(valueOf("true && q.a", { q: {} })).toBe(missing);
  });

  it("uses an explicit || fallback for MISSING but keeps PENDING pending", () => {
    expect(valueOf("1 || q.a", { q: {} })).toBe(1);
    expect(valueOf('"x" || q.a', { q: pending })).toBe("x");
    expect(valueOf('q.a || "fallback"', { q: {} })).toBe("fallback");
    expect(valueOf('q.a || "fallback"', { q: { a: "" } })).toBe("fallback");
    expect(valueOf('q.a || "fallback"', { q: { a: "yes" } })).toBe("yes");
    expect(valueOf('q.a || "fallback"', { q: pending })).toBe(pending);
    expect(valueOf("q.a || r.b", { q: {}, r: pending })).toBe(pending);
  });

  it("only evaluates the chosen ternary branch, and a marker condition gives the marker", () => {
    expect(valueOf('q.a ? "yes" : "no"', { q: {} })).toBe(missing);
    expect(valueOf('q.a ? "yes" : "no"', { q: pending })).toBe(pending);
    expect(valueOf('false ? q.a : "no"', { q: {} })).toBe("no");
    expect(valueOf('true ? "yes" : q.a', { q: {} })).toBe("yes");
    expect(valueOf('1 ? "yes" : q.a', { q: pending })).toBe("yes");
  });

  it("propagates markers through aggregate, count, filter, sort and rounding builtins", () => {
    const data = {
      q: {
        nums: [1, 2, 3],
        badRows: [{ v: 1 }, {}, { v: 3 }],
        rows: [
          { ready: true, label: "A" },
          { label: "B" },
          { ready: false, label: "C" },
        ],
        costRows: [{ cost: 11 }, {}, { cost: 33 }],
      },
    };
    expect(valueOf("@Sum(q.nums)", data)).toBe(6);
    for (const expression of [
      "@Sum(q.badRows.v)",
      "@Avg(q.badRows.v)",
      "@Min(q.badRows.v)",
      "@Max(q.badRows.v)",
      "@Sum(q.nope)",
    ]) {
      expect(valueOf(expression, data)).toBe(missing);
    }
    expect(valueOf("@Sum(r.nope)", { r: pending })).toBe(pending);
    expect(valueOf("@Round(q.nope)", data)).toBe(missing);
    expect(valueOf("@Abs(q.nope)", data)).toBe(missing);
    expect(valueOf("@Floor(q.nope)", data)).toBe(missing);
    expect(valueOf("@Ceil(q.nope)", data)).toBe(missing);
    expect(valueOf("@Round(q.nums, 1)", data)).toEqual([1, 2, 3]);
    expect(valueOf("@Count(q.rows)", data)).toBe(3);
    expect(valueOf("@Count(q.costRows.cost)", data)).toBe(3);
    expect(valueOf("@Count(q.nope)", data)).toBe(missing);
    expect(valueOf("@Count(r.nope)", { r: pending })).toBe(pending);

    expect(valueOf('@Filter(q.rows, "ready", "==", true)', data)).toBe(missing);
    const filtered = valueOf('@Filter(q.rows, "label", "!=", "B")', data);
    expect(filtered.map((row: any) => row.label)).toEqual(["A", "C"]);
    const nullFilter = valueOf('@Filter(q.rows, "ready", "==", null)', data);
    expect(nullFilter.map((row: any) => row.label)).toEqual(["B"]);
    expect(valueOf('@Sort(q.rows, "ready", "asc")', data)).toBe(missing);
    expect(valueOf('@Sort(q.rows, "skip", "asc")', data)).toBe(missing);
    expect(valueOf('@Sort(q.rows, "label", "desc")', data).map((row: any) => row.label)).toEqual(["C", "B", "A"]);
    expect(valueOf('@Filter(r.rows, "ready", "==", true)', { r: pending })).toBe(pending);
    expect(valueOf('@Sort(r.rows, "ready", "asc")', { r: pending })).toBe(pending);
  });

  it("evaluates @Each per item so one missing field affects only that item", () => {
    const data = {
      q: {
        rows: [
          { label: "A", ready: true },
          { label: "B" },
          { label: "C", ready: false },
        ],
      },
    };
    const each = valueOf('@Each(q.rows, item, item.ready ? "Ready" : "Not ready")', data);
    expect(each).toEqual(["Ready", missing, "Not ready"]);
    expect(valueOf("@Each(r.rows, item, item.ready)", { r: pending })).toBe(pending);
  });

  it("resolves markers in props: text, table cells, chart gaps, required and optional props", () => {
    const text = evalProgram(
      [
        "root = Card([a, b])",
        `q = Query("public_json", {url: "https://data.example.org/q"}, null)`,
        "a = TextContent(q.title)",
        'b = TextContent("Hi", q.size)',
      ].join("\n"),
    );
    expect(text.props.children[0].props.text).toBe("—");
    expect(text.props.children[1].props.text).toBe("Hi");
    expect("size" in text.props.children[1].props).toBe(false);

    const table = evalProgram(
      [
        "root = Card([tbl])",
        `q = Query("public_json", {url: "https://data.example.org/q"}, null)`,
        'tbl = Table([Col("Cost", q.rows.cost), Col("One", [q.missing, 0])])',
      ].join("\n"),
      { q: { rows: [{ cost: 11 }, {}, { cost: 33 }] } },
    );
    const columns = table.props.children[0].props.columns;
    expect(columns[0].props.data).toEqual([11, "—", 33]);
    expect(columns[1].props.data).toEqual(["—", 0]);

    const gaps = evalProgram(
      [
        "root = Card([chart, whole])",
        `q = Query("public_json", {url: "https://data.example.org/q"}, null)`,
        'chart = BarChart(["A", "B", "C"], [Series("Cost", q.rows.cost)])',
        'whole = BarChart(["A"], [Series("Cost", q.missing)])',
      ].join("\n"),
      { q: { rows: [{ cost: 11 }, {}, { cost: 33 }] } },
    );
    expect(gaps.props.children[0].typeName).toBe("BarChart");
    expect(gaps.props.children[0].props.series[0].props.values).toEqual([11, null, 33]);
    expect(gaps.props.children[1].typeName).toBe("TextContent");
    expect(textOf(gaps.props.children[1])).toBe("—");

    const required = evalProgram(
      [
        "root = Card([rows, pic, btn, link, section])",
        `q = Query("public_json", {url: "https://data.example.org/q"}, null)`,
        "rows = EntityList(q.rows)",
        'pic = Image("Alt", q.src)',
        'btn = Button("Go", q.action)',
        'link = TextContent("See " + q.href)',
        'section = SectionBlock([SectionItem("v", "T", [q.body ? TextContent("yes") : TextContent("no")])])',
      ].join("\n"),
      { q: {} },
    );
    expect(required.props.children.slice(0, 3).map((c: any) => c.typeName)).toEqual(["TextContent", "TextContent", "Button"]);
    expect(required.props.children.slice(0, 2).map((c: any) => c.props.text)).toEqual(["—", "—"]);
    expect(required.props.children[2].props.action).toEqual({ steps: [], unavailable: true });
    expect(textOf(required.props.children[3])).toBe("—");
    const content = required.props.children[4].props.sections[0].props.content;
    expect(content[0].typeName).toBe("TextContent");
    expect(content[0].props.text).toBe("—");
  });

  it("keeps real 0, false and empty string and root markers visible as dashes", () => {
    const real = evalProgram(
      [
        "root = Card([z, f, s])",
        `q = Query("public_json", {url: "https://data.example.org/q"}, null)`,
        'z = TextContent("Count " + q.n)',
        'f = TextContent(q.b ? "Yes" : "No")',
        's = TextContent("Name [" + q.s + "]")',
      ].join("\n"),
      { q: { n: 0, b: false, s: "" } },
    );
    expect(real.props.children.map((c: any) => c.props.text)).toEqual(["Count 0", "No", "Name []"]);
    const rootMarker = evalProgram(
      [
        "root = EntityList(q.rows)",
        `q = Query("public_json", {url: "https://data.example.org/q"}, null)`,
      ].join("\n"),
      { q: {} },
    );
    expect(rootMarker.typeName).toBe("TextContent");
    expect(rootMarker.props.text).toBe("—");
  });
});

describe("R1 mixed feed rows through the real renderer", () => {
  const feed = {
    city: "Fjord",
    rows: [
      { label: "A", cost: 11, ready: true },
      { label: "B" },
      { label: "C", cost: 33, ready: false },
    ],
    blank: [],
    paid: null,
    stock: null,
    hasStock: false,
    active: true,
    payment: { amount: 15 },
  };
  const url = "https://data.example.org/mixedfeed";
  const query = `q = Query("public_json", {url: "${url}"}, null)`;

  async function renderLive(source: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ data: feed, fetchedAt: "2026-12-22T10:00:00Z" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const view = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [url], live: true }}>
        <RichBlock source={source} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(view.container.textContent).toContain("Fetched at"));
    return view;
  }

  it("row 1: null-guarded paid and a second paid read show Unknown and —, not Unpaid", async () => {
    const view = await renderLive([
      `root = Card([TextContent(q.paid == null ? "Unknown" : "Known"), TextContent(q.paid ? "Paid" : "Unpaid")])`,
      query,
    ].join("\n"));
    expect(view.container.textContent).toContain("Unknown");
    expect(view.container.textContent).not.toContain("Unpaid");
    expect(view.container.textContent).not.toContain("Paid");
    expect(view.container.textContent).toContain("—");
    view.unmount();
  });

  it("row 2: a dynamic row index missing ready shows —, while literal row indices keep their positions", async () => {
    const view = await renderLive([
      "root = Card([a, b, c, d])",
      query,
      "k = 1",
      'a = TextContent(q.rows[k].ready ? "Ready" : "Failed")',
      'b = TextContent(q.rows[1].ready ? "Ready" : "Failed")',
      'c = TextContent(q.rows[0].ready ? "Ready" : "Failed")',
      'd = TextContent(q.rows[2].ready ? "Ready" : "Failed")',
    ].join("\n"));
    expect(view.container.textContent).toContain("Ready");
    expect(view.container.textContent).toContain("Failed");
    expect(view.container.textContent).toContain("—");
    expect(view.container.textContent).not.toContain("FailedFailed");
    view.unmount();
  });

  it("row 3: @Each missing ready affects only row B", async () => {
    const view = await renderLive([
      "root = Card([x])",
      query,
      'x = ListBlock(@Each(q.rows, item, ListItem(item.label, item.ready ? "Ready" : "Not ready")))',
    ].join("\n"));
    expect(view.container.textContent).toContain("A");
    expect(view.container.textContent).toContain("B");
    expect(view.container.textContent).toContain("C");
    expect(view.container.textContent).toContain("Ready");
    expect(view.container.textContent).toContain("Not ready");
    expect(view.container.textContent).toContain("—");
    view.unmount();
  });

  it("row 4: a parenthesized payment missing paid shows —, not Unpaid", async () => {
    const view = await renderLive([
      `root = Card([TextContent((q.payment).paid ? "Paid" : "Unpaid")])`,
      query,
    ].join("\n"));
    expect(view.container.textContent).toContain("—");
    expect(view.container.textContent).not.toContain("Unpaid");
    view.unmount();
  });

  it("row 5: a sum with a missing row cost shows — and a table leaves the missing cell —", async () => {
    const view = await renderLive([
      "root = Card([x, tbl])",
      query,
      'x = TextContent("Total " + @Sum(q.rows.cost))',
      'tbl = Table([Col("Label", q.rows.label), Col("Cost", q.rows.cost)])',
    ].join("\n"));
    expect(view.container.textContent).toContain("—");
    expect(view.container.textContent).not.toContain("Total");
    const rows = [...view.container.querySelectorAll("tbody tr")].map((tr) =>
      [...tr.querySelectorAll("td")].map((td) => td.textContent),
    );
    expect(rows).toEqual([
      ["A", "11"],
      ["B", "—"],
      ["C", "33"],
    ]);
    view.unmount();
  });

  it("row 6: an unused paid branch does not suppress the known active branch", async () => {
    const view = await renderLive([
      `root = Card([TextContent(q.active ? "Available" : q.paid ? "Paid" : "Unpaid")])`,
      query,
    ].join("\n"));
    expect(view.container.textContent).toContain("Available");
    expect(view.container.textContent).not.toContain("Paid");
    expect(view.container.textContent).not.toContain("Unpaid");
    expect(view.container.textContent).not.toContain("—");
    view.unmount();
  });
});
