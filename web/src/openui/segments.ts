// Splits assistant text into Markdown and OpenUI Lang segments (PRD §7.2). This
// file is deliberately tiny and dependency-free: it is in the main bundle, and
// the OpenUI runtime (react-lang, zod, the component library) is only fetched
// when a message actually contains an OpenUI block (PRD PERF-001 item 4).
//
// An OpenUI block is a fenced block whose info string is `openui` or
// `openui-lang`, or whose info string is `ui`, `text`, or empty (untagged)
// when its body starts with `root = Card(`. Anything else, including an
// `openui` fence nested in another code fence, is ordinary Markdown.

export type Segment = { kind: "md"; text: string } | { kind: "openui"; source: string; closed: boolean };

export const MAX_BLOCK_CHARS = 60_000; // a whole native reply is one block
export const MAX_BLOCKS = 8;

const OPEN = /^(\s{0,3})(`{3,})\s*([A-Za-z0-9_-]*)\s*$/;

// Native OpenUI: the whole reply is an openui-lang program whose first statement is `root = ...`. While it streams
// it is rendered progressively; the closed flag is the caller's (a finished reply is complete).
const NATIVE = /^\s*root\s*=/;
// A model sometimes writes a sentence before the program, or after it: the program starts at a `root = Card(` line and
// runs until a paragraph that reads as prose, one that starts at the margin with neither `name =` nor a closing bracket,
// quote or comma; what is around it is Markdown.
const ROOT_LINE = /^root\s*=\s*Card\(/m;
const STATEMENT = /^[A-Za-z_]\w*\s*=/;
const prose = (para: string) => /^[^\s\])}"',]/.test(para) && !STATEMENT.test(para);

function embedded(text: string): Segment[] | null {
  const m = ROOT_LINE.exec(text);
  if (!m || /^\s{0,3}`{3,}/m.test(text)) return null;
  const paras = text.slice(m.index).split(/\n[ \t]*\n/);
  let n = 1;
  while (n < paras.length && !prose(paras[n])) n++;
  const source = paras.slice(0, n).join("\n\n").trim();
  if (source.length > MAX_BLOCK_CHARS) return null;
  const before = text.slice(0, m.index);
  const after = paras.slice(n).join("\n\n");
  return [
    ...(before.trim() ? [{ kind: "md" as const, text: before }] : []),
    { kind: "openui", source, closed: true },
    ...(after.trim() ? [{ kind: "md" as const, text: after }] : []),
  ];
}

export function splitSegments(text: string): Segment[] {
  text = text.replace(/\r\n?/g, "\n");
  const around = embedded(text);
  if (around) return around;
  if (NATIVE.test(text) && text.length <= MAX_BLOCK_CHARS) return [{ kind: "openui", source: text.trim(), closed: true }];
  if (!text.includes("```")) return [{ kind: "md", text }];
  const lines = text.split("\n");
  const out: Segment[] = [];
  let md: string[] = [];
  const flush = () => {
    if (md.length > 0 && md.join("\n").trim() !== "") out.push({ kind: "md", text: md.join("\n") });
    md = [];
  };
  let blocks = 0;
  let i = 0;
  while (i < lines.length) {
    const m = OPEN.exec(lines[i]);
    if (!m) {
      md.push(lines[i++]);
      continue;
    }
    const fence = m[2];
    const info = m[3].toLowerCase();
    const close = new RegExp("^\\s{0,3}`{" + fence.length + ",}\\s*$");
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    const body = lines.slice(i + 1, j);
    const closed = j < lines.length;
    const source = body.join("\n");
    const isUI =
      info === "openui" ||
      info === "openui-lang" ||
      ((info === "" || info === "text" || info === "ui") && /^\s*root\s*=\s*Card\s*\(/.test(source));
    if (isUI && blocks < MAX_BLOCKS && source.length <= MAX_BLOCK_CHARS) {
      blocks++;
      flush();
      out.push({ kind: "openui", source, closed });
    } else {
      // Ordinary code, or an OpenUI block over the limits: kept as Markdown, so
      // it is shown as inert text.
      md.push(...lines.slice(i, closed ? j + 1 : j));
    }
    i = closed ? j + 1 : j;
  }
  flush();
  return out;
}
