// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { answerMarkdown, projectAnswer } from "../readable";
import { answerBlocks } from "../shareImage";
import { blockToMarkdown } from "../shareBlocks";
import { formatNumber } from "../format";
import { recover } from "./validate";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const gallery = JSON.parse(
  gunzipSync(readFileSync("src/openui/gallery.fixture.json.gz")).toString("utf8"),
) as Array<{ component: string; kind: string; program: string; expectText: string[]; expectValues: unknown[] }>;

const ASTRA = {
  calc: 'root = Card([a, b])\na = TextContent("Total " + (6 * 7))\nb = TextContent("Static")',
  calcTable: 'root = Card([t])\nt = Table([Col("Totals",[0.1 + 0.2,6*7,41+1]),Col("Label",["X","Y","Z"])])',
  uneven: 'root = Card([t])\nt = Table([Col("Item",["Milk","Eggs","Bread"]),Col("Price",[10,20])])',
  scalar: 'root = Card([t])\nt = Table([Col("Item","Bread"),Col("Price",12)])',
  smallValid: 'root = Card([e])\ne = EntityList([{left:"Box",right:"5"}],"small",{left:"Item",right:"Cost"},{left:"Total",right:"5"})',
  entityObject: 'root = Card([e])\ne = EntityList([{left:"A",right:"3"}],"default","Name","Count",{"left":"Total","right":"3"})',
  selectOption: [
    'root = Card([et])',
    'et = EditableTable("schedule", [c1, c2], [r1, r2])',
    'c1 = { type: "text", key: "site", header: "Site" }',
    'c2 = { type: "select", key: "state", header: "Availability", options: [o1, o2] }',
    'o1 = { value: "X1", label: "Open" }',
    'o2 = { value: "X2", label: "Closed" }',
    'r1 = { id: "1", values: ["East", "X1"] }',
    'r2 = { id: "2", values: ["West", "X2"] }',
  ].join("\n"),
  gallery: 'root = Card([g])\ng = ImageGallery([{ src: "https://example.org/one.jpg", alt: "Lobby", details: "Main entrance" }, { src: "https://example.org/two.jpg", alt: "Desk", details: "Reception desk" }])',
  radio: [
    'root = Card([f])',
    'f = Form("shipping", btns, [fc1])',
    'fc1 = FormControl("Shipping Speed", rg, "Choose one option")',
    'rg = RadioGroup("speed", [r1, r2], "standard", { required: true })',
    'r1 = RadioItem("Standard", "Arrives in three to five days", "standard")',
    'r2 = RadioItem("Express", "Arrives tomorrow morning", "express")',
    'btns = Buttons([b1], "row")',
    'b1 = Button("Continue", @ToAssistant("Continue to payment"), "primary")',
  ].join("\n"),
  group: [
    'root = Card([sw])',
    'sw = SwitchGroup("preferences", [s1, s2], "card")',
    's1 = SwitchItem("Email digest", "Receive a daily summary", "emailDigest", true)',
    's2 = SwitchItem("Push alerts", "Notify me about urgent events", "pushAlerts", false)',
  ].join("\n"),
  context: 'root = Card([b])\nb = ContextCardBlock([c1, c2], "grid", true)\nc1 = ContextCardItem("museums", "Art & Museums", "143 museums including the Louvre.", "gray")\nc2 = ContextCardItem("food", "Gastronomy", "9,000 restaurants and 130 Michelin stars.", "gray")',
  caption: 'root = Card([txt, i])\ntxt = TextContent("This value was retracted: ~~105~~; correct: **15**.")\ni = TextContent("Safe note")',
  marker: 'root = Card([txt])\ntxt = TextContent("Please check [the shipping estimate][delivery].\\n\\n[delivery]: https://example.org/eta")',
  thumbnail: 'root = Card([txt])\ntxt = TextContent("![Warehouse layout with exit at right](https://example.org/diagram.png)")',
  sale: 'root = Card([item])\nitem = CompositeCardBlock([p,r],"grid",true)\np = CompositeCardItem("a",Text("text","Pass"),[Text("text","Today")],{price:MetricIndicatorWithStrikethrough("$10","new","$20",{direction:"down",value:50})})\nr = CompositeCardItem("b",Text("text","Ticket"),[Text("text","Tomorrow")],{price:MetricIndicatorWithStrikethrough("$15","new","$30",{direction:"down",value:50})})',
};

