// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult, HistoryPage } from "./chatApi";

const getMessages = vi.fn<(chatId: string, cursor?: string) => Promise<ApiResult<HistoryPage>>>();
vi.mock("./chatApi", async (orig) => ({ ...(await orig<typeof import("./chatApi")>()), getMessages: (c: string, cur?: string) => getMessages(c, cur) }));
import { ExportChat } from "./ExportChat";
// Load the modules ExportChat imports on demand once here, outside any test's budget, so its waits measure behaviour.
beforeAll(
  () => Promise.all([import("./readable"), import("./shareBlocks"), import("./openui/shareBlocks"), import("./openui/Block")]),
  120_000,
);

const page = (text: string, nextCursor = ""): ApiResult<HistoryPage> => ({ ok: true, value: { turns: [{ seq: 0, role: "assistant", text }], nextCursor, total: 1 } });
let saved: string[]; // text of each Blob handed to createObjectURL

beforeEach(() => {
  getMessages.mockReset();
  saved = [];
  vi.stubGlobal("Blob", class { constructor(public parts: string[]) {} });
  URL.createObjectURL = (b: Blob | MediaSource) => (saved.push((b as unknown as { parts: string[] }).parts.join("")), "blob:x");
  URL.revokeObjectURL = () => {};
  HTMLAnchorElement.prototype.click = () => {};
  window.print = vi.fn();
});

