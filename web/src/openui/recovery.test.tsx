// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import RichBlock from "./Block";
import { check, recover, repair } from "./validate";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("new native recoveries", () => {
  it("keeps a valid table with referenced data byte for byte", () => {
    const source = 'root = Card([tbl, note])\ntbl = Table([Col("Price", prices)])\nprices = ["$4", "$8"]\nnote = TextContent("ok")';
    expect(recover(source).program).toBe(source);
    expect(repair(source).program).toBe(source);
  });

  it("flattens a referenced columns array in Table([cols])", () => {
    const source = 'root = Card([tbl])\ntbl = Table([cols])\ncols = [Col("A", ["x", "y"]), Col("B", ["1", "2"])]';
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.program).toContain("tbl = Table(cols)");
    expect(check(got.program)).toEqual({ ok: true });
    const { container } = render(<RichBlock source={source} />);
    expect(container.querySelector(".ou-note")).toBeNull();
    expect(container.textContent).toContain("A");
    expect(container.textContent).toContain("x");
    expect(container.textContent).toContain("2");
  });

  it("wraps a plain string in Icon where Icon is expected", () => {
    const source = 'root = Card([header, cards])\nheader = CardHeader("Copy job", "Summary")\ncards = OverviewCardBlock([OverviewCardItem("copied", IconText("copy", "success", "m", "Copied", "to destination", true), MetricIndicatorInline("8", "files"))])';
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.program).toContain('Icon("copy", "files")');
    expect(check(got.program)).toEqual({ ok: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { container } = render(<RichBlock source={source} />);
    expect(container.querySelector(".ou-note")).toBeNull();
    expect(container.textContent).toContain("Copied");
    expect(container.textContent).toContain("to destination");
    expect(warn).not.toHaveBeenCalled();
  });

  it("uses the default for invalid optional enum values, with no warning", () => {
    const sources = [
      'root = Card([chart])\nchart = BarChart(["A", "B"], [Series("S", [1, 2])], "linear", "X", "Y")',
      'root = Card([list])\nlist = ListBlock([ListItem("A", "B")], "default")',
    ];
    const expected = ['"grouped"', '"number"'];
    sources.forEach((source, i) => {
      const got = recover(source);
      expect(got.ok).toBe(true);
      expect(got.program).toContain(expected[i]);
      expect(check(got.program)).toEqual({ ok: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { container, unmount } = render(<RichBlock source={source} />);
      expect(container.querySelector(".ou-note")).toBeNull();
      expect(warn).not.toHaveBeenCalled();
      unmount();
      warn.mockRestore();
    });
  });

  it('turns Text("Latency") into Text("text", "Latency") and keeps the label', () => {
    const source = 'root = Card([cards])\ncards = OverviewCardBlock([OverviewCardItem("lat", Text("Latency"), MetricIndicatorInline("90 ms", "avg"))])';
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.program).toContain('Text("text", "Latency")');
    expect(check(got.program)).toEqual({ ok: true });
    const { container } = render(<RichBlock source={source} />);
    expect(container.textContent).toContain("Latency");
    expect(container.textContent).toContain("90 ms");
    expect(container.querySelector(".ou-note")).toBeNull();
  });

  it("keeps the last complete program and shows nothing from the first twice", () => {
    const source =
      'root = Card([a])\na = TextContent("first answer")\n\nroot = Card([b])\nb = TextContent("second answer")';
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.program).toContain("second answer");
    expect(got.program).not.toContain("first answer");
    const { container } = render(<RichBlock source={source} />);
    expect(container.textContent).not.toContain("first answer");
    expect(container.textContent?.match(/second answer/g)).toHaveLength(1);
    // A cut-off second program does not replace the last complete one.
    const cut = 'root = Card([a])\na = TextContent("first answer")\n\nroot = Card([b])\nb = TextContent("cut';
    const kept = recover(cut);
    expect(kept.program).toContain("first answer");
    expect(kept.program).not.toContain("cut");
  });
});
