import "./zodConfig"; // must stay first: see the file
import { mdBlocks, type Block, type Item, type Run, type SourceItem } from "../shareBlocks";
import { formatNumber } from "../format";
import { choices, editableDisplay, propText, tableShape } from "./inert";
import { createQueryManager, createStore, evaluateRoot } from "@openuidev/lang-core";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { recover, hasQueryStatements } from "./validate";

// An OpenUI reply as the readable blocks used by Copy, Markdown/PDF export and share pictures. It uses the same
// checked recovery as the chat renderer, keeps every written value in source order and omits actions and inputs.
// Loaded only on demand, never on a Markdown-only entry path.

interface Node {
  type?: unknown;
  typeName?: unknown;
  props?: Record<string, unknown>;
}

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && (v as Node).type === "element";
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const propsOf = (v: unknown): Record<string, unknown> => (isNode(v) ? (v.props ?? {}) : typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
const isExprObject = (v: unknown): boolean => {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.k === "string" || typeof o.refType === "string";
};
function trendText(t: unknown): string {
  if (!t || typeof t !== "object") return "";
  const p = t as Record<string, unknown>;
  if ((p.direction !== "up" && p.direction !== "down") || typeof p.value !== "number" || !Number.isFinite(p.value)) return "";
  return `${p.direction === "up" ? "+" : "-"}${formatNumber(p.value)}%`;
}
const para = (text: string, bold = false): Block[] => (text ? [{ kind: "para", runs: [{ text, bold }] }] : []);
const muted = (text: string): Block[] => (text ? [{ kind: "para", runs: [{ text }], muted: true }] : []);
const label = (text: string): Block[] => (text ? [{ kind: "label", text }] : []);
const titled = (title: string, rest: string): Run[] => [...(title ? [{ text: title, bold: true }] : []), ...(title && rest ? [{ text: " — " }] : []), ...(rest ? [{ text: rest }] : [])];

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
}

function imageBlock(alt: string, raw: string): Block[] {
  const host = hostOf(raw);
  if (!alt && !host && !raw) return [];
  return [{ kind: "image", alt, host, ...(raw ? { url: raw } : {}) }];
}

function mediaLinks(v: unknown): Block[] {
  if (Array.isArray(v)) return v.flatMap(mediaLinks);
  if (!isNode(v)) return [];
  const t = String(v.typeName);
  const p = v.props ?? {};
  if (t === "Image" || t === "ImageBlock") return imageBlock(propText(p.alt) || propText(p.title), propText(p.src));
  if (t === "ImageGallery") {
    return list(p.images).flatMap((img) => {
      const ip = propsOf(img);
      const alt = [propText(ip.alt), propText(ip.details)].filter(Boolean).join(" — ");
      return imageBlock(alt, propText(ip.src));
    });
  }
  if (t === "ImageText" || t === "ImageTextLarge") {
    return [
      ...imageBlock(propText(p.alt) || propText(p.title), propText(p.src)),
      ...(propText(p.title) ? para(propText(p.title), true) : []),
      ...muted(propText(p.subtitle)),
    ];
  }
  return [];
}

function cellText(v: unknown, header = ""): string {
  if (v === null || v === undefined) return "";
  const text = propText(v, header, false);
  if (text !== "") return text;
  if (typeof v !== "object") return "";
  if (Array.isArray(v)) return v.map((x) => cellText(x, header)).filter(Boolean).join(", ");
  if (isNode(v)) {
    const p = v.props ?? {};
    const t = String(v.typeName);
    if (t === "Image" || t === "ImageBlock") return [propText(p.alt), hostOf(propText(p.src))].filter(Boolean).join(" — ");
    const keys = ["text", "label", "title", "value", "subtitle", "description", "name"];
    for (const k of keys) {
      if (p[k] !== undefined) {
        const s = cellText(p[k], header);
        if (s) return s;
      }
    }
    return Object.values(p).map((x) => cellText(x, header)).filter(Boolean).join(" ");
  }
  if (isExprObject(v)) return "";
  if (typeof v === "object") return Object.values(v as Record<string, unknown>).map((x) => cellText(x, header)).filter(Boolean).join(" ");
  return "";
}

