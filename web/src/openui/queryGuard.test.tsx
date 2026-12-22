// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { check, recover } from "./validate";
import { queryIntervals } from "./query";
import { holdUntilLive } from "./liveData";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const URL_A = "https://api.example.com/stock.json";
const live = (data: unknown, fetchedAt = "2026-12-22T10:00:00Z") => json(200, { data, fetchedAt });
const renderLive = (source: string, trusted: string[] = [URL_A]) =>
  render(
    <ReplyContext.Provider value={{ reply: null, trusted, live: true }}>
      <RichBlock source={source} />
    </ReplyContext.Provider>,
  );

describe("live data waits natively instead of rewriting expressions", () => {
  it("leaves the program byte for byte unchanged when every query has live data", () => {
    const source = [
      'root = Card([staticText, t1, t2, t3, t4, chart, tbl, tabs])',
      `q = Query("public_json", {url: "${URL_A}"}, {stock: {inStock: false}, name: "Default", total: 9, a: 9, b: 9, values: [9, 9], rows: [{value: 9}]})`,
      'staticText = TextContent("Independent static text")',
      'stock = q.stock',
      'status = stock.inStock ? "In stock" : "Out of stock"',
      't1 = TextContent(status)',
      't2 = TextContent(q.name || "Unknown")',
      'totalLabel = "Total: " + q.total',
      't3 = TextContent(totalLabel)',
      't4 = TextContent("Sum " + (q.a + q.b))',
      'chart = BarChart(["A", "B"], [Series("S", q.values)])',
      'tbl = Table([Col("Value", [q.total]), Col("Name", [q.name])])',
      'tabs = Tabs([TabItem("a", q.name, [TextContent("Tab body")])])',
    ].join("\n");
    const data = { stock: { inStock: false }, name: "", total: 5, a: 2, b: 3, values: [1, 2], rows: [{ value: 5 }] };
    expect(holdUntilLive(source, (url) => (url === URL_A ? data : undefined))).toBe(source);
    expect(holdUntilLive(source, () => undefined)).not.toBe(source);
    expect(holdUntilLive(source, () => data)).toBe(recover(source).program);
  });

  it("reads fields of every row with d.regions.region and d.regions.q1, and a top-level array with d.region, natively", async () => {
    const nested = [
      "root = Card([tbl])",
      `d = Query("public_json", {url: "${URL_A}"}, null)`,
      'tbl = Table([Col("Region", d.regions.region), Col("Q1", d.regions.q1)])',
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => live({ regions: [{ region: "North", q1: 12 }, { region: "South", q1: 34 }] })),
    );
    const first = renderLive(nested);
    await waitFor(() => expect(first.container.textContent).toContain("North"));
    expect(first.container.textContent).toContain("South");
    expect(first.container.textContent).toContain("12");
    expect(first.container.textContent).toContain("34");
    expect(first.container.querySelector(".ou-note")).toBeNull();
    first.unmount();

    const flat = [
      "root = Card([tbl])",
      `d = Query("public_json", {url: "${URL_A}"}, null)`,
      'tbl = Table([Col("Region", d.region), Col("Q1", d.q1)])',
    ].join("\n");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => live([{ region: "East", q1: 56 }, { region: "West", q1: 78 }])),
    );
    const second = renderLive(flat);
    await waitFor(() => expect(second.container.textContent).toContain("East"));
    expect(second.container.textContent).toContain("West");
    expect(second.container.textContent).toContain("56");
    expect(second.container.textContent).toContain("78");
    expect(second.container.querySelector(".ou-note")).toBeNull();
    second.unmount();
  });

  it("holds only dependent components while loading, then runs original ternary, ||, arithmetic, concatenation, nested refs, charts and tables", async () => {
    const program = [
      'root = Card([staticText, t1, t2, t3, t4, chart, tbl, tabs])',
      `q = Query("public_json", {url: "${URL_A}"}, {stock: {inStock: false}, name: "Default", total: 9, a: 9, b: 9, values: [9, 9], rows: [{value: 9}]})`,
      'staticText = TextContent("Independent static text")',
      'stock = q.stock',
      'status = stock.inStock ? "In stock" : "Out of stock"',
      't1 = TextContent(status)',
      't2 = TextContent(q.name || "Unknown")',
      'totalLabel = "Total: " + q.total',
      't3 = TextContent(totalLabel)',
      't4 = TextContent("Sum " + (q.a + q.b))',
      'chart = BarChart(["A", "B"], [Series("S", q.values)])',
      'tbl = Table([Col("Value", [q.total]), Col("Name", [q.name])])',
      'tabs = Tabs([TabItem("a", q.name, [TextContent("Tab body")])])',
    ].join("\n");
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderLive(program);
    expect(container.textContent).toContain("Independent static text");
    expect(container.textContent).not.toContain("Out of stock");
    expect(container.textContent).not.toContain("Unknown");
    expect(container.textContent).not.toContain("Total: 9");
    expect(container.textContent).not.toContain("Sum 18");
    expect(container.textContent).not.toContain("Default");
    expect(container.textContent).not.toContain("Tab body");
    expect(container.querySelector(".openui-bar-chart-bar")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect((container.textContent?.match(/—/g) ?? []).length).toBeGreaterThanOrEqual(7);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () =>
      resolve(
        live({ stock: { inStock: false }, name: "", total: 5, a: 2, b: 3, values: [1, 2], rows: [{ value: 5 }] }),
      ),
    );
    await waitFor(() => expect(container.textContent).toContain("Out of stock"));
    expect(container.textContent).toContain("Unknown");
    expect(container.textContent).toContain("Total: 5");
    expect(container.textContent).toContain("Sum 5");
    expect(container.textContent).toContain("Tab body");
    expect(container.querySelector(".openui-bar-chart-container")).not.toBeNull();
    expect(container.querySelector("table")).not.toBeNull();
    expect(container.textContent).not.toContain("—");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("holds inline dependent children in root and keeps independent siblings", async () => {
    const program = [
      'root = Card([TextContent("Static one"), TextContent(q.title), TextContent("Static two"), BarChart(["A"], [Series("S", q.values)]), Table([Col("Value", [q.total])])])',
      `q = Query("public_json", {url: "${URL_A}"}, {title: "Default", values: [9], total: 9})`,
    ].join("\n");
    const fetchMock = vi.fn(async () => live({ title: "Live title", values: [1], total: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderLive(program);
    expect(container.textContent).toContain("Static one");
    expect(container.textContent).toContain("Static two");
    expect(container.textContent).not.toContain("Default");
    expect(container.textContent).not.toContain("Live title");
    expect(container.querySelector(".openui-bar-chart-bar")).toBeNull();
    expect((container.textContent?.match(/—/g) ?? []).length).toBe(3);
    await waitFor(() => expect(container.textContent).toContain("Live title"));
    expect(container.textContent).toContain("Static one");
    expect(container.textContent).toContain("Static two");
    expect(container.querySelector(".openui-bar-chart-container")).not.toBeNull();
    expect(container.querySelector("table")).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps each of two queries independent while one is live and the other waits for a tap", async () => {
    const secret = "https://api.example.com/secret.json";
    let release!: (r: Response) => void;
    const fetchMock = vi.fn(async () => new Promise<Response>((r) => (release = r)));
    vi.stubGlobal("fetch", fetchMock);
    const program = [
      "root = Card([a, b])",
      `qa = Query("public_json", {url: "${URL_A}"}, null)`,
      `qb = Query("public_json", {url: "${secret}"}, null)`,
      "a = TextContent(qa.title)",
      "b = TextContent(qb.title)",
    ].join("\n");
    const { container } = renderLive(program);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(container.textContent).toContain("Load data");
    expect(container.textContent).not.toContain("Guessed");
    await act(async () => release(live({ title: "Live A" })));
    await waitFor(() => expect(container.textContent).toContain("Live A"));
    expect(container.textContent).toContain("—");
    const load = screen.getByRole("button", { name: "Load data" });
    fireEvent.click(load);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => release(live({ title: "Live B" })));
    await waitFor(() => expect(container.textContent).toContain("Live B"));
    expect(container.textContent).not.toContain("—");
  });

  it("holds only a component whose live path is missing, while the fetched query succeeds", async () => {
    const program = [
      "root = Card([t, n, staticText])",
      `q = Query("public_json", {url: "${URL_A}"}, {title: "Default", total: 0, stock: {inStock: false}, items: [{name: "n"}]})`,
      "t = TextContent(q.title)",
      'n = TextContent("Total: " + q.total)',
      'staticText = TextContent("Independent")',
    ].join("\n");
    const fetchMock = vi.fn(async () => live({ title: "Fresh title", stock: {}, items: [{ name: "ok" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderLive(program);
    await waitFor(() => expect(container.textContent).toContain("Fresh title"));
    expect(container.textContent).toContain("Independent");
    expect(container.textContent).not.toContain("Default");
    expect(container.textContent).not.toContain("Total: 0");
    expect(container.textContent).not.toContain("Live data unavailable.");
    expect(container.textContent).not.toContain("undefined");
    expect(container.textContent).toContain("—");
    expect(container.textContent).toContain("Fetched at");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never turns a missing or null live field into a fact", async () => {
    const program = [
      "root = Card([intro, revenue, stock])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      'intro = TextContent("Intro")',
      'revenue = TextContent("Revenue " + q.total)',
      'stock = TextContent(q.inStock ? "In stock" : "Out of stock")',
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn(async () => live({ title: "Published" })));
    const { container } = renderLive(program);
    await waitFor(() => expect(container.textContent).toContain("Fetched at"));
    expect(container.textContent).toContain("Intro");
    expect(container.textContent).not.toContain("Revenue");
    expect(container.textContent).not.toContain("In stock");
    expect(container.textContent).not.toContain("Out of stock");
    expect((container.textContent?.match(/—/g) ?? []).length).toBe(2);
    expect(container.textContent).not.toContain("Live data unavailable.");
  });

  it("holds a named alias path when the value is null, unless the statement compares it with null", async () => {
    const url = URL_A;
    const alias = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${url}"}, {stock: {inStock: false}})`,
      "stock = q.stock",
      'status = stock.inStock ? "In stock" : "Out of stock"',
      "t = TextContent(status)",
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn(async () => live({ stock: null })));
    const a = renderLive(alias);
    await waitFor(() => expect(a.container.textContent).toContain("—"));
    expect(a.container.textContent).not.toContain("Out of stock");
    a.unmount();

    const compared = [
      "root = Card([t, n, u])",
      `q = Query("public_json", {url: "${url}"}, null)`,
      't = TextContent(q.name == null ? "Unknown" : q.name)',
      'u = TextContent(q.name != null ? q.name : "None")',
      'n = TextContent("Total: " + q.total)',
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn(async () => live({ name: null, total: 5 })));
    const b = renderLive(compared);
    await waitFor(() => expect(b.container.textContent).toContain("Total: 5"));
    expect(b.container.textContent).toContain("Unknown");
    expect(b.container.textContent).toContain("None");
    expect(b.container.textContent).not.toContain("—");
  });

  it("accepts real 0, false and empty string as live values", async () => {
    const program = [
      "root = Card([z, stock, name])",
      `q = Query("public_json", {url: "${URL_A}"}, {total: 9, inStock: true, name: "Default"})`,
      'z = TextContent("Zero " + q.total)',
      'stock = TextContent(q.inStock ? "In stock" : "Out of stock")',
      'name = TextContent("Name [" + q.name + "]")',
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn(async () => live({ total: 0, inStock: false, name: "" })));
    const { container } = renderLive(program);
    await waitFor(() => expect(container.textContent).toContain("Zero 0"));
    expect(container.textContent).toContain("Out of stock");
    expect(container.textContent).toContain("Name []");
    expect(container.textContent).not.toContain("—");
  });

  it("holds an array field only when no row has it and treats an empty array as fine", () => {
    const source = [
      "root = Card([has, none])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      "has = TextContent(q.rows.name)",
      "none = TextContent(q.rows.missing)",
    ].join("\n");
    expect(holdUntilLive(source, () => ({ rows: [{ name: "A" }, { other: 1 }] }))).toContain("has = TextContent(q.rows.name)");
    const held = holdUntilLive(source, () => ({ rows: [{ name: "A" }, { other: 1 }] }));
    expect(held).not.toContain("none = TextContent(q.rows.missing)");
    expect(held).toContain('none = TextContent("—")');
    expect(holdUntilLive(source, () => ({ rows: [] }))).toBe(source);
  });

  it("checks indexed and bracket paths in query results", () => {
    const dash = 't = TextContent("—")';
    const indexed = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      "t = TextContent(q.rows[0].name)",
    ].join("\n");
    expect(holdUntilLive(indexed, () => undefined)).toContain(dash);
    expect(holdUntilLive(indexed, () => ({ rows: [] }))).toContain(dash);
    expect(holdUntilLive(indexed, () => ({ rows: [{ other: 1 }] }))).toContain(dash);
    expect(holdUntilLive(indexed, () => ({ rows: [{ name: "A" }] }))).toBe(indexed);

    const bracket = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      't = TextContent(q["name"])',
    ].join("\n");
    expect(holdUntilLive(bracket, () => undefined)).toContain(dash);
    expect(holdUntilLive(bracket, () => ({ other: 1 }))).toContain(dash);
    expect(holdUntilLive(bracket, () => ({ name: "" }))).toBe(bracket);
  });

  it("holds a query used only inside @Count, @Filter and @Sum until data arrives", () => {
    const source = [
      "root = Card([count, filtered, total])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      "count = TextContent(@Count(q.items))",
      'filtered = TextContent(@Count(@Filter(q.rows, "active", "==", true)))',
      "total = TextContent(@Sum(q.values))",
    ].join("\n");
    const loading = holdUntilLive(source, () => undefined);
    expect((loading.match(/TextContent\("—"\)/g) ?? []).length).toBe(3);
    expect(loading).not.toContain("@Count");
    expect(loading).not.toContain("@Filter");
    expect(loading).not.toContain("@Sum");
    expect(holdUntilLive(source, () => ({ items: [], rows: [], values: [] }))).toBe(source);
    const missing = holdUntilLive(source, () => ({}));
    expect((missing.match(/TextContent\("—"\)/g) ?? []).length).toBe(3);
    expect(holdUntilLive(source, () => ({ items: [1, 2], rows: [{ active: true }], values: [1, 2] }))).toBe(source);
  });

  it("exempts only openui-lang == and != null comparisons", () => {
    const source = [
      "root = Card([a, b, c, d])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      'a = TextContent(q.name == null ? "Unknown" : q.name)',
      'b = TextContent(null != q.name ? "Known" : "Unknown")',
      'c = TextContent(q.rows[0].name == null ? "None" : q.rows[0].name)',
      'd = TextContent(q["name"] != null ? q["name"] : "None")',
    ].join("\n");
    expect(holdUntilLive(source, () => ({ name: null, rows: [{ name: null }] }))).toBe(source);

    const strict = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      't = TextContent(q.name !== null ? q.name : "None")',
    ].join("\n");
    expect(holdUntilLive(strict, () => ({ name: null }))).toContain('t = TextContent("—")');
  });

  it("ignores member names and object keys that collide with a failed query name", async () => {
    const bad = "https://api.example.com/bad.json";
    const program = [
      "root = Card([a, b, facts, tail, staticText])",
      `title = Query("public_json", {url: "${bad}"}, null)`,
      `qa = Query("public_json", {url: "${URL_A}"}, null)`,
      `left = Query("public_json", {url: "${bad}"}, null)`,
      'a = TextContent("Independent " + qa.title)',
      'b = TextContent("Failed " + title.total)',
      'facts = EntityList([{left: "Local", right: "Offline"}])',
      'tail = TextContent("Failed " + left.total)',
      'staticText = TextContent("Static words")',
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn(async () => live({ title: "Loaded", total: 42 })));
    const { container } = renderLive(program);
    await waitFor(() => expect(container.textContent).toContain("Independent Loaded"));
    expect(container.textContent).toContain("Local");
    expect(container.textContent).toContain("Offline");
    expect(container.textContent).toContain("Static words");
    expect(container.textContent).not.toContain("Failed");
    expect((container.textContent?.match(/—/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("keeps @Each loop variables native", () => {
    const source = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      't = ListBlock([@Each(q.items, item, ListItem(item.name, "row"))])',
    ].join("\n");
    expect(holdUntilLive(source, () => ({ items: [{ other: 1 }] }))).toBe(source);
  });

  it("keeps live values and branches after a failed refresh", async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n++;
      if (n === 2) return json(502, { error: { code: "QUERY_FAILED" } });
      return live({ stock: { inStock: false } }, "2026-12-22T10:00:00Z");
    });
    vi.stubGlobal("fetch", fetchMock);
    const program = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_A}"}, {stock: {inStock: false}}, 60)`,
      "stock = q.stock",
      't = TextContent(stock.inStock ? "In stock" : "Out of stock")',
    ].join("\n");
    const { container } = renderLive(program);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.textContent).toContain("Out of stock");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(container.textContent).toContain("Could not refresh live data.");
    expect(container.textContent).toContain("Out of stock");
    expect(container.textContent).not.toContain("—");
  });

  it("returns cached data at once for a refresh within 10 s and really refreshes after that", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      return live({ title: calls === 1 ? "First" : "Second" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const program = [
      "root = Card([t, b])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      "t = TextContent(q.title)",
      'b = Button("Refresh", Action([@Run(q)]), "secondary")',
    ].join("\n");
    const { container } = renderLive(program);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First");
    expect(container.textContent).not.toContain("Loading live data");
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Second");
  });

  it("enforces a declared interval below 60 s in the transport and keeps the source unchanged", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      return live({ title: calls === 1 ? "First" : "Second" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const program = [
      "root = Card([t, b])",
      `q = Query("public_json", {url: "${URL_A}"}, null, 30)`,
      "t = TextContent(q.title)",
      'b = Button("Refresh", Action([@Run(q)]), "secondary")',
    ].join("\n");
    expect(queryIntervals(program).get(URL_A)).toBe(30);
    const { container } = renderLive(program);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First");
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("First");
    await act(async () => { await vi.advanceTimersByTimeAsync(49_000); });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Second");
  });

  it("does not refetch or lose fetched data or an independent form field when the program changes", async () => {
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    vi.stubGlobal("fetch", fetchMock);
    const program = [
      "root = Card([t, staticText, form])",
      `q = Query("public_json", {url: "${URL_A}"}, {title: "Default"})`,
      "t = TextContent(q.title)",
      'staticText = TextContent("Static text")',
      'form = Form("ask", btns, [fc])',
      "btns = Buttons([])",
      'fc = FormControl("Name", Input("name", "Your name"))',
    ].join("\n");
    const { container } = renderLive(program);
    const input = screen.getByPlaceholderText("Your name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "typed value" } });
    expect(input.value).toBe("typed value");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => resolve(live({ title: "Live title" })));
    await waitFor(() => expect(container.textContent).toContain("Live title"));
    expect(container.textContent).toContain("Static text");
    expect((screen.getByPlaceholderText("Your name") as HTMLInputElement).value).toBe("typed value");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("percent charts keep their original component and safety checks", () => {
  it("sends a pie of counts to the Renderer unchanged", () => {
    const pie = 'root = Card([p])\np = PieChart(["A", "B", "C"], [40, 35, 50])';
    expect(holdUntilLive(pie, () => undefined)).toBe(pie);
    const { container } = renderLive(pie);
    expect(container.querySelector(".ou-fallback")).toBeNull();
  });

  it("checks components hidden inside runtime ternary expressions", () => {
    expect(check('root = Card([true ? Image("x", "http://example.com/a.png") : TextContent("ok")])').ok).toBe(false);
    expect(check('root = Card([true ? TextContent("ok") : TextContent("no")])').ok).toBe(true);
  });
});
