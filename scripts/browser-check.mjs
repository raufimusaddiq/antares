#!/usr/bin/env node
// Real-browser check of the chat UI: phone and desktop layout, the starting card, image attach and send,
// and review screenshots (ONLY=shots).
//
// The browser talks to a small in-script server that serves the built bundle
// (internal/webui/dist) with the same CSP as the Go server and mocks /api with
// the documented contract. It exercises the UI, not the Go backend (which
// internal/chat tests and the Phase 1 gate cover). No Nouride, no credentials.
//
//   cd web && npm ci && npm run build && cd ..
//   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core node scripts/browser-check.mjs [--out DIR]
//   (CHROME=/path/to/chromium selects the browser; ONLY=mobile-layout|desktop-layout|starting-card|images|blog-public|blog-list|blog-editor|shots|phone-shots|share-image|share-menu|story-card|share-preview|blog-discovery|admin-posts|admin-models|admin-a11y|writing-rules|editor-toolbar|ai-editor)
//
// playwright-core and a Chromium are deliberately not dependencies of web/.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { measure, verdicts, CURRENT, pointerCheck } from "../web/scripts/mobile-layout.mjs";
import { unexpectedMessages } from "../web/scripts/known-csp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = process.env.DIST ? path.resolve(process.env.DIST) : path.join(here, "..", "internal", "webui", "dist");
const outDir = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : fs.mkdtempSync("/tmp/antares-browser-");
fs.mkdirSync(outDir, { recursive: true });
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");

// ---- the mock backend ---------------------------------------------------------------

// The Go server's own policy, read from its source so this check cannot drift from it.
const serverGo = fs.readFileSync(path.join(here, "..", "internal", "server", "server.go"), "utf8");
const styleHash = /const openUIStyleHash = "([^"]+)"/.exec(serverGo)[1];
const beaconScript = /cloudflareBeaconScript\s*=\s*"([^"]+)"/.exec(serverGo)[1];
const beaconConnect = /cloudflareBeaconConnect\s*=\s*"([^"]+)"/.exec(serverGo)[1];
const CSP = /h\.Set\("Content-Security-Policy", (.*)\)\n/.exec(serverGo)[1].replace('"+openUIStyleHash+"', styleHash).replace('"+cloudflareBeaconScript+"', beaconScript).replace('"+cloudflareBeaconConnect+"', beaconConnect).slice(1, -1);
const TURNS = 500;
const PAGE = 50;
const PLAIN = "a".repeat(32);
const RICH = "b".repeat(32);

const BLOG_ID = "e".repeat(32);
const BLOG_SHARE_ID = "5".repeat(32); // a draft of ordinary content, for the Share preview
const BLOG_EMPTY_ID = "f".repeat(32);
const BLOG_LONG_ID = "9".repeat(32); // a post too long for a check to read
const BLOG_REVIEW_ID = "8".repeat(32); // a post whose check is ready: Review before publishing
const BLOG_CHECKING_ID = "7".repeat(32); // a post whose check is running
const eid = (n) => String(n).repeat(32);
function readyCheck() {
  return { ...runningCheck(), state: "ready", progress: { ...runningCheck().progress, stage: "writing" }, edits: state.ai.edits };
}
// The progress is the server's: its own clock, the step and the last sign of life (specs/006-ai-editor-blog). state.progress picks what the mock reports.
function runningCheck() {
  const now = Date.now();
  if (!state.progressAnchor) state.progressAnchor = now; // the run's times stay put while the real clock moves on, as they do on the server
  const at = state.progressAnchor, ago = (ms) => new Date(at - ms).toISOString();
  const pr = state.progress ?? { stage: "searching", lookups: 3, quietMs: 4000 };
  return { id: "d".repeat(32), state: "running", reason: "", notes: [], notices: [], blocks: [], progress: { stage: pr.stage, stageSince: ago(20000), lastEventAt: ago(pr.quietMs), lookups: pr.lookups, startedAt: ago(72000), now: new Date(now).toISOString() } };
}
const reviewSource = (host) => ({ url: `https://${host}/data`, title: `About ${host} with a title long enough to wrap on a phone`, retrievedAt: "2026-11-08T10:00:00Z", verified: false });
const REVIEW_CHECK = {
  id: "c".repeat(32), state: "ready", reason: "", notices: [],
  edits: [{ id: "a".repeat(32), kind: "replace", part: 0, anchor: "A", original: "sounds cheap", proposed: "looks cheap", reason: "Shorter.", decision: "open" }, { id: "b".repeat(32), kind: "insert", part: 0, anchor: "A", original: "", proposed: "A small server is enough for one person, but it still needs power, cooling and a spare disk.", reason: "Builds on your points.", decision: "open" }],
  notes: [{ kind: "clarity", text: "The second paragraph buries the question; consider leading with it.", afterNode: 0 }, { kind: "unsourced", text: "A claim with no public source. No figure was added.", afterNode: 1 }, { kind: "style", text: "Hype wording in the opening: revolutionary, seamless, ultimate.", afterNode: 0 }],
  blocks: ["one", "two"].map((n, i) => ({ id: String(i + 1).repeat(32), kind: "summary", afterNode: i, markup: 'root = Card([t])\nt = TextContent("Block ' + n + ' as drawn")', fallback: "plain", decision: "proposed", needsAck: true, sources: [reviewSource(`${n}.example.org`)] })),
};
const BLOG_LIMITS = { checkBytes: 122880, docBytes: 524288, imagesPerPost: 30, imageBytes: 5242880, imageBytesTotal: 209715200, blocksPerCheck: 10, sourcesPerBlock: 10, checksPer24h: 30 };
const text = (t, marks) => ({ type: "text", text: t, ...(marks ? { marks } : {}) });
const BLOG_DOC = {
  type: "doc",
  content: [
    { type: "heading", attrs: { level: 2 }, content: [text("A heading that is long enough to wrap onto a second line on a phone")] },
    { type: "paragraph", content: [text("Words ".repeat(40)), text("https://example.org/a/very/long/path/" + "x".repeat(140), [{ type: "link", attrs: { href: "https://example.org/x" } }])] },
    { type: "bulletList", content: [1, 2].map((n) => ({ type: "listItem", content: [{ type: "paragraph", content: [text("Item " + n + " with some words")] }] })) },
    { type: "blockquote", content: [{ type: "paragraph", content: [text("A quotation. ".repeat(12))] }] },
    { type: "codeBlock", content: [text("const long = " + "y".repeat(220))] },
  ],
};
// Accepted blocks as readers get them: a table with its source, a section that opens and closes, and one the reader must not be
// able to run (a button with an action), which has to fall back to its plain text.
const BLOG_BLOCKS = [
  { anchor: 1, markup: 'root = Card([tbl], [{url: "https://example.org/data", title: "The data", sourceName: "example.org"}])\ntbl = Table([Col("City", ["Jakarta", "Bandung"]), Col("People", [11000000, 2500000], "number")])', fallback: "City / People: Jakarta 11,000,000; Bandung 2,500,000.", sources: [{ url: "https://example.org/data", title: "The data", retrievedAt: "2026-11-08", verified: false }] },
  { anchor: 2, markup: 'root = Card([acc])\nacc = Accordion([i1])\ni1 = AccordionItem("more", "More detail", [t1])\nt1 = TextContent("Detail a reader can open and close.")', fallback: "More detail: Detail a reader can open and close.", sources: [] },
  { anchor: 4, markup: 'root = Card([c])\nc = BarChart(["Seats", "Server", "Container"], [Series("Monthly cost", [85, 10, 24])])', fallback: "Monthly cost: seats 85, server 10, container 24.", sources: [] },
  { anchor: 3, markup: 'root = Card([b])\nb = Buttons([Button("Go", @OpenUrl("https://example.org/"))])', fallback: "This block could not be run; its plain text is shown instead.", sources: [] },
];
const SHARE_POST = {
  title: "Self-hosting an assistant: what it really costs", summary: "A small team asked whether running its own assistant beats paying per seat. Here is what we found.",
  coverUrl: "", authorName: "Maya R.", publishedAt: "2026-11-08T01:00:00Z", blocks: [],
  doc: { type: "doc", content: [
    { type: "paragraph", content: [text("Most teams start by comparing sticker prices. That misses the two costs that decide the answer.")] },
    { type: "heading", attrs: { level: 2 }, content: [text("The three options")] },
    { type: "paragraph", content: [text("Hosted seats are predictable but scale with headcount. A single small server is cheap until someone has to patch it.")] },
    { type: "heading", attrs: { level: 2 }, content: [text("What drives the difference")] },
    { type: "paragraph", content: [text("Seats scale with headcount. A server scales with how careful you are.")] },
  ] },
};
const para = (t) => ({ type: "paragraph", content: [text(t)] });
const head = (t) => ({ type: "heading", attrs: { level: 2 }, content: [text(t)] });
const storyPost = (o) => ({ title: "Self-hosting an assistant: what it really costs", summary: "A small team asked whether running its own assistant beats paying per seat. Here is what we found, with the numbers and where they come from.", coverUrl: "", authorName: "Maya R.", publishedAt: "2026-11-08T01:00:00Z", blocks: [], doc: { type: "doc", content: [para("Most teams start by comparing sticker prices."), head("The three options"), para("Hosted seats scale with headcount."), head("What drives the difference"), para("A server scales with how careful you are.")] }, ...o });
const STORY_SAMPLES = {
  "story-ordinary": () => storyPost({ coverUrl: "/api/public/blog/posts/story-ordinary/assets/cover" }),
  "story-nocover": () => storyPost({}),
  "story-nosummary": () => storyPost({ summary: "" }),
  "story-noheadings": () => storyPost({ doc: { type: "doc", content: [para("Only paragraphs here."), para("Nothing that is a heading.")] } }),
  "story-twelve": () => storyPost({ coverUrl: "/api/public/blog/posts/story-twelve/assets/cover", doc: { type: "doc", content: Array.from({ length: 12 }, (_, i) => head(`Section number ${i + 1} of the post with a heading`)) } }),
  "story-huge": () => storyPost({ coverUrl: "/api/public/blog/posts/story-huge/assets/cover", summary: "A very long summary. ".repeat(200), doc: { type: "doc", content: [para("word ".repeat(20000)), head("One"), head("Two"), head("Three"), head("Four")] } }),
  "story-longtitle": () => storyPost({ coverUrl: "/api/public/blog/posts/story-longtitle/assets/cover", title: "Self-hosting an assistant for a small team: what it really costs once you count the hours, the tokens and the patching nobody planned for" }),
  "story-rtl": () => storyPost({ coverUrl: "/api/public/blog/posts/story-rtl/assets/cover", title: "\u0627\u0633\u062a\u0636\u0627\u0641\u0629 \u0645\u0633\u0627\u0639\u062f \u0628\u0646\u0641\u0633\u0643: \u0643\u0645 \u062a\u0643\u0644\u0641 \u0641\u0639\u0644\u0627\u064b", summary: "\u0633\u0623\u0644\u0646\u0627 \u0641\u0631\u064a\u0642\u0627\u064b \u0635\u063a\u064a\u0631\u0627\u064b \u0647\u0644 \u064a\u063a\u0646\u064a \u062a\u0634\u063a\u064a\u0644 \u0645\u0633\u0627\u0639\u062f\u0647 \u0627\u0644\u062e\u0627\u0635 \u0639\u0646 \u0627\u0644\u062f\u0641\u0639 \u0644\u0643\u0644 \u0645\u0642\u0639\u062f.", doc: { type: "doc", content: [head("\u0627\u0644\u062e\u064a\u0627\u0631\u0627\u062a \u0627\u0644\u062b\u0644\u0627\u062b\u0629"), head("\u0645\u0627 \u0627\u0644\u0630\u064a \u064a\u062d\u062f\u062f \u0627\u0644\u0641\u0631\u0642")] } }),
  "story-emoji": () => storyPost({ title: "Self-hosting an assistant \ud83d\ude80: what it really costs \ud83d\udcb8" }),
};
const blogPost = () => ({ id: BLOG_ID, title: "A long title that has to wrap on a phone without pushing the page sideways", summary: "A summary", slug: "first-post", coverUrl: "", status: "draft", latestVersion: 3, publishedVersion: 0, doc: BLOG_DOC, check: null, updatedAt: "2026-11-09T01:00:00Z" });

const TABLE = 'root = Card([hdr, txt, tbl, chart, btns])\nhdr = CardHeader("Compare", "Three plans side by side")\ntxt = TextContent("**A** is cheapest; **C** has the most storage.")\ntbl = Table([Col("Plan", ["A", "B", "C"]), Col("Cost ($)", [1, 2, 3])])\nchart = BarChart(["A", "B", "C"], [Series("Cost", [1, 2, 3])])\nbtns = Buttons([Button("Tell me more", @ToAssistant("Tell me more about plan A"))])';
const HOSTILE = 'root = Card([btn])\nbtn = Buttons([Button("go", @OpenUrl("javascript:alert(1)"))])';

function transcript(rich) {
  const m = [];
  for (let i = 0; i < TURNS; i++) {
    const paras = 1 + ((i * 7) % 9); // 1..9 paragraphs: heights differ a lot between turns
    let body = Array.from({ length: paras }, (_, p) => `Paragraph ${p + 1} of answer ${i}. ` + "Words ".repeat(12 + ((i + p) % 20))).join("\n\n");
    if (rich && i === TURNS - 2) body += "\n\n```openui\n" + HOSTILE + "\n```";
    if (rich && i === TURNS - 1) body += "\n\n```openui\n" + TABLE + "\n```";
    // #173: Markdown mixed around the OpenUI fence, with a very long code line and a wide table, so the phone layouts
    // prove neither pushes the page sideways (they scroll inside their own box).
    if (rich && i === TURNS - 1) body += "\n\n```sh\n" + "echo " + "very-long-argument-".repeat(40) + "\n```\n\n| " + Array.from({ length: 12 }, (_, k) => `column ${k}`).join(" | ") + " |\n|" + "---|".repeat(12) + "\n| " + Array.from({ length: 12 }, (_, k) => `value ${k} ${"w".repeat(14)}`).join(" | ") + " |\n\nAfter the table.";
    m.push({ seq: 2 * i, role: "user", text: `question ${i}` }, { seq: 2 * i + 1, role: "assistant", text: `answer ${i}\n\n${body}` });
  }
  return m;
}
const DATA = { [PLAIN]: transcript(false), [RICH]: transcript(true) };
const b64 = (s) => Buffer.from(s).toString("base64url");
const CUSTOM_TABLE_ANSWER = "Here is the monthly cost table.\n\n| model | `estimated_monthly_cost_idr` | monthly_usd | requests | tokens |\n|---|---:|---:|---:|---:|\n| alpha | Rp 154.000 | 9.5 | 1.200 | 40.000 |\n| beta | Rp 95.000 | 5.9 | 800 | 25.000 |";
const CUSTOM_TABLE_TURNS = [
  { seq: 0, role: "user", text: "Show the monthly cost table" },
  { seq: 1, role: "assistant", text: CUSTOM_TABLE_ANSWER },
];
const KENARI_USAGE = {
  state: "OK", source: "kenari.id: GET /v1/account/balance, /v1/account/quota, /v1/usage", scope: "shared-account", fetchedAt: "2026-10-25T10:00:00Z", stale: false,
  balance: { state: "OK", data: { balanceMicroIdr: 25000000000, reservedMicroIdr: 1500000, availableMicroIdr: 24998500000, currency: "IDR" } },
  quota: { state: "OK", data: { alertPct: 80, coupon: null, plan: { name: "Indie", windows: [{ key: "week", budgetRp: 75000, usedRp: 12000, remainingRp: 63000, usedFrac: 0.16, resetsAt: "2026-10-30T07:12:00Z" }] } } },
  usage: { state: "OK", data: { start: 1788300000, end: 1790892000, rows: [{ model: "gemini-3-1-flash", billingKind: "payg", requests: 120, promptTokens: 480000, completionTokens: 96000, cachedPromptTokens: 0, cacheWritePromptTokens: 0, costMicroIdr: 15400000, catalogMicroIdr: 15400000 }], total: { requests: 120, promptTokens: 480000, completionTokens: 96000, cachedPromptTokens: 0, cacheWritePromptTokens: 0, costMicroIdr: 15400000, catalogMicroIdr: 15400000 } } },
};

const state = { ouImages: [], ouQueries: [], manyPosts: false, visitor: false, meState: "ACTIVE", noWriting: false, log: [], delayMs: 15, models: false, admin: false, email: "reader@example.test", budgetReached: false, emptyList: false, hold: false, assets: new Map(), deleted: [], sent: [], failNextUpload: false, runs: new Map(), blogCheck: false, takedown: false, notices: [], posts: null, models: null, ai: null, progress: null, progressAnchor: null, entryPost: false, entryLong: false, entryDelayMs: 0, jobsTab: false, logoutFail: false, logoutDelayMs: 0, logoutStarted: false, notifications: false, templates: [], longModel: false, manyChats: false, customTable: false, held: [] };
// A slow runner answers later than a fast one. MOCK_DELAY_MS adds that latency to the image endpoints of the mock (upload, delete, send) so
// the ordering a slow CI runner produces can be reproduced on demand. Unset (the default) the mock answers at once.
const MOCK_DELAY = Number(process.env.MOCK_DELAY_MS || 0);
const later = (ms, fn) => (ms > 0 ? void setTimeout(fn, ms) : fn());
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const hex32 = () => Array.from({ length: 32 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const OU_GALLERY = JSON.parse(gunzipSync(fs.readFileSync(path.join(here, "..", "web", "src", "openui", "gallery.fixture.json.gz"))).toString("utf8"));
const OU_ID = (n) => ("9" + n.toString(16) + "a".repeat(30));
const OU_GROUP_IDS = [0, 1, 2, 3, 4].map(OU_ID);
const OU_INTERACT_ID = OU_ID(5);
const OU_STREAM_REF_ID = OU_ID(6);
const OU_STREAM_ID = OU_ID(7);
const OU_FAIL_ID = OU_ID(8);
const OU_TRUSTED = [
  "https://cdn.example.org/trusted.png", "https://cdn.example.org/inline.png",
  "https://api.example.org/status.json", "https://api.example.org/data.json",
  "https://fail.example.org/broken.png", "https://fail.example.org/query.json",
  "https://api.example.org/empty.json",
];
const ouUrlsIn = (program) => [...program.matchAll(/https:\/\/[^\s"'\`),\]]+/g)].map((m) => m[0]);
const OU_ADDRESS_LIST = [...new Set([...OU_GALLERY.flatMap((c) => ouUrlsIn(c.program)), ...OU_TRUSTED])];
const OU_EXTRA = [
  { component: "Image", kind: "trusted", program: 'root = Card([i])\ni = Image("Trusted picture", "https://cdn.example.org/trusted.png")', expectText: ["Trusted picture"], expectValues: [], safe: true, mode: "image", url: "https://cdn.example.org/trusted.png" },
  { component: "Image", kind: "untrusted-gate", program: 'root = Card([i])\ni = Image("Secret picture", "https://untrusted.example.org/secret.png")', expectText: [], expectValues: [], safe: true, mode: "gate", url: "https://untrusted.example.org/secret.png" },
  { component: "Image", kind: "markdown", program: 'root = Card([t])\nt = TextContent("See ![Inline diagram](https://cdn.example.org/inline.png)")', expectText: ["See", "Inline diagram"], expectValues: [], safe: true, mode: "markdown-image", url: "https://cdn.example.org/inline.png" },
  { component: "Query", kind: "trusted", program: 'root = Card([t])\nq = Query("public_json", {url: "https://api.example.org/data.json"}, {title: "Default title"})\nt = TextContent(q.title)', expectText: ["Live data title"], expectValues: [], safe: true, mode: "query", url: "https://api.example.org/data.json" },
  { component: "Query", kind: "untrusted-gate", program: 'root = Card([t])\nq = Query("public_json", {url: "https://untrusted-query.example.org/data.json"}, {title: "Default title"})\nt = TextContent("Untrusted query: " + q.title)', expectText: ["—"], expectValues: [], safe: true, mode: "query-gate", url: "https://untrusted-query.example.org/data.json" },
];
const OU_GROUPS = OU_GROUP_IDS.map((id) => ({ id, cases: [] }));
OU_GALLERY.forEach((c, i) => OU_GROUPS[Math.min(4, Math.floor(i / 49))].cases.push({ ...c, seq: OU_GROUPS[Math.min(4, Math.floor(i / 49))].cases.length + 1 }));
OU_EXTRA.forEach((c) => OU_GROUPS[4].cases.push({ ...c, seq: OU_GROUPS[4].cases.length + 1 }));
for (const g of OU_GROUPS) {
  DATA[g.id] = [
    { seq: 0, role: "user", text: "Reference addresses: " + OU_ADDRESS_LIST.join(" ") },
    ...g.cases.map((c) => ({ seq: c.seq, role: "assistant", text: c.program })),
  ];
}
const OU_STREAM_INDICES = [0, 6, 9, 12, 28, 34, 19, 25, 38, 42, 58, 70, 104, 135, 117, 121, 113, 125, 129, 78, 100, 109, 147, 167, 155];

// Expected geometry of a gallery chart program, used to check the SVG drawing itself.
function ouSplitArgs(src) {
  const out = [];
  let depth = 0, start = 0, q = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) { out.push(src.slice(start, i).trim()); start = i + 1; }
  }
  const last = src.slice(start).trim();
  if (last) out.push(last);
  return out;
}
function ouChartSpec(c) {
  if (!/^(BarChart|LineChart|AreaChart|HorizontalBarChart|RadarChart|PieChart|RadialChart|SingleStackedBarChart|ScatterChart)$/.test(c.component)) return null;
  const stmts = {};
  for (const line of c.program.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*([\s\S]*)$/.exec(line);
    if (m) stmts[m[1]] = m[2].trim();
  }
  const rhs = (x) => {
    let t = String(x).trim();
    for (let i = 0; i < 4; i++) {
      if (/^[A-Za-z_]\w*$/.test(t) && stmts[t]) t = stmts[t].trim();
      else break;
    }
    return t;
  };
  const arr = (x) => {
    const t = rhs(x);
    if (!t.startsWith("[")) return null;
    try { return JSON.parse(t); } catch { return null; }
  };
  const call = (name) => {
    const t = stmts[name];
    if (!t) return null;
    const m = /^([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/.exec(t);
    if (!m) return null;
    return { name: m[1], args: ouSplitArgs(m[2]) };
  };
  const items = (x) => {
    const t = rhs(x);
    if (!t.startsWith("[") || !t.endsWith("]")) return [];
    return ouSplitArgs(t.slice(1, -1)).map((p) => rhs(p));
  };
  const parseSeries = (x) => {
    const parts = items(x);
    return parts.map((p) => {
      const m = /^Series\s*\(([\s\S]*)\)$/.exec(p);
      if (!m) return { name: "", values: [] };
      const a = ouSplitArgs(m[1]);
      let name = String(a[0] ?? "").trim();
      try { name = JSON.parse(name); } catch {}
      let values = [];
      try { values = JSON.parse(rhs(a[1])); } catch {}
      return { name, values };
    });
  };
  // find the chart statement (the one calling c.component)
  let chartName = null;
  for (const [name, t] of Object.entries(stmts)) if (new RegExp("^" + c.component + "\\s*\\(").test(t)) chartName = name;
  if (!chartName) return null;
  const cl = call(chartName);
  if (!cl) return null;
  const labels = arr(cl.args[0]) ?? [];
  if (cl.name === "ScatterChart") {
    const datasets = items(cl.args[0]).map((p) => {
      const m = /^ScatterSeries\s*\(([\s\S]*)\)$/.exec(p);
      if (!m) return { name: "", points: [] };
      const a = ouSplitArgs(m[1]);
      let name = String(a[0] ?? "").trim();
      try { name = JSON.parse(name); } catch {}
      const rawArr = rhs(a[1]);
      const inner = rawArr.startsWith("[") && rawArr.endsWith("]") ? ouSplitArgs(rawArr.slice(1, -1)).map((q) => rhs(q)) : [];
      const pts = inner.map((q) => {
        const pt = /^Point\s*\(([^,]+),\s*([^)]+)\)$/.exec(String(q).trim());
        return pt ? [Number(pt[1]), Number(pt[2])] : [NaN, NaN];
      });
      return { name, points: pts };
    });
    return { component: "ScatterChart", labels: [], series: [], datasets };
  }
  if (["PieChart", "RadialChart", "SingleStackedBarChart"].includes(cl.name)) {
    return { component: cl.name, labels, values: arr(cl.args[1]) ?? [], series: [] };
  }
  if (cl.name === "RadarChart") {
    return { component: "RadarChart", labels, series: parseSeries(cl.args[1]), variant: "line" };
  }
  const variant = cl.args[2] ? JSON.parse(cl.args[2]) : null;
  return { component: cl.name, labels, series: parseSeries(cl.args[1]), variant };
}

const OU_STREAM_PROGRAMS = OU_STREAM_INDICES.map((i) => OU_GALLERY[i].program);
DATA[OU_STREAM_REF_ID] = OU_STREAM_PROGRAMS.flatMap((program, i) => [
  { seq: 2 * i, role: "user", text: "Stream case " + i },
  { seq: 2 * i + 1, role: "assistant", text: program },
]);
DATA[OU_STREAM_ID] = [];
DATA[OU_FAIL_ID] = [
  { seq: 0, role: "user", text: "Failure cases: https://fail.example.org/broken.png https://fail.example.org/query.json" },
  { seq: 1, role: "assistant", text: 'root = Card([i])\ni = Image("Broken picture", "https://fail.example.org/broken.png")' },
  { seq: 2, role: "assistant", text: 'root = Card([t])\nq = Query("public_json", {url: "https://fail.example.org/query.json"}, {title: "Default"})\nt = TextContent("Query failure: " + q.title)' },
];
const OU_INTERACT_PROGRAMS = [
  'root = Card([tabs])\ntabs = Tabs([t1, t2])\nt1 = TabItem("keyboard", "Keyboard", [c1])\nc1 = TextContent("Press Enter to confirm.")\nt2 = TabItem("touch", "Touch", [c2])\nc2 = TextContent("Tap OK to confirm.")',
  'root = Card([acc])\nacc = Accordion([a1, a2, a3])\na1 = AccordionItem("what", "What is a cache?", [c1])\nc1 = TextContent("A cache stores results for faster reuse.")\na2 = AccordionItem("why", "Why use one?", [c2])\nc2 = TextContent("It reduces repeated work.")\na3 = AccordionItem("how", "How does it expire?", [c3])\nc3 = TextContent("Entries expire after a fixed time.")',
  'root = Card([h, sb])\nh = CardHeader("Migration Report", "Two sections")\nsb = SectionBlock([s1, s2], true)\ns1 = SectionItem("summary", "Summary", [t1])\nt1 = TextContent("Everything completed on schedule.")\ns2 = SectionItem("next", "Next Steps", [t2])\nt2 = TextContent("Contact us with questions.")',
  'root = Card([car])\ncar = Carousel([[s1, g1], [s2, g2], [s3, g3], [s4, g4]], "card")\ns1 = TextContent("First slide.")\ng1 = TagBlock(["One"], "sm")\ns2 = TextContent("Second slide.")\ng2 = TagBlock(["Two"], "sm")\ns3 = TextContent("Third slide.")\ng3 = TagBlock(["Three"], "sm")\ns4 = TextContent("Fourth slide.")\ng4 = TagBlock(["Four"], "sm")',
  'root = Card([h, steps])\nh = CardHeader("Duplicate a file", "Three steps")\nsteps = Steps([s1, s2])\ns1 = StepsItem("Copy the file", "Run cp draft.txt draft-copy.txt")\ns2 = StepsItem("Check the copy", "Compare both files and confirm they match")',
  'root = Card([txt, btns, fu])\ntxt = TextContent("Read [the guide](https://example.org/guide).")\nbtns = Buttons([b1, b2], "row")\nb1 = Button("Tell me more", @ToAssistant("Tell me more about plan A"), "primary")\nb2 = Button("Open docs", @OpenUrl("https://example.org/docs"), "secondary")\nfu = FollowUpBlock([f1])\nf1 = FollowUpItem("Show timeline")',
  'root = Card([h, f])\nh = CardHeader("Preferences", "Ten fields in one form")\nf = Form("preferences", btns, [fc1, fc2, fc3, fc4, fc5, fc6, fc7, fc8, fc9, fc10])\nfc1 = FormControl("Name", i1)\ni1 = Input("fullName", "Your full name", "text", { required: true })\nfc2 = FormControl("Email", i2)\ni2 = Input("email", "you@example.org", "email", { required: true, email: true })\nfc3 = FormControl("Notes", ta1)\nta1 = TextArea("notes", "Tell us more", 3)\nfc4 = FormControl("Country", sel1)\nsel1 = Select("country", [si1, si2], "Select a country", { required: true })\nsi1 = SelectItem("id", "Indonesia")\nsi2 = SelectItem("sg", "Singapore")\nfc5 = FormControl("Start Date", dp1)\ndp1 = DatePicker("start", "single", { required: true })\nfc6 = FormControl("Budget", sl1)\nsl1 = Slider("budget", "discrete", 500, 10000, 500, [2500], "Budget (USD)", { required: true })\nfc7 = FormControl("Notifications", cbg1)\ncbg1 = CheckBoxGroup("notifications", [cb1, cb2], { required: true })\ncb1 = CheckBoxItem("Email alerts", "Daily summary by email", "emailAlerts", true)\ncb2 = CheckBoxItem("SMS alerts", "Urgent messages by text", "smsAlerts")\nfc8 = FormControl("Contact Method", rg1)\nrg1 = RadioGroup("contactMethod", [ri1, ri2], "email")\nri1 = RadioItem("Email", "Preferred for detailed replies", "email")\nri2 = RadioItem("Phone", "Call during office hours", "phone")\nfc9 = FormControl("Tools", chips1)\nchips1 = Chips("tools", "multiple", [ci1, ci2, ci3], {}, ["figma"])\nci1 = ChipItem("figma", "Figma", icon1)\nicon1 = Icon("figma", "design")\nci2 = ChipItem("slack", "Slack", icon2)\nicon2 = Icon("message-square", "communication")\nci3 = ChipItem("notion", "Notion")\nfc10 = FormControl("Plan", oc1)\noc1 = OptionCards("plan", "single", [oc2, oc3], { required: true })\noc2 = OptionCard("starter", "Starter", "For small teams", icon3)\nicon3 = Icon("target", "tools")\noc3 = OptionCard("growth", "Growth", "For growing teams", icon4)\nicon4 = Icon("users", "people")\nbtns = Buttons([b1, b2], "row")\nb1 = Button("Save preferences", @ToAssistant("Save preferences"), "primary")\nb2 = Button("Skip", @ToAssistant("Skip"), "secondary")',
  'root = Card([et])\net = EditableTable("roster", [c1, c2], [r1, r2])\nc1 = { type: "text", key: "name", header: "Name" }\nc2 = { type: "select", key: "role", header: "Role", options: [o1, o2] }\no1 = { value: "eng", label: "Engineering" }\no2 = { value: "design", label: "Design" }\nr1 = { id: "1", values: ["Alex Kim", "eng"] }\nr2 = { id: "2", values: ["Jamie Lee", "design"] }',
  'root = Card([i])\ni = Image("Secret picture", "https://untrusted.example.org/secret.png")',
  'root = Card([t])\nq = Query("public_json", {url: "https://untrusted-query.example.org/data.json"}, {summary: "Pending"})\nt = TextContent("Query result: " + q.summary)',
  'root = Card([sw])\nsw = SwitchGroup("preferences", [s1, s2], "card")\ns1 = SwitchItem("Email digest", "Receive a daily summary", "emailDigest", true)\ns2 = SwitchItem("Push alerts", "Notify me about urgent events", "pushAlerts", false)',
];
DATA[OU_INTERACT_ID] = [
  { seq: 0, role: "user", text: "Interactive components" },
  ...OU_INTERACT_PROGRAMS.map((text, i) => ({ seq: i + 1, role: "assistant", text })),
];

const OU_SMALL_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAHgAAABQCAIAAABd+SbeAAAAp0lEQVR42u3ZsQ0AEAAAQYOpbWBTG6jtoVAYwQQahYRc8hNc+6GPqQsFBKBBCzRo0BRAgxboR6FjysfBBQ0aNGjQoPmCBg0aNGjQfEGDBg0aNGiBBg0aNGhzVqBBgxZo0AINGrRAg95Vavss0KBBgwYNGjRo0KBBgwYNGjRo0KBBgwYNGjRo0KBBgwYNGjRo0KBBgwYNGjRo0AINGrRAgxZo0KAF+rkWMi2fUa1ThYoAAAAASUVORK5CYII=", "base64");
const OU_CHARTS = /^(BarChart|LineChart|AreaChart|HorizontalBarChart|RadarChart|PieChart|RadialChart|SingleStackedBarChart|ScatterChart)$/;
const ouGroupFor = (component) => {
  if (OU_CHARTS.test(component)) return "Charts";
  if (["Tabs", "TabItem", "Accordion", "AccordionItem", "SectionBlock", "SectionItem", "Carousel", "Steps", "StepsItem", "Form", "FormControl", "Label", "Input", "TextArea", "Select", "SelectItem", "DatePicker", "Slider", "CheckBoxGroup", "CheckBoxItem", "RadioGroup", "RadioItem", "SwitchGroup", "SwitchItem", "Chips", "ChipItem", "OptionCards", "OptionCard", "EditableTable", "Buttons", "Button", "IconButton", "FollowUpBlock", "FollowUpItem"].includes(component)) return "Interactive";
  if (["ListBlock", "ListItem", "EntityList", "OverviewCardBlock", "OverviewCardItem", "SnippetCardBlock", "SnippetCardItem", "ContextCardBlock", "ContextCardItem", "CompositeCardBlock", "CompositeCardItem", "VisualCardBlock", "VisualCardItem", "MetricIndicatorInline", "MetricIndicatorWithStrikethrough", "IconText", "ImageText", "ImageTextLarge", "Text", "BoldText"].includes(component)) return "Cards";
  if (["Image", "ImageBlock", "ImageGallery", "Query"].includes(component)) return "Media";
  if (["Table", "Col", "CodeBlock", "MarkDownRenderer", "TextContent", "Callout", "TextCallout", "TagBlock", "Tag", "Separator", "InlineHeader", "CardHeader"].includes(component)) return "Content";
  return "Cards";
};


function api(req, res, url) {
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };
  state.log.push(`${req.method} ${url.pathname}${url.search}`);
  if (req.method === "POST" && /^\/api\/chats\/[^/]+\/messages\/\d+\/summary$/.test(url.pathname)) return send(200, { summary: "# Hosting yourself costs less\n- Seats scale with headcount\n- A small server is cheap until someone patches it" });
  if (url.pathname === "/api/me") return state.visitor ? send(401, {}) : send(200, { email: state.email, displayName: "Reader", requestedAt: "", state: state.meState, ...(state.admin ? { canAdmin: true } : {}) });
  if (state.notifications && url.pathname === "/api/me/notifications" && req.method === "GET") return send(200, { configured: true, mode: "off", devices: [] });
  if (url.pathname === "/api/auth/logout" && req.method === "POST") {
    req.resume(); state.logoutStarted = true;
    const fail = state.logoutFail;
    return void setTimeout(() => {
      if (fail) return send(503, { error: { code: "INTERNAL", message: "x", requestId: "r" } });
      res.writeHead(204); res.end();
    }, state.logoutDelayMs);
  }
  // The blog (specs/001-blog-cms-openui-publish): the same shapes the Go server documents, with text that tries to push a
  // phone sideways (a long unbroken address, a long code line).
  if (url.pathname === "/api/blog/capabilities") return send(200, { writing: !state.noWriting, check: state.blogCheck === true, webSearch: state.blogCheck === true });
  if (url.pathname === "/api/blog/limits") return send(200, BLOG_LIMITS);
  // Spec 004: the administrator's takedown, seen by the author as a list row, a banner, and a blocked Publish.
  if (url.pathname === "/api/blog/notices" && req.method === "GET") return send(200, { notices: state.notices });
  if (/^\/api\/blog\/notices\/[^/]+\/seen$/.test(url.pathname) && req.method === "POST") { state.notices = []; res.writeHead(204); return res.end(); }
  // Spec 005: Admin → Capabilities. The mock keeps the writing-rules switch and answers like the server (counts only, the warning when asked for).
  if (state.admin && state.writing && url.pathname === "/api/admin/tool-policy" && req.method === "GET") return send(200, { tools: [{ name: "web", label: "Web search", description: "Search the web.", state: "on", reason: "" }], custom: false, reverifying: 0 });
  if (state.admin && state.writing && url.pathname === "/api/admin/runtime-update" && req.method === "GET") return send(200, { state: "OK", pullTarget: "ghcr.io/example/runtime:latest", activeImage: "ghcr.io/example/runtime@sha256:0123456789abcdef", imageId: "sha256:0123456789abcdef", digest: "ghcr.io/example/runtime@sha256:0123456789abcdef", createdAt: "2026-12-07T00:00:00Z", updateAvailable: false, latestDigest: "sha256:0123456789abcdef", latestCheckedAt: "2026-12-07T00:00:00Z", containers: { total: 2, running: 2, upToDate: 2, outdated: 0 }, tenants: { ready: 2, configuring: 0, failed: 0, unprovisioned: 0 } });
  if (state.admin && state.writing && url.pathname === "/api/admin/runtime-update" && req.method === "POST") return send(200, { pullTarget: "ghcr.io/example/runtime:latest", activeImage: "ghcr.io/example/runtime@sha256:0123456789abcdef", imageId: "sha256:0123456789abcdef", digest: "ghcr.io/example/runtime@sha256:0123456789abcdef", createdAt: "2026-12-07T00:00:00Z", updated: false, reverifying: 2 });
  if (state.admin && state.writing && url.pathname === "/api/admin/writing-rules") {
    const view = () => ({ enabled: state.writing.enabled, version: "v1", source: "anti-slop (github.com/miqdadbadjuber/anti-slop)", license: "MIT, Copyright (c) 2026 Miqdad Badjuber (antislop)",
      last24h: state.writing.enabled ? { with: 148, without: 0, notApplied: state.writing.lost } : { with: 63, without: 85, notApplied: 0 }, ...(state.writing.enabled && state.writing.lost ? { warning: "not_applied" } : {}) });
    if (req.method === "GET") return send(200, view());
    if (req.method === "PUT") { let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => { if (state.writing.fail) return send(500, { error: { code: "INTERNAL", message: "x" } }); state.writing.enabled = JSON.parse(raw).enabled === true; send(200, view()); }); return; }
  }
  // Spec 006, US3: the editor panel. state.ai picks what the mock reports for the post's check; the decision route records and answers like the server.
  if (state.ai && url.pathname === `/api/blog/posts/${BLOG_ID}/check` && req.method === "POST") { state.ai.phase = "running"; return send(202, runningCheck()); }
  if (state.ai && url.pathname === `/api/blog/posts/${BLOG_ID}/check` && req.method === "GET") return send(200, state.ai.phase === "ready" ? readyCheck() : runningCheck());
  if (state.ai && new RegExp(`^/api/blog/posts/${BLOG_ID}/edits/[0-9a-f]{32}$`).test(url.pathname) && req.method === "PUT") {
    let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => { const id = url.pathname.split("/").pop(); const e = state.ai.edits.find((x) => x.id === id); e.decision = JSON.parse(raw).decision; state.ai.decisions.push(`${id.slice(0, 2)}:${e.decision}`); send(200, e); }); return;
  }
  // Spec 004: the Models screen. The mock keeps the switches and defaults, and refuses to switch off a default like the server does.
  if (state.admin && state.models && url.pathname === "/api/admin/models" && req.method === "GET") return send(200, modelsView());
  if (state.admin && state.models && url.pathname === "/api/admin/model-policy" && req.method === "PUT") {
    let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => {
      const blocked = JSON.parse(raw).blocked;
      const hit = state.models.rows.filter((m) => blocked.includes(m.id) && m.defaultFor.length > 0 && m.on);
      if (hit.length) return send(409, { error: { code: "MODEL_IS_DEFAULT", message: "x", requestId: "r", purposes: hit[0].defaultFor } });
      state.models.rows.forEach((m) => (m.on = !blocked.includes(m.id)));
      send(200, { blocked });
    });
    return;
  }
  if (state.admin && state.models && url.pathname === "/api/admin/model-defaults" && req.method === "PUT") {
    let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => { Object.assign(state.models.current, JSON.parse(raw)); send(200, modelsView()); });
    return;
  }
  if (state.admin && url.pathname === "/api/admin/blog-posts" && req.method === "GET") {
    const f = url.searchParams.get("state");
    const items = state.posts.filter((p) => !f || p.state === f);
    return send(200, { items, next: "" });
  }
  const adminPost = /^\/api\/admin\/blog-posts\/([0-9a-f]{32})(\/take-down|\/restore)?$/.exec(url.pathname);
  if (state.admin && adminPost) {
    const p = state.posts.find((x) => x.id === adminPost[1]);
    if (!p) return send(404, { error: { code: "NOT_FOUND" } });
    if (adminPost[2] === "/take-down" && req.method === "POST") { p.state = "taken_down"; p.takedown = { at: "2026-11-10T00:00:00Z", reason: "Spam", byName: "Admin" }; return send(200, p); }
    if (adminPost[2] === "/restore" && req.method === "POST") { p.state = "visible"; p.takedown = null; return send(200, p); }
    return send(200, { ...p, coverUrl: "", doc: BLOG_DOC, blocks: [] });
  }
  if (url.pathname === "/api/blog/posts" && req.method === "GET")
    return send(200, [BLOG_ID, "c".repeat(32), "d".repeat(32)].map((id, i) => ({ ...(i === 0 && state.takedown ? { takedown: { at: "2026-11-09T00:00:00Z", reason: "Advertising a booking site. See the community rules." } } : {}), id, title: ["A long title that has to wrap on a phone without pushing the page sideways", "", "Second post"][i], status: ["published", "draft", "unpublished"][i], slug: i === 0 ? "first-post" : "", updatedAt: "2026-11-09T01:00:00Z", publishedAt: i === 0 ? "2026-11-08T01:00:00Z" : "", interactive: false })));
  if (url.pathname === `/api/blog/posts/${BLOG_ID}` && req.method === "GET") return send(200, state.takedown ? { ...blogPost(), status: "published", takedown: { at: "2026-11-09T00:00:00Z", reason: "Advertising a booking site. See the community rules." } } : blogPost());
  if (url.pathname === `/api/blog/posts/${BLOG_SHARE_ID}` && req.method === "GET") return send(200, { ...blogPost(), id: BLOG_SHARE_ID, title: SHARE_POST.title, summary: SHARE_POST.summary, slug: "share-post", doc: SHARE_POST.doc });
  if (url.pathname === `/api/blog/posts/${BLOG_EMPTY_ID}` && req.method === "GET") return send(200, { ...blogPost(), id: BLOG_EMPTY_ID, title: "", doc: { type: "doc", content: [{ type: "paragraph" }] } });
  if (url.pathname === `/api/blog/posts/${BLOG_LONG_ID}` && req.method === "GET")
    return send(200, { ...blogPost(), id: BLOG_LONG_ID, title: "Too long to check", doc: { type: "doc", content: Array.from({ length: 130 }, () => ({ type: "paragraph", content: [{ type: "text", text: "word ".repeat(200) }] })) } });
  if (url.pathname === `/api/blog/posts/${BLOG_REVIEW_ID}` && req.method === "GET")
    return send(200, { ...blogPost(), id: BLOG_REVIEW_ID, title: "Self-hosting an assistant", status: "ready", check: REVIEW_CHECK });
  if (url.pathname === `/api/blog/posts/${BLOG_CHECKING_ID}` && req.method === "GET")
    return send(200, { ...blogPost(), id: BLOG_CHECKING_ID, title: "Being checked", status: "checking", check: runningCheck() });
  if (url.pathname === `/api/blog/posts/${BLOG_CHECKING_ID}/check` && req.method === "GET") return send(200, runningCheck());
  if (url.pathname === `/api/blog/posts/${BLOG_ID}` && req.method === "PUT") return send(200, { ...blogPost(), latestVersion: 4 });
  // Spec 003: the discovery checks ask for a page, a limit or a search; the older checks keep their one post.
  if (url.pathname === "/api/public/blog/posts" && state.entryPost) {
    const title = state.entryLong ? "Self-hosting an assistant for a small team: what it really costs once you count the hours, the tokens and the patching nobody planned for" : "Mapping the quiet streets of a city";
    return later(state.entryDelayMs, () => send(200, [{ slug: "entry-post", title, summary: "A summary with " + "words ".repeat(30), coverUrl: "", authorName: "A Writer With A Rather Long Display Name", publishedAt: "2026-12-18T01:00:00Z" }]));
  }
  if (url.pathname === "/api/public/blog/posts" && (state.manyPosts || ["page", "limit", "q"].some((k) => url.searchParams.has(k)))) {
    const q = (url.searchParams.get("q") || "").toLowerCase();
    const limit = Math.min(20, Number(url.searchParams.get("limit")) || 20);
    const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
    const all = Array.from({ length: 45 }, (_, i) => ({ slug: `disc-${i + 1}`, title: i === 0 ? "Averyveryverylongtitlewithoutanyspacesatallsoitcannotwrapnormally" : `Discovery post ${i + 1}`, summary: `Summary of discovery post ${i + 1} with some words to wrap`, coverUrl: "", authorName: i === 0 ? "Averyveryverylongdisplaynamewithoutanyspacesatall" : i % 2 ? "Dion S." : "Maya R.", publishedAt: "2026-11-08T01:00:00Z" })).filter((p) => !q || p.title.toLowerCase().includes(q));
    return send(200, all.slice((page - 1) * limit, page * limit));
  }
  if (url.pathname === "/api/public/blog/posts") return send(200, [state.entryPost ? { slug: "entry-post", title: "Mapping the quiet streets of a city", summary: "A summary with " + "words ".repeat(30), coverUrl: "", authorName: "A Writer With A Rather Long Display Name", publishedAt: "2026-12-18T01:00:00Z" } : { slug: "first-post", title: "A long title that has to wrap on a phone without pushing the page sideways", summary: "A summary with " + "words ".repeat(30), coverUrl: "", authorName: "A Writer With A Rather Long Display Name", publishedAt: "2026-11-08T01:00:00Z" }]);
  // A post of ordinary content, for the Share checks (the first-post above carries hostile content on purpose).
  if (url.pathname === "/api/public/blog/posts/share-post") return send(200, SHARE_POST);
  // The story picture's samples (spec 002 quickstart step 6): one post per awkward case.
  const sample = /^\/api\/public\/blog\/posts\/(story-[a-z]+)$/.exec(url.pathname);
  if (sample && STORY_SAMPLES[sample[1]]) return send(200, STORY_SAMPLES[sample[1]]());
  if (/^\/api\/public\/blog\/posts\/story-[a-z]+\/assets\/cover$/.test(url.pathname)) {
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="600" viewBox="0 0 1200 600"><rect width="1200" height="600" fill="#b3c1ff"/><circle cx="800" cy="220" r="150" fill="#ff6fae" stroke="#0b0b0b" stroke-width="6"/><rect y="420" width="1200" height="180" fill="#0b0b0b"/></svg>');
  }
  if (url.pathname === "/api/public/blog/posts/first-post") return send(200, { title: "A long title that has to wrap on a phone without pushing the page sideways", summary: "A summary", coverUrl: "", doc: BLOG_DOC, blocks: BLOG_BLOCKS, authorName: "A Writer", publishedAt: "2026-11-08T01:00:00Z" });
  // The shared plan quota every account sees in the chat (GET /api/quota): shares and reset times, no amounts.
  if (url.pathname === "/api/quota")
    return send(200, { state: "OK", plan: "Studio", windows: [{ key: "week", usedFrac: 0.365, resetsAt: "2026-11-03T05:08:00Z" }, { key: "month", usedFrac: 0.92, resetsAt: "2026-11-19T05:08:00Z" }] });
  // The admin user list (#215): a long name, a long email and every kind of status.
  if (state.admin && url.pathname === "/api/admin/kenari-usage" && req.method === "GET") return send(200, KENARI_USAGE);
  if (state.admin && url.pathname === "/api/admin/users")
    return send(200, {
      users: [
        { id: "a".repeat(32), email: "raufimusaddiq@example.test", displayName: "Raufi Musaddiq", role: "ADMIN", approvalStatus: "APPROVED", tenantStatus: "READY", tenantCheckedAt: "2026-10-29T00:40:19Z", tenantAttempts: 0 },
        { id: "b".repeat(32), email: "a.rather.long.address.for.a.phone@example.test", displayName: "Raufi Musaddiq", role: "USER", approvalStatus: "PENDING", tenantStatus: "UNPROVISIONED", tenantCheckedAt: "", tenantAttempts: 0 },
        { id: "c".repeat(32), email: "failing@example.test", displayName: "", role: "USER", approvalStatus: "APPROVED", tenantStatus: "FAILED", tenantCheckedAt: "2026-10-28T10:00:00Z", tenantAttempts: 3 },
      ],
    });
  if (url.pathname === "/api/reply-image" && req.method === "GET") {
    const raw = url.searchParams.get("url") || "";
    state.ouImages.push(raw);
    if (/fail\.example\.org|fail/i.test(raw) || !/^https:\/\//.test(raw)) {
      res.writeHead(404, { "content-type": "application/json", "cache-control": "no-store" });
      return void res.end(JSON.stringify({ error: { code: "IMAGE_UNAVAILABLE", message: "Could not read the picture" } }));
    }
    res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
    return void res.end(OU_SMALL_PNG);
  }
  if (url.pathname === "/api/reply-query" && req.method === "POST") {
    let rawBody = "";
    req.on("data", (d) => (rawBody += d));
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(rawBody || "{}"); } catch {}
      const raw = parsed?.args?.url || "";
      state.ouQueries.push(raw);
      if (parsed?.tool !== "public_json" || typeof raw !== "string" || !/^https:\/\//.test(raw)) {
        return send(400, { error: { code: "QUERY_FAILED", message: "Could not read public JSON" } });
      }
      if (/fail\.example\.org|fail/i.test(raw)) {
        return send(502, { error: { code: "QUERY_FAILED", message: "Could not read public JSON" } });
      }
      if (/empty/i.test(raw)) return send(200, { data: [], fetchedAt: "2026-12-22T10:00:00Z" });
      if (/untrusted-query/i.test(raw)) return send(200, { data: { summary: "Live data summary", title: "Live data title" }, fetchedAt: "2026-12-22T10:00:00Z" });
      if (/status\.json/i.test(raw)) return send(200, { data: { summary: "All systems operational", status: "ok" }, fetchedAt: "2026-12-22T10:00:00Z" });
      if (/data\.json/i.test(raw)) return send(200, { data: { title: "Live data title", total: 3, items: ["a", "b", "c"] }, fetchedAt: "2026-12-22T10:00:00Z" });
      return send(200, { data: { title: "Live data title", summary: "Live data summary" }, fetchedAt: "2026-12-22T10:00:00Z" });
    });
    return;
  }
  // Image upload, removal and send (the #138 gap): the same shapes the Go server documents, no model behind them.
  if (url.pathname === "/api/assets" && req.method === "POST") {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      if (state.failNextUpload) { state.failNextUpload = false; return send(415, { error: { code: "UNSUPPORTED_MEDIA", message: "x", requestId: "r" } }); }
      const body = Buffer.concat(chunks);
      const name = body.subarray(PNG.length).toString("latin1"); // see png() in images(): the file's name follows the image's last byte
      // "one" is the first file chosen, and the slower to arrive under MOCK_DELAY_MS: uploads of one message are concurrent and may register in either order.
      later(MOCK_DELAY * (name === "one" ? 3 : 1), () => {
        const id = hex32();
        state.assets.set(id, { type: req.headers["content-type"], size: body.length, name });
        send(201, { id });
      });
    });
    return;
  }
  let am = /^\/api\/assets\/([0-9a-f]{32})$/.exec(url.pathname);
  if (am && req.method === "DELETE") { later(MOCK_DELAY, () => { state.deleted.push(am[1]); state.assets.delete(am[1]); res.writeHead(204); res.end(); }); return; }
  if (am && req.method === "GET") { res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }); return void res.end(PNG); }
  am = /^\/api\/chats\/([0-9a-f]{32})\/messages$/.exec(url.pathname);
  if (am && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const b = JSON.parse(body || "{}");
      const runId = hex32();
      state.sent.push({ chat: am[1], input: b.input, imageAssetIds: b.imageAssetIds ?? [], key: req.headers["idempotency-key"] });
      const sm = am[1] === OU_STREAM_ID ? /^Stream case (\d+)$/.exec(String(b.input || "").trim()) : null;
      const streamProg = sm && OU_STREAM_PROGRAMS[Number(sm[1])] !== undefined ? OU_STREAM_PROGRAMS[Number(sm[1])] : null;
      state.runs.set(runId, { chat: am[1], input: b.input, ids: b.imageAssetIds ?? [], streamProgram: streamProg });
      later(MOCK_DELAY, () => send(202, { runId }));
    });
    return;
  }
  if (/^\/api\/runs\/[0-9a-f]{32}\/steer$/.test(url.pathname) && req.method === "POST") { req.resume(); return send(200, { accepted: true }); }
  am = /^\/api\/runs\/([0-9a-f]{32})\/events$/.exec(url.pathname);
  if (am && state.runs.has(am[1])) {
    const r = state.runs.get(am[1]);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const ev = (n, d) => res.write(`event: ${n}\ndata: ${JSON.stringify(d)}\n\n`);
    const replyText = r.streamProgram !== null && r.streamProgram !== undefined ? r.streamProgram : `Received ${r.ids.length} image(s) and: ${r.input}`;
    if (!r.recorded) {
      // What the server would now hold for this chat, so the refetch after completion shows the same turns.
      r.recorded = true;
      const all = DATA[r.chat];
      all.push({ seq: all.length, role: "user", text: r.input, ...(r.ids.length ? { attachments: r.ids.map((assetId) => ({ assetId, mediaType: "image/png", available: true })) } : {}) });
      all.push({ seq: all.length, role: "assistant", text: replyText });
    }
    ev("run.started", {});
    const output = `Received ${r.ids.length} image(s) and: ${r.input}`;
    if (r.streamProgram !== null && r.streamProgram !== undefined) {
      const chunks = [];
      const src = r.streamProgram;
      let at = 0;
      while (at < src.length) {
        const n = Math.min(src.length - at, 4 + ((at * 7) % 15));
        chunks.push(src.slice(at, at + n));
        at += n;
      }
      let i = 0;
      let closed = false;
      req.on("close", () => { closed = true; });
      const step = () => {
        if (closed || res.writableEnded) return;
        if (i < chunks.length) {
          ev("assistant.delta", { text: chunks[i++] });
          return void setTimeout(step, 12);
        }
        ev("run.completed", { status: "COMPLETED", output: src });
        res.end();
      };
      setTimeout(step, 15);
      return;
    }
    // ONLY=phone-shots holds the reply open, so the composer shows Steer and Queue beside Send.
    if (state.hold) {
      ev("assistant.delta", { text: "Working on it" });
      state.held.push(() => { ev("run.completed", { status: "COMPLETED", output }); res.end(); });
      return;
    }
    ev("assistant.delta", { text: output });
    ev("run.completed", { status: "COMPLETED", output });
    return void res.end();
  }
  am = /^\/api\/runs\/([0-9a-f]{32})$/.exec(url.pathname);
  if (am) return state.runs.has(am[1]) ? send(200, { runId: am[1], status: "COMPLETED" }) : send(404, { error: { code: "NOT_FOUND", message: "x", requestId: "r" } });
  if (url.pathname === "/api/chats") {
    if (state.emptyList) return send(200, { chats: [], nextCursor: "" });
    if (state.customTable) return send(200, { chats: [{ id: PLAIN, title: "Custom table", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", activeRunId: "" }], nextCursor: "" });
    const c = (id, title) => ({ id, title, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", activeRunId: "" });
    const chats = [c(PLAIN, "Plain conversation"), c(RICH, "Rich conversation")];
    if (state.manyChats) chats.unshift(...Array.from({ length: 18 }, (_, i) => c((i + 1).toString(16).padStart(32, "0"), `Earlier chat ${i + 1}`)));
    return send(200, { chats, nextCursor: "" });
  }
  const m = /^\/api\/chats\/([0-9a-f]{32})\/messages$/.exec(url.pathname);
  if (m && state.customTable && m[1] === PLAIN) return send(200, { messages: CUSTOM_TABLE_TURNS, nextCursor: "", total: CUSTOM_TABLE_TURNS.length });
  if (m && DATA[m[1]]) {
    const all = DATA[m[1]];
    const cur = url.searchParams.get("cursor");
    let end = all.length;
    if (cur) end = Number(Buffer.from(cur, "base64url").toString().split(".")[1]);
    const start = Math.max(0, end - PAGE);
    const reply = () => send(200, { messages: all.slice(start, end), nextCursor: start > 0 ? b64(`v1.${start}`) : "", total: all.length });
    return void setTimeout(reply, state.delayMs);
  }
  // The rest of what the chat screen reads on load, with the real response shapes, so no failure notice distorts the layout.
  if (url.pathname === "/api/capabilities") return send(200, { capabilities: [...(state.models ? [{ id: "models", label: "Models", status: "available" }] : []), ...(state.hold ? [{ id: "steer", label: "Steer", status: "available" }] : []), ...(state.jobsTab ? [{ id: "jobs", label: "Scheduled tasks", status: "available" }] : [])], toolsets: [], providers: [], skills: [] });
  // ONLY=shots shows the model picker with a long catalogue, as in production.
  if (state.models && url.pathname === "/api/models") {
    const model = (i) => ({ id: state.longModel && i === 1 ? "litellm-reasoning-preview-2026-12-16-with-extended-context" : `model-${String(i).padStart(2, "0")}-${["flash", "pro", "mini", "vision"][i % 4]}`, available: true, hidden: false, reasoning: i % 3 === 0, reasoningEfforts: i % 3 === 0 ? ["low", "high"] : [], modalities: { input: i % 4 === 3 ? ["text", "image"] : ["text"], output: ["text"] }, contextWindow: 128000, price: null });
    return send(200, { source: "literouter", fetchedAt: "2026-10-28T08:00:00Z", stale: false, default: { provider: "custom", model: "model-00-flash" }, unsupported: {}, providers: [{ slug: "custom", name: "Kenari", available: true, models: Array.from({ length: 40 }, (_, i) => model(i)) }] });
  }
  // Settings → Memory & skills (#248): what the assistant remembers, with a long entry that must wrap.
  if (url.pathname === "/api/me/memory") return send(200, { partial: [], user: ["Prefers short answers in English, with code samples in Go.", "Lives in Jakarta (UTC+7); works on a self-hosted chat app called Antares and wants changes deployed and smoke-tested end to end without being asked each time.", "Dislikes yellow in UIs."], memory: ["Production is antares.investdx.biz.id; deploys are checked with the smoke test."] });
  // Settings → Usage with production-like figures: long chat titles and seven-digit token counts.
  if (url.pathname === "/api/me/usage") {
    const t = (runs, input, output, cacheRead = 0, estimate = 0) => ({ runs, calls: runs, unreported: 0, unpriced: 0, input, output, cacheRead, estimate, minimum: false });
    const c = (runs, input, output, cacheRead = 0, unreported = 0) => ({ runs, unreported, input, output, cacheRead });
    return send(200, { days: 7, since: "2026-10-23", currency: "IDR", costsAvailable: true, costSince: "2026-10-23", total: t(37, 1267791, 34914, 12000, 5500), byModel: [{ model: "minimax-m3-1-flash", ...t(37, 1267791, 34914, 12000, 5500) }], byChat: [{ chatId: PLAIN, title: "Kemampuan yang Bisa Dibantu", deleted: false, ...c(5, 340000, 6743, 100) }, { chatId: RICH, title: "Saran Game untuk Weekend", deleted: false, ...c(1, 38000, 1047, 10) }, { chatId: "", title: "", deleted: true, ...c(29, 830000, 21168, 50, 9) }], byDay: Array.from({ length: 7 }, (_, i) => ({ day: `2026-10-${23 + i}`, ...t(i * 2, 40000 * i * i, 1000 * i, 100 * i, 100 * i) })) });
  }
  if (url.pathname === "/api/me/templates" && req.method === "GET") return send(200, { templates: state.templates });
  if (url.pathname === "/api/me/templates" && req.method === "POST") {
    let raw = ""; req.on("data", (d) => (raw += d));
    req.on("end", () => { const b = JSON.parse(raw || "{}"); const t = { id: hex32(), name: b.name, body: b.body }; state.templates.push(t); send(201, t); }); return;
  }
  const tpl = /^\/api\/me\/templates\/([0-9a-f]{32})$/.exec(url.pathname);
  if (tpl && req.method === "PUT") {
    let raw = ""; req.on("data", (d) => (raw += d));
    req.on("end", () => { const b = JSON.parse(raw || "{}"); const t = state.templates.find((x) => x.id === tpl[1]); if (!t) return send(404, { error: { code: "NOT_FOUND", message: "x", requestId: "r" } }); t.name = b.name; t.body = b.body; send(200, t); }); return;
  }
  if (tpl && req.method === "DELETE") { state.templates = state.templates.filter((x) => x.id !== tpl[1]); res.writeHead(204); return void res.end(); }
  if (url.pathname === "/api/blog/capabilities") return send(200, { writing: true, check: state.blogCheck === true, webSearch: state.blogCheck === true });
  if (url.pathname === "/api/blog/limits") return send(200, BLOG_LIMITS);
  if (/^\/api\/(me\/new-chat-draft|chats\/[0-9a-f]{32}\/draft)$/.test(url.pathname)) {
    if (req.method === "DELETE") { res.writeHead(204); return void res.end(); }
    return send(200, { body: "", revision: 0 });
  }
  // After a reply completes the chat is read once more, to follow a run its queue started; this mock has no queue.
  const cm = /^\/api\/chats\/([0-9a-f]{32})$/.exec(url.pathname);
  if (cm && req.method === "GET") return send(200, { id: cm[1], title: "", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", activeRunId: "" });
  if (/^\/api\/chats\/[0-9a-f]{32}\/queue$/.test(url.pathname)) return send(200, { items: [], paused: "" });
  if (/^\/api\/chats\/[0-9a-f]{32}\/usage$/.test(url.pathname)) return send(200, { runs: { finished: 0, reported: 0 }, context: { windowTokens: null }, budget: state.budgetReached ? { limitTokens: 10000, usedTokens: 20000, enforced: true, reached: true, basis: "" } : { limitTokens: null, usedTokens: null, enforced: false, reached: false, basis: "" }, tokens: state.budgetReached ? { input: 1, output: 1, total: 2 } : null, turns: [], turnsTruncated: false });
  // Images on, as on the owner's account, so the composer is laid out with Attach image and Take photo.
  if (/^\/api\/chats\/[0-9a-f]{32}\/input$/.test(url.pathname)) return send(200, { image: { available: true, reason: null, model: "mock-vision", maxImages: 4, maxTotalBytes: 6291456 } });
  return send(404, { error: { code: "NOT_FOUND", message: "x", requestId: "r" } });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) return api(req, res, url);
  state.log.push(`GET ${url.pathname}`);
  let file = path.join(dist, url.pathname === "/" ? "index.html" : url.pathname);
  if (!file.startsWith(dist) || !fs.existsSync(file)) file = path.join(dist, "index.html");
  const ext = path.extname(file);
  const type = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".webmanifest": "application/manifest+json", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png" }[ext] || "application/octet-stream";
  const headers = { "content-type": type, "x-content-type-options": "nosniff" };
  if (file.endsWith("index.html")) headers["content-security-policy"] = CSP;
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
});

// ---- checks -------------------------------------------------------------------------

const results = [];
let failed = false;
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const INSTRUMENT = () => {
  window.__csp = [];
  window.__cspInfo = [];
  document.addEventListener("securitypolicyviolation", (e) => { window.__csp.push(e.violatedDirective + " " + e.blockedURI); window.__cspInfo.push({ d: e.violatedDirective, b: e.blockedURI, s: e.sample, f: e.sourceFile, l: e.lineNumber, t: e.target && (e.target.tagName + "." + String(e.target.className).slice(0,40)) }); });
  // Every blob: thumbnail of an attached image, loaded or refused (#142). Sent images in the history share data-media="thumb" but
  // load from /api/assets, so only blob: sources are recorded.
  window.__thumbs = [];
  for (const kind of ["load", "error"]) {
    document.addEventListener(kind, (e) => {
      const t = e.target;
      if (t instanceof HTMLImageElement && t.dataset.media === "thumb" && t.src.startsWith("blob:")) window.__thumbs.push({ ok: kind === "load", w: t.naturalWidth });
    }, true);
  }
};

async function openPage(browser, opts) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  const consoleErrors = [];
  const external = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.origin !== base) external.push(r.url());
  });
  await page.addInitScript(INSTRUMENT);
  return { ctx, page, consoleErrors, external };
}

let base = "";

// Phone layout (#138) in a real browser against the mock backend, so it runs in CI with no scratch server: the same measurements
// and verdicts at 320/375/390/430 portrait and a phone on its side, with the keyboard closed and
// open (an on-screen keyboard is approximated by a shorter viewport), the account menu, and a focused search under the keyboard.
async function mobileLayout(browser) {
  for (const { w, h } of [{ w: 320, h: 568 }, { w: 375, h: 667 }, { w: 390, h: 844 }, { w: 430, h: 932 }, { w: 568, h: 320 }]) {
    CURRENT.w = w;
    // A soft keyboard is about 45% of a small phone's height, 300px at most (375x667 -> 367). A phone on its side is not checked with the
    // keyboard up: a landscape keyboard leaves almost nothing of any layout.
    const keyboardUp = w < h;
    const KEYBOARD = Math.min(300, Math.round(h * 0.45));
    const { ctx, page } = await openPage(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await page.goto(base + "/");
    await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
    await page.waitForTimeout(300);
    const verdict = async (name, { keyboard = false, searchOpen = false, scope } = {}) => {
      const m = await page.evaluate(measure, scope);
      const v = verdicts(m, keyboard, Boolean(scope), 1, searchOpen);
      check(`mobile layout ${w}px, ${name}`, v.length === 0, v.slice(0, 4).join("; "));
    };
    const short = h - KEYBOARD;
    await verdict("keyboard closed");
    // Scrolled up: the way back to the newest turn and the note above the history must be on screen and work.
    await page.evaluate(() => { document.querySelector(".log").scrollTop = 0; });
    await page.waitForTimeout(300);
    await verdict("scrolled to the top");
    const jump = page.getByRole("button", { name: "Jump to latest" });
    await jump.click();
    await page.waitForTimeout(300);
    check(`mobile layout ${w}px, Jump to latest returns to the newest turn`, await page.evaluate(() => { const l = document.querySelector(".log"); return l.scrollTop + l.clientHeight >= l.scrollHeight - 2; }));
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.getByRole("button", { name: "Menu" }).click();
    await verdict("account menu open", { scope: ".bar-actions" });
    check(`mobile layout ${w}px, Sign out is in the menu`, await page.getByRole("button", { name: "Sign out", exact: true }).isVisible());
    const clicks = await pointerCheck(page, ".bar-actions");
    check(`mobile layout ${w}px, a real pointer click reaches every menu action`, clicks.length === 0, clicks.slice(0, 3).join("; "));
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Close sidebar" }).click();
    if (keyboardUp) {
      await page.setViewportSize({ width: w, height: h - KEYBOARD });
      await page.getByRole("button", { name: "Open sidebar" }).click();
      await page.getByRole("button", { name: "Menu" }).click();
      await verdict("account menu open, keyboard open", { keyboard: true, scope: ".bar-actions" });
      const kclicks = await pointerCheck(page, ".bar-actions");
      check(`mobile layout ${w}px, a real pointer click reaches every menu action, keyboard open`, kclicks.length === 0, kclicks.slice(0, 3).join("; "));
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Close sidebar" }).click();
      await page.setViewportSize({ width: w, height: h });
    }
    if (keyboardUp) {
      await page.setViewportSize({ width: w, height: short });
      await page.locator("#composer-input").focus();
      await page.keyboard.type("a draft");
      await page.waitForTimeout(150);
      await verdict("keyboard open, typing", { keyboard: true });
      await page.evaluate(() => { document.querySelector(".log").scrollTop = 0; });
      await page.waitForTimeout(300);
      await verdict("keyboard open, scrolled to the top", { keyboard: true });
      await page.setViewportSize({ width: w, height: h });
    }
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await page.locator("#search-input").focus();
    if (keyboardUp) {
      await page.setViewportSize({ width: w, height: short });
      await page.waitForTimeout(150);
      const kept = await page.evaluate(() => document.activeElement?.id === "search-input" && Boolean([...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "Close sidebar")));
      check(`mobile layout ${w}px, search input stays focused in drawer with Close sidebar`, kept);
    }
    const m = await page.evaluate(measure);
    check(`mobile layout ${w}px, the open drawer keeps its search and blog row inside it`, m.drawerClipped.length === 0, m.drawerClipped.join(", "));
    await page.getByRole("button", { name: "Close sidebar" }).click();
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(150);
    await verdict("keyboard closed again");
    await ctx.close();
  }
}

// A phone-width window with a mouse (hover, fine pointer: no hasTouch) must show every row's actions button in the slide-over drawer.
async function phoneRowActions(browser) {
  CURRENT.w = 390;
  const { ctx, page } = await openPage(browser, { viewport: { width: 390, height: 844 } });
  await page.goto(base + "/");
  await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
  await page.getByRole("button", { name: "Open sidebar" }).click();
  const rows = page.locator(".side > ul > li:has(button.row-more)");
  const n = await rows.count();
  const bad = [];
  for (let i = 0; i < n; i++) {
    const b = rows.nth(i).locator("button.row-more");
    const t = await rows.nth(i).locator(".item").boundingBox();
    const r = await b.boundingBox();
    if (!(await b.isVisible()) || !r || r.height < 44 || r.width < 36 || (t && t.x + t.width > r.x + 1)) bad.push(`row ${i}`);
  }
  check("mobile layout 390px, each drawer row's actions button is visible, tappable and clear of the title", n > 0 && bad.length === 0, bad.join(", "));
  await ctx.close();
}

// A reached token limit opens the Options drawer, and the toggle must still close it so the conversation grows back.
async function mobileBudget(browser) {
  state.budgetReached = true;
  try {
    for (const { w, h } of [{ w: 320, h: 568 }, { w: 375, h: 667 }, { w: 390, h: 844 }, { w: 430, h: 932 }]) {
      CURRENT.w = w;
      const { ctx, page } = await openPage(browser, { viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await page.goto(base + "/");
      await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
      await page.waitForSelector("#chat-extras.open", { timeout: 8000 });
      const toggle = page.locator(".extras-toggle");
      const logH = () => page.evaluate(() => document.querySelector(".log").getBoundingClientRect().height);
      const openH = await logH();
      await page.screenshot({ path: path.join(outDir, `budget-${w}-open.png`) });
      check(`mobile budget ${w}px, a reached limit opens the options and says so`, (await toggle.getAttribute("aria-expanded")) === "true" && (await page.locator("#chat-extras").innerText()).includes("Token limit reached"));
      await toggle.click();
      await page.waitForTimeout(200);
      const closedH = await logH();
      await page.screenshot({ path: path.join(outDir, `budget-${w}-after-toggle.png`) });
      check(`mobile budget ${w}px, the toggle closes the options and the conversation grows back`, (await toggle.getAttribute("aria-expanded")) === "false" && !(await page.evaluate(() => document.querySelector("#chat-extras").classList.contains("open"))) && closedH > openH + 20, `log ${Math.round(openH)} -> ${Math.round(closedH)}px`);
      const closedNotice = await page.locator(".limit-notice").innerText();
      check(`mobile budget ${w}px, the closed options still report the limit`, (await toggle.innerText()).trim() === "Options" && closedNotice.includes("Token limit reached"), JSON.stringify({ toggle: (await toggle.innerText()).trim(), notice: closedNotice }));
      const m = await page.evaluate(measure);
      const v = verdicts(m, false, false, 1, false);
      check(`mobile budget ${w}px, layout with the options closed`, v.length === 0, v.slice(0, 3).join("; "));
      await toggle.click();
      await page.waitForTimeout(200);
      check(`mobile budget ${w}px, the toggle opens them again`, (await toggle.getAttribute("aria-expanded")) === "true");
      await ctx.close();
    }
  } finally {
    state.budgetReached = false;
  }
}


// ---- desktop layout (#139): the rail, the dock, the popover and the note above the history, measured in a real browser ----------
// What this proves that jsdom cannot: nothing the user can press is covered by anything, no target is smaller than WCAG 2.2's 24px,
// the brand / conversation list / account do not overlap, the Menu popover opens and every action in it is reachable, and the
// "Start of the conversation" note (and a shown capability reason) never sits on top of message text, at any scroll position.
// There is no exemption list: every text node in the log is tested against the note.
const desktopMeasure = () => {
  const vw = innerWidth, vh = innerHeight;
  const label = (el) => (el.getAttribute("aria-label") || el.textContent || el.id || el.tagName).trim().replace(/\s+/g, " ").slice(0, 28);
  const box = (el) => el.getBoundingClientRect();
  const shown = (el) => {
    let r = box(el);
    const s = getComputedStyle(el);
    if (r.width < 1 || r.height < 1 || s.visibility === "hidden" || s.display === "none") return null;
    // The content of a closed <details> is not rendered (only its summary is), whatever its rectangle says.
    const closed = el.closest("details:not([open])");
    if (closed && !(el.matches("summary") && el.parentElement === closed)) return null;
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowY === "visible" && cs.overflowX === "visible") continue;
      const c = box(a);
      r = { left: Math.max(r.left, c.left), top: Math.max(r.top, c.top), right: Math.min(r.right, c.right), bottom: Math.min(r.bottom, c.bottom) };
    }
    return r.right > r.left && r.bottom > r.top ? r : null;
  };
  const controls = [...document.querySelectorAll("button, a[href], input:not([type=hidden]):not([type=file]), select, textarea, summary")].filter((el) => shown(el));
  const outside = controls.filter((el) => !el.closest(".log") || el.closest(".vjump"));
  const small = outside.filter((el) => { const r = box(el); return r.width < 24 || r.height < 24; }).map(label);
  const covered = controls.filter((el) => {
    const r = shown(el);
    const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2;
    if (x < 0 || y < 0 || x > vw || y > vh) return false;
    const t = document.elementFromPoint(x, y);
    return !(t && (t === el || el.contains(t)));
  }).map(label);
  const overlaps = [];
  for (let i = 0; i < outside.length; i++) for (let j = i + 1; j < outside.length; j++) {
    const a = box(outside[i]), b = box(outside[j]);
    if (outside[i].contains(outside[j]) || outside[j].contains(outside[i])) continue;
    if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2) overlaps.push(`${label(outside[i])} / ${label(outside[j])}`);
  }
  const rect = (q) => { const e = document.querySelector(q); return e ? box(e) : null; };
  const brand = rect(".brand"), list = rect(".side"), account = rect(".account"), pane = rect(".pane"), dock = rect(".composer");
  const rail = brand && list && account ? { brandOverList: brand.bottom > list.top + 1, listOverAccount: list.bottom > account.top + 1, paneBesideRail: pane.left >= list.right - 1 } : null;
  const reach = {};
  for (const name of ["New chat", "Menu", "Send"]) {
    const el = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === name && shown(b));
    reach[name] = Boolean(el);
  }
  const attach = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Attach image");
  reach["Attach image"] = Boolean(attach && shown(attach));
  // Text under the note: every text node in the log, tested against the note's rectangle. Nothing is skipped.
  const noteEl = document.querySelector(".vstatus span");
  const note = noteEl && shown(noteEl) ? box(noteEl) : null;
  const log = document.querySelector(".log") ? box(document.querySelector(".log")) : null;
  const under = [];
  if (note && log) {
    const walker = document.createTreeWalker(document.querySelector(".log"), NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim() || noteEl.contains(n) || n.parentElement.closest(".vjump")) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        if (r.width < 1 || r.height < 1 || r.bottom < log.top || r.top > log.bottom) continue;
        if (Math.min(r.right, note.right) - Math.max(r.left, note.left) > 2 && Math.min(r.bottom, note.bottom) - Math.max(r.top, note.top) > 2) under.push(n.textContent.trim().slice(0, 24));
      }
    }
  }
  return {
    vw, vh, overflowX: document.documentElement.scrollWidth - vw, pageScrolls: document.documentElement.scrollHeight > vh + 1,
    small, covered, overlaps, rail, reach, dockInView: Boolean(dock && dock.bottom <= vh + 0.5 && dock.top >= 0 && dock.width > 160),
    noteVisible: Boolean(note), noteUnderText: under, notePosition: noteEl ? getComputedStyle(noteEl.parentElement).position : "",
  };
};

// A desktop row's actions button appears over the row's end on hover: a long title must stop before it, not run under it.
async function desktopRowTitle(browser) {
  CURRENT.w = 1280;
  const { ctx, page } = await openPage(browser, { viewport: { width: 1280, height: 800 } });
  await page.goto(base + "/");
  await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
  const row = page.locator(".side li:has(button.row-more)").first();
  await row.locator(".item").evaluate((a) => { a.firstChild.textContent = "A very long chat title that keeps going well past the width of the side rail "; });
  await row.hover();
  const m = await row.evaluate((li) => {
    const t = li.querySelector(".item-title"), b = li.querySelector("button.row-more"), cs = getComputedStyle(t);
    return { titleEnd: t.getBoundingClientRect().right, btn: b.getBoundingClientRect().left, shown: getComputedStyle(b).visibility === "visible", clipped: t.scrollWidth > t.clientWidth && cs.overflow === "hidden" && cs.textOverflow === "ellipsis" };
  });
  check("desktop layout, a hovered row's long title ends before its actions button", m.shown && m.clipped && m.titleEnd <= m.btn + 1, JSON.stringify(m));
  await ctx.close();
}

async function desktopLayout(browser) {
  for (const { w, h } of [{ w: 1280, h: 800 }, { w: 1024, h: 700 }, { w: 700, h: 700 }, { w: 641, h: 800 }]) {
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: w, height: h } });
    await page.goto(base + "/");
    await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
    await page.waitForTimeout(300);
    const name = `desktop layout ${w}x${h}`;
    const verdict = async (step) => {
      const m = await page.evaluate(desktopMeasure);
      const bad = [];
      if (m.overflowX > 0) bad.push(`page overflows horizontally by ${m.overflowX}px`);
      if (m.pageScrolls) bad.push("the page itself scrolls");
      if (m.small.length) bad.push(`target below 24px: ${m.small.join(", ")}`);
      if (m.covered.length) bad.push(`covered by another element: ${m.covered.join(", ")}`);
      if (m.overlaps.length) bad.push(`overlapping controls: ${m.overlaps.slice(0, 3).join("; ")}`);
      if (!m.rail || m.rail.brandOverList || m.rail.listOverAccount || !m.rail.paneBesideRail) bad.push(`rail regions overlap: ${JSON.stringify(m.rail)}`);
      for (const [k, ok] of Object.entries(m.reach)) if (!ok) bad.push(`${k} is not reachable on screen`);
      if (!m.dockInView) bad.push("the composer dock is outside the viewport or too narrow");
      if (m.noteUnderText.length) bad.push(`the note above the history sits on message text: ${[...new Set(m.noteUnderText)].slice(0, 3).join(" | ")}`);
      if (m.notePosition === "sticky" || m.notePosition === "fixed" || m.notePosition === "absolute") bad.push(`the note above the history is ${m.notePosition}: it must be in the flow`);
      check(`${name}, ${step}`, bad.length === 0, bad.slice(0, 4).join("; "));
    };
    await verdict("newest turn");
    // The note must not sit on text wherever the reader is, including the top of the loaded history.
    for (const [step, frac] of [["a third of the way up", 0.66], ["mid history", 0.4], ["near the top", 0.02]]) {
      await page.evaluate((f) => { const l = document.querySelector(".log"); l.scrollTop = l.scrollHeight * f - l.clientHeight * f; }, frac);
      await page.waitForTimeout(350);
      await verdict(step);
    }
    await page.evaluate(() => { document.querySelector(".log").scrollTop = 0; });
    await page.waitForTimeout(400);
    await verdict("top of the loaded history");
    const jump = page.getByRole("button", { name: "Jump to latest" });
    check(`${name}, Jump to latest is on screen when away from the newest turn`, await jump.isVisible());
    await jump.click();
    await page.waitForTimeout(350);
    check(`${name}, Jump to latest returns to the newest turn`, await page.evaluate(() => { const l = document.querySelector(".log"); return l.scrollTop + l.clientHeight >= l.scrollHeight - 2; }));
    // The account popover: opens from the rail, every action is reachable, Escape closes it.
    const menu = page.getByRole("button", { name: "Menu" });
    await menu.click();
    const items = await page.evaluate(() => [...document.querySelectorAll(".bar-actions button")].map((b) => { const r = b.getBoundingClientRect(); const t = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return [b.textContent.trim(), (t === b || b.contains(t)) && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth]; }));
    check(`${name}, the Menu popover opens and each action (${items.map((i) => i[0]).join(", ")}) is reachable`, items.length >= 2 && items.every((i) => i[1]), JSON.stringify(items.filter((i) => !i[1])));
    await page.screenshot({ path: path.join(outDir, `desktop-layout-${w}-menu.png`) });
    await page.keyboard.press("Escape");
    check(`${name}, Escape closes the Menu popover`, (await menu.getAttribute("aria-expanded")) === "false");
    check(`${name}, no console error, CSP violation or off-origin request`, consoleErrors.length === 0 && (await page.evaluate(() => window.__csp.length)) === 0, JSON.stringify(consoleErrors.slice(0, 2)));
    await ctx.close();
  }
}

// The starting card: real markup, centred in the conversation area, covering nothing, on a phone and a wide screen.
async function startingCard(browser) {
  state.emptyList = true;
  try {
    for (const [label, opts] of [["desktop", { viewport: { width: 1280, height: 800 } }], ["phone", { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]]) {
      const { ctx, page } = await openPage(browser, opts);
      await page.goto(base + "/");
      await page.waitForSelector(".chat-home .write .composer");
      await page.waitForTimeout(200);
      const m = await page.evaluate(() => {
        const r = (q) => { const e = document.querySelector(q); return e ? e.getBoundingClientRect() : null; };
        const write = r(".chat-home .write"), pane = r(".pane"), dock = r(".chat-home .composer"), side = r(".side");
        const sky = document.querySelector(".chat-home .write .sky");
        const heading = document.querySelector(".chat-home .write h1");
        const h = heading ? heading.getBoundingClientRect() : null;
        const s = sky ? sky.getBoundingClientRect() : null;
        const topbar = r(".chat-home > .chat-topbar");
        const clash = [side, topbar].some((o) => o && Math.min(write.right, o.right) - Math.max(write.left, o.left) > 2 && Math.min(write.bottom, o.bottom) - Math.max(write.top, o.top) > 2);
        return { inPane: write.left >= pane.left - 1 && write.right <= pane.right + 1 && write.top >= pane.top - 20 && write.bottom <= pane.bottom + 1, clash, artHidden: sky?.getAttribute("aria-hidden") === "true", headingInside: h ? h.left >= write.left && h.right <= write.right && h.top >= write.top && h.bottom <= write.bottom : false, skyInside: s ? s.left >= write.left && s.right <= write.right && s.top >= write.top && s.bottom <= write.bottom : false, composerInside: dock ? dock.left >= write.left - 1 && dock.right <= write.right + 1 && dock.top >= write.top && dock.bottom <= write.bottom : false, overflowX: document.documentElement.scrollWidth - innerWidth };
      });
      await page.screenshot({ path: path.join(outDir, `starting-card-${label}.png`) });
      check(`starting card, ${label}: inside the conversation area, covers nothing, its art is decorative`, m.inPane && !m.clash && m.artHidden && m.headingInside && m.skyInside && m.composerInside && m.overflowX <= 0, JSON.stringify(m));
      await ctx.close();
    }
  } finally {
    state.emptyList = false;
  }
}

// The blog pages on a phone and a wide screen, light and dark: reading a post and the index signed out, and the author's list
// and editor. Each page must stay inside the viewport (no sideways scroll), raise no console error or CSP violation and
// make no off-origin request, and show its main content.
async function blogPages(browser, which, onlyViews) {
  const views = which === "blog-public"
    ? [["index", "/b", "h1, h2"], ["post", "/b/first-post", "article h1, main h1"]]
    : [["list", "/blog", ".blog-rows, .blog-empty"], ["editor", `/blog/${BLOG_ID}`, "[contenteditable=true]"], ["empty editor", `/blog/${BLOG_EMPTY_ID}`, "[contenteditable=true]"], ["publish", `/blog/${BLOG_ID}/publish`, ".blog-limits"], ["publish too long", `/blog/${BLOG_LONG_ID}/publish`, ".blog-limits"], ["review", `/blog/${BLOG_REVIEW_ID}/publish`, ".blog-review-cols"], ["checking", `/blog/${BLOG_CHECKING_ID}/publish`, ".blog-takeover h1"]].filter(([name]) => !onlyViews || onlyViews.includes(name));
  for (const [label, w, h, scheme] of [["phone", 390, 844, "light"], ["phone", 390, 844, "dark"], ["narrow", 320, 640, "light"], ["desktop", 1280, 800, "dark"]]) {
    for (const [name, route, want] of views) {
      state.blogCheck = name.startsWith("publish"); // the Publish screens are shown with checking available
      const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: w, height: h }, colorScheme: scheme, ...(label !== "desktop" ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
      const logFrom = state.log.length;
      await page.goto(base + route);
      let shown = true;
      try { await page.waitForSelector(want, { timeout: 8000 }); } catch { shown = false; }
      await page.waitForTimeout(300);
      // The page must fit the device: innerWidth is the layout viewport, which a mobile browser widens (and then zooms out, or scrolls
      // sideways) when some content cannot shrink; scrollWidth minus innerWidth alone reads 0 once that has happened (#314).
      const m = await page.evaluate((devW) => ({ overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, bodyOverflow: document.body.scrollWidth - document.documentElement.clientWidth, widened: innerWidth - devW }), w);
      // The editor's own layout: the toolbar must clear the writing area (also while it has the focus ring), and an empty body must
      // show the design's placeholder.
      let editorProblems = [];
      // The list: no row's title may run under its own actions (a button does not wrap text unless told to).
      if (which === "blog-editor" && name === "list" && shown) {
        const clash = await page.evaluate(() => [...document.querySelectorAll(".blog-row")].flatMap((row) => {
          const a = row.querySelector(".blog-row-title")?.getBoundingClientRect();
          return [...row.querySelectorAll(".blog-row-end > *")].flatMap((el) => {
            const b = el.getBoundingClientRect();
            return a && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom ? [el.textContent] : [];
          });
        }));
        if (clash.length) editorProblems.push(`a post title runs under its actions: ${JSON.stringify(clash)}`);
        // Every row says what state its post is in, and the page says who can see what.
        const shape = await page.evaluate(() => ({
          rows: document.querySelectorAll(".blog-row").length,
          withChip: document.querySelectorAll(".blog-row .chip").length,
          note: document.querySelector(".blog-bar-note")?.textContent ?? "",
        }));
        if (shape.rows === 0 || shape.withChip < shape.rows) editorProblems.push(`${shape.rows} rows but ${shape.withChip} status chips: every post shows its state`);
        if (!/Only you can see drafts/.test(shape.note)) editorProblems.push(`the list does not say who can see drafts (${JSON.stringify(shape.note)})`);
        // The rail beside the page (a strip above it on a phone) and a row's "⋯" menu, which opens inside the viewport.
        const rail = await page.evaluate(() => {
          const r = document.querySelector(".side")?.getBoundingClientRect();
          const page = document.querySelector(".blog-list")?.getBoundingClientRect();
          return { has: !!r && !!page, beside: !!r && !!page && r.right <= page.left + 1, above: !!r && !!page && r.bottom <= page.top + 1, current: document.querySelector('.side [aria-current="page"]')?.textContent ?? "" };
        });
        if (!rail.has) editorProblems.push("the list has no rail");
        else if (!(w >= 840 ? rail.beside : rail.above)) editorProblems.push(`the rail is not ${w >= 840 ? "beside" : "above"} the page: ${JSON.stringify(rail)}`);
        if (rail.current !== "Blog posts") editorProblems.push(`the rail does not mark Blog posts as the current page: ${JSON.stringify(rail)}`);
        await page.locator(".blog-more").first().click();
        const menu = await page.evaluate(() => {
          const m = document.querySelector('[role="menu"]')?.getBoundingClientRect();
          return { open: !!m, inside: !!m && m.left >= -0.5 && m.right <= innerWidth + 0.5 && m.top >= -0.5, focused: document.activeElement?.getAttribute("role") === "menuitem", items: [...document.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent) };
        });
        if (!menu.open || !menu.inside || !menu.focused) editorProblems.push(`the row menu does not open inside the viewport with focus in it: ${JSON.stringify(menu)}`);
        if (!menu.items.includes("Delete") || !menu.items.includes("Duplicate")) editorProblems.push(`the row menu is missing its actions: ${JSON.stringify(menu.items)}`);
        await page.screenshot({ path: path.join(outDir, `blog-list-menu-${label}-${scheme}.png`) });
        await page.keyboard.press("Escape");
      }
      // Publish is a dialog over the editor: modal, inside the viewport, the editor still there but out of reach; the limits are
      // stated before anyone publishes, and a post too long to check says so and cannot start one.
      if (which === "blog-editor" && name.startsWith("publish") && shown) {
        const f = await page.evaluate(() => {
          const dlg = document.querySelector('.blog-dialog[role="dialog"]');
          const r = dlg?.getBoundingClientRect();
          const btn = (re) => [...(dlg?.querySelectorAll("button") ?? [])].find((b) => re.test(b.textContent ?? ""));
          return {
            modal: dlg?.getAttribute("aria-modal") === "true",
            named: dlg?.getAttribute("aria-labelledby") === "publish-title" && document.getElementById("publish-title")?.textContent === "Publish this post",
            inside: !!r && r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5,
            behind: { editor: !!document.querySelector(".blog-behind .blog-editor"), inert: document.querySelector(".blog-behind")?.hasAttribute("inert") === true },
            focusIn: !!dlg && dlg.contains(document.activeElement),
            text: dlg?.querySelector(".blog-limits")?.textContent ?? "",
            alert: dlg?.querySelector(".blog-limits [role=alert]")?.textContent ?? "",
            check: btn(/^Check and enrich$/)?.disabled,
            original: btn(/^Publish my original$/)?.disabled,
          };
        });
        if (!f.modal || !f.named) editorProblems.push(`Publish is not a named modal dialog: ${JSON.stringify(f)}`);
        if (!f.inside) editorProblems.push("the Publish dialog does not fit inside the viewport");
        if (!f.behind.editor || !f.behind.inert) editorProblems.push(`the editor is not behind the dialog and out of reach: ${JSON.stringify(f.behind)}`);
        if (!f.focusIn) editorProblems.push("focus did not move into the Publish dialog");
        if (!/up to 10 blocks/.test(f.text) || !/Images: \d+ of 30/.test(f.text)) editorProblems.push(`the limits are not all stated: ${JSON.stringify(f.text)}`);
        if (name === "publish" && (f.alert !== "" || f.check !== false)) editorProblems.push(`a post of ordinary length is refused a check: ${JSON.stringify(f)}`);
        if (name === "publish too long" && (!/longer than the assistant can read/.test(f.alert) || f.check !== true || f.original !== false)) editorProblems.push(`a post too long to check is not told so, or can start one: ${JSON.stringify(f)}`);
      }
      // The check is running: the step says so, can be cancelled, and has its way back to editing.
      if (which === "blog-editor" && name === "checking" && shown) {
        const c = await page.evaluate(() => ({
          h1: document.querySelector(".blog-takeover h1")?.textContent,
          cancel: !![...document.querySelectorAll(".blog-takeover button")].find((b) => b.textContent === "Cancel"),
          back: !![...document.querySelectorAll(".blog-takeover-bar button")].find((b) => /Back to editing/.test(b.textContent ?? "")),
          editorHidden: getComputedStyle(document.querySelector(".blog-behind")).display === "none",
          focused: document.activeElement?.tagName === "H1",
          innerWidth,
        }));
        if (c.h1 !== "Checking your writing" || !c.cancel || !c.back || !c.editorHidden || !c.focused || c.innerWidth !== w) editorProblems.push(`the checking step is not as it should be: ${JSON.stringify(c)}`);
        // Spec 006, US2: the steps, the clock and the sign of life; no bar or percentage; the live region names the step; Cancel and Back never overlap.
        const pr = await page.evaluate(() => ({
          cur: document.querySelector(".step-current")?.textContent,
          done: [...document.querySelectorAll(".step-done")].map((e) => e.textContent),
          pending: document.querySelectorAll(".step-pending").length,
          clock: document.querySelector(".step-clock")?.textContent,
          clockHidden: document.querySelector(".step-clock")?.getAttribute("aria-hidden"),
          live: document.querySelector("[aria-live=polite]")?.textContent,
          bar: !!document.querySelector("progress, [role=progressbar]") || /\d+\s?%/.test(document.body.innerText),
          stalled: !!document.querySelector(".step-stalled"),
          short: [...document.querySelectorAll(".blog-takeover button")].filter((b) => b.getBoundingClientRect().height > 0 && b.getBoundingClientRect().height < 43.5).length,
        }));
        if (!/Looking things up · 3 lookups/.test(pr.cur ?? "") || pr.done.length !== 1 || pr.pending !== 1 || !/1 min \d+ s so far.*Last sign of life \d+ s ago/.test(pr.clock ?? "") || pr.clockHidden !== "true" || pr.live !== "Looking things up" || pr.bar || pr.stalled) editorProblems.push(`the progress steps are not as designed: ${JSON.stringify(pr)}`);
        if (w < 500 && pr.short) editorProblems.push(`${pr.short} buttons on the checking screen are under 44 px`);
        const ov = await page.evaluate(() => { const bs = [...document.querySelectorAll(".blog-takeover button, .blog-takeover a")].filter((b) => b.getBoundingClientRect().width > 0); let n = 0; for (let i = 0; i < bs.length; i++) for (let j = i + 1; j < bs.length; j++) { const a = bs[i].getBoundingClientRect(), b = bs[j].getBoundingClientRect(); if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) n++; } return n; });
        if (ov) editorProblems.push(`${ov} controls overlap on the checking screen`);
        await page.screenshot({ path: path.join(outDir, `checking-steps-${label}-${scheme}.png`), fullPage: true });
        // The clock ticks on its own, and a reload shows the real step (the mock reports writing), and a quiet run says it is still working.
        const t0 = await page.locator(".step-clock").textContent();
        await page.waitForTimeout(2200);
        const t1 = await page.locator(".step-clock").textContent();
        if (t0 === t1) editorProblems.push(`the clock did not tick: ${t0}`);
        state.progress = { stage: "writing", lookups: 3, quietMs: 52000 }; state.progressAnchor = null;
        await page.reload();
        await page.waitForSelector(".step-current", { timeout: 8000 });
        const re = await page.evaluate(() => ({ cur: document.querySelector(".step-current")?.textContent, done: document.querySelectorAll(".step-done").length, stalled: document.querySelector(".step-stalled")?.textContent, live: document.querySelector("[aria-live=polite]")?.textContent }));
        state.progress = null; state.progressAnchor = null;
        if (!/Writing suggestions/.test(re.cur ?? "") || re.done !== 2 || !/Still working\. Nothing new for 5\d s/.test(re.stalled ?? "") || !/Nothing new for a while/.test(re.live ?? "")) editorProblems.push(`a reload did not show the real step, or a quiet run did not say so: ${JSON.stringify(re)}`);
      }
      // Review before publishing: the design's parts in the design's order, inside the viewport, and the way through is gated on the ticks.
      if (which === "blog-editor" && name === "review" && shown) {
        const r = await page.evaluate(() => {
          const box = (sel) => document.querySelector(sel)?.getBoundingClientRect();
          const o = box(".blog-original"), e = box(".blog-enriched"), n = box(".blog-notes"), d = box(".blog-drawer");
          const visible = (b) => !!b && b.width > 0 && b.height > 0;
          const all = [...document.querySelectorAll("button")].find((b) => /Accept all and publish/.test(b.textContent ?? ""));
          return {
            heading: document.querySelector(".blog-review h1")?.textContent,
            originalShown: visible(o), enriched: visible(e), notes: visible(n), drawer: visible(d),
            sideBySide: visible(o) && visible(e) && visible(n) && o.right <= e.left + 1 && e.right <= n.left + 1,
            stacked: visible(e) && visible(n) && e.bottom <= n.top + 1,
            blocks: document.querySelectorAll(".blog-enriched .blog-block").length,
            allDisabled: all?.disabled, drawerSources: document.querySelectorAll(".blog-drawer li").length,
            innerW: innerWidth,
          };
        });
        // Nothing in the screen may run past the edge, and the browser must not have widened its layout to fit something that would not narrow.
        const innerW = r.innerW;
        if (innerW !== w) editorProblems.push(`the layout viewport is ${innerW}px on a ${w}px screen: something in the page cannot get narrower`);
        const past = await page.evaluate(() => [...document.querySelectorAll(".blog-review *")].filter((e) => { const r = e.getBoundingClientRect(); return !e.closest("pre") && r.width > 0 && (r.right > innerWidth + 1 || r.left < -1); }).slice(0, 5).map((e) => `${e.tagName}.${e.className} ${Math.round(e.getBoundingClientRect().left)}..${Math.round(e.getBoundingClientRect().right)} of ${innerWidth}`));
        if (past.length) editorProblems.push(`the review screen runs past the edge of the screen: ${JSON.stringify(past)}`);
        const wide = w >= 1000;
        if (r.heading !== "Review before publishing" || r.blocks !== 2 || !r.enriched || !r.notes || !r.drawer) editorProblems.push(`the review screen is missing parts: ${JSON.stringify(r)}`);
        if (wide && !r.sideBySide) editorProblems.push(`on a wide screen the original, the preview and the notes are not side by side: ${JSON.stringify(r)}`);
        if (!wide && (r.originalShown || !r.stacked)) editorProblems.push(`on a narrow screen the preview and the notes are not stacked (the original is left out): ${JSON.stringify(r)}`);
        if (r.allDisabled !== true || r.drawerSources !== 1) editorProblems.push(`Accept all must wait for the ticks, and the drawer lists the selected block's sources: ${JSON.stringify(r)}`);
        for (const b of await page.locator(".blog-enriched input[type=checkbox]").all()) {
          try {
            await b.check({ timeout: 3000 });
          } catch (e) {
            // Something sits over the tick box: say what, and where, instead of stopping the whole check.
            await page.screenshot({ path: path.join(outDir, `review-stuck-${label}-${scheme}.png`) });
            const over = await b.evaluate((el) => {
              const r = el.getBoundingClientRect();
              const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              const tk = document.querySelector(".blog-takeover");
              const past = [...document.querySelectorAll(".blog-takeover *")].filter((x) => x.getBoundingClientRect().width > innerWidth + 1).slice(0, 4).map((x) => `${x.tagName}.${x.className} ${Math.round(x.getBoundingClientRect().left)}..${Math.round(x.getBoundingClientRect().right)}`);
              return { box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)], over: top ? `${top.tagName}.${top.className}` : null, takeover: tk ? [tk.scrollLeft, tk.scrollWidth, tk.clientWidth] : null, innerWidth, past };
            });
            editorProblems.push(`a tick box cannot be pressed (covered): ${JSON.stringify(over)} ${String(e.message).replace(/\s+/g, " ").slice(0, 400)}`);
            break;
          }
        }
        const after = await page.evaluate(() => [...document.querySelectorAll("button")].find((b) => /Accept all and publish/.test(b.textContent ?? ""))?.disabled);
        if (after !== false) editorProblems.push("Accept all and publish stays disabled after every block is ticked");
        // Style notes (specs/005-antislop-writing): shown with their chip, every Dismiss button is named and at least 44 px tall, none overlaps
        // another control, dismissing one removes only it and moves focus, and Publish stays available.
        const sn = await page.evaluate(() => {
          const notes = [...document.querySelectorAll(".blog-notes .blog-note")];
          const btns = [...document.querySelectorAll(".blog-notes button")];
          const rects = btns.map((b) => b.getBoundingClientRect());
          let overlap = 0;
          for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) { const a = rects[i], b = rects[j]; if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) overlap++; }
          return { notes: notes.length, style: notes.filter((n) => n.querySelector(".chip")?.textContent === "Style").length, names: btns.map((b) => b.textContent), tall: rects.every((r) => r.height >= 43.5), overlap, heading: document.querySelector("#notes-h")?.textContent };
        });
        const sgs = await page.evaluate(() => ({ cards: document.querySelectorAll(".blog-review-side .suggestions-compact .suggestion").length, inCard: !!document.querySelector(".blog-review-side .suggestions-compact.blog-notes"), heading: document.querySelector(".blog-review-side .suggestions-compact h3")?.textContent }));
        if (sgs.cards !== 2 || !sgs.inCard || sgs.heading !== "Suggestions (2)") editorProblems.push(`the review screen's suggestions are not the design's card of one-line suggestions: ${JSON.stringify(sgs)}`);
        if (sn.notes !== 3 || sn.style !== 1 || !sn.names.every((n) => n === "Dismiss this note") || !sn.tall || sn.overlap) editorProblems.push(`style notes are wrong: ${JSON.stringify(sn)}`);
        await page.getByRole("button", { name: "Dismiss this note" }).last().click();
        const dn = await page.evaluate(() => ({ heading: document.querySelector("#notes-h")?.textContent, shown: document.querySelectorAll(".blog-notes .blog-note").length, styleLeft: [...document.querySelectorAll(".blog-notes .chip")].some((c) => c.textContent === "Style"), status: document.querySelector(".blog-notes [role=status]")?.textContent, publish: [...document.querySelectorAll("button")].filter((b) => /publish/i.test(b.textContent ?? "") && !/Accept all/.test(b.textContent ?? "")).every((b) => !b.disabled) }));
        if (dn.shown !== 2 || dn.styleLeft || dn.status !== "1 note dismissed." || !dn.publish) editorProblems.push(`dismissing a style note went wrong: ${JSON.stringify(dn)}`);
      }
      if (which === "blog-editor" && name.endsWith("editor") && shown) {
        await page.focus("[contenteditable=true]");
        // On a phone the toolbar docks above the keyboard while the text has focus (the approved design): its place at the top of the draft is measured without the focus.
        if (w <= 640) { await page.evaluate(() => document.activeElement.blur()); await page.waitForTimeout(200); }
        const g = await page.evaluate(() => {
          const title = document.querySelector(".blog-title")?.getBoundingClientRect();
          const t = document.querySelector(".blog-toolbar")?.getBoundingClientRect();
          const prose = document.querySelector(".blog-prose");
          const p = prose?.getBoundingClientRect();
          const inset = prose ? parseFloat(getComputedStyle(prose).paddingLeft) : 0;
          const body = document.querySelector(".blog-body");
          const ph = body ? getComputedStyle(body, "::before").content : "";
          return { flush: title && t && p ? Math.max(Math.abs(title.left - t.left), Math.abs(t.left - (p.left + inset))) : null, gap: t && p ? p.top - t.bottom : -999, empty: body?.getAttribute("data-empty") === "true", placeholder: ph };
        });
        // The design puts the toolbar 18px above the body (frame "Editor (empty)"); the 3px shadow, the 3px focus ring and its 2px offset need 8.
        if (g.gap < 17) editorProblems.push(`the toolbar is ${g.gap}px above the writing area (the design has 18; its shadow and the focus ring need 8)`);
        if (g.flush === null) editorProblems.push("the title, toolbar or writing area is missing, so the left edges cannot be compared");
        else if (g.flush > 1) editorProblems.push(`the title, toolbar and body text do not share a left edge (off by ${g.flush}px); the design has them flush`);
        if (name === "empty editor" && (!g.empty || !/Tell your story/.test(g.placeholder))) editorProblems.push(`an empty body shows no placeholder (${JSON.stringify(g)})`);
        if (name === "editor" && g.empty) editorProblems.push("a body with text is marked empty");
      }
      // The reader's blocks (T064): drawn, within the page, keyboard-operable, and the one that must not run falls back to its text.
      if (which === "blog-public" && name === "post" && shown) {
        // The block renderer loads on demand: wait for the two blocks rather than for a fixed time.
        // (A locator, not waitForFunction: that one evaluates code in the page, which the page's CSP refuses.)
        await page.locator(".openui-root").nth(1).waitFor({ timeout: 15000 }).catch(() => {});
        const r = await page.evaluate(() => ({
          drawn: document.querySelectorAll(".openui-root").length,
          plain: [...document.querySelectorAll(".blog-block-plain")].map((e) => e.textContent),
          buttons: document.querySelectorAll(".blog-doc button:not(.openui-accordion-trigger)").length,
          triggers: document.querySelectorAll(".openui-accordion-trigger").length,
        }));
        if (r.drawn !== 3) editorProblems.push(`${r.drawn} blocks were drawn, expected 3`);
        if (r.plain.length !== 1 || !/could not be run/.test(r.plain[0] ?? "")) editorProblems.push(`the block with a button did not fall back to its text: ${JSON.stringify(r.plain)}`);
        if (r.buttons !== 0) editorProblems.push(`${r.buttons} buttons in the post: a reader must not be offered one`);
        // Keyboard: Tab reaches the section's trigger, and Enter closes and reopens it.
        let reached = false;
        for (let i = 0; i < 60 && !reached; i++) {
          await page.keyboard.press("Tab");
          reached = await page.evaluate(() => document.activeElement?.classList.contains("openui-accordion-trigger") ?? false);
        }
        if (!reached) editorProblems.push("Tab never reached the section's trigger");
        else {
          const open = () => page.evaluate(() => document.activeElement?.getAttribute("aria-expanded"));
          const was = await open();
          await page.keyboard.press("Enter");
          const now = await open();
          if (was === now) editorProblems.push(`Enter did not toggle the section (aria-expanded stayed ${was})`);
        }
        // Hover (T059): a chart reacts to the pointer (its highlight band follows the bar and fades out when the pointer leaves),
        // and hovering asks the server for nothing. A pointer is a desktop thing; a phone has touch.
        if (label === "desktop") {
          const asked = state.log.length;
          const band = () => page.evaluate(() => { const g = document.querySelector(".openui-bar-chart-hover-highlight")?.parentElement; return g ? { opacity: Number(getComputedStyle(g).opacity), at: g.style.transform } : null; });
          const bars = page.locator(".openui-bar-chart-bar");
          if ((await bars.count()) !== 3 || !(await band())) editorProblems.push("the chart block has no three bars and highlight band to hover");
          else {
            await bars.first().scrollIntoViewIfNeeded();
            if ((await band()).opacity !== 0) editorProblems.push("the highlight band shows before anything is hovered");
            const seen = new Set();
            for (let i = 0; i < 3; i++) {
              const bx = await bars.nth(i).boundingBox();
              await page.mouse.move(bx.x + bx.width / 2, bx.y + bx.height / 2);
              await page.waitForTimeout(400);
              const h = await band();
              if (h.opacity !== 1) editorProblems.push(`hovering bar ${i + 1} did not show the highlight (opacity ${h.opacity})`);
              seen.add(h.at);
            }
            if (seen.size !== 3) editorProblems.push(`the highlight does not follow the bar under the pointer: ${JSON.stringify([...seen])}`);
            await page.mouse.move(2, 2);
            await page.waitForTimeout(500);
            if ((await band()).opacity !== 0) editorProblems.push("the highlight stays after the pointer leaves");
          }
          if (state.log.length !== asked) editorProblems.push(`hovering made ${state.log.length - asked} request(s): ${JSON.stringify(state.log.slice(asked))}`);
        }
      }
      // Chromium cannot capture an arbitrarily tall page in one picture: the "publish too long" post is 26,000 words.
      // Cap the evidence picture at 6,000 CSS px (12,000 device px on a phone) instead of failing the whole run.
      const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight);
      await page.screenshot({
        path: path.join(outDir, `${which}-${name}-${label}-${scheme}.png`),
        ...(pageHeight > 6000 ? { clip: { x: 0, y: 0, width: w, height: 6000 } } : { fullPage: true }),
      });
      const csp = await page.evaluate(() => window.__csp.length);
      // Signed out means the page never asks who it is: the app shell (which calls /api/me and the chat APIs) is not mounted.
      // Spec 003: the one thing a public page asks is who is reading (a single GET /api/me, answered 401 for a visitor, which the browser logs as an error).
      const meCalls = which === "blog-public" ? state.log.slice(logFrom).filter((l) => l === "GET /api/me").length : 0;
      const asked = which === "blog-public" ? state.log.slice(logFrom).filter((l) => /^\w+ \/api\/(chats|quota|capabilities|models)\b/.test(l)).concat(meCalls > 1 ? [`GET /api/me x${meCalls}`] : []) : [];
      if (which === "blog-public") for (let i = consoleErrors.length - 1; i >= 0; i--) if (/status of 401/.test(consoleErrors[i]) && meCalls === 1) { consoleErrors.splice(i, 1); break; }
      check(`${which} ${name}, ${label} ${w}px ${scheme}: content shown, no sideways scroll, no console error, CSP violation or off-origin request${which === "blog-public" ? ", and no signed-in API call" : ""}`,
        shown && m.overflowX <= 0 && m.bodyOverflow <= 0 && m.widened <= 0 && consoleErrors.length === 0 && csp === 0 && external.length === 0 && asked.length === 0 && editorProblems.length === 0,
        JSON.stringify({ shown, ...m, csp, consoleErrors: consoleErrors.slice(0, 2), external: external.slice(0, 2), asked: asked.slice(0, 3), editorProblems }));
      await ctx.close();
    }
  }
}

// Polls a condition in the page with page.evaluate (waitForFunction compiles a string, which the page's CSP refuses).
async function until(page, fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await page.evaluate(fn)) return;
    await page.waitForTimeout(50);
  }
  throw new Error("condition not met within " + ms + "ms: " + fn);
}

// Image attach, remove, retry and send against the mock (the #138 gap). A mock browser: no real camera, no model, no device.
async function images(browser) {
  // Two distinct files: the mock can tell which upload was which, so a test never assumes the order two concurrent uploads arrive in.
  const png = (name) => ({ name, mimeType: "image/png", buffer: Buffer.concat([PNG, Buffer.from(name.replace(/\.png$/, ""), "latin1")]) });
  const idOf = (name) => [...state.assets].find(([, a]) => a.name === name.replace(/\.png$/, ""))?.[0];
  // State the MOCK holds is polled on the node side: the page may be ahead of a request still on its way (a slow runner), never the reverse.
  const settled = async (fn, what, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    console.log(`  (timed out waiting for ${what})`);
    return false;
  };
  for (const [label, opts] of [["desktop", { viewport: { width: 1280, height: 800 } }], ["phone", { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]]) {
    const phone = label === "phone";
    if (phone) CURRENT.w = 390;
    state.sent.length = 0; state.deleted.length = 0; state.assets.clear();
    const { ctx, page, consoleErrors } = await openPage(browser, opts);
    await page.goto(base + "/");
    await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
    await page.waitForSelector('button:has-text("Attach image")');
    const input = page.locator('input[type=file][aria-label="Choose images"]');
    const items = () => page.locator('[data-media="item"]').count();
    // A failed upload blocks the send and offers Retry and Remove.
    state.failNextUpload = true;
    await input.setInputFiles(png("bad.png"));
    await page.waitForSelector('[data-media="item"][data-status="failed"]');
    await page.fill("#composer-input", "with a failed image");
    const blocked = await page.getByRole("button", { name: "Send", exact: true }).isDisabled();
    check(`images ${label}: a failed upload shows Retry and Remove, and blocks Send`, blocked && (await page.getByRole("button", { name: "Remove bad.png" }).count()) === 1);
    await page.getByRole("button", { name: "Remove bad.png" }).click();
    check(`images ${label}: removing the failed image clears the block`, (await items()) === 0 && !(await page.getByRole("button", { name: "Send", exact: true }).isDisabled()));
    // Attach two, remove one: the server is told, the other stays.
    await input.setInputFiles([png("one.png"), png("two.png")]);
    await until(page, () => document.querySelectorAll('[data-media="item"][data-status="ready"]').length === 2);
    check(`images ${label}: two images attach and become ready`, state.assets.size === 2);
    if (phone) {
      const m = await page.evaluate(measure);
      const v = verdicts(m, false, false, 0.7, false);
      check(`images ${label}: the phone layout holds with images attached (targets, overlaps, hit-tests, overflow)`, v.length === 0, v.slice(0, 3).join("; "));
    } else {
      const m = await page.evaluate(desktopMeasure);
      const bad = [...m.small.map((x) => `small: ${x}`), ...m.covered.map((x) => `covered: ${x}`), ...m.overlaps.map((x) => `overlap: ${x}`)];
      check(`images ${label}: the desktop layout holds with images attached`, bad.length === 0 && m.overflowX <= 0 && m.dockInView, bad.slice(0, 3).join("; "));
    }
    await page.screenshot({ path: path.join(outDir, `images-${label}-attached.png`) });
    const removedId = idOf("one.png"), keep = idOf("two.png");
    await page.getByRole("button", { name: "Remove one.png" }).click();
    await until(page, () => document.querySelectorAll('[data-media="item"]').length === 1);
    // The strip drops the item at once; the DELETE reaches the server a moment later. Wait for it, then assert both facts.
    const gone = await settled(() => state.deleted.includes(removedId), "the DELETE of one.png");
    check(`images ${label}: Remove deletes the asset on the server and keeps the other`, gone && state.deleted.length === 1 && state.assets.size === 1 && state.assets.has(keep) && (await items()) === 1, `deleted ${JSON.stringify(state.deleted)}, held ${JSON.stringify([...state.assets.keys()])}, removed ${removedId}, kept ${keep}`);
    // A text no earlier run produced: the mock keeps the turns of the desktop pass, so a fixed text would already be on the page (stale) when the phone pass starts.
    const text = `what is in this picture? (${label} ${Date.now().toString(36)})`;
    await page.fill("#composer-input", text);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.waitForSelector(`text=Received 1 image(s) and: ${text}`, { timeout: 8000 });
    const sent = state.sent.at(-1);
    check(`images ${label}: Send posts the text with exactly the remaining image id (and an idempotency key)`, sent && sent.input === text && sent.imageAssetIds.length === 1 && sent.imageAssetIds[0] === keep && /\S{8,}/.test(sent.key ?? ""), JSON.stringify(sent));
    const after = { strip: await items(), draft: await page.inputValue("#composer-input"), reply: await page.evaluate((want) => { const hits = [...document.querySelectorAll(".log *")].filter((e) => e.textContent.includes("Received 1 image(s) and: " + want)); const el = hits.at(-1); const turn = el?.closest(".turn"); return turn ? turn.className + " | " + turn.innerText.replace(/\s+/g, " ").slice(0, 70) : `no turn around: ${el ? el.tagName + "." + el.className : "no element"}`; }, text), live: await page.locator(".run-streaming, .run-reconnecting, .partial, .notice[role=alert]").count() };
    check(`images ${label}: the composer and the strip are empty after Send, and the reply is shown as completed`, after.strip === 0 && after.draft === "" && after.reply.includes("Received 1 image(s)") && !/partial|failed|cancelled/.test(after.reply.split("|")[0]) && after.live === 0, JSON.stringify(after));
    await page.screenshot({ path: path.join(outDir, `images-${label}-sent.png`) });
    // #142: the page's CSP is img-src 'self' blob:, so the attached-image thumbnail (a blob: URL the page made) must actually render,
    // while an image from anywhere else is still refused. Nothing in this flow may produce a CSP message except the probes below.
    const csp = await page.evaluate(() => window.__csp.splice(0));
    const unexpected = unexpectedMessages(consoleErrors, csp);
    check(`images ${label}: no console error or CSP violation other than the deliberate 415`, unexpected.length === 0, JSON.stringify(unexpected.slice(0, 2)));
    const rendered = await page.evaluate(() => window.__thumbs ?? []);
    check(`images ${label}: every attached-image blob: thumbnail rendered (blob: allowed by img-src)`, rendered.length > 0 && rendered.every((t) => t.ok && t.w > 0), JSON.stringify(rendered.slice(0, 4)));
    const probes = await page.evaluate(async () => {
      const load = (src) => new Promise((res) => {
        const img = new Image();
        img.onload = () => res("loaded");
        img.onerror = () => res("blocked");
        img.src = src;
      });
      const remote = await load("https://example.invalid/probe.png");
      const data = await load("data:image/gif;base64,R0lGODlhAQABAAAAACw=");
      await new Promise((r) => setTimeout(r, 100));
      return { remote, data, events: window.__csp.splice(0) };
    });
    check(`images ${label}: an image from another origin and a data: image are still refused by img-src`, probes.remote === "blocked" && probes.data === "blocked" && probes.events.some((e) => /^img-src(-elem)? https:\/\/example\.invalid/.test(e)) && probes.events.some((e) => /^img-src(-elem)? data/.test(e)), JSON.stringify(probes));
    await ctx.close();
  }
}

// ONLY=shots: review screenshots (no checks) of the chat, Options closed and open, light and dark, desktop and phone,
// for an owner's visual review (#139). Run before and after a visual change and compare the folders.
// The model picker (#139), opened over a 40-model catalogue at phone and desktop widths: it stays on screen, the page
// does not overflow sideways, the list scrolls inside the popover, and on a touch screen its buttons are 44px tall.
async function modelPicker(browser) {
  state.models = true;
  try {
    for (const { w, h, touch } of [{ w: 320, h: 568, touch: true }, { w: 390, h: 844, touch: true }, { w: 568, h: 320, touch: true }, { w: 641, h: 800, touch: false }, { w: 700, h: 700, touch: false }, { w: 900, h: 700, touch: false }, { w: 1280, h: 800, touch: false }]) {
      const { ctx, page } = await openPage(browser, { viewport: { width: w, height: h }, isMobile: touch, hasTouch: touch });
      await page.goto(base + "/");
      await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
      await page.locator(".composer-bar summary", { hasText: "Model" }).first().click();
      await page.waitForSelector(".model-menu .model-row");
      const m = await page.evaluate(() => {
        const menu = document.querySelector(".model-menu");
        const r = menu.getBoundingClientRect();
        const buttons = [...menu.querySelectorAll(".model-row button")].slice(0, 5).map((b) => b.getBoundingClientRect().height);
        const chip = document.querySelector(".composer-bar .model-picker > summary");
        const prefix = chip?.querySelector(".model-prefix");
        const p = prefix?.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight, overflowX: document.documentElement.scrollWidth - innerWidth, scrolls: menu.scrollHeight > menu.clientHeight + 10, minButton: buttons.length ? Math.min(...buttons) : 0, prefixHidden: !p || (p.width <= 1 && p.height <= 1), chip: chip?.textContent }; // no button found measures as 0, never as a pass
      });
      const onScreen = m.left >= 0 && m.right <= m.vw && m.top >= 0 && m.bottom <= m.vh;
      check(`model picker ${w}px: on screen, no sideways overflow, scrolls inside`, onScreen && m.overflowX <= 0 && m.scrolls, JSON.stringify(m));
      // A phone gives the chip's space to the model name: "Model:" stays in the accessible text but is clipped from sight.
      check(`model picker ${w}px: the chip leads with the model name${touch ? "" : " (the Model: prefix stays visible)"}`, m.chip?.startsWith("Model: ") && m.prefixHidden === touch, JSON.stringify({ prefixHidden: m.prefixHidden, chip: m.chip }));
      if (touch) check(`model picker ${w}px: Hide/Show are 44px tall on touch`, m.minButton >= 44, `${m.minButton}px`);
      await ctx.close();
    }
  } finally {
    state.models = false;
  }
}

// #215: Admin → Users on a phone, at 320 and 390px, at the default size and with a 20px root font. Each account is a
// card whose name and email get most of the width (the table left them ~60px, broken letter by letter), nothing scrolls
// sideways, no nav label breaks inside itself, every cell names its column in visible text, and the list is still a
// table to assistive technology: five column headers and a row header per account.
async function adminPhone(browser) {
  state.admin = true;
  try {
    for (const w of [320, 390]) {
      for (const big of [false, true]) {
        const { ctx, page } = await openPage(browser, { viewport: { width: w, height: 760 }, isMobile: true, hasTouch: true });
        await page.goto(base + "/admin/users");
        await page.waitForSelector(".admin-table tbody tr");
        if (big) await page.evaluate(() => (document.documentElement.style.fontSize = "20px"));
        await page.waitForTimeout(200);
        const m = await page.evaluate(() => {
          const names = [...document.querySelectorAll(".admin-table tbody th")].map((th) => th.getBoundingClientRect().width);
          const cells = [...document.querySelectorAll(".admin-table tbody td")];
          const search = document.querySelector(".search").getBoundingClientRect();
          const filters = document.querySelector(".filters").getBoundingClientRect();
          return {
            overflowX: document.documentElement.scrollWidth - innerWidth,
            minName: Math.round(Math.min(...names)),
            vw: innerWidth,
            filterGap: Math.round(filters.top - search.bottom),
            // A label on two lines has two line boxes for its text (the link's own height counts padding and the 44px target).
            brokenNav: [...document.querySelectorAll(".admin-nav a")].filter((a) => { const r = document.createRange(); r.selectNodeContents(a); return new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1; }).map((a) => a.textContent),
            unlabelled: cells.filter((td) => { const l = td.querySelector(".cell-label"); return !l || !l.textContent || l.getBoundingClientRect().width === 0; }).length,
          };
        });
        const headers = await page.getByRole("columnheader").count();
        const rows = await page.getByRole("rowheader").count();
        // innerWidth must stay the phone's: content wider than the screen makes a mobile browser widen the layout
        // viewport (the old table took a 320px phone to 478px), which would hide the overflow from overflowX.
        const ok = m.vw === w && m.overflowX <= 0 && m.minName >= w * 0.6 && m.filterGap >= 8 && m.brokenNav.length === 0 && m.unlabelled === 0 && headers === 5 && rows === 3;
        check(`admin users ${w}px${big ? " (20px text)" : ""}: cards, labelled cells, a gap under search, unbroken nav, still a table`, ok, JSON.stringify({ ...m, headers, rows }));
        await ctx.close();
      }
    }
    // Between the phone layout and a wide desktop the bar and nav must still shrink: the page never scrolls sideways
    // and the signed-in email stays on screen (a nowrap nav once pushed both out from 640 to 1015px).
    for (const w of [641, 700, 860, 900, 960, 961, 1000, 1016]) {
      const { ctx, page } = await openPage(browser, { viewport: { width: w, height: 760 } });
      await page.goto(base + "/admin/users");
      await page.waitForSelector(".admin-table tbody tr");
      const m = await page.evaluate(() => ({ vw: innerWidth, overflowX: document.documentElement.scrollWidth - innerWidth, who: Math.round(document.querySelector(".admin-app .who-am-i").getBoundingClientRect().right) }));
      check(`admin users ${w}px: no sideways scroll, email on screen`, m.vw === w && m.overflowX <= 0 && m.who <= w, JSON.stringify(m));
      await ctx.close();
    }
  } finally {
    state.admin = false;
  }
}

async function shots(browser) {
  state.models = true;
  for (const scheme of ["light", "dark"]) {
    for (const v of [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844, isMobile: true, hasTouch: true }]) {
      const { ctx, page } = await openPage(browser, { viewport: { width: v.width, height: v.height }, colorScheme: scheme, isMobile: v.isMobile, hasTouch: v.hasTouch });
      await page.goto(base + "/");
      await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(outDir, `shot-${v.name}-${scheme}.png`) });
      const toggle = page.locator(".extras-toggle");
      if ((await toggle.count()) > 0 && (await toggle.isVisible())) {
        await toggle.click();
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(outDir, `shot-${v.name}-${scheme}-options.png`) });
        await toggle.click();
      }
      const picker = page.locator(".composer-bar summary", { hasText: "Model" }).first();
      if ((await picker.count()) > 0) {
        await picker.click();
        await page.waitForTimeout(500);
        await page.screenshot({ path: path.join(outDir, `shot-${v.name}-${scheme}-models.png`) });
        await picker.click();
      }
      // The account menu, then Settings (on phone, open the slide-over drawer first).
      if (v.touch) await page.getByRole("button", { name: "Open sidebar" }).click();
      const menu = page.getByRole("button", { name: "Menu" }).first();
      if ((await menu.count()) > 0) {
        await menu.click();
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(outDir, `shot-${v.name}-${scheme}-menu.png`) });
        await page.getByRole("button", { name: "Settings" }).click();
        await page.waitForTimeout(400);
        await page.screenshot({ path: path.join(outDir, `shot-${v.name}-${scheme}-settings.png`) });
      }
      await ctx.close();
    }
  }
}

// ONLY=phone-shots: review screenshots (no checks) at 390px, light and dark: the composer while a reply runs (Steer and
// Queue), Settings → Usage, and the chat as iOS lays it out with the keyboard up (keyboard.ts, simulated by its markers).
async function phoneShots(browser) {
  state.hold = true;
  try {
    for (const scheme of ["light", "dark"]) {
      const { ctx, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: scheme, isMobile: true, hasTouch: true });
      await page.goto(base + "/");
      await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
      await page.fill("#composer-input", "Plan a weekend");
      await page.keyboard.press("Enter");
      await page.waitForSelector(".composer [data-intent]");
      await page.fill("#composer-input", "Make it cheaper");
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(outDir, `phone-${scheme}-running.png`) });
      await page.evaluate(() => { document.documentElement.dataset.keyboard = "open"; document.documentElement.style.setProperty("--keyboard-h", "420px"); });
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(outDir, `phone-${scheme}-keyboard.png`) });
      await page.evaluate(() => { delete document.documentElement.dataset.keyboard; document.documentElement.style.removeProperty("--keyboard-h"); });
      await page.getByRole("button", { name: "Open sidebar" }).click();
      await page.getByRole("button", { name: "Menu" }).first().click();
      await page.getByRole("button", { name: "Settings" }).click();
      await page.getByRole("button", { name: "Usage", exact: true }).click();
      await page.waitForSelector(".usage-table", { state: "attached" });
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => { const b = document.querySelector(".settings-page"); return b.scrollWidth - b.clientWidth; });
      console.log(`phone ${scheme} settings usage: sideways overflow ${overflow}px`);
      await page.screenshot({ path: path.join(outDir, `phone-${scheme}-usage.png`), fullPage: false });
      await page.locator(".settings-page").evaluate((el) => (el.scrollTop = el.scrollHeight));
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(outDir, `phone-${scheme}-usage-end.png`) });
      await ctx.close();
    }
  } finally {
    state.hold = false;
  }
}

// ONLY=share-image: the chat's "Share image" picture, drawn by the real app in a real browser, whole answer and summary. It
// prints the SHA-256 of each PNG (the SHA-256 of the decoded pixels; the date is pinned, so the same code on the same browser gives the same pixels): run it on
// the code before and after a change to the drawing code and compare. EXPECT_SHARE_IMAGE=hashFull,hashSummary makes the check
// fail when either differs. The summary picture must be exactly 1080 x 1920 (9:16).
async function shareImage(browser) {
  const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: 1280, height: 800 } });
  await page.addInitScript(() => {
    const Real = Date;
    const fixed = Date.UTC(2026, 10, 9, 12, 0, 0);
    globalThis.Date = class extends Real {
      constructor(...a) { super(...(a.length ? a : [fixed])); }
      static now() { return fixed; }
    };
  });
  DATA[PLAIN].at(-1).ref = "c".repeat(32); // a turn with a reference can be summarised
  await page.goto(base + "/");
  await page.waitForSelector(`.vitem[data-vkey="${2 * TURNS - 1}"]`);
  const hashes = [];
  for (const mode of ["Full answer", "Summary"]) {
    await page.locator('button[data-control="image"]').last().click();
    await page.waitForSelector("dialog.share-image");
    if (mode === "Summary") await page.getByRole("button", { name: "Generate summary", exact: true }).click();
    await page.waitForSelector(`dialog.share-image img[alt*="${mode === "Summary" ? "summary" : "full answer"}"]`, { timeout: 15000 });
    await page.waitForTimeout(300);
    // The blob: address cannot be fetched (the page's connect-src is 'self'), but it can be drawn: the hash is of the decoded pixels.
    const r = await page.evaluate(async () => {
      const img = document.querySelector("dialog.share-image img");
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const x = c.getContext("2d");
      x.drawImage(img, 0, 0);
      const px = x.getImageData(0, 0, c.width, c.height).data;
      const h = await crypto.subtle.digest("SHA-256", px);
      return { w: c.width, h: c.height, sha: [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join(""), png: c.toDataURL("image/png").split(",")[1] };
    });
    hashes.push(r.sha);
    fs.writeFileSync(path.join(outDir, `share-image-${mode === "Summary" ? "summary" : "full"}.png`), Buffer.from(r.png, "base64"));
    console.log(`  share image (${mode}): ${r.w} x ${r.h} sha256 ${r.sha}`);
    check(`share image, ${mode}: drawn at 1080 px wide${mode === "Summary" ? " and exactly 9:16 (1080 x 1920)" : ""}`, r.w === 1080 && (mode !== "Summary" || r.h === 1920), `${r.w} x ${r.h}`);
    await page.keyboard.press("Escape");
    await page.waitForSelector("dialog.share-image", { state: "detached" });
  }
  const want = process.env.EXPECT_SHARE_IMAGE;
  if (want) check("share image: both pictures are pixel for pixel the expected ones", want === hashes.join(","), hashes.join(","));
  check("share image: no console error", consoleErrors.length === 0, consoleErrors.join(" | "));
  delete DATA[PLAIN].at(-1).ref;
  await ctx.close();
}

// ONLY=share-menu: Share on a published post (spec 002) at 390, 820 and 1280 px, light and dark. The menu opens from the button
// and stays inside the viewport (no sideways scroll), Escape closes it and puts focus back on the button, Copy link says it
// worked, the page raises no console error and makes no request to any other origin (nothing of a social service loads).
async function shareMenu(browser) {
  for (const [label, w, h, scheme] of [["phone", 390, 844, "light"], ["narrow", 320, 640, "light"], ["tablet", 820, 1180, "dark"], ["desktop", 1280, 800, "light"], ["desktop", 1280, 800, "dark"]]) {
    const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: w, height: h }, colorScheme: scheme, ...(label === "phone" || label === "narrow" ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}), permissions: ["clipboard-read", "clipboard-write"] });
    await page.goto(base + "/b/share-post");
    await page.waitForSelector('button[aria-label="Share this post"]');
    await page.waitForTimeout(1500); // the blocks have loaded
    const button = page.getByRole("button", { name: "Share this post" });
    await page.screenshot({ path: path.join(outDir, `share-button-${label}-${scheme}.png`) });
    await button.click({ timeout: 5000 });
    await page.waitForSelector('[role="menu"]');
    const m = await page.evaluate((devW) => {
      const menu = document.querySelector('[role="menu"]').getBoundingClientRect();
      return { left: menu.left, right: menu.right, vw: document.documentElement.clientWidth, widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, items: [...document.querySelectorAll('[role="menuitem"]')].map((e) => e.textContent) };
    }, w);
    check(`share menu, ${label} ${scheme}: opens inside the viewport, the page fits the device, no sideways scroll`, m.left >= 0 && m.right <= m.vw && m.widened <= 0 && m.overflowX <= 0, JSON.stringify(m));
    check(`share menu, ${label} ${scheme}: Copy link and the services are in it`, m.items.includes("Copy link") && (m.items.includes("WhatsApp") || m.items.includes("Share with your apps")), m.items.join(","));
    await page.screenshot({ path: path.join(outDir, `share-menu-${label}-${scheme}.png`) });
    await page.getByRole("menuitem", { name: "Copy link" }).click();
    await page.locator('[role="status"]').filter({ hasText: "Link copied" }).waitFor({ timeout: 4000 }).then(() => check(`share menu, ${label} ${scheme}: Copy link says "Link copied"`, true), () => check(`share menu, ${label} ${scheme}: Copy link says "Link copied"`, false));
    const copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => "");
    check(`share menu, ${label} ${scheme}: the copied text is the canonical address`, copied === `${base}/b/share-post`, copied);
    await page.keyboard.press("Escape");
    const back = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    check(`share menu, ${label} ${scheme}: Escape closes it and focus returns to the Share button`, back === "Share this post" && (await page.locator('[role="menu"]').count()) === 0, String(back));
    check(`share menu, ${label} ${scheme}: no console error and no request to another origin`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
    await ctx.close();
  }
}

// ONLY=story-card: the story picture of a post (spec 002) in a real browser, for each awkward case of the quickstart: it must
// be exactly 1080 x 1920, not blank, and carry no ink in the outer 24 px of the card. The PNGs are saved for a look.
async function storyCard(browser) {
  const slugs = Object.keys(STORY_SAMPLES);
  for (const slug of slugs) {
    const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: 1280, height: 800 } });
    await page.goto(base + "/b/" + slug);
    await page.waitForSelector('button[aria-label="Share this post"]');
    await page.getByRole("button", { name: "Share this post" }).click();
    await page.getByRole("menuitem", { name: "Story image" }).click();
    await page.waitForSelector("dialog.share-image img", { timeout: 20000 });
    await page.waitForTimeout(300);
    const r = await page.evaluate(async () => {
      const img = document.querySelector("dialog.share-image img");
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const x = c.getContext("2d");
      x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      let dark = 0, edge = 0;
      for (let yy = 0; yy < c.height; yy++) for (let xx = 0; xx < c.width; xx++) {
        const i = (yy * c.width + xx) * 4;
        if (d[i] < 70 && d[i + 1] < 70 && d[i + 2] < 70) { dark++; if (xx < 24 || xx >= c.width - 24 || yy < 24 || yy >= c.height - 24) edge++; }
      }
      return { w: c.width, h: c.height, dark, edge, png: c.toDataURL("image/png").split(",")[1] };
    });
    fs.writeFileSync(path.join(outDir, `story-card-${slug}.png`), Buffer.from(r.png, "base64"));
    check(`story card, ${slug}: exactly 1080 x 1920, drawn (not blank) and no ink in the outer 24 px`, r.w === 1080 && r.h === 1920 && r.dark > 5000 && r.edge === 0, `${r.w} x ${r.h}, ${r.dark} dark px, ${r.edge} at the edge`);
    check(`story card, ${slug}: no console error and no request to another origin`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
    await ctx.close();
  }
}

// The author's Share preview inside Post settings (spec 002): the picture of the draft appears at 9:16 inside the sheet, which
// stays inside the viewport with no sideways scroll, with no console error and no request to another origin.
async function shareSettings(browser) {
  for (const [label, w, h, scheme] of [["phone", 390, 844, "light"], ["phone", 390, 844, "dark"], ["desktop", 1280, 800, "light"]]) {
    const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: w, height: h }, colorScheme: scheme, ...(label === "phone" ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
    await page.goto(base + `/blog/${BLOG_SHARE_ID}`);
    await page.waitForSelector("[contenteditable=true]");
    await page.screenshot({ path: path.join(outDir, `share-preview-before-${label}-${scheme}.png`) });
    await page.getByRole("button", { name: "Post settings" }).click();
    await page.waitForSelector('[role=dialog][aria-label="Post settings"]');
    await page.waitForSelector(".blog-share-preview-row img", { timeout: 15000 });
    await page.waitForTimeout(300);
    const m = await page.evaluate(() => {
      const sheet = document.querySelector('[role=dialog][aria-label="Post settings"]').getBoundingClientRect();
      const img = document.querySelector(".blog-share-preview-row img").getBoundingClientRect();
      return { sheetRight: sheet.right, vw: document.documentElement.clientWidth, ratio: img.width / img.height, inside: img.left >= sheet.left - 1 && img.right <= sheet.right + 1, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, link: !!document.querySelector('[role=dialog][aria-label="Post settings"] .blog-link-preview'), noSend: document.querySelectorAll('[role=dialog][aria-label="Post settings"] button').length };
    });
    await page.screenshot({ path: path.join(outDir, `share-preview-${label}-${scheme}.png`) });
    check(`share preview, ${label} ${scheme}: the link preview and a 9:16 picture, inside the sheet, no sideways scroll`, m.link && Math.abs(m.ratio - 9 / 16) < 0.02 && m.inside && m.sheetRight <= m.vw + 1 && m.overflowX <= 0, JSON.stringify(m));
    check(`share preview, ${label} ${scheme}: no console error and no request to another origin`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
    await ctx.close();
  }
}

await new Promise((r) => server.listen(0, "127.0.0.1", r));
base = `http://127.0.0.1:${server.address().port}`;
const freshModels = () => ({
  current: { chat: "", summary: "gpt-oss-20b", blog_assistant: "kimi-k2" },
  rows: [
    { id: "deepseek-v3.2", name: "deepseek-v3.2", on: true, purposes: ["chat", "summary", "blog_assistant"], defaultFor: [], usage: { calls: 812, tokens: 9400000 } },
    { id: "gpt-oss-20b", name: "gpt-oss-20b", on: true, purposes: ["chat", "summary", "blog_assistant"], defaultFor: ["summary"], usage: null },
    { id: "glm-4.6", name: "glm-4.6", on: false, purposes: ["chat", "summary", "blog_assistant"], defaultFor: [], usage: { calls: 96, tokens: 1100000 } },
  ],
});
function modelsView() {
  const m = state.models;
  const st = (p) => ({ current: m.current[p], effective: m.current[p] === "kimi-k2" ? "" : m.current[p], warning: m.current[p] === "kimi-k2" ? "not_listed" : "" });
  return { catalogue: "ok", models: m.rows, purposes: { chat: st("chat"), summary: st("summary"), blog_assistant: st("blog_assistant") } };
}
// ONLY=admin-a11y: the new admin and author screens for keyboard and screen-reader users (spec 004, T044), on a phone and a desktop: every control has
// a name, every touch target on a phone is at least 44 px, a switch works from the keyboard and keeps focus when the screen reloads, focus lands somewhere
// sensible after a take-down, the banner is announced, and reduced motion removes the entrance animation.
async function adminA11y(browser) {
  const names = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.closest("[hidden]"); }).filter((e) => {
    const label = e.getAttribute("aria-label") || e.getAttribute("aria-labelledby") || (e.labels && e.labels.length) || e.textContent.trim() || e.getAttribute("title");
    return !label;
  }).map((e) => e.outerHTML.slice(0, 80)), sel);
  const small = (page, sel, min) => page.evaluate(([s, m]) => [...document.querySelectorAll(s)].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.closest(".blog-doc, .admin-post-content, .sr") && (r.height < m || r.width < m); }).map((e) => `${(e.textContent || e.getAttribute("aria-label") || e.tagName).trim().slice(0, 24)} ${Math.round(e.getBoundingClientRect().width)}x${Math.round(e.getBoundingClientRect().height)}`), [sel, min]);
  const controls = "button, a[href], input:not([type=hidden]), select, textarea";
  for (const [label, w, h, mobile] of [["phone", 390, 844, true], ["desktop", 1280, 800, false]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: "light", ...(mobile ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    state.admin = true; state.posts = freshPosts(); state.models = freshModels();
    try {
      const { ctx, page } = await openPage(browser, ctxOpts);
      await page.goto(base + "/admin/posts");
      await page.waitForSelector(".admin-table tbody tr", { timeout: 8000 });
      let bad = await names(page, controls);
      check(`a11y posts list, ${label}: every control has a name`, bad.length === 0, JSON.stringify(bad));
      if (mobile) { bad = await small(page, ".admin-main " + controls.split(", ").join(", .admin-main "), 44); check(`a11y posts list, ${label}: every touch target is at least 44 px`, bad.length === 0, JSON.stringify(bad)); }
      await page.goto(base + `/admin/posts/${pid(1)}`);
      await page.waitForSelector(".admin-post-content", { timeout: 8000 });
      await page.getByRole("button", { name: "Take down" }).click();
      const focused = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.tagName);
      check(`a11y take-down form, ${label}: focus moves into the form that opened`, focused === "Confirm: Take down", String(focused));
      bad = await names(page, controls);
      check(`a11y take-down form, ${label}: every control has a name`, bad.length === 0, JSON.stringify(bad));
      if (mobile) { bad = await small(page, ".confirm button, .confirm textarea, .admin-post .actions button", 44); check(`a11y take-down form, ${label}: touch targets are at least 44 px`, bad.length === 0, JSON.stringify(bad)); }
      await page.getByLabel("Reason (required, shown to the author)").fill("Spam");
      await page.keyboard.press("Tab");
      await page.getByRole("button", { name: "Confirm take down" }).press("Enter");
      await page.waitForSelector(".notice-card.taken", { timeout: 8000 });
      const after = await page.evaluate(() => document.activeElement?.tagName);
      check(`a11y take-down, ${label}: after it, focus is on the post's heading, not lost to the page`, after === "H1", String(after));
      await page.goto(base + "/admin/models");
      await page.waitForSelector(".purpose-row", { timeout: 8000 });
      bad = await names(page, controls);
      check(`a11y models, ${label}: every control has a name (switches, selects)`, bad.length === 0, JSON.stringify(bad));
      if (mobile) { bad = await small(page, ".purpose-row select, .admin-main button, .switch-cell", 44); check(`a11y models, ${label}: touch targets are at least 44 px (the switch included)`, bad.length === 0, JSON.stringify(bad)); }
      const sw = page.getByLabel("glm-4.6 for everyone");
      await sw.focus();
      await page.keyboard.press("Space");
      await page.waitForTimeout(500);
      const kept = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
      check(`a11y models, ${label}: a switch works from the keyboard and keeps focus when the screen reloads`, (await sw.isChecked()) && kept === "glm-4.6 for everyone", String(kept));
      await ctx.close();
    } finally { state.admin = false; state.posts = null; state.models = null; }
    // The banner is announced, and reduced motion removes its entrance animation.
    state.takedown = true; state.notices = [{ postId: BLOG_ID, title: "Self-hosting an assistant", reason: "Advertising", at: "2026-11-09T00:00:00Z" }];
    try {
      const { ctx, page } = await openPage(browser, { ...ctxOpts, reducedMotion: "reduce" });
      await page.goto(base + "/");
      await page.waitForSelector(".takedown-notice", { timeout: 8000 });
      const m = await page.evaluate(() => ({ status: !!document.querySelector(".takedown-notice p[role=status]"), anim: getComputedStyle(document.querySelector(".takedown-notice")).animationName, label: document.querySelector(".takedown-notice").getAttribute("aria-label") }));
      check(`a11y banner, ${label}: announced as a status with a landmark name, and no animation under reduced motion`, m.status && m.anim === "none" && !!m.label, JSON.stringify(m));
      if (mobile) { const bad = await small(page, ".takedown-notice button", 44); check(`a11y banner, ${label}: touch targets are at least 44 px`, bad.length === 0, JSON.stringify(bad)); }
      await ctx.close();
    } finally { state.takedown = false; state.notices = []; }
  }
}

// ONLY=admin-models: the administrator's Models screen (spec 004) at 320, 390, 820 and 1280 px, light and dark: a switch per model, a default per
// purpose with the warning for a default that is no longer offered, a refused switch-off that names the purpose, a save. Nothing draws over
// anything else and the page fits the device.
async function adminModels(browser) {
  const fits = (page, w) => page.evaluate((devW) => ({ widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth }), w);
  for (const [label, w, h, scheme] of [["narrow", 320, 640, "light"], ["phone", 390, 844, "dark"], ["tablet", 820, 1180, "light"], ["desktop", 1280, 800, "dark"]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    state.admin = true; state.models = freshModels();
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/admin/models");
      await page.waitForSelector(".purpose-row", { timeout: 8000 }).catch(() => {});
      const m = await page.evaluate(() => ({ purposes: document.querySelectorAll(".purpose-row").length, switches: document.querySelectorAll("input.switch").length, warn: document.querySelectorAll(".purpose-note.warn").length, nav: [...document.querySelectorAll(".admin-nav a")].filter((a) => { const r = document.createRange(); r.selectNodeContents(a); return new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1; }).length }));
      let f = await fits(page, w);
      check(`admin models, ${label} ${scheme}: three purposes, a switch per model, the warning for the dropped default, nav intact, the page fits`, m.purposes === 3 && m.switches === 3 && m.warn === 1 && m.nav === 0 && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ ...m, ...f }));
      check(`admin models, ${label} ${scheme}: no control draws over another`, (await overlaps(page)).length === 0, JSON.stringify(await overlaps(page)));
      await page.screenshot({ path: path.join(outDir, `admin-models-${label}-${scheme}.png`), fullPage: true });
      await page.getByLabel("gpt-oss-20b for everyone").click();
      await page.waitForSelector(".notice-card.taken", { timeout: 5000 }).catch(() => {});
      const refused = await page.locator(".notice-card.taken").textContent().catch(() => "");
      check(`admin models, ${label} ${scheme}: switching off a default is refused and names the purpose`, /was not switched off/.test(refused) && /Summaries and titles/.test(refused), refused);
      await page.screenshot({ path: path.join(outDir, `admin-models-refused-${label}-${scheme}.png`), fullPage: true });
      await page.getByLabel("glm-4.6 for everyone").click();
      await page.waitForTimeout(400);
      check(`admin models, ${label} ${scheme}: a model that is not a default switches on`, await page.getByLabel("glm-4.6 for everyone").isChecked());
      await page.getByLabel("Chat", { exact: true }).selectOption("deepseek-v3.2");
      await page.getByRole("button", { name: "Save defaults" }).click();
      await page.waitForTimeout(500);
      check(`admin models, ${label} ${scheme}: Save defaults saves and says so`, (await page.getByText("Saved.").count()) === 1 || (await page.getByText("A chat with a model of its own keeps it").count()) === 1);
      f = await fits(page, w);
      check(`admin models, ${label} ${scheme}: still fits, no console error or off-origin request`, f.widened <= 0 && f.overflowX <= 0 && consoleErrors.filter((e) => !/status of 409/.test(e)).length === 0 && external.length === 0, JSON.stringify(f) + consoleErrors.concat(external).join(" | ")); // the one 409 is the refused switch-off, on purpose
      await ctx.close();
    } finally { state.admin = false; state.models = null; }
  }
}

// ONLY=writing-rules: the administrator's Writing rules card on Capabilities (spec 005) at 320, 390, 820 and 1280 px, light and dark: the state, the
// version, the credit and the counts; switched off; the warning when runs were not covered; a refused save says nothing was changed. Nothing draws
// over anything else, the switch is a named 44 px target that keeps focus while it saves, and the page fits the device.
async function writingRules(browser) {
  const fits = (page, w) => page.evaluate((devW) => ({ widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth }), w);
  for (const [label, w, h, scheme] of [["narrow", 320, 640, "light"], ["phone", 390, 844, "dark"], ["tablet", 820, 1180, "light"], ["desktop", 1280, 800, "dark"]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    state.admin = true; state.writing = { enabled: true, lost: 3, fail: false };
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/admin/capabilities");
      await page.waitForSelector(".writing-card", { timeout: 8000 }).catch(() => {});
      const card = () => page.evaluate(() => { const c = document.querySelector(".writing-card"); const sw = c?.querySelector("input.switch"); const r = sw?.closest("label")?.getBoundingClientRect();
        return { on: sw?.checked, text: c?.textContent ?? "", chip: !!c?.querySelector(".chip"), alerts: c ? [...c.querySelectorAll("[role=alert]")].map((a) => a.textContent) : [], targetH: r ? Math.round(r.height) : 0, name: sw?.closest("label")?.textContent.trim() }; });
      let c = await card();
      let f = await fits(page, w);
      check(`writing rules, ${label} ${scheme}: on, with version, credit, counts and the not-applied warning; the page fits`, c.on === true && c.chip && /writing-rules v1/.test(c.text) && /Miqdad Badjuber \(antislop\)/.test(c.text) && /148/.test(c.text) && /chat and post-check runs/.test(c.text) && c.alerts.some((a) => /not applied to 3 runs/.test(a)) && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ ...c, text: c.text.slice(0, 60) }) + JSON.stringify(f));
      check(`writing rules, ${label} ${scheme}: the switch is named and its touch target is at least 44 px`, c.targetH >= 44 && /Writing rules are on for everyone/.test(c.name), JSON.stringify(c));
      check(`writing rules, ${label} ${scheme}: no control draws over another`, (await page.evaluate(() => { const els = [...document.querySelectorAll(".writing-card button, .writing-card a, .writing-card input, .admin-nav a, .admin-nav button")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }); let n = 0; for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) { if (els[i].contains(els[j]) || els[j].contains(els[i])) continue; const a = els[i].getBoundingClientRect(), b = els[j].getBoundingClientRect(); if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) n++; } return n; })) === 0);
      await page.screenshot({ path: path.join(outDir, `writing-rules-${label}-${scheme}.png`), fullPage: true });
      const sw = page.getByRole("switch", { name: /Writing rules are on for everyone/ });
      await sw.focus();
      await page.keyboard.press("Space");
      await page.waitForTimeout(500);
      c = await card();
      const kept = await page.evaluate(() => document.activeElement?.classList.contains("switch"));
      check(`writing rules, ${label} ${scheme}: the switch works from the keyboard, keeps focus, and off shows the without count`, c.on === false && kept === true && /without \(switched off\)/.test(c.text) && /85/.test(c.text) && c.alerts.length === 0, JSON.stringify({ ...c, kept, text: c.text.slice(0, 40) }));
      await page.screenshot({ path: path.join(outDir, `writing-rules-off-${label}-${scheme}.png`), fullPage: true });
      state.writing.fail = true;
      await page.getByRole("switch", { name: /Writing rules are off for everyone/ }).click();
      await page.waitForTimeout(500);
      c = await card();
      check(`writing rules, ${label} ${scheme}: a refused save says nothing was changed and the switch stays off`, c.on === false && c.alerts.some((a) => /Could not save\. Nothing was changed\./.test(a)), JSON.stringify(c));
      f = await fits(page, w);
      check(`writing rules, ${label} ${scheme}: still fits, no unexpected console error or off-origin request`, f.widened <= 0 && f.overflowX <= 0 && consoleErrors.filter((e) => !/status of 500/.test(e)).length === 0 && external.length === 0, JSON.stringify(f) + consoleErrors.join("|"));
      await ctx.close();
    } finally { state.admin = false; state.writing = null; }
  }
}

// ONLY=editor-toolbar: the formatting buttons show the truth (spec 006, US1). In a real browser: write a post with bold, italic, a link, headings,
// lists, a quote and a code block; then make 50 cursor moves and selections (arrow keys, clicks, shift-selection, a partly bold range) and, after each,
// every button's aria-pressed must equal what the DOM says is at the caret or in the selection (on, off, or mixed for part of a range). Nothing
// overlaps, and every button is at least 44 px tall.
async function editorToolbar(browser) {
  const LABELS = { Bold: "bold", Italic: "italic", Heading: "heading2", Subheading: "heading3", Bullets: "bullets", Numbers: "numbers", Quote: "quote", Code: "code", Link: "link" };
  const read = (page) => page.evaluate((labels) => {
    const root = document.querySelector(".ProseMirror");
    const sel = getSelection();
    if (!root || !sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    const css = { bold: "strong, b", italic: "em, i", heading2: "h2", heading3: "h3", bullets: "ul li", numbers: "ol li", quote: "blockquote", code: "pre", link: "a" };
    const targets = [];
    if (range.collapsed) {
      let n = range.startContainer;
      if (n.nodeType !== 3 && n.childNodes[range.startOffset]) n = n.childNodes[range.startOffset];
      if (n.nodeType !== 3 && range.startOffset > 0 && n.childNodes[range.startOffset - 1]) n = n.childNodes[range.startOffset - 1];
      targets.push(n);
    } else {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!range.intersectsNode(n)) continue;
        const from = n === range.startContainer ? range.startOffset : 0;
        const to = n === range.endContainer ? range.endOffset : n.length;
        if (to > from) targets.push(n);
      }
    }
    const el = (n) => (n.nodeType === 3 ? n.parentElement : n);
    const truth = {};
    // A caret on the edge of a mark, or of two blocks, is a matter of which side typing would continue; the editor knows, the DOM cannot say. So at a caret the
    // truth is the editor's own answer at that moment (the thing the toolbar used to read only while rendering), and over a range it is the text in the range.
    const ed = root.editor;
    if (range.collapsed && ed) {
      const q = { bold: ["bold"], italic: ["italic"], link: ["link"], heading2: ["heading", { level: 2 }], heading3: ["heading", { level: 3 }], bullets: ["bulletList"], numbers: ["orderedList"], quote: ["blockquote"], code: ["codeBlock"] };
      for (const [k, a] of Object.entries(q)) truth[k] = ed.isActive(...a) ? "on" : "off";
    } else for (const [label, key] of Object.entries(labels)) {
      const have = targets.filter((n) => { const e = el(n); return e && root.contains(e) && !!e.closest(css[key]); }).length;
      truth[key] = targets.length === 0 || have === 0 ? "off" : have === targets.length ? "on" : "mixed";
    }
    const shown = {};
    for (const [label, key] of Object.entries(labels)) {
      const b = [...document.querySelectorAll(".blog-toolbar button")].find((x) => x.getAttribute("aria-label") === label);
      const v = b?.getAttribute("aria-pressed");
      shown[key] = v === "true" ? "on" : v === "mixed" ? "mixed" : v === "false" ? "off" : "missing";
    }
    return { truth, shown, collapsed: range.collapsed, text: range.toString().slice(0, 20) };
  }, LABELS);
  for (const [label, w, h, scheme] of [["narrow", 320, 640, "light"], ["phone", 390, 844, "dark"], ["tablet", 820, 1180, "light"], ["desktop", 1280, 800, "dark"]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
    page.on("dialog", (d) => d.accept("https://example.org/page"));
    await page.goto(base + `/blog/${BLOG_ID}`);
    await page.waitForSelector("[contenteditable=true]", { timeout: 8000 });
    await page.focus("[contenteditable=true]");
    const kb = page.keyboard;
    await kb.press("Control+a"); await kb.press("Backspace");
    const type = async (t) => { await kb.type(t, { delay: 2 }); };
    await type("## Heading two\n");
    await type("plain "); await kb.press("Control+b"); await type("bold"); await kb.press("Control+b"); await type(" and "); await kb.press("Control+i"); await type("italic"); await kb.press("Control+i"); await type(" tail\n");
    await type("see the link here");
    for (let i = 0; i < 5; i++) await kb.press("ArrowLeft");
    for (let i = 0; i < 4; i++) await kb.press("Shift+ArrowLeft");
    await page.getByRole("button", { name: "Link", exact: true }).click();
    await kb.press("End"); await type("\n");
    await type("- first item\nsecond item\n\n");
    await type("1. step one\nstep two\n\n");
    await type("> quoted words\n\n");
    await type("### Sub three\n");
    await type("``` code line");
    await page.waitForTimeout(300);
    const bad = [];
    let moves = 0;
    const record = async (what) => {
      await page.waitForTimeout(what.startsWith("click") ? 150 : 60);
      const r = await read(page);
      moves++;
      if (!r) { bad.push(`${what}: no selection`); return; }
      for (const key of Object.keys(r.truth)) if (r.truth[key] !== r.shown[key]) bad.push(`${what} [${r.collapsed ? "caret" : "range \"" + r.text + "\""}]: ${key} should be ${r.truth[key]}, button shows ${r.shown[key]}`);
    };
    await kb.press("Control+Home");
    const acts = ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowDown", "End", "Shift+ArrowLeft", "Shift+ArrowLeft", "ArrowLeft", "Home", "Shift+ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight", "Shift+ArrowRight", "ArrowDown", "ArrowDown", "Shift+End", "ArrowRight", "ArrowUp", "ArrowUp", "Shift+ArrowDown", "Shift+ArrowDown", "ArrowLeft", "End", "ArrowDown", "Home", "Shift+ArrowRight"];
    for (let i = 0; moves < 40; i++) { const a = acts[i % acts.length]; await kb.press(a); await record(a); }
    const box = await page.locator(".ProseMirror").boundingBox();
    const lines = await page.locator(".ProseMirror > *").evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return [r.left + Math.min(40, r.width / 2), r.top + Math.min(r.height / 2, 14)]; }));
    for (const [x, y] of [...lines, ...lines].slice(0, 14)) { await page.mouse.click(x, y); await record(`click at ${Math.round(x)},${Math.round(y)}`); }
    await page.mouse.click(lines[1][0] + 2, lines[1][1]); await kb.press("Shift+End"); await record("range over the line with bold and italic");
    await kb.press("Control+Home"); await kb.press("Shift+ArrowDown"); await kb.press("Shift+ArrowDown"); await record("range over a heading and a paragraph");
    check(`editor toolbar, ${label} ${scheme}: after ${moves} cursor moves and selections every button matches the text at the caret`, bad.length === 0 && moves >= 50, `${moves} moves; ${bad.slice(0, 4).join(" | ")}`);
    const lay = await page.evaluate(() => {
      const bs = [...document.querySelectorAll(".blog-toolbar button")].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      let overlap = 0;
      for (let i = 0; i < bs.length; i++) for (let j = i + 1; j < bs.length; j++) { const a = bs[i].getBoundingClientRect(), b = bs[j].getBoundingClientRect(); if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlap++; }
      return { overlap, short: bs.filter((b) => b.getBoundingClientRect().height < 43.5).length, count: bs.length, widened: innerWidth, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    check(`editor toolbar, ${label} ${scheme}: no button overlaps another, every target is at least 44 px, the page fits`, lay.overlap === 0 && lay.short === 0 && lay.count >= 11 && lay.widened === w && lay.overflowX <= 0, JSON.stringify(lay));
    // a partly bold range shows the mixed state with its outline and bar (not colour alone)
    await page.evaluate(() => {
      const root = document.querySelector(".ProseMirror");
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let first = null, strong = null;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) { if (n.textContent.startsWith("plain ")) first = n; if (n.parentElement.closest("strong") && !strong) strong = n; }
      getSelection().setBaseAndExtent(first, 2, strong, 2);
    });
    await page.waitForTimeout(150);
    const mixed = await page.evaluate(() => { const b = [...document.querySelectorAll(".blog-toolbar button")].find((x) => x.getAttribute("aria-label") === "Bold"); const cs = getComputedStyle(b); return { v: b.getAttribute("aria-pressed"), border: cs.borderTopWidth, bar: getComputedStyle(b, "::after").content !== "none" }; });
    check(`editor toolbar, ${label} ${scheme}: a partly bold selection shows Bold as mixed, with an outline and a bar`, mixed.v === "mixed" && parseFloat(mixed.border) >= 2 && mixed.bar, JSON.stringify(mixed));
    // The toolbar follows the page while writing a long post: after scrolling a long way it is still at the top of the screen.
    await page.evaluate(() => { const d = document.querySelector(".ProseMirror"); for (let i = 0; i < 40; i++) { const p = document.createElement("p"); p.textContent = "Another paragraph to make the page long, number " + i; d.appendChild(p); } });
    await page.evaluate(() => { document.querySelector(".ProseMirror").blur(); window.scrollTo(0, 1200); }); // not typing: while typing on a phone the toolbar is docked above the keyboard (checked below)
    await page.waitForTimeout(200);
    const stick = await page.evaluate(() => { const r = document.querySelector(".blog-toolbar").getBoundingClientRect(); return { top: Math.round(r.top), scrollY: Math.round(scrollY), h: Math.round(r.height), vh: innerHeight }; });
    check(`editor toolbar, ${label} ${scheme}: after scrolling a long post the toolbar is still at the top of the screen`, stick.scrollY > 300 && stick.top >= 0 && stick.top <= 2, JSON.stringify(stick));
    // Phone only (the approved design "Phone / Editor, keyboard open"): while typing, the toolbar is one scrolling row docked above the keyboard and follows it.
    // A headless browser has no keyboard, so the visual viewport is given a keyboard-sized shrink.
    await page.evaluate(() => { const t = new EventTarget(); t.height = innerHeight - 300; t.offsetTop = 0; Object.defineProperty(window, "visualViewport", { value: t, configurable: true }); window.__vv = t; document.querySelector(".ProseMirror").blur(); window.scrollTo(0, 0); });
    await page.waitForTimeout(150);
    await page.focus(".ProseMirror");
    await page.waitForTimeout(200);
    const dock = () => page.evaluate(() => {
      const b = document.querySelector(".blog-toolbar"), r = b.getBoundingClientRect(), cs = getComputedStyle(b);
      const btns = [...b.querySelectorAll("button")].map((x) => x.getBoundingClientRect());
      const prose = document.querySelector(".ProseMirror");
      let lineAbove = false;
      if (prose) {
        const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n && !lineAbove; n = walker.nextNode()) {
          if (!n.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const q of range.getClientRects()) if (q.width > 1 && q.height > 1 && q.top >= 0 && q.bottom <= r.top + 1) { lineAbove = true; break; }
        }
      }
      return { docked: b.classList.contains("blog-toolbar-docked"), position: cs.position, grid: cs.display === "grid", bottom: Math.round(innerHeight - r.bottom), height: Math.round(r.height), short: btns.filter((x) => x.height < 43.5).length, scrolls: b.scrollWidth > b.clientWidth, allVisible: btns.length >= 11 && btns.every((x) => x.width > 0 && x.height > 0 && x.left >= r.left - 1 && x.right <= r.right + 1 && x.top >= r.top - 1 && x.bottom <= r.bottom + 1 && x.left >= 0 && x.right <= innerWidth), lineAbove, left: Math.round(r.left), right: Math.round(r.right), vw: innerWidth };
    });
    const d1 = await dock();
    if (w <= 640) {
      check(`editor toolbar, ${label} ${scheme}: while typing on a phone the toolbar wraps on a grid directly above the keyboard, all buttons visible, no sideways scroll, a text line visible above it`, d1.docked && d1.position === "fixed" && Math.abs(d1.bottom - 300) <= 2 && d1.grid && !d1.scrolls && d1.allVisible && d1.lineAbove && d1.height <= 112 && d1.short === 0 && d1.left === 0 && d1.right === d1.vw, JSON.stringify(d1));
      await page.evaluate(() => { window.__vv.height = innerHeight - 250; window.__vv.dispatchEvent(new Event("resize")); });
      await page.waitForTimeout(100);
      const d2 = await dock();
      await page.getByRole("button", { name: "Bold", exact: true }).click();
      await page.waitForTimeout(150);
      const d3 = await dock();
      check(`editor toolbar, ${label} ${scheme}: it follows the keyboard when it changes size, and a tap on a button keeps it docked`, Math.abs(d2.bottom - 250) <= 2 && d3.docked && Math.abs(d3.bottom - 250) <= 2, JSON.stringify({ d2, d3 }));
      await page.screenshot({ path: path.join(outDir, `editor-toolbar-docked-${label}-${scheme}.png`), fullPage: false });
      await page.evaluate(() => document.querySelector(".ProseMirror").blur());
      await page.waitForTimeout(150);
      const d4 = await dock();
      check(`editor toolbar, ${label} ${scheme}: when the text loses focus the toolbar goes back to the top of the draft`, !d4.docked && d4.position !== "fixed", JSON.stringify(d4));
    } else {
      check(`editor toolbar, ${label} ${scheme}: on a wide screen the toolbar is never docked`, !d1.docked, JSON.stringify(d1));
    }
    await page.screenshot({ path: path.join(outDir, `editor-toolbar-${label}-${scheme}.png`), fullPage: true });
    check(`editor toolbar, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.join("|").slice(0, 200));
    await ctx.close();
  }
}

// ONLY=ai-editor: "Check with the editor" (spec 006, US3) in a real browser at 320, 390, 820 and 1280 px, light and dark: the button and the panel, the
// progress, the suggestions beside (or below) the draft; accepting changes only that passage and can be undone, rejecting changes nothing, a passage that
// no longer fits says so; the draft is unchanged until an accept; nothing overlaps; every target is at least 44 px on a phone.
async function aiEditor(browser) {
  const body = (page) => page.evaluate(() => document.querySelector(".ProseMirror").innerText.replace(/\s+/g, " ").trim());
  for (const [label, w, h, scheme] of [["narrow", 320, 640, "light"], ["phone", 390, 844, "dark"], ["tablet", 820, 1180, "light"], ["desktop", 1280, 800, "dark"]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    state.blogCheck = true;
    state.ai = { phase: "idle", decisions: [], edits: [
      { id: eid(1), kind: "replace", part: 1, anchor: "Running your own assistant sounds cheap until the bill arrives.", original: "sounds cheap until the bill arrives", proposed: "looks cheap until the first bill", reason: "Shorter.", decision: "open" },
      { id: eid(2), kind: "insert", part: 0, anchor: "Hardware", original: "", proposed: "A small server is enough for one person.\n\nIt still needs power and cooling.", reason: "Builds on your points.", decision: "open" },
      { id: eid(3), kind: "replace", part: 2, anchor: "A closing paragraph about the hosting costs.", original: "words that are not there", proposed: "x", reason: "Never applies.", decision: "open" },
    ] };
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + `/blog/${BLOG_ID}`);
      await page.waitForSelector("[contenteditable=true]", { timeout: 8000 });
      await page.focus("[contenteditable=true]");
      await page.keyboard.press("Control+a"); await page.keyboard.press("Backspace");
      await page.keyboard.type("## Hardware\nRunning your own assistant sounds cheap until the bill arrives.\nA closing paragraph about the hosting costs.", { delay: 2 });
      const original = await body(page);
      const open = page.getByRole("button", { name: "Check with the editor" });
      check(`ai editor, ${label} ${scheme}: the editor offers "Check with the editor" when checking is available`, (await open.count()) === 1);
      await open.click();
      await page.waitForSelector(".blog-panel", { timeout: 5000 });
      await page.getByRole("button", { name: "Check my post" }).click();
      await page.locator(".step-current", { hasText: "Looking things up" }).waitFor({ timeout: 5000 }); // (the first moment, before the server answers, shows reading)
      const steps = await page.evaluate(() => ({ cur: document.querySelector(".step-current")?.textContent, live: document.querySelector(".blog-panel [aria-live=polite]")?.textContent }));
      check(`ai editor, ${label} ${scheme}: the panel shows the step the check is in`, /Looking things up/.test(steps.cur ?? "") && steps.live === "Looking things up", JSON.stringify(steps));
      check(`ai editor, ${label} ${scheme}: nothing in the draft changed while the check ran`, (await body(page)) === original);
      await page.screenshot({ path: path.join(outDir, `ai-editor-progress-${label}-${scheme}.png`), fullPage: false });
      state.ai.phase = "ready";
      await page.waitForSelector(".suggestion", { timeout: 6000 });
      // The sheet (a phone) covers the bottom of the page: never the bar or Publish, and the toolbar can be scrolled clear of it (it follows the page, and the page keeps room under the sheet).
      const hit = (a, b) => !!a && !!b && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
      const top1 = await page.evaluate(() => { const r = (sel) => document.querySelector(sel)?.getBoundingClientRect(); const p = r(".blog-panel"); return { bar: JSON.parse(JSON.stringify(r(".blog-bar") ?? {})), pub: JSON.parse(JSON.stringify(r("[data-publish]") ?? {})), panel: JSON.parse(JSON.stringify(p ?? {})), scrollY: scrollY }; });
      await page.evaluate(() => { window.scrollTo(0, 0); });
      await page.waitForTimeout(100);
      const first = await page.evaluate(() => { const r = (sel) => { const q = document.querySelector(sel)?.getBoundingClientRect(); return q ? { left: q.left, right: q.right, top: q.top, bottom: q.bottom } : null; }; return { bar: r(".blog-bar"), pub: r("[data-publish]"), panel: r(".blog-panel") }; });
      await page.evaluate(() => { document.querySelector(".blog-toolbar").scrollIntoView({ block: "start" }); });
      await page.waitForTimeout(100);
      const lay = await page.evaluate(({ first, w: devW }) => {
        const r = (sel) => { const q = document.querySelector(sel)?.getBoundingClientRect(); return q ? { left: q.left, right: q.right, top: q.top, bottom: q.bottom } : null; };
        const hit = (a, b) => !!a && !!b && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        const panel = r(".blog-panel"), bar2 = r(".blog-toolbar");
        const els = [...document.querySelectorAll(".blog-panel button, .blog-toolbar button")].filter((e) => { const q = e.getBoundingClientRect(); return q.width > 0 && q.height > 0; });
        let overlap = 0;
        for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) if (hit(els[i].getBoundingClientRect(), els[j].getBoundingClientRect())) overlap++;
        const panelBtns = [...document.querySelectorAll(".blog-panel button")].filter((e) => e.getBoundingClientRect().width > 0);
        const closeBtns = panelBtns.filter((b) => /Close/i.test((b.getAttribute("aria-label") ?? b.textContent ?? "").trim()));
        const cs = getComputedStyle(document.querySelector(".blog-panel"));
        return { panelOverBar: hit(first.panel, first.bar), panelOverToolbar: hit(panel, bar2), panelOverPublish: hit(first.panel, first.pub), overlap, short: panelBtns.filter((b) => b.getBoundingClientRect().height < 43.5).length, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, widened: innerWidth - devW, cards: document.querySelectorAll(".suggestion").length, gone: document.querySelectorAll(".suggestion-gone").length, head: document.querySelector("#blog-panel-h")?.textContent, position: cs.position, topRadius: cs.borderTopLeftRadius, closeButtons: closeBtns.length, closeLabelled: closeBtns.length === 1 && closeBtns.every((b) => !!((b.getAttribute("aria-label") ?? "").trim() || (b.textContent ?? "").trim())), sheet: innerWidth < 1200 };
      }, { first, w });
      void top1; void hit;
      check(`ai editor, ${label} ${scheme}: the panel is the design's (a bottom sheet with rounded corners on a phone, a side panel on a wide screen) with one labelled Close`, lay.position === "fixed" && (!lay.sheet || parseFloat(lay.topRadius) >= 16) && lay.closeButtons === 1 && lay.closeLabelled, JSON.stringify(lay));
      check(`ai editor, ${label} ${scheme}: three suggestions, the one about missing words says it no longer applies; the panel covers neither the bar, the toolbar (scrolled clear) nor Publish`, lay.cards === 3 && lay.gone === 1 && !lay.panelOverBar && !lay.panelOverToolbar && !lay.panelOverPublish && lay.head === "Suggestions (3)", JSON.stringify(lay));
      check(`ai editor, ${label} ${scheme}: no button overlaps another, targets are at least 44 px, the page fits`, lay.overlap === 0 && lay.short === 0 && lay.overflowX <= 0 && lay.widened <= 0, JSON.stringify(lay));
      await page.screenshot({ path: path.join(outDir, `ai-editor-suggestions-${label}-${scheme}.png`), fullPage: false });
      check(`ai editor, ${label} ${scheme}: the draft is still exactly as written before any accept`, (await body(page)) === original);
      await page.getByRole("button", { name: "Accept suggestion 1" }).click();
      await page.waitForSelector(".suggestion-accepted", { timeout: 5000 });
      const afterAccept = await body(page);
      check(`ai editor, ${label} ${scheme}: accepting changed only that passage`, afterAccept === original.replace("sounds cheap until the bill arrives", "looks cheap until the first bill"), afterAccept);
      await page.getByRole("button", { name: "Undo suggestion 1" }).click();
      await page.waitForSelector(".suggestion-undone", { timeout: 5000 });
      check(`ai editor, ${label} ${scheme}: Undo brought the passage back`, (await body(page)) === original);
      await page.getByRole("button", { name: "Reject suggestion 2" }).click();
      await page.waitForSelector(".suggestion-rejected", { timeout: 5000 });
      check(`ai editor, ${label} ${scheme}: rejecting changed nothing, and the server heard both choices`, (await body(page)) === original && state.ai.decisions.includes("22:rejected"), JSON.stringify(state.ai.decisions));
      const insertAt = page.getByRole("button", { name: /Accept suggestion/ });
      check(`ai editor, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.join("|").slice(0, 200));
      void insertAt;
      await ctx.close();
    } finally { state.ai = null; state.blogCheck = false; }
  }
}

// ONLY=admin-posts: the administrator's Posts screens and the author's side of a takedown (spec 004) in a real browser at 320, 390, 820 and
// 1280 px, light and dark. The list, a post, the take-down form and the restore; a takedown seen by the author as a list row, a one-time
// banner that goes away for good, and an editor whose Publish is blocked. Every page fits the device and raises no console error.
const pid = (n) => String(n).padStart(32, "0");
const freshPosts = () => [
  { id: pid(1), slug: "home-lab", title: "How I set up a home lab on a mini PC", summary: "Notes from a weekend of cables, one stubborn BIOS and a very quiet fan.", authorName: "Sari Wulandari", publishedAt: "2026-11-08T01:00:00Z", state: "visible", takedown: null },
  { id: pid(2), slug: "long", title: "A very long post title that keeps going so we can see how it wraps in the table on a small screen", summary: "Hidden from visitors because the author's account is suspended.", authorName: "Someone With A Very Long Display Name Indeed", publishedAt: "2026-10-30T01:00:00Z", state: "hidden_account", takedown: null },
  { id: pid(3), slug: "flights", title: "Cheap flights are a lie", summary: "", authorName: "Bima Prakoso", publishedAt: "2026-11-03T01:00:00Z", state: "taken_down", takedown: { at: "2026-11-09T00:00:00Z", reason: "Advertising a booking site", byName: "Admin" } },
];
// No two buttons (or a button and a link) may draw over each other: within each group of controls, no pair of boxes may intersect.
const overlaps = (page) => page.evaluate(() => {
  const out = [];
  for (const g of document.querySelectorAll(".confirm, .actions, .filters, .search, .takedown-notice, .blog-row-end, .blog-bar, .admin-nav")) {
    const els = [...g.querySelectorAll("button, a, input, textarea")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
      if (els[i].contains(els[j]) || els[j].contains(els[i])) continue;
      const a = els[i].getBoundingClientRect(), b = els[j].getBoundingClientRect();
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) out.push(`${(els[i].textContent || els[i].tagName).trim().slice(0, 20)} x ${(els[j].textContent || els[j].tagName).trim().slice(0, 20)}`);
    }
  }
  return out;
});
async function adminPosts(browser) {
  const fits = (page, w) => page.evaluate((devW) => ({ widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth }), w);
  for (const [label, w, h, scheme] of [["narrow", 320, 640, "light"], ["phone", 390, 844, "dark"], ["tablet", 820, 1180, "light"], ["desktop", 1280, 800, "dark"]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    state.admin = true; state.posts = freshPosts();
    try {
      let { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/admin/posts");
      await page.waitForSelector(".admin-table tbody tr", { timeout: 8000 }).catch(() => {});
      const rows = await page.locator(".admin-table tbody tr").count();
      const badges = await page.locator(".admin-table .badge").allTextContents();
      const nav = await page.evaluate(() => [...document.querySelectorAll(".admin-nav a")].filter((a) => { const r = document.createRange(); r.selectNodeContents(a); return new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1; }).map((a) => a.textContent));
      let f = await fits(page, w);
      check(`admin posts list, ${label} ${scheme}: three posts with their states, the nav does not break, the page fits`, rows === 3 && badges.join("|") === "Visible|Hidden · account|Taken down" && nav.length === 0 && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ rows, badges, nav, ...f }));
      check(`admin posts list, ${label} ${scheme}: no button draws over another`, (await overlaps(page)).length === 0, JSON.stringify(await overlaps(page)));
      await page.screenshot({ path: path.join(outDir, `admin-posts-${label}-${scheme}.png`), fullPage: true });
      await page.getByRole("button", { name: "Taken down" }).click();
      await page.waitForTimeout(300);
      check(`admin posts list, ${label} ${scheme}: the Taken down filter narrows to one`, (await page.locator(".admin-table tbody tr").count()) === 1);
      await page.goto(base + `/admin/posts/${pid(1)}`);
      await page.waitForSelector(".admin-post-content", { timeout: 8000 }).catch(() => {});
      await page.getByRole("button", { name: "Take down" }).click();
      await page.getByLabel("Reason (required, shown to the author)").fill("Spam");
      f = await fits(page, w);
      const formShown = await page.getByRole("form", { name: "Confirm: Take down" }).isVisible();
      check(`admin post, ${label} ${scheme}: the take-down form opens under the button, with its reason box, and the page fits`, formShown && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ formShown, ...f }));
      check(`admin post, ${label} ${scheme}: no button draws over another (Take down, Confirm, Cancel)`, (await overlaps(page)).length === 0, JSON.stringify(await overlaps(page)));
      await page.screenshot({ path: path.join(outDir, `admin-post-takedown-${label}-${scheme}.png`), fullPage: true });
      await page.getByRole("button", { name: "Confirm take down" }).click();
      await page.waitForSelector(".notice-card.taken", { timeout: 8000 }).catch(() => {});
      const restoreBtn = await page.getByRole("button", { name: "Restore" }).count();
      check(`admin post, ${label} ${scheme}: after the takedown the post shows who, why, and Restore`, restoreBtn === 1 && (await page.locator(".notice-card.taken").count()) === 1);
      await page.getByRole("button", { name: "Restore" }).click();
      await page.getByRole("button", { name: "Confirm restore" }).click();
      await page.waitForTimeout(400);
      check(`admin post, ${label} ${scheme}: a restore puts it back (Take down is offered again)`, (await page.getByRole("button", { name: "Take down" }).count()) === 1);
      check(`admin posts, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
      await ctx.close();
    } finally { state.admin = false; state.posts = null; }
    // The author's side: the banner once, the list row, the editor.
    state.takedown = true; state.notices = [{ postId: BLOG_ID, title: "Self-hosting an assistant", reason: "Advertising a booking site. See the community rules.", at: "2026-11-09T00:00:00Z" }];
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/");
      await page.waitForSelector(".takedown-notice", { timeout: 8000 }).catch(() => {});
      const shown = await page.locator(".takedown-notice").count();
      let f = await fits(page, w);
      check(`takedown banner, ${label} ${scheme}: shown once with the reason, and the page fits`, shown === 1 && (await page.locator(".takedown-notice").textContent()).includes("Advertising a booking site") && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ shown, ...f }));
      check(`takedown banner, ${label} ${scheme}: its buttons do not draw over each other or the text`, (await overlaps(page)).length === 0, JSON.stringify(await overlaps(page)));
      await page.screenshot({ path: path.join(outDir, `takedown-banner-${label}-${scheme}.png`) });
      await page.getByRole("button", { name: "Got it" }).click();
      await page.waitForTimeout(300);
      await page.reload();
      await page.waitForTimeout(800);
      check(`takedown banner, ${label} ${scheme}: dismissed, it does not come back after a reload`, (await page.locator(".takedown-notice").count()) === 0);
      await page.goto(base + "/blog");
      await page.waitForSelector(".blog-rows", { timeout: 8000 }).catch(() => {});
      const row = await page.locator(".chip-taken-down").count();
      f = await fits(page, w);
      check(`my posts, ${label} ${scheme}: the taken-down post says Taken down with its reason, and the page fits`, row === 1 && (await page.locator(".blog-takedown-why").count()) === 1 && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ row, ...f }));
      check(`my posts, ${label} ${scheme}: the row's chip and buttons do not draw over each other`, (await overlaps(page)).length === 0, JSON.stringify(await overlaps(page)));
      await page.screenshot({ path: path.join(outDir, `takedown-list-${label}-${scheme}.png`), fullPage: true });
      await page.goto(base + `/blog/${BLOG_ID}`);
      await page.waitForSelector(".blog-takedown", { timeout: 8000 }).catch(() => {});
      const blocked = await page.evaluate(() => ({ disabled: document.querySelector("[data-publish]")?.disabled, note: !!document.querySelector(".blog-takedown") }));
      f = await fits(page, w);
      check(`editor, ${label} ${scheme}: Publish is disabled and the takedown is explained, the page fits`, blocked.disabled === true && blocked.note && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ ...blocked, ...f }));
      check(`editor, ${label} ${scheme}: the top bar buttons do not draw over each other`, (await overlaps(page)).length === 0, JSON.stringify(await overlaps(page)));
      await page.screenshot({ path: path.join(outDir, `takedown-editor-${label}-${scheme}.png`) });
      check(`takedown author side, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
      await ctx.close();
    } finally { state.takedown = false; state.notices = []; }
  }
}

// ONLY=blog-discovery: the doors to the public blog (spec 003) in a real browser at 320, 390, 820 and 1280 px, light and dark. A visitor's
// sign-in page and a pending account's waiting screen show the three latest posts as cards, the Read the blog button and keep the sign-in
// action first; the chat rail and menu offer Read the blog (for a user with and without writing) without pushing the history down; the public
// list searches, pages and falls back. Every page fits the device, and the only console error allowed is the visitor's one 401 from /api/me.
async function blogDiscovery(browser) {
  const only401 = (errs, n401) => errs.filter((e) => !(n401-- > 0 && /status of 401/.test(e)));
  const fits = (page, w) => page.evaluate((devW) => ({ widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth }), w);
  for (const [label, w, h, scheme] of [["narrow", 320, 640, "light"], ["phone", 390, 844, "dark"], ["tablet", 820, 1180, "light"], ["desktop", 1280, 800, "dark"]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    // 1. A visitor on the sign-in page.
    state.visitor = true;
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/");
      await page.waitForSelector(".edition a.article", { timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(500); // the cards have eased in
      const cards = await page.locator(".edition a.article").count();
      const read = await page.locator('a.blog-link[href="/b"]').count();
      const signin = await page.locator('a.signin-action[href="/api/auth/google/start"]').count();
      const order = await page.evaluate(() => { const b = [...document.querySelectorAll(".entry-main .signin-action, .entry-main .edition a.article")]; return b.map((a) => a.textContent.trim()); });
      const f = await fits(page, w);
      check(`blog discovery sign-in, ${label} ${scheme}: one latest-post card, the secondary Read the blog link, the sign-in action first, and the page fits the device`,
        cards === 1 && read === 1 && signin === 1 && /Sign in/.test(order[0] || "") && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ cards, read, signin, order, ...f }));
      await page.screenshot({ path: path.join(outDir, `discovery-signin-${label}-${scheme}.png`) });
      const href = await page.locator(".edition a.article").first().getAttribute("href");
      check(`blog discovery sign-in, ${label} ${scheme}: a card opens its post`, href === "/b/disc-1" || /^\/b\//.test(href || ""), String(href));
      check(`blog discovery sign-in, ${label} ${scheme}: no console error beyond the visitor's 401, no off-origin request`, only401(consoleErrors, 1).length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
      await ctx.close();
    } finally { state.visitor = false; }
    // 2. A pending account on the waiting screen.
    state.meState = "PENDING";
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/");
      await page.waitForSelector(".edition a.article", { timeout: 8000 }).catch(() => {});
      const cards = await page.locator(".edition a.article").count();
      const read = await page.locator('a.blog-link[href="/b"]').count();
      const chatControls = await page.locator("textarea, .composer").count();
      const f = await fits(page, w);
      check(`blog discovery waiting screen, ${label} ${scheme}: the card and Read the blog show, there is no chat, the page fits`, cards === 1 && read === 1 && chatControls === 0 && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ cards, read, chatControls, ...f }));
      await page.screenshot({ path: path.join(outDir, `discovery-waiting-${label}-${scheme}.png`) });
      check(`blog discovery waiting screen, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
      await ctx.close();
    } finally { state.meState = "ACTIVE"; }
    // 3. The chat: Read the blog in the rail (or the menu on a phone), for a writer and for a user without writing.
    for (const noWriting of [false, true]) {
      state.noWriting = noWriting;
      try {
        const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
        await page.goto(base + "/");
        await page.waitForSelector("nav.side", { timeout: 8000, state: "attached" });
        await page.waitForTimeout(600);
        if (w < 500) {
          await page.getByRole("button", { name: "Open sidebar" }).click();
          await page.getByRole("button", { name: "Menu" }).first().click();
        }
        const where = w < 500 ? "#bar-actions" : "nav.side";
        const entry = page.locator(where).getByRole("button", { name: "Read the blog" });
        const n = await entry.count();
        const posts = await page.locator(where).getByRole("button", { name: "Blog posts" }).count();
        const f = await fits(page, w);
        check(`blog discovery chat, ${label} ${scheme}, ${noWriting ? "without" : "with"} writing: Read the blog is offered${noWriting ? ", Blog posts is not" : " beside Blog posts"}, the page fits`, n === 1 && posts === (noWriting ? 0 : 1) && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ n, posts, ...f }));
        if (w >= 500) {
          const top = await page.evaluate(() => { const r = document.querySelector("nav.side .search-panel, nav.side section")?.getBoundingClientRect(); return r ? Math.round(r.top) : -1; });
          check(`blog discovery chat, ${label} ${scheme}: the rail entry adds no row (search stays at ${top}px)`, top > 0 && top < 190, String(top));
        }
        await page.screenshot({ path: path.join(outDir, `discovery-chat-${label}-${scheme}-${noWriting ? "nowrite" : "write"}.png`) });
        check(`blog discovery chat, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
        await ctx.close();
      } finally { state.noWriting = false; }
    }
    // 4. The public list for a signed-in reader: search, Show more, Back to Antares.
    state.manyPosts = true;
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/b");
      await page.waitForSelector(".blog-cards .blog-card", { timeout: 8000 });
      await page.waitForTimeout(500);
      const first = await page.locator(".blog-card").count();
      const back = await page.getByRole("link", { name: "Back to chat" }).count();
      await page.screenshot({ path: path.join(outDir, `discovery-list-first-${label}-${scheme}.png`), fullPage: true });
      await page.getByRole("button", { name: "Show more" }).click();
      await page.locator(".blog-card").nth(20).waitFor({ timeout: 5000 }).catch(() => {});
      const more = await page.locator(".blog-card").count();
      await page.getByRole("searchbox", { name: "Search posts" }).fill("post 7");
      await page.waitForTimeout(700);
      const hits = await page.locator(".blog-card").count();
      await page.getByRole("searchbox", { name: "Search posts" }).fill("nothing like this");
      await page.waitForTimeout(700);
      const none = await page.getByText("No posts match").count();
      await page.getByRole("button", { name: "Clear" }).click();
      await page.locator(".blog-card").first().waitFor({ timeout: 5000 }).catch(() => {});
      const top = await page.evaluate(() => { window.scrollTo(0, 0); return { display: getComputedStyle(document.body).display, headerTop: Math.round(document.querySelector(".blog-public-head")?.getBoundingClientRect().top ?? -1) }; });
      check(`blog discovery list, ${label} ${scheme}: the page hangs from the top of the screen (not centred in a grid that can leave a band above a short page)`, top.display !== "grid" && top.headerTop === 0, JSON.stringify(top));
      const f = await fits(page, w);
      check(`blog discovery list, ${label} ${scheme}: 20 posts, Show more adds the next page, a search narrows it, no match is said, Clear restores it, Back to chat is there`,
        first === 20 && more === 40 && hits === 1 && none > 0 && back === 1 && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ first, more, hits, none, back, ...f }));
      await page.screenshot({ path: path.join(outDir, `discovery-list-${label}-${scheme}.png`), fullPage: true });
      await page.goto(base + "/blog");
      await page.waitForSelector(".blog-rows, .blog-empty", { timeout: 8000 }).catch(() => {});
      const mine = await page.evaluate(() => ({ display: getComputedStyle(document.body).display, rootTop: Math.round(document.getElementById("root").firstElementChild.getBoundingClientRect().top) }));
      check(`blog workspace, ${label} ${scheme}: the page hangs from the top of the screen, no band of dots above it`, mine.display !== "grid" && mine.rootTop === 0, JSON.stringify(mine));
      check(`blog discovery list, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
      await ctx.close();
    } finally { state.manyPosts = false; }
  }
}

// Short and landscape screens: the sign-in and waiting pages hold a tall strip now, so on a short viewport the top must not be cut off (a
// centred grid cannot scroll upward), the page must scroll to its last button, and an unbroken long name or title must not push it sideways.
async function blogDiscoveryShort(browser) {
  for (const [label, w, h] of [["short phone", 390, 520], ["very short", 320, 420], ["landscape", 568, 320], ["tablet landscape", 1024, 600]]) {
    for (const meState of ["", "PENDING"]) {
      state.visitor = meState === ""; state.meState = meState || "ACTIVE";
      try {
        const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: w, height: h }, ...(w < 700 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
        await page.goto(base + "/");
        await page.waitForSelector(".edition a.article", { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(500);
        const m = await page.evaluate((devW) => {
          const top = document.querySelector(".entry h1")?.getBoundingClientRect().top ?? -1;
          const btn = document.querySelector(".edition a.article");
          window.scrollTo(0, document.documentElement.scrollHeight);
          const b = btn ? btn.getBoundingClientRect() : { bottom: 99999 };
          const cards = [...document.querySelectorAll(".edition a.article")].map((a) => { const r = a.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; });
          return { widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, top, btnBottom: Math.round(b.bottom), vh: innerHeight, cardsInside: cards.every(Boolean), cards: cards.length };
        }, w);
        check(`blog discovery ${meState ? "waiting" : "sign-in"}, ${label} ${w}x${h}: nothing sideways, the top is not cut off, the last button can be scrolled to, every card is inside`,
          m.widened <= 0 && m.overflowX <= 0 && m.top >= 0 && m.btnBottom <= m.vh && m.cardsInside && m.cards === 1, JSON.stringify(m));
        await page.screenshot({ path: path.join(outDir, `discovery-short-${meState ? "waiting" : "signin"}-${w}x${h}.png`), fullPage: true });
        await ctx.close();
      } finally { state.visitor = false; state.meState = "ACTIVE"; }
    }
  }
}

// ONLY=entry: Scorpius entry screens (audit J): sign-in, waiting and empty chat at 1440x900 and 390x844, light
// and dark, matching mockups/a-*.png, plus sign-in on short phones (Google button fully visible without scrolling).
async function entryScreens(browser) {
  state.entryPost = true;
  const CTA = { "desktop": 597, "phone": 503, "390x520": 327, "320x420": 285, "568x320": 194 };
  const WAIT = { "desktop": 613, "phone": 521 };
  const HOME = { desktop: { sky: 191, h1: 362, composer: 453, starters: 627 }, phone: { sky: 201, h1: 342, composer: 400, starters: 564 } };
  const only401 = (errs) => errs.filter((e) => !/status of 401/.test(e));
  const fits = (page, w) => page.evaluate((devW) => ({ widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, scrollHeight: document.documentElement.scrollHeight, vh: innerHeight }), w);
  const boxOf = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
  for (const [label, w, h] of [["desktop", 1440, 900], ["phone", 390, 844]]) {
    for (const scheme of ["light", "dark"]) {
      // 1. Empty chat.
      state.emptyList = true;
      try {
        const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: w, height: h }, colorScheme: scheme, ...(label === "phone" ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
        await page.goto(base + "/");
        await page.waitForSelector(".chat-home .write .composer", { timeout: 8000 });
        await page.waitForTimeout(300);
        const m = await page.evaluate((devW) => {
          const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
          const starters = [...document.querySelectorAll(".chat-home .write .starters button")];
          const rects = starters.map((b) => b.getBoundingClientRect());
          let overlap = 0;
          for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) { const a = rects[i], b = rects[j]; if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlap++; }
          return {
            widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            scrollHeight: document.documentElement.scrollHeight, vh: innerHeight,
            sky: box(".chat-home .write .sky"), h1: box(".chat-home .write h1"), composer: box(".chat-home .write .composer"), starters: box(".chat-home .write .starters"),
            h1Text: document.querySelector(".chat-home .write h1")?.textContent?.trim(), artHidden: document.querySelector(".chat-home .write .sky")?.getAttribute("aria-hidden") === "true",
            starterCount: starters.length, starterClipped: starters.filter((b) => b.scrollWidth > b.clientWidth + 1 || b.scrollHeight > b.clientHeight + 1).map((b) => b.textContent.trim()), overlap,
            pane: box(".pane"), side: getComputedStyle(document.querySelector(".side") ?? document.body).display,
          };
        }, w);
        await page.screenshot({ path: path.join(outDir, `entry-home-${label}-${scheme}.png`) });
        const near = (v, ref) => v != null && Math.abs(v - ref) <= 4;
        check(`entry home, ${label} ${scheme}: art, heading, composer and all starters are visible, centred at the mockup positions, and the page fits`,
          m.h1Text === "What can I help with?" && m.artHidden && m.sky && m.sky.width > 100 && m.sky.height > 40 && m.h1 && m.composer && m.starters && m.starterCount === 4 && m.starterClipped.length === 0 && m.overlap === 0 && m.widened <= 0 && m.overflowX <= 0 && m.composer.left >= m.pane.left - 1 && m.composer.right <= m.pane.right + 1 && near(m.sky.top, HOME[label].sky) && near(m.h1.top, HOME[label].h1) && near(m.composer.top, HOME[label].composer) && near(m.starters.top, HOME[label].starters),
          JSON.stringify(m));
        check(`entry home, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
        await ctx.close();
      } finally { state.emptyList = false; }
      // 2. Sign-in.
      state.visitor = true;
      try {
        const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: w, height: h }, colorScheme: scheme, ...(label === "phone" ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
        await page.goto(base + "/");
        await page.waitForSelector(".entry .signin-action", { timeout: 8000 });
        await page.waitForSelector(".edition a.article", { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(350);
        const m = await page.evaluate((devW) => {
          const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
          const cta = box(".entry .signin-action"), sky = box(".entry .sky"), h1 = box(".entry .welcome h1"), card = box(".edition a.article"), intro = box(".entry .intro"), privacy = box(".entry .privacy");
          return { widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, scrollHeight: document.documentElement.scrollHeight, vh: innerHeight,
            cta, ctaBottom: cta?.bottom, sky, h1, h1Text: document.querySelector(".entry .welcome h1")?.textContent?.trim(), card, intro, privacy,
            order: cta && h1 && privacy && card ? h1.bottom < intro.top + 1 && intro.bottom <= cta.top + 1 && cta.bottom <= privacy.top + 1 && privacy.bottom < card.top : false,
            glass: getComputedStyle(document.querySelector(".entry .signin-action")).backgroundColor, cardText: card ? Math.round(card.width) : 0 };
        }, w);
        await page.screenshot({ path: path.join(outDir, `entry-signin-${label}-${scheme}.png`) });
        check(`entry sign-in, ${label} ${scheme}: sky, heading, intro, Google action, privacy and latest post in order; Google action at the reference position (bottom ${CTA[label]}px ±4)`,
          m.h1Text === "Sign in to Antares" && m.sky && m.sky.width > 100 && m.h1 && m.intro && m.cta && m.privacy && m.card && m.order && m.cardText > 250 && Math.abs(m.ctaBottom - CTA[label]) <= 4 && m.widened <= 0 && m.overflowX <= 0,
          JSON.stringify({ ...m, ctaBottom: Math.round(m.ctaBottom * 10) / 10 }));
        check(`entry sign-in, ${label} ${scheme}: no console error beyond the visitor's 401, no off-origin request`, only401(consoleErrors).length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
        await ctx.close();
      } finally { state.visitor = false; }
      // 3. Waiting for approval.
      state.meState = "PENDING";
      try {
        const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: w, height: h }, colorScheme: scheme, ...(label === "phone" ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
        await page.goto(base + "/");
        await page.waitForSelector(".entry .wait-actions .signin-action", { timeout: 8000 });
        await page.waitForSelector(".edition a.article", { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(350);
        const m = await page.evaluate((devW) => {
          const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
          const refresh = box(".entry .wait-actions .signin-action"), sky = box(".entry .sky"), h1 = box(".entry .welcome h1"), card = box(".edition a.article"), signout = box(".entry .wait-actions .blog-link"), intro = box(".entry .intro");
          const idEl = document.querySelector(".entry .welcome > .identity");
          const identity = idEl ? { ...(box(".entry .welcome > .identity")), margin: parseFloat(getComputedStyle(idEl).marginTop) || 0 } : null;
          return { widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, scrollHeight: document.documentElement.scrollHeight, vh: innerHeight,
            refresh, refreshBottom: refresh?.bottom, sky, h1, h1Text: document.querySelector(".entry .welcome h1")?.textContent?.trim(), card, signout, intro, identity,
            order: refresh && h1 && intro && card ? h1.bottom < intro.top + 1 && intro.bottom <= refresh.top + 1 && refresh.bottom <= card.top : false };
        }, w);
        await page.screenshot({ path: path.join(outDir, `entry-waiting-${label}-${scheme}.png`) });
        // The required identity line under Refresh and Sign out is absent from the mockup fixture; in the centred
        // frame it lifts the actions by half its height, so the reference allows for it.
        const identityShift = m.identity ? (m.identity.height + m.identity.margin) / 2 : 0;
        check(`entry waiting, ${label} ${scheme}: sky, heading, intro, Refresh and Sign out, identity and latest post in order; Refresh at the mockup position (bottom ${WAIT[label]}px ±4, adjusted for the identity line)`,
          m.h1Text === "Waiting for approval" && m.sky && m.sky.width > 100 && m.h1 && m.intro && m.refresh && m.signout && m.identity && m.card && m.order && Math.abs(m.refreshBottom - (WAIT[label] - identityShift)) <= 4 && m.widened <= 0 && m.overflowX <= 0,
          JSON.stringify({ ...m, refreshBottom: Math.round(m.refreshBottom * 10) / 10, expected: Math.round((WAIT[label] - identityShift) * 10) / 10 }));
        check(`entry waiting, ${label} ${scheme}: no console error or off-origin request`, consoleErrors.length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
        await ctx.close();
      } finally { state.meState = "ACTIVE"; }
    }
  }
  // Short phones: the Google button must be fully visible without scrolling.
  for (const [label, w, h] of [["short phone", 390, 520], ["very short", 320, 420], ["landscape", 568, 320]]) {
    for (const scheme of ["light", "dark"]) {
      state.visitor = true;
      try {
        const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 700 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) });
        await page.goto(base + "/");
        await page.waitForSelector(".entry .signin-action", { timeout: 8000 });
        await page.waitForTimeout(300);
        const m = await page.evaluate((devW) => {
          window.scrollTo(0, 0);
          const b = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
          const cta = b(".entry .signin-action"), h1 = b(".entry .welcome h1"), sky = b(".entry .sky");
          return { widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, scrollX, scrollY, vw: innerWidth, vh: innerHeight, cta, ctaBottom: cta?.bottom, h1, h1Text: document.querySelector(".entry .welcome h1")?.textContent?.trim(), sky };
        }, w);
        await page.screenshot({ path: path.join(outDir, `entry-signin-${w}x${h}-${scheme}.png`) });
        check(`entry sign-in, ${label} ${w}x${h} ${scheme}: the Google button is fully visible without scrolling, nothing sideways or cut off above`,
          m.h1Text === "Sign in to Antares" && m.cta && m.cta.top >= 0 && m.cta.bottom <= m.vh + 0.5 && m.cta.left >= 0 && m.cta.right <= m.vw + 0.5 && m.h1 && m.h1.top >= 0 && m.h1.bottom <= m.vh && m.sky && m.widened <= 0 && m.overflowX <= 0 && m.scrollY === 0 && m.scrollX === 0 && Math.abs(m.ctaBottom - CTA[`${w}x${h}`]) <= 4,
          JSON.stringify({ ...m, ctaBottom: Math.round(m.ctaBottom * 100) / 100 }));
        check(`entry sign-in, ${label} ${w}x${h} ${scheme}: no console error beyond the visitor's 401, no off-origin request`, only401(consoleErrors).length === 0 && external.length === 0, consoleErrors.concat(external).join(" | "));
        await ctx.close();
      } finally { state.visitor = false; }
    }
  }
  state.entryPost = false;
}

// ONLY=runtime-update: the Assistant runtime card on Capabilities at 320, 390, 820 and 1280 px, light and dark: the verified state, the one-click
// update, and the rollout notice. The page fits and nothing unexpected reaches the console or another origin.
async function runtimeUpdate(browser) {
  const fits = (page, w) => page.evaluate((devW) => ({ widened: innerWidth - devW, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth }), w);
  for (const [label, w, h, scheme] of [["narrow", 320, 640, "light"], ["phone", 390, 844, "dark"], ["tablet", 820, 1180, "light"], ["desktop", 1280, 800, "dark"]]) {
    const ctxOpts = { viewport: { width: w, height: h }, colorScheme: scheme, ...(w < 500 ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}) };
    state.admin = true; state.writing = { enabled: true, lost: 0, fail: false };
    try {
      const { ctx, page, consoleErrors, external } = await openPage(browser, ctxOpts);
      await page.goto(base + "/admin/capabilities");
      await page.waitForSelector(".runtime-card", { timeout: 8000 }).catch(() => {});
      const card = () => page.evaluate(() => { const c = document.querySelector(".runtime-card"); const b = c?.querySelector("button"); const r = b?.getBoundingClientRect();
        return { text: c?.textContent ?? "", verified: /Up to date/.test(c?.textContent ?? "") && !/Not verified/.test(c?.textContent ?? ""), targetH: r ? Math.round(r.height) : 0, disabled: b?.disabled }; });
      let c = await card();
      let f = await fits(page, w);
      check(`runtime update, ${label} ${scheme}: verified state and pull target render; the page fits`, c.verified && /ghcr\.io\/example\/runtime:latest/.test(c.text) && f.widened <= 0 && f.overflowX <= 0, JSON.stringify({ ...c, text: c.text.slice(0, 80) }) + JSON.stringify(f));
      check(`runtime update, ${label} ${scheme}: the update button is enabled${w < 500 ? " and at least 44 px tall" : ""}`, c.disabled === false && (w >= 500 || c.targetH >= 44), JSON.stringify(c));
      await page.getByRole("button", { name: "Update all containers" }).click();
      await page.waitForTimeout(400);
      c = await card();
      check(`runtime update, ${label} ${scheme}: the click reports the rollout instead of claiming completion`, /already up to date/.test(c.text) && /2 accounts are recreating/.test(c.text), JSON.stringify({ ...c, text: c.text.slice(0, 80) }));
      await page.screenshot({ path: path.join(outDir, `runtime-update-${label}-${scheme}.png`), fullPage: true });
      f = await fits(page, w);
      check(`runtime update, ${label} ${scheme}: still fits, no unexpected console error or off-origin request`, f.widened <= 0 && f.overflowX <= 0 && consoleErrors.length === 0 && external.length === 0, JSON.stringify(f) + consoleErrors.join("|"));
      await ctx.close();
    } finally { state.admin = false; state.writing = null; }
  }
}


// ONLY=openui-gallery: every program of the OpenUI chat library gallery in a real chat page, at 320/390/768/1440 px,
// light and dark, and 390 px with Larger text (20px root). Every gallery component is measured for drawing, visible
// expected text, chart values, overflow, contrast, touch targets, text overlap, console errors, CSP and off-origin requests.
// It also streams 25 varied programs through the fixture event stream and exercises every control by mouse and keyboard.

const OU_SHOTS = "/tmp/opencode/openui-gallery";

function ouDescribe(el) {
  const tag = el.tagName.toLowerCase();
  const cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || "").trim().split(/\s+/).slice(0, 2).join(".");
  const txt = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 34);
  return tag + (cls ? "." + cls : "") + (txt ? " \"" + txt + "\"" : "");
}

async function measureOpenUICase(args) {
  const { seq, expectText, expectValues, safe, touch, devW } = args;
  const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const ouDescribe = (el) => {
    const tag = el.tagName.toLowerCase();
    const cls = String(el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || "").trim().split(/\s+/).slice(0, 2).join(".");
    const txt = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 34);
    return tag + (cls ? "." + cls : "") + (txt ? ' "' + txt + '"' : "");
  };
  const item = document.querySelector('.vitem[data-vkey="' + seq + '"]') || document.querySelector('[data-vkey="' + seq + '"]');
  const turn = item ? item.querySelector(".turn.assistant") || item : null;
  const block = turn ? turn.querySelector(".ou-block") : null;
  const fallback = turn ? turn.querySelector(".ou-fallback") : null;
  const out = {
    seq, drawn: Boolean(block && !fallback), fallback: Boolean(fallback), fallbackText: fallback ? norm(fallback.textContent).slice(0, 160) : "",
    note: Boolean(turn && turn.querySelector(".ou-note")), partial: /Partial reply/.test(turn ? turn.innerText : ""),
    missingTurn: !turn, expect: [], values: [], lowContrast: [], overlaps: [], overflow: [], small: [],
    images: [], gates: [], queries: [], loadButtons: [], queryStates: [], chartProblems: [], controlProblems: [], textCount: 0,
  };
  if (!block) return out;
  const hiddenAncestor = (el) => {
    if (!el) return true;
    if (el.closest(".sr")) return true;
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      if (n.nodeType !== 1) continue;
      if (n.hasAttribute && n.hasAttribute("hidden")) return true;
      if (n.tagName === "DETAILS" && !n.open && el !== n.querySelector(":scope > summary")) return true;
      const cs = getComputedStyle(n);
      if (cs.display === "none" || cs.visibility === "hidden") return true;
    }
    return false;
  };
  const visible = (el) => {
    if (!el || !el.isConnected || hiddenAncestor(el)) return false;
    const cs = getComputedStyle(el);
    if (Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0.5 && r.height > 0.5;
  };
  const depth = (el) => { let d = 0; for (let n = el; n; n = n.parentElement) d++; return d; };
  let all = [...block.querySelectorAll("*")];

  // ---- expected text: visible text, or a rendered image's alt / accessible label ----
  const scrollAllowedX = (el) => el.closest(".openui-carousel, .openui-carousel-content, .openui-code-block-wrapper, .openui-code-block-syntax-highlighter");
  const clipProblem = (el, rect) => {
    const allowX = Boolean(scrollAllowedX(el));
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      if (p === document.body || p.classList?.contains("log") || p.classList?.contains("vitem")) continue;
      const cs = getComputedStyle(p);
      const r = p.getBoundingClientRect();
      if (!allowX && r.width > 0 && ["hidden", "clip"].includes(cs.overflowX)) {
        if (rect.left < r.left - 1.5 || rect.right > r.right + 1.5) return "horizontal " + cs.overflowX + " by " + ouDescribe(p);
      }
      if (r.height > 0 && ["hidden", "clip"].includes(cs.overflowY)) {
        if (rect.top < r.top - 1.5 || rect.bottom > r.bottom + 1.5) return "vertical " + cs.overflowY + " by " + ouDescribe(p);
      }
    }
    const cs = getComputedStyle(el);
    if (!allowX && ["hidden", "clip"].includes(cs.overflowX) && el.scrollWidth > el.clientWidth + 1) return "clipped in its own box";
    if (["hidden", "clip"].includes(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) return "clipped vertically in its own box";
    return null;
  };
  const loose = (s) => s.replace(/\s+([.,;:!?])/g, "$1");
  const citationStripped = (s) => s.replace(/\s*\[(\d+)\]\s*([.,;:!?])/g, "$2").replace(/\s*\[(\d+)\]\s*/g, " ");
  const searchTarget = (rawTarget, rootEl = block) => {
    const target = norm(rawTarget);
    const variants = [target];
    const stripped = norm(citationStripped(rawTarget));
    if (stripped && stripped !== target) variants.push(stripped);
    if (/^\d{4}-\d{2}-\d{2}$/.test(target)) {
      const d = new Date(target + "T00:00:00");
      if (!Number.isNaN(d.getTime())) {
        variants.push(d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }));
        variants.push(d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }));
      }
    }
    const rootAll = [...rootEl.querySelectorAll("*")];
    let why = "missing";
    for (const variant of variants) {
      const lower = loose(variant).toLowerCase();
      const cands = [];
      for (const el of rootAll) {
        if (["SCRIPT", "STYLE", "TITLE"].includes(el.tagName)) continue;
        if (el.closest(".sr") || hiddenAncestor(el)) continue;
        const isSvg = String(el.namespaceURI || "").includes("svg");
        const text = loose(isSvg ? norm(el.textContent) : norm(el.innerText || el.textContent || ""));
        if (text && text.toLowerCase().includes(lower)) cands.push({ el, len: norm(el.textContent).length, d: depth(el), attr: "" });
        for (const attr of ["alt", "aria-label", "title", "placeholder"]) {
          const v = el.getAttribute && el.getAttribute(attr);
          if (v && loose(norm(v)).toLowerCase().includes(lower)) cands.push({ el, len: norm(v).length + 2000, d: depth(el), attr });
        }
      }
      cands.sort((a, b) => a.len - b.len || b.d - a.d);
      for (const c of cands) {
        if (!visible(c.el)) continue;
        const r = c.el.getBoundingClientRect();
        const clip = clipProblem(c.el, r);
        if (clip) { why = clip; continue; }
        return { ok: true, why: "" };
      }
    }
    return { ok: false, why };
  };
  for (const rawTarget of expectText) {
    const r = searchTarget(rawTarget, block);
    out.expect.push({ target: rawTarget, ok: r.ok, why: r.why });
  }
  const pending = () => out.expect.filter((e) => !e.ok);
  const applyMissing = (rootEl) => {
    for (const e of pending()) {
      const r = searchTarget(e.target, rootEl);
      if (r.ok) { e.ok = true; e.why = ""; } else if (r.why !== "missing") e.why = r.why;
    }
  };
  if (pending().length) {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const press = (el) => {
      const o = { bubbles: true, cancelable: true, button: 0, pointerType: "mouse", isPrimary: true };
      try { el.dispatchEvent(new PointerEvent("pointerdown", o)); } catch {}
      el.dispatchEvent(new MouseEvent("mousedown", o));
      try { el.dispatchEvent(new PointerEvent("pointerup", o)); } catch {}
      el.dispatchEvent(new MouseEvent("mouseup", o));
      el.dispatchEvent(new MouseEvent("click", o));
    };
    const expandState = new Map();
    for (const el of block.querySelectorAll('.openui-accordion-trigger, .openui-foldable-section-trigger')) expandState.set(el, el.getAttribute("aria-expanded"));
    const initialTab = block.querySelector('[role="tab"][aria-selected="true"]');
    for (const tr of [...block.querySelectorAll('.openui-accordion-trigger[aria-expanded="false"], .openui-foldable-section-trigger[aria-expanded="false"]')]) {
      press(tr); await wait(130); applyMissing(block); if (!pending().length) break;
    }
    for (const tab of [...block.querySelectorAll('[role="tab"][aria-selected="false"]')]) {
      press(tab); await wait(130); applyMissing(block); if (!pending().length) break;
    }
    let pagesForward = 0;
    if (pending().length) {
      for (const btn of [...block.querySelectorAll('button[aria-label="Next page"]')]) {
        if (!btn.disabled) { btn.click(); pagesForward++; await wait(120); applyMissing(block); }
        if (!pending().length) break;
      }
    }
    if (pending().length) {
      for (const sel of [...block.querySelectorAll('.openui-select-trigger')]) {
        press(sel); await wait(140);
        const pop = document.querySelector('.openui-select-content') || document.querySelector('[data-radix-popper-content-wrapper]');
        if (pop) applyMissing(pop);
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
        await wait(100);
        if (document.querySelector('.openui-select-content')) {
          const closeTarget = document.querySelector('.openui-select-content');
          if (closeTarget) closeTarget.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
          await wait(80);
          document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0 }));
          await wait(100);
        }
        if (!pending().length) break;
      }
    }
    if (pending().length && block.querySelector(".openui-gallery")) {
      const showAll = block.querySelector(".openui-gallery__show-all-button button, .openui-gallery__show-all-button");
      const firstImg = block.querySelector(".openui-gallery__image");
      if (showAll) showAll.click(); else if (firstImg) firstImg.click();
      await wait(120);
      const modal = document.querySelector(".openui-gallery__modal");
      if (modal) applyMissing(modal);
      const close = document.querySelector('.openui-gallery__modal button[aria-label="Close gallery"], .openui-gallery__modal button');
      if (close) close.click(); else document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      await wait(60);
    }
    for (const [el, was] of expandState) {
      if (el.isConnected && el.getAttribute("aria-expanded") !== was) press(el);
    }
    if (initialTab && initialTab.isConnected && initialTab.getAttribute("aria-selected") !== "true") press(initialTab);
    for (let i = 0; i < pagesForward; i++) {
      const prev = block.querySelector('button[aria-label="Previous page"]');
      if (prev && !prev.disabled) prev.click();
    }
    await wait(360);
    all = [...block.querySelectorAll("*")];
  }

  // ---- chart values in visible DOM or accessible text ----
  const pieces = [];
  const tokenWalker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let tnode;
  while ((tnode = tokenWalker.nextNode())) { const t = norm(tnode.textContent); if (t) pieces.push(t); }
  for (const e of all) for (const a of ["alt", "aria-label", "title"]) { const v = e.getAttribute && e.getAttribute(a); if (v) pieces.push(norm(v)); }
  const tokens = pieces.flatMap((piece) => piece.match(/-?\d+(?:\.\d+)?/g) || []).map((s) => Number(s));
  for (const v of expectValues) {
    const n = Number(v);
    out.values.push({ v, ok: tokens.some((t) => Math.abs(t - n) < 1e-9) });
  }

  // ---- chart drawing geometry: bars, points, slices, zero/negative and palette ----
  if (args.chart) {
    const spec = args.chart;
    const problems = [];
    const crect = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, right: r.right, bottom: r.bottom, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; };
    const near = (a, b, tol) => Math.abs(a - b) <= tol;
    const parseNum = (s) => {
      const str = String(s).replace(/\u2212/g, "-").trim();
      if (!/^[-+]?\d[\d,]*(?:\.\d+)?\s*[kKmM%]?$/.test(str)) return null;
      let n = Number(str.replace(/[kKmM%]\s*$/, "").replace(/,/g, ""));
      if (!Number.isFinite(n)) return null;
      if (/[kK]$/.test(str)) n *= 1000;
      else if (/[mM]$/.test(str)) n *= 1_000_000;
      return n;
    };
    const fit = (pts, key) => {
      if (pts.length < 2) return null;
      const xs = pts.map((p) => p.value), ys = pts.map((p) => p[key]);
      const vals = [...new Set(xs)].sort((a, b) => a - b);
      if (vals.length < 2) return null;
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
      let num = 0, den = 0;
      for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
      if (!den) return null;
      const b = num / den, a = my - b * mx;
      const err = Math.max(...ys.map((y, i) => Math.abs(y - (a + b * xs[i]))));
      return { a, b, err, span: Math.max(...ys) - Math.min(...ys) };
    };
    const tickPoint = (el) => {
      const m = el.getScreenCTM();
      const x = Number(el.getAttribute("x") || 0), y = Number(el.getAttribute("y") || 0);
      if (m && Number.isFinite(x) && Number.isFinite(y) && (el.hasAttribute("x") || el.hasAttribute("y"))) {
        const pt = new DOMPoint(x, y).matrixTransform(m);
        return { x: pt.x, y: pt.y };
      }
      const r = crect(el);
      return { x: r.cx, y: r.cy };
    };
    const allTicks = () => [...block.querySelectorAll("svg text")].map((el) => {
      const v = parseNum(el.textContent);
      if (v === null) return null;
      const r = crect(el);
      if (!(r.w > 0 && r.h > 0)) return null;
      const p = tickPoint(el);
      return { value: v, x: p.x, y: p.y, cls: String(el.getAttribute("class") || "") };
    }).filter(Boolean);
    const colorOf = (el) => {
      const cs = getComputedStyle(el);
      return { fill: cs.fill, stroke: cs.stroke, bg: cs.backgroundColor };
    };
    const visibleSlicePaths = (sel) => [...block.querySelectorAll("svg path")].filter((p) => {
      if (p.classList.contains("openui-pie-chart-track")) return false;
      if (sel === ".pie" && !p.closest(".openui-pie-chart, .openui-pie-chart-container")) return false;
      if (sel === ".radial" && !p.closest(".openui-radial-chart-svg-wrapper, .openui-radial-chart-container")) return false;
      const cs = getComputedStyle(p);
      const f = cs.fill;
      return typeof p.getTotalLength === "function" && f && f !== "none" && f !== "rgba(0, 0, 0, 0)" && f !== "transparent";
    });
    const arcSpan = (path) => {
      const len = path.getTotalLength();
      if (!(len > 0.5)) return 0;
      const n = 180;
      const angs = [];
      for (let i = 0; i <= n; i++) {
        const pt = path.getPointAtLength((len * i) / n);
        const rad = Math.hypot(pt.x, pt.y);
        if (rad < 2) continue;
        angs.push(Math.atan2(pt.y, pt.x));
      }
      if (angs.length < 2) return 0;
      angs.sort((a, b) => a - b);
      let maxGap = 0;
      for (let i = 0; i < angs.length; i++) {
        const a = angs[i], b = angs[(i + 1) % angs.length] + (i + 1 === angs.length ? 2 * Math.PI : 0);
        maxGap = Math.max(maxGap, b - a);
      }
      return Math.max(0, 2 * Math.PI - maxGap);
    };
    const samplePoints = (d) => {
      const toks = String(d || "").match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
      let i = 0, cmd = "", cx = 0, cy = 0, sx = 0, sy = 0;
      const pts = [];
      while (i < toks.length) {
        if (/[A-Za-z]/.test(toks[i])) cmd = toks[i++];
        const rel = cmd === cmd.toLowerCase();
        const C = cmd.toUpperCase();
        const next = () => Number(toks[i++]);
        if (C === "M" || C === "L") {
          let x = next(), y = next();
          if (rel) { x += cx; y += cy; }
          cx = x; cy = y; if (C === "M") { sx = x; sy = y; }
          pts.push([cx, cy]);
        } else if (C === "H") {
          let x = next(); if (rel) x += cx; cx = x; pts.push([cx, cy]);
        } else if (C === "V") {
          let y = next(); if (rel) y += cy; cy = y; pts.push([cx, cy]);
        } else if (C === "C") {
          next(); next(); next(); next(); let x = next(), y = next();
          if (rel) { x += cx; y += cy; }
          cx = x; cy = y; pts.push([cx, cy]);
        } else if (C === "S" || C === "Q") {
          next(); next(); let x = next(), y = next();
          if (rel) { x += cx; y += cy; }
          cx = x; cy = y; pts.push([cx, cy]);
        } else if (C === "T") {
          let x = next(), y = next(); if (rel) { x += cx; y += cy; } cx = x; cy = y; pts.push([cx, cy]);
        } else if (C === "A") {
          next(); next(); next(); next(); next(); let x = next(), y = next();
          if (rel) { x += cx; y += cy; }
          cx = x; cy = y; pts.push([cx, cy]);
        } else if (C === "Z") {
          cx = sx; cy = sy;
        } else { i++; }
      }
      return pts;
    };
    const marks = [];
    const addMark = (el, which) => {
      const c = colorOf(el);
      const val = which === "bg" ? c.bg : c[which];
      if (val && val !== "none" && val !== "rgba(0, 0, 0, 0)" && val !== "transparent") marks.push({ color: val, el });
    };
    if (spec.component === "BarChart" || spec.component === "HorizontalBarChart") {
      const horiz = spec.component === "HorizontalBarChart";
      const sel = horiz ? ".openui-horizontal-bar-chart-bar" : ".openui-bar-chart-bar";
      const bars = [...block.querySelectorAll(sel)];
      const rowMajor = [];
      for (let i = 0; i < spec.labels.length; i++) for (const s of spec.series) rowMajor.push(s.values[i]);
      const seriesMajor = [];
      for (const s of spec.series) for (let i = 0; i < spec.labels.length; i++) seriesMajor.push(s.values[i]);
      const expected = !horiz && spec.variant === "stacked" ? seriesMajor : rowMajor;
      if (bars.length !== expected.length) problems.push("bar count " + bars.length + " != " + expected.length);
      bars.forEach((b, i) => {
        addMark(b, "fill");
        if (i >= expected.length) return;
        const v = Number(expected[i]);
        const val = Number.isFinite(v) ? v : 0;
        const r = crect(b);
        const neg = b.classList.contains("openui-bar-chart-bar--negative") || b.classList.contains("openui-horizontal-bar-chart-bar--negative");
        if (val < 0 && !neg) problems.push("bar " + i + " negative sign class missing");
        if (val >= 0 && neg) problems.push("bar " + i + " positive has negative class");
        if (Math.abs(val) < 1e-9) {
          if ((horiz ? r.w : r.h) > 2) problems.push("zero bar " + i + " draws " + (horiz ? r.w : r.h).toFixed(1) + "px");
        }
      });
      const tickKey = horiz ? "x" : "y";
      const ticks = (() => {
        const t = allTicks();
        return horiz ? t.filter((x) => /x-tick/.test(x.cls) || !/y-tick/.test(x.cls)) : t.filter((x) => /y-tick/.test(x.cls) || !/x-tick/.test(x.cls));
      })();
      const tf = fit(ticks, tickKey);
      if (!tf || tf.err > Math.max(4, tf.span * 0.03)) problems.push("axis ticks not linear: " + JSON.stringify({ err: tf?.err, span: tf?.span, n: ticks.length }));
      else if ((horiz && tf.b <= 0) || (!horiz && tf.b >= 0)) problems.push("axis direction wrong: " + tf.b);
      if (tf) {
        const scale = Math.abs(tf.b);
        const zero = horiz ? tf.a : tf.a;
        let base = null;
        bars.forEach((b, i) => {
          const v = Number(expected[i]);
          const val = Number.isFinite(v) ? v : 0;
          if (Math.abs(val) < 1e-9) return;
          const r = crect(b);
          const dim = horiz ? r.w : r.h;
          const want = scale * Math.abs(val);
          if (!near(dim, want, Math.max(2.5, want * 0.06))) problems.push("bar " + i + " " + (horiz ? "width" : "height") + " " + dim.toFixed(1) + " != " + want.toFixed(1) + " for " + val + " scale=" + scale.toFixed(3) + " ticks=" + ticks.map((t) => t.value + "@" + Math.round(horiz ? t.x : t.y)).join(",") + " r=" + [r.x, r.y, r.w, r.h].map((x) => Math.round(x)).join("/"));
          if (spec.variant !== "stacked") {
            const bLine = horiz ? (val > 0 ? r.x : r.right) : (val > 0 ? r.bottom : r.y);
            if (base === null) base = bLine;
            else if (!near(base, bLine, 3)) problems.push("bar " + i + " baseline " + bLine.toFixed(1) + " != " + base.toFixed(1));
            if (!near(base, zero, 5)) problems.push("bars baseline " + base.toFixed(1) + " != axis zero " + zero.toFixed(1));
          }
        });
      }
    } else if (spec.component === "LineChart" || spec.component === "AreaChart") {
      const isArea = spec.component === "AreaChart";
      const lines = [...block.querySelectorAll(isArea ? ".openui-area-chart-area-line" : ".openui-line-chart-line")];
      if (lines.length !== spec.series.length) problems.push("series lines " + lines.length + " != " + spec.series.length);
      lines.forEach((p) => { addMark(p, "stroke"); });
      const ticks = allTicks();
      const tf = fit(ticks, "y");
      if (!tf || tf.err > Math.max(4, tf.span * 0.03) || tf.b >= 0) problems.push("y axis ticks not linear/up: " + JSON.stringify({ err: tf?.err, b: tf?.b, n: ticks.length }));
      const expectedPts = [];
      for (const s of spec.series) for (let i = 0; i < spec.labels.length; i++) expectedPts.push({ s: s.name, i, value: s.values[i] });
      // Both charts draw one line path per series; transform its endpoints to client coordinates and
      // check every value is present, y matches the axis, and x is in label order.
      lines.forEach((p, si) => {
        // AreaChart stacks its series: each drawn point is the running sum up to this series.
        const rawVals = spec.series[si]?.values ?? [];
        const vals = rawVals.map((_, i) => {
          if (!isArea) return rawVals[i];
          let sum = 0;
          for (let k = 0; k <= si; k++) {
            const v = spec.series[k]?.values[i];
            if (Number.isFinite(v)) sum += v;
          }
          return sum;
        });
        const finiteVals = vals.filter((v) => Number.isFinite(v));
        const m = p.getScreenCTM();
        const toClient = ([x, y]) => {
          if (!m) return [x, y];
          const pt = new DOMPoint(x, y).matrixTransform(m);
          return [pt.x, pt.y];
        };
        const local = samplePoints(p.getAttribute("d")).map(toClient);
        const dots = [...block.querySelectorAll(isArea ? ".openui-area-chart-dot" : ".openui-line-chart-dot")].filter((d) => d.closest("svg"));
        let actual = local;
        if (!isArea && dots.length) {
          const group = dots.slice(si * spec.labels.length, (si + 1) * spec.labels.length).map((d) => {
            addMark(d, "fill");
            const r = crect(d);
            return [r.cx, r.cy];
          });
          if (group.length === finiteVals.length) actual = group;
        }
        let prevX = -Infinity;
        actual.forEach((q, i) => {
          if (q[0] < prevX - 0.5) problems.push((isArea ? "area" : "line") + " series " + si + " point " + i + " out of left-to-right order");
          prevX = q[0];
        });
        if (actual.length === finiteVals.length) {
          actual.forEach((q, i) => {
            const v = finiteVals[i];
            if (tf && Number.isFinite(v)) {
              const wantY = tf.a + tf.b * v;
              if (!near(q[1], wantY, Math.max(4, Math.abs(tf.span) * 0.04))) problems.push((isArea ? "area" : "line") + " series " + si + " point " + i + " y " + q[1].toFixed(1) + " != " + wantY.toFixed(1) + " for " + v);
            }
          });
        } else {
          if (actual.length < finiteVals.length) problems.push((isArea ? "area" : "line") + " series " + si + " point count " + actual.length + " < " + finiteVals.length);
          if (isArea) {
            finiteVals.forEach((v, i) => {
              if (!tf || !Number.isFinite(v)) return;
              const wantY = tf.a + tf.b * v;
              if (!actual.some((q) => near(q[1], wantY, Math.max(5, Math.abs(tf.span) * 0.05)))) problems.push("area series " + si + " value " + i + " (" + v + ") missing from drawing");
            });
          }
        }
      });
    } else if (spec.component === "ScatterChart") {
      const dots = [...block.querySelectorAll(".openui-scatter-chart-dot")];
      const expected = [];
      for (const ds of spec.datasets) for (const pt of ds.points) expected.push({ ds: ds.name, x: pt[0], y: pt[1] });
      if (dots.length !== expected.length) problems.push("scatter point count " + dots.length + " != " + expected.length);
      const yt = fit(allTicks().filter((t) => /y-tick/.test(t.cls)), "y");
      const xt = fit(allTicks().filter((t) => /x-tick/.test(t.cls)), "x");
      if (!yt) problems.push("scatter y ticks missing");
      if (!xt) problems.push("scatter x ticks missing");
      dots.forEach((d, i) => {
        addMark(d, "fill");
        const e = expected[i];
        if (!e) return;
        const r = crect(d);
        if (xt && !near(r.cx, xt.a + xt.b * e.x, Math.max(4, Math.abs(xt.span) * 0.04))) problems.push("scatter point " + i + " x " + r.cx.toFixed(1) + " != " + (xt.a + xt.b * e.x).toFixed(1) + " xticks=" + allTicks().filter((t) => /x-tick/.test(t.cls)).map((t) => t.value + "@" + Math.round(t.x)).join(",") + " r=" + Math.round(r.cx) + "/" + Math.round(r.w));
        if (yt && !near(r.cy, yt.a + yt.b * e.y, Math.max(4, Math.abs(yt.span) * 0.04))) problems.push("scatter point " + i + " y " + r.cy.toFixed(1) + " != " + (yt.a + yt.b * e.y).toFixed(1));
      });
    } else if (spec.component === "RadarChart") {
      const polys = [...block.querySelectorAll(".openui-radar-chart-polygon-stroke")];
      const areas = [...block.querySelectorAll(".openui-radar-chart-polygon-area")];
      if (polys.length !== spec.series.length) problems.push("radar series " + polys.length + " != " + spec.series.length);
      const use = polys.length ? polys : areas;
      const radii = [];
      use.forEach((p, si) => {
        addMark(p, polys.length ? "stroke" : "fill");
        const pts = (p.getAttribute("points") || "").trim().split(/\s+/).map((q) => q.split(",").map(Number)).filter((q) => q.length === 2 && q.every(Number.isFinite));
        if (pts.length !== spec.labels.length) problems.push("radar series " + si + " vertices " + pts.length + " != " + spec.labels.length);
        pts.forEach((q, i) => {
          const val = spec.series[si]?.values[i];
          if (Number.isFinite(val)) radii.push({ value: val, r: Math.hypot(q[0], q[1]), si, i });
        });
        if (pts.length > 1) {
          const angs = pts.map((q) => Math.hypot(q[0], q[1]) < 1 ? null : Math.atan2(q[1], q[0]));
          let steps = 0, prev = null;
          for (const a of angs) {
            if (a === null) continue;
            if (prev !== null) {
              let d = a - prev; while (d < 0) d += 2 * Math.PI;
              if (d > 0.01) steps++;
            }
            prev = a;
          }
          const present = angs.filter((a) => a !== null).length;
          if (steps !== Math.max(0, present - 1) && present > 1) problems.push("radar series " + si + " vertices not in axis order");
        }
      });
      const rfit = fit(radii, "r");
      if (rfit && rfit.err > Math.max(4, rfit.span * 0.04)) problems.push("radar radii not proportional to values");
    } else if (spec.component === "PieChart" || spec.component === "RadialChart") {
      const allPiePaths = visibleSlicePaths(spec.component === "PieChart" ? ".pie" : ".radial");
      // Pie and Radial draw the slices sorted by value (largest first).
      const vals = [...(spec.values || [])].sort((a, b) => b - a);
      const sum = vals.reduce((a, b) => a + Math.max(0, b), 0);
      const maxVal = Math.max(0, ...vals);
      if (allPiePaths.length !== vals.length) problems.push(spec.component + " slices " + allPiePaths.length + " != " + vals.length);
      allPiePaths.forEach((p, i) => {
        addMark(p, "fill");
        const span = arcSpan(p);
        const v = vals[i] ?? 0;
        const want = spec.component === "PieChart" ? (sum > 0 && v > 0 ? (v / sum) * 2 * Math.PI : 0) : (maxVal > 0 && v > 0 ? (v / maxVal) * 2 * Math.PI : 0);
        const tol = Math.max(0.16, want * 0.1);
        if (Math.abs(span - want) > tol) problems.push(spec.component + " slice " + i + " angle " + span.toFixed(2) + " != " + want.toFixed(2) + " for " + v);
      });
    } else if (spec.component === "SingleStackedBarChart") {
      const segs = [...block.querySelectorAll(".openui-segmented-bar-segment")];
      const vals = spec.values || [];
      if (segs.length !== vals.length) problems.push("segmented segments " + segs.length + " != " + vals.length);
      const total = vals.reduce((a, b) => a + Math.max(0, b), 0);
      segs.forEach((s, i) => {
        addMark(s, "bg");
        const pct = parseFloat(s.style.width || s.getAttribute("style")?.match(/width:\s*([\d.]+)%/)?.[1] || "0");
        const v = vals[i] ?? 0;
        const want = total > 0 ? (Math.max(0, v) / total) * 100 : 0;
        if (!near(pct, want, Math.max(1.5, want * 0.05))) problems.push("segment " + i + " width " + pct.toFixed(1) + "% != " + want.toFixed(1) + "%");
      });
    }
    if (marks.length) {
      const parseC = (str) => {
        if (!str) return null;
        let m = /rgba?\(([^)]+)\)/.exec(str);
        if (m) {
          const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
          if (p.length >= 3 && p.slice(0, 3).every((x) => Number.isFinite(x))) return [p[0], p[1], p[2], p[3] === undefined ? 1 : p[3]];
        }
        m = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(str);
        if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, m[4] === undefined ? 1 : Number(m[4])];
        return null;
      };
      const hexC = (str) => {
        const h = String(str || "").trim();
        let m = /^#([0-9a-f]{6})$/i.exec(h);
        if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16), 1];
        m = /^#([0-9a-f]{3})$/i.exec(h);
        return m ? [...m[1]].map((c) => parseInt(c + c, 16)).concat(1) : parseC(h);
      };
      const rootCS = getComputedStyle(document.documentElement);
      const palette = [1, 2, 3, 4, 5].map((n) => hexC(rootCS.getPropertyValue("--chart-" + n))).filter(Boolean);
      for (const m of marks) {
        const c = parseC(m.color);
        if (!c || c[3] < 0.5) continue;
        if (!palette.some((p) => Math.abs(p[0] - c[0]) <= 2 && Math.abs(p[1] - c[1]) <= 2 && Math.abs(p[2] - c[2]) <= 2)) {
          problems.push("chart mark colour " + m.color + " is not in the app chart palette");
        }
      }
      const card = block.querySelector(".openui-card") || block;
      let bg = parseC(getComputedStyle(card).backgroundColor);
      if (!bg || bg[3] < 0.5) bg = parseC(getComputedStyle(document.body).backgroundColor) || [255, 255, 255, 1];
      const lum = (c) => {
        const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
      };
      const ratio = (fg, bgc) => { const l1 = lum(fg), l2 = lum(bgc); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
      for (const m of marks) {
        const c = parseC(m.color);
        if (!c || c[3] < 0.5) continue;
        const cr = ratio(c, bg);
        if (cr < 3) problems.push("chart colour " + m.color + " contrast " + cr.toFixed(2) + " < 3 on " + bg.slice(0, 3).map((x) => Math.round(x)).join(","));
      }
      const colors = [...new Set(marks.map((m) => m.color))];
      const expectedSeries = spec.series?.length || spec.datasets?.length || (spec.component === "PieChart" || spec.component === "RadialChart" || spec.component === "SingleStackedBarChart" ? Math.min(5, (spec.values || []).filter((v) => v > 0).length) : 0);
      if (expectedSeries > 1 && colors.length < Math.min(expectedSeries, 2) && expectedSeries === 2) problems.push("chart series colours not distinct: " + colors.join(", "));
    }
    out.chartProblems = [...new Set(problems)].slice(0, 12);
  }

  // ---- no page or card sideways overflow; a native carousel or code block may scroll inside itself ----
  const pageOverflow = Math.max(
    0,
    document.documentElement.scrollWidth - document.documentElement.clientWidth,
    window.innerWidth - devW,
  );
  out.pageOverflow = pageOverflow;
  const blockRect = block.getBoundingClientRect();
  if (blockRect.right > devW + 1.5 || blockRect.left < -1.5) {
    out.overflow.push("block extends outside viewport " + Math.round(blockRect.left) + ".." + Math.round(blockRect.right));
  }
  for (const el of all) {
    if (el.closest(".sr") || !visible(el)) continue;
    if (el.closest(".openui-carousel, .openui-carousel-content, .openui-code-block-wrapper, .openui-code-block-syntax-highlighter, .openui-medium-card-block__carousel, .openui-small-card-block__carousel, .openui-medium-card-block__carousel-track, .openui-small-card-block__carousel-track")) continue;
    const cs = getComputedStyle(el);
    if (["auto", "scroll"].includes(cs.overflowX) && el.scrollWidth > el.clientWidth + 1) {
      out.overflow.push("sideways scroll in " + ouDescribe(el) + " (" + Math.round(el.scrollWidth) + ">" + Math.round(el.clientWidth) + ")");
    }
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && (r.right > blockRect.right + 1.5 || r.left < blockRect.left - 1.5)) {
      out.overflow.push("extends past card: " + ouDescribe(el) + " [" + Math.round(r.left) + ".." + Math.round(r.right) + " vs " + Math.round(blockRect.left) + ".." + Math.round(blockRect.right) + "]");
    }
  }
  out.overflow = [...new Set(out.overflow)].slice(0, 12);

  // ---- contrast ----
  const parseColor = (str) => {
    if (!str) return null;
    let m = /rgba?\(([^)]+)\)/.exec(str);
    if (m) {
      const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
      if (p.length >= 3 && p.slice(0, 3).every((x) => Number.isFinite(x))) return [p[0], p[1], p[2], p[3] === undefined ? 1 : p[3]];
    }
    m = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(str);
    if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, m[4] === undefined ? 1 : Number(m[4])];
    return null;
  };
  const blend = (top, bottom) => {
    const a = top[3] === undefined ? 1 : top[3];
    return [top[0] * a + bottom[0] * (1 - a), top[1] * a + bottom[1] * (1 - a), top[2] * a + bottom[2] * (1 - a), 1];
  };
  const bgOf = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      if (n.nodeType !== 1) continue;
      const c = parseColor(getComputedStyle(n).backgroundColor);
      if (c && c[3] > 0) layers.push(c);
      if (c && c[3] >= 0.999) break;
    }
    let base = [255, 255, 255, 1];
    for (let n = document.documentElement; n; n = n.parentElement) {
      const c = parseColor(getComputedStyle(n).backgroundColor);
      if (c && c[3] >= 0.999) { base = c; break; }
    }
    if (layers.length === 0) return base;
    let out = base;
    for (let i = layers.length - 1; i >= 0; i--) out = blend(layers[i], out);
    return out;
  };
  const lum = (c) => {
    const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const contrastOf = (fg, bg) => {
    const a = fg[3] === undefined ? 1 : fg[3];
    const c = [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
    const l1 = lum(c), l2 = lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const seenContrast = new Set();
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const txt = norm(node.textContent);
    if (!txt) continue;
    const el = node.parentElement;
    if (!el || !visible(el)) continue;
    if (el.closest(".sr")) continue;
    const cs = getComputedStyle(el);
    let fg = parseColor(cs.color);
    if (String(el.namespaceURI || "").includes("svg")) {
      const fill = parseColor(cs.fill);
      if (fill) fg = fill;
    }
    if (!fg) continue;
    const bg = bgOf(el);
    const ratio = contrastOf(fg, bg);
    if (ratio < 4.5) {
      const key = txt.slice(0, 24) + "|" + cs.color + "|" + bg.map((x) => Math.round(x)).join(",");
      if (!seenContrast.has(key)) {
        seenContrast.add(key);
        const rr = el.getBoundingClientRect();
        if (rr.width > 0.5 && rr.height > 0.5)
          out.lowContrast.push({ text: txt.slice(0, 28), ratio: Number(ratio.toFixed(2)), color: cs.color, bg: bg.slice(0, 3).map((x) => Math.round(x)).join(","), el: ouDescribe(el) });
      }
    }
  }
  out.lowContrast = out.lowContrast.slice(0, 10);

  // ---- touch targets ----
  if (touch) {
    const controls = [...block.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="combobox"], [role="slider"], [role="switch"], [role="checkbox"], [role="radio"]')];
    const seen = new Set();
    for (const orig of controls) {
      if (!visible(orig)) continue;
      let el = orig;
      if (orig.matches('input[type="checkbox"], input[type="radio"]')) el = orig.closest("label") || orig;
      if (seen.has(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 43.5 || r.height < 43.5) out.small.push({ el: ouDescribe(el), w: Math.round(r.width), h: Math.round(r.height) });
    }
    out.small = out.small.slice(0, 12);
  }

  // ---- touch controls keep a 20px visual mark inside a 44px hit area; fields keep labels close; full-width buttons centre text ----
  const controlProblems = [];
  for (const el of block.querySelectorAll(".openui-checkbox-item-root, .openui-radio-item-root, .openui-switch-item-root")) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 43.5 || r.height < 43.5) controlProblems.push(ouDescribe(el) + " hit area " + Math.round(r.width) + "x" + Math.round(r.height));
    if (el.classList.contains("openui-checkbox-item-root") || el.classList.contains("openui-switch-item-root")) {
      const before = getComputedStyle(el, "::before");
      const bw = parseFloat(before.width), bh = parseFloat(before.height);
      if (el.classList.contains("openui-checkbox-item-root") && (Math.round(bw) !== 20 || Math.round(bh) !== 20)) controlProblems.push("checkbox visual box " + bw + "x" + bh);
      if (el.classList.contains("openui-switch-item-root") && !(bh >= 18 && bh <= 22 && bw >= 30 && bw <= 44)) controlProblems.push("switch visual " + bw + "x" + bh);
    } else {
      const svg = el.querySelector("svg");
      if (svg) {
        const sr = svg.getBoundingClientRect();
        if (Math.round(sr.width) !== 20 || Math.round(sr.height) !== 20) controlProblems.push("radio visual " + Math.round(sr.width) + "x" + Math.round(sr.height));
      }
    }
  }
  for (const fc of block.querySelectorAll(".openui-form-control")) {
    const label = fc.querySelector(":scope > .openui-label");
    if (!label) continue;
    const field = label.nextElementSibling;
    if (!field) continue;
    const lr = label.getBoundingClientRect(), fr = field.getBoundingClientRect();
    const gap = fr.top - lr.bottom;
    if (gap > 12) controlProblems.push("form label gap " + gap.toFixed(1) + "px");
  }
  for (const b of block.querySelectorAll(".openui-buttons-vertical .openui-button-base")) {
    if (!visible(b)) continue;
    const cs = getComputedStyle(b);
    if (cs.justifyContent !== "center" || cs.textAlign !== "center") controlProblems.push("full-width button text not centred: " + cs.justifyContent + "/" + cs.textAlign);
  }
  out.controlProblems = controlProblems.slice(0, 8);

  // ---- text / value rectangles must not overlap ----
  const rects = [];
  let nid = 0;
  const tw = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  while ((node = tw.nextNode())) {
    const txt = norm(node.textContent);
    if (!txt) continue;
    const el = node.parentElement;
    if (!el || !visible(el) || el.closest(".sr")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const list = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
    ++nid;
    for (const r of list) {
      let vis = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      let ignore = false;
      for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
        if (p === document.body || p.classList?.contains("log") || p.classList?.contains("vitem")) continue;
        const cs = getComputedStyle(p);
        if (!["hidden", "clip", "auto", "scroll"].includes(cs.overflowX) && !["hidden", "clip", "auto", "scroll"].includes(cs.overflowY)) continue;
        const pr = p.getBoundingClientRect();
        if (["hidden", "clip", "auto", "scroll"].includes(cs.overflowX)) {
          vis.left = Math.max(vis.left, pr.left); vis.right = Math.min(vis.right, pr.right);
        }
        if (["hidden", "clip", "auto", "scroll"].includes(cs.overflowY)) {
          vis.top = Math.max(vis.top, pr.top); vis.bottom = Math.min(vis.bottom, pr.bottom);
        }
        if (vis.right - vis.left <= 1 || vis.bottom - vis.top <= 1) { ignore = true; break; }
      }
      if (!ignore) rects.push({ id: nid, text: txt.slice(0, 24), r: vis, el: ouDescribe(el) });
    }
  }
  for (let i = 0; i < rects.length && out.overlaps.length < 12; i++) {
    for (let j = i + 1; j < rects.length && out.overlaps.length < 12; j++) {
      if (rects[i].id === rects[j].id) continue;
      const a = rects[i].r, b = rects[j].r;
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ox > 1.5 && oy > 1.5) {
        out.overlaps.push({ a: rects[i].text, b: rects[j].text, ox: Math.round(ox), oy: Math.round(oy) });
      }
    }
  }
  out.textCount = rects.length;

  // ---- media/query state ----
  out.images = [...turn.querySelectorAll("img")].map((img) => ({
    src: img.getAttribute("src") || "",
    alt: img.getAttribute("alt") || "",
    complete: img.complete,
    nw: img.naturalWidth,
    visible: visible(img),
  }));
  out.gates = [...turn.querySelectorAll(".ou-media-gate button, .ou-query-gates button")].map((b) => ({
    text: norm(b.textContent),
    label: b.getAttribute("aria-label") || "",
    visible: visible(b),
  }));
  out.loadButtons = [...turn.querySelectorAll("button")].filter((b) => /Load picture|Load data|Retry|Load \d+ pictures/.test(norm(b.textContent) || b.getAttribute("aria-label") || "")).map((b) => norm(b.textContent) + "|" + (b.getAttribute("aria-label") || ""));
  out.queryStates = [...turn.querySelectorAll(".ou-query-state, .ou-query-fetched")].map((e) => norm(e.textContent));
  out.queryState = out.queryStates.join(" | ");
  out.imgsLoaded = out.images.filter((i) => i.complete && i.nw > 0 && i.visible).length;
  return out;
}

async function ouWaitGroup(page, group) {
  await until(page, () => {
    const missing = document.querySelector(".ou-fallback") && !document.querySelector(".ou-block");
    const loading = /Loading rich content/.test(document.body.innerText || "");
    const turns = document.querySelectorAll(".turn.assistant").length;
    const imgs = [...document.querySelectorAll(".ou-block img")];
    const imgPending = imgs.some((i) => !i.complete);
    const queryLoading = [...document.querySelectorAll(".ou-query-state")].some((e) => /Loading live data/.test(e.textContent || ""));
    return !loading && turns >= (window.__ouWant || 1) && !imgPending && !queryLoading;
  }, 20000);
}

async function openuiGallery(relaunch) {
  fs.mkdirSync(OU_SHOTS, { recursive: true });
  const ouReps = new Map();
  for (const g of OU_GROUPS) for (const c of g.cases) {
    if (!c.safe) continue;
    const cur = ouReps.get(c.component);
    if (!cur || (c.kind === "typical" && cur.kind !== "typical")) ouReps.set(c.component, { ...c, groupId: g.id });
  }
  const ouShotManifest = {};
  const report = { configs: [], failures: [] };
  const fail = (where, what) => {
    report.failures.push(where + ": " + what);
    check("openui-gallery " + where, false, what);
  };
  const configs = [
    { name: "320-light", w: 320, h: 640, scheme: "light", touch: true },
    { name: "320-dark", w: 320, h: 640, scheme: "dark", touch: true },
    { name: "390-light", w: 390, h: 844, scheme: "light", touch: true },
    { name: "390-dark", w: 390, h: 844, scheme: "dark", touch: true },
    { name: "390-larger-light", w: 390, h: 844, scheme: "light", touch: true, large: true },
    { name: "390-larger-dark", w: 390, h: 844, scheme: "dark", touch: true, large: true },
    { name: "768-light", w: 768, h: 1024, scheme: "light", touch: false },
    { name: "768-dark", w: 768, h: 1024, scheme: "dark", touch: false },
    { name: "1440-light", w: 1440, h: 900, scheme: "light", touch: false },
    { name: "1440-dark", w: 1440, h: 900, scheme: "dark", touch: false },
  ];
  let measuredCases = 0;
  const wantedConfigs = (process.env.OU_CONFIGS || "").split(",").filter(Boolean);
  for (const cfg of configs.filter((c) => wantedConfigs.length === 0 || wantedConfigs.includes(c.name))) {
    // A fresh browser per configuration: the previous configuration's page, DOM and raster memory are given back
    // instead of piling up over all ten configurations (which grew past 2 GB on a 7.6 GB host).
    const browser = await relaunch();
    const { ctx, page, consoleErrors, external } = await openPage(browser, {
      viewport: { width: cfg.w, height: cfg.h }, colorScheme: cfg.scheme,
      ...(cfg.touch ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {}),
    });
    const cfgProblems = [];
    const groupsOut = [];
    for (const g of OU_GROUPS) {
      await page.goto(base + "/chat/" + g.id);
      await page.waitForSelector(".turn.assistant .ou-block, .turn.assistant .ou-fallback", { timeout: 20000 }).catch(() => {});
      await page.evaluate((n) => { window.__ouWant = n; }, g.cases.length);
      await ouWaitGroup(page, g);
      if (cfg.large) await page.evaluate(() => { document.documentElement.style.fontSize = "20px"; });
      await page.waitForTimeout(cfg.large ? 250 : 120);
      const results = [];
      for (const c of g.cases) {
        const m = await page.evaluate(measureOpenUICase, { seq: c.seq, expectText: c.expectText || [], expectValues: c.expectValues || [], safe: c.safe, touch: cfg.touch, devW: cfg.w, chart: ouChartSpec(c) });
        m.mode = c.mode || "";
        m.component = c.component;
        m.kind = c.kind;
        results.push(m);
      }
      for (let i = 0; i < g.cases.length; i++) {
        const c = g.cases[i], m = results[i];
        const tag = cfg.name + " " + c.component + " " + c.kind;
        if (!c.safe) {
          if (!m.fallback) fail(tag, "expected the source fallback for an unsafe program");
          continue;
        }
        measuredCases++;
        if (!m.drawn) {
          if (m.fallback) fail(tag, "shown as source fallback: " + m.fallbackText);
          else fail(tag, "no drawn OpenUI block" + (m.missingTurn ? " (turn missing)" : ""));
          continue;
        }
        if (m.note || m.partial) fail(tag, "unexpected Partial reply/source note");
        for (const e of m.expect) if (!e.ok) fail(tag, "expectText not visible/not clipped: " + JSON.stringify(e.target) + " (" + e.why + ")");
        for (const v of m.values) if (!v.ok) fail(tag, "chart value missing from DOM/accessible text: " + v.v);
        for (const p of m.chartProblems || []) fail(tag, "chart drawing: " + p);
        if (m.pageOverflow > 0.5) fail(tag, "page sideways overflow " + m.pageOverflow + "px");
        if (m.overflow.length) fail(tag, "card sideways overflow: " + m.overflow.join("; "));
        for (const ctr of m.lowContrast) fail(tag, "contrast " + ctr.ratio + " <4.5 for " + JSON.stringify(ctr.text) + " " + ctr.color + " on " + ctr.bg);
        for (const s of m.small) fail(tag, "touch target <44px: " + s.el + " " + s.w + "x" + s.h);
        for (const p of m.controlProblems || []) fail(tag, "control layout: " + p);
        for (const o of m.overlaps) fail(tag, "text overlaps " + JSON.stringify(o.a) + " / " + JSON.stringify(o.b) + " by " + o.ox + "x" + o.oy);
        if (c.mode === "image" || c.mode === "markdown-image") {
          if (!m.images.some((im) => im.src.includes("url=") && im.complete && im.nw > 0 && im.visible)) fail(tag, "trusted picture did not load: " + JSON.stringify(m.images));
        }
        if (c.mode === "gate") {
          if (m.images.some((im) => im.src.includes(encodeURIComponent(c.url)))) fail(tag, "untrusted picture loaded without a tap");
          if (!m.gates.some((b) => b.visible && /Load picture/.test(b.text) || /Load picture/.test(b.label))) fail(tag, "untrusted picture shows no Load picture button: " + JSON.stringify(m.gates));
        }
        if (c.mode === "query") {
          if (!m.expect.every((e) => e.ok)) fail(tag, "trusted query data did not load");
        }
        if (c.mode === "query-gate") {
          if (!m.gates.some((b) => b.visible && /Load data/.test(b.text + " " + b.label))) fail(tag, "untrusted query shows no Load data button: " + JSON.stringify(m.gates) + " " + m.queryState);
        }
      }
      if (process.env.OU_NO_SHOTS !== "1") {
        for (const c of g.cases) {
          const rep = ouReps.get(c.component);
          if (!c.safe || !rep || rep.seq !== c.seq || rep.groupId !== g.id) continue;
          const rel = path.join("cases", cfg.name, (c.component + "-" + c.kind + ".png").replace(/[^A-Za-z0-9._-]/g, "_"));
          const abs = path.join(OU_SHOTS, rel);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          try {
            const loc = page.locator('.vitem[data-vkey="' + c.seq + '"] .ou-block');
            await loc.scrollIntoViewIfNeeded({ timeout: 2500 });
            await page.evaluate(() => { document.querySelectorAll(".vjump, .jump-slot").forEach((e) => e.setAttribute("hidden", "")); });
            await loc.screenshot({ path: abs, timeout: 5000 });
            ouShotManifest[cfg.name] = ouShotManifest[cfg.name] || {};
            ouShotManifest[cfg.name][c.component] = rel;
          } catch {}
        }
      }
      groupsOut.push({ id: g.id, results });
    }
    const jumpClear = await page.evaluate(() => {
      const b = document.querySelector(".jump-slot button, .vjump button");
      if (!b) return { present: false };
      const br = b.getBoundingClientRect();
      const log = document.querySelector(".log");
      if (!log) return { present: true, clear: true };
      const lr = log.getBoundingClientRect();
      const overlap = !(br.bottom <= lr.top + 1 || br.top >= lr.bottom - 1 || br.right <= lr.left + 1 || br.left >= lr.right - 1);
      return { present: true, clear: !overlap, br: [br.left, br.top, br.right, br.bottom].map(Math.round), lr: [lr.left, lr.top, lr.right, lr.bottom].map(Math.round) };
    });
    check("openui-gallery " + cfg.name + ": scroll down button does not cover the conversation text", !jumpClear.present || jumpClear.clear, JSON.stringify(jumpClear));
    const paletteCheck = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const hex = (v) => {
        const h = String(v).trim();
        let m = /^#([0-9a-f]{6})$/i.exec(h);
        if (m) return [parseInt(m[1].slice(0, 2), 16), parseInt(m[1].slice(2, 4), 16), parseInt(m[1].slice(4, 6), 16)];
        m = /^#([0-9a-f]{3})$/i.exec(h);
        if (m) return [...m[1]].map((c) => parseInt(c + c, 16));
        return null;
      };
      const card = hex(cs.getPropertyValue("--card")) || (cs.colorScheme.includes("dark") ? [33, 32, 28] : [255, 255, 255]);
      const cols = [1, 2, 3, 4, 5].map((n) => hex(cs.getPropertyValue("--chart-" + n))).filter(Boolean);
      const lum = (c) => { const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
      const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
      const deut = ([r, g, b]) => [0.625 * r + 0.375 * g, 0.7 * r + 0.3 * g, 0.3 * g + 0.7 * b];
      const prot = ([r, g, b]) => [0.567 * r + 0.433 * g, 0.558 * r + 0.442 * g, 0.242 * g + 0.758 * b];
      const dist = (a, b) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0));
      const contrasts = cols.map((c) => ratio(c, card));
      const minCvd = Math.min(...[deut, prot].map((fn) => {
        const sim = cols.map(fn);
        let min = 999;
        for (let i = 0; i < sim.length; i++) for (let j = i + 1; j < sim.length; j++) min = Math.min(min, dist(sim[i], sim[j]));
        return min;
      }));
      return { n: cols.length, contrasts: contrasts.map((x) => Number(x.toFixed(2))), minCvd: Number(minCvd.toFixed(1)) };
    });
    check("openui-gallery " + cfg.name + ": chart palette is 5 tones, >=3:1 on the card and distinguishable for colour-blind readers",
      paletteCheck.n === 5 && paletteCheck.contrasts.every((c) => c >= 3) && paletteCheck.minCvd >= 12, JSON.stringify(paletteCheck));
    const csp = await page.evaluate(() => window.__csp || []);
    const cspInfo = await page.evaluate(() => window.__cspInfo || []);
    const unexpected = unexpectedMessages(consoleErrors, csp);
    if (unexpected.length || external.length) {
      fail(cfg.name, "console/CSP/external: " + JSON.stringify({ console: unexpected.slice(0, 4), csp: csp.slice(0, 3), cspInfo: cspInfo.slice(0, 3), external: external.slice(0, 4), log: state.log.slice(-8) }));
    } else {
      check("openui-gallery " + cfg.name + ": no console error, CSP violation or off-origin request", true);
    }
    report.configs.push({ config: cfg, groups: groupsOut });
    await ctx.close();
    if (process.env.OU_NO_SHOTS !== "1") await contactSheets(browser, cfg, ouReps, ouShotManifest);
  }
  fs.writeFileSync(path.join(outDir, "openui-gallery-report.json"), JSON.stringify(report, null, 1));
  const expectedCases = (OU_GALLERY.filter((c) => c.safe).length + OU_EXTRA.filter((c) => c.safe).length) * configs.length;
  check("openui-gallery measured every gallery case across " + configs.length + " configurations", measuredCases === expectedCases, measuredCases + "/" + expectedCases + " case-config measurements");
}

/** One contact sheet per component group, each in a fresh page that loads the saved pictures from disk (no base64 in memory). */
async function contactSheets(browser, cfg, ouReps, ouShotManifest) {
  const groups = ["Content", "Charts", "Cards", "Interactive", "Media"];
  const sctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    for (const group of groups) {
      const items = [...ouReps.values()].filter((r) => ouGroupFor(r.component) === group && ouShotManifest[cfg.name]?.[r.component]).sort((a, b) => a.component.localeCompare(b.component));
      if (items.length === 0) continue;
      const figures = items.map((r) => '<figure><figcaption>' + r.component + ' · ' + r.kind + '</figcaption><img src="' + ouShotManifest[cfg.name][r.component].split(path.sep).join("/") + '"></figure>').join("");
      const html = '<!doctype html><meta charset="utf-8"><title>' + group + ' ' + cfg.name + '</title><style>body{margin:0;padding:20px;background:#f4f2ed;font:14px system-ui,sans-serif;color:#222}h1{font-size:18px;margin:0 0 14px}.sheet{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:start}figure{margin:0;padding:10px;background:#fff;border:1px solid #ddd;border-radius:8px;break-inside:avoid}figcaption{font:600 12px/1.4 system-ui;color:#555;margin-bottom:6px}img{display:block;width:100%;height:auto}</style><h1>OpenUI gallery · ' + group + ' · ' + cfg.name + '</h1><div class="sheet">' + figures + '</div>';
      const sheet = path.join(OU_SHOTS, "contact-" + group + "-" + cfg.name + ".html");
      fs.writeFileSync(sheet, html);
      const sp = await sctx.newPage();
      try {
        await sp.goto("file://" + sheet, { waitUntil: "load" });
        await sp.evaluate(async () => { await Promise.all([...document.images].map((i) => i.decode().catch(() => {}))); });
        await sp.screenshot({ path: path.join(OU_SHOTS, "contact-" + group + "-" + cfg.name + ".png"), fullPage: true });
      } finally {
        await sp.close();
      }
    }
  } finally {
    await sctx.close();
  }
}

async function openuiInteract(browser) {
  const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: 1280, height: 900 }, colorScheme: "light" });
  await ctx.route("https://example.org/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "ok" }));
  const dialogs = [];
  page.on("dialog", async (d) => { dialogs.push({ type: d.type(), message: d.message() }); await d.accept(); });
  const sc = (seq) => page.locator('.vitem[data-vkey="' + seq + '"] .ou-block');
  const composer = () => page.inputValue("#composer-input");
  const clear = () => page.fill("#composer-input", "");
  const openChat = async () => {
    await page.goto(base + "/chat/" + OU_INTERACT_ID);
    await page.waitForSelector(".turn.assistant .ou-block", { timeout: 15000 });
    await until(page, () => document.querySelectorAll(".vitem .turn.assistant .ou-block").length >= 11 && !/Loading rich content/.test(document.body.innerText || ""), 15000);
  };
  await openChat();
  const t = async (name, fn) => {
    try {
      const r = await fn();
      const ok = r === true || (r && r.ok);
      check("openui-interact: " + name, Boolean(ok), typeof r === "string" ? r : JSON.stringify(r));
    } catch (e) {
      check("openui-interact: " + name, false, String(e).slice(0, 360));
    }
  };
  await clear();

  await t("tabs by mouse and keyboard", async () => {
    const s = sc(1);
    await s.getByRole("tab", { name: "Touch" }).click();
    const mouseOk = (await s.getByRole("tab", { name: "Touch" }).getAttribute("aria-selected")) === "true" && await s.getByText("Tap OK to confirm.").isVisible();
    await s.getByRole("tab", { name: "Keyboard" }).click();
    await s.getByRole("tab", { name: "Keyboard" }).focus();
    await page.keyboard.down("ArrowRight");
    await page.waitForTimeout(90);
    await page.keyboard.up("ArrowRight");
    await page.waitForTimeout(160);
    const keyOk = (await s.getByRole("tab", { name: "Touch" }).getAttribute("aria-selected")) === "true" && await s.getByText("Tap OK to confirm.").isVisible();
    return { ok: mouseOk && keyOk, mouseOk, keyOk };
  });

  await t("accordion by mouse and keyboard", async () => {
    const s = sc(2);
    await s.getByRole("button", { name: "Why use one?" }).click();
    const mouseOk = (await s.getByRole("button", { name: "Why use one?" }).getAttribute("aria-expanded")) === "true" && await s.getByText("It reduces repeated work.").isVisible();
    await s.getByRole("button", { name: "How does it expire?" }).focus();
    await page.keyboard.press("Enter");
    const keyOk = (await s.getByRole("button", { name: "How does it expire?" }).getAttribute("aria-expanded")) === "true" && await s.getByText("Entries expire after a fixed time.").isVisible();
    return { ok: mouseOk && keyOk, mouseOk, keyOk };
  });

  await t("foldable sections by mouse and keyboard", async () => {
    const s = sc(3);
    const triggers = s.locator(".openui-foldable-section-trigger");
    await triggers.nth(1).click();
    const mouseOk = (await triggers.nth(1).getAttribute("aria-expanded")) === "true" && await s.getByText("Contact us with questions.").isVisible();
    const before = await triggers.nth(0).getAttribute("aria-expanded");
    await triggers.nth(0).focus();
    await page.keyboard.press("Enter");
    const after = await triggers.nth(0).getAttribute("aria-expanded");
    const keyOk = before !== after;
    return { ok: mouseOk && keyOk, mouseOk, keyOk, before, after };
  });

  await t("carousel by mouse and keyboard", async () => {
    const s = sc(4);
    const content = s.locator(".openui-carousel-content");
    const right = s.locator(".openui-carousel-button-right button");
    await right.waitFor({ state: "visible", timeout: 3000 });
    await right.click();
    await page.waitForTimeout(550);
    const mouseLeft = await content.evaluate((el) => el.scrollLeft);
    const left = s.locator(".openui-carousel-button-left button");
    await left.waitFor({ state: "visible", timeout: 3000 });
    await left.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(550);
    const keyLeft = await content.evaluate((el) => el.scrollLeft);
    return { ok: mouseLeft > 0 && keyLeft < mouseLeft, mouseLeft, keyLeft };
  });

  await t("steps render static content", async () => {
    const s = sc(5);
    return { ok: await s.getByText("Copy the file").isVisible() && await s.getByText("Check the copy").isVisible() };
  });

  await t("follow-up and @ToAssistant buttons fill the composer, mouse and keyboard", async () => {
    const s = sc(6);
    await clear();
    await s.getByRole("button", { name: "Show timeline" }).click();
    const followMouse = (await composer()).trim() === "Show timeline";
    const status = (await s.getByRole("status").textContent().catch(() => "")) || "";
    await clear();
    await s.getByRole("button", { name: "Tell me more" }).click();
    const buttonMouse = (await composer()).trim() === "Tell me more about plan A";
    await clear();
    await s.getByRole("button", { name: "Show timeline" }).focus();
    await page.keyboard.press("Enter");
    const followKey = (await composer()).trim() === "Show timeline";
    await clear();
    await s.getByRole("button", { name: "Tell me more" }).focus();
    await page.keyboard.press("Enter");
    const buttonKey = (await composer()).trim() === "Tell me more about plan A";
    await clear();
    return { ok: followMouse && status.includes("Added to your message") && buttonMouse && followKey && buttonKey, followMouse, buttonMouse, followKey, buttonKey, status };
  });

  await t("links open confirmed new tabs, mouse and keyboard", async () => {
    const s = sc(6);
    const openPopup = async (fn) => {
      const p = ctx.waitForEvent("page", { timeout: 4000 });
      await fn();
      const popup = await p;
      await popup.waitForLoadState("domcontentloaded").catch(() => {});
      const url = popup.url();
      await popup.close();
      return url;
    };
    const link = s.getByRole("link", { name: "the guide" });
    const linkMouse = await openPopup(() => link.click());
    await link.focus();
    const linkKey = await openPopup(() => page.keyboard.press("Enter"));
    dialogs.length = 0;
    const btn = s.getByRole("button", { name: "Open docs" });
    const btnMouse = await openPopup(() => btn.click());
    const confirmedMouse = dialogs.some((d) => d.type === "confirm" && d.message.includes("https://example.org/docs"));
    dialogs.length = 0;
    await btn.focus();
    const btnKey = await openPopup(() => page.keyboard.press("Enter"));
    const confirmedKey = dialogs.some((d) => d.type === "confirm" && d.message.includes("https://example.org/docs"));
    const ok = linkMouse.includes("https://example.org/guide") && linkKey.includes("https://example.org/guide") && btnMouse.includes("https://example.org/docs") && btnKey.includes("https://example.org/docs") && confirmedMouse && confirmedKey;
    return { ok, linkMouse, linkKey, btnMouse, btnKey, confirmedMouse, confirmedKey };
  });

  await t("form fields and submit by mouse and keyboard", async () => {
    const s = sc(7);
    await clear();
    const submit = s.getByRole("button", { name: "Save preferences" });
    await submit.click();
    await page.waitForTimeout(250);
    const emptyRejected = (await composer()).trim() === "";
    const errVisible = /required|Please|Enter|Select/i.test(await s.innerText());
    const name = s.locator('input[name="fullName"]');
    const email = s.locator('input[name="email"]');
    const notes = s.locator('textarea[name="notes"]');
    await name.click();
    await page.keyboard.type("Alex Kim");
    const inputMouse = (await name.inputValue()) === "Alex Kim";
    await email.fill("alex@example.org");
    const inputKey = (await email.inputValue()) === "alex@example.org";
    await notes.fill("Quietly");
    const textareaOk = (await notes.inputValue()) === "Quietly";

    const country = s.locator(".openui-select-trigger").first();
    await country.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(100);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(200);
    const selectKeyText = await country.innerText();
    const selectKey = selectKeyText.includes("Indonesia") || selectKeyText.includes("Singapore");
    await country.click();
    await page.locator('.openui-select-content [role="option"]', { hasText: "Singapore" }).click();
    const selectMouse = (await country.innerText()).includes("Singapore");

    const dp = s.locator(".openui-date-picker-renderer-floating-input-container");
    const cal = page.locator(".openui-date-picker-renderer-floating-content");
    const closeCal = async () => {
      if (await cal.count()) {
        await page.mouse.click(5, 5);
        await page.waitForTimeout(150);
        if (await cal.count()) { await dp.click(); await page.waitForTimeout(150); }
      }
    };
    await dp.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(220);
    const keyboardOpened = await cal.isVisible().catch(() => false);
    let dateKey = false;
    if (keyboardOpened) {
      const focusedInCal = await page.evaluate(() => Boolean(document.activeElement?.closest(".openui-date-picker-renderer-floating-content")));
      if (focusedInCal) {
        await page.keyboard.press("Enter");
        await page.waitForTimeout(160);
        dateKey = !(await dp.innerText()).includes("Select a date");
      }
    }
    await page.keyboard.press("Escape");
    await page.waitForTimeout(120);
    await closeCal();
    await dp.click();
    await cal.waitFor({ state: "visible", timeout: 3000 });
    const day = cal.locator("td button").filter({ hasText: /^\s*15\s*$/ }).first();
    await day.click();
    const dateMouse = (await dp.innerText()).includes("15");
    await closeCal();

    const slider = s.locator('[role="slider"]').first();
    const beforeSlider = await slider.getAttribute("aria-valuenow");
    await slider.focus();
    await page.keyboard.press("ArrowRight");
    const afterSlider = await slider.getAttribute("aria-valuenow");
    const sliderKey = beforeSlider !== afterSlider;
    const track = s.locator(".openui-slider-track").first();
    const tb = await track.boundingBox();
    if (tb) await page.mouse.click(tb.x + tb.width * 0.8, tb.y + tb.height / 2);
    const afterSliderMouse = await slider.getAttribute("aria-valuenow");
    const sliderMouse = afterSliderMouse !== afterSlider;

    const checks = s.locator('[role="checkbox"]');
    const cbBefore = await checks.nth(1).getAttribute("aria-checked");
    await checks.nth(1).click();
    const cbAfterMouse = await checks.nth(1).getAttribute("aria-checked");
    await checks.nth(1).focus();
    await page.keyboard.press("Space");
    const cbAfterKey = await checks.nth(1).getAttribute("aria-checked");
    const checkboxOk = cbBefore !== cbAfterMouse && cbAfterMouse !== cbAfterKey;

    const radios = s.locator(".openui-radio-item-root");
    const radioBefore = await radios.nth(0).getAttribute("aria-checked");
    await radios.nth(1).click();
    const radioMouse = (await radios.nth(1).getAttribute("aria-checked")) === "true";
    await radios.nth(1).focus();
    await page.keyboard.down("ArrowLeft");
    await page.waitForTimeout(90);
    await page.keyboard.up("ArrowLeft");
    await page.waitForTimeout(160);
    const radioKey = (await radios.nth(0).getAttribute("aria-checked")) === "true";
    const radioStates = [await radios.nth(0).getAttribute("aria-checked"), await radios.nth(1).getAttribute("aria-checked"), await page.evaluate(() => document.activeElement?.className)];

    const chips = s.locator(".openui-chip-item");
    const chipBefore = await chips.nth(1).getAttribute("aria-selected");
    await chips.nth(1).click();
    const chipMouse = (await chips.nth(1).getAttribute("aria-selected")) !== chipBefore;
    await chips.nth(2).focus();
    const chip2Before = await chips.nth(2).getAttribute("aria-selected");
    await page.keyboard.press("Space");
    const chipKey = (await chips.nth(2).getAttribute("aria-selected")) !== chip2Before;

    const cards = s.locator(".openui-option-card");
    await cards.nth(1).click();
    const cardMouse = (await cards.nth(1).getAttribute("aria-checked")) === "true";
    await cards.nth(0).focus();
    await page.keyboard.press("Enter");
    const cardKey = (await cards.nth(0).getAttribute("aria-checked")) === "true";

    await page.keyboard.press("Escape");
    await page.mouse.click(5, 5);
    await clear();
    await submit.click();
    await page.waitForTimeout(350);
    const sent = await composer();
    const submitOk = sent.includes("Save preferences") && sent.includes("Alex Kim") && sent.includes("alex@example.org");
    const submitText = (await s.innerText()).replace(/\s+/g, " ").slice(-240);
    await clear();
    return { ok: emptyRejected && errVisible && inputMouse && inputKey && textareaOk && selectMouse && selectKey && dateMouse && dateKey && sliderKey && sliderMouse && checkboxOk && radioBefore !== undefined && radioMouse && radioKey && chipMouse && chipKey && cardMouse && cardKey && submitOk,
      emptyRejected, errVisible, inputMouse, inputKey, textareaOk, selectMouse, selectKey, dateMouse, dateKey, keyboardOpened, sliderKey, sliderMouse, beforeSlider, afterSlider, afterSliderMouse, cbBefore, cbAfterMouse, cbAfterKey, radioMouse, radioKey, radioStates, chipMouse, chipKey, cardMouse, cardKey, submitOk, submitText, selectKeyText, formAll: (await s.innerText()).replace(/\s+/g, " "), sent: sent.slice(0, 160) };
  });

  await t("switch group by mouse and keyboard", async () => {
    const s = sc(11);
    const switches = s.locator('[role="switch"]');
    const before = await switches.nth(1).getAttribute("aria-checked");
    await switches.nth(1).click();
    const mouse = (await switches.nth(1).getAttribute("aria-checked")) !== before;
    await switches.nth(1).focus();
    await page.keyboard.press("Space");
    const key = (await switches.nth(1).getAttribute("aria-checked")) === before;
    return { ok: mouse && key, before, mouse, key };
  });

  await t("editable table edits a cell and saves through the form action", async () => {
    const s = sc(8);
    const cell = s.getByText("Alex Kim", { exact: true });
    await cell.click();
    await page.waitForTimeout(100);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(180);
    const input = s.locator("input").first();
    const editable = await input.count();
    if (editable) {
      await input.fill("Alex Rivera");
      await input.press("Enter");
      await page.waitForTimeout(250);
    }
    const changed = (await s.innerText()).includes("Alex Rivera");
    const save = s.getByRole("button", { name: /Save Changes/i });
    const saveVisible = await save.isVisible().catch(() => false);
    await clear();
    if (saveVisible) { await save.click(); await page.waitForTimeout(200); }
    const sent = await composer();
    await clear();
    return { ok: editable > 0 && changed && saveVisible && sent.includes("Alex Rivera"), editable, changed, saveVisible, sent: sent.slice(0, 120) };
  });

  await t("untrusted picture gate loads a real image on click", async () => {
    const s = sc(9);
    const gate = s.getByRole("button", { name: /Load picture from untrusted\.example\.org/ });
    const before = await s.locator("img").count();
    await gate.click();
    await until(page, () => { const i = document.querySelector('.vitem[data-vkey="9"] img'); return Boolean(i && i.complete && i.naturalWidth > 0); }, 5000);
    const src = await s.locator("img").first().getAttribute("src");
    return { ok: before === 0 && src && src.startsWith("/api/reply-image?url="), before, src };
  });

  await t("untrusted query gate loads invented JSON on click", async () => {
    const s = sc(10);
    const gate = s.getByRole("button", { name: "Load data" });
    await gate.click();
    await until(page, () => /Query result: Live data summary/.test(document.querySelector('.vitem[data-vkey="10"]')?.textContent || ""), 5000);
    return { ok: true, text: (await s.innerText()).slice(0, 120) };
  });

  check("openui-interact: no console error, CSP violation or off-origin request", unexpectedMessages(consoleErrors, await page.evaluate(() => window.__csp || [])).length === 0 && external.length === 0, JSON.stringify({ console: consoleErrors.slice(0, 4), external: external.slice(0, 4) }));
  await ctx.close();

  // Failure cases: the picture and the live query fail without blanking the written reply.
  const failCtx = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "light", isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await failCtx.page.goto(base + "/chat/" + OU_FAIL_ID);
  await failCtx.page.waitForSelector(".turn.assistant .ou-block", { timeout: 15000 });
  await until(failCtx.page, () => document.querySelectorAll(".ou-media-fallback").length > 0 && document.querySelectorAll(".ou-query-state").length > 0 && !/Loading live data/.test(document.body.innerText || ""), 8000).catch(() => {});
  const failText = await failCtx.page.evaluate(() => document.body.innerText);
  const failQueryOk = await failCtx.page.evaluate(() =>
    [...document.querySelectorAll(".turn.assistant .ou-block")].some((b) => /Live data unavailable\./.test(b.innerText) && /—/.test(b.innerText)),
  );
  check("openui-interact: failure cases keep the reply visible and say unavailable", /Picture unavailable[\s\S]*Broken picture/.test(failText) && /Live data unavailable\./.test(failText) && failQueryOk, failText.slice(0, 220));
  const failUnexpected = unexpectedMessages(failCtx.consoleErrors, await failCtx.page.evaluate(() => window.__csp || []));
  const failAllowed = failUnexpected.every((m) => /Failed to load resource|Query "public_json" failed|\[openui\] Rendered with 1 error/.test(m));
  check("openui-interact: failure cases have no unexpected console error beyond the intended failed picture/query, CSP or off-origin request", failAllowed && failCtx.external.length === 0, JSON.stringify({ console: failCtx.consoleErrors.slice(0, 4), external: failCtx.external.slice(0, 4) }));
  await failCtx.ctx.close();
}

function ouFingerprint(block) {
  const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const counts = {};
  for (const e of block.querySelectorAll("*")) {
    const cls = typeof e.className === "string" ? e.className : e.getAttribute("class") || "";
    for (const c of cls.split(/\s+/)) if (c.startsWith("openui-") || c.startsWith("ou-")) counts[c] = (counts[c] || 0) + 1;
  }
  const attrs = [...block.querySelectorAll("img")].map((i) => (i.getAttribute("alt") || "") + "|" + (i.getAttribute("src") || "")).join(";");
  return { text: norm(block.textContent), counts, attrs, svgs: block.querySelectorAll("svg").length };
}

async function openuiStreaming(browser) {
  // Reference: the same 25 programs already finished, not streamed.
  const ref = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "light", isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await ref.page.goto(base + "/chat/" + OU_STREAM_REF_ID);
  await ref.page.waitForSelector(".turn.assistant .ou-block", { timeout: 20000 });
  const streamCount = OU_STREAM_PROGRAMS.length;
  await ref.page.evaluate((n) => { window.__ouStreamWant = n; }, streamCount);
  await until(ref.page, () => document.querySelectorAll(".vitem .turn.assistant .ou-block").length >= (window.__ouStreamWant || 0) && !/Loading rich content/.test(document.body.innerText || ""), 20000);
  const refFps = [];
  for (let i = 0; i < streamCount; i++) {
    const fp = await ref.page.locator('.vitem[data-vkey="' + (2 * i + 1) + '"] .ou-block').evaluate(ouFingerprint).catch(() => null);
    refFps.push(fp);
  }
  await ref.ctx.close();

  const { ctx, page, consoleErrors, external } = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "light", isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await page.goto(base + "/chat/" + OU_STREAM_ID);
  await page.waitForSelector("#composer-input", { timeout: 15000 });
  await page.evaluate(() => {
    window.__streamSnaps = [];
    let scheduled = false;
    const snap = () => {
      scheduled = false;
      const live = document.querySelector('.turn.assistant.run-streaming .ou-block, .turn.assistant.run-reconnecting .ou-block');
      if (!live) return;
      const source = [...live.querySelectorAll('pre, code')].some((e) => /root\s*=\s*Card/.test(e.textContent || '') && !live.querySelector('.openui-code-block-wrapper'));
      const blockText = live.textContent || '';
      window.__streamSnaps.push({
        idx: window.__streamIdx,
        fallback: Boolean(live.querySelector('.ou-fallback')) || /could not be displayed|Loading rich content/.test(blockText),
        partial: /Partial reply/.test((live.closest('.turn') || document.body).textContent || ''),
        source,
        rawRoot: /(^|\n)\s*root\s*=\s*Card\s*\(/.test((live.innerText || '')),
        tables: live.querySelectorAll('.openui-table-container').length,
        lists: live.querySelectorAll('.openui-list-block, .openui-list-item').length,
      });
      if (window.__streamSnaps.length > 4000) window.__streamSnaps.splice(0, 2000);
    };
    const obs = new MutationObserver(() => { if (!scheduled) { scheduled = true; setTimeout(snap, 8); } });
    obs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden', 'aria-hidden'] });
  });

  const failures = [];
  let streamed = 0;
  for (let i = 0; i < OU_STREAM_PROGRAMS.length; i++) {
    const want = i + 1;
    await page.evaluate(({ idx, n }) => { window.__streamSnaps = []; window.__streamIdx = idx; window.__streamWant = n; }, { idx: i, n: want });
    await page.fill("#composer-input", "Stream case " + i);
    await page.press("#composer-input", "Enter");
    await until(page, () => document.querySelectorAll(".vitem .turn.assistant .ou-block").length >= window.__streamWant && !document.querySelector(".turn.assistant.run-streaming, .turn.assistant.run-reconnecting"), 15000).catch((err) => failures.push("run " + i + ": " + String(err).slice(0, 120)));
    const seq = 2 * i + 1;
    const fp = await page.locator('.vitem[data-vkey="' + seq + '"] .ou-block').evaluate(ouFingerprint).catch(() => null);
    const snaps = await page.evaluate(() => window.__streamSnaps || []);
    const wantTable = Boolean(refFps[i] && refFps[i].counts["openui-table-container"]);
    const bad = snaps.filter((s) => s.fallback || s.partial || s.source || s.rawRoot);
    let jumped = false;
    if (wantTable) {
      let seenTable = false;
      for (const sn of snaps) {
        if (sn.tables > 0) seenTable = true;
        if (sn.tables === 0 && sn.lists > 0) jumped = true;
        if (seenTable && sn.tables === 0 && sn.lists > 0) jumped = true;
      }
    }
    if (!fp) failures.push("run " + i + ": final reply not found");
    else {
      if (JSON.stringify(fp) !== JSON.stringify(refFps[i])) failures.push("run " + i + ": final result differs from non-streamed");
      if (bad.length) failures.push("run " + i + ": partial state " + JSON.stringify(bad.slice(0, 4)));
      if (jumped) failures.push("run " + i + ": table jumped to list");
      streamed++;
    }
  }
  await page.waitForTimeout(200);
  const csp = await page.evaluate(() => window.__csp || []);
  const errs = unexpectedMessages(consoleErrors, csp);
  check("openui-stream: 25 varied programs stream cleanly and match their non-streamed result", failures.length === 0 && streamed === streamCount, failures.slice(0, 6).join(" | ") || streamed + "/" + streamCount);
  check("openui-stream: no console error, CSP violation or off-origin request", errs.length === 0 && external.length === 0, JSON.stringify({ console: errs.slice(0, 4), external: external.slice(0, 4) }));
  await ctx.close();
}

// ONLY=visual-fixes: final visual check items 9, 10, 11 (and the empty-home starters/header polish).
async function visualFixes(browser) {
  state.emptyList = true;
  state.models = true;
  try {
    for (const v of [
      { name: "390", w: 390, h: 844, big: false },
      { name: "390-125", w: 390, h: 844, big: true },
      { name: "320", w: 320, h: 420, big: false },
      { name: "320-125", w: 320, h: 420, big: true },
      { name: "390x520", w: 390, h: 520, big: false },
      { name: "568x320", w: 568, h: 320, big: false },
      { name: "568x320-125", w: 568, h: 320, big: true },
    ]) {
      const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await page.goto(base + "/");
      await page.waitForSelector(".chat-home .write .composer", { timeout: 8000 });
      await page.waitForFunction(() => /Default/.test(document.querySelector(".composer-bar .model-picker > summary")?.textContent ?? ""), null, { timeout: 5000 }).catch(() => {});
      if (v.big) await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger"));
      await page.waitForTimeout(150);
      const m = await page.evaluate(() => {
        const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const vis = (sel) => { const e = document.querySelector(sel); if (!e) return null; const s = getComputedStyle(e); const r = e.getBoundingClientRect(); return { display: s.display, w: r.width, h: r.height }; };
        const rectOf = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const bar = [...document.querySelectorAll(".composer-bar button:not([hidden]), .composer-bar summary")].filter((e) => getComputedStyle(e).display !== "none").map((e) => ({ text: (e.getAttribute("aria-label") || e.textContent || "").trim().replace(/\s+/g, " "), ...rectOf(e) }));
        const summary = document.querySelector(".composer-bar .model-picker > summary");
        const choice = summary?.querySelector(".model-choice");
        const prefix = summary?.querySelector(".model-prefix");
        const submit = document.querySelector('.composer-bar button[type="submit"]');
        const composer = document.querySelector(".composer-bar")?.closest(".composer");
        const text = document.querySelector(".composer textarea");
        const title = document.querySelector(".chat-topbar-title");
        const status = document.querySelector(".chat-topbar-status");
        const chatsBtn = document.querySelector(".chat-topbar .mobile-drawer-open");
        const newBtn = document.querySelector(".chat-topbar .mobile-new-chat");
        const h1 = document.querySelector(".chat-home .write h1");
        return {
          bar, bodyW: document.documentElement.scrollWidth, vw: innerWidth,
          summary: summary ? rectOf(summary) : null,
          choice: choice ? rectOf(choice) : null,
          prefix: prefix ? rectOf(prefix) : null,
          submit: submit ? rectOf(submit) : null,
          composer: composer ? rectOf(composer) : null,
          textarea: text ? rectOf(text) : null,
          title: title ? { text: title.textContent, ...rectOf(title) } : null,
          status: status ? { text: status.textContent, ...rectOf(status) } : null,
          chats: chatsBtn ? { name: chatsBtn.getAttribute("aria-label"), text: chatsBtn.textContent.trim(), ...rectOf(chatsBtn) } : null,
          newChat: newBtn ? { name: newBtn.getAttribute("aria-label"), text: newBtn.textContent.trim(), ...rectOf(newBtn) } : null,
          topbar: box(".chat-home > .chat-topbar"),
          starters: vis(".chat-home .write .starters"),
          starterCount: document.querySelectorAll(".chat-home .write .starters button").length,
          starterIcons: [...document.querySelectorAll(".chat-home .write .starters button")].filter((b) => b.querySelector('svg[aria-hidden="true"]')).length,
          sky: vis(".chat-home .write .sky"),
          h1: h1 ? rectOf(h1) : null,
          homeScroll: (() => { const e = document.querySelector(".chat-home"); return e ? { sh: e.scrollHeight, ch: e.clientHeight, st: e.scrollTop } : null; })(),
          sendNamed: !!submit && (submit.getAttribute("aria-label") || submit.textContent || "").trim().includes("Send"),
          bodyFont: parseFloat(getComputedStyle(document.body).fontSize),
          controls: bar.length,
        };
      });
      if (v.name === "390") {
        const tops = m.bar.map((b) => Math.round(b.top));
        const same = Math.max(...tops) - Math.min(...tops) <= 2;
        check("visual-fixes item 9, 390: one tools row with every target >=44px and the Summary centred", same && m.bar.every((b) => b.height >= 44) && m.bar.length >= 3 && m.summary.width <= m.composer.width + 1 && Math.abs((m.choice.top + m.choice.bottom) / 2 - (m.summary.top + m.summary.bottom) / 2) <= 2 && m.prefix.width <= 1 && m.sendNamed, JSON.stringify(m.bar));
        check("visual-fixes NTH1, 390 empty home: no repeated title or idle badge; Chats and New chat labelled", !m.title && !m.status && m.chats?.name === "Chats — open sidebar" && m.chats.text === "Chats" && m.newChat?.name === "New chat" && m.newChat.text === "New chat", JSON.stringify({ title: m.title, status: m.status, chats: m.chats, newChat: m.newChat }));
        check("visual-fixes NTH2, 390 empty home: four built-in starters have decorative 17px glyphs", m.starterCount === 4 && m.starterIcons === 4 && m.sky?.display !== "none", JSON.stringify({ starterCount: m.starterCount, starterIcons: m.starterIcons, sky: m.sky }));
      }
      if (v.big) {
        check("visual-fixes item 9, " + v.name + ": model and Send stay together, no split prefix, no overflow", m.bar.every((b) => b.height >= 44) && m.summary && m.submit && Math.abs(m.summary.top - m.submit.top) <= 2 && m.submit.right <= m.composer.right + 1 && m.summary.left >= m.composer.left - 1 && m.bodyW <= v.w && (v.w <= 640 || m.prefix.height <= m.bodyFont * 1.4), JSON.stringify({ summary: m.summary, submit: m.submit, prefix: m.prefix, bodyW: m.bodyW }));
      }
      if (v.name === "568x320") {
        check("visual-fixes item 9/11, 568x320 empty home: input comes before the tools and no starters", m.textarea.top < m.bar[0].top && m.starters.display === "none" && m.sky.display === "none", JSON.stringify({ textarea: m.textarea, bar: m.bar, starters: m.starters, sky: m.sky }));
      }
      if (v.w === 390 && v.h === 520) {
        check("visual-fixes item 11, 390x520: no artwork or starters on short home", m.starters.display === "none" && m.sky.display === "none", JSON.stringify({ starters: m.starters, sky: m.sky }));
      }
      if (v.name === "390" || v.name === "390-125" || v.name === "320" || v.name === "568x320") {
        await page.locator(".extras-toggle").click();
        await page.waitForSelector(".extras.open", { timeout: 3000 });
        await page.waitForTimeout(100);
        const o = await page.evaluate(() => {
          const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
          const home = document.querySelector(".chat-home");
          const panel = document.querySelector(".extras.open");
          const comp = document.querySelector(".chat-home .write .composer");
          const h1 = document.querySelector(".chat-home .write h1");
          return {
            panel: box(".extras.open"), composer: box(".chat-home .write .composer"),
            starters: getComputedStyle(document.querySelector(".chat-home .write .starters")).display,
            sky: getComputedStyle(document.querySelector(".chat-home .write .sky")).display,
            h1: h1 ? box(".chat-home .write h1") : null,
            homeScroll: { sh: home.scrollHeight, ch: home.clientHeight, st: home.scrollTop },
            panelScroll: panel ? { sh: panel.scrollHeight, ch: panel.clientHeight, ov: getComputedStyle(panel).overflowY, mh: getComputedStyle(panel).minHeight } : null,
            compMinH: comp ? parseFloat(getComputedStyle(comp.querySelector("textarea")).minHeight) : 0,
            vh: innerHeight, vw: innerWidth, bodyW: document.documentElement.scrollWidth,
          };
        });
        const edges = o.panel && o.composer && Math.abs(o.panel.left - o.composer.left) <= 1 && Math.abs(o.panel.right - o.composer.right) <= 1;
        const noHomeScroll = o.homeScroll.sh <= o.homeScroll.ch + 1 && o.homeScroll.st === 0;
        const composerVisible = o.composer && o.composer.top >= 0 && o.composer.bottom <= o.vh + 1;
        const headingHidden = v.h <= 360 ? (!o.h1 || o.h1.height <= 1 || o.h1.width <= 1) : true;
        check("visual-fixes item 11, " + v.name + ": Options matches the composer, panel scrolls alone, page and input stay put", edges && noHomeScroll && composerVisible && o.starters === "none" && o.sky === "none" && o.panelScroll?.ov === "auto" && o.bodyW <= v.w && headingHidden, JSON.stringify({ o, edges, noHomeScroll, composerVisible, headingHidden }));
        await page.locator(".extras.open summary", { hasText: "My templates" }).scrollIntoViewIfNeeded().catch(() => {});
        check("visual-fixes item 11, " + v.name + ": My templates is reachable inside the panel without page scroll", (await page.locator(".extras.open summary", { hasText: "My templates" }).count()) === 1 && (await page.evaluate(() => document.querySelector(".chat-home").scrollTop === 0 && window.scrollY === 0)));
      }
      check("visual-fixes " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
      await page.screenshot({ path: path.join(outDir, "visual-fixes-empty-" + v.name + ".png") });
      await ctx.close();
    }
  } finally {
    state.emptyList = false;
    state.models = false;
  }

  // Transcript: answer controls (item 10) and the short-landscape composer (item 9).
  state.models = true;
  for (const v of [
    { name: "390", w: 390, h: 844, big: false },
    { name: "390-125", w: 390, h: 844, big: true },
    { name: "320", w: 320, h: 420, big: false },
    { name: "768-125", w: 768, h: 1024, big: true, touch: false },
    { name: "568x320-125", w: 568, h: 320, big: true },
  ]) {
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: v.touch === false ? 1 : 2, isMobile: v.touch !== false, hasTouch: v.touch !== false });
    await page.goto(base + "/");
    await page.waitForSelector('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]', { timeout: 8000 });
    if (v.big) await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger"));
    await page.waitForTimeout(150);
    const m = await page.evaluate(() => {
      const box = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
      const controls = document.querySelector('.turn.assistant .turn-controls[data-latest="true"]');
      const buttons = [...controls.querySelectorAll("button")].map((b) => ({ text: b.textContent.trim(), control: b.dataset.control, ...box(b) }));
      const copy = controls.querySelector('[data-control="copy"]');
      const label = copy?.querySelector(".turn-copy-label");
      const comp = document.querySelector(".composer");
      const text = document.querySelector(".composer textarea");
      const bar = [...document.querySelectorAll(".composer-bar button:not([hidden]), .composer-bar summary")].filter((e) => getComputedStyle(e).display !== "none").map((e) => ({ text: (e.getAttribute("aria-label") || e.textContent || "").trim().replace(/\s+/g, " "), ...box(e) }));
      return {
        controls: controls ? box(controls) : null,
        buttons,
        copyLabel: label ? box(label) : null,
        copyW: copy ? box(copy).width : 0,
        replyW: controls?.closest(".turn")?.getBoundingClientRect().width ?? 0,
        comp: comp ? box(comp) : null, text: text ? box(text) : null, bar,
        bodyW: document.documentElement.scrollWidth, vw: innerWidth,
      };
    });
    if (v.name === "390") {
      const row = Math.max(...m.buttons.map((b) => b.top)) - Math.min(...m.buttons.map((b) => b.top)) <= 2;
      check("visual-fixes item 10, 390: Copy / Reuse question / Share image fit one row at 44px with Copy labelled", row && m.buttons.every((b) => b.height >= 44) && m.buttons.length === 3 && m.copyLabel && m.copyLabel.width > 1 && m.controls.right <= m.replyW + m.controls.left + 1, JSON.stringify({ buttons: m.buttons, copyLabel: m.copyLabel, controls: m.controls, replyW: m.replyW }));
      const barRow = Math.max(...m.bar.map((b) => b.top)) - Math.min(...m.bar.map((b) => b.top)) <= 2;
      const summaryB = m.bar.find((b) => /^Model|^Default/.test(b.text));
      const sendB = m.bar.find((b) => /^Send$/.test(b.text));
      check("visual-fixes item 9, 390 chat composer: paperclip, camera, Options, model and Send fit one 44px row", barRow && m.bar.length === 5 && m.bar.every((b) => b.height >= 44) && sendB && Math.abs(sendB.width - sendB.height) <= 1 && summaryB && summaryB.width < 100 && m.bodyW <= v.w, JSON.stringify(m.bar));
    }
    if (v.name === "390-125" || v.name === "320") {
      const others = m.buttons.filter((b) => b.control !== "copy");
      const equal = others.length === 2 && Math.abs(others[0].width - others[1].width) <= 1;
      const copyNamed = (await page.locator('.turn.assistant .turn-controls[data-latest="true"]').getByRole("button", { name: "Copy", exact: true }).count()) === 1;
      check("visual-fixes item 10, " + v.name + ": payload Copy label hidden but named, copy hit area >=44px, two equal columns", (!m.copyLabel || (m.copyLabel.width <= 1 && m.copyLabel.height <= 1)) && m.copyW >= 44 && equal && others.every((b) => b.height >= 44) && copyNamed && m.controls.right <= m.replyW + m.controls.left + 2, JSON.stringify({ buttons: m.buttons, copyLabel: m.copyLabel, copyW: m.copyW, copyNamed, others }));
      await page.locator('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]').click();
      await page.waitForTimeout(100);
      const feedback = await page.evaluate(() => { const b = document.querySelector('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]'); const r = b.getBoundingClientRect(); return { text: b.textContent.trim(), w: r.width, sw: b.scrollWidth, cw: b.clientWidth }; });
      check("visual-fixes item 10, " + v.name + ": copy feedback is visible", /^(Copied|Copy failed)$/.test(feedback.text) && feedback.sw <= feedback.cw + 1, JSON.stringify(feedback));
    }
    if (v.name === "768-125") {
      const prefix = await page.evaluate(() => { const p = document.querySelector(".composer-bar .model-prefix"); const r = p.getBoundingClientRect(); const s = getComputedStyle(p); return { w: r.width, h: r.height, size: parseFloat(s.fontSize), white: s.whiteSpace }; });
      const modelB = m.bar.find((b) => /^Model:|^Default$/.test(b.text) || /Model:/.test(b.text));
      const sendB = m.bar.find((b) => /^Send$/.test(b.text));
      check("visual-fixes item 9, 768-125: model prefix stays one line and model + Send stay together", prefix.w > 1 && prefix.h <= prefix.size * 1.5 && prefix.white === "nowrap" && modelB && sendB && Math.abs(modelB.top - sendB.top) <= 2 && m.bodyW <= v.w, JSON.stringify({ prefix, bar: m.bar }));
    }
    if (v.name === "568x320-125") {
      const barTop = Math.min(...m.bar.map((b) => b.top));
      check("visual-fixes item 9, 568x320-125 transcript: stacked layout with input above tools and Send not orphaned", m.text.top < m.bar.find((b) => /Send|Options/.test(b.text))?.top && m.text.bottom <= barTop + 2 && m.bar.every((b) => b.top >= m.text.bottom - 2) && m.bodyW <= v.w, JSON.stringify({ text: m.text, bar: m.bar }));
    }
    await page.screenshot({ path: path.join(outDir, "visual-fixes-chat-" + v.name + ".png") });
    check("visual-fixes chat " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
    await ctx.close();
  }

  // Item 3: reopening the model picker starts at the top so Search is visible, then normal scrolling and Escape still work.
  state.models = true; state.longModel = false; state.emptyList = true;
  try {
    for (const v of [{ name: "390", w: 390, h: 844, big: false }, { name: "568x320-125", w: 568, h: 320, big: true }]) {
      const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      try {
        await page.goto(base + "/");
        await page.waitForSelector(".chat-home .composer", { timeout: 8000 });
        if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(100); }
        await page.waitForFunction(() => /Default/.test(document.querySelector(".composer-bar .model-picker > summary")?.textContent ?? ""), null, { timeout: 5000 }).catch(() => {});
        await page.locator(".model-picker > summary").click();
        await page.waitForSelector(".model-menu .model-row");
        await page.locator(".model-menu").evaluate((e) => { e.scrollTop = e.scrollHeight; });
        await page.waitForTimeout(50);
        const scrolled = await page.locator(".model-menu").evaluate((e) => e.scrollTop);
        await page.locator(".model-menu .model-row input").last().check();
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector(".model-picker").open);
        const closedFocus = await page.evaluate(() => document.activeElement === document.querySelector(".model-picker > summary"));
        await page.locator(".model-picker > summary").click();
        await page.waitForSelector(".model-menu .model-row");
        await page.waitForTimeout(120);
        const m = await page.evaluate(() => {
          const menu = document.querySelector(".model-menu");
          const search = menu.querySelector('input[type="search"]');
          const mr = menu.getBoundingClientRect(), sr = search.getBoundingClientRect();
          const top = menu.scrollTop;
          menu.scrollTop = 80;
          const canScroll = menu.scrollTop > 0;
          menu.scrollTop = 0;
          return { top, searchTop: sr.top, searchBottom: sr.bottom, searchLeft: sr.left, searchRight: sr.right, menuTop: mr.top, menuBottom: mr.bottom, vh: innerHeight, vw: innerWidth, searchVisible: sr.top >= mr.top - 1 && sr.bottom <= mr.bottom + 1 && sr.top >= 0 && sr.bottom <= innerHeight && sr.left >= 0 && sr.right <= innerWidth, canScroll, menuScrolls: menu.scrollHeight > menu.clientHeight + 4, overflowX: document.documentElement.scrollWidth - innerWidth };
        });
        await page.screenshot({ path: path.join(outDir, "visual-fixes-picker-reopen-" + v.name + ".png") });
        check("3 picker reopen " + v.name + ": list returns to top, Search is visible, list still scrolls and Escape returns focus", scrolled > 20 && m.menuScrolls && m.top === 0 && m.searchVisible && m.canScroll && closedFocus && m.overflowX <= 0, JSON.stringify({ ...m, scrolled, closedFocus }));
        await page.keyboard.press("Escape");
        check("3 picker reopen " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
      } finally { await ctx.close(); }
    }
  } finally { state.emptyList = false; state.models = false; }

  // Item 4: four files and a failed one fit on a short phone / landscape / keyboard, keeping the entire Send target visible.
  const attachPng = (name) => ({ name, mimeType: "image/png", buffer: Buffer.concat([PNG, Buffer.from(name.replace(/\.png$/, ""), "latin1")]) });
  for (const v of [
    { name: "320x420-125", w: 320, h: 420, big: true, kb: false, cap: 112 },
    { name: "568x320-125", w: 568, h: 320, big: true, kb: false, cap: 74 },
    { name: "568x320", w: 568, h: 320, big: false, kb: false, cap: 74 },
    { name: "390x844-125-keyboard", w: 390, h: 844, big: true, kb: true, cap: 112 },
  ]) {
    state.emptyList = false; state.models = false; state.failNextUpload = false; state.assets.clear(); state.deleted.length = 0;
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    try {
      await page.goto(base + "/");
      await page.waitForSelector(".vitem", { timeout: 8000 });
      await page.waitForSelector("#composer-input", { timeout: 8000 });
      if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(100); }
      const files = ["one-very-long-image-name-that-should-be-ellipsized-in-a-narrow-column-but-still-accessible.png", "two.png", "three.png", "four.png"];
      await page.locator('input[type=file][aria-label="Choose images"]').setInputFiles(files.map(attachPng));
      await until(page, () => document.querySelectorAll('.composer [data-media="item"]').length === 4 && [...document.querySelectorAll('.composer [data-media="item"]')].every((x) => x.dataset.status === "ready"));
      await page.fill("#composer-input", "Please describe these.");
      if (v.kb) await page.evaluate(() => { document.documentElement.dataset.keyboard = "open"; document.documentElement.style.setProperty("--keyboard-h", "420px"); });
      await page.waitForTimeout(140);
      const measureAttach = () => page.evaluate((kb) => {
        const r = (e) => { const x = e.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right, width: x.width, height: x.height }; };
        const strip = document.querySelector('.composer [data-media="strip"]');
        const comp = document.querySelector(".composer");
        const send = document.querySelector('.composer button[type="submit"]');
        const ta = document.querySelector("#composer-input");
        const wait = document.querySelector('.composer [data-media="wait"]');
        const failed = document.querySelector('.composer [data-media="item"][data-status="failed"]');
        const items = [...document.querySelectorAll('.composer [data-media="item"]')];
        const vh = kb ? 420 : innerHeight;
        const wr = wait ? wait.getBoundingClientRect() : null;
        return {
          vw: innerWidth, winH: innerHeight, vh, strip: strip ? r(strip) : null, comp: comp ? r(comp) : null, send: send ? r(send) : null, ta: ta ? r(ta) : null,
          stripOverflowY: strip ? getComputedStyle(strip).overflowY : null,
          wait: wait ? { role: wait.getAttribute("role"), w: wr.width, h: wr.height } : null,
          overflowX: document.documentElement.scrollWidth - innerWidth, scrollY: window.scrollY, docH: document.documentElement.scrollHeight, bodyH: document.body.scrollHeight,
          sendDisabled: send?.disabled, items: items.length,
          failed: failed ? {
            rect: r(failed),
            error: failed.querySelector('[role="alert"]') ? r(failed.querySelector('[role="alert"]')) : null,
            retry: failed.querySelector("button:not([data-media=remove])") ? r(failed.querySelector("button:not([data-media=remove])")) : null,
            remove: failed.querySelector('[data-media="remove"]') ? r(failed.querySelector('[data-media="remove"]')) : null,
            thumbHidden: !failed.querySelector('[data-media="thumb"]') || getComputedStyle(failed.querySelector('[data-media="thumb"]')).display === "none",
          } : null,
        };
      }, v.kb);
      const m = await measureAttach();
      const wholeSend = m.send && m.send.top >= 0 && m.send.bottom <= m.vh + 0.5 && m.send.left >= 0 && m.send.right <= m.vw + 0.5 && m.send.bottom <= m.comp.bottom + 1;
      const capped = m.strip && m.strip.height <= v.cap + 1 && m.stripOverflowY === "auto" && m.ta && m.ta.top >= m.strip.bottom - 1 && m.ta.bottom <= m.vh + 0.5;
      const waitHidden = !m.wait || (m.wait.role === "status" && m.wait.w <= 1 && m.wait.h <= 1);
      check("4 attachments " + v.name + ": four files fit visible height, Send whole and enabled, strip capped at " + v.cap + "px", wholeSend && capped && waitHidden && m.overflowX <= 0 && m.scrollY === 0 && m.docH <= m.winH + 1 && m.bodyH <= m.vh + 1 && !m.sendDisabled && m.items === 4, JSON.stringify(m));
      await page.screenshot({ path: path.join(outDir, "visual-fixes-attach-" + v.name + ".png") });
      await page.locator('.composer [data-media="item"] [data-media="remove"]').first().click();
      state.failNextUpload = true;
      await page.locator('input[type=file][aria-label="Choose images"]').setInputFiles(attachPng("error.png"));
      await page.waitForSelector('.composer [data-media="item"][data-status="failed"]');
      await page.locator('.composer [data-media="strip"]').evaluate((e) => { e.scrollTop = e.scrollHeight; });
      await page.waitForTimeout(120);
      const f = await measureAttach();
      const failedFull = f.failed && Math.abs(f.failed.rect.width - f.strip.width) <= 1 && f.failed.thumbHidden;
      const errorInView = f.failed && f.failed.error && f.failed.error.width > 0 && f.failed.error.height > 0 && f.failed.error.top >= f.strip.top - 1 && f.failed.error.bottom <= f.strip.bottom + 1 && f.failed.error.bottom <= f.vh + 1;
      const separated = f.failed && f.failed.error && f.failed.retry && f.failed.remove && f.failed.error.right <= f.failed.retry.left + 1 && f.failed.retry.right <= f.failed.remove.left + 1 && f.failed.retry.height >= 44 && f.failed.remove.height >= 44;
      const failSend = f.send && f.send.top >= 0 && f.send.bottom <= f.vh + 0.5 && f.send.left >= 0 && f.send.right <= f.vw + 0.5 && f.send.bottom <= f.comp.bottom + 1 && f.sendDisabled;
      const waitHiddenF = !f.wait || (f.wait.role === "status" && f.wait.w <= 1 && f.wait.h <= 1);
      check("4 attachments " + f.vw + "x" + f.vh + (v.kb ? "-kb" : "") + ": failed row full width, error visible, Retry/Remove apart, Send disabled and whole", failedFull && errorInView && separated && failSend && waitHiddenF && f.overflowX <= 0 && f.scrollY === 0 && f.docH <= f.winH + 1 && f.bodyH <= f.vh + 1, JSON.stringify(f));
      await page.screenshot({ path: path.join(outDir, "visual-fixes-attach-failed-" + v.name + ".png") });
      await page.locator('.composer [data-media="item"][data-status="failed"] button:not([data-media="remove"])').click();
      await until(page, () => document.querySelectorAll('.composer [data-media="item"]').length === 4 && [...document.querySelectorAll('.composer [data-media="item"]')].every((x) => x.dataset.status === "ready"));
      check("4 attachments " + v.name + ": Retry resolves and Send enables", !(await page.locator('.composer button[type="submit"]').isDisabled()) && (await page.locator('.composer [data-media="item"]').count()) === 4);
      const unexpectedAttach = consoleErrors.filter((e) => !/status of 415/.test(e));
      check("4 attachments " + v.name + ": no unexpected console errors", unexpectedAttach.length === 0, unexpectedAttach.slice(0, 2).join(" | "));
    } finally { await ctx.close(); state.failNextUpload = false; state.assets.clear(); state.deleted.length = 0; }
  }

  // Item E: Options on home (short phone and tablet) with a long model and My templates, then the in-chat hard-limit form.
  for (const v of [
    { name: "320x420-125", w: 320, h: 420, big: true },
    { name: "568x320-125", w: 568, h: 320, big: true },
    { name: "768x1024-125", w: 768, h: 1024, big: true },
  ]) {
    state.emptyList = true; state.models = true; state.longModel = true; state.budgetReached = false;
    state.templates = [{ id: "c".repeat(32), name: "deploy-long-template-name", body: "A body long enough to wrap in the template text box without scrolling the Options panel sideways." }];
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: 1, isMobile: v.w <= 640, hasTouch: v.w <= 768 });
    try {
      await page.goto(base + "/");
      await page.waitForSelector(".chat-home .composer", { timeout: 8000 });
      if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(120); }
      await page.waitForFunction(() => /Default/.test(document.querySelector(".composer-bar .model-picker > summary")?.textContent ?? ""), null, { timeout: 5000 }).catch(() => {});
      await page.locator(".model-picker > summary").click();
      await page.waitForSelector(".model-menu .model-row");
      await page.locator(".model-row", { hasText: "litellm-reasoning-preview" }).locator('input[type="radio"]').check();
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector(".model-picker").open);
      await page.locator(".extras-toggle").click();
      await page.waitForSelector(".chat-home .extras.open");
      await page.waitForTimeout(120);
      const b = await page.evaluate(() => {
        const r = (e) => { const x = e.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right, width: x.width, height: x.height }; };
        const home = document.querySelector(".chat-home");
        const panel = document.querySelector(".chat-home .extras.open");
        const comp = document.querySelector(".chat-home .write .composer");
        const send = comp.querySelector('button[type="submit"]');
        const h1 = document.querySelector(".chat-home .write h1");
        const model = document.querySelector(".composer-bar .model-picker > summary");
        const choice = model.querySelector(".model-choice");
        const cs = getComputedStyle(choice);
        return {
          panel: r(panel), comp: r(comp), send: r(send), homeScroll: { st: home.scrollTop, sh: home.scrollHeight, ch: home.clientHeight },
          panelOverflow: getComputedStyle(panel).overflowY, panelSW: panel.scrollWidth, panelCW: panel.clientWidth,
          h1: h1 ? r(h1) : null, model: r(model), choiceWhite: cs.whiteSpace, choiceOverflow: cs.textOverflow,
          overflowX: document.documentElement.scrollWidth - innerWidth, windowScrollY: window.scrollY, vw: innerWidth, vh: innerHeight,
        };
      });
      const edges = Math.abs(b.panel.left - b.comp.left) <= 1 && Math.abs(b.panel.right - b.comp.right) <= 1;
      const oneControl = b.panel.height >= b.send.height - 1;
      const composerVisible = b.comp.top >= 0 && b.comp.bottom <= b.vh + 0.5 && b.send.top >= 0 && b.send.bottom <= b.vh + 0.5 && b.send.right <= b.vw + 0.5;
      const onlyPanel = b.homeScroll.st === 0 && b.homeScroll.sh <= b.homeScroll.ch + 1 && b.panelOverflow === "auto" && b.windowScrollY === 0 && b.overflowX <= 0;
      const headingHidden = v.h > 455 || (b.h1 && b.h1.height <= 2 && b.h1.width <= 2);
      const shortCompact = v.h > 455 || (Math.abs(b.model.height - b.send.height) <= 2 && b.choiceWhite === "nowrap" && b.choiceOverflow === "ellipsis");
      check("11 Options " + v.name + ": panel at least one control high, edges match, only panel scrolls, composer and Send inside view", edges && oneControl && composerVisible && onlyPanel && headingHidden && shortCompact, JSON.stringify(b));
      await page.locator(".extras.open summary", { hasText: "My templates" }).click();
      await page.waitForSelector(".extras.open .template-manager[open]");
      await page.waitForTimeout(220);
      const tpl = await page.evaluate(() => {
        const tm = document.querySelector(".extras.open .template-manager");
        const form = tm.querySelector("form");
        const name = tm.querySelector("input");
        const area = tm.querySelector("textarea");
        const panel = tm.closest(".extras.open");
        const label = name.closest("label");
        const range = document.createRange(); range.selectNodeContents(label.firstChild);
        const textRect = range.getBoundingClientRect();
        const code = tm.querySelector("li code");
        const rr = (e) => { const x = e.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right, width: x.width, height: x.height }; };
        return { sw: tm.scrollWidth - tm.clientWidth, formSw: form.scrollWidth - form.clientWidth, panelSw: panel.scrollWidth - panel.clientWidth, liSw: code ? code.closest("li").scrollWidth - code.closest("li").clientWidth : 0, name: rr(name), area: rr(area), labelText: { top: textRect.top, bottom: textRect.bottom, left: textRect.left, right: textRect.right }, panel: rr(panel), nameSw: name.scrollWidth - name.clientWidth, areaSw: area.scrollWidth - area.clientWidth };
      });
      const fieldsInside = tpl.name.left >= tpl.panel.left && tpl.name.right <= tpl.panel.right && tpl.area.right <= tpl.panel.right && tpl.nameSw <= 1 && tpl.areaSw <= 1;
      const labelClear = tpl.labelText.bottom <= tpl.name.top + 1;
      check("11 Options " + v.name + ": template form fits without sideways scroll and label does not overlap its field", tpl.sw <= 1 && tpl.formSw <= 1 && tpl.panelSw <= 1 && tpl.liSw <= 1 && fieldsInside && labelClear, JSON.stringify(tpl));
      await page.getByRole("button", { name: "Edit template deploy-long-template-name" }).click();
      const edited = await page.evaluate(() => ({ name: document.querySelector(".template-manager input").value, cancel: !! [...document.querySelectorAll(".template-manager button")].find((x) => x.textContent.trim() === "Cancel") }));
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      const exited = await page.evaluate(() => ({ name: document.querySelector(".template-manager input").value, add: !! [...document.querySelectorAll(".template-manager button")].find((x) => x.textContent.trim() === "Add template") }));
      await page.locator(".extras.open summary", { hasText: "My templates" }).click();
      await page.screenshot({ path: path.join(outDir, "visual-fixes-options-" + v.name + ".png") });
      check("11 Options " + v.name + ": Edit loads the template and Cancel exits editing", edited.name === "deploy-long-template-name" && edited.cancel && exited.name === "" && exited.add, JSON.stringify({ edited, exited }));
      check("11 Options " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
    } finally { await ctx.close(); }
  }
  state.templates = []; state.longModel = false;

  // Chosen long model name: the composer keeps it to one line with ellipsis, never wider than the space left beside
  // the other controls, chevron and Send; the full name stays in the button title and the open menu's Current model.
  state.emptyList = true; state.models = true; state.longModel = true;
  try {
    for (const v of [
      { name: "390", w: 390, h: 844, big: false, mobile: true },
      { name: "768", w: 768, h: 1024, big: false, mobile: false },
      { name: "768-125", w: 768, h: 1024, big: true, mobile: false },
      { name: "1440", w: 1440, h: 900, big: false, mobile: false },
    ]) {
      const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: 1, isMobile: v.mobile, hasTouch: v.mobile });
      try {
        await page.goto(base + "/");
        await page.waitForSelector(".chat-home .composer", { timeout: 8000 });
        await page.waitForFunction(() => /Default/.test(document.querySelector(".composer-bar .model-picker > summary")?.textContent ?? ""), null, { timeout: 5000 }).catch(() => {});
        if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(120); }
        await page.locator(".model-picker > summary").click();
        await page.waitForSelector(".model-menu .model-row");
        await page.locator(".model-row", { hasText: "litellm-reasoning-preview" }).locator('input[type="radio"]').check();
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector(".model-picker").open);
        await page.waitForTimeout(100);
        const m = await page.evaluate(() => {
          const rr = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
          const lineCount = (e) => {
            const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
            const range = document.createRange();
            const tops = new Set();
            for (let n = w.nextNode(); n; n = w.nextNode()) {
              range.selectNodeContents(n);
              for (const r of range.getClientRects()) if (r.width > 0.1 && r.height > 0.1) tops.add(Math.round(r.top));
            }
            return tops.size;
          };
          const summary = document.querySelector(".composer-bar .model-picker > summary");
          const choice = summary.querySelector(".model-choice");
          const send = document.querySelector('.composer-bar button[type="submit"]');
          const comp = document.querySelector(".composer");
          const cs = getComputedStyle(choice);
          const after = getComputedStyle(summary, "::after");
          const bar = [...document.querySelectorAll(".composer-bar button:not([hidden]), .composer-bar summary")].filter((e) => getComputedStyle(e).display !== "none").map(rr);
          return {
            summary: rr(summary), choice: rr(choice), send: send ? rr(send) : null, comp: rr(comp), bar,
            title: summary.getAttribute("title"), text: choice.textContent.trim(),
            choiceLines: lineCount(choice), whiteSpace: cs.whiteSpace, overflow: cs.overflow, textOverflow: cs.textOverflow,
            choiceScrollW: choice.scrollWidth, choiceClientW: choice.clientWidth,
            summaryScrollW: summary.scrollWidth, summaryClientW: summary.clientWidth,
            afterDisplay: after.display, afterW: parseFloat(after.width) || 0,
            bodyW: document.documentElement.scrollWidth, vw: innerWidth, vh: innerHeight,
          };
        });
        const wanted = "litellm-reasoning-preview-2026-12-16-with-extended-context";
        const oneLine = m.choiceLines === 1 && m.whiteSpace === "nowrap" && m.overflow === "hidden" && m.textOverflow === "ellipsis";
        const clipped = m.choiceScrollW > m.choiceClientW && m.summaryScrollW <= m.summaryClientW + 1;
        const inside = m.summary.left >= m.comp.left - 1 && m.summary.right <= m.comp.right + 1 && m.send && m.send.right <= m.comp.right + 1 && m.send.left >= m.comp.left - 1;
        const clearOfSend = m.send && (m.summary.right <= m.send.left + 1 || m.send.right <= m.summary.left + 1);
        const chevron = v.w <= 640 ? m.afterDisplay === "none" : m.afterDisplay !== "none" && m.afterW > 0;
        const named = m.title === wanted;
        check("visual-fixes long model " + v.name + ": one line with ellipsis, fits beside controls, chevron whole, full title", oneLine && clipped && inside && clearOfSend && chevron && named && m.text === wanted && m.bodyW <= m.vw, JSON.stringify(m));
        await page.screenshot({ path: path.join(outDir, "visual-fixes-long-model-" + v.name + ".png") });
        await page.locator(".model-picker > summary").click();
        await page.waitForSelector(".model-menu .model-current");
        const current = await page.locator(".model-menu .model-current").textContent();
        check("visual-fixes long model " + v.name + ": open menu Current model keeps the full name", current.includes(wanted), current ?? "");
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector(".model-picker").open);
        check("visual-fixes long model " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
      } finally { await ctx.close(); }
    }
  } finally { state.emptyList = false; state.models = false; state.longModel = false; }

  for (const v of [{ name: "320x420-125", w: 320, h: 420, big: true }, { name: "568x320-125", w: 568, h: 320, big: true }]) {
    state.emptyList = false; state.models = true; state.longModel = false; state.budgetReached = true; state.templates = [];
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    try {
      await page.goto(base + "/");
      if (v.big) await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger"));
      await page.waitForSelector(".composer", { timeout: 8000 });
      await page.waitForFunction(() => !!document.querySelector(".extras.open") || !!document.querySelector(".limit-notice"), null, { timeout: 5000 }).catch(() => {});
      if (!(await page.locator(".extras.open").count())) await page.locator(".extras-toggle").click();
      await page.waitForSelector(".extras.open");
      await page.waitForSelector(".extras.open details.usage");
      if (!(await page.locator(".extras.open details.usage").evaluate((d) => d.open))) await page.locator(".extras.open details.usage > summary").click();
      await page.waitForSelector(".extras.open details.usage form", { state: "visible" });
      await page.waitForTimeout(100);
      const m = await page.evaluate(() => {
        const rr = (e) => { const x = e.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right, width: x.width, height: x.height }; };
        const panel = document.querySelector(".extras.open");
        const comp = document.querySelector(".composer");
        const send = comp.querySelector('button[type="submit"]');
        const log = document.querySelector(".log");
        const form = panel.querySelector("details.usage form");
        const label = form.querySelector("label");
        const input = label.querySelector("input");
        const range = document.createRange(); range.selectNodeContents(label.firstChild);
        const textRect = range.getBoundingClientRect();
        const lc = log ? getComputedStyle(log) : null;
        return { panel: rr(panel), comp: rr(comp), send: rr(send), vw: innerWidth, vh: innerHeight, logPad: lc ? [lc.paddingTop, lc.paddingBottom] : null, panelOverflow: getComputedStyle(panel).overflowY, panelSW: panel.scrollWidth - panel.clientWidth, formSw: form.scrollWidth - form.clientWidth, input: rr(input), labelText: { top: textRect.top, bottom: textRect.bottom }, inputSW: input.scrollWidth - input.clientWidth, overflowX: document.documentElement.scrollWidth - innerWidth, scrollY: window.scrollY, docH: document.documentElement.scrollHeight };
      });
      const visible = m.comp.top >= 0 && m.comp.bottom <= m.vh + 0.5 && m.send.top >= 0 && m.send.bottom <= m.vh + 0.5;
      const logZero = m.logPad && m.logPad[0] === "0px" && m.logPad[1] === "0px";
      const fits = m.panel.height >= m.send.height - 1 && m.panelOverflow === "auto" && m.panelSW <= 1 && m.formSw <= 1 && m.inputSW <= 1 && m.input.left >= m.panel.left && m.input.right <= m.panel.right && m.labelText.bottom <= m.input.top + 1;
      check("11 Options in-chat " + v.name + ": hard-limit form fits, log block padding removed, Send inside visible height, only panel scrolls", visible && logZero && fits && m.overflowX <= 0 && m.scrollY === 0 && m.docH <= m.vh + 1, JSON.stringify(m));
      check("11 Options in-chat " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
    } finally { await ctx.close(); state.budgetReached = false; }
  }
  state.budgetReached = false; state.models = false; state.emptyList = false;

  // A: a late sign-out refusal is revealed inside the open drawer, above the scrolled history, with Menu still reachable.
  for (const v of [
    { name: "320x420-125", w: 320, h: 420, big: true },
    { name: "568x320", w: 568, h: 320, big: false },
    { name: "568x320-125", w: 568, h: 320, big: true },
  ]) {
    state.emptyList = false; state.models = false; state.manyChats = true; state.notifications = true; state.logoutFail = true; state.logoutDelayMs = 300; state.logoutStarted = false;
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    try {
      await page.goto(base + "/chat/" + "a".repeat(32));
      await page.waitForSelector(".vitem", { timeout: 8000 });
      await page.waitForSelector(".composer", { timeout: 8000 });
      if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(100); }
      await page.locator(".mobile-drawer-open").click();
      await page.waitForSelector('.chat-app[data-drawer="open"] .side');
      await page.waitForTimeout(120);
      await page.locator(".bar-toggle").click();
      await page.waitForSelector(".bar-actions.open");
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      const end = Date.now() + 3000;
      while (!state.logoutStarted && Date.now() < end) await page.waitForTimeout(10);
      await page.locator(".bar-toggle").click();
      await page.waitForFunction(() => !document.querySelector(".bar-actions.open"));
      await page.waitForSelector('.side [role="alert"]', { timeout: 5000 });
      await page.waitForTimeout(140);
      const m = await page.evaluate(() => {
        const rr = (e) => { const x = e.getBoundingClientRect(); return { top: x.top, bottom: x.bottom, left: x.left, right: x.right, width: x.width, height: x.height }; };
        const alert = document.querySelector('.side [role="alert"]');
        const side = document.querySelector(".side");
        const menu = document.querySelector(".bar-toggle");
        const ar = rr(alert), sr = rr(side), mr = rr(menu);
        const hit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
        return { alert: ar, side: sr, menu: mr, vw: innerWidth, vh: innerHeight, sideScroll: side.scrollTop, alertCount: document.querySelectorAll('[role="alert"]').length, text: alert.textContent, menuHit: hit === menu || menu.contains(hit), overflowX: document.documentElement.scrollWidth - innerWidth };
      });
      const visible = m.alert.top >= m.side.top - 1 && m.alert.bottom <= m.side.bottom + 1 && m.alert.top >= 0 && m.alert.bottom <= m.vh && m.alert.left >= 0 && m.alert.right <= m.vw;
      const menuOk = m.menu.top >= 0 && m.menu.bottom <= m.vh && m.menuHit;
      check("A late sign-out " + v.name + ": one full refusal visible inside open drawer without page scroll, Menu reachable", visible && menuOk && m.alertCount === 1 && m.text === "Could not sign out. Try again." && m.overflowX <= 0, JSON.stringify(m));
      await page.screenshot({ path: path.join(outDir, "visual-fixes-late-logout-" + v.name + ".png") });
      const unexpectedSignOut = consoleErrors.filter((e) => !/status of 503/.test(e));
      check("A late sign-out " + v.name + ": no unexpected console errors", unexpectedSignOut.length === 0, unexpectedSignOut.slice(0, 2).join(" | "));
    } finally { await ctx.close(); state.manyChats = false; state.notifications = false; state.logoutFail = false; state.logoutDelayMs = 0; state.logoutStarted = false; }
  }

  // B: a long unbroken Markdown column header wraps inside its label column and never covers the amount.
  for (const v of [
    { name: "320x640-light", w: 320, h: 640, scheme: "light", big: false },
    { name: "320x640-dark-125", w: 320, h: 640, scheme: "dark", big: true },
    { name: "390x844-light", w: 390, h: 844, scheme: "light", big: false },
    { name: "390x844-dark-125", w: 390, h: 844, scheme: "dark", big: true },
    { name: "768x1024-light", w: 768, h: 1024, scheme: "light", big: false },
    { name: "768x1024-dark-125", w: 768, h: 1024, scheme: "dark", big: true },
  ]) {
    state.emptyList = false; state.models = false; state.hold = false; state.customTable = true;
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, colorScheme: v.scheme, deviceScaleFactor: v.w <= 640 ? 2 : 1, isMobile: v.w <= 640, hasTouch: v.w <= 640, permissions: ["clipboard-read", "clipboard-write"] });
    try {
      await page.goto(base + "/chat/" + PLAIN);
      await page.waitForSelector(".tablewrap.stacked .cell-label code", { timeout: 8000 });
      if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(160); }
      const m = await page.evaluate(() => {
        const rr = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const union = (rects) => {
          const live = [...rects].filter((r) => r.width > 0.1 && r.height > 0.1);
          if (!live.length) return null;
          return { top: Math.min(...live.map((r) => r.top)), bottom: Math.max(...live.map((r) => r.bottom)), left: Math.min(...live.map((r) => r.left)), right: Math.max(...live.map((r) => r.right)) };
        };
        const overlap = (a, b) => !!a && !!b && Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
        const wrap = document.querySelector(".tablewrap.stacked");
        const table = wrap.querySelector("table");
        const cells = [...wrap.querySelectorAll("tbody td")].map((td) => {
          const label = td.querySelector(".cell-label");
          const value = td.querySelector(".cell-value");
          const lr = document.createRange(); lr.selectNodeContents(label);
          const labelRect = union(lr.getClientRects());
          const valueRect = rr(value);
          return { label: label.textContent.trim(), overlap: overlap(labelRect, valueRect), labelRect, valueRect, valueText: value.textContent.trim(), labelInside: labelRect && labelRect.right <= valueRect.left + 0.5 };
        });
        return {
          cells,
          cols: wrap.querySelectorAll("thead th").length,
          rows: wrap.querySelectorAll("tbody tr").length,
          overflowX: document.documentElement.scrollWidth - innerWidth,
          wrapOverflow: wrap.scrollWidth - wrap.clientWidth,
          tableOverflow: table.scrollWidth - table.clientWidth,
          targets: [...wrap.querySelectorAll(".cell-value")].map((e) => e.textContent.trim()),
        };
      });
      const ok = m.cols === 5 && m.rows === 2 && m.cells.length === 10 && m.cells.every((c) => !c.overlap && c.labelInside) && m.targets.includes("Rp 154.000") && m.targets.includes("Rp 95.000") && m.overflowX <= 0 && m.wrapOverflow <= 1 && m.tableOverflow <= 1;
      check("B custom table " + v.name + ": long header wraps inside its label column, amounts clear and intact", ok, JSON.stringify({ cols: m.cols, rows: m.rows, cells: m.cells.filter((c) => c.overlap || !c.labelInside).slice(0, 3), overflowX: m.overflowX, wrapOverflow: m.wrapOverflow, tableOverflow: m.tableOverflow, targets: m.targets }));
      if (v.name === "390x844-light") {
        await page.locator('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]').click();
        let copied = "";
        for (let i = 0; i < 40 && copied !== CUSTOM_TABLE_ANSWER; i++) {
          await page.waitForTimeout(25);
          copied = await page.evaluate(() => navigator.clipboard.readText()).catch(() => "");
        }
        check("B custom table 390x844-light: Copy preserves the source Markdown and amounts", copied === CUSTOM_TABLE_ANSWER, JSON.stringify({ got: copied.slice(0, 120), want: CUSTOM_TABLE_ANSWER.slice(0, 120), equal: copied === CUSTOM_TABLE_ANSWER }));
      }
      await page.screenshot({ path: path.join(outDir, "visual-fixes-custom-table-" + v.name + ".png") });
      check("B custom table " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
    } finally { await ctx.close(); state.customTable = false; }
  }

  // C: during a reply on a 768 tablet with Larger text, model, Steer and Queue stay readable and clickable; Send returns.
  for (const scheme of ["light", "dark"]) {
    state.emptyList = false; state.models = true; state.longModel = true; state.hold = true; state.held = []; state.log.length = 0;
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: 768, height: 1024 }, colorScheme: scheme, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
    try {
      await page.goto(base + "/chat/" + PLAIN);
      await page.waitForSelector(".vitem", { timeout: 8000 });
      await page.waitForSelector("#composer-input", { timeout: 8000 });
      await page.waitForFunction(() => /Default/.test(document.querySelector(".composer-bar .model-picker > summary")?.textContent ?? ""), null, { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger"));
      await page.waitForTimeout(120);
      await page.fill("#composer-input", "Start a reply");
      await page.locator('.composer button[type="submit"]').click();
      await page.waitForSelector('.composer [data-intent="steer"]', { timeout: 8000 });
      await page.waitForSelector('.composer [data-intent="queue"]', { timeout: 5000 });
      await page.fill("#composer-input", "Steer this reply");
      await page.waitForTimeout(100);
      const m = await page.evaluate(() => {
        const rr = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const rangeRect = (e) => { const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); const r = document.createRange(); const tops = []; for (let n = w.nextNode(); n; n = w.nextNode()) { r.selectNodeContents(n); for (const x of r.getClientRects()) if (x.width > 0.1 && x.height > 0.1) tops.push(Math.round(x.top)); } return { count: new Set(tops).size }; };
        const overlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
        const summary = document.querySelector(".composer-bar .model-picker > summary");
        const choice = summary.querySelector(".model-choice");
        const prefix = summary.querySelector(".model-prefix");
        const steer = document.querySelector('.composer [data-intent="steer"]');
        const queue = document.querySelector('.composer [data-intent="queue"]');
        const send = document.querySelector('.composer button[type="submit"]');
        const comp = document.querySelector(".composer");
        const hit = (e) => { const r = rr(e); const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2; const t = document.elementFromPoint(x, y); return !!t && (t === e || e.contains(t)); };
        const sm = rr(summary), st = rr(steer), qu = rr(queue);
        const ch = getComputedStyle(choice);
        const cr = rr(comp);
        return {
          viewport: { vw: innerWidth, vh: innerHeight }, comp: cr, summary: sm, choice: rr(choice), steer: st, queue: qu, send: send ? rr(send) : null,
          sendDisplay: send ? getComputedStyle(send).display : null,
          prefix: { w: rr(prefix).width, h: rr(prefix).height, pos: getComputedStyle(prefix).position },
          chevron: getComputedStyle(summary, "::after").display,
          padding: getComputedStyle(summary).paddingLeft + " / " + getComputedStyle(summary).paddingRight,
          choiceStyle: { whiteSpace: ch.whiteSpace, overflow: ch.overflow, textOverflow: ch.textOverflow },
          choiceText: choice.textContent.trim(), choiceLines: rangeRect(choice)?.count ?? 0,
          steerText: steer.textContent.trim(), steerLines: rangeRect(steer)?.count ?? 0,
          queueText: queue.textContent.trim(), queueLines: rangeRect(queue)?.count ?? 0,
          overlapSummarySteer: overlap(sm, st), overlapSummaryQueue: overlap(sm, qu), overlapSteerQueue: overlap(st, qu),
          inside: sm.left >= cr.left - 1 && qu.right <= cr.right + 1 && sm.top >= cr.top - 1,
          hits: { summary: hit(summary), steer: hit(steer), queue: hit(queue) },
          disabled: { steer: steer.disabled, queue: queue.disabled },
        };
      });
      const readable = m.summary.width >= 44 && m.summary.height >= 44 && m.steer.width >= 44 && m.queue.width >= 44 && m.choiceLines === 1 && m.steerLines === 1 && m.queueLines === 1 && m.choiceText.length > 0 && m.steerText === "Steer" && m.queueText === "Queue";
      const noOverlap = !m.overlapSummarySteer && !m.overlapSummaryQueue && !m.overlapSteerQueue && m.inside;
      const clickable = m.hits.summary && m.hits.steer && m.hits.queue && !m.disabled.steer && !m.disabled.queue;
      const hiddenExtras = m.sendDisplay === "none" && m.prefix.pos === "absolute" && m.prefix.w <= 1 && m.prefix.h <= 1 && m.chevron === "none" && m.padding === "6px / 6px";
      const ellipsis = m.choiceStyle.whiteSpace === "nowrap" && m.choiceStyle.overflow === "hidden" && m.choiceStyle.textOverflow === "ellipsis";
      check("C running 768x1024-125 " + scheme + ": model, Steer, Queue readable, apart, clickable; disabled Send hidden", readable && noOverlap && clickable && hiddenExtras && ellipsis, JSON.stringify(m));
      await page.screenshot({ path: path.join(outDir, "visual-fixes-running-768x1024-125-" + scheme + ".png") });
      await page.locator(".model-picker > summary").click();
      await page.waitForSelector(".model-menu .model-row");
      const menuHasFull = await page.evaluate(() => document.querySelector(".model-menu")?.textContent.includes("litellm-reasoning-preview-2026-12-16-with-extended-context") || false);
      check("C running 768x1024-125 " + scheme + ": the menu keeps the full long model name", menuHasFull);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector(".model-picker").open);
      await page.locator('.composer [data-intent="steer"]').click();
      let steered = false;
      for (let i = 0; i < 100 && !steered; i++) { await page.waitForTimeout(20); steered = state.log.some((l) => l.startsWith("POST ") && l.includes("/steer")); }
      check("C running 768x1024-125 " + scheme + ": Steer is clickable and sends the live run its message", steered, state.log.slice(-3).join(" | "));
      await page.fill("#composer-input", "Queue this next");
      await page.waitForTimeout(80);
      await page.locator('.composer [data-intent="queue"]').click();
      let queued = false;
      for (let i = 0; i < 100 && !queued; i++) { await page.waitForTimeout(20); queued = state.log.some((l) => l.startsWith("POST ") && l.includes("/queue")); }
      check("C running 768x1024-125 " + scheme + ": Queue is clickable and stores the follow-up", queued, state.log.slice(-3).join(" | "));
      for (const fn of state.held.splice(0)) fn();
      await page.waitForFunction(() => !document.querySelector(".composer [data-intent]"), null, { timeout: 5000 });
      await page.waitForTimeout(120);
      const done = await page.evaluate(() => {
        const send = document.querySelector('.composer button[type="submit"]');
        const comp = document.querySelector(".composer");
        if (!send) return null;
        const r = send.getBoundingClientRect(), c = comp.getBoundingClientRect();
        return { display: getComputedStyle(send).display, top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight, comp: { left: c.left, right: c.right, top: c.top, bottom: c.bottom } };
      });
      const sendBack = done && done.display !== "none" && done.width >= 44 && done.height >= 44 && done.top >= 0 && done.bottom <= done.vh + 0.5 && done.left >= 0 && done.right <= done.vw + 0.5 && done.top >= done.comp.top - 1 && done.bottom <= done.comp.bottom + 1;
      check("C running 768x1024-125 " + scheme + ": after completion Send returns whole inside the visible composer", sendBack, JSON.stringify(done));
      check("C running 768x1024-125 " + scheme + ": no console errors", consoleErrors.filter((e) => !/status of 404/.test(e)).length === 0, consoleErrors.slice(0, 2).join(" | "));
    } finally { await ctx.close(); state.hold = false; state.held = []; state.longModel = false; state.models = false; }
  }

  // D: Copy feedback becomes a two-column row with the feedback spanning both columns; no word breaks mid-word.
  for (const v of [
    { name: "320x640-dark-125-copied", w: 320, h: 640, scheme: "dark", big: true, fail: false },
    { name: "320x640-light-125-failed", w: 320, h: 640, scheme: "light", big: true, fail: true },
    { name: "390x844-dark-failed", w: 390, h: 844, scheme: "dark", big: false, fail: true },
  ]) {
    state.emptyList = false; state.models = false; state.hold = false; state.customTable = false;
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, colorScheme: v.scheme, deviceScaleFactor: 2, isMobile: true, hasTouch: true, permissions: ["clipboard-read", "clipboard-write"] });
    try {
      await page.goto(base + "/chat/" + PLAIN);
      await page.waitForSelector('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]', { timeout: 8000 });
      if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(120); }
      if (v.fail) await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")), readText: () => Promise.resolve("") } }));
      await page.locator('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]').click();
      await page.waitForFunction((want) => document.querySelector('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]')?.textContent.trim() === want, v.fail ? "Copy failed" : "Copied", { timeout: 3000 });
      await page.waitForTimeout(80);
      const measure = () => page.evaluate(() => {
        const rr = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const wordBreaks = (el) => {
          const bad = [];
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const range = document.createRange();
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const re = /\S+/g; let m;
            while ((m = re.exec(n.textContent))) {
              range.setStart(n, m.index); range.setEnd(n, m.index + m[0].length);
              const rects = [...range.getClientRects()].filter((r) => r.width > 0.1 && r.height > 0.1);
              if (new Set(rects.map((r) => Math.round(r.top))).size > 1) bad.push({ word: m[0], lines: rects.length });
            }
          }
          return bad;
        };
        const controls = document.querySelector('.turn.assistant .turn-controls[data-latest="true"]');
        const buttons = [...controls.querySelectorAll("button")];
        const copy = controls.querySelector('[data-control="copy"]');
        const others = buttons.filter((b) => b.dataset.control !== "copy");
        const cr = rr(controls), cpy = rr(copy);
        const reply = controls.closest(".turn");
        const feedbackSpan = copy.querySelector("span:not(.turn-copy-label)");
        return {
          vw: innerWidth, controls: cr, reply: rr(reply), copy: cpy, copyText: copy.textContent.trim(), feedbackSpan: !!feedbackSpan,
          others: others.map((b) => ({ control: b.dataset.control, text: b.textContent.trim(), ...rr(b), overflow: b.scrollWidth - b.clientWidth, breaks: wordBreaks(b) })),
          copyBreaks: wordBreaks(copy), copyOverflow: copy.scrollWidth - copy.clientWidth,
          othersGap: others.length === 2 ? Math.round(others[1].getBoundingClientRect().left - others[0].getBoundingClientRect().right) : null,
        };
      });
      const m = await measure();
      const want = v.fail ? "Copy failed" : "Copied";
      const feedbackLayout = m.copyText === want && m.feedbackSpan && m.copy.top + m.copy.height <= m.others[0].top + 1 && Math.abs(m.copy.left - m.controls.left) <= 1.5 && m.others.length === 2 && Math.abs(m.others[0].top - m.others[1].top) <= 1.5 && Math.abs(m.others[0].width - m.others[1].width) <= 1.5 && Math.abs((m.othersGap ?? 0) - 4) <= 1.5 && m.controls.left >= m.reply.left - 1 && m.controls.right <= m.reply.right + 1 && m.controls.right <= m.vw + 1;
      const noBreaks = m.copyBreaks.length === 0 && m.others.every((b) => b.breaks.length === 0 && b.overflow <= 1) && m.copyOverflow <= 1;
      check("D copy feedback " + v.name + ": feedback spans both columns aligned start, two equal columns 4px apart, words intact", feedbackLayout && noBreaks, JSON.stringify(m));
      await page.screenshot({ path: path.join(outDir, "visual-fixes-copy-feedback-" + v.name + ".png") });
      await page.waitForFunction(() => document.querySelector('.turn.assistant .turn-controls[data-latest="true"] [data-control="copy"]')?.textContent.trim() === "Copy", null, { timeout: 3500 });
      await page.waitForTimeout(60);
      const idle = await measure();
      const idleRow = await page.evaluate(() => { const bs = [...document.querySelectorAll('.turn.assistant .turn-controls[data-latest="true"] button')].map((b) => b.getBoundingClientRect()); return Math.max(...bs.map((r) => r.top)) - Math.min(...bs.map((r) => r.top)) <= 2; });
      check("D copy feedback " + v.name + ": idle Copy label and one-row layout return", idle.copyText === "Copy" && idle.copy.width >= 44 && idle.copy.height >= 44 && idleRow, JSON.stringify({ idleText: idle.copyText, idleRow }));
      check("D copy feedback " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
    } finally { await ctx.close(); }
  }

  // F: decimal provider charges stay on one line while the label wraps first, and the normal desktop table stays a table.
  for (const v of [
    { name: "320x640-light-125", w: 320, h: 640, scheme: "light", big: true, stacked: true },
    { name: "320x640-dark-125", w: 320, h: 640, scheme: "dark", big: true, stacked: true },
    { name: "1024x768-light", w: 1024, h: 768, scheme: "light", big: false, stacked: false },
  ]) {
    state.admin = true; state.writing = null;
    const { ctx, page, consoleErrors } = await openPage(browser, { viewport: { width: v.w, height: v.h }, colorScheme: v.scheme, deviceScaleFactor: v.w <= 640 ? 2 : 1, isMobile: v.w <= 640, hasTouch: v.w <= 640 });
    try {
      await page.goto(base + "/admin/usage");
      await page.waitForSelector(".provider-usage .usage-table tbody tr", { timeout: 8000 });
      if (v.big) { await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger")); await page.waitForTimeout(150); }
      const m = await page.evaluate(() => {
        const rr = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const union = (rects) => { const live = [...rects].filter((r) => r.width > 0.1 && r.height > 0.1); return live.length ? { top: Math.min(...live.map((r) => r.top)), bottom: Math.max(...live.map((r) => r.bottom)), left: Math.min(...live.map((r) => r.left)), right: Math.max(...live.map((r) => r.right)) } : null; };
        const wrap = document.querySelector(".provider-usage");
        const table = wrap.querySelector(".usage-table");
        const thead = table.querySelector("thead");
        const rows = [...table.querySelectorAll("tbody tr")].map((tr) => {
          const td = tr.querySelector("td:last-child");
          const label = td.querySelector(".cell-label");
          const node = [...td.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim() !== "");
          const lr = document.createRange(); lr.selectNodeContents(label);
          const vr = document.createRange(); vr.selectNodeContents(node);
          const labelRect = union(lr.getClientRects());
          const valueRects = [...vr.getClientRects()].filter((r) => r.width > 0.1 && r.height > 0.1);
          const valueRect = union(valueRects);
          const overlap = !!labelRect && Math.min(labelRect.right, valueRect.right) - Math.max(labelRect.left, valueRect.left) > 0.5 && Math.min(labelRect.bottom, valueRect.bottom) - Math.max(labelRect.top, valueRect.top) > 0.5;
          const tdr = rr(td);
          const labelHidden = getComputedStyle(label).display === "none" || !labelRect;
          return { text: node.textContent.replace(/\s|\u00a0/g, " ").trim(), valueLines: valueRects.length, overlap, labelRect, valueRect, labelHidden, labelInside: labelHidden || (labelRect.left >= tdr.left - 1 && labelRect.right <= tdr.right + 1), valueInside: valueRect.left >= tdr.left - 1 && valueRect.right <= tdr.right + 1 };
        });
        const thVisible = getComputedStyle(thead).position !== "absolute" && thead.getBoundingClientRect().height > 1;
        return { rows, thVisible, overflowX: document.documentElement.scrollWidth - innerWidth, wrapOverflow: wrap.scrollWidth - wrap.clientWidth, tableOverflow: table.scrollWidth - table.clientWidth, stacked: getComputedStyle(table).display === "block" };
      });
      const amountsOneLine = m.rows.length === 2 && m.rows.every((r) => r.text === "Rp 15,4" && r.valueLines === 1 && !r.overlap && r.labelInside && r.valueInside);
      const layout = v.stacked ? (m.stacked && !m.thVisible && m.wrapOverflow <= 1 && m.tableOverflow <= 1 && m.overflowX <= 0) : (m.thVisible && !m.stacked && m.wrapOverflow <= 1 && m.tableOverflow <= 1 && m.overflowX <= 0);
      check("F provider charge " + v.name + ": decimal amounts stay one line, label wraps first without overlap, table mode correct", amountsOneLine && layout, JSON.stringify(m));
      await page.locator(".provider-usage").scrollIntoViewIfNeeded();
      await page.waitForTimeout(60);
      await page.screenshot({ path: path.join(outDir, "visual-fixes-provider-charge-" + v.name + ".png") });
      check("F provider charge " + v.name + ": no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
    } finally { await ctx.close(); state.admin = false; }
  }
}

// ONLY=visual-nice: nice visual check items 3-10 and the signed-in blog index header.
async function visualNice(browser) {
  const entryBox = (page) => page.evaluate(() => {
    const box = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
    const ed = document.querySelector(".edition");
    const card = document.querySelector(".edition a.article");
    return {
      cta: box(".entry .signin-action"), h1: box(".entry .welcome h1"),
      edition: ed ? { ...box(".edition"), pending: ed.hasAttribute("data-pending") } : null,
      card: card ? box(".edition a.article") : null, cardText: card?.textContent ?? "",
      cardOverflow: card ? { sw: card.scrollWidth - card.clientWidth, sh: card.scrollHeight - card.clientHeight } : null,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      pageHeight: document.documentElement.scrollHeight,
    };
  });
  let normalCardHeight = 0;
  state.entryPost = true;
  state.entryDelayMs = 900;
  try {
    for (const v of [{ name: "normal", long: false, big: false }, { name: "long", long: true, big: false }, { name: "long-125", long: true, big: true }]) {
      state.entryLong = v.long;
      state.visitor = true;
      const { ctx, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "dark", deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      try {
        await page.goto(base + "/");
        await page.waitForSelector(".entry .signin-action", { timeout: 8000 });
        if (v.big) await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger"));
        await page.waitForTimeout(80);
        const pending = await entryBox(page);
        await page.waitForSelector(".edition a.article", { timeout: 8000 });
        await page.waitForTimeout(120);
        const ready = await entryBox(page);
        const sky = await page.evaluate(() => {
          const css = (sel, prop) => { const e = document.querySelector(sel); return e ? getComputedStyle(e)[prop] : ""; };
          return { rim: css(".sky-rim", "stroke"), hatch: css(".sky-hatch", "stroke"), inner: css(".sky-inner", "stroke"), stipple: css(".sky-stipple", "fill"), stars: css(".sky-stars", "stroke") };
        });
        if (v.name === "normal") normalCardHeight = ready.card?.height ?? 0;
        const anchored = pending.cta && ready.cta && pending.h1 && ready.h1 && Math.abs(ready.cta.bottom - pending.cta.bottom) <= 4 && Math.abs(ready.h1.top - pending.h1.top) <= 4;
        const readable = ready.card && ready.card.left >= 0 && ready.card.right <= 390 + 0.5 && ready.card.bottom <= Math.max(844, ready.pageHeight) + 1 && ready.cardOverflow.sw <= 1 && ready.cardOverflow.sh <= 1 && ready.cardText.length > 20 && ready.overflowX <= 0 && pending.edition?.pending === true && pending.edition.height > 0;
        const longGrew = !v.long || (ready.card && ready.card.height > normalCardHeight + 8);
        check("visual-nice item 9, entry " + v.name + ": pending and ready leave Google in the same place; card stays readable and grows down", anchored && Boolean(readable) && Boolean(longGrew),
          JSON.stringify({ pendingCta: pending.cta?.bottom, readyCta: ready.cta?.bottom, pendingH1: pending.h1?.top, readyH1: ready.h1?.top, card: ready.card, normalCardHeight, overflow: ready.cardOverflow }));
        check("visual-nice item 10, dark Scorpius detail uses etched ink only inside: " + v.name, sky.rim === "rgb(20, 19, 17)" && sky.hatch === "rgb(20, 19, 17)" && sky.inner === "rgb(20, 19, 17)" && sky.stipple === "rgb(20, 19, 17)" && sky.stars === "rgb(244, 241, 234)", JSON.stringify(sky));
      } finally { await ctx.close(); state.visitor = false; }
    }
  } finally { state.entryPost = false; state.entryLong = false; state.entryDelayMs = 0; state.visitor = false; }

  // Drawer search gap with and without author access.
  for (const noWriting of [false, true]) {
    state.noWriting = noWriting;
    const { ctx, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "dark", deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    try {
      await page.goto(base + "/");
      await page.waitForSelector(".composer", { timeout: 8000 });
      await page.getByRole("button", { name: /open sidebar/i }).first().click();
      await page.waitForTimeout(150);
      const m = await page.evaluate(() => {
        const e = document.querySelector(".side .search");
        const prev = e?.previousElementSibling;
        const r = e?.getBoundingClientRect(), p = prev?.getBoundingClientRect();
        return { mt: e ? getComputedStyle(e).marginTop : "", gap: r && p ? r.top - p.bottom : null, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      });
      check("visual-nice item 8, drawer search gap (" + (noWriting ? "reader" : "author") + "): 8px below the row above, nothing sideways", m.mt === "8px" && m.gap != null && Math.abs(m.gap - 8) <= 1 && m.overflowX <= 0, JSON.stringify(m));
    } finally { await ctx.close(); state.noWriting = false; }
  }

  // Settings: errors, helpers, five/six tab nav and usage labels at 390 dark (and light for errors).
  for (const jobs of [false, true]) {
    state.jobsTab = jobs;
    const { ctx, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: jobs ? "dark" : "light", deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    try {
      await page.goto(base + "/");
      await page.waitForSelector(".composer", { timeout: 8000 });
      await page.getByRole("button", { name: /open sidebar/i }).first().click();
      await page.getByRole("button", { name: "Menu" }).first().click();
      await page.getByRole("button", { name: "Settings" }).click();
      await page.waitForSelector(".settings-dialog[open]", { timeout: 5000 });
      const tabs = await page.locator(".settings-body > nav button").allTextContents();
      await page.getByRole("button", { name: "Diagnostics", exact: true }).click();
      await page.waitForTimeout(100);
      const nav = await page.evaluate(() => {
        const navEl = document.querySelector(".settings-body > nav");
        const bs = [...navEl.querySelectorAll("button")].map((b) => { const r = b.getBoundingClientRect(); return { text: b.textContent, width: r.width, top: r.top, height: r.height }; });
        const active = navEl.querySelector('button[aria-current="page"]');
        const ar = active.getBoundingClientRect(), nr = navEl.getBoundingClientRect();
        const rows = new Set(bs.map((b) => Math.round(b.top))).size;
        return { count: bs.length, rows, activeW: ar.width, navW: nr.width, activeH: ar.height, buttons: bs };
      });
      if (!jobs) {
        check("visual-nice item 5, Settings five tabs: the last odd tab spans the row, readable full width", nav.count === 5 && nav.rows === 3 && nav.activeW > nav.navW * 0.75 && nav.activeH >= 44, JSON.stringify({ nav }));
      } else {
        check("visual-nice item 5, Settings six tabs: three equal pairs remain", nav.count === 6 && nav.rows === 3 && nav.activeW < nav.navW * 0.6 && nav.buttons.every((b) => b.height >= 44), JSON.stringify({ nav }));
      }
      if (!jobs) {
        await page.getByRole("button", { name: "General", exact: true }).click();
        await page.waitForSelector(".notify-error", { timeout: 5000 });
        const nerr = await page.evaluate(() => {
          const e = document.querySelector(".notify-error"); const cs = getComputedStyle(e);
          const span = e.querySelector("span"), btn = e.querySelector("button");
          const r = e.getBoundingClientRect(), br = btn.getBoundingClientRect(), sr = span.getBoundingClientRect();
          const pageEl = document.querySelector(".settings-page");
          return { role: e.getAttribute("role"), display: cs.display, wrap: cs.flexWrap, gap: cs.gap, bg: cs.backgroundColor, color: cs.color, shadow: cs.boxShadow, pad: cs.padding, mi: cs.marginInline, text: span?.textContent ?? "", btn: btn?.textContent ?? "", sameLine: Math.abs(br.top - sr.top) <= 4, inside: br.left >= r.left - 1 && br.right <= r.right + 1 && r.right <= pageEl.getBoundingClientRect().right + 1, sw: pageEl.scrollWidth - pageEl.clientWidth };
        });
        const bg = jobs ? "rgb(19, 18, 16)" : "rgb(246, 243, 236)";
        const fg = jobs ? "rgb(244, 241, 234)" : "rgb(20, 19, 17)";
        check("visual-nice item 6, notification error is a quiet readable card with a separate retry", nerr.role === "alert" && nerr.display === "flex" && nerr.wrap === "wrap" && nerr.gap === "8px" && nerr.bg === bg && nerr.color === fg && nerr.shadow === "none" && nerr.pad === "12px" && nerr.mi === "0px" && nerr.text.length > 10 && nerr.btn === "Try again" && nerr.inside && nerr.sw <= 1, JSON.stringify({ ...nerr, expected: { bg, fg } }));

        const helper = await page.evaluate(() => {
          const p = [...document.querySelectorAll(".settings-page p.label")].find((e) => /sessions on every device/.test(e.textContent));
          const cs = p ? getComputedStyle(p) : null;
          return cs ? { family: cs.fontFamily, size: cs.fontSize, line: cs.lineHeight, color: cs.color } : null;
        });
        check("visual-nice item 3, explanatory p.label uses readable UI type, not code", Boolean(helper) && /Space Grotesk|sans-serif/.test(helper.family) && !/mono/i.test(helper.family) && helper.size === "14px" && helper.line === "20px", JSON.stringify(helper));

        await page.getByRole("button", { name: "Knowledge", exact: true }).click();
        await page.waitForSelector(".settings-page [role=alert]", { timeout: 5000 });
        const kerr = await page.evaluate(() => {
          const alerts = [...document.querySelectorAll(".settings-page [role=alert]")];
          const a = alerts[0]; const pageEl = document.querySelector(".settings-page");
          return { count: alerts.length, text: a.textContent, retries: [...a.querySelectorAll("button")].map((b) => b.textContent), overflow: pageEl.scrollWidth - pageEl.clientWidth };
        });
        check("visual-nice item 6, missing Knowledge collections says so with one retry", kerr.count === 1 && kerr.text.includes("Couldn’t load collections.") && !kerr.text.includes("conversation") && kerr.retries.length === 1 && kerr.retries[0] === "Try again" && kerr.overflow <= 1, JSON.stringify(kerr));

        await page.getByRole("button", { name: "Usage", exact: true }).click();
        await page.waitForSelector(".settings-page .usage-table", { state: "attached", timeout: 5000 });
        await page.waitForTimeout(250);
        await page.locator(".settings-page details summary", { hasText: "Per day as a table" }).click();
        await page.waitForTimeout(120);
        const usageCheck = await page.evaluate(() => {
          const cell = [...document.querySelectorAll(".usage-panel .usage-table .cell-label")].find((e) => e.getBoundingClientRect().width > 0);
          const cs = cell ? getComputedStyle(cell) : null;
          const cells = [...document.querySelectorAll(".usage-panel .usage-table tbody td")];
          const wide = cells.filter((c) => c.scrollWidth > c.clientWidth + 1).length;
          return { cs: cs ? { display: cs.display, family: cs.fontFamily, size: cs.fontSize, line: cs.lineHeight } : null, wide };
        });
        check("visual-nice item 3, stacked usage cell label uses UI type", usageCheck.cs && usageCheck.cs.family.indexOf("Space Grotesk") >= 0 && usageCheck.cs.size === "14px" && usageCheck.cs.line === "20px" && usageCheck.wide === 0, JSON.stringify(usageCheck));
      }
    } finally { await ctx.close(); state.jobsTab = false; }
  }

  // Signed-in blog index header: two actions, one row at 390, wrap allowed with larger text.
  for (const v of [{ name: "390", big: false }, { name: "390-125", big: true }]) {
    const { ctx, page } = await openPage(browser, { viewport: { width: 390, height: 844 }, colorScheme: "dark", deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    try {
      await page.goto(base + "/b");
      await page.waitForSelector(".blog-public-head", { timeout: 8000 });
      await page.waitForFunction(() => document.querySelectorAll(".blog-public-actions a.btn").length === 2, null, { timeout: 5000 });
      if (v.big) await page.evaluate(() => document.documentElement.setAttribute("data-text", "larger"));
      await page.waitForTimeout(150);
      const h = await page.evaluate(() => {
        const box = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }; };
        const head = document.querySelector(".blog-public-head");
        const brand = head.querySelector(".blog-brand"), brandText = brand.querySelector("span:not(.label)");
        const actions = head.querySelector(".blog-public-actions");
        const btns = [...actions.querySelectorAll("a.btn")];
        return { head: box(head), brand: box(brand), brandSize: getComputedStyle(brandText).fontSize, actions: box(actions), btns: btns.map((b) => ({ text: b.textContent.trim(), ...box(b), sw: b.scrollWidth - b.clientWidth, ws: getComputedStyle(b).whiteSpace })), vw: innerWidth, overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      });
      const sameRow = h.btns.every((b) => Math.abs(b.top - h.btns[0].top) <= 1) && h.actions.top < h.brand.bottom && h.brand.top < h.actions.bottom;
      const oneHeadRow = Math.abs(h.brand.top + h.brand.height / 2 - h.btns[0].top - h.btns[0].height / 2) <= 6 && h.head.height <= 80;
      const baseOk = h.brandSize === (v.big ? "25px" : "20px") && h.brandSize !== "22px" && h.btns.every((b) => b.height >= 44 && b.left >= 0 && b.right <= h.vw + 0.5 && b.sw <= 1 && b.ws === "normal") && h.overflowX <= 0;
      const ok = baseOk && (v.big || (sameRow && oneHeadRow));
      check("visual-nice signed-in blog index header, " + v.name + ": trimmed controls fit one row at 44px, wrapping at larger text", ok, JSON.stringify(h));
    } finally { await ctx.close(); }
  }
}

const launchBrowser = () => chromium.launch({ executablePath: process.env.CHROME || undefined });
let browser = await launchBrowser();
console.log(`# ${await browser.version()} (Chromium), bundle ${fs.readdirSync(path.join(dist, "assets")).filter((f) => /^(index|Block)-.*\.js$/.test(f)).join(", ")}`);
const only = process.env.ONLY;
try {
  if (!only || only === "mobile-layout") await mobileLayout(browser);
  if (!only || only === "mobile-layout") await phoneRowActions(browser);
  if (!only || only === "desktop-layout") await desktopRowTitle(browser);
  if (!only || only === "desktop-layout") await desktopLayout(browser);
  if (!only || only === "mobile-layout" || only === "desktop-layout") await modelPicker(browser);
  if (!only || only === "starting-card") await startingCard(browser);
  if (!only || only === "images") await images(browser);
  if (!only || only === "blog-public") { state.visitor = true; try { await blogPages(browser, "blog-public"); } finally { state.visitor = false; } }
  if (!only || only === "blog-editor") await blogPages(browser, "blog-editor");
  if (only === "blog-list") await blogPages(browser, "blog-editor", ["list"]); // the list alone (it is also part of blog-editor)
  if (!only || only === "mobile-layout" || only === "mobile-budget") await mobileBudget(browser);
  if (!only || only === "mobile-layout") await adminPhone(browser);
  if (only === "shots") await shots(browser);
  if (only === "phone-shots") await phoneShots(browser);
  if (only === "share-image") await shareImage(browser);
  if (!only || only === "share-menu") await shareMenu(browser);
  if (!only || only === "story-card") await storyCard(browser);
  if (!only || only === "blog-discovery") { state.manyPosts = true; try { await blogDiscovery(browser); await blogDiscoveryShort(browser); } finally { state.manyPosts = false; } }
  if (!only || only === "admin-posts") await adminPosts(browser);
  if (!only || only === "admin-models") await adminModels(browser);
  if (!only || only === "admin-a11y") await adminA11y(browser);
  if (!only || only === "writing-rules") await writingRules(browser);
  if (!only || only === "runtime-update") await runtimeUpdate(browser);
  if (!only || only === "entry") await entryScreens(browser);
  if (only === "visual-fixes") await visualFixes(browser);
  if (only === "visual-nice") await visualNice(browser);
  if (!only || only === "editor-toolbar") await editorToolbar(browser);
  if (!only || only === "ai-editor") await aiEditor(browser);
  if (only === "openui-gallery") {
    if (process.env.OU_SKIP_MEASURE !== "1") await openuiGallery(async () => {
      if (browser.isConnected()) await browser.close();
      browser = await launchBrowser();
      return browser;
    });
    if (process.env.OU_SKIP_INTERACT !== "1") await openuiInteract(browser);
    if (process.env.OU_SKIP_STREAM !== "1") await openuiStreaming(browser);
  }
  if (!only || only === "blog-editor" || only === "share-preview") await shareSettings(browser);
} finally {
  if (browser.isConnected()) await browser.close();
  server.close();
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed; screenshots in ${outDir}`);
process.exit(failed ? 1 : 0);
