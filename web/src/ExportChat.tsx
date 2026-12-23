import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Turn } from "./chatApi";
import { fileName, loadAllTurns, saveText, toMarkdown } from "./chatExport";
import { inline, Markdown, safeHref } from "./Markdown";
import type { Block, Item, Run } from "./shareBlocks";

type ListBlock = Extract<Block, { kind: "list" }>;
type PrintTableData = { head: string[]; rows: string[][]; caption?: string; markdown?: boolean };
type PrintPart = { table: PrintTableData } | { list: ListBlock } | { md: string };
type PrintTurn = Turn & { parts?: PrintPart[] };

/** A table block printed cell by cell. OpenUI cells are plain text and are never reparsed as Markdown (a cell
 *  `2*3*4` stays `2*3*4`); Markdown table cells keep their links and emphasis. */
export function PrintTable({ head, rows, caption, markdown }: PrintTableData) {
  return (
    <div className="tablewrap" tabIndex={0} role="region" aria-label="Table">
      <table>
        {caption ? <caption>{markdown ? inline(caption, "pt-caption") : caption}</caption> : null}
        <thead>
          <tr>
            {head.map((c, j) => (
              <th key={j}>{markdown ? inline(c, `pt-h${j}`) : c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {head.map((_, j) => (
                <td key={j}>{markdown ? inline(r[j] ?? "", `pt-${i}-${j}`) : (r[j] ?? "")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PrintRuns({ runs }: { runs: Run[] }) {
  return (
    <>
      {runs.map((r, i) => {
        let node: ReactNode = r.text;
        if (r.code) node = <code>{node}</code>;
        if (r.bold) node = <strong>{node}</strong>;
        if (r.strike) node = <del>{node}</del>;
        const href = r.link && r.href ? safeHref(r.href) : null;
        if (href) node = <a href={href} target="_blank" rel="noopener noreferrer nofollow">{node}</a>;
        return <span key={i}>{node}</span>;
      })}
    </>
  );
}

type ListTree = { item: Item; children: ListTree[] };

function listTree(items: Item[]): ListTree[] {
  const roots: ListTree[] = [];
  const stack: ListTree[] = [];
  for (const item of items) {
    const node: ListTree = { item, children: [] };
    if (item.depth <= 0) {
      roots.push(node);
      stack.length = 0;
      stack[0] = node;
    } else {
      const parent = stack[item.depth - 1] ?? roots[roots.length - 1];
      parent?.children.push(node);
      stack[item.depth] = node;
      stack.length = item.depth + 1;
    }
  }
  return roots;
}

function PrintListGroup({ nodes, defaultOrdered, defaultStart }: { nodes: ListTree[]; defaultOrdered: boolean; defaultStart?: number }) {
  const runs: { ordered: boolean; nodes: ListTree[] }[] = [];
  for (const node of nodes) {
    const ordered = node.item.ordered ?? defaultOrdered;
    const last = runs[runs.length - 1];
    if (last && last.ordered === ordered) last.nodes.push(node);
    else runs.push({ ordered, nodes: [node] });
  }
  return (
    <>
      {runs.map((run, gi) => {
        const first = run.nodes[0].item;
        const start = first.number ?? (gi === 0 ? defaultStart : undefined);
        const items = run.nodes.map((node, i) => (
          <li key={i}>
            {node.item.checked !== undefined ? (node.item.checked ? "[x] " : "[ ] ") : null}
            <PrintRuns runs={node.item.runs} />
            {node.children.length > 0 ? <PrintListGroup nodes={node.children} defaultOrdered={false} /> : null}
          </li>
        ));
        return run.ordered ? <ol key={gi} start={start !== undefined && start !== 1 ? start : undefined}>{items}</ol> : <ul key={gi}>{items}</ul>;
      })}
    </>
  );
}

/** Prints a list block with its nesting, list types, start numbers and task ticks. */
export function PrintList({ block }: { block: ListBlock }) {
  return <PrintListGroup nodes={listTree(block.items)} defaultOrdered={block.ordered} defaultStart={block.start} />;
}

/**
 * Export the open chat. Markdown downloads a file; PDF uses the browser's own
 * print-to-PDF on a print-only copy of the whole chat (the on-screen log is
 * virtualised, so printing it directly would drop turns). No server renderer.
 */
export function ExportChat({ chatId, title }: { chatId: string; title: string }) {
  const [state, setState] = useState<{ busy: string } | { error: string } | null>(null);
  const [printing, setPrinting] = useState<PrintTurn[] | null>(null);

  // The chat that is open right now. ExportChat outlives a chat switch, so a run must compare
  // against this, not against the id its own closure captured.
  const open = useRef<string | null>(chatId);
  useEffect(() => {
    open.current = chatId;
    setState(null);
    setPrinting(null);
    return () => {
      open.current = null;
    };
  }, [chatId]);
  useEffect(() => {
    if (printing === null) return;
    const done = () => setPrinting(null);
    window.addEventListener("afterprint", done, { once: true });
    window.print(); // blocks until the dialog closes in most browsers
    return () => window.removeEventListener("afterprint", done);
  }, [printing]);

  const run = async (kind: "md" | "pdf") => {
    const id = chatId;
    setState({ busy: "Exporting…" });
    const r = await loadAllTurns(id, (n, total) => open.current === id && setState({ busy: `Exporting ${n} of ${total}…` }), () => open.current !== id);
    if (open.current !== id) return; // the user moved on; nothing is saved or printed from a chat they left
    if (!r.ok) return setState({ error: r.error });
    if (kind === "md") {
      const md = await toMarkdown(title, r.turns, new Date());
      if (open.current !== id) return;
      setState(null);
      saveText(fileName(title, "md"), md);
      return;
    }
    const [{ needsProjection, projectAnswer }, { blockToMarkdown, blockToTable }] = await Promise.all([import("./readable"), import("./shareBlocks")]);
    const printable = await Promise.all(r.turns.map(async (t): Promise<PrintTurn> => {
      if (t.role !== "assistant" || !needsProjection(t.text)) return t;
      const blocks = await projectAnswer(t.text);
      return {
        ...t,
        parts: blocks.map((b): PrintPart => {
          const table = blockToTable(b);
          return table ? { table } : b.kind === "list" ? { list: b } : { md: blockToMarkdown(b) };
        }),
      };
    }));
    if (open.current !== id) return;
    setState(null);
    setPrinting(printable);
  };

  const busy = state !== null && "busy" in state;
  return (
    <div className="export">
      <button type="button" className="quiet" data-icon="download" disabled={busy} onClick={() => void run("md")}>
        Export Markdown
      </button>
      <button type="button" className="quiet" data-icon="download" disabled={busy} onClick={() => void run("pdf")}>
        Export PDF
      </button>
      {state && (
        <span className="label" role={"error" in state ? "alert" : "status"}>
          {"busy" in state ? state.busy : `Export failed: ${state.error}`}
        </span>
      )}
      {printing &&
        createPortal(
          <div className="print-root">
            <h1>{title || "Antares chat"}</h1>
            <p className="label">Images, audio and video are not embedded; links stay as text.</p>
            {printing.map((t) => (
              <section key={t.seq} className={`print-turn ${t.role}`}>
                <h2>{t.role === "user" ? "You" : "Assistant"}</h2>
                {t.role === "user" ? (
                  <p className="plain">{t.text}</p>
                ) : (
                  (t as PrintTurn).parts ? (
                    <div className="md">
                      {(t as PrintTurn).parts!.map((part, i) =>
                        "table" in part ? <PrintTable key={i} {...part.table} /> : "list" in part ? <PrintList key={i} block={part.list} /> : <Markdown key={i} text={part.md} />,
                      )}
                    </div>
                  ) : (
                    <Markdown text={t.text} />
                  )
                )}
              </section>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