function inline(text: string): Run[] {
  const blocks = mdBlocks(text);
  if (blocks.some((b) => !["para", "list", "heading", "label"].includes(b.kind))) return [{ text: text.trim() }];
  return blocks.flatMap((b, i): Run[] => {
    const lead = i > 0 ? [{ text: "\n" }] : [];
    if (b.kind === "para") return [...lead, ...b.runs];
    if (b.kind === "list") return b.items.flatMap((it, j) => [...(i > 0 || j > 0 ? [{ text: "\n" }] : []), { text: "• " }, ...it.runs]);
    if (b.kind === "heading" || b.kind === "label") return [...lead, { text: b.text, bold: true }];
    return [];
  });
}

function linesOf(v: unknown): string[] {
  const lines: string[] = [];
  const images: string[] = [];
  for (const b of node(v)) {
    if (b.kind === "para") {
      const text = b.runs.map((r) => r.text).join("").trim();
      if (text) lines.push(text);
    } else if (b.kind === "label" || b.kind === "heading") {
      if (b.text.trim()) lines.push(b.text.trim());
    } else if (b.kind === "chips") {
      if (b.items.length) lines.push(b.items.join(", "));
    } else if (b.kind === "list") {
      lines.push(...b.items.map((it) => it.runs.map((r) => r.text).join("").trim()).filter(Boolean));
    } else if (b.kind === "image") {
      const label = [b.alt, b.host].filter(Boolean).join(" — ");
      if (label) images.push(label);
    }
  }
  return [...lines, ...images];
}

interface SeriesData {
  name: string;
  values: (number | null | undefined)[];
}

function seriesOf(p: Record<string, unknown>): SeriesData[] {
  if (Array.isArray(p.series)) {
    return p.series.map((s) => {
      const sp = propsOf(s);
      return {
        name: propText(sp.category) || propText(sp.name) || propText(sp.label),
        values: list(sp.values !== undefined ? sp.values : sp.data !== undefined ? sp.data : sp.points).map((v) => (typeof v === "number" && Number.isFinite(v) ? v : v === null ? null : undefined)),
      };
    });
  }
  if (p.values !== undefined) {
    return [{ name: propText(p.name) || propText(p.category), values: list(p.values).map((v) => (typeof v === "number" && Number.isFinite(v) ? v : v === null ? null : undefined)) }];
  }
  if (p.data !== undefined) {
    return [{ name: propText(p.name) || propText(p.category), values: list(p.data).map((v) => (typeof v === "number" && Number.isFinite(v) ? v : v === null ? null : undefined)) }];
  }
  return [];
}

const CHART_NAMES: Record<string, string> = {
  LineChart: "Line chart",
  AreaChart: "Area chart",
  BarChart: "Bar chart",
  HorizontalBarChart: "Bar chart",
  RadarChart: "Radar chart",
  PieChart: "Pie chart",
  RadialChart: "Radial chart",
  SingleStackedBarChart: "Stacked bar",
  ScatterChart: "Scatter chart",
};

