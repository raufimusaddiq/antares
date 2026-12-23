#!/usr/bin/env node
// The model's Visualize instruction is OpenUI's own chat prompt, generated from the pinned @openuidev/react-ui chat
// library (native OpenUI): its complete component signatures and rules, with our own truthfulness, live-data and
// short answer rules added. Written to internal/chat/openui_prompt.txt, embedded by the Go server;
// web/src/openui/prompt.test.ts fails when the file is not what this generates.
//
//   node web/scripts/openui-prompt.mjs            write the prompt
//   node web/scripts/openui-prompt.mjs --print    print it
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "..", "package.json"));
const { openuiChatLibrary, openuiChatPromptOptions } = require("@openuidev/react-ui/genui-lib");

// Images are allowed; the reply gate checks their address and the reader may load them.
export const REMOVED_COMPONENTS = [];
export const library = openuiChatLibrary;

// Library rules we deliberately drop: fabricated data, mandatory suggestions/actions/a chart, and blocked images.
// Checked by exact text below so an upstream wording change fails generation instead of silently leaking back in.
export const DROPPED_RULES = [
  "When asked about data, generate realistic/plausible data",
  "Use FollowUpBlock at the END of a Card to suggest what the user can do or ask next.",
  "Use ListBlock when presenting a set of options or steps; give each ListItem an action (5th argument) to make it clickable — without one the item is plain text.",
  "Text, BoldText, IconText, ImageText, ImageTextLarge and MetricIndicator* are inline building blocks used INSIDE card items — do not place them directly in the root Card.",
  'ListBlock variant "number" is for ordered sequences and rankings, "image" for products/profiles with a real image; Steps is for ordered sequential processes only.',
  "Quantitative asks get a chart (plus KPI cards where useful) in the FIRST response — do not answer numbers with prose or a table alone.",
];
export const IMAGE_RULES = [
  "Every image slot (Image, ImageBlock, ImageGallery, VisualCardItem/ContextCardItem bgImageSrc, ImageText, ImageTextLarge, ListItem image) requires a REAL URL from a tool result, the conversation, or the user — NEVER invent, guess, or template a URL.",
  "If no image URL is in context, compose without image components — icons, gray ContextCardItems, and charts still make rich layouts.",
  "Argument-order trap: Image takes alt FIRST, while ImageBlock, ImageText, and ImageTextLarge take src FIRST — alt text in a src slot ships a broken image.",
];
const SOURCE_RULE_COUNT = 40;

export const preamble =
  "You are an AI assistant. Answer in OpenUI when structure or a visual makes the answer clearer, and in plain Markdown when the answer is short or is just prose. An OpenUI reply is one complete openui-lang program starting with root = Card(...).";

// The only query tool wired to the web renderer. The fetched JSON shape is whatever the public address returns,
// so no fixed output schema is advertised; the user or a tool result supplies the address and its known shape.
export const queryTools = [
  {
    name: "public_json",
    description: "Read live data from a public JSON https address that the user gave or a tool returned.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "Literal absolute https address" } },
      required: ["url"],
    },
  },
];

// The query tool spec above is the only read-only tool; the app refuses writes and state, so the generated prompt
// updates only the documented flags: toolCalls on for Query, bindings/builtinFunctions off. The library still emits
// its Mutation and tool-workflow sections, state-specific examples, and a tool line recommending realistic mock
// data. Omit those whole generated sections/lines/fenced blocks, never rewrite prose.
export const OMITTED_SECTIONS = ["## Mutation — Write Operations", "## Data Workflow"];
const UNSAFE_LINE = /mutation|plausible|realistic|picsum\.photos/i;

