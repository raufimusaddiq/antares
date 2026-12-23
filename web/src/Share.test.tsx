// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ShareChat } from "./ShareChat";
import { SharedChat } from "./SharedChat";
import { answerBlocks, plainText, wrap } from "./shareImage";

const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const TOKEN = "A".repeat(40) + "b-_";

// The OpenUI chunk is lazy: load it once here, outside any test's budget, so a loaded host cannot time a test out on the import.
beforeAll(() => import("./openui/Block"), 120_000);

afterEach(() => vi.unstubAllGlobals());

// #250: a chat shared by link, and an answer drawn as a picture.
describe("Share", () => {
  it("makes a link, shows its address once, and stops it", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (init?.method === "POST") return json(201, { token: TOKEN, createdAt: "2026-11-01T10:00:00Z", turns: 4 });
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        return json(200, { shared: false });
      }),
    );
    render(<ShareChat chatId="c1" />);
    expect(calls).toEqual([]); // nothing is read until the panel opens
    fireEvent.click(screen.getByRole("button", { name: "Share link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create link" }));
    expect(((await screen.findByLabelText("Share link")) as HTMLInputElement).value).toBe(`${window.location.origin}/s/${TOKEN}`);
    fireEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
    expect(await screen.findByText(/Sharing stopped/)).toBeTruthy();
    expect(calls).toEqual(["GET /api/chats/c1/share", "POST /api/chats/c1/share", "DELETE /api/chats/c1/share"]);
  });

  it("explains replacement and shows an existing share's date, count and exclusions", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (init?.method === "POST") return json(201, { token: TOKEN, createdAt: "2026-11-02T10:00:00Z", turns: 5 });
        return json(200, { shared: true, createdAt: "2026-11-01T10:00:00Z", turns: 4 });
      }),
    );
    render(<ShareChat chatId="c1" />);
    fireEvent.click(screen.getByRole("button", { name: "Share link" }));
    await screen.findByRole("button", { name: "Replace link" });
    expect(screen.queryByRole("button", { name: "New link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create link" })).toBeNull();
    expect(screen.getByText(/Shared on .*\(4 messages\)/)).toBeTruthy();
    expect(screen.getByText(/images and files are not included/)).toBeTruthy();
    expect(screen.getByText("The old link will stop working.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Replace link" }));
    expect(((await screen.findByLabelText("Share link")) as HTMLInputElement).value).toBe(`${window.location.origin}/s/${TOKEN}`);
    expect(calls).toEqual(["GET /api/chats/c1/share", "POST /api/chats/c1/share"]);
  });

  it("shows a shared chat without a session, and says so when the link is dead", async () => {
    let seen = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        seen++;
        return seen === 1 ? json(200, { title: "Trip plan", sharedAt: "2026-11-01T10:00:00Z", turns: [{ role: "user", text: "where to?" }, { role: "assistant", text: "**Bali**" }, { role: "assistant", text: 'root = Card([h])\nh = CardHeader("Day one")' }] }) : json(404, {});
      }),
    );
    const { unmount } = render(<SharedChat token={TOKEN} />);
    expect(await screen.findByRole("heading", { name: "Trip plan" })).toBeTruthy();
    expect(screen.getByText("Bali").tagName).toBe("STRONG");
    expect(await screen.findByText("Day one", {}, { timeout: 15_000 })).toBeTruthy(); // an OpenUI answer is drawn, not shown as code
    expect(screen.queryByText(/root = Card/)).toBeNull();
    unmount();
    render(<SharedChat token={TOKEN} />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "This link does not open" })).toBeTruthy());
    expect(screen.getAllByRole("link", { name: /Antares/ }).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Go to Antares")).toBeTruthy();
  }, 20_000); // the chunk is preloaded; this only covers rendering the answer on a loaded host

  it("retries a failed shared read in place and keeps rate-limited distinct", async () => {
    let seen = 0;
    const fetchMock = vi.fn(async () => {
      seen++;
      if (seen === 1) return json(500, {});
      if (seen === 2) return json(200, { title: "Back again", sharedAt: "2026-11-01T10:00:00Z", turns: [] });
      return json(429, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(<SharedChat token={TOKEN} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Check your connection and try again/);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Back again" })).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unmount();
    render(<SharedChat token={TOKEN} />);
    expect(await screen.findByRole("heading", { name: "Too many people are reading shared chats" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeTruthy();
  });

  it("draws an answer as plain words that fit the card", () => {
    expect(plainText("## Plan\n- **Day 1**: see [the map](https://x.test)\nMEDIA:image-abc")).toBe("Plan\n• Day 1: see the map (https://x.test)");
    const measure = (s: string) => s.length * 10;
    expect(wrap("one two three four", 90, measure, 5)).toEqual({ lines: ["one two", "three", "four"], cut: false });
    expect(wrap("abcdefghijkl", 50, measure, 5).lines).toEqual(["abcde", "fghij", "kl"]);
    const cut = wrap("a b c d e f", 30, measure, 2);
    expect(cut.cut).toBe(true);
    expect(cut.lines[1].endsWith("…")).toBe(true);
  });

  it("keeps a bare list marker as the words the chat shows", async () => {
    // The chat draws "1." and "-" alone as a paragraph, not a list, so the copies say the same.
    expect(await answerBlocks("1.")).toEqual([{ kind: "para", runs: [{ text: "1." }] }]);
    expect(await answerBlocks("- ")).toEqual([{ kind: "para", runs: [{ text: "-" }] }]);
    expect(await answerBlocks("- one")).toEqual([{ kind: "list", ordered: false, items: [{ runs: [{ text: "one" }], depth: 0 }] }]);
  });

  it("draws an answer by its shape: headings, lists, rows, code, tags", async () => {
    expect(await answerBlocks("## Plan\n- **Day 1** see `map`\n  - nested\n\n```\nls\n```")).toEqual([
      { kind: "heading", level: 2, text: "Plan" },
      { kind: "list", ordered: false, items: [{ runs: [{ text: "Day 1", bold: true }, { text: " see " }, { text: "map", code: true }], depth: 0 }, { runs: [{ text: "nested" }], depth: 1, ordered: false }] },
      { kind: "code", text: "ls" },
    ]);
    const program = [
      "root = Card([header, facts, interests, tags, followups])",
      'header = CardHeader("What I know")',
      'facts = EntityList([row1], "default")',
      'row1 = {left: "Name", right: "Raufi"}',
      'interests = InlineHeader("Interests")',
      'tags = TagBlock(["AI", "Trading"])',
      "followups = FollowUpBlock([f1])",
      'f1 = FollowUpItem("Update my profile")',
    ].join("\n");
    expect(await answerBlocks(program)).toEqual([
      { kind: "heading", level: 1, text: "What I know" },
      { kind: "rows", rows: [["Name", "Raufi"]] },
      { kind: "label", text: "Interests" },
      { kind: "chips", items: ["AI", "Trading"] },
    ]);
    // A sentence before the program, a metric card's figure, and a one-series chart as bars.
    const figures = [
      "Prices:",
      "",
      "root = Card([kpi, chart])",
      'kpi = OverviewCardBlock([k1, k2])',
      'k1 = OverviewCardItem("a", IconText(Icon("tag"), "info", "md", "Normal", "global"), MetricIndicatorInline("Rp 220rb"))',
      'k2 = OverviewCardItem("b", Text("text", "Cheapest"), MetricIndicatorInline("Rp 90rb"))',
      'chart = HorizontalBarChart(["SAV", "Cloudflare"], [Series("Renewal", [230, 221])], "grouped", "Rp k", "Registrar")',
    ].join("\n");
    expect(await answerBlocks(figures)).toEqual([
      { kind: "para", runs: [{ text: "Prices:" }] },
      { kind: "rows", rows: [["Normal", "Rp 220rb (global)"], ["Cheapest", "Rp 90rb"]] },
      { kind: "bars", unit: "Rp k", category: "Registrar", series: ["Renewal"], bars: [["SAV", [230]], ["Cloudflare", [221]]] },
    ]);
  }, 30_000); // loads the OpenUI answer parser, slow when the whole suite runs at once
  it("shows exact values for a bar chart with a null point or stackGroups instead of drawing it ungrouped", async () => {
    const gap = 'root = Card([chart])\nchart = BarChart(["A", "B"], [Series("S", [1, null])])';
    expect(await answerBlocks(gap)).toEqual([
      { kind: "table", head: ["Label", "S"], rows: [["A", "1"], ["B", ""]], caption: "Bar chart" },
    ]);
    const stacked = 'root = Card([chart])\nchart = BarChart(["A", "B"], [Series("S", [1, 2])], "grouped", "X", "Y", 200, {S: "g"})';
    expect(await answerBlocks(stacked)).toEqual([
      { kind: "table", head: ["X", "S"], rows: [["A", "1"], ["B", "2"]], caption: "Bar chart — Unit: Y — X: X" },
    ]);
  }, 30_000);
});
