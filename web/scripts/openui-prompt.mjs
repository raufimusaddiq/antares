#!/usr/bin/env node
// The model's Visualize instruction is OpenUI's own chat prompt, generated from the pinned @openuidev/react-ui chat
// library (native OpenUI): its complete component signatures and rules, with the components our safety gate blocks
// anyway (images) removed and our own short answer rules added. Written to internal/chat/openui_prompt.txt, embedded by
// the Go server; web/src/openui/prompt.test.ts fails when the file is not what this generates.
//
//   node web/scripts/openui-prompt.mjs            write the file
//   node web/scripts/openui-prompt.mjs --print    print it
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "..", "package.json"));
const { openuiChatLibrary, openuiChatPromptOptions } = require("@openuidev/react-ui/genui-lib");

// Components that only show images (the gate refuses every image field), so they cannot be used in a reply.
export const REMOVED_COMPONENTS = ["Image", "ImageBlock", "ImageGallery", "ImageText", "ImageTextLarge"];
export const library = openuiChatLibrary.extend({ components: { remove: REMOVED_COMPONENTS } });

// Library rules we deliberately drop: fabricated data, mandatory suggestions/actions/a chart, and blocked images.
// Checked by exact text below so an upstream wording change fails generation instead of silently leaking back in.
export const DROPPED_RULES = [
  "When asked about data, generate realistic/plausible data",
  "Use FollowUpBlock at the END of a Card to suggest what the user can do or ask next.",
  "Use ListBlock when presenting a set of options or steps; give each ListItem an action (5th argument) to make it clickable — without one the item is plain text.",
  "Every image slot (Image, ImageBlock, ImageGallery, VisualCardItem/ContextCardItem bgImageSrc, ImageText, ImageTextLarge, ListItem image) requires a REAL URL from a tool result, the conversation, or the user — NEVER invent, guess, or template a URL.",
  "If no image URL is in context, compose without image components — icons, gray ContextCardItems, and charts still make rich layouts.",
  "Argument-order trap: Image takes alt FIRST, while ImageBlock, ImageText, and ImageTextLarge take src FIRST — alt text in a src slot ships a broken image.",
  "Text, BoldText, IconText, ImageText, ImageTextLarge and MetricIndicator* are inline building blocks used INSIDE card items — do not place them directly in the root Card.",
  'ListBlock variant "number" is for ordered sequences and rankings, "image" for products/profiles with a real image; Steps is for ordered sequential processes only.',
  "Quantitative asks get a chart (plus KPI cards where useful) in the FIRST response — do not answer numbers with prose or a table alone.",
];
const SOURCE_RULE_COUNT = 40;

export const preamble =
  "You are an AI assistant. Reply in plain Markdown when that is clearest, or with a complete OpenUI program when a visual makes the answer clearer. " +
  "An OpenUI reply is one complete openui-lang program starting with root = Card(...); surrounding Markdown is shown as chat text.";

// Our own short rules: only what the gate, truthfulness and house style require. No component menu; the signatures above are OpenUI's.
export const ANTARES_RULES = [
  "Use only facts given in the conversation or returned by a tool; never invent values, sources, progress, dates or statuses, and say plainly when a value is missing or unavailable.",
  "A short answer or quick status stays plain Markdown and stays short; use OpenUI when the content is clearer with structure: facts, comparison, categories, trend, headline figures, steps, options, alternatives or sources. Use variety only where it fits the content.",
  "When you use OpenUI, wrap the complete program in one ```openui-lang fence and always include every statement from root = Card(...) downward; never output only changed or new statements.",
  "Cite claims in TextContent as [1], [2] matching that entry's 1-based position in the Card's sources; never cite a source that is not listed.",
  "Use FollowUpBlock only when the reader must choose between alternatives; never add routine suggestions, and never promise to send, schedule or run anything.",
  "Never show images: use no image component or image field, leave every image field empty, and write no Markdown images (![...](...)).",
  'Delivering generated media: when a tool generated an image, voice reply or video, always put its file in the reply as MEDIA:<the exact path the tool returned> inside a TextContent string, for example TextContent("MEDIA:/path/from/the/tool.png"). That path is a real file, not a fabricated URL: never leave it out.',
  "Links in text must be absolute https:// addresses.",
  "Every name you list in a children or items array must have its own line defining that exact name (if you list s5t, write s5t = ...); before you finish, check that each listed name is defined and each defined name is listed.",
  "Write name = only at the start of a line, never inside brackets or arguments: list a part by its name alone ([intro, t1]) or write the component inline without a name ([TextContent(\"...\")]).",
  'Write amounts in Table cells, EntityList rows and metrics as text the reader would write, with currency and digit grouping ("Rp 300.000", "US$12"); give MetricIndicatorInline a trend only for a real percentage change.',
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
  `root = Card([title, steps])
title = CardHeader("Duplicate a file", "Three steps")
steps = Steps([s1, s2, s3])
s1 = StepsItem("Copy the file", "Run cp draft.txt draft-copy.txt")
s2 = StepsItem("Check the copy", "Compare both files and confirm they match")
s3 = StepsItem("Rename the copy", "Run mv draft-copy.txt final.txt")`,
];

function keptRules(all) {
  for (const rule of DROPPED_RULES) {
    if (!all.includes(rule)) throw new Error("openuiChatAdditionalRules changed: dropped rule not found verbatim: " + rule);
  }
  if (all.length !== SOURCE_RULE_COUNT) {
    throw new Error(`openuiChatAdditionalRules changed: expected ${SOURCE_RULE_COUNT} rules, found ${all.length}; review the rules and update DROPPED_RULES`);
  }
  return all.filter((r) => !DROPPED_RULES.includes(r));
}

export function generate() {
  const kept = keptRules(openuiChatPromptOptions.additionalRules);
  const prompt = library.prompt({
    preamble,
    examples,
    additionalRules: [...kept, ...ANTARES_RULES],
    inlineMode: true,
    toolCalls: false,
    bindings: false,
    builtinFunctions: false,
  });
  return prompt.trim() + "\n";
}
export const target = path.join(here, "..", "..", "internal", "chat", "openui_prompt.txt");

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = generate();
  if (process.argv.includes("--print")) process.stdout.write(text);
  else fs.writeFileSync(target, text);
}