// Upstream lines that contradict the app, matched as whole lines exactly once: null removes the line, a string
// states the real app behaviour. Generation fails loudly if an upstream wording change makes a line unfindable.
export const UPSTREAM_FIXES = [
  ['8. String concatenation: `"text" + $var + "more"`', '8. String concatenation: `"text" + var + "more"`'],
  ["Props typed `ActionExpression` accept one @step, or Action([@steps...]) for several. See the Action section for available steps (@Run, @ToAssistant, @OpenUrl).", "Props typed `ActionExpression` accept one @step, or Action([@steps...]) for several. See the Action section for available steps (@ToAssistant, @OpenUrl)."],
  ["Props marked `$binding<type>` accept a `$variable` reference for two-way binding.", null],
  ["FollowUpItem(text: string) — Clickable follow-up suggestion — when clicked, sends text as user message", "FollowUpItem(text: string) — Clickable follow-up suggestion"],
  ["- Clicking a FollowUpItem, or a ListItem with a @ToAssistant action, sends text to the LLM as a user message.", null],
  ["Fetch data from available tools. Returns defaults instantly, swaps in real data when it arrives.", "Fetch live data with the one public_json tool."],
  ["metrics = Query(\"tool_name\", {arg1: value, arg2: $binding}, {defaultField: 0, defaultData: []}, refreshInterval?)", "metrics = Query(\"public_json\", {url: \"<literal https address>\"}, defaults, refreshSeconds?)"],
  ["- First arg: tool name (string)", "- First arg: tool name (only public_json)"],
  ["- Second arg: arguments object (may reference $bindings — re-fetches automatically on change)", "- Second arg: {url: \"<literal https address>\"} — no variables or bindings"],
  ["- Third arg: default data (rendered immediately before fetch resolves)", "- Third arg: defaults; fields show — until live data arrives"],
  ["- Fourth arg (optional): refresh interval in seconds (e.g. 30 for auto-refresh every 30s)", null],
  ["- Manual refresh: `Button(\"Refresh\", Action([@Run(query1), @Run(query2)]), \"secondary\")` — re-fetches the listed queries", null],
  ["- Refresh all queries: create Action with @Run for each query", null],
  ["Buttons without an action automatically send their label to the assistant (equivalent to @ToAssistant(label)).", "Buttons without an action act like @ToAssistant(label)."],
  ["- @Run(ref: Query | Mutation) — Execute a Mutation or re-fetch a Query (ref must be a declared Query/Mutation)", null],
  ['- @ToAssistant(message: string, context?: any) — Send a message to the assistant (for conversational buttons like "Tell me more", "Explain this"). The optional context is any value (object, array, string, number) passed to the assistant as hidden data, e.g. @ToAssistant("Show details", {orderId: 42})', '- @ToAssistant(message: string, context?: any) — Adds a follow-up message to the message box; optional context is hidden data, e.g. @ToAssistant("Show details", {orderId: 42})'],
  ["- @Run(queryRef) re-fetches the query (fire-and-forget, cannot fail)", null],
  ["2. $variable declarations — state ready for bindings", null],
  ["3. Query statements — defaults resolve immediately so components render with data", null],
  ["4. Component definitions — fill in with data already available", "2. Component definitions — fill in with data already available"],
  ["5. Data values — leaf content last", "3. Data values — leaf content last"],
  ["- Every response is a single Card(children) — children stack vertically automatically. No layout params are needed on Card.", "- An OpenUI reply is one Card(children) — children stack vertically automatically. No layout params are needed on Card."],
];

export function fixUpstreamLines(prompt) {
  const lines = prompt.split("\n");
  for (const [from, to] of UPSTREAM_FIXES) {
    const hits = lines.flatMap((line, i) => (line === from ? [i] : []));
    if (hits.length !== 1) {
      throw new Error(`openuiChatPromptOptions changed: expected upstream line once (found ${hits.length}): ${from}`);
    }
    if (to === null) lines.splice(hits[0], 1);
    else lines[hits[0]] = to;
  }
  return lines.join("\n");
}

