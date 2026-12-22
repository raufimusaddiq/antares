// @vitest-environment jsdom
// Native OpenUI (the openuiChatLibrary of @openuidev/react-ui): the gate, whole-reply detection, and the two
// built-in actions, which only ever reach the composer or a confirmed new tab.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Renderer } from "@openuidev/react-lang";
import { openuiChatExamples, openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { ALLOWED_ACTIONS, followUpText, runAction, safeUrl } from "./actions";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { linkCitations } from "./media";
import { MAX_BLOCK_CHARS, splitSegments } from "./segments";
import { attachSources, check, MAX_ARRAY, recover, repair } from "./validate";

beforeAll(() => {
  // jsdom has no layout observers; the charts and carousels ask for them.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** OpenUI's own example programs, without their prose preamble. */
const examples = openuiChatExamples.map((e) => e.slice(e.indexOf("root =")).split(/\n\s*\n(?=[A-Z][^=\n]*$)/m)[0].trim());

describe("the gate over the chat library", () => {
  it("accepts OpenUI's own example programs", () => {
    const verdicts = examples.map((src) => check(src));
    for (const [i, v] of verdicts.entries()) {
      expect(v, examples[i].slice(0, 60)).toEqual({ ok: true });
    }
    expect(verdicts.filter((v) => v.ok).length).toBeGreaterThanOrEqual(2);
  });
  it("refuses what is not a plain program of the library", () => {
    expect(check('root = Card([Bogus("x")])').ok).toBe(false);
    expect(check('root = TextContent("x")').ok).toBe(false); // not the library's root
    expect(check('$n = 0\nroot = Card([TextContent("x")])').ok).toBe(false); // state
    expect(check(`root = Card([TextContent("${"a".repeat(20_001)}")])`).ok).toBe(false);
  });
  it("accepts the library's new nullable Series points and BarChart stackGroups", () => {
    expect(check('root = Card([c])\nc = BarChart(["A", "B", "C"], [Series("S", [1, null, 3])], "grouped", "X", "Y", 200, {S: "g"})')).toEqual({ ok: true });
  });
});

describe("whole-reply detection", () => {
  it("a reply that is a program is one OpenUI segment; prose stays Markdown", () => {
    expect(splitSegments('  root = Card([TextContent("hi")])')).toEqual([{ kind: "openui", source: 'root = Card([TextContent("hi")])', closed: true }]);
    expect(splitSegments("The root = cause is here.")).toEqual([{ kind: "md", text: "The root = cause is here." }]);
    expect(splitSegments("root = " + "x".repeat(MAX_BLOCK_CHARS))[0].kind).toBe("md");
  });
  it("a program between sentences is split out of them", () => {
    const program = 'root = Card([t, f])\n\nt = TextContent("Rp 300rb")\n\nf = FollowUpBlock([a])\na = FollowUpItem("More")';
    expect(splitSegments(`Here it is:\n\n${program}\n\nIn short, Dewaweb.`)).toEqual([
      { kind: "md", text: "Here it is:\n\n" },
      { kind: "openui", source: program, closed: true },
      { kind: "md", text: "In short, Dewaweb." },
    ]);
    expect(splitSegments(`${program}\n\nIn short, Dewaweb.`)).toEqual([
      { kind: "openui", source: program, closed: true },
      { kind: "md", text: "In short, Dewaweb." },
    ]);
    const indented = 'root = Card([s])\n\ns = SectionBlock([\n  i1\n\n], true)\n\n    i1 = SectionItem("a", "A", [TextContent("x")])';
    expect(splitSegments(indented)).toEqual([{ kind: "openui", source: indented, closed: true }]);
    expect(splitSegments(`Here it is:\r\n\r\n${program.replace(/\n/g, "\r\n")}\r\n\r\nIn short, Dewaweb.`)[2]).toEqual({ kind: "md", text: "In short, Dewaweb." });
  });
});

describe("citation links", () => {
  const sources = [
    { title: "One", sourceName: "one.example", url: "https://one.example/a" },
    { title: "Two", sourceName: "two.example", url: "https://two.example/b" },
  ];
  it("links a plain [n] citation to its listed source", () => {
    expect(linkCitations("see [1]", sources)).toContain("[[1]](https://one.example/a)");
  });
  it("links adjacent runs and citations directly after a word", () => {
    expect(linkCitations("Text[1] and more [1][2]. See [2].", sources)).toBe(
      "Text[[1]](https://one.example/a) and more [[1]](https://one.example/a)[[2]](https://two.example/b). See [[2]](https://two.example/b).",
    );
  });
  it.each([
    ["an inline link", "[1](https://x.example)"],
    ["a reference link", "[1][ref]"],
    ["a reference definition", "[1]: https://x.example"],
    ["an index after a single letter", "a[1]"],
    ["an index after an identifier with a digit or underscore", "v2[1] and arr_2[1]"],
    ["an index inside an existing Markdown link", "[see [1]](https://x.example)"],
  ])("leaves %s as written", (_, text) => {
    expect(linkCitations(text, sources)).toBe(text);
  });
});

describe("actions", () => {
  it("are exactly reply, continue_conversation and open_url", () => {
    expect(ALLOWED_ACTIONS).toEqual(["reply", "continue_conversation", "open_url"]);
    expect(runAction("constructor", {}, {})).toEqual({ ok: false, reason: "action not allowed" });
  });
  it("turns a follow-up into composer text, with form values as JSON", () => {
    expect(followUpText({ type: "continue_conversation", params: { message: "Tell me more" }, humanFriendlyMessage: "x" })).toBe("Tell me more");
    expect(followUpText({ type: "continue_conversation", params: {}, humanFriendlyMessage: "Plan it", formState: { days: 3 } })).toBe('Plan it\n\n```json\n{\n  "days": 3\n}\n```');
    expect(followUpText({ type: "continue_conversation", params: { context: "hidden" }, humanFriendlyMessage: "Plan it", formState: {} })).toBe('Plan it\n\n```json\n{\n  "context": "hidden"\n}\n```');
    const reply = vi.fn();
    expect(runAction("continue_conversation", { params: { message: "Go" } }, { reply })).toEqual({ ok: true });
    expect(reply).toHaveBeenCalledWith("Go");
  });
  it("opens only absolute http(s) addresses without credentials", () => {
    expect(safeUrl({ params: { url: "https://example.com/a" } })).toBe("https://example.com/a");
    for (const url of ["javascript:alert(1)", "data:text/html,x", "/api/admin/users", "https://u:p@example.com", "file:///etc/passwd"]) {
      expect(safeUrl({ params: { url } }), url).toBeNull();
    }
    const open = vi.fn();
    expect(runAction("open_url", { params: { url: "javascript:alert(1)" } }, { open })).toEqual({ ok: false, reason: "invalid url" });
    expect(open).not.toHaveBeenCalled();
  });
});

describe("rendering", () => {
  it("renders a chat-library program; a follow-up button fills the composer and sends nothing", () => {
    const add = vi.fn();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    render(
      <ReplyContext.Provider value={add}>
        <RichBlock source={'root = Card([TextContent("Hello there"), btns])\nbtns = Buttons([Button("Tell me more", @ToAssistant("Tell me more about it"))])'} />
      </ReplyContext.Provider>,
    );
    expect(screen.getByText("Hello there")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Tell me more" }));
    expect(add).toHaveBeenCalledWith("Tell me more about it");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("a model-labelled action never reads as completed: after the click it says nothing was sent (#173)", () => {
    const add = vi.fn();
    render(
      <ReplyContext.Provider value={add}>
        <RichBlock source={'root = Card([Buttons([Button("Submit order", @ToAssistant("Order 2 coffees"))])])'} />
      </ReplyContext.Provider>,
    );
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Submit order" }));
    expect(add).toHaveBeenCalledWith("Order 2 coffees");
    expect(screen.getByRole("status").textContent).toBe("Added to your message. Nothing was sent.");
  });
  // The shapes of real replies that were shown as source (#231) or jumbled, with made-up text: a part listed under another
  // name, in order (the ids inside strings are not references and stay as written); a part no parent lists, which keeps
  // the place it was written in; parts named inside a list. Each renders whole, in order, with no note.
  it.each([
    ["a misnamed part", 'root = Card([intro, z5t])\nintro = TextContent("intro")\ns5t = TextContent("fifth step")', ["intro", "fifth step"]],
    [
      "misnamed parts, in order",
      'root = Card([live])\nlive = SectionBlock([v1, v2])\nf1 = SectionItem("v1", "One", [e1])\ne1 = TextContent("first")\nf2 = SectionItem("v2", "Two", [e2])\ne2 = TextContent("second")',
      ["One", "Two"],
    ],
    ["a part no parent lists", 'root = Card([TextContent("kept")])\nlost = TextContent("not referenced")', ["kept", "not referenced"]],
    [
      "parts no parent lists, each after the part written before it",
      'root = Card([head, a1, a2, end])\nhead = CardHeader("Title")\na1 = InlineHeader("First")\nt1 = TextContent("one")\na2 = InlineHeader("Second")\nt2 = TextContent("two")\nend = TextCallout("neutral", "Last", "done")',
      ["Title", "First", "one", "Second", "two", "Last"],
    ],
    [
      "parts named inside a list",
      'root = Card([guide, follow])\nguide = SectionBlock([g1], true)\ng1 = SectionItem("g1", "Guide", [\n  t1 = TextContent("inside")\n])\nfollow = FollowUpBlock([\n  f1 = FollowUpItem("next?")\n])',
      ["Guide", "next?"],
    ],
    [
      "a call left open inside a list",
      'root = Card([so, note])\nso = SectionBlock([\n  s1 = SectionItem("a", "First", [\n    t1 = TextContent("one",\n  ])\n], true)\n\nnote = Callout("info", "After", "still here")',
      ["First", "After", "still here"],
    ],
    [
      "a source the card does not list",
      'root = Card([t], [s1])\nt = TextContent("see [2]")\ns1 = {title: "One", sourceName: "one.example", url: "https://one.example"}\ns2 = {title: "Two", sourceName: "two.example", url: "https://two.example"}',
      ["see", "one.example", "two.example"],
    ],
    [
      "a source on a card with no sources",
      'root = Card([t])\nt = TextContent("see [1]")\ns1 = {title: "One", sourceName: "one.example", url: "https://one.example"}',
      ["see", "one.example"],
    ],
  ])("%s: rendered whole, in order, with no note", (_, source, shown) => {
    const { container } = render(<RichBlock source={source} />);
    const block = container.querySelector(".ou-block")!;
    expect(block.querySelector(".ou-note")).toBeNull();
    const text = block.textContent!;
    let from = 0;
    for (const t of shown) {
      const at = text.indexOf(t, from);
      expect(at, t).toBeGreaterThanOrEqual(from);
      from = at + t.length;
    }
  });
  it.each([
    [
      "parts never written beside parts nothing lists",
      'root = Card([intro, detail])\nintro = TextContent("intro")\ndetail = SectionBlock([d1, d2])\nt1 = TextContent("alpha")\nt2 = TextContent("beta")\nt3 = TextContent("gamma")',
      ["intro", "alpha", "beta", "gamma"],
      "never written",
    ],
    ["a reply cut off", 'root = Card([a, b])\na = TextContent("first")\nb = TextContent("cut of', ["first", "cut of"], "cut off"],
  ])("%s: rendered, with a note that holds the source", (_, source, shown, says) => {
    const { container } = render(<RichBlock source={source} />);
    const block = container.querySelector(".ou-block")!;
    const card = block.cloneNode(true) as Element;
    card.querySelector(".ou-note")?.remove();
    for (const text of shown) expect(card.textContent).toContain(text);
    const note = block.querySelector(".ou-note")!;
    expect(note.querySelector("summary")!.textContent).toContain(says);
    expect(note.querySelector("code")!.textContent).toBe(source);
  });
  it.each([
    [
      "a list among named children",
      'root = Card([a, [b, [c]], d])\na = TextContent("alpha")\nb = TextContent("beta")\nc = TextContent("gamma")\nd = TextContent("delta")',
    ],
    [
      "a list of inline parts, with an empty one",
      'root = Card([TextContent("alpha"), [TextContent("beta"), [[TextContent("gamma")]], []], TextContent("delta")])',
    ],
  ])("%s: a nested list is flattened in order, rendered whole, with no note and no console warning", (_, source) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(<RichBlock source={source} />);
    const block = container.querySelector(".ou-block")!;
    expect(block.querySelector(".ou-note")).toBeNull();
    expect(block.textContent).toMatch(/alpha.*beta.*gamma.*delta/);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
  it("a nested list holding a part that was never written still shows the note", () => {
    const { container } = render(<RichBlock source={'root = Card([a, [b, missing]])\na = TextContent("alpha")\nb = TextContent("beta")'} />);
    const block = container.querySelector(".ou-block")!;
    expect(block.textContent).toContain("beta");
    expect(block.querySelector(".ou-note summary")!.textContent).toContain("never written");
  });
  it("a Table's rows stay nested lists, and a genuinely invalid child still falls back to source", () => {
    const table = 'root = Card([Table([Col("A"), Col("B")], [["1", "2"], ["3", "4"]])])';
    expect(repair(table).program).toBe(table);
    const bad = 'root = Card([TextContent("alpha"), Bogus("x")])';
    expect(repair(bad).program).toBe(bad);
    expect(check(bad)).toEqual({ ok: false, reason: "invalid: unknown-component" });
  });
  it("a repaired or cut-off program passes the same safety checks", () => {
    expect(check('root = Card([a, b])\na = TextContent("[x](javascript:alert(1))")\nb = TextContent("cut').ok).toBe(false);
    const { program } = repair('root = Card([TextContent("a")])\nlost = TextContent("[x](javascript:alert(1))")');
    expect(check(program).ok).toBe(false);
  });
  it("a rename touches references only, never text", () => {
    const { program } = repair('root = Card([v1])\nf1 = SectionItem("v1", "v1 is a name", [TextContent("v1")])');
    expect(program).toBe('root = Card([f1])\nf1 = SectionItem("v1", "v1 is a name", [TextContent("v1")])');
  });
  it("checks a streaming program before rendering it: unsafe or oversized partial output is never rendered", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const partial = "root = Card([TextContent(\"Hi\"), t])\nt = TextContent(\"unfinished";
    expect(check(partial, true)).toEqual({ ok: true });
    expect(check(partial)).toEqual({ ok: true, degraded: "the reply was cut off" });
    const unsafe = [
      'root = Card([TextContent("x")])\n$n = 1\nmore = TextContent("y',
      'root = Card([TextContent("x"), q])\nq = Query("tool", {})\nmore = TextContent("y',
      'root = Card([Bogus("x"), TextContent("y',
      `root = Card([${Array.from({ length: MAX_ARRAY + 1 }, () => 'TextContent("a")').join(", ")}, TextContent("y`,
      'root = Stack([Text("old',
    ];
    for (const source of unsafe) {
      expect(check(source, true).ok, source).toBe(false);
      const { container, unmount } = render(<RichBlock source={source} streaming />);
      expect(container.querySelector(".ou-block"), source).toBeNull();
      expect(container.querySelector(".ou-fallback"), source).not.toBeNull();
      unmount();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("refuses non-https or same-origin image addresses in image fields, galleries, lists and Markdown, final or streaming", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const images = [
      'root = Card([ImageBlock("/api/admin/users")])',
      'root = Card([Image("/api/admin/users", "x")])',
      'root = Card([ImageGallery([{src: "/api/admin/users", alt: "x"}])])',
      'root = Card([ListBlock([ListItem("t", "s", {src: "/api/me", alt: "x"})])])',
      'root = Card([TextContent("see ![x](/api/admin/users)")])',
      'root = Card([MarkDownRenderer("![x](http://example.com/a.png)")])',
    ];
    for (const source of images) {
      expect(check(source).ok, source).toBe(false);
      expect(check(source + "\nmore = TextContent(\"y", true).ok, source).toBe(false);
      const { container, unmount } = render(<RichBlock source={source} />);
      expect(container.querySelector("img"), source).toBeNull();
      unmount();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("accepts absolute http(s) links outside Antares, in Markdown and in a Card's sources, and refuses any other", () => {
    const refused = { ok: false, reason: "links must be absolute http(s) addresses outside Antares" };
    const own = `${window.location.origin}/api/admin/users`;
    expect(check('root = Card([TextContent("[docs](https://example.com/docs)")])')).toEqual({ ok: true });
    for (const ok of ["[mail](mailto:a@b.c)", "write to a@b.c", "see <https://example.com/a>", "see https://example.com/a"]) {
      expect(check(`root = Card([TextContent(${JSON.stringify(ok)})])`), ok).toEqual({ ok: true });
    }
    const links = ["[x](/api/admin/users)", "[x](javascript:alert(1))", "[x][r]\n\n[r]: /api/me", `[x](${own})`, `<${own}>`, `see ${own} now`];
    for (const link of [...links, ...links.map((l) => l.replace(window.location.origin, window.location.origin.toUpperCase()))]) {
      expect(check(`root = Card([TextContent(${JSON.stringify(link)})])`), link).toEqual(refused);
    }
    const sources = (url: string) => `root = Card([TextContent("A fact [1]")], [{title: "t", sourceName: "s", url: ${JSON.stringify(url)}}])`;
    expect(check(sources("https://example.com/a"))).toEqual({ ok: true });
    for (const url of ["/api/admin/users", "javascript:alert(1)", "https://u:p@example.com", own]) {
      expect(check(sources(url)), url).toEqual(refused);
      expect(check(sources(url) + '\nmore = TextContent("y', true).ok, url).toBe(false);
      const { container, unmount } = render(<RichBlock source={sources(url)} />);
      expect(container.querySelector(".ou-block"), url).toBeNull();
      unmount();
    }
    expect(check('root = Card([TextContent("[x](htt', true)).toEqual({ ok: true }); // still arriving
    expect(safeUrl({ params: { url: own } })).toBeNull();
  });
  it("attaches a Card's sources written as their own statement, unused or among the children, as the Card's sources", () => {
    const list = 'sources = [\n  {title: "A review", sourceName: "Site", url: "https://example.com/a"}\n]';
    const unused = `root = Card([\n  intro\n])\n\nintro = TextContent("A fact [1]")\n\n${list}`;
    const listed = `root = Card([\n  intro,\n  sources\n])\n\nintro = TextContent("A fact [1]")\n\n${list}`;
    for (const source of [unused, listed]) {
      const fixed = attachSources(source);
      expect(fixed).toContain("root = Card([\n  intro\n], sources)");
      expect(check(fixed)).toEqual({ ok: true });
      const { unmount } = render(<RichBlock source={source} />);
      expect(document.querySelector(".ou-fallback")).toBeNull();
      expect(document.body.textContent).toContain("A fact");
      unmount();
    }
    // Anything else is left as written: a Card that already has sources, a list used elsewhere, an unsafe link.
    const already = 'root = Card([TextContent("x")], [{title: "t", sourceName: "s", url: "https://example.com"}])\nother = [{title: "t"}]';
    expect(attachSources(already)).toBe(already);
    const shared = `root = Card([intro, sources])\nintro = TextContent("x")\nt = Table([Col("A", sources)])\n${list}`;
    expect(attachSources(shared)).toBe(shared);
    expect(check(attachSources(unused.replace("https://example.com/a", "javascript:alert(1)"))).ok).toBe(false);
  });
  it("labels a block from the earlier Antares component set instead of calling it broken", () => {
    render(<RichBlock source={'root = Stack([Text("old answer")])'} />);
    expect(document.body.textContent).toContain("earlier version of rich replies");
    expect(document.body.textContent).toContain('Text("old answer")');
  });
  it("renders a program with one mistyped or surplus argument; the rest of the answer is not hidden as source", () => {
    const source = 'root = Card([TextContent("Kept text"), bad])\nbad = TextContent(42, "default", "surplus")';
    expect(check(source)).toEqual({ ok: true });
    render(<RichBlock source={source} />);
    expect(document.querySelector(".ou-block")).not.toBeNull();
    expect(document.querySelector(".ou-fallback")).toBeNull();
    expect(document.body.textContent).toContain("Kept text");
    expect(check('root = Card([Bogus("x")])').ok).toBe(false); // structural errors still fall back
  });
  it("shows an invalid finished program as one plain sentence and a collapsed source, not a half-built view", () => {
    const { container } = render(<RichBlock source={'root = Card([Bogus("x")])'} />);
    const fallback = container.querySelector(".ou-fallback")!;
    expect(fallback.querySelector("p")!.textContent).toBe("This reply could not be displayed.");
    const details = fallback.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector("code")!.textContent).toBe('root = Card([Bogus("x")])');
    expect([...fallback.children].filter((c) => c.tagName === "PRE")).toEqual([]);
  });
  it("repairs 1-arg Text(\"label\") and BoldText(\"label\") inside OverviewCardItem while keeping valid 2-arg Text and literals intact", () => {
    const broken = 'root = Card([ov, note])\nov = OverviewCardBlock([OverviewCardItem("gpu", Text("RTX 4060"), MetricIndicatorInline("8 GB", "VRAM")), OverviewCardItem("cpu", BoldText("Ryzen 7")), OverviewCardItem("ok1", Text("text", "Ready")), OverviewCardItem("ok2", Text("number", "42"))])\n' +
      'note = TextContent("Example: Text(\\"foo\\") BoldText(\\"bar\\")")';
    const fixed = repair(broken).program;
    expect(fixed).toContain('Text("text", "RTX 4060")');
    expect(fixed).toContain('BoldText("text", "Ryzen 7")');
    expect(fixed).toContain('Text(\\"foo\\")');
    expect(fixed).toContain('BoldText(\\"bar\\")');
    expect(fixed).toContain('Text("text", "Ready")');
    expect(fixed).toContain('Text("number", "42")');
    expect(check(fixed)).toEqual({ ok: true });
  });
  it("extracts untagged/text/ui fences and embedded programs with fenced literals, leaving language code blocks as Markdown", () => {
    const prog = 'root = Card([TextContent("hi")])';
    expect(splitSegments("```\n" + prog + "\n```")).toEqual([{ kind: "openui", source: prog, closed: true }]);
    expect(splitSegments("```text\n" + prog + "\n```")).toEqual([{ kind: "openui", source: prog, closed: true }]);
    expect(splitSegments("```js\n" + prog + "\n```")).toEqual([{ kind: "md", text: "```js\n" + prog + "\n```" }]);
    const emb = 'Here it is:\n\nroot = Card([t])\n\nt = TextContent("```bash\\necho hi\\n```")';
    expect(splitSegments(emb)).toEqual([
      { kind: "md", text: "Here it is:\n\n" },
      { kind: "openui", source: 'root = Card([t])\n\nt = TextContent("```bash\\necho hi\\n```")', closed: true },
    ]);
  });
});

// Audit package C's nine broken-output shapes, rendered by the new OpenUI Renderer WITHOUT repair():
// 5 (ragged/scalar columns), 7a (invalid Button.type dropped, both buttons kept) and 9 (a cut-off string
// closed by the parser) render on OpenUI's own; the rest still lose or duplicate content and keep repair().
describe("the new OpenUI Renderer on the audit fixtures, without repair()", () => {
  const renderRaw = (source: string) => {
    const { container } = render(
      <Renderer.Root response={source} library={openuiChatLibrary} isStreaming={false} onAction={() => {}} onError={() => {}}>
        <Renderer.Content />
      </Renderer.Root>,
    );
    return {
      text: container.textContent!,
      controls: [...container.querySelectorAll("button,input,select,textarea")].map((e) => e.getAttribute("aria-label") || e.textContent || e.getAttribute("name") || ""),
    };
  };
  it.each([
    ["1 a name assigned inside ListBlock and used by a sibling", 'root = Card([list, item1])\nlist = ListBlock([\n  item1 = ListItem("Alpha", "first")\n  item2 = ListItem("Beta", "second")\n])', "12Alphafirst34Betasecond", []],
    ["2 a nested repeated wrapper list", 'root = Card([a, [b, [c]], d])\na = TextContent("alpha")\nb = TextContent("beta")\nc = TextContent("gamma")\nd = TextContent("delta")', "alphadelta", []],
    ["3 an unreferenced list after an InlineHeader", 'root = Card([head])\nhead = InlineHeader("Plan", "Steps")\nitems = ListBlock([item1, item2])\nitem1 = ListItem("Alpha", "first")\nitem2 = ListItem("Beta", "second")', "PlanSteps", []],
    ["4 a missing Col closer followed by a valid statement", 'root = Card([tbl, note])\ntbl = Table([\n  Col("Name", ["A", "B"],\n  Col("Count", [1, 2])\n])\nnote = TextContent("After")', "NameAB", []],
    ["5 scalar and ragged columns", 'root = Card([tbl])\ntbl = Table([Col("Name", ["A", "B"]), Col("Count", [1]), Col("Total", 5)])', "NameCountTotalA15B", []],
    ["6 variant: and header: in positional calls", 'root = Card([list, facts])\nlist = ListBlock([item1], variant: "number")\nitem1 = ListItem("One", "first")\nfacts = EntityList([{left: "A", right: "1"}], header: {left: "K", right: "V"})', "1OnefirstA1KV", []],
    ["7a invalid Button.type", 'root = Card([b])\nb = Buttons([Button("One", @ToAssistant("one"), "primary", "submit"), Button("Two", @ToAssistant("two"), "secondary")])', "OneTwo", ["One", "Two"]],
    ["7b Form receiving a raw array", 'root = Card([form])\nform = Form("ask", [Button("Send", @ToAssistant("sent"))], [fc])\nfc = FormControl("Name", Input("name", "Your name"))', "", []],
    ["8 null suggestions", 'root = Card([TextContent("hi"), follow])\nfollow = FollowUpBlock([null, FollowUpItem("More"), null])', "hiRelated QueriesMore", ["", "More", ""]],
    ["9 a genuinely cut-off string", 'root = Card([a, b])\na = TextContent("first")\nb = TextContent("cut of', "firstcut of", []],
  ])("%s", (_name, source, text, controls) => {
    const got = renderRaw(source);
    expect(got.text).toBe(text);
    expect(got.controls).toEqual(controls);
  });
  it("does not inject a style element while rendering a rich block", () => {
    const create = vi.spyOn(document, "createElement");
    const source = 'root = Card([head, txt, quote, code, list, table, tabs, follow], [{title: "A", sourceName: "Site", url: "https://example.com/a"}])\nhead = CardHeader("Title")\ntxt = TextContent("A claim [1]")\nquote = Callout("info", "Note", "Read this")\ncode = CodeBlock("javascript", "const a = 1;")\nlist = ListBlock([item1])\nitem1 = ListItem("One", "first")\ntable = Table([Col("A", ["x"]), Col("B", [1])])\ntabs = Tabs([tab])\ntab = TabItem("a", "First", [TextContent("Inside")])\nfollow = FollowUpBlock([FollowUpItem("More")])';
    const { container } = render(<RichBlock source={source} />);
    expect(container.textContent).toContain("A claim");
    expect(create.mock.calls.some(([tag]) => String(tag).toLowerCase() === "style")).toBe(false);
  });
});

// Audit package C: a finished reply must not lose what the model wrote. The recovered
// program is again an ordinary OpenUI program rendered by the native Renderer; only
// genuinely incomplete material keeps a quiet disclosure with the original source.
describe("recovering finished replies without losing content", () => {
  const renderRecovered = (source: string, withReply = false) => {
    const add = vi.fn();
    const view = withReply
      ? render(
          <ReplyContext.Provider value={add}>
            <RichBlock source={source} />
          </ReplyContext.Provider>,
        )
      : render(<RichBlock source={source} />);
    return {
      ...view,
      add,
      block: view.container.querySelector(".ou-block"),
      controls: [...view.container.querySelectorAll("button,input,select,textarea")].map(
        (e) => e.getAttribute("aria-label") || e.textContent || e.getAttribute("name") || "",
      ),
    };
  };
  const inOrder = (text: string, parts: string[]) => {
    let from = 0;
    for (const p of parts) {
      const at = text.indexOf(p, from);
      expect(at, p + " in " + text).toBeGreaterThanOrEqual(from);
      from = at + p.length;
    }
  };

  it("hoists names assigned inside ListBlock, so items referenced elsewhere appear once in order", () => {
    const source = 'root = Card([list, item1])\nlist = ListBlock([\n  item1 = ListItem("Alpha", "first")\n  item2 = ListItem("Beta", "second")\n])';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block).not.toBeNull();
    expect(block!.querySelector(".ou-note")).toBeNull();
    const text = block!.textContent!;
    inOrder(text, ["Alpha", "first", "Beta", "second"]);
    expect(text.match(/Alpha/g)).toHaveLength(1);
    expect(text.match(/Beta/g)).toHaveLength(1);
    expect(controls).toEqual([]);
    unmount();
  });

  it("keeps an item listed by a second list bound to the same unique definition", () => {
    const source = 'root = Card([first, second])\nfirst = ListBlock([\n  item1 = ListItem("Alpha", "first"),\n  item2 = ListItem("Beta", "second")\n])\nsecond = ListBlock([item1, item2])';
    const { block, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    const text = block!.textContent!;
    inOrder(text, ["Alpha", "first", "Beta", "second"]);
    expect(text.match(/Alpha/g)).toHaveLength(1);
    expect(text.match(/Beta/g)).toHaveLength(1);
    unmount();
  });

  it("flattens repeated wrappers in order with no warning", () => {
    const source = 'root = Card([a, [b, [c]], d])\na = TextContent("alpha")\nb = TextContent("beta")\nc = TextContent("gamma")\nd = TextContent("delta")';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    inOrder(block!.textContent!, ["alpha", "beta", "gamma", "delta"]);
    expect(controls).toEqual([]);
    unmount();
  });

  it("places an unreferenced list after the InlineHeader that introduces it", () => {
    const source = 'root = Card([head])\nhead = InlineHeader("Plan", "Steps")\nitems = ListBlock([item1, item2])\nitem1 = ListItem("Alpha", "first")\nitem2 = ListItem("Beta", "second")';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    inOrder(block!.textContent!, ["Plan", "Steps", "Alpha", "first", "Beta", "second"]);
    expect(controls).toEqual([]);
    unmount();
  });

  it("recovers the valid statements after a missing Col closer", () => {
    const source = 'root = Card([tbl, note])\ntbl = Table([\n  Col("Name", ["A", "B"],\n  Col("Count", [1, 2])\n])\nnote = TextContent("After")';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    const text = block!.textContent!;
    for (const part of ["Name", "Count", "A", "1", "B", "2", "After"]) {
      expect(text).toContain(part);
    }
    expect(block!.querySelector("table")).not.toBeNull();
    expect(controls).toEqual([]);
    unmount();
  });

  it("shows columns of different length and a scalar column as named native lists, not guessed rows", () => {
    const source = 'root = Card([tbl])\ntbl = Table([Col("Name", ["A", "B"]), Col("Count", [1]), Col("Total", 5)])';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    const text = block!.textContent!;
    inOrder(text, ["Name", "A", "B", "Count", "1", "Total", "5"]);
    expect(block!.querySelector("table")).toBeNull();
    expect(block!.textContent!.match(/Name/g)).toHaveLength(1);
    expect(controls).toEqual([]);
    unmount();
  });

  it("leaves a clean table with unequal column lengths unchanged and shows columns separately", () => {
    const source = 'root = Card([tbl])\ntbl = Table([Col("Item", ["Cup", "Pen", "Ball", "Box"]), Col("Cost", [1, 3, 5])])';
    const got = recover(source);
    expect(got.program).toBe(source);
    expect(got.outcome).toBe("clean");
    const { block, controls, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    inOrder(block!.textContent!, ["Item", "Cup", "Pen", "Ball", "Box", "Cost", "1", "3", "5"]);
    expect(block!.querySelector("table")).toBeNull();
    expect(controls).toEqual([]);
    unmount();
  });

  it("keeps every scalar Col value and drops only a recognized trailing type", () => {
    const source = 'root = Card([tbl])\ntbl = Table([Col("Label", ["First", "Middle", "Last"]), Col("Value", "A", "B", "C", "string")])';
    const { block, unmount } = renderRecovered(source);
    const text = block!.textContent!;
    inOrder(text, ["Label", "First", "Middle", "Last", "Value", "A", "B", "C"]);
    expect(text).not.toContain("string");
    expect(block!.querySelector(".ou-note")).toBeNull();
    unmount();
  });

  it("accepts named arguments in positional calls without losing the variant or header", () => {
    const source = 'root = Card([list, facts])\nlist = ListBlock([item1], variant: "number")\nitem1 = ListItem("One", "first")\nfacts = EntityList([{left: "A", right: "1"}], header: {left: "K", right: "V"})';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    inOrder(block!.textContent!, ["One", "first", "K", "V", "A", "1"]);
    expect(controls).toEqual([]);
    unmount();
  });

  it("keeps reachable buttons when one has an invalid optional style, and shows nothing invalid", () => {
    const source = 'root = Card([b])\nb = Buttons([Button("One", @ToAssistant("one"), "primary", "submit"), Button("Two", @ToAssistant("two"), "secondary")])';
    const { block, controls, add, unmount } = renderRecovered(source, true);
    expect(block!.querySelector(".ou-note")).toBeNull();
    expect(controls).toEqual(["One", "Two"]);
    fireEvent.click(screen.getByRole("button", { name: "One" }));
    expect(add).toHaveBeenCalledWith("one");
    unmount();
  });

  it("preserves a malformed form's question and field labels as inert text, never as controls", () => {
    const source = 'root = Card([form])\nform = Form("ask", [Button("Send", @ToAssistant("sent"))], [fc])\nfc = FormControl("Name", Input("name", "Your name"))';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    const text = block!.textContent!;
    expect(text).toContain("ask");
    expect(text).toContain("Name");
    expect(text).toContain("Your name");
    expect(controls).toEqual([]);
    expect(block!.querySelector("form")).toBeNull();
    expect(block!.querySelector("a")).toBeNull();
    unmount();
  });

  it("removes empty suggestion items and suppresses an empty suggestion block", () => {
    const mixed = 'root = Card([TextContent("hi"), follow])\nfollow = FollowUpBlock([null, FollowUpItem("More"), null, FollowUpItem("")])';
    const first = renderRecovered(mixed, true);
    expect(first.block!.querySelector(".ou-note")).toBeNull();
    expect(first.controls).toEqual(["More"]);
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    expect(first.add).toHaveBeenCalledWith("More");
    first.unmount();
    const empty = 'root = Card([TextContent("hi"), follow])\nfollow = FollowUpBlock([null, FollowUpItem("  ")])';
    const second = renderRecovered(empty, true);
    expect(second.block!.querySelector(".ou-note")).toBeNull();
    expect(second.controls).toEqual([]);
    expect(second.block!.textContent).toBe("hi");
    second.unmount();
  });

  it("keeps a genuinely cut-off reply readable with one quiet Partial reply disclosure and the original", () => {
    const source = 'root = Card([a, b])\na = TextContent("first")\nb = TextContent("cut of';
    const { block, controls, unmount } = renderRecovered(source);
    expect(block).not.toBeNull();
    const notes = block!.querySelectorAll(".ou-note");
    expect(notes).toHaveLength(1);
    expect(notes[0].querySelector("summary")!.textContent).toContain("Partial reply");
    expect(notes[0].querySelector("code")!.textContent).toBe(source);
    expect(block!.textContent).toContain("first");
    expect(block!.textContent).toContain("cut of");
    expect(controls).toEqual([]);
    unmount();
  });

  it("shows an unreachable command only as inert text and never as a control", () => {
    const source = 'root = Card([TextContent("Answer")])\nlost = Button("Delete account", @ToAssistant("delete"), "primary", "destructive")';
    const { block, controls, unmount } = renderRecovered(source, true);
    expect(block!.querySelector(".ou-note")).toBeNull();
    expect(block!.textContent).toContain("Answer");
    expect(block!.textContent).toContain("Delete account");
    expect(controls).toEqual([]);
    unmount();
  });

  it("recovers without changing CodeBlock strings", () => {
    const source = 'root = Card([intro, cb, list])\nintro = TextContent("Intro")\ncb = CodeBlock("js", "const s = \\"a  b\\\\n\\"; // {x: 1}")\nlist = ListBlock([\n  item1 = ListItem("Alpha", "first")\n])';
    const { block, unmount } = renderRecovered(source);
    expect(block!.querySelector(".ou-note")).toBeNull();
    expect(block!.textContent).toContain("Intro");
    expect(block!.textContent).toContain("Alpha");
    const code = block!.querySelector(".openui-code-block-syntax-highlighter code, pre code");
    expect(code?.textContent).toContain('const s = "a  b\\n"; // {x: 1}');
    unmount();
  });
});
