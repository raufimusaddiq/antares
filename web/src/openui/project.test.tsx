// @vitest-environment jsdom
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { answerMarkdown } from "../readable";
import { answerBlocks } from "../shareImage";
import { toMarkdown } from "../chatExport";
import RichBlock from "./Block";
import { MessageBody } from "../MessageBody";
import { SharedChat } from "../SharedChat";
import { GeneratedMedia } from "../MediaPreview";
import { parseBlocks } from "../Markdown";
import ReaderBlock from "../blog/ReaderBlock";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
// The lazy chunks are loaded once here, outside any test's budget, so the waits below measure rendering.
beforeAll(() => Promise.all([import("./Block"), import("../blog/ReaderBlock")]), 120_000);
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const RICH = [
  'root = Card([head, txt, steps, tbl, chart, code, img, fu, form], [{title: "Doc", sourceName: "Example", url: "https://example.org/doc"}])',
  'head = CardHeader("Report", "Short")',
  'txt = TextContent("A claim [1] and [2].")',
  'steps = Steps([s1, s2])',
  's1 = StepsItem("Copy", "Run cp a b")',
  's2 = StepsItem("Check", "Compare them")',
  'tbl = Table([Col("A", [1, 2]), Col("B", [3, 4]), Col("C", [5, 6]), Col("D", [7, 8]), Col("E", [9, 10])])',
  'chart = LineChart(["Mon", "Tue"], [Series("Sales", [0, -2])], "linear", "Day", "Units")',
  'code = CodeBlock("js", "const s = \\"a | b\\";")',
  'img = Image("Diagram", "https://img.example.com/a.png")',
  'fu = FollowUpBlock([FollowUpItem("More?")])',
  'form = Form("ask", btns, [fc])',
  'fc = FormControl("Name", Input("name", "Your name"))',
  'btns = Buttons([Button("Send", @ToAssistant("sent"))])',
].join("\n");

describe("one readable projection for copy, export and share", () => {
  it("keeps headings, all table cells, steps, exact chart values, code punctuation, sources and media names", async () => {
    const md = await toMarkdown("Chat", [{ seq: 0, role: "assistant", text: RICH }], new Date("2026-12-22T00:00:00Z"));
    expect(md).toContain("# Report");
    expect(md).toContain("| A | B | C | D | E |");
    expect(md).toMatch(/\| 1 \| 3 \| 5 \| 7 \| 9 \|/);
    expect(md).toContain("1. **Copy** — Run cp a b");
    expect(md).toContain("2. **Check** — Compare them");
    expect(md).toContain("| Mon | 0 |");
    expect(md).toContain("| Tue | -2 |");
    expect(md).toContain("Unit: Units");
    expect(md).toMatch(/```js\nconst s = "a \| b";\n```/);
    expect(md).toContain("Diagram — img.example.com");
    expect(md).toContain("https://img.example.com/a.png");
    expect(md).toContain("1. [Doc](https://example.org/doc) — Example");
    expect(md).not.toContain("root = Card");
    expect(md).not.toContain("FollowUpItem");
    expect(md).toContain("Name");
    expect(md).not.toContain("Your name");
  });

  it("writes numbers grouped like the rest of the app and keeps decimals", async () => {
    const table = 'root = Card([t])\nt = Table([Col("Value", [6000000, 1234.5, -20, 0])])';
    const tableMd = await answerMarkdown(table);
    for (const row of ["| 6.000.000 |", "| 1.234,5 |", "| -20 |", "| 0 |"]) expect(tableMd).toContain(row);
    const line = 'root = Card([c])\nc = LineChart(["A", "B", "C", "D"], [Series("S", [6000000, 1234.5, -20, 0])])';
    const lineMd = await answerMarkdown(line);
    expect(lineMd).toContain("| A | 6.000.000 |");
    expect(lineMd).toContain("| B | 1.234,5 |");
    expect(lineMd).toContain("| C | -20 |");
    expect(lineMd).toContain("| D | 0 |");
    const bar = 'root = Card([c])\nc = BarChart(["A"], [Series("S", [6000000])])';
    expect(await answerMarkdown(bar)).toContain("| A | 6.000.000 |");
  });

  it("answerMarkdown is async even for plain Markdown", async () => {
    const pending = answerMarkdown("plain **text**");
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toBe("plain **text**");
  });

  it("names generated media without its marker or sealed id, and keeps a missing citation plain", async () => {
    const md = await answerMarkdown("Caption\n\nMEDIA:image-c2VhbGVk");
    expect(String(md)).toContain("Caption");
    expect(String(md)).toContain("Generated image");
    expect(String(md)).not.toContain("MEDIA:");
    expect(String(md)).not.toContain("c2VhbGVk");
    const plain = await answerMarkdown('root = Card([t])\nt = TextContent("A fact [1] with no source")');
    expect(String(plain)).toBe("A fact [1] with no source");
  });

  it("projects live data as a quiet note and the exact chart values for signed charts", async () => {
    const live = 'root = Card([t])\nq = Query("public_json", {url: "https://api.example.com/d.json"}, {title: "Fake default"})\nt = TextContent("Live: " + q.title)';
    const md = String(await answerMarkdown(live));
    expect(md).toMatch(/live data/i);
    expect(md).not.toContain("Fake default");
    expect(md).not.toContain("root = Card");
    const blocks = await answerBlocks('root = Card([c])\nc = BarChart(["A", "B"], [Series("S", [-3, 0])])');
    expect(blocks).toEqual([{ kind: "table", head: ["Label", "S"], rows: [["A", "-3"], ["B", "0"]], caption: "Bar chart" }]);
  });

  it("includes sources and every column of a wide table in the share blocks", async () => {
    const blocks = await answerBlocks(RICH);
    expect(blocks).toEqual(expect.arrayContaining([
      { kind: "sources", items: [{ title: "Doc", sourceName: "Example", url: "https://example.org/doc" }] },
      { kind: "table", head: ["A", "B", "C", "D", "E"], rows: [["1", "3", "5", "7", "9"], ["2", "4", "6", "8", "10"]] },
    ]));
  });
});

