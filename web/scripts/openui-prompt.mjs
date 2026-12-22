#!/usr/bin/env node
// The model's Visualize instruction is OpenUI's own chat prompt, generated from the pinned @openuidev/react-ui chat
// library (native OpenUI): its complete component signatures and rules, with the library's short variant available
// as "short" (the component menu minus forms/inputs where the compact layout asks for it) and our own truthfulness,
// live-data and short answer rules added. Written to internal/chat/openui_prompt.txt, embedded by the Go server;
// web/src/openui/prompt.test.ts fails when the file is not what this generates.
//
//   node web/scripts/openui-prompt.mjs            write the full prompt
//   node web/scripts/openui-prompt.mjs --print    print it
//   node web/scripts/openui-prompt.mjs --print short
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "..", "package.json"));
const { openuiChatLibrary, openuiChatPromptOptions } = require("@openuidev/react-ui/genui-lib");

// Images are allowed in both variants; the reply gate checks their address and the reader may load them.
export const REMOVED_COMPONENTS = [];
export const library = openuiChatLibrary;

// The short variant drops forms, inputs and card types that need their own rich layouts, like gen.mjs does.
const SHORT_DROP =
  /^(EditableTable.*|Slider.*|DatePicker|SwitchGroup|SwitchItem|RadioGroup|RadioItem|CheckBox.*|Select.*|OptionCard.*|Chip.*|IconButton.*|Carousel|RadarChart|RadialChart|Scatter.*|Point|SingleStacked.*|Form.*|Input|TextArea|Label|VisualCard.*|CompositeCard.*|ContextCard.*|SnippetCard.*)$/;