function omitUnsafeLibraryText(prompt) {
  for (const heading of OMITTED_SECTIONS) {
    if (!prompt.includes("\n" + heading + "\n")) {
      throw new Error("openuiChatPromptOptions changed: expected library section not found: " + heading);
    }
  }
  if (!/\brealistic\b/i.test(prompt)) {
    throw new Error("openuiChatPromptOptions changed: expected tool mock-data rule not found");
  }
  const sectionLines = [];
  let skipping = false;
  for (const line of prompt.split("\n")) {
    if (/^## /.test(line)) skipping = OMITTED_SECTIONS.includes(line);
    if (!skipping) sectionLines.push(line);
  }
  const lines = fixUpstreamLines(sectionLines.join("\n")).split("\n");
  const kept = [];
  let fence = null;
  let block = [];
  const bad = (s) => UNSAFE_LINE.test(s);
  for (const line of lines) {
    if (fence !== null) {
      block.push(line);
      if (/^\s*```\s*$/.test(line)) {
        if (!bad(block.join("\n"))) kept.push(...block);
        fence = null;
        block = [];
      }
      continue;
    }
    if (/^\s*```/.test(line)) {
      fence = line;
      block = [line];
      continue;
    }
    if (!bad(line)) kept.push(line);
  }
  if (block.length && !bad(block.join("\n"))) kept.push(...block);
  const out = kept.join("\n").replace(/\n{3,}/g, "\n\n");
  if (UNSAFE_LINE.test(out)) throw new Error("unsafe library line survived prompt filtering");
  return out;
}

// Our own short rules: only what the gate, truthfulness, live data and house style require. No component menu; the signatures above are OpenUI's.
export const ANTARES_RULES = [
  "Use only facts from the conversation or a tool result; never invent values, sources, progress or dates, never add a period, year, status or cause not given, and say when a value is missing or unavailable.",
  "Reply in the user's language.",
  "A short answer or quick status stays short plain Markdown; use OpenUI when structure helps: facts, comparison, categories, trend, metrics, steps, options, alternatives or sources.",
  "An OpenUI reply is only the program: start directly with root = Card(...), no code fence or extra text, and include every statement.",
  "Use FollowUpBlock only when the reader must choose between alternatives; never add routine suggestions or promise to send, schedule or run anything.",
  "Buttons, FollowUpItems, ListItems with @ToAssistant and form submits only add text to the message box as a draft; nothing is sent until the reader sends it.",
  "When the answer needs personal details not given (weight, budget, allergies), ask for them first in one or two plain sentences instead of assuming numbers.",
  "Addresses (images, links, APIs) must come from the user or a tool result; never build or guess one, even of a well-known public API or picture service; without one, say so in one plain sentence and ask for it (no form).",
  "Links in text must be absolute https:// addresses.",
  'Put a space before [n] source markers: "claim [1]", not "claim[1]".',
  'Delivering generated media: put MEDIA:<exact path a tool returned in this conversation> in TextContent only then; never claim a picture otherwise.',
  'RadialChart, PieChart and SingleStackedBarChart show shares of one whole only; for independent percentages use HorizontalBarChart or MetricIndicator.',
  "Every name in a children or items array needs a defining line (if you list s5t, write s5t = ...); before finishing, check every listed name is defined and every defined name is listed.",
  'Write name = only at the start of a line, never inside brackets or arguments: list a part by name alone ([intro, t1]) or inline the component without a name ([TextContent("...")]).',
  'Write amounts in Table cells, EntityList rows and metrics as the reader would write them, with currency and digit grouping ("Rp 300.000", "US$12"); give MetricIndicatorInline a trend only for a real percentage change.',
  "IconText's first argument is an Icon(...), not a string.",
  'BarChart variant is "grouped" or "stacked"; "linear" is for lines.',
  'Text needs variant and value: Text("text", "...").',
  "Table takes the Col items directly: Table([col1, col2]).",
  "Comparing the same facts for 2 or more things is a Table.",
  "Put code in CodeBlock when it is inside a card.",
  "Use Query only for current data with a public JSON address the user gave or a tool returned and a known shape; read the shape as given (a list of rows is data.field); otherwise write known values.",
  'public_json is the only Query tool: Query("public_json", {url: "<literal https address>"}, defaults, refreshSeconds); defaults are null or empty lists, never example values, and optional refreshSeconds is 60 or more.',
  "Live data paths: for {regions:[{region,q1}]} write d.regions.region and d.regions.q1 (a field of every row), never d.q1; for a top-level array write d.region.",
  'Never write yes/no or status text from a value still missing (test for null first: inStock ? "In stock" : "Out of stock" is wrong while loading); no text about defaults, placeholders, loading or refreshing; the app shows its own status, refreshes automatically, and offers Retry on failure and Load data before an unapproved address; no refresh button.',
  "A series with a missing value, or only two points, is a table and not a chart.",
  "Never write, update, delete or change state on the server; only public_json reads data.",
];

export const examples = [
  `root = Card([title, tbl, note])
title = CardHeader("Day pass comparison", "Two invented passes")
tbl = Table([Col("Pass", passes), Col("Price", prices), Col("Trips", trips), Col("Transfers", transfers)])
passes = ["Local", "Plus"]
prices = ["$4", "$8"]
trips = ["2", "5"]
transfers = ["No", "Yes"]
note = TextContent("Prices and limits as given; no extras added.")`,
  `root = Card([title, chart, note])
title = CardHeader("Tickets per day", "Observed counts for four days")
chart = LineChart(days, [tickets], "linear", "Day", "Tickets")
days = ["Mon", "Tue", "Wed", "Thu"]
tickets = Series("Tickets", [0, 4, 3, 8])
note = TextContent("Exact values; Monday is zero.")`,
  `root = Card([title, overview, note])
title = CardHeader("Weekly pulse", "Three headline numbers")
overview = OverviewCardBlock([users, orders, uptime], "grid", true)
users = OverviewCardItem("users", usersTop, usersMetric)
usersTop = IconText(usersIcon, "info", "m", "Active users", "This week", false, "vertical")
usersIcon = Icon("users", "people")
usersMetric = MetricIndicatorInline("1,204", "observed this week")
orders = OverviewCardItem("orders", ordersTop, ordersMetric)
ordersTop = IconText(ordersIcon, "success", "m", "Orders", "This week", false, "vertical")
ordersIcon = Icon("shopping-cart", "commerce")
ordersMetric = MetricIndicatorInline("284", "all shipped")
uptime = OverviewCardItem("uptime", uptimeTop, uptimeMetric)
uptimeTop = IconText(uptimeIcon, "neutral", "m", "Uptime", "Last 30 days", false, "vertical")
uptimeIcon = Icon("activity", "monitoring")
uptimeMetric = MetricIndicatorInline("99.5%", "observed")
note = TextContent("All values as given; no trends or history invented.")`,
  `root = Card([title, steps])
title = CardHeader("Duplicate a file", "Three steps")
steps = Steps([s1, s2, s3])
s1 = StepsItem("Copy the file", "Run cp draft.txt draft-copy.txt")
s2 = StepsItem("Check the copy", "Compare both files and confirm they match")
s3 = StepsItem("Rename the copy", "Run mv draft-copy.txt final.txt")`,
];

export function keptRules(all) {
  for (const rule of DROPPED_RULES) {
    if (!all.includes(rule)) throw new Error("openuiChatAdditionalRules changed: dropped rule not found verbatim: " + rule);
  }
  for (const rule of IMAGE_RULES) {
    if (!all.includes(rule)) throw new Error("openuiChatAdditionalRules changed: image rule not found verbatim: " + rule);
  }
  if (all.length !== SOURCE_RULE_COUNT) {
    throw new Error(`openuiChatAdditionalRules changed: expected ${SOURCE_RULE_COUNT} rules, found ${all.length}; review the rules and update DROPPED_RULES`);
  }
  return all.filter((r) => !DROPPED_RULES.includes(r));
}

export function generate() {
  for (const rule of ANTARES_RULES) {
    if (openuiChatPromptOptions.additionalRules.includes(rule)) {
      throw new Error("our rule duplicates a library rule: " + rule);
    }
  }
  const text = library.prompt({
    preamble,
    examples,
    additionalRules: [...keptRules(openuiChatPromptOptions.additionalRules), ...ANTARES_RULES],
    tools: queryTools,
    toolCalls: true,
    bindings: false,
    builtinFunctions: false,
  });
  return omitUnsafeLibraryText(text).trim() + "\n";
}
export const target = path.join(here, "..", "..", "internal", "chat", "openui_prompt.txt");

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const text = generate();
  if (args.includes("--print")) process.stdout.write(text);
  else fs.writeFileSync(target, text);
}