describe("read-only pages and sources without controls", () => {
  it("shows field labels, suggestions and sources as text, with [1] linked and an orphan citation plain", async () => {
    const source = [
      'root = Card([t, fu, btns, form, list], [{title: "Doc", sourceName: "Example", url: "https://example.org/doc"}])',
      't = TextContent("Fact [1] and orphan [2].")',
      'fu = FollowUpBlock([FollowUpItem("More?")])',
      'btns = Buttons([Button("Do", @ToAssistant("x"))])',
      'form = Form("ask", btns, [fc])',
      'fc = FormControl("Name", Input("name", "Your name"), "Hint")',
      'list = ListBlock([li])',
      'li = ListItem("Row", "Detail", @ToAssistant("pick"))',
    ].join("\n");
    const { container } = render(<RichBlock source={source} />);
    await waitFor(() => expect(screen.getByText(/Fact/)).toBeTruthy(), { timeout: 30_000 });
    expect(container.querySelectorAll("button:not(.openui-code-block-copy-button), input, select, textarea, form")).toHaveLength(0);
    expect(container.textContent).toContain("Name");
    expect(container.textContent).toContain("Hint");
    expect(container.textContent).toContain("Row");
    expect(container.textContent).toContain("Detail");
    expect(container.textContent).toContain("Doc");
    const links = [...container.querySelectorAll("a[href]")];
    const cite = links.find((a) => a.textContent === "[1]") as HTMLAnchorElement | undefined;
    expect(cite?.getAttribute("href")).toBe("https://example.org/doc");
    expect(cite?.getAttribute("target")).toBe("_blank");
    expect(links.some((a) => a.textContent === "[2]")).toBe(false);
    expect(container.textContent).toContain("[2]");
    cite?.focus();
    expect(document.activeElement).toBe(cite);
    fireEvent.keyDown(cite!, { key: "Enter" });
  }, 60_000);

  it("renders a shared page with no controls, no requests beyond the share, and labels readable", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: "Shared", sharedAt: "2026-12-22T00:00:00Z", turns: [{ role: "assistant", text: RICH }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<SharedChat token={"A".repeat(40) + "b-_"} />);
    await screen.findByRole("heading", { name: "Shared" }, { timeout: 30_000 });
    await waitFor(() => expect(container.textContent).toContain("Report"), { timeout: 30_000 });
    expect(container.querySelectorAll("button:not(.openui-code-block-copy-button), input, select, textarea, form")).toHaveLength(0);
    expect(container.textContent).toContain("Name");
    expect(container.textContent).toContain("Doc");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  }, 60_000);
});