export const droppedComponents = Object.keys(library.components).filter((n) => SHORT_DROP.test(n));
export const shortLibrary = library.extend({ components: { remove: droppedComponents } });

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
// its Mutation and tool-workflow sections, state-specific examples, the old 30s refresh example, and a tool line
// recommending realistic mock data. Omit those whole generated sections/lines/fenced blocks, never rewrite prose.
export const OMITTED_SECTIONS = ["## Mutation — Write Operations", "## Data Workflow"];
const OMITTED_REFRESH = "Fourth arg (optional): refresh interval in seconds (e.g. 30";
const UNSAFE_LINE = /mutation|plausible|realistic|picsum\.photos|Fourth arg \(optional\): refresh interval in seconds \(e\.g\. 30/i;

function omitUnsafeLibraryText(prompt) {
  for (const heading of OMITTED_SECTIONS) {
    if (!prompt.includes("\n" + heading + "\n")) {
      throw new Error("openuiChatPromptOptions changed: expected library section not found: " + heading);
    }
  }
  if (!prompt.includes(OMITTED_REFRESH)) {
    throw new Error("openuiChatPromptOptions changed: expected old refresh example not found");
  }
  if (!/\brealistic\b/i.test(prompt)) {
    throw new Error("openuiChatPromptOptions changed: expected tool mock-data rule not found");
  }
  const lines = prompt.split("\n");
  const kept = [];
  let skipping = false;
  let fence = null;
  let block = [];
  const bad = (s) => UNSAFE_LINE.test(s);
  for (const line of lines) {
    if (/^## /.test(line)) {
      skipping = OMITTED_SECTIONS.includes(line);
      if (skipping) continue;
    } else if (skipping) continue;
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

// Our own short rules: only what the gate, truthfulness and house style require. No component menu; the signatures above are OpenUI's.
export const ANTARES_RULES = [
  "Use only facts given in the conversation or returned by a tool; never invent values, sources, progress, dates or statuses, and say plainly when a value is missing or unavailable.",
  "A short answer or quick status stays plain Markdown and stays short; use OpenUI when the content is clearer with structure: facts, comparison, categories, trend, headline figures, steps, options, alternatives or sources. Use variety only where it fits the content.",
  "An OpenUI reply is only the program: start directly with root = Card(...), no code fence and no text before or after it, and include every statement.",
  "Use FollowUpBlock only when the reader must choose between alternatives; never add routine suggestions, and never promise to send, schedule or run anything.",
  "An image address may come only from the user or a tool result.",
  'Delivering generated media: when a tool generated an image, voice reply or video, always put its file in the reply as MEDIA:<the exact path the tool returned> inside a TextContent string, for example TextContent("MEDIA:/path/from/the/tool.png"). That path is a real file, not a fabricated URL: never leave it out.',
  "Links in text must be absolute https:// addresses.",
  "Every name you list in a children or items array must have its own line defining that exact name (if you list s5t, write s5t = ...); before you finish, check that each listed name is defined and each defined name is listed.",
  "Write name = only at the start of a line, never inside brackets or arguments: list a part by its name alone ([intro, t1]) or write the component inline without a name ([TextContent(\"...\")]).",
  'Write amounts in Table cells, EntityList rows and metrics as text the reader would write, with currency and digit grouping ("Rp 300.000", "US$12"); give MetricIndicatorInline a trend only for a real percentage change.',
  "IconText's first argument is an Icon(...), not a string.",
  'BarChart variant is "grouped" or "stacked"; "linear" is for lines.',
  'Text needs variant and value: Text("text", "...").',
  "Table takes the Col items directly: Table([col1, col2]).",
  "Comparing the same facts for 2 or more things is a Table.",
  "Put code in CodeBlock when it is inside a card.",
  "Use Query only when the user wants current data and gave, or a tool returned, a public JSON address whose shape is known; otherwise write the known values.",
  "Never invent an address.",
  'public_json is the only Query tool: Query("public_json", {url: "<literal https address>"}, defaults, refreshSeconds); defaults match the known shape, and optional refreshSeconds is 60 or more.',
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

export function keptRules(all, short = false) {
  for (const rule of DROPPED_RULES) {
    if (!all.includes(rule)) throw new Error("openuiChatAdditionalRules changed: dropped rule not found verbatim: " + rule);
  }
  for (const rule of IMAGE_RULES) {
    if (!all.includes(rule)) throw new Error("openuiChatAdditionalRules changed: image rule not found verbatim: " + rule);
  }
  if (all.length !== SOURCE_RULE_COUNT) {
    throw new Error(`openuiChatAdditionalRules changed: expected ${SOURCE_RULE_COUNT} rules, found ${all.length}; review the rules and update DROPPED_RULES`);
  }
  let kept = all.filter((r) => !DROPPED_RULES.includes(r));
  if (short) {
    const names = new RegExp("\\b(" + droppedComponents.join("|") + "|forms?|inputs)\\b", "i");
    // Keep the three image safety rules even when they name a dropped card type like ContextCardItem.
    kept = kept.filter((r) => IMAGE_RULES.includes(r) || !names.test(r));
  }
  return kept;
}

export function generate(variant = "full") {
  if (variant !== "full" && variant !== "short") throw new Error("unknown prompt variant: " + variant);
  for (const rule of ANTARES_RULES) {
    if (openuiChatPromptOptions.additionalRules.includes(rule)) {
      throw new Error("our rule duplicates a library rule: " + rule);
    }
  }
  const text = (variant === "short" ? shortLibrary : library).prompt({
    preamble,
    examples,
    additionalRules: [...keptRules(openuiChatPromptOptions.additionalRules, variant === "short"), ...ANTARES_RULES],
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
  const variant = args.includes("short") || args.includes("--short") ? "short" : args.includes("--variant") ? args[args.indexOf("--variant") + 1] : "full";
  const text = generate(variant);
  if (args.includes("--print")) process.stdout.write(text);
  else if (variant === "short") {
    console.error("use --print short: openui_prompt.txt is the full variant");
    process.exitCode = 1;
  } else fs.writeFileSync(target, text);
}
