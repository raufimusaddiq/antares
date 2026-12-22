// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { tokens, UsageDashboard } from "./UsageDashboard";

const t = (o: Partial<Record<string, number | boolean | null>> = {}) => ({
  runs: 0,
  calls: 0,
  unreported: 0,
  unpriced: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  estimate: null as number | null,
  minimum: false,
  ...o,
});
const chat = (o: Partial<Record<string, number | boolean | string>> = {}) => ({
  chatId: "c1",
  title: "Chat",
  deleted: false,
  runs: 1,
  unreported: 0,
  input: 1000,
  output: 500,
  cacheRead: 200,
  ...o,
});
const range = (days: number, o: Record<string, unknown> = {}) => ({
  days,
  since: "2026-10-21",
  currency: "IDR",
  costsAvailable: true,
  costSince: "2026-10-22",
  total: t({ runs: 4, calls: 4, unreported: 0, unpriced: 1, input: 1050, output: 2010, cacheRead: 405, estimate: 31500, minimum: true }),
  byModel: [
    { model: "deepseek-v4-1-flash", ...t({ runs: 3, calls: 3, input: 1000, output: 2000, cacheRead: 400, estimate: 27000 }) },
    { model: "gpt-title", ...t({ runs: 1, calls: 1, unpriced: 1, input: 50, output: 10, cacheRead: 5, estimate: 9000, minimum: true }) },
  ],
  byChat: [chat(), chat({ chatId: "", title: "", deleted: true, runs: 1, unreported: 1, input: 0, output: 0, cacheRead: 0 })],
  byDay: Array.from({ length: days }, (_, i) => ({
    day: `2026-10-${String(21 + (i % 7)).padStart(2, "0")}`,
    ...t(i === 0 ? { runs: 4, calls: 4, input: 1050, output: 2010, cacheRead: 405, estimate: 31500, minimum: true } : {}),
  })),
  ...o,
});
const open = (c: HTMLElement) => {
  const d = c.querySelector("details")!;
  d.open = true;
  fireEvent(d, new Event("toggle"));
};

it("a group whose replies all reported nothing shows unknown tokens, never 0", () => {
  expect(tokens(t({ runs: 2, unreported: 2 }))).toBe("unknown");
  expect(tokens(t({ runs: 3, unreported: 1, input: 10, output: 5 }))).toBe("15");
  expect(tokens(t())).toBe("0"); // no replies at all: zero is the truth
});

// #151: reads only while open, switches range, labels estimates, says minimum and counts since <date>.
describe("usage dashboard", () => {
  it("reads nothing until opened, then shows gateway totals, by day/model and Antares by chat", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        asked.push(path);
        const days = Number(new URL(path, "https://x").searchParams.get("days"));
        return new Response(JSON.stringify(range(days)), { status: 200 });
      }),
    );
    const { container } = render(<UsageDashboard />);
    expect(asked).toEqual([]);
    open(container);
    await waitFor(() => expect(container.textContent).toContain("3.060 tokens"));
    expect(asked).toEqual(["/api/me/usage?days=7"]);
    const text = container.textContent ?? "";
    expect(text).toContain("4 calls");
    expect(text).toContain("estimated spend");
    expect(text).toContain("1 unpriced call; spend is a minimum");
    expect(text).toContain("at least Rp");
    expect(text).toContain("not the provider's bill");
    expect(text).toContain("are counted since 22 Oct 2026.");
    expect(text).toContain("Deleted chats");
    expect(text).not.toMatch(/Rp 0\b/);
    expect(container.querySelectorAll(".usage-bar")).toHaveLength(7);
    expect(text).toContain("21 Oct 2026 to 27 Oct 2026 · Peak 3.060 tokens per day");
    const selected = screen.getByRole("button", { name: "7 days" });
    expect(selected.getAttribute("aria-pressed")).toBe("true");
    expect(selected.classList.contains("on")).toBe(true);
    expect(screen.getByRole("button", { name: "30 days" }).classList.contains("on")).toBe(false);
    // By chat carries tokens but no cost.
    const tables = container.querySelectorAll("table.usage-table");
    expect(tables[2].textContent ?? "").not.toContain("Rp");
    expect(tables[2].textContent ?? "").toContain("1.500");
    // Reflow labels accompany every value while the accessible headers stay in place.
    expect([...tables[1].querySelectorAll("tbody .cell-label")].map((el) => el.textContent)).toContain("Input");
    expect([...tables[1].querySelectorAll("tbody .cell-label")].map((el) => el.textContent)).toContain("Output");
    expect([...tables[1].querySelectorAll("thead th")].map((el) => el.textContent)).toEqual(["Model", "Est. cost", "Calls", "Input", "Output", "Cached"]);
    expect([...tables[2].querySelectorAll("thead th")].map((el) => el.textContent)).toEqual(["Chat", "Replies", "Tokens"]);
    // The per-day table is its own <details>: opening and closing it leaves the dashboard open.
    const inner = container.querySelectorAll("details")[1] as HTMLDetailsElement;
    for (const state of [true, false]) {
      inner.open = state;
      fireEvent(inner, new Event("toggle", { bubbles: true }));
      expect(container.querySelectorAll(".usage-bar")).toHaveLength(7);
    }
    fireEvent.click(screen.getByRole("button", { name: "30 days" }));
    await waitFor(() => expect(container.querySelectorAll(".usage-bar")).toHaveLength(30));
    expect(asked).toContain("/api/me/usage?days=30");
  });

  // A range with no replies is a real answer: say so, and say why a chat's chip can be larger, instead of a blank chart.
  it("an empty range says so and charts nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ...range(7, { costSince: undefined }),
            total: t(),
            byModel: [],
            byChat: [],
            byDay: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${String(12 + i).padStart(2, "0")}`, ...t() })),
          }),
          { status: 200 },
        ),
      ),
    );
    const { container } = render(<UsageDashboard page />);
    await screen.findByText(/No replies in the last 7 days/);
    const text = container.textContent ?? "";
    expect(text).toContain("lifetime total");
    expect(text).toContain("nothing to chart");
    expect(container.querySelectorAll(".usage-bar")).toHaveLength(0);
  });

  it("when the gateway cannot be read, shows Antares tokens and says costs are unavailable, never 0", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify(
            range(7, {
              costsAvailable: false,
              costSince: undefined,
              total: t({ runs: 2, unreported: 1, input: 1000, output: 200, estimate: null }),
              byModel: [{ model: "deepseek-v4-1-flash", ...t({ runs: 1, input: 1000, output: 200, estimate: null }) }],
              byDay: Array.from({ length: 7 }, (_, i) => ({ day: `2026-10-2${i % 7}`, ...t(i === 0 ? { runs: 2, unreported: 1, input: 1000, output: 200, estimate: null } : {}) })),
            }),
          ),
          { status: 200 },
        ),
      ),
    );
    const { container } = render(<UsageDashboard page />);
    await waitFor(() => expect(container.textContent).toContain("1.200 tokens"));
    const text = container.textContent ?? "";
    expect(text).toContain("Costs are unavailable right now");
    expect(text).toContain("costs unavailable");
    expect(text).toContain("1 with no usage reported");
    expect(text).not.toMatch(/Rp 0\b/);
    expect(text).not.toContain("Estimated cost");
  });
});
