// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { check, MAX_ARRAY, MAX_VALUES, sanitizeQueryData } from "./validate";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const URL_LIVE = "https://api.example.com/live.json";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("live and default data limits", () => {
  it("accepts a Query default of 150 rows x 3 fields", () => {
    const rows = Array.from({ length: 150 }, (_, i) => `{name: "R${i + 1}", value: ${i}, ok: true}`).join(", ");
    const source = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_LIVE}"}, {rows: [${rows}]})`,
      't = TextContent(q.rows[0].name)',
    ].join("\n");
    expect(check(source)).toEqual({ ok: true });
  });

  it("accepts and renders a 200-row 20-field live table", async () => {
    const fields = Array.from({ length: 20 }, (_, i) => `c${i + 1}`);
    const rows = Array.from({ length: 200 }, (_, r) =>
      Object.fromEntries(fields.map((f, c) => [f, `R${r + 1}C${c + 1}`])),
    );
    expect(Object.keys(rows[0])).toHaveLength(20);
    const fetchMock = vi.fn(async () =>
      json(200, { data: { rows }, fetchedAt: "2026-12-22T10:00:00Z" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const source = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_LIVE}"}, null)`,
      `t = Table([${fields.map((f, i) => `Col("C${i + 1}", q.rows.${f})`).join(", ")}])`,
    ].join("\n");
    expect(check(source)).toEqual({ ok: true });
    const started = performance.now();
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [URL_LIVE], live: true }}>
        <RichBlock source={source} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(container.textContent).toContain("R1C1"), { timeout: 10_000 });
    expect(container.textContent).toContain("R1C20");
    expect(container.textContent).not.toContain("Live data unavailable.");
    expect(container.querySelectorAll("tbody tr")).toHaveLength(10);
    expect(container.querySelectorAll("tbody td")).toHaveLength(200);
    const elapsed = performance.now() - started;
    console.log(`largest allowed 200x20 table ready in ${elapsed.toFixed(0)} ms`);
    expect(elapsed).toBeLessThan(20_000);
  }, 20_000);


  it("accepts and renders the largest flat table allowed by the value bound", async () => {
    const fieldCount = Math.floor((MAX_VALUES - 2) / MAX_ARRAY) - 1;
    expect(fieldCount).toBe(48);
    const fields = Array.from({ length: fieldCount }, (_, i) => `c${i + 1}`);
    const rows = Array.from({ length: MAX_ARRAY }, (_, r) =>
      Object.fromEntries(fields.map((f, c) => [f, `R${r + 1}C${c + 1}`])),
    );
    vi.stubGlobal("fetch", vi.fn(async () =>
      json(200, { data: { rows }, fetchedAt: "2026-12-22T10:00:00Z" }),
    ));
    const source = [
      "root = Card([t])",
      `q = Query("public_json", {url: "${URL_LIVE}"}, null)`,
      `t = Table([${fields.map((f, i) => `Col("C${i + 1}", q.rows.${f})`).join(", ")}])`,
    ].join("\n");
    expect(check(source)).toEqual({ ok: true });
    const started = performance.now();
    const { container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [URL_LIVE], live: true }}>
        <RichBlock source={source} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(container.textContent).toContain("R1C1"), { timeout: 10_000 });
    expect(container.textContent).toContain(`R1C${fieldCount}`);
    expect(container.textContent).not.toContain("Live data unavailable.");
    expect(container.querySelectorAll("tbody tr")).toHaveLength(10);
    expect(container.querySelectorAll("tbody td")).toHaveLength(10 * fieldCount);
    const elapsed = performance.now() - started;
    console.log(`largest allowed ${MAX_ARRAY}x${fieldCount} table ready in ${elapsed.toFixed(0)} ms`);
    expect(elapsed).toBeLessThan(20_000);
  }, 20_000);

  it("refuses data over the value bound with a clear message while keeping the list bound", () => {
    const fields = Math.ceil(MAX_VALUES / MAX_ARRAY) + 1;
    const rows = Array.from({ length: MAX_ARRAY }, () =>
      Object.fromEntries(Array.from({ length: fields }, (_, c) => [`c${c}`, 1])),
    );
    expect(() => sanitizeQueryData({ rows })).toThrow("Live data has too many values");
    expect(() => sanitizeQueryData({ rows: Array.from({ length: MAX_ARRAY + 1 }, () => 1) })).toThrow("Live data list is too long");
  });
});