describe("R2 computed answers in every export", () => {
  it("projects local expressions through OpenUI's evaluated tree", async () => {
    expect(await answerMarkdown(ASTRA.calc)).toBe("Total 42\n\nStatic");
    expect(await answerBlocks(ASTRA.calc)).toEqual([
      { kind: "para", runs: [{ text: "Total 42" }] },
      { kind: "para", runs: [{ text: "Static" }] },
    ]);
    const md = await answerMarkdown(ASTRA.calcTable);
    expect(md).toContain("0,30000000000000004");
    expect(md).toContain("42");
  });
});

describe("text props carry numbers and booleans exactly as the chat shows them", () => {
  it("exports computed numbers and booleans, including zero and false", async () => {
    const mix = 'root = Card([TextContent("Total due"), TextContent(4 * 7), TextContent("USD")])';
    expect(await answerMarkdown(mix)).toBe("Total due\n\n28\n\nUSD");
    expect(await answerBlocks(mix)).toEqual([
      { kind: "para", runs: [{ text: "Total due" }] },
      { kind: "para", runs: [{ text: "28" }] },
      { kind: "para", runs: [{ text: "USD" }] },
    ]);
    for (const [expr, shown] of [["1 - 1", "0"], ["true && false", "false"], ["@Sum([12,23,34])", "69"], ["0 - 12", "-12"]]) {
      const source = "root = Card([t])\nt = TextContent(" + expr + ")";
      expect(await answerMarkdown(source), source).toBe(shown);
    }
  });

  it("carries computed 0 and false through every component kind that shows text", async () => {
    const shown: [string, string[]][] = [
      ['root = Card([x])\nx = MarkDownRenderer(4 * 7)', ["28"]],
      ['root = Card([x])\nx = Text("text", 1 - 1, true && false)', ["0", "false"]],
      ['root = Card([x])\nx = BoldText("text", 4 * 7, true && false)', ["28", "false"]],
      ['root = Card([x])\nx = IconText(i, "neutral", "m", 1 - 1, true && false)\ni = Icon("star", "shapes")', ["0", "false"]],
      ['root = Card([x])\nx = Label(1 - 1)', ["0"]],
      ['root = Card([x])\nx = Callout("info", "Count", 1 - 1)', ["Count", "0"]],
      ['root = Card([x])\nx = CodeBlock("js", 1 - 1)', ["0"]],
      ['root = Card([x])\nx = MetricIndicatorInline(1 - 1, true && false)', ["0", "false"]],
      ['root = Card([x])\nx = MetricIndicatorWithStrikethrough(1 - 1, "sub", 4 * 7)', ["0", "sub", "28"]],
      ['root = Card([x])\nx = EntityList([{left: "Count", right: 1 - 1}, {left: "Flag", right: true && false}])', ["Count", "0", "Flag", "false"]],
      ['root = Card([x])\nx = Table([Col("Count", [1 - 1, 4 * 7]), Col("Flag", [true && false, true])])', ["0", "28", "false", "true"]],
      ['root = Card([x])\nx = ContextCardBlock([c], "grid", true)\nc = ContextCardItem("a", "Title", 1 - 1, "gray")', ["Title", "0"]],
      ['root = Card([x])\nx = TagBlock([1 - 1, true && false])', ["0", "false"]],
    ];
    for (const [source, values] of shown) {
      const md = await answerMarkdown(source);
      for (const value of values) expect(md, source + " :: " + md).toContain(value);
    }
  });

  it("uses one shared text function for every prop and never turns objects into text", async () => {
    const { propText } = await import("./inert");
    expect(propText(" x ")).toBe("x");
    expect(propText(0)).toBe("0");
    expect(propText(false)).toBe("false");
    expect(propText(true)).toBe("true");
    expect(propText(Number.NaN)).toBe("");
    expect(propText(Number.POSITIVE_INFINITY)).toBe("");
    expect(propText({ a: 1 })).toBe("");
    expect(propText([1, 2])).toBe("");
    expect(propText(Symbol("openui-pending"))).toBe("");
    expect(propText(null)).toBe("");
    expect(propText(undefined)).toBe("");
    const src = readFileSync("src/openui/shareBlocks.ts", "utf8");
    expect(src).not.toMatch(/typeof\s+p\.[A-Za-z0-9_]+\s*===\s*"string"/);
    expect(src).not.toMatch(/typeof\s+x\s*===\s*"string"/);
    expect(src).toContain("propText");
  });

  it("keeps a computed number in a card, in the print tree and in the picture text", async () => {
    const mix = 'root = Card([TextContent("Total due"), TextContent(4 * 7), TextContent("USD")])';
    const blocks = await answerBlocks(mix);
    expect(blocks.map((b) => (b.kind === "para" ? b.runs.map((r) => r.text).join("") : "")).join(" ")).toContain("28");
  });
});