function chartTable(t: string, p: Record<string, unknown>): Block[] {
  const name = CHART_NAMES[t] ?? "Chart";
  const labels = list(p.labels).map((l) => (isNode(l) || typeof l === "object" ? cellText(l) : propText(l)));
  const horizontal = t === "HorizontalBarChart";
  const xLabel = propText(p.xLabel);
  const yLabel = propText(p.yLabel);
  const category = horizontal ? yLabel : xLabel;
  const unit = (horizontal ? xLabel : yLabel) || propText(p.unit);
  const captionBits = horizontal
    ? [name, unit ? `Unit: ${unit}` : "", category ? `Category: ${category}` : ""]
    : [name, xLabel ? `X: ${xLabel}` : "", yLabel ? `Y: ${yLabel}` : ""];
  const caption = captionBits.filter(Boolean).join(" — ");
  if (t === "ScatterChart") {
    const datasets = list(p.datasets).map((d) => propsOf(d));
    const rows: string[][] = [];
    for (const ds of datasets) {
      for (const pt of list(ds.points)) {
        const pp = propsOf(pt);
        rows.push([propText(ds.name), cellText(pp.x), cellText(pp.y), pp.z === undefined || pp.z === null ? "" : cellText(pp.z)]);
      }
    }
    return [{ kind: "table", head: ["Series", "X", "Y", "Z"], rows, caption }];
  }
  if (t === "PieChart" || t === "RadialChart") {
    const slices = list(p.slices);
    let labels2 = labels;
    let values: unknown[] = [];
    if (slices.length > 0) {
      labels2 = slices.map((s) => cellText(propsOf(s).category) || cellText(propsOf(s).label));
      values = slices.map((s) => propsOf(s).value);
    } else if (Array.isArray(p.values)) {
      values = p.values;
    } else if (labels.some((_, i) => propsOf(list(p.labels)[i]).category !== undefined)) {
      labels2 = list(p.labels).map((l) => cellText(propsOf(l).category));
      values = list(p.labels).map((l) => propsOf(l).value);
    }
    const rows = labels2.map((l, i) => [l, cellText(values[i])]);
    return [{ kind: "table", head: ["Label", "Value"], rows, caption }];
  }
  const series = seriesOf(p);
  const names = series.map((s, i) => s.name || `Series ${i + 1}`);
  if (series.length === 0) {
    const rows = labels.map((l) => [l]);
    return labels.length > 0 ? [{ kind: "table", head: ["Label"], rows, caption }] : [];
  }
  const count = Math.max(labels.length, ...series.map((s) => s.values.length));
  const rows = Array.from({ length: count }, (_, i) => {
    const labelText = labels[i] ?? `Item ${i + 1}`;
    return [labelText, ...series.map((s) => {
      const v = s.values[i];
      return v === null || v === undefined ? "" : propText(v);
    })];
  });
  const seriesCaption = horizontal
    ? [name, unit ? `Unit: ${unit}` : "", category ? `Category: ${category}` : ""].filter(Boolean).join(" — ")
    : [name, unit ? `Unit: ${unit}` : "", xLabel && yLabel ? `X: ${xLabel}` : ""].filter(Boolean).join(" — ");
  return [{ kind: "table", head: [category || "Label", ...names], rows, caption: seriesCaption }];
}

function chart(t: string, p: Record<string, unknown>): Block[] {
  const labels = list(p.labels).map((l) => (isNode(l) || typeof l === "object" ? cellText(l) : propText(l)));
  const series = seriesOf(p);
  const grouped = typeof p.stackGroups === "object" && p.stackGroups !== null && Object.keys(p.stackGroups as object).length > 0;
  const drawable =
    (t === "BarChart" || t === "HorizontalBarChart") &&
    !grouped &&
    series.length > 0 &&
    series.length <= 5 &&
    labels.length > 0 &&
    series.every((s) => s.values.length === labels.length && s.values.every((v) => typeof v === "number" && v >= 0));
  if (drawable) {
    const names = series.map((s, i) => s.name || (series.length > 1 ? `Series ${i + 1}` : ""));
    const horizontal = t === "HorizontalBarChart";
    const unit = horizontal ? propText(p.xLabel) || propText(p.unit) : propText(p.yLabel) || propText(p.unit);
    const category = horizontal ? propText(p.yLabel) : propText(p.xLabel);
    return [{
      kind: "bars",
      unit,
      ...(category ? { category } : {}),
      series: names,
      bars: labels.map((l, i) => [l, series.map((s) => s.values[i] as number)]),
    }];
  }
  return chartTable(t, p);
}

function sourcesOf(raw: unknown): SourceItem[] {
  return list(raw).flatMap((s): SourceItem[] => {
    const o = propsOf(s);
    const title = propText(o.title);
    const sourceName = propText(o.sourceName) || propText(o.source) || propText(o.name);
    const url = propText(o.url);
    if (!title && !sourceName && !url) return [];
    return [{ title, sourceName, ...(url ? { url } : {}) }];
  });
}

function generic(v: unknown): Block[] {
  if (Array.isArray(v)) return v.flatMap(generic);
  if (isNode(v)) return node(v);
  const text = propText(v);
  if (text) return para(text);
  if (typeof v !== "object" || v === null || isExprObject(v)) return [];
  return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => genericContent(k, x));
}