describe("shared media and rejected actions", () => {
  it("shows generated media by name on a shared page, never as an embedded player or path", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: "Shared media", sharedAt: "2026-12-22T00:00:00Z", turns: [{ role: "assistant", text: "A clip\n\nMEDIA:video-abc123" }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<SharedChat token={"A".repeat(40) + "b-_"} />);
    await screen.findByRole("heading", { name: "Shared media" }, { timeout: 30_000 });
    await waitFor(() => expect(container.textContent).toContain("Generated video"), { timeout: 30_000 });
    expect(container.querySelector("video, audio, img")).toBeNull();
    expect(container.textContent).not.toContain("vid" + "eo-abc123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("shows a rejected action visibly and never claims it was added", async () => {
    const { ReplyContext } = await import("./reply");
    render(
      <ReplyContext.Provider value={{ reply: null, trusted: [], live: true }}>
        <RichBlock source={'root = Card([b])\nb = Buttons([Button("Send it", @ToAssistant("x"))])'} />
      </ReplyContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send it" }));
    expect(screen.getByRole("alert").textContent).toContain("no message box");
    expect(screen.queryByText(/Added to your message/)).toBeNull();
  });
});


describe("reply copies, exports and pictures keep every value", () => {
  const notice = { kind: "para", runs: [{ text: "Live data is available in the chat." }], muted: true };

  it("keeps significant digits, preserves years and ids, and leaves numeric strings alone", async () => {
    const table = 'root = Card([t])\nt = Table([Col("Value",[6000000,1234.5,0.000045,0.00149,-0.000004,0])])';
    const md = await answerMarkdown(table);
    for (const row of ["| 6.000.000 |", "| 1.234,5 |", "| 0,000045 |", "| 0,00149 |", "| -0,000004 |", "| 0 |"]) expect(md).toContain(row);
    const ids = [
      'root = Card([t])',
      't = Table([Col("Year",[1900,2024,2025]),Col("ID",[6000000,2024,5555]),Col("Value",[6000000,2024,"1234.5"])])',
    ].join("\n");
    const idMd = await answerMarkdown(ids);
    expect(idMd).toContain("| 1900 | 6000000 | 6.000.000 |");
    expect(idMd).toContain("| 2024 | 2024 | 2024 |");
    expect(idMd).toContain('| 2025 | 5555 | 1234.5 |');
  });

  it("selects the value axis by orientation and keeps the category caption separately", async () => {
    const h = 'root = Card([c])\nc = HorizontalBarChart(["North","South","East"], [Series("Revenue",[0,1,10000])], "grouped", "USD", "Region")';
    expect(await answerBlocks(h)).toEqual([
      { kind: "bars", unit: "USD", category: "Region", series: ["Revenue"], bars: [["North", [0]], ["South", [1]], ["East", [10000]]] },
    ]);
    const hMd = await answerMarkdown(h);
    expect(hMd).toContain("Unit: USD");
    expect(hMd).toContain("Category: Region");
    expect(hMd).not.toContain("Unit: Region");
    const v = 'root = Card([c])\nc = BarChart(["A"], [Series("Files",[1])], "grouped", "Batch", "Files")';
    expect(await answerBlocks(v)).toEqual([
      { kind: "bars", unit: "Files", category: "Batch", series: ["Files"], bars: [["A", [1]]] },
    ]);
    const signed = 'root = Card([c])\nc = HorizontalBarChart(["A","B"], [Series("S",[-2,3])], "grouped", "USD", "Region")';
    expect(await answerBlocks(signed)).toEqual([
      { kind: "table", head: ["Region", "S"], rows: [["A", "-2"], ["B", "3"]], caption: "Bar chart — Unit: USD — Category: Region" },
    ]);
  });

  it("scans escaped pipes and backslashes and gives every row the header's cell count", () => {
    const src = [
      "| A \\| B | C | D |",
      "| --- | --- | --- |",
      "| x \\| y | first\\\\path | C |",
      "| too | many | cells | extra |",
      "| short |",
    ].join("\n");
    const table = parseBlocks(src).find((b) => b.t === "table");
    expect(table).toEqual({
      t: "table",
      head: ["A | B", "C", "D"],
      rows: [
        ["x | y", "first\\path", "C"],
        ["too", "many", "cells"],
        ["short", "", ""],
      ],
    });
  });

  it("keeps static siblings and dashes for live values with one quiet notice and no parser objects or defaults", async () => {
    const live = [
      'root = Card([t, footer])',
      'q = Query("public_json", {url: "https://data.example.org/report"}, {title: "Fake default", total: 999})',
      't = Table([Col("Title",[q.title]),Col("Count",[q.total])])',
      'footer = TextContent("Static footer")',
    ].join("\n");
    expect(await answerBlocks(live)).toEqual([
      { kind: "table", head: ["Title", "Count"], rows: [["—", "—"]] },
      { kind: "para", runs: [{ text: "Static footer" }] },
      notice,
    ]);
    const md = await answerMarkdown(live);
    expect(md).toContain("Static footer");
    expect(md).toContain("| Title | Count |");
    expect(md).toContain("| — | — |");
    expect(md).toContain("Live data is available in the chat.");
    expect(md).not.toContain("Fake default");
    expect(md).not.toContain("RuntimeRef");
    expect(md).not.toContain("Member");
    expect(md).not.toContain("999");
    expect((md.match(/Live data is available/g) ?? []).length).toBe(1);

    const mixed = [
      'root = Card([intro, count])',
      'q = Query("public_json", {url: "https://data.example.org/report"})',
      'intro = TextContent("Static dispatch rules")',
      'count = TextContent("Count " + q.total)',
    ].join("\n");
    expect(await answerBlocks(mixed)).toEqual([
      { kind: "para", runs: [{ text: "Static dispatch rules" }] },
      { kind: "para", runs: [{ text: "—" }] },
      notice,
    ]);

    const readOnly = render(<RichBlock source={live} />);
    await waitFor(() => expect(readOnly.container.textContent).toContain("Static footer"), { timeout: 30_000 });
    expect(readOnly.container.textContent).toContain("Live data is available in the chat.");
    expect(readOnly.container.textContent).not.toContain("Fake default");
    expect(readOnly.container.textContent).not.toContain("RuntimeRef");
    expect(readOnly.container.querySelector("table")).not.toBeNull();
    expect(readOnly.container.querySelector("tbody")?.textContent).toBe("——");
    readOnly.unmount();

    const blog = render(<ReaderBlock markup={live} fallback="plain" />);
    await waitFor(() => expect(blog.container.textContent).toContain("Static footer"), { timeout: 30_000 });
    expect(blog.container.textContent).toContain("Live data is available in the chat.");
    expect(blog.container.textContent).not.toContain("Fake default");
    expect(blog.container.querySelector("table")).not.toBeNull();
    blog.unmount();

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: "Shared", sharedAt: "2026-12-22T00:00:00Z", turns: [{ role: "assistant", text: live }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const shared = render(<SharedChat token={"A".repeat(40) + "b-_"} />);
    await screen.findByRole("heading", { name: "Shared" }, { timeout: 30_000 });
    await waitFor(() => expect(shared.container.textContent).toContain("Static footer"), { timeout: 30_000 });
    expect(shared.container.textContent).toContain("Live data is available in the chat.");
    expect(shared.container.textContent).not.toContain("Fake default");
    shared.unmount();
  }, 60_000);

  it("projects EditableTable rows/headers and every metric value, subtext and trend", async () => {
    const editable = [
      'root = Card([et])',
      'et = EditableTable("roster", [c1, c2], [r1, r2])',
      'c1 = { type: "text", key: "name", header: "Name" }',
      'c2 = { type: "select", key: "role", header: "Role", options: [o1, o2] }',
      'o1 = { value: "eng", label: "Engineering" }',
      'o2 = { value: "design", label: "Design" }',
      'r1 = { id: "1", values: ["Alex Kim", "eng"] }',
      'r2 = { id: "2", values: ["Jamie Lee", "design"] }',
    ].join("\n");
    expect(await answerBlocks(editable)).toEqual([
      { kind: "table", head: ["Name", "Role"], rows: [["Alex Kim", "Engineering"], ["Jamie Lee", "Design"]] },
    ]);
    const editableMd = await answerMarkdown(editable);
    expect(editableMd).toContain("| Name | Role |");
    expect(editableMd).toContain("| Alex Kim | Engineering |");

    const overview = [
      'root = Card([b])',
      'b = OverviewCardBlock([o1], "grid", true)',
      'o1 = OverviewCardItem("visitors", t1, m1)',
      't1 = IconText(ic1, "neutral", "m", "Annual Visitors", "2024 arrivals", false, "vertical")',
      'ic1 = Icon("users", "people")',
      'm1 = MetricIndicatorInline("48.7M", "tourists", { direction: "up", value: 2.5 })',
    ].join("\n");
    const overviewMd = await answerMarkdown(overview);
    for (const s of ["Annual Visitors", "2024 arrivals", "48.7M", "tourists", "+2,5%"]) expect(overviewMd).toContain(s);

    const snippet = [
      'root = Card([b])',
      'b = SnippetCardBlock([i1], "grid", true)',
      'i1 = SnippetCardItem("rev", l1, r1)',
      'l1 = IconText(ic1, "neutral", "m", "Revenue", "Month to date", false, "horizontal")',
      'ic1 = Icon("circle-dollar-sign", "finance")',
      'r1 = BoldText("number", "$48,200", "+8.1%", "metric")',
    ].join("\n");
    const snippetMd = await answerMarkdown(snippet);
    for (const s of ["Revenue", "Month to date", "$48,200", "+8.1%"]) expect(snippetMd).toContain(s);

    const composite = [
      'root = Card([b])',
      'b = CompositeCardBlock([c1], "grid", true)',
      'c1 = CompositeCardItem("widget-pro", h1, [m1, t1, tags1], f1)',
      'h1 = IconText(ic1, "neutral", "m", "Widget Pro", "Best seller", true, "horizontal")',
      'ic1 = Icon("package", "shopping")',
      'm1 = MetricIndicatorInline("2,410 units", "Sold this month", { direction: "up", value: 12 })',
      't1 = Text("text", "Compact desk widget.", "Hardware")',
      'tags1 = TagBlock(["Best Seller", "In Stock"], "sm")',
      'f1 = { price: p1, button: b1 }',
      'p1 = BoldText("number", "$29.00")',
      'b1 = Button("View details", @ToAssistant("Show details"), "secondary")',
    ].join("\n");
    const compositeMd = await answerMarkdown(composite);
    for (const s of ["Widget Pro", "Best seller", "2,410 units", "Sold this month", "+12%", "Compact desk widget.", "Best Seller", "$29.00"]) expect(compositeMd).toContain(s);
    expect(compositeMd).not.toContain("View details");

    const strike = [
      'root = Card([m])',
      'm = MetricIndicatorWithStrikethrough("2,410 units", "Sold this month", "2,100 units", { direction: "down", value: 3.5 })',
    ].join("\n");
    const strikeMd = await answerMarkdown(strike);
    for (const s of ["2,410 units", "Sold this month", "-3,5%", "2,100 units"]) expect(strikeMd).toContain(s);
  });

  it("draws share picture chart series with the calm light colours from styles.css", async () => {
    const { readFileSync } = await import("node:fs");
    const { SHARE_SERIES } = await import("../shareImage");
    const css = readFileSync("src/styles.css", "utf8");
    const light = [...css.matchAll(/--chart-([1-5]):\s*(#[0-9a-fA-F]{6});/g)].slice(0, 5).map((m) => m[2].toLowerCase());
    expect(SHARE_SERIES.map((c) => c.toLowerCase())).toEqual(light);
  });
});

describe("streaming and media truth", () => {
  it("hides only split protocol prefixes while streaming, and renders an ordinary root paragraph", async () => {
    const { container, rerender } = render(<MessageBody text="root" streaming />);
    expect(container.textContent).toBe("");
    rerender(<MessageBody text="root cause" streaming />);
    expect(container.textContent).toContain("root cause");
    rerender(<MessageBody text="root = Card([" streaming />);
    expect(container.textContent).toBe("");
    rerender(<MessageBody text={'root = Card([TextContent("Hi")' } streaming />);
    await waitFor(() => expect(container.textContent).toContain("Hi"), { timeout: 30_000 });
    rerender(<MessageBody text="root" streaming={false} />);
    expect(container.textContent).toContain("root");
  }, 60_000);

  it("deduplicates generated media ids and ignores paths or raw markers", () => {
    const { container } = render(<GeneratedMedia ids={["video-abc", "video-abc", "/mock/clip.mp4", "audio-def"]} />);
    expect(container.querySelectorAll("video")).toHaveLength(1);
    expect(container.querySelectorAll("audio")).toHaveLength(1);
    expect(container.textContent).not.toContain("clip.mp4");
  });
});