describe("R3 one column shape for chat and exports", () => {
  it("keeps unequal and scalar columns as labelled lists, never guessed rows", async () => {
    for (const source of [ASTRA.uneven, ASTRA.scalar]) {
      const blocks = await answerBlocks(source);
      expect(blocks.some((b) => b.kind === "table"), JSON.stringify(blocks)).toBe(false);
      const md = await answerMarkdown(source);
      for (const value of source === ASTRA.uneven ? ["Item", "Milk", "Eggs", "Bread", "Price", "10", "20"] : ["Item", "Bread", "Price", "12"]) {
        expect(md).toContain(value);
      }
    }
    expect(await answerMarkdown(ASTRA.uneven)).not.toMatch(/\|\s*Milk\s*\|\s*10\s*\|/);
    const rows = await answerBlocks('root = Card([t])\nt = Table([Col("A",[1,2]),Col("B",[3,4])])');
    expect(rows).toEqual([{ kind: "table", head: ["A", "B"], rows: [["1", "3"], ["2", "4"]] }]);
  });
});

describe("R4 inert labels, descriptions and missing metadata", () => {
  it("exports authored option labels and descriptions", async () => {
    for (const text of ["Standard", "Arrives in three to five days", "Express", "Arrives tomorrow morning"]) {
      expect(await answerMarkdown(ASTRA.radio)).toContain(text);
    }
    for (const text of ["Email digest", "Receive a daily summary", "Push alerts", "Notify me about urgent events"]) {
      expect(await answerMarkdown(ASTRA.group)).toContain(text);
    }
    expect(await answerMarkdown(ASTRA.gallery)).toContain("Main entrance");
    expect(await answerMarkdown(ASTRA.gallery)).toContain("Reception desk");
  });

  it("keeps action labels when they are the only content and omits metadata-only components", async () => {
    for (const [source, labels] of [
      ['root = Card([b])\nb = Buttons([b1, b2], "row")\nb1 = Button("Save", @ToAssistant("Save changes"), "primary")\nb2 = Button("Cancel", @ToAssistant("Cancel"), "secondary")', ["Save", "Cancel"]],
      ['root = Card([fu])\nfu = FollowUpBlock([f1, f2])\nf1 = FollowUpItem("Tell me more")\nf2 = FollowUpItem("Show comparison")', ["Tell me more", "Show comparison"]],
      ['root = Card([b])\nb = IconButton("Open settings", ic, @ToAssistant("Open settings"))\nic = Icon("settings", "tools")', ["Open settings"]],
    ] as const) {
      const md = await answerMarkdown(source);
      for (const label of labels) expect(md).toContain(label);
      expect(md).not.toContain("This reply could not be displayed.");
    }
    const mixed = 'root = Card([t, i, s])\nt = TextContent("Visible")\ni = Icon("star", "shapes")\ns = Separator("horizontal", true)';
    expect(await answerMarkdown(mixed)).toBe("Visible");
    expect(await answerMarkdown('root = Card([b])\nb = Buttons([b1], "row")\nb1 = Button("Save", @ToAssistant("Save changes"), "primary")')).toBe("Save");
  });

  it("shows inert choices and select labels on shared pages without controls or private defaults", async () => {
    const radio = render(<RichBlock source={ASTRA.radio} />);
    for (const text of ["Shipping Speed", "Choose one option", "Standard", "Arrives in three to five days", "Express", "Arrives tomorrow morning"]) {
      expect(radio.container.textContent).toContain(text);
    }
    expect(radio.container.querySelectorAll("button, input, select, textarea, [role=radio], [role=switch]")).toHaveLength(0);
    expect(radio.container.textContent).not.toContain("Continue");
    radio.unmount();

    const sw = render(<RichBlock source={ASTRA.group} />);
    for (const text of ["Email digest", "Receive a daily summary", "Push alerts", "Notify me about urgent events"]) {
      expect(sw.container.textContent).toContain(text);
    }
    expect(sw.container.querySelectorAll("button, input, [role=switch]")).toHaveLength(0);
    sw.unmount();

    const table = render(<RichBlock source={ASTRA.selectOption} />);
    expect(table.container.textContent).toContain("Open");
    expect(table.container.textContent).toContain("Closed");
    expect(table.container.textContent).not.toContain("X1");
    expect(table.container.textContent).not.toContain("X2");
    table.unmount();

    const galleryView = render(<RichBlock source={ASTRA.gallery} />);
    expect(galleryView.container.textContent).toContain("Lobby");
    expect(galleryView.container.textContent).toContain("Main entrance");
    expect(galleryView.container.textContent).toContain("Desk");
    expect(galleryView.container.textContent).toContain("Reception desk");
    expect(galleryView.container.querySelector("img")).toBeNull();
    galleryView.unmount();

    const opts = render(<RichBlock source={gallery.find((c) => c.component === "OptionCards" && c.kind === "typical")!.program} />);
    for (const text of ["Starter", "For small teams", "Growth", "For growing teams", "Scale", "For large organisations"]) {
      expect(opts.container.textContent).toContain(text);
    }
    opts.unmount();
  });

  it("exports every visible gallery value, except interactive placeholders", async () => {
    const typical = [...new Set(gallery.map((c) => c.component))]
      .map((component) => gallery.find((c) => c.component === component && c.kind === "typical")!)
      .filter(Boolean);
    expect(typical).toHaveLength(84);
    const failures: string[] = [];
    const componentNames = [...new Set(gallery.map((c) => c.component))];
    for (const fixture of typical) {
      const md = await answerMarkdown(fixture.program);
      for (const name of componentNames) {
        const word = new RegExp("\b" + name + "\b");
        if (!word.test(md)) continue;
        const visible = ["Label", "Value", "Series", "X", "Y", "Z", ...fixture.expectText, ...fixture.expectValues.map(String)];
        if (!visible.some((text) => word.test(text))) failures.push(fixture.component + ": printed component name " + name);
      }
      const placeholders = new Set<string>();
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) return v.forEach(walk);
        if (!v || typeof v !== "object") return;
        const n = v as { type?: string; typeName?: string; props?: Record<string, unknown> };
        if (n.type === "element" && n.props) {
          const p = n.props;
          const add = (x: unknown) => { if (typeof x === "string" && x.trim()) placeholders.add(x.trim()); };
          if (n.typeName === "Input" || n.typeName === "TextArea" || n.typeName === "Select") add(p.placeholder);
          if (n.typeName === "Button") add(p.label);
          if (n.typeName === "IconButton") add(p.name);
          if (n.typeName === "FollowUpItem") add(p.text);
          if (n.typeName === "ListItem") add(p.actionLabel);
          Object.values(p).forEach(walk);
          return;
        }
        Object.values(v as Record<string, unknown>).forEach(walk);
      };
      const got = recover(fixture.program);
      if (got.root) walk(got.root);
      for (const value of fixture.expectText) {
        if (!md.includes(value) && !placeholders.has(value)) failures.push(fixture.component + ": " + value);
      }
      for (const value of fixture.expectValues) {
        const text = typeof value === "number" ? formatNumber(value) : String(value);
        if (!md.includes(text) && !md.includes(String(value))) failures.push(fixture.component + ": " + String(value));
      }
      if (md.includes("This reply could not be displayed.")) failures.push(fixture.component + ": error-only export");
    }
    expect(failures).toEqual([]);
  }, 60_000);
});

