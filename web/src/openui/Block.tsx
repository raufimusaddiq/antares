import "./zodConfig"; // must stay first: see the file
import "@openuidev/react-ui/defaults.css";
import "@openuidev/react-ui/components.css";
import { Component, useContext, useMemo, useState, type ReactNode } from "react";
import { Renderer } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { runAction, type Sinks } from "./actions";
import { ReplyContext } from "./reply";
import { SourceFallback } from "./Fallback";
import { check, recover } from "./validate";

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

/** Opens an http(s) address the reader has confirmed, in a new tab, with no opener and no referrer. */
export function openConfirmed(url: string) {
  if (window.confirm(`Open this link in a new tab?\n\n${url}`)) window.open(url, "_blank", "noopener,noreferrer");
}

export default function RichBlock({ source, streaming = false }: { source: string; streaming?: boolean }) {
  const reply = useContext(ReplyContext);
  // A model can label a button "Submit order", but a follow-up only fills the composer: say so after the click (#173).
  const [added, setAdded] = useState(false);
  const toComposer = reply
    ? (text: string) => {
        reply(text);
        setAdded(true);
      }
    : null;
  const sinks: Sinks = { reply: toComposer, open: openConfirmed };
  // Every update is checked before it is rendered: a partial program against the gate's safety rules and limits,
  // the finished one against all of it. A failure is shown as source.
  // A finished program is first repaired: stray sources attached to its Card, misnamed or misplaced parts re-linked
  // (validate.ts). Only what could not be repaired is named in the note.
  const recovered = useMemo(() => (streaming ? null : recover(source)), [source, streaming]);
  const program = streaming ? source : recovered!.program;
  const verdict = streaming ? check(source, true) : recovered!.verdict;
  if (!verdict.ok || recovered?.outcome === "rejected") {
    return <SourceFallback source={source} why={recovered?.reason ?? (verdict.ok ? "no readable content" : verdict.reason)} />;
  }
  const note = recovered?.outcome === "partial" ? `Partial reply — ${recovered.degraded ?? "part of this reply is missing"}` : "";
  return (
    <Boundary source={source} streaming={streaming}>
      <div className="ou-block openui-root">
        {/* Root + Content, not the all-in-one Renderer: that one adds a loading spinner that injects a <style>
            element, which the CSP refuses. A program here has no queries, so nothing needs a loader. */}
        <Renderer.Root response={program} library={openuiChatLibrary} isStreaming={streaming} onAction={(e) => runAction(e?.type, e, sinks)}>
          <Renderer.Content />
        </Renderer.Root>
        {note && (
          <details className="ou-note">
            <summary>{note}</summary>
            <pre className="plain">
              <code>{source}</code>
            </pre>
          </details>
        )}
        {added && (
          <p className="label" role="status">
            Added to your message. Nothing was sent.
          </p>
        )}
      </div>
    </Boundary>
  );
}
