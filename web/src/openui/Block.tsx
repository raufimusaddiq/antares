import "./zodConfig"; // must stay first: see the file
import "@openuidev/react-ui/defaults.css";
import "@openuidev/react-ui/components.css";
import { Component, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Renderer, useRendererQuery } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { runAction, type Sinks } from "./actions";
import { canonicalHttps, replyCallback, replyLive, ReplyContext } from "./reply";
import { MediaApprovalContext, readOnlyLibrary, replyLibrary } from "./media";
import { QueryChrome, useQueryTransport } from "./query";
import { SourceFallback } from "./Fallback";
import { check, hasQueryStatements, recover, rewriteForReply, streamingHasContent } from "./validate";
import { holdUntilLive } from "./liveData";

// The only module that imports the OpenUI runtime and its component library (native OpenUI: the
// openuiChatLibrary of @openuidev/react-ui). It is loaded on demand (MessageBody.tsx), so a chat with no
// rich content never downloads it. ThemeProvider is not used: it injects a <style> element, which the
// page's CSP (style-src 'self') refuses; the static defaults.css token sheet, themed by .openui-root in styles.css,
// does the same job.

class Boundary extends Component<{ source: string; streaming?: boolean; children: ReactNode }, { failed: boolean }> {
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
    return this.state.failed ? <SourceFallback source={this.props.source} why="render error" /> : this.props.children;
  }
}

/** Keeps the native reply visible while a query fails; failures are shown per query beside it. */
function ReplyContent() {
  const ref = useRef<HTMLDivElement>(null);
  useRendererQuery();
  useLayoutEffect(() => {
    const el = ref.current?.firstElementChild as HTMLElement | null;
    if (el?.hasAttribute("hidden")) el.removeAttribute("hidden");
  });
  return (
    <div ref={ref}>
      <Renderer.Content />
    </div>
  );
}

/** Opens an http(s) address the reader has confirmed, in a new tab, with no opener and no referrer. */
export function openConfirmed(url: string) {
  if (window.confirm(`Open this link in a new tab?\n\n${url}`)) window.open(url, "_blank", "noopener,noreferrer");
}

export default function RichBlock({ source, streaming = false }: { source: string; streaming?: boolean }) {
  const replyCtx = useContext(ReplyContext);
  const readOnly = replyCtx === null || replyCtx === undefined;
  const library = readOnly ? readOnlyLibrary : replyLibrary;
  const live = replyLive(replyCtx);
  const reply = replyCallback(replyCtx);
  // A model can label a button "Submit order", but a follow-up only fills the composer: say so after the click (#173).
  const [added, setAdded] = useState(false);
  const [actionNote, setActionNote] = useState("");
  const toComposer = reply
    ? (text: string) => {
        reply(text);
        setAdded(true);
      }
    : null;
  const sinks: Sinks = { reply: toComposer, open: openConfirmed };
  const handleAction = (e: unknown) => {
    setAdded(false);
    setActionNote("");
    const v = runAction((e as { type?: unknown } | null)?.type, e, sinks);
    if (!v.ok) {
      setActionNote(
        v.reason === "no composer"
          ? "There is no message box to add this to."
          : v.reason === "invalid url" || v.reason === "no opener"
            ? "That link could not be opened."
            : v.reason === "invalid payload"
              ? "That action could not be added to your message."
              : "That action is not available.",
      );
    }
  };
  // Every update is checked before it is rendered: a partial program against the gate's safety rules and limits,
  // the finished one against all of it. A failure is shown as source.
  // A finished program is first repaired: stray sources attached to its Card, misnamed or misplaced parts re-linked
  // (validate.ts). Only what could not be repaired is named in the note.
  const recovered = useMemo(() => (streaming ? null : recover(source, openuiChatLibrary)), [source, streaming]);
  const transport = useQueryTransport(replyCtx, streaming ? source : recovered?.program ?? source);
  const base = useMemo(
    () => (streaming ? source : rewriteForReply(recovered!.program, openuiChatLibrary)),
    [streaming, source, recovered],
  );
  const program = useMemo(() => {
    const isLive = (url: string) => {
      const key = canonicalHttps(url);
      if (!key) return false;
      const entry = transport.entries[key];
      return !!entry && (entry.state === "live" || entry.fetchedAt !== undefined);
    };
    return holdUntilLive(base, isLive, openuiChatLibrary);
  }, [base, transport.entries]);
  const verdict = streaming ? check(source, true) : recovered!.verdict;
  const [approved, setApproved] = useState<ReadonlySet<string>>(() => new Set());
  const approveImage = useCallback((raw: string) => {
    const key = canonicalHttps(raw) ?? raw;
    setApproved((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);
  const mediaApproval = useMemo(() => ({ approved, approve: approveImage }), [approved, approveImage]);
  const readOnlyData = !live && !streaming && hasQueryStatements(program, openuiChatLibrary);
  if (!verdict.ok || recovered?.outcome === "rejected") {
    return <SourceFallback source={source} why={recovered?.reason ?? (verdict.ok ? "no readable content" : verdict.reason)} />;
  }
  if (readOnlyData) {
    return (
      <div className="ou-block openui-root">
        <p className="label ou-query-quiet">Live data is available in the chat.</p>
      </div>
    );
  }
  if (streaming && !streamingHasContent(program, library)) return null;
  const note = recovered?.outcome === "partial" ? `Partial reply — ${recovered.degraded ?? "part of this reply is missing"}` : "";
  return (
    <Boundary source={source} streaming={streaming}>
      <MediaApprovalContext.Provider value={mediaApproval}>
        <div className="ou-block openui-root">
          {/* Root + Content, not the all-in-one Renderer: that one adds a loading spinner that injects a <style>
              element, which the CSP refuses. Queries run only through our same-origin toolProvider. */}
          <Renderer.Root
            response={program}
            library={library}
            isStreaming={streaming}
            onAction={readOnly ? undefined : handleAction}
            toolProvider={live ? transport.provider : null}
          >
            <QueryChrome
              entries={transport.entries}
              onApprove={transport.approve}
              hasQueries={hasQueryStatements(program, openuiChatLibrary)}
            >
              <ReplyContent />
            </QueryChrome>
          </Renderer.Root>
          {note && (
            <details className="ou-note">
              <summary>{note}</summary>
              <pre className="plain">
                <code>{source}</code>
              </pre>
            </details>
          )}
          {added && !readOnly && (
            <p className="label" role="status">
              Added to your message. Nothing was sent.
            </p>
          )}
          {actionNote && !readOnly && (
            <p className="label" role="alert">
              {actionNote}
            </p>
          )}
        </div>
      </MediaApprovalContext.Provider>
    </Boundary>
  );
}
