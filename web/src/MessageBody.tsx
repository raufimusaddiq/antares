import { Component, lazy, Suspense, useMemo, type ReactNode } from "react";
import { Markdown } from "./Markdown";
import { SourceFallback } from "./openui/Fallback";
import { splitSegments } from "./openui/segments";

/** A streaming prefix that is only on its way to becoming an OpenUI start is hidden; once anything else arrives, it shows. */
function streamingPrefix(text: string): boolean {
  const t = text.trimStart();
  if (t === "") return true;
  const fence = /^`{1,3}([A-Za-z0-9_-]*)$/.exec(t);
  if (fence) {
    const info = fence[1].toLowerCase();
    return ["openui", "openui-lang", "ui", "text"].some((w) => w.startsWith(info));
  }
  return /^r(?:o(?:o(?:t(?:\s*(?:=\s*(?:C(?:a(?:r(?:d)?)?)?)?)?)?)?)?)?$/.test(t);
}

// OpenUI is loaded only when a message holds a block (PRD PERF-001 item 4).
const RichBlock = lazy(() => import("./openui/Block"));

// The chunk is fetched on demand, so the import can reject (offline, never loaded once). Suspense does
// not catch that, and an escaped error unmounts the whole app: fall back to the block's source instead.
class LoadBoundary extends Component<{ source: string; streaming?: boolean; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prev: { source: string; streaming?: boolean }) {
    // Retry a failed boundary for a new response or a final retry, not on every streamed delta.
    const finished = !this.props.streaming && prev.streaming;
    const newResponse = this.props.source !== prev.source && (!this.props.streaming || !this.props.source.startsWith(prev.source));
    if (this.state.failed && (finished || newResponse)) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? <SourceFallback source={this.props.source} why="could not load" /> : this.props.children;
  }
}

/**
 * An assistant message: Markdown, with OpenUI blocks rendered through OpenUI's chat library. While a
 * reply is still streaming, a block renders progressively; once the reply has ended, an unfinished or
 * invalid block is shown as its source. Markdown/plain text is always the fallback, never a blank.
 */
export function MessageBody({ text, streaming }: { text: string; streaming: boolean }) {
  const segments = useMemo(() => splitSegments(text), [text]);
  if (segments.length === 1 && segments[0].kind === "md") {
    if (streaming && streamingPrefix(segments[0].text)) return null;
    return <Markdown text={segments[0].text} />;
  }
  return (
    <>
      {segments.map((s, i) => {
        if (s.kind === "md") return <Markdown key={i} text={s.text} />;
        // A fenced block is still open while the reply streams in; the renderer shows it progressively.
        if (!s.closed && !streaming) return <SourceFallback key={i} source={s.source} why="incomplete" />;
        return (
          <LoadBoundary key={i} source={s.source} streaming={streaming}>
            <Suspense
              fallback={
                streaming ? null : (
                  <p className="label" role="status">
                    Loading rich content…
                  </p>
                )
              }
            >
              <RichBlock source={s.source} streaming={streaming} />
            </Suspense>
          </LoadBoundary>
        );
      })}
    </>
  );
}
