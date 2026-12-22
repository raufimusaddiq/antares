// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
