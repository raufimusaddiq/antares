// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { check, rewriteForReply } from "./validate";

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

describe("live data is never wrong while loading or missing", () => {
  it("shows a quiet placeholder for ternaries, ||, arithmetic, concatenation, nested refs and chart series; independent parts stay", async () => {
    const program = [
      'root = Card([staticText, t1, t2, t3, t4, chart])',
      `q = Query("public_json", {url: "${URL_A}"}, {stock: {inStock: false}, name: "Default", total: 9, a: 9, b: 9, values: [9, 9]})`,
      'stock = q.stock',
      'status = stock.inStock ? "In stock" : "Out of stock"',
      't1 = TextContent(status)',
      't2 = TextContent(q.name || "Unknown")',
      'totalLabel = "Total: " + q.total',
      't3 = TextContent(totalLabel)',
      't4 = TextContent("Sum " + (q.a + q.b))',
      'chart = BarChart(["A", "B"], [Series("S", q.values)])',
      'staticText = TextContent("Independent static text")',
    ].join("\n");
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [URL_A], live: true }}>
        <RichBlock source={program} />
      </ReplyContext.Provider>,
    );
    expect(container.textContent).toContain("Independent static text");
    expect(container.textContent).not.toContain("Out of stock");
    expect(container.textContent).not.toContain("Unknown");
    expect(container.textContent).not.toContain("Total: 9");
    expect(container.textContent).not.toContain("Sum 18");
    expect(container.textContent).toContain("Total: —");
    expect(container.textContent).toContain("Sum —");
    expect(container.querySelector(".openui-bar-chart-bar")).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () =>
      resolve(
        live({ stock: { inStock: false }, name: "", total: 5, a: 2, b: 3, values: [1, 2] }),
      ),
    );
    await waitFor(() => expect(container.textContent).toContain("Out of stock"));
    expect(container.textContent).toContain("Unknown");
    expect(container.textContent).toContain("Total: 5");
    expect(container.textContent).toContain("Sum 5");
    expect(container.querySelector(".openui-bar-chart-container")).not.toBeNull();
  });

  it("turns a missing field after arrival into — instead of a guessed branch, arithmetic or blank", async () => {
    const program = [
      "root = Card([t1, t2, t3, t4])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      't1 = TextContent(q.stock.inStock ? "In stock" : "Out of stock")',
      't2 = TextContent(q.name || "Unknown")',
      't3 = TextContent("Total: " + q.total)',
      't4 = TextContent("Sum " + (q.a + q.b))',
    ].join("\n");
    const fetchMock = vi.fn(async () =>
      live({ stock: {}, a: 2 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [URL_A], live: true }}>
        <RichBlock source={program} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(container.textContent).toContain("Total: —"));
    expect(container.textContent).toContain("Sum —");
    expect(container.textContent).not.toContain("Out of stock");
    expect(container.textContent).not.toContain("Unknown");
    expect(container.textContent).not.toContain("Total: 0");
    expect(container.textContent).not.toContain("Sum 2");
  });

  it("keeps each of two queries independent until its own data is live and while waiting for a tap", async () => {
    const secret = "https://api.example.com/secret.json";
    let release!: (r: Response) => void;
    const fetchMock = vi.fn(async () => new Promise<Response>((r) => (release = r)));
    vi.stubGlobal("fetch", fetchMock);
    const program = [
      "root = Card([a, b])",
      `qa = Query("public_json", {url: "${URL_A}"}, null)`,
      `qb = Query("public_json", {url: "${secret}"}, null)`,
      'a = TextContent(qa.title)',
      'b = TextContent(qb.title)',
    ].join("\n");
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [URL_A], live: true }}>
        <RichBlock source={program} />
      </ReplyContext.Provider>,
    );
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
      `q = Query("public_json", {url: "${URL_A}"}, null, 60)`,
      'stock = q.stock',
      't = TextContent(stock.inStock ? "In stock" : "Out of stock")',
    ].join("\n");
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [URL_A], live: true }}>
        <RichBlock source={program} />
      </ReplyContext.Provider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.textContent).toContain("Out of stock");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(container.textContent).toContain("Could not refresh live data.");
    expect(container.textContent).toContain("Out of stock");
    expect(container.textContent).not.toContain("—");
  });

  it("refreshes a @Run(query) button for real, no faster than every 10 seconds", async () => {
    vi.useFakeTimers();
    let resolves: Array<(r: Response) => void> = [];
    let calls = 0;
    const fetchMock = vi.fn(() => {
      calls++;
      return new Promise<Response>((r) => resolves.push(r));
    });
    vi.stubGlobal("fetch", fetchMock);
    const program = [
      "root = Card([t, b])",
      `q = Query("public_json", {url: "${URL_A}"}, null)`,
      't = TextContent(q.title)',
      'b = Button("Refresh", Action([@Run(q)]), "secondary")',
    ].join("\n");
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [URL_A], live: true }}>
        <RichBlock source={program} />
      </ReplyContext.Provider>,
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolves[0](live({ title: "First" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain("First");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolves[1](live({ title: "Second" }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.textContent).toContain("Second");
  });
});

describe("independent percentages become native horizontal bars and safety sees runtime components", () => {
  it("turns clearly independent percentages into HorizontalBarChart with the same labels and values", () => {
    const radial = 'root = Card([ch])\nch = RadialChart(["CPU", "Memory", "Disk"], [65, 72, 48])';
    expect(rewriteForReply(radial)).toContain('HorizontalBarChart(["CPU", "Memory", "Disk"], [Series("Value", [65, 72, 48])], "grouped")');
    const pie = 'root = Card([ch])\nch = PieChart(["CPU (%)", "Memory (%)"], [65, 72], "donut")';
    expect(rewriteForReply(pie)).toContain("HorizontalBarChart");
    const whole = 'root = Card([ch])\nch = PieChart(["A", "B"], [60, 40])';
    expect(rewriteForReply(whole)).toBe(whole);
    const edge = 'root = Card([ch])\nch = RadialChart(["A", "B"], [0, -5])';
    expect(rewriteForReply(edge)).toBe(edge);
    expect(check(rewriteForReply(radial))).toEqual({ ok: true });
  });
  it("checks components hidden inside runtime ternary expressions", () => {
    expect(check('root = Card([true ? Image("x", "http://example.com/a.png") : TextContent("ok")])').ok).toBe(false);
    expect(check('root = Card([true ? TextContent("ok") : TextContent("no")])').ok).toBe(true);
  });
});