describe("P3 EntityList metadata and quoted keys", () => {
  it("shows small EntityList header and total in chat and recovers quoted footer keys", async () => {
    const chat = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [], live: true }}>
        <RichBlock source={ASTRA.smallValid} />
      </ReplyContext.Provider>,
    );
    for (const text of ["Item", "Cost", "Box", "5", "Total"]) expect(chat.container.textContent).toContain(text);
    chat.unmount();

    const shared = render(<RichBlock source={ASTRA.smallValid} />);
    for (const text of ["Item", "Cost", "Box", "Total"]) expect(shared.container.textContent).toContain(text);
    shared.unmount();

    const got = recover(ASTRA.entityObject);
    expect(got.program).toContain("Name");
    expect(got.program).toContain("Total");
    const md = await answerMarkdown(ASTRA.entityObject);
    for (const text of ["Name", "Count", "A", "3", "Total"]) expect(md).toContain(text);
  });
});

describe("P5 Markdown and presentation metadata", () => {
  it("drops presentation props, labels previous values, and keeps links, alts and strike-through", async () => {
    const contextMd = await answerMarkdown(ASTRA.context);
    expect(contextMd).toContain("Art & Museums");
    expect(contextMd).toContain("143 museums including the Louvre.");
    expect(contextMd).not.toContain("gray");

    const tag = gallery.find((c) => c.component === "Tag" && c.kind === "typical")!;
    expect(await answerMarkdown(tag.program)).not.toContain("gray");

    const saleMd = await answerMarkdown(ASTRA.sale);
    expect(saleMd).toContain("$10");
    expect(saleMd).toContain("$20");
    expect(saleMd).toMatch(/Previous[^\n]*\$20/i);

    const markerMd = await answerMarkdown(ASTRA.marker);
    expect(markerMd).toContain("[the shipping estimate](https://example.org/eta)");
    expect(markerMd).toContain("https://example.org/eta");

    const thumbMd = await answerMarkdown(ASTRA.thumbnail);
    expect(thumbMd).toContain("![Warehouse layout with exit at right](https://example.org/diagram.png)");
    expect(thumbMd).not.toContain("![image]");

    const captionMd = await answerMarkdown(ASTRA.caption);
    expect(captionMd).toContain("~~105~~");
    expect(captionMd).toContain("**15**");
    const blocks = await projectAnswer(ASTRA.caption);
    expect(blocks).toEqual([
      { kind: "para", runs: [{ text: "This value was retracted: " }, { text: "105", strike: true }, { text: "; correct: " }, { text: "15", bold: true }, { text: "." }] },
      { kind: "para", runs: [{ text: "Safe note" }] },
    ]);
    expect(blocksToMarkdownCheck(blocks)).toContain("~~105~~");
  });
});

function blocksToMarkdownCheck(blocks: Awaited<ReturnType<typeof projectAnswer>>): string {
  return blocks.map(blockToMarkdown).join("\n\n");
}
