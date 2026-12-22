import "../openui/zodConfig"; // must stay first: see that file
import "@openuidev/react-ui/defaults.css";
import "@openuidev/react-ui/components.css";
import { Component, useMemo, type ReactNode } from "react";
import { Renderer } from "@openuidev/react-lang";
import { readerDisplayLibrary } from "../openui/readerLibrary";
import { check, hasQueryStatements, recover, rewriteForReply } from "../openui/validate";

// A block on a published post, drawn for a reader. Readers can sort, expand and hover; they cannot act: there is no
// reply, no link out and no call to any API. That holds three ways: the library is the read-only one (readerLibrary.ts:
// no forms, buttons, images or follow-ups, so a program using one is refused as unknown), the server refused such markup
// when the block was stored, and any action that somehow reached the renderer is ignored. Markup that does not pass the
// same gate as chat blocks, against the read-only library, or fails to draw, shows its plain-text version instead (FR-021).

function Plain({ text }: { text: string }) {
  return (
    <div className="blog-block-plain">
      <p className="label">This block could not be shown. Plain version:</p>
      <p>{text}</p>
    </div>
  );
}

class Boundary extends Component<{ fallback: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <Plain text={this.props.fallback} /> : this.props.children;
  }
}


function materialDataProblem(root: unknown): boolean {
  let bad = false;
  const walk = (v: unknown): void => {
    if (bad) return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== "object") return;
    const n = v as { type?: unknown; typeName?: unknown; props?: Record<string, unknown> };
    if (n.type === "element") {
      const t = String(n.typeName);
      const p = n.props ?? {};
      if (t.endsWith("Chart")) {
        const labels = Array.isArray(p.labels) ? p.labels : [];
        if (labels.length > 0) {
          if (Array.isArray(p.values) && p.values.length !== labels.length) bad = true;
          if (Array.isArray(p.series)) {
            for (const s of p.series) {
              const sp = (s as { props?: Record<string, unknown> })?.props ?? (s as Record<string, unknown>);
              const vals = sp?.values ?? sp?.data;
              if (Array.isArray(vals) && vals.length !== labels.length) bad = true;
            }
          }
        }
      }
      if (t === "Table" && Array.isArray(p.columns)) {
        const lens = (p.columns as Array<{ props?: Record<string, unknown> }>).map((c) => {
          const d = c?.props?.data;
          return Array.isArray(d) ? d.length : -1;
        }).filter((n) => n >= 0);
        if (lens.length > 1 && new Set(lens).size > 1) bad = true;
      }
      for (const x of Object.values(p)) walk(x);
      return;
    }
    for (const x of Object.values(v as Record<string, unknown>)) walk(x);
  };
  walk(root);
  return bad;
}

/** check()'s `partial` argument: the whole program is here, not a stream of it. */
const PARTIAL = false;

export default function ReaderBlock({ markup, fallback }: { markup: string; fallback: string }) {
  const recovered = useMemo(() => recover(markup, readerDisplayLibrary), [markup]);
  const program = recovered.program;
  const verdict = useMemo(() => (recovered.ok ? check(program, PARTIAL, readerDisplayLibrary) : recovered.verdict), [recovered, program]);
  const rendered = useMemo(() => (verdict.ok ? rewriteForReply(program, readerDisplayLibrary) : program), [program, verdict]);
  if (
    !recovered.ok ||
    !verdict.ok ||
    recovered.outcome !== "clean" ||
    ("degraded" in verdict && verdict.degraded) ||
    materialDataProblem(recovered.root)
  ) {
    return <Plain text={fallback} />;
  }
  if (hasQueryStatements(program, readerDisplayLibrary)) {
    return (
      <div className="ou-block openui-root">
        <p className="label ou-query-quiet">Live data is available in the chat.</p>
      </div>
    );
  }
  return (
    <Boundary fallback={fallback}>
      <div className="ou-block openui-root">
        <Renderer.Root response={rendered} library={readerDisplayLibrary} isStreaming={false} onAction={() => {}}>
          <Renderer.Content />
        </Renderer.Root>
      </div>
    </Boundary>
  );
}
