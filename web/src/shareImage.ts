// An answer as a picture (#250): the question and the reply drawn on a canvas, in the browser, in the app's look. The
// reply keeps its shape (headings, lists, rows, code, tags), but nothing is sent anywhere and no page markup is
// rasterised, so the picture holds only the words, the date and the app's name.

import { splitMedia } from "./mediaTags";
import { formatNumber } from "./format";
import { projectAnswer } from "./readable";
import { CHAT_PALETTE, W, PAD, STORY_H, SANS, MONO, gap, layout, makeKit, spaced, type Ctx, type Unit } from "./cardKit";
import type { Block, Item, Run } from "./shareBlocks";

/** Markdown read as plain text: the words stay, the markup goes, and a link keeps its address in brackets. */
export function plainText(md: string): string {
  return splitMedia(md)
    .text.replace(/\r\n?/g, "\n")
    .replace(/^```[^\n]*\n?/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, href: string) => (label === href ? href : `${label} (${href})`))
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Lines of at most `width`, breaking at spaces and, for a word wider than a line, inside it. At most `max` lines:
 * when the text is longer, the last one ends with an ellipsis and `cut` is true. */
export function wrap(text: string, width: number, measure: (s: string) => number, max: number): { lines: string[]; cut: boolean } {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/ +/)) {
      const next = line ? `${line} ${word}` : word;
      if (measure(next) <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = "";
      for (const ch of word) {
        if (line && measure(line + ch) > width) {
          lines.push(line);
          line = "";
        }
        line += ch;
      }
    }
    lines.push(line);
  }
  if (lines.length <= max) return { lines, cut: false };
  const kept = lines.slice(0, max);
  let last = kept[max - 1];
  while (last && measure(`${last}…`) > width) last = last.slice(0, -1);
  kept[max - 1] = `${last.trimEnd()}…`;
  return { lines: kept, cut: true };
}

/** An answer as blocks to draw; an OpenUI block goes through the shared checked projection. */
export const answerBlocks = projectAnswer;

const MAX_H = 15000; // 1080 x 15000 = 16.2 Mpx: the tallest canvas every browser accepts, and longer than any saved reply
const C = CHAT_PALETTE;
const { drawLine, textUnits, pill, badge, dots } = makeKit(C);

/** A label: a cobalt square, the words in spaced capitals over as many lines as they need, and a hairline to the edge. */
function labelUnits(ctx: Ctx, text: string, x: number, width: number): Unit[] {
  const font = `700 20px ${MONO}`;
  ctx.font = font;
  spaced(ctx, 3);
  const { lines, cut } = wrap(text.toUpperCase(), width - 60, (t) => ctx.measureText(t).width, 4);
  const tw = ctx.measureText(lines[lines.length - 1] ?? "").width;
  spaced(ctx, 0);
  return lines.map((t, i) => ({
    h: i === 0 ? 52 : 34,
    cut: cut && i === lines.length - 1 ? true : undefined,
    draw: (y) => {
      const mid = y + (i === 0 ? 30 : 12);
      if (i === 0) {
        ctx.fillStyle = C.cobalt;
        ctx.fillRect(x, mid - 7, 14, 14);
      }
      ctx.font = font;
      spaced(ctx, 3);
      ctx.fillStyle = C.ink;
      ctx.textBaseline = "middle";
      ctx.fillText(t, x + 28, mid + 1);
      ctx.textBaseline = "alphabetic";
      spaced(ctx, 0);
      if (i < lines.length - 1) return;
      ctx.fillStyle = C.hair;
      ctx.fillRect(x + 28 + tw + 20, mid - 1, Math.max(0, width - tw - 48), 2);
    },
  }));
}

function listUnits(ctx: Ctx, ordered: boolean, items: Item[], x: number, width: number, start = 1): Unit[] {
  const out: Unit[] = [];
  const counters: number[] = [];
  for (const item of items) {
    const indent = 52 + item.depth * 44;
    const itemOrdered = item.ordered ?? ordered;
    let num = 0;
    if (itemOrdered) {
      if (item.number !== undefined) num = item.number;
      else {
        const base = item.depth === 0 ? start : 1;
        num = counters[item.depth] === undefined ? base : counters[item.depth] + 1;
      }
      counters[item.depth] = num;
    }
    const runs: Run[] = item.checked === undefined ? item.runs : [{ text: item.checked ? "[x] " : "[ ] " }, ...item.runs];
    const lines = textUnits(ctx, runs, x + indent, width - indent, 30, 46);
    if (lines.length === 0) continue;
    const first = lines[0];
    const cx = x + indent - 30;
    lines[0] = {
      h: first.h,
      draw: (y) => {
        const cy = y + 23;
        if (itemOrdered && num) {
          ctx.beginPath();
          ctx.arc(cx, cy, 17, 0, Math.PI * 2);
          ctx.fillStyle = C.cobalt;
          ctx.fill();
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = C.ink;
          ctx.stroke();
          ctx.font = `700 18px ${MONO}`;
          ctx.fillStyle = "#ffffff";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(String(num), cx, cy + 1);
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
        } else {
          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate(Math.PI / 4);
          const s = item.depth === 0 ? 7 : 5;
          ctx.fillStyle = item.depth === 0 ? C.cobalt : C.card;
          ctx.fillRect(-s, -s, 2 * s, 2 * s);
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = C.ink;
          ctx.strokeRect(-s, -s, 2 * s, 2 * s);
          ctx.restore();
        }
        first.draw(y);
      },
    };
    out.push(...lines);
    out.push(gap(10));
  }
  out.pop();
  return out;
}

/** Rows between two heavy rules, split by hairlines: a key in spaced capitals beside its value, or table cells. */
function gridUnits(ctx: Ctx, head: string[] | null, rows: string[][], x: number, width: number, keyed: boolean): Unit[] {
  const out: Unit[] = [{ h: 3, draw: (y) => ((ctx.fillStyle = C.ink), ctx.fillRect(x, y, width, 3)) }];
  const cols = Math.min(keyed ? 2 : 4, Math.max(head?.length ?? 0, ...rows.map((r) => r.length)));
  const widths = keyed ? [Math.round(width * 0.34), width - Math.round(width * 0.34)] : Array.from({ length: cols }, () => width / cols);
  const lefts = widths.map((_, i) => x + widths.slice(0, i).reduce((a, b) => a + b, 0));
  const row = (cells: string[], small: boolean, last: boolean): Unit => {
    const laid = cells.slice(0, cols).map((text, i) => {
      const span = keyed && i === 0 && !text ? 0 : widths[i] - 24;
      const isKey = small || (keyed && i === 0);
      if (isKey) spaced(ctx, 1.5);
      const lines = layout(ctx, [{ text: isKey ? text.toUpperCase() : text, bold: keyed && i === 1 }], keyed && !cells[0] && i === 1 ? width : span, isKey ? 19 : 28, isKey ? 700 : 400);
      spaced(ctx, 0);
      return { lines, isKey };
    });
    if (keyed && !cells[0]) laid[0].lines = [];
    const h = Math.max(...laid.map((c) => c.lines.length * (c.isKey ? 30 : 42)), 30) + 34;
    return {
      h,
      draw: (y) => {
        laid.forEach((c, i) => {
          const left = keyed && !cells[0] ? x : lefts[i];
          c.lines.forEach((line, j) => {
            if (c.isKey) {
              ctx.font = `700 19px ${MONO}`;
              spaced(ctx, 1.5);
              ctx.fillStyle = C.ink2;
              ctx.fillText(line.map((p) => p.text).join(""), left, y + 17 + 28 + j * 30);
              spaced(ctx, 0);
            } else drawLine(ctx, line, left, y + 17 + 30 + j * 42, 28, 400, C.ink);
          });
        });
        if (!last) {
          ctx.fillStyle = C.hair;
          ctx.fillRect(x, y + h - 1, width, 1.5);
        }
      },
    };
  };
  if (head && head.some(Boolean)) out.push(row(head, true, false));
  rows.forEach((r, i) => out.push(row(r, false, i === rows.length - 1)));
  out.push({ h: 3, draw: (y) => ((ctx.fillStyle = C.ink), ctx.fillRect(x, y, width, 3)) });
  return out;
}

function codeUnits(ctx: Ctx, text: string, x: number, width: number): Unit[] {
  const font = `500 23px ${MONO}`;
  ctx.font = font;
  // Code keeps its own line breaks and spaces; a line wider than the block wraps at the edge.
  const raw = text.replace(/\s+$/, "").replace(/\t/g, "  ").split("\n");
  const wrapped: string[] = [];
  for (const l of raw) {
    let rest = l;
    do {
      let n = rest.length;
      while (n > 1 && ctx.measureText(rest.slice(0, n)).width > width - 56) n--;
      wrapped.push(rest.slice(0, n));
      rest = rest.slice(n);
    } while (rest);
  }
  const shown = wrapped.slice(0, 40);
  const truncated = wrapped.length > shown.length;
  return shown.map((l, i) => {
    const first = i === 0;
    const last = i === shown.length - 1;
    const h = 34 + (first ? 26 : 0) + (last ? 26 : 0);
    return {
      h,
      cut: truncated && last ? true : undefined,
      draw: (y) => {
        ctx.fillStyle = C.ink;
        ctx.beginPath();
        ctx.roundRect(x, y, width, h + (last ? 0 : 1), [first ? 16 : 0, first ? 16 : 0, last ? 16 : 0, last ? 16 : 0]);
        ctx.fill();
        ctx.font = font;
        ctx.fillStyle = C.paper;
        ctx.fillText(l, x + 28, y + (first ? 26 : 0) + 25);
      },
    };
  });
}

function quoteUnit(ctx: Ctx, title: string, runs: Run[], x: number, width: number): Unit {
  const inner = width - 64;
  const head = title ? layout(ctx, [{ text: title, bold: true }], inner, 29, 700) : [];
  const allBody = layout(ctx, runs, inner, 28, 400);
  const body = allBody.slice(0, 14);
  const h = 56 + head.length * 42 + body.length * 42 + (head.length && body.length ? 6 : 0);
  return {
    h: h + 6,
    cut: allBody.length > body.length ? true : undefined,
    draw: (y) => {
      ctx.fillStyle = C.ink;
      ctx.beginPath();
      ctx.roundRect(x + 5, y + 5, width - 5, h, 18);
      ctx.fill();
      ctx.fillStyle = C.tint;
      ctx.beginPath();
      ctx.roundRect(x, y, width - 5, h, 18);
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = C.ink;
      ctx.stroke();
      let ty = y + 28;
      head.forEach((l) => (drawLine(ctx, l, x + 32, ty + 31, 29, 700, C.ink), (ty += 42)));
      if (head.length) ty += 6;
      body.forEach((l) => (drawLine(ctx, l, x + 32, ty + 30, 28, 400, C.ink), (ty += 42)));
    },
  };
}

function chipUnits(ctx: Ctx, items: string[], x: number, width: number): Unit[] {
  const font = `600 24px ${SANS}`;
  const fills = [C.mint, C.peri, C.blush, C.card];
  ctx.font = font;
  const measure = (t: string) => ctx.measureText(t).width;
  const out: Unit[] = [];
  let row: { text: string; x: number; fill: string }[] = [];
  let cx = 0;
  const flush = () => {
    if (row.length === 0) return;
    const current = row;
    out.push({ h: 64, draw: (y) => current.forEach((c) => pill(ctx, x + c.x, y + 6, 50, c.text, font, c.fill, C.ink)) });
    row = [];
    cx = 0;
  };
  items.forEach((text, i) => {
    const fill = fills[i % fills.length];
    const one = wrap(text, width - 44, measure, 1);
    if (!one.cut) {
      const t = one.lines[0] ?? "";
      const w = measure(t) + 44;
      if (cx > 0 && cx + w > width) flush();
      row.push({ text: t, x: cx, fill });
      cx += w + 14;
      return;
    }
    flush();
    const wrapped = wrap(text, width - 44, measure, 20);
    const h = Math.max(50, wrapped.lines.length * 32 + 18);
    out.push({
      h: h + 14,
      cut: wrapped.cut ? true : undefined,
      draw: (y) => {
        ctx.font = font;
        ctx.fillStyle = C.ink;
        ctx.beginPath();
        ctx.roundRect(x + 3, y + 7, width, h, 16);
        ctx.fill();
        ctx.fillStyle = fill;
        ctx.beginPath();
        ctx.roundRect(x, y + 4, width, h, 16);
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = C.ink;
        ctx.stroke();
        ctx.fillStyle = C.ink;
        ctx.textBaseline = "middle";
        wrapped.lines.forEach((line, li) => ctx.fillText(line, x + 22, y + 4 + (h - (wrapped.lines.length - 1) * 32) / 2 + li * 32));
        ctx.textBaseline = "alphabetic";
      },
    });
  });
  flush();
  return out;
}

// The light theme's --chart-1..5 in styles.css: the picture is always on paper, whatever the app's theme.
export const SHARE_SERIES = ["#45628f", "#a85470", "#367c6c", "#9f6a2e", "#6f5f93"];

/** Bars to scale, in the order given: one row per label, or with several series a label over a bar per series and a key. */
function barUnits(ctx: Ctx, unit: string, category: string, series: string[], bars: [string, number[]][], x: number, width: number): Unit[] {
  const many = series.length > 1;
  const one = series.length === 1 ? series[0].trim() : "";
  const oneAdds = one !== "" && one.toLowerCase() !== category.trim().toLowerCase() && one.toLowerCase() !== unit.trim().toLowerCase();
  const showKey = many || oneAdds;
  const labelW = many ? 0 : Math.round(width * 0.3);
  const valueFont = `700 24px ${SANS}`;
  ctx.font = valueFont;
  const formatted = bars.map(([, values]) => values.map((v) => formatNumber(v)));
  const valueWidths = new Map<string, number>();
  let maxValueW = 0;
  for (const row of formatted) {
    for (const text of row) {
      if (valueWidths.has(text)) continue;
      const w = ctx.measureText(text).width;
      valueWidths.set(text, w);
      maxValueW = Math.max(maxValueW, w);
    }
  }
  const minTrack = Math.max(120, width * 0.35);
  const maxReserve = Math.max(0, width - labelW - minTrack);
  const reserve = Math.min(Math.max(150, maxValueW + 14), maxReserve);
  const track = Math.max(1, width - labelW - reserve);
  const valuesUnder = (text: string) => (valueWidths.get(text) ?? 0) + 14 > reserve;
  const max = Math.max(...bars.flatMap(([, v]) => v.map(Math.abs)), 1e-9);
  const singleLabels = many ? [] : bars.map(([label]) => wrap(label, labelW - 20, (t) => ctx.measureText(t).width, 20).lines);
  const bar = (labelLines: string[], v: number, color: string, valueText: string, under: boolean): Unit => ({
    h: (many ? 44 : Math.max(54, 16 + (labelLines.length || 1) * 24)) + (under ? 34 : 0),
    draw: (y) => {
      ctx.font = `500 24px ${SANS}`;
      ctx.fillStyle = C.ink;
      if (!many) {
        labelLines.forEach((line, li) => ctx.fillText(line, x, y + 36 + li * 24));
      }
      const w = (Math.abs(v) / max) * track;
      if (v !== 0 && w > 0) {
        ctx.beginPath();
        ctx.roundRect(x + labelW, y + 8, w, 30, Math.min(8, w / 2));
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = C.ink;
        ctx.stroke();
      }
      ctx.font = valueFont;
      ctx.fillStyle = C.ink;
      if (under) ctx.fillText(valueText, x + labelW, y + 68);
      else ctx.fillText(valueText, x + labelW + (v !== 0 ? w : 0) + 14, y + 32);
    },
  });
  // The key: a swatch and a name per series. Short names sit side by side as before; a name too long for that
  // wraps under its swatch instead of being cut, because the picture must not lose words the chat shows.
  ctx.font = `500 22px ${SANS}`;
  const keys: { lines: string[]; x: number; line: number }[] = [];
  const wrappedKeys = series.map((s) => wrap(s, width - 70, (t) => ctx.measureText(t).width, 20).lines);
  const inline = wrappedKeys.every((lines) => lines.length === 1) && wrappedKeys.reduce((n, lines) => n + ctx.measureText(lines[0]).width + 56, 0) <= width;
  let keyLines = 1;
  if (inline) {
    let kx = 0;
    wrappedKeys.forEach((lines) => {
      keys.push({ lines, x: kx, line: 0 });
      kx += ctx.measureText(lines[0]).width + 56;
    });
  } else {
    keyLines = 0;
    wrappedKeys.forEach((lines) => {
      keys.push({ lines, x: 0, line: keyLines });
      keyLines += lines.length;
    });
  }
  const key: Unit = {
    h: inline ? 50 : 24 + keyLines * 32,
    draw: (y) => {
      ctx.font = `500 22px ${SANS}`;
      keys.forEach((k, i) => {
        k.lines.forEach((name, li) => {
          const ky = y + (inline ? 0 : 8) + (k.line + li) * (inline ? 36 : 32);
          if (li === 0) {
            ctx.fillStyle = SHARE_SERIES[i % SHARE_SERIES.length];
            ctx.fillRect(x + k.x, ky + 14, 18, 18);
            ctx.strokeStyle = C.ink;
            ctx.lineWidth = 2;
            ctx.strokeRect(x + k.x, ky + 14, 18, 18);
          }
          ctx.fillStyle = C.ink;
          ctx.fillText(name, x + k.x + 28, ky + 31);
        });
      });
    },
  };
  const rows = bars.flatMap(([label, vs], rowIndex): Unit[] =>
    many
      ? [
          ...textUnits(ctx, [{ text: label, bold: true }], x, width, 24, 38),
          ...vs.map((v, i) => bar([], v, SHARE_SERIES[i], formatted[rowIndex]?.[i] ?? formatNumber(v), valuesUnder(formatted[rowIndex]?.[i] ?? formatNumber(v)))),
          gap(8),
        ]
      : [bar(singleLabels[rowIndex] ?? [label], vs[0], SHARE_SERIES[0], formatted[rowIndex]?.[0] ?? formatNumber(vs[0]), valuesUnder(formatted[rowIndex]?.[0] ?? formatNumber(vs[0])))],
  );
  const note = [category, unit].filter(Boolean).join(" · ");
  const caption = note ? textUnits(ctx, [{ text: note }], x, width, 22, 36, 400, C.ink2) : [];
  return [...(showKey ? [key] : []), ...rows, ...caption];
}

function wideTableUnits(ctx: Ctx, head: string[], rows: string[][], x: number, width: number): Unit[] {
  const out: Unit[] = [];
  const header = head.filter((h) => h.trim() !== "");
  if (header.length > 0) out.push(...textUnits(ctx, [{ text: header.join(" · "), bold: true }], x, width, 22, 36, 600, C.ink2));
  rows.forEach((row, ri) => {
    const first = row[0] ?? "";
    if (out.length > 0) out.push(gap(18));
    if (first) out.push(...textUnits(ctx, [{ text: first, bold: true }], x, width, 28, 42));
    const pairs: [string, string][] = [];
    for (let i = 1; i < Math.max(head.length, row.length); i++) {
      pairs.push([head[i] || `Column ${i + 1}`, row[i] ?? ""]);
    }
    if (pairs.length > 0) out.push(...gridUnits(ctx, null, pairs, x, width, true));
    else if (!first) out.push(...textUnits(ctx, [{ text: `Row ${ri + 1}`, bold: true }], x, width, 24, 38));
  });
  return out;
}

function sourceUnits(ctx: Ctx, items: { title: string; sourceName: string; url?: string }[], x: number, width: number): Unit[] {
  const out: Unit[] = [];
  out.push(...labelUnits(ctx, `Sources (${items.length})`, x, width));
  items.forEach((s, i) => {
    let host = "";
    try { host = s.url ? new URL(s.url).hostname : ""; } catch { host = ""; }
    const title = s.title || s.sourceName || `Source ${i + 1}`;
    const detail = [s.sourceName && s.sourceName !== title ? s.sourceName : "", host && host !== s.sourceName && host !== title ? host : ""].filter(Boolean).join(" · ");
    out.push(...textUnits(ctx, [{ text: `${i + 1}. `, bold: true }, { text: title, bold: true }, ...(detail ? [{ text: ` — ${detail}` }] : [])], x, width, 24, 38));
    if (i < items.length - 1) out.push(gap(10));
  });
  return out;
}

function blockUnits(ctx: Ctx, b: Block, x: number, width: number): Unit[] {
  switch (b.kind) {
    case "heading": {
      const size = b.level === 1 ? 46 : 38;
      const lh = b.level === 1 ? 58 : 50;
      const lines = layout(ctx, [{ text: b.text, bold: true }], width, size, 700);
      // A short pink bar under the last line, clear of every letter.
      return lines.map((line, i) => ({
        h: i === lines.length - 1 ? lh + 18 : lh,
        draw: (y) => {
          const base = y + lh * 0.5 + size * 0.36;
          drawLine(ctx, line, x, base, size, 700, C.ink);
          if (i < lines.length - 1) return;
          ctx.fillStyle = C.mark;
          ctx.beginPath();
          ctx.roundRect(x, base + size * 0.34, 96, 8, 4);
          ctx.fill();
        },
      }));
    }
    case "label":
      return labelUnits(ctx, b.text, x, width);
    case "para":
      return b.muted ? textUnits(ctx, b.runs, x, width, 26, 40, 400, C.ink2) : textUnits(ctx, b.runs, x, width, 30, 46);
    case "list":
      return listUnits(ctx, b.ordered, b.items, x, width, b.start ?? 1);
    case "rows":
      return gridUnits(ctx, null, b.rows, x, width, true);
    case "table": {
      const head = b.displayHead ?? b.head;
      const rows = b.displayRows ?? b.rows;
      const cap = b.caption ? textUnits(ctx, [{ text: b.caption, bold: true }], x, width, 22, 36, 400, C.ink2) : [];
      const cols = Math.max(head.length, ...rows.map((r) => r.length), 0);
      const body = cols > 4 ? wideTableUnits(ctx, head, rows, x, width) : gridUnits(ctx, head, rows, x, width, false);
      return [...cap, ...(cap.length && body.length ? [gap(10)] : []), ...body];
    }
    case "code": {
      const lang = b.language ? textUnits(ctx, [{ text: b.language }], x, width, 22, 32, 600, C.ink2) : [];
      return [...lang, ...codeUnits(ctx, b.text, x, width)];
    }
    case "quote":
      return [quoteUnit(ctx, b.title, b.runs, x, width)];
    case "chips":
      return chipUnits(ctx, b.items, x, width);
    case "bars":
      return barUnits(ctx, b.unit, b.category ?? "", b.series, b.bars, x, width);
    case "sources":
      return sourceUnits(ctx, b.items, x, width);
    case "image": {
      const t = [b.alt, b.host].filter(Boolean).join(" — ") || "Image";
      return textUnits(ctx, [{ text: t }], x, width, 24, 38, 400, C.ink2);
    }
    case "media":
      return textUnits(ctx, [{ text: b.label }], x, width, 24, 38, 400, C.ink2);
    case "rule":
      return [{ h: 20, draw: (y) => ((ctx.fillStyle = C.hair), ctx.fillRect(x, y + 9, width, 2)) }];
  }
}


/** A summary in type of `size`: its headline large with the pink bar, each point after a cobalt diamond. */
function summaryUnits(ctx: Ctx, blocks: Block[], x: number, width: number, size: number): Unit[] {
  const lh = Math.round(size * 1.38);
  const out: Unit[] = [];
  for (const b of blocks) {
    if (out.length > 0) out.push(gap(Math.round(size * 0.55)));
    if (b.kind === "heading") {
      const hs = Math.round(size * 1.3);
      const hl = Math.round(hs * 1.18);
      const lines = layout(ctx, [{ text: b.text, bold: true }], width, hs, 700);
      lines.forEach((line, i) =>
        out.push({
          h: i === lines.length - 1 ? hl + 26 : hl,
          draw: (y) => {
            const base = y + hl * 0.5 + hs * 0.36;
            drawLine(ctx, line, x, base, hs, 700, C.ink);
            if (i < lines.length - 1) return;
            ctx.fillStyle = C.mark;
            ctx.beginPath();
            ctx.roundRect(x, base + hs * 0.36, 110, 10, 5);
            ctx.fill();
          },
        }),
      );
    } else if (b.kind === "list") {
      b.items.forEach((item, j) => {
        if (j > 0) out.push(gap(Math.round(size * 0.45)));
        const indent = Math.round(size * 1.3);
        const lines = layout(ctx, item.runs, width - indent, size, 400);
        lines.forEach((line, i) =>
          out.push({
            h: lh,
            draw: (y) => {
              if (i === 0) {
                const s = size * 0.2;
                ctx.save();
                ctx.translate(x + s + 4, y + lh * 0.5);
                ctx.rotate(Math.PI / 4);
                ctx.fillStyle = C.cobalt;
                ctx.fillRect(-s, -s, 2 * s, 2 * s);
                ctx.lineWidth = 2.5;
                ctx.strokeStyle = C.ink;
                ctx.strokeRect(-s, -s, 2 * s, 2 * s);
                ctx.restore();
              }
              drawLine(ctx, line, x + indent, y + lh * 0.5 + size * 0.36, size, 400, C.ink);
            },
          }),
        );
      });
    } else if (b.kind === "para") out.push(...textUnits(ctx, b.runs, x, width, size, lh));
  }
  return out;
}

/** The picture of one exchange as a PNG with whether it was shortened, or null when this browser cannot draw it. With a
 * summary of the answer (#261) it is 9:16 and carries the summary, in type as large as fits, instead of the whole answer. */
export interface ShareImage {
  blob: Blob;
  cut: boolean;
}

export async function renderShareImage(question: string, answer: string, date: Date, summary?: string): Promise<ShareImage | null> {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof ctx.roundRect !== "function") return null;
  try {
    await Promise.all([document.fonts?.load(`400 30px ${SANS}`), document.fonts?.load(`700 30px ${SANS}`)]);
  } catch {
    // the fallback face draws the same words
  }
  const blocks = summary === undefined ? await answerBlocks(answer) : (await import("./shareBlocks")).mdBlocks(summary);

  const cardX = PAD;
  const cardW = W - 2 * PAD - 12;
  const inX = cardX + 56;
  const inW = cardW - 112;
  const qFont = `700 54px ${SANS}`;
  ctx.font = qFont;
  spaced(ctx, -1.5);
  const q = wrap(plainText(question), W - 2 * PAD - 12, (s) => ctx.measureText(s).width, summary === undefined ? 5 : 3);
  spaced(ctx, 0);

  const top = PAD + 64 + 72; // the brand row
  const qH = 50 + 28 + q.lines.length * 64;
  const strip = 96;
  const chrome = top + qH + 64 + strip + 52 + 60 + 52 + 30 + PAD;
  let units: Unit[] = [];
  if (summary !== undefined) {
    // The largest type the summary fits in.
    for (const size of [56, 52, 48, 44, 40, 36, 32]) {
      units = summaryUnits(ctx, blocks, inX, inW, size);
      if (units.reduce((n, u) => n + u.h, 0) <= STORY_H - chrome) break;
    }
  } else blocks.forEach((b) => {
    const u = blockUnits(ctx, b, inX, inW);
    if (u.length === 0) return;
    if (units.length > 0) units.push(gap(b.kind === "heading" || b.kind === "label" ? 34 : 24));
    units.push(...u);
  });
  if (units.length === 0) units.push(...textUnits(ctx, [{ text: "(no text)" }], inX, inW, 30, 46, 400, C.ink2));

  let room = (summary === undefined ? MAX_H : STORY_H) - chrome;
  const shown: Unit[] = [];
  let cut = q.cut;
  for (const u of units) {
    if (u.h > room) {
      cut = true;
      break;
    }
    if (u.cut) cut = true;
    shown.push(u);
    room -= u.h;
  }
  while (shown.length > 0 && shown[shown.length - 1].gap) shown.pop();
  const bodyH = shown.reduce((n, u) => n + u.h, 0) + (cut ? 40 : 0);
  // A summary's card reaches down to the footer, so the picture is exactly 9:16.
  const cardH = summary === undefined ? strip + 52 + bodyH + 60 : STORY_H - (top + qH + 64) - (52 + 30 + PAD);
  const H = summary === undefined ? top + qH + 64 + cardH + 12 + 52 + 30 + PAD - 12 : STORY_H;
  canvas.width = W;
  canvas.height = H;

  ctx.fillStyle = C.paper;
  ctx.fillRect(0, 0, W, H);
  dots(ctx, 0, 0, W, H, 28, 0.1);

  // Brand row: the mark, the name, the date.
  badge(ctx, PAD, PAD, 64);
  ctx.font = `700 44px ${SANS}`;
  spaced(ctx, -1);
  ctx.fillStyle = C.ink;
  ctx.fillText("Antares", PAD + 88, PAD + 47);
  spaced(ctx, 0);
  const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  ctx.font = `700 21px ${MONO}`;
  const dw = ctx.measureText(day).width + 44;
  pill(ctx, W - PAD - dw - 3, PAD + 10, 44, day, `700 21px ${MONO}`, C.card, C.ink);

  // The question: a tilted sticker, then the words as a headline.
  let y = top;
  ctx.save();
  ctx.translate(PAD + 6, y + 22);
  ctx.rotate(-0.05);
  pill(ctx, 0, -22, 44, "ASKED", `700 20px ${MONO}`, C.mark, C.ink);
  ctx.restore();
  y += 50 + 28;
  ctx.font = qFont;
  spaced(ctx, -1.5);
  q.lines.forEach((l, i) => {
    const base = y + i * 64 + 48;
    ctx.fillStyle = C.ink;
    ctx.fillText(l, PAD, base);
  });
  spaced(ctx, 0);
  y += q.lines.length * 64 + 64;

  // The answer card: a dotted periwinkle strip with the mark, then the answer.
  ctx.fillStyle = C.ink;
  ctx.beginPath();
  ctx.roundRect(cardX + 12, y + 12, cardW, cardH, 28);
  ctx.fill();
  ctx.fillStyle = C.card;
  ctx.beginPath();
  ctx.roundRect(cardX, y, cardW, cardH, 28);
  ctx.fill();
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(cardX, y, cardW, strip, [28, 28, 0, 0]);
  ctx.clip();
  ctx.fillStyle = C.peri;
  ctx.fillRect(cardX, y, cardW, strip);
  dots(ctx, cardX, y, cardW, strip, 14, 0.16);
  ctx.restore();
  ctx.fillStyle = C.ink;
  ctx.fillRect(cardX, y + strip - 1.5, cardW, 3);
  ctx.beginPath();
  ctx.roundRect(cardX, y, cardW, cardH, 28);
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = C.ink;
  ctx.stroke();
  badge(ctx, cardX + 32, y + 24, 46);
  ctx.font = `700 22px ${MONO}`;
  spaced(ctx, 4);
  ctx.fillStyle = C.ink;
  ctx.fillText(summary === undefined ? "ANSWER" : "SUMMARY", cardX + 32 + 46 + 22, y + 56);
  spaced(ctx, 0);

  let by = y + strip + 52;
  for (const u of shown) {
    u.draw(by);
    by += u.h;
  }
  if (cut) {
    const fade = ctx.createLinearGradient(0, by - 140, 0, by + 30);
    fade.addColorStop(0, "rgba(255, 255, 255, 0)");
    fade.addColorStop(1, C.card);
    ctx.fillStyle = fade;
    ctx.fillRect(cardX + 4, by - 140, cardW - 8, 170);
    ctx.font = `700 19px ${MONO}`;
    spaced(ctx, 2);
    ctx.fillStyle = C.ink2;
    ctx.fillText("SHORTENED TO FIT", inX, by + 30);
    spaced(ctx, 0);
  }

  ctx.font = `400 21px ${MONO}`;
  ctx.fillStyle = C.ink2;
  ctx.fillText(summary === undefined ? "Shared from Antares" : "Summarised by AI from the full answer · Shared from Antares", PAD, H - PAD);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  return blob ? { blob, cut } : null;
}