const SKIP_GENERIC = /^(variant|size|type|direction|align|justify|gap|wrap|layout|orientation|position|icon|color|role|className|id|src|url|href|action|actionLabel|rules|defaultValue|visible|disabled|name|key|items|children|fields|buttons|content|sections|tabs|rows|columns|data|labels|series|sources|refreshSeconds)$/;
const NON_CONTENT_VALUE = /^(src|url|href|action|actionLabel|rules|defaultValue|id|name|key|icon|color|variant|size|type|direction|align|justify|gap|wrap|layout|orientation|position|role|className|visible|disabled|refreshSeconds|bgColor|bgImageSrc|bgImageAlt|responsive)$/;

function choiceBlocks(items: unknown): Block[] {
  return choices(items).flatMap((choice): Block[] => [
    ...(choice.label ? [{ kind: "para", runs: [{ text: choice.label, bold: true }] } as Block] : []),
    ...(choice.description ? [{ kind: "para", runs: [{ text: choice.description }] } as Block] : []),
  ]);
}

function valueBlocks(v: unknown): Block[] {
  const text = propText(v);
  if (text) return para(text);
  if (Array.isArray(v) || isNode(v)) return node(v);
  if (v && typeof v === "object" && !isExprObject(v)) return generic(v);
  return [];
}

function actionLabels(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(actionLabels);
  if (!isNode(v)) return [];
  const t = String(v.typeName);
  const p = v.props ?? {};
  switch (t) {
    case "Button":
      return propText(p.label) ? [propText(p.label)] : [];
    case "IconButton":
      return propText(p.name) ? [propText(p.name)] : [];
    case "FollowUpItem":
      return propText(p.text) ? [propText(p.text)] : [];
    case "Buttons":
      return list(p.buttons).flatMap(actionLabels);
    case "FollowUpBlock":
      return list(p.items).flatMap(actionLabels);
    case "Card":
      return list(p.children).flatMap(actionLabels);
    case "Form":
      return [...actionLabels(p.buttons), ...list(p.fields).flatMap(actionLabels)];
    case "SectionBlock":
    case "Tabs":
    case "Accordion":
      return list(t === "Accordion" ? p.items : t === "Tabs" ? p.items : p.sections).flatMap(actionLabels);
    case "SectionItem":
    case "TabItem":
    case "AccordionItem":
      return actionLabels(p.content);
    default:
      return [];
  }
}

function genericContent(k: string, x: unknown): Block[] {
  if (NON_CONTENT_VALUE.test(k)) return [];
  if (SKIP_GENERIC.test(k)) {
    if (isNode(x)) return node(x);
    if (Array.isArray(x)) return x.flatMap((y) => (isNode(y) ? node(y) : typeof y === "object" && y !== null ? generic(y) : propText(y) ? para(propText(y)) : []));
    if (x && typeof x === "object") return generic(x);
    return [];
  }
  const text = propText(x);
  if (text) return para(text);
  if (Array.isArray(x)) return x.flatMap((y) => generic(y));
  if (isNode(x)) return node(x);
  if (x && typeof x === "object") return generic(x);
  return [];
}

