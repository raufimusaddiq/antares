// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { check, rewriteForReply } from "./validate";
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
    expect(holdUntilLive(source, () => true)).toBe(source);
    expect(holdUntilLive(source, (url) => url === URL_A)).toBe(source);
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

  it("treats a response missing a declared key as failed with the quiet notice, so no undefined value shows", async () => {
    const program = [
      "root = Card([t, n])",
      `q = Query("public_json", {url: "${URL_A}"}, {title: "Default", total: 0, stock: {inStock: false}, items: [{name: "n"}]})`,
      "t = TextContent(q.title)",
      'n = TextContent("Total: " + q.total)',
    ].join("\n");
    const fetchMock = vi.fn(async () => live({ title: "Fresh title", stock: {}, items: [{ name: "ok" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = renderLive(program);
    await waitFor(() => expect(container.textContent).toContain("Live data unavailable."));
    expect(container.textContent).not.toContain("Fresh title");
    expect(container.textContent).not.toContain("Default");
    expect(container.textContent).not.toContain("Total: 0");
    expect(container.textContent).not.toContain("undefined");
    expect(container.textContent).toContain("—");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("compares the first array element of the default shape and allows null values", async () => {
    const url = URL_A;
    const missing = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${url}"}, {items: [{name: "n"}]})`,
      "t = TextContent(q.items)",
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn(async () => live({ items: [{}] })));
    const a = renderLive(missing);
    await waitFor(() => expect(a.container.textContent).toContain("Live data unavailable."));
    expect(a.container.textContent).not.toContain("undefined");
    a.unmount();

    const nulls = [
      "root = Card([t, n])",
      `q = Query("public_json", {url: "${url}"}, {name: "Default", total: 0, stock: {inStock: false}, items: [{name: "n"}]})`,
      't = TextContent(q.name || "Unknown")',
      'n = TextContent("Total: " + q.total)',
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn(async () => live({ name: null, total: 5, stock: null, items: [{ name: null }] })));
    const b = renderLive(nulls);
    await waitFor(() => expect(b.container.textContent).toContain("Total: 5"));
    expect(b.container.textContent).toContain("Unknown");
    expect(b.container.textContent).not.toContain("Live data unavailable.");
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
    expect(rewriteForReply(pie)).toBe(pie);
    expect(holdUntilLive(rewriteForReply(pie), () => true)).toBe(pie);
    const { container } = renderLive(pie);
    expect(container.querySelector(".ou-fallback")).toBeNull();
  });

  it("checks components hidden inside runtime ternary expressions", () => {
    expect(check('root = Card([true ? Image("x", "http://example.com/a.png") : TextContent("ok")])').ok).toBe(false);
    expect(check('root = Card([true ? TextContent("ok") : TextContent("no")])').ok).toBe(true);
  });
});
