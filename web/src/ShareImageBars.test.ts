// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { formatNumber } from "./format";
import { renderShareImage } from "./shareImage";

type Call = { text: string; x: number; y: number; width: number };

function fakeCanvas(override?: (text: string) => number | null) {
  vi.stubGlobal("Path2D", class { constructor(_d?: string) {} });
  const calls: Call[] = [];
  let font = "10px sans-serif";
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(["png"], { type: "image/png" })),
  };
  const size = () => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 16);
  const measure = (text: string) => override?.(text) ?? text.length * size() * 0.58;
  const noop = () => {};
  const ctx: Record<string, unknown> = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "canvas") return canvas;
        if (prop === "measureText") return (text: string) => ({ width: measure(String(text)) });
        if (prop === "fillText") {
          return (text: string, x: number, y: number) => {
            if (canvas.width === 1080) calls.push({ text: String(text), x: Number(x), y: Number(y), width: measure(String(text)) });
          };
        }
        if (prop === "createLinearGradient") return () => ({ addColorStop: noop });
        if (prop === "font") return font;
        return noop;
      },
      set(_target, prop, value) {
        if (prop === "font") font = String(value);
        return true;
      },
    },
  );
  const original = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    if (String(tag).toLowerCase() === "canvas") return canvas as unknown as HTMLCanvasElement;
    return original(tag, options);
  }) as typeof document.createElement);
  return { calls };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const chart = (value: number) =>
  'root = Card([c])\nc = BarChart(["Case A","Case B","Case C"], [Series("n",[' + value + ",1000000000000,0])], \"grouped\", \"Period\", \"USD\")";

// Load the lazy OpenUI modules once here, outside any test's time budget.
beforeAll(() => Promise.all([import("./readable"), import("./openui/shareBlocks")]), 120_000);

describe("share picture single series name", () => {
  const one = 'root = Card([c])\nc = BarChart(["Mon","Tue","Wed"], [Series("Refunds",[1,2,5])])';

  it("names the one series when its name adds information beyond the category and unit", async () => {
    const { calls } = fakeCanvas();
    expect(await renderShareImage("Show chart", one, new Date("2026-12-22T00:00:00Z"))).not.toBeNull();
    expect(calls.some((c) => c.text === "Refunds"), JSON.stringify(calls)).toBe(true);
  });

  it("does not repeat a series name already given as the unit or category", async () => {
    const same = 'root = Card([c])\nc = BarChart(["Mon","Tue"], [Series("USD",[1,2])], "grouped", "Period", "USD")';
    const { calls } = fakeCanvas();
    expect(await renderShareImage("Show chart", same, new Date("2026-12-22T00:00:00Z"))).not.toBeNull();
    const all = calls.map((c) => c.text).join("\n");
    expect(all.split("USD")).toHaveLength(2); // exactly one mention: the unit in the note, never a second key
    expect(all).toContain("Period");
    expect(all).toContain("Mon");
  });

  it("keeps the single series name in Copy and Markdown", async () => {
    const { answerMarkdown } = await import("./readable");
    const md = await answerMarkdown(one);
    expect(md).toContain("Refunds");
    expect(md).toContain("| Mon | 1 |");
    expect(md).toContain("| Tue | 2 |");
    expect(md).toContain("| Wed | 5 |");
  });
});

describe("R6 share picture bar labels", () => {
  it("measures a long exact value before sizing bars and keeps it on the canvas", async () => {
    const value = 100000000000000000000;
    const { calls } = fakeCanvas();
    expect(await renderShareImage("Show chart", chart(value), new Date("2026-12-22T00:00:00Z"))).not.toBeNull();
    const label = formatNumber(value);
    const call = calls.find((c) => c.text === label);
    expect(call, JSON.stringify(calls)).toBeTruthy();
    expect(call!.x).toBeGreaterThanOrEqual(0);
    expect(call!.x + call!.width).toBeLessThanOrEqual(1080);
  });

  it("puts a value label under its bar when it does not fit beside the bar", async () => {
    const value = 100000000000000000000;
    const label = formatNumber(value);
    const { calls } = fakeCanvas((text) => (text === label ? 500 : null));
    expect(await renderShareImage("Show chart", chart(value), new Date("2026-12-22T00:00:00Z"))).not.toBeNull();
    const call = calls.find((c) => c.text === label);
    const category = calls.find((c) => c.text === "Case A");
    expect(call, JSON.stringify(calls)).toBeTruthy();
    expect(category, JSON.stringify(calls)).toBeTruthy();
    expect(call!.x + call!.width).toBeLessThanOrEqual(1080);
    expect(call!.y).toBeGreaterThan(category!.y + 20);
  });

  it("starts 1, 2, 3 and 6 line labels at the top of their own row without overlap", async () => {
    // Each word is 15 characters (~209 px at the fake 24px font), so each word wraps onto its own line.
    const word = (row: number, i: number) => `L${row}${i}` + "x".repeat(12);
    const labels = [
      word(1, 0),
      [0, 1].map((i) => word(2, i)).join(" "),
      [0, 1, 2].map((i) => word(3, i)).join(" "),
      [0, 1, 2, 3, 4, 5].map((i) => word(4, i)).join(" "),
    ];
    const program = 'root = Card([c])\nc = HorizontalBarChart(' + JSON.stringify(labels) + ', [Series("Parcels",[10,20,30,40])])';
    const { calls } = fakeCanvas();
    expect(await renderShareImage("Show chart", program, new Date("2026-12-22T14:00:00Z"))).not.toBeNull();
    const values = calls.filter((c) => ["10", "20", "30", "40"].includes(c.text) && c.x > 300).sort((a, b) => a.y - b.y);
    expect(values.map((c) => c.text)).toEqual(["10", "20", "30", "40"]);
    labels.forEach((label, row) => {
      const words = label.split(" ");
      const lines = calls.filter((c) => words.includes(c.text)).sort((a, b) => a.y - b.y);
      expect(lines.map((c) => c.text)).toEqual(words);
      const rowTop = values[row].y - 32;
      const rowHeight = Math.max(54, 16 + words.length * 24);
      expect(lines[0].y).toBe(rowTop + 36);
      expect(values[row].y).toBe(rowTop + 32);
      lines.forEach((c, i) => {
        expect(c.y).toBe(rowTop + 36 + i * 24);
        expect(c.y - 24).toBeGreaterThanOrEqual(rowTop);
        expect(c.y).toBeLessThanOrEqual(rowTop + rowHeight);
      });
      if (row > 0) expect(rowTop).toBeGreaterThanOrEqual(values[row - 1].y - 32 + Math.max(54, 16 + labels[row - 1].split(" ").length * 24));
    });
  });
});