function node(v: unknown): Block[] {
  if (Array.isArray(v)) return v.flatMap(node);
  if (!isNode(v)) return [];
  const t = String(v.typeName);
  const p = v.props ?? {};
  const media = mediaLinks(v);
  if (media.length > 0) return media;
  switch (t) {
    case "Card": {
      const out = node(p.children);
      const srcs = sourcesOf(p.sources);
      if (srcs.length > 0) out.push({ kind: "sources", items: srcs });
      return out;
    }
    case "CardHeader":
      return [...(propText(p.title) ? [{ kind: "heading", level: 1, text: propText(p.title) } as Block] : []), ...muted(propText(p.subtitle))];
    case "InlineHeader":
      return [...label(propText(p.heading) || propText(p.title)), ...muted(propText(p.description))];
    case "TextContent":
      return mdBlocks(propText(p.text, "", false));
    case "MarkDownRenderer":
      return mdBlocks(propText(p.textMarkdown, "", false));
    case "Text":
      return [...para(propText(p.value), false), ...muted(propText(p.subtext))];
    case "BoldText":
      return [...para(propText(p.value), true), ...muted(propText(p.subtext))];
    case "IconText":
      return [...para(propText(p.title), p.bold === true), ...muted(propText(p.subtitle))];
    case "Label":
      return para(propText(p.text));
    case "MetricIndicatorInline":
    case "MetricIndicatorWithStrikethrough": {
      const main = [propText(p.value), propText(p.subtext), trendText(p.trend)].filter(Boolean).join(" ");
      const previous = propText(p.previousValue);
      return [...para(main), ...muted(previous ? `Previous: ${previous}` : "")];
    }
    case "Callout":
    case "TextCallout":
      return [{ kind: "quote", title: propText(p.title), runs: inline(propText(p.description)) }];
    case "CodeBlock": {
      const code = propText(p.codeString, "", false);
      if (code.trim() === "" && p.codeString !== "") return [];
      return [{ kind: "code", text: code, ...(propText(p.language) ? { language: propText(p.language) } : {}) }];
    }
    case "ListBlock": {
      const items = list(p.items);
      const out: Item[] = [];
      for (const it of items) {
        const ip = propsOf(it);
        const main = titled(propText(ip.title), propText(ip.subtitle));
        const img = ip.image ? imageBlock(propText(propsOf(ip.image).alt), propText(propsOf(ip.image).src)) : [];
        if (main.length > 0) out.push({ runs: main, depth: 0 });
        for (const b of img) if (b.kind === "image") out.push({ runs: [{ text: [b.alt, b.host].filter(Boolean).join(" — "), }], depth: 0 });
      }
      const ordered = propText(p.variant) !== "image";
      return out.length > 0 ? [{ kind: "list", ordered, items: out }] : [];
    }
    case "Steps": {
      const out: Item[] = [];
      for (const it of list(p.items)) {
        const ip = propsOf(it);
        const runs = titled(propText(ip.title), propText(ip.details) || propText(ip.subtitle));
        if (runs.length > 0) out.push({ runs, depth: 0 });
      }
      return out.length > 0 ? [{ kind: "list", ordered: true, items: out }] : [];
    }
    case "EntityList": {
      const rows: [string, string][] = [];
      if (p.header && typeof p.header === "object") rows.push([propText(propsOf(p.header).left), propText(propsOf(p.header).right)]);
      for (const r of list(p.rows)) rows.push([propText(propsOf(r).left), propText(propsOf(r).right)]);
      if (p.footer && typeof p.footer === "object") rows.push([propText(propsOf(p.footer).left), propText(propsOf(p.footer).right)]);
      return rows.length > 0 ? [{ kind: "rows", rows }] : [];
    }
    case "Table": {
      const shape = tableShape(list(p.columns).map((c) => {
        const cp = propsOf(c);
        return { label: propText(cp.label), data: cp.data };
      }));
      if (shape.kind === "rows") {
        const head = shape.columns.map((c) => c.label);
        const rows = Array.from({ length: shape.columns[0]?.values.length ?? 0 }, (_, i) =>
          shape.columns.map((c) => cellText(c.values[i], c.label)),
        );
        return head.some(Boolean) || rows.length > 0 ? [{ kind: "table", head, rows }] : [];
      }
      const out: Block[] = [];
      for (const column of shape.columns) {
        const values = column.values.map((value) => cellText(value, column.label)).filter((value) => value !== "");
        if (!column.label && values.length === 0) continue;
        if (column.label) out.push({ kind: "label", text: column.label });
        if (values.length > 0) out.push({ kind: "list", ordered: true, items: values.map((text) => ({ runs: [{ text }], depth: 0 })) });
      }
      return out;
    }
    case "EditableTable": {
      const cols = list(p.columns).map((c) => propsOf(c));
      if (cols.length === 0) return [];
      const head = cols.map((c) => propText(c.header));
      const rows = list(p.data).map((row) => {
        const values = list(propsOf(row).values);
        return cols.map((c, i) => cellText(editableDisplay(c, values[i]), head[i]));
      });
      return head.some(Boolean) || rows.length > 0 ? [{ kind: "table", head, rows }] : [];
    }
    case "ContextCardBlock":
    case "VisualCardBlock":
      return list(p.items).flatMap(node);
    case "ContextCardItem":
      return [...valueBlocks(p.title), ...valueBlocks(p.body)];
    case "VisualCardItem":
      return [...valueBlocks(p.body), ...valueBlocks(p.tag)];
    case "TagBlock":
    case "Tag": {
      const items = (t === "TagBlock" ? list(p.tags ?? p.items) : [p])
        .map((x) => propText(x) || propText(propsOf(x).text) || propText(propsOf(x).label) || cellText(x))
        .filter(Boolean);
      return items.length > 0 ? [{ kind: "chips", items }] : [];
    }
    case "SectionBlock":
    case "Tabs":
    case "Accordion": {
      const arr = t === "Accordion" ? list(p.items) : t === "Tabs" ? list(p.items) : list(p.sections);
      return arr.flatMap((s) => {
        const sp = propsOf(s);
        return [...label(propText(sp.trigger)), ...node(sp.content)];
      });
    }
    case "SectionItem":
    case "TabItem":
    case "AccordionItem":
      return [...label(propText(p.trigger)), ...node(p.content)];
    case "Carousel":
      return node(p.children);
    case "Separator":
      return [];
    case "Form": {
      const fields = list(p.fields);
      return fields.flatMap((f) => node(f));
    }
    case "FormControl":
      return [...(propText(p.label) ? para(propText(p.label), true) : []), ...muted(propText(p.hint)), ...node(p.input)];
    case "RadioGroup":
    case "CheckBoxGroup":
    case "SwitchGroup":
    case "OptionCards":
    case "Chips":
    case "Select":
      return choiceBlocks(p.items);
    case "RadioItem":
    case "CheckBoxItem":
    case "SwitchItem":
    case "OptionCard":
    case "ChipItem":
    case "SelectItem":
      return choiceBlocks([p]);
    case "Slider":
      return propText(p.label) ? para(propText(p.label)) : [];
    case "Button":
    case "Buttons":
    case "IconButton":
    case "Icon":
    case "FollowUpBlock":
    case "FollowUpItem":
    case "Input":
    case "TextArea":
    case "DatePicker":
      return [];
    case "BarChart":
    case "HorizontalBarChart":
    case "LineChart":
    case "AreaChart":
    case "RadarChart":
    case "PieChart":
    case "RadialChart":
    case "SingleStackedBarChart":
    case "ScatterChart":
      return chart(t, p);
    case "OverviewCardBlock":
    case "SnippetCardBlock": {
      const rows = list(p.items).map((i): [string, string] => {
        const c = propsOf(i);
        const topLines = linesOf(c.top ?? c.lhs);
        const bottomText = linesOf(c.bottom ?? c.rhs).join(" · ");
        const topRest = topLines.slice(1).join(" · ");
        const detail = bottomText && topRest ? `${bottomText} (${topRest})` : bottomText || topRest;
        return [topLines[0] || "", detail];
      }).filter(([a, b]) => a !== "" || b !== "");
      return rows.length > 0 ? [{ kind: "rows", rows }] : [];
    }
    default: {
      // Any other component: keep its words in the order it lists them, never drop it silently.
      const out: Block[] = [];
      for (const [k, x] of Object.entries(p)) {
        if (k === "sources") continue;
        out.push(...genericContent(k, x));
      }
      return out;
    }
  }
}

/** The readable blocks of an OpenUI program after the same checked recovery as the chat renderer. */
export function openuiBlocks(source: string): Block[] {
  const got = recover(source);
  if (!got.ok || !got.root) return [{ kind: "para", runs: [{ text: "This reply could not be displayed." }], muted: true }];
  const live = hasQueryStatements(got.program);
  const pending = createQueryManager(null).getResult("");
  const root = evaluateRoot(got as any, {
    ctx: {
      getState: () => undefined,
      resolveRef: () => pending,
      functions: {},
      actions: {},
    },
    library: openuiChatLibrary,
    store: createStore(),
    errors: [],
  });
  const blocks = root ? node(root) : [];
  if (blocks.length === 0 && root) {
    for (const label of actionLabels(root)) blocks.push(...para(label));
  }
  if (live) {
    blocks.push({ kind: "para", runs: [{ text: "Live data is available in the chat." }], muted: true });
  }
  if (blocks.length === 0) return [{ kind: "para", runs: [{ text: "This reply could not be displayed." }], muted: true }];
  return blocks;
}