describe("ExportChat", () => {
  it("saves nothing, and fetches no further page, once the user has moved to another chat", async () => {
    let release!: (r: ApiResult<HistoryPage>) => void;
    getMessages.mockImplementationOnce(() => new Promise((r) => (release = r)));
    const { rerender } = render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    rerender(<ExportChat chatId="b" title="B" />); // the component survives a chat switch
    await act(async () => release(page("secret of chat a", "next")));
    expect(saved).toHaveLength(0);
    expect(getMessages).toHaveBeenCalledTimes(1); // the cursor for a second page was not followed
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("downloads the Markdown of the open chat", async () => {
    getMessages.mockResolvedValueOnce(page("hello"));
    render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toContain("## Assistant\n\nhello");
  });

  it("prints a copy of the whole chat, then removes it after printing", async () => {
    getMessages.mockResolvedValueOnce(page("printed answer"));
    render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1));
    expect(document.body.querySelector(".print-root")?.textContent).toContain("printed answer");
    act(() => void window.dispatchEvent(new Event("afterprint")));
    expect(document.body.querySelector(".print-root")).toBeNull();
  });

  it("exports a rich reply as readable Markdown and prints it without raw openui-lang", async () => {
    const program = [
      'root = Card([h, t, st], [{title: "Doc", sourceName: "Example", url: "https://example.org/doc"}])',
      'h = CardHeader("Report")',
      't = TextContent("Fact [1]")',
      'st = Steps([s1])',
      's1 = StepsItem("One", "Do it")',
    ].join("\n");
    getMessages.mockResolvedValueOnce(page(program));
    render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    await waitFor(() => expect(saved).toHaveLength(1), { timeout: 30_000 });
    expect(saved[0]).toContain("# Report");
    expect(saved[0]).toContain("1. **One** — Do it");
    expect(saved[0]).toContain("1. [Doc](https://example.org/doc) — Example");
    expect(saved[0]).not.toContain("root = Card");
    // The first export has finished saving; wait for React to re-enable the buttons before starting the next one.
    await waitFor(() => expect((screen.getByRole("button", { name: "Export PDF" }) as HTMLButtonElement).disabled).toBe(false));
    getMessages.mockResolvedValueOnce(page(program));
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1), { timeout: 30_000 });
    const printText = document.body.querySelector(".print-root")!.textContent!;
    expect(printText).toContain("Report");
    expect(printText).toContain("One");
    expect(printText).not.toContain("root = Card");
    act(() => void window.dispatchEvent(new Event("afterprint")));
  }, 150_000);


  it("prints table blocks directly with escaped cells and equal cell counts", async () => {
    const program = [
      'root = Card([t])',
      't = Table([Col("Service",["A | B","C"]),Col("Days",[1,2]),Col("Units",[6000000,0.000045]),Col("Status",["Yes","No"]),Col("Delivery",["FIFTH A","FIFTH B"])])',
    ].join("\n");
    getMessages.mockResolvedValueOnce(page(program));
    render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1));
    const table = document.body.querySelector(".print-root table") as HTMLTableElement;
    expect(table).toBeTruthy();
    const head = [...table.querySelectorAll("thead th")].map((c) => c.textContent);
    expect(head).toEqual(["Service", "Days", "Units", "Status", "Delivery"]);
    const rows = [...table.querySelectorAll("tbody tr")].map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent));
    expect(rows).toEqual([
      ["A | B", "1", "6.000.000", "Yes", "FIFTH A"],
      ["C", "2", "0,000045", "No", "FIFTH B"],
    ]);
    for (const row of rows) expect(row).toHaveLength(head.length);
    act(() => void window.dispatchEvent(new Event("afterprint")));
  }, 20_000);

  it("prints a chart's caption as an accessible table caption with its axis labels and units", async () => {
    const program = [
      "root = Card([c])",
      'c = LineChart(["Mon", "Tue", "Wed"], [Series("Median", [5, 10, 4])], "linear", "Day", "Response time (ms)")',
    ].join("\n");
    getMessages.mockResolvedValueOnce(page(program));
    render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const table = document.body.querySelector(".print-root table") as HTMLTableElement;
    expect(table).toBeTruthy();
    const caption = table.querySelector("caption");
    expect(caption).toBeTruthy();
    expect(caption!.textContent).toContain("Line chart");
    expect(caption!.textContent).toContain("Day");
    expect(caption!.textContent).toContain("Response time (ms)");
    act(() => void window.dispatchEvent(new Event("afterprint")));
  }, 20_000);

  it("prints a bar chart's caption and series as an accessible table caption", async () => {
    const program = [
      "root = Card([c])",
      'c = BarChart(["Mon", "Tue"], [Series("Refunds", [1, 5])], "grouped", "Day", "USD")',
    ].join("\n");
    getMessages.mockResolvedValueOnce(page(program));
    render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const table = document.body.querySelector(".print-root table") as HTMLTableElement;
    expect(table).toBeTruthy();
    const caption = table.querySelector("caption");
    expect(caption).toBeTruthy();
    expect(caption!.textContent).toContain("Day");
    expect(caption!.textContent).toContain("USD");
    expect([...table.querySelectorAll("thead th")].map((c) => c.textContent)).toEqual(["Label", "Refunds"]);
    act(() => void window.dispatchEvent(new Event("afterprint")));
  }, 20_000);

  it("shows a failure, saves nothing and re-enables the buttons", async () => {
    getMessages.mockResolvedValueOnce({ ok: false, code: "NOT_FOUND", status: 404 });
    render(<ExportChat chatId="a" title="A" />);
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Export failed");
    expect(saved).toHaveLength(0);
    expect((screen.getByRole("button", { name: "Export PDF" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

// #154 (UXP-ACC-004, UXP-ACC-016): a 1000-turn history, served newest page first as the server does, exports to Markdown
// and to the print copy behind PDF with every turn once, in chronological order.
describe("exporting a long history", () => {
  const all = Array.from({ length: 1000 }, (_, i) => ({ seq: i, role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: `turn ${String(i).padStart(4, "0")}` }));
  const order = (text: string) => [...text.matchAll(/turn (\d{4})/g)].map((m) => Number(m[1]));
  beforeEach(() =>
    getMessages.mockImplementation(async (_c: string, cursor?: string) => {
      const end = cursor ? Number(cursor) : all.length;
      const start = Math.max(0, end - 50);
      return { ok: true, value: { turns: all.slice(start, end), nextCursor: start > 0 ? String(start) : "", total: all.length } };
    }),
  );

  it("Markdown: the button saves 1000 turns in order across pages", async () => {
    render(<ExportChat chatId="c1" title="Long" />);
    fireEvent.click(screen.getByRole("button", { name: "Export Markdown" }));
    await waitFor(() => expect(saved).toHaveLength(1), { timeout: 10_000 }); // 20 pages: slow on a loaded host
    expect(getMessages).toHaveBeenCalledTimes(20);
    expect(order(saved[0])).toEqual(all.map((t) => t.seq));
  }, 30_000);

  it("PDF: the button prints 1000 turns in order across pages", async () => {
    render(<ExportChat chatId="c1" title="Long" />);
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(window.print).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const turns = [...document.body.querySelectorAll(".print-root .print-turn")];
    expect(turns).toHaveLength(1000);
    expect(order(turns.map((t) => t.textContent).join("\n"))).toEqual(all.map((t) => t.seq));
    expect(turns[0].className).toContain("user");
    expect(turns[999].className).toContain("assistant");
  }, 30_000);
});
