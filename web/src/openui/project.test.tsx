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

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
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
    expect(blocks).toEqual([{ kind: "table", head: ["Label", "S"], rows: [["A", "-3"], ["B", "0"]], caption: "BarChart" }]);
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
    await waitFor(() => expect(screen.getByText(/Fact/)).toBeTruthy());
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
  });

  it("renders a shared page with no controls, no requests beyond the share, and labels readable", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: "Shared", sharedAt: "2026-12-22T00:00:00Z", turns: [{ role: "assistant", text: RICH }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<SharedChat token={"A".repeat(40) + "b-_"} />);
    await screen.findByRole("heading", { name: "Shared" });
    await waitFor(() => expect(container.textContent).toContain("Report"));
    expect(container.querySelectorAll("button:not(.openui-code-block-copy-button), input, select, textarea, form")).toHaveLength(0);
    expect(container.textContent).toContain("Name");
    expect(container.textContent).toContain("Doc");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("shared media and rejected actions", () => {
  it("shows generated media by name on a shared page, never as an embedded player or path", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ title: "Shared media", sharedAt: "2026-12-22T00:00:00Z", turns: [{ role: "assistant", text: "A clip\n\nMEDIA:video-abc123" }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<SharedChat token={"A".repeat(40) + "b-_"} />);
    await screen.findByRole("heading", { name: "Shared media" });
    await waitFor(() => expect(container.textContent).toContain("Generated video"));
    expect(container.querySelector("video, audio, img")).toBeNull();
    expect(container.textContent).not.toContain("vid" + "eo-abc123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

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

describe("streaming and media truth", () => {
  it("hides only split protocol prefixes while streaming, and renders an ordinary root paragraph", () => {
    const { container, rerender } = render(<MessageBody text="root" streaming />);
    expect(container.textContent).toBe("");
    rerender(<MessageBody text="root cause" streaming />);
    expect(container.textContent).toContain("root cause");
    rerender(<MessageBody text="root = Card([" streaming />);
    expect(container.textContent).toBe("");
    rerender(<MessageBody text={'root = Card([TextContent("Hi")' } streaming />);
    expect(container.textContent).toContain("Hi");
    rerender(<MessageBody text="root" streaming={false} />);
    expect(container.textContent).toContain("root");
  });

  it("deduplicates generated media ids and ignores paths or raw markers", () => {
    const { container } = render(<GeneratedMedia ids={["video-abc", "video-abc", "/mock/clip.mp4", "audio-def"]} />);
    expect(container.querySelectorAll("video")).toHaveLength(1);
    expect(container.querySelectorAll("audio")).toHaveLength(1);
    expect(container.textContent).not.toContain("clip.mp4");
  });
});
