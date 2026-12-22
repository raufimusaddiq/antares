import { useEffect, useState } from "react";
import { Markdown } from "./Markdown";
import { AntaresMark } from "./brand/AntaresMark";
import { MessageBody } from "./MessageBody";
import { splitMedia, mediaKind } from "./mediaTags";
import { formatDay } from "./format";

interface Shared {
  title: string;
  sharedAt: string;
  turns: { role: "user" | "assistant"; text: string }[];
}

function parseShared(v: unknown): Shared | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.title !== "string" || typeof o.sharedAt !== "string" || !Array.isArray(o.turns)) return null;
  const turns = o.turns.filter(
    (t): t is Shared["turns"][number] => typeof t === "object" && t !== null && (t.role === "user" || t.role === "assistant") && typeof t.text === "string",
  );
  return { title: o.title, sharedAt: o.sharedAt, turns };
}

function SharedMediaNames({ ids }: { ids: string[] }) {
  if (ids.length === 0) return null;
  return (
    <p className="label">
      {ids.map((id) => (mediaKind(id) ? `Generated ${mediaKind(id)}` : "Generated media")).join(" · ")}
    </p>
  );
}

function SharedAnswer({ text }: { text: string }) {
  const media = splitMedia(text);
  return (
    <>
      {media.text.trim() !== "" && <MessageBody text={media.text} streaming={false} />}
      <SharedMediaNames ids={media.ids} />
    </>
  );
}

/** The address of a shared chat, /s/<token>, or null. */
export const sharedToken = (path: string): string | null => /^\/s\/([A-Za-z0-9_-]{43})$/.exec(path)?.[1] ?? null;

function SharedBrand() {
  return (
    <a className="blog-brand shared-brand" href="/">
      <AntaresMark />
      <span>Antares</span>
    </a>
  );
}

/**
 * A chat someone shared by link (#250), read without signing in: the server answers it without looking at a session,
 * and the page shows only what the link holds: the title, the date and the turns' text.
 */
export function SharedChat({ token }: { token: string }) {
  const [state, setState] = useState<Shared | "loading" | "gone" | "busy" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctl = new AbortController();
    setState("loading");
    fetch(`/api/shared/${token}`, { credentials: "same-origin", headers: { Accept: "application/json" }, signal: ctl.signal })
      .then(async (r) => (r.status === 404 ? "gone" : r.status === 429 ? "busy" : r.ok ? (parseShared(await r.json()) ?? "error") : "error"))
      .catch(() => (ctl.signal.aborted ? "loading" : "error"))
      .then((s) => !ctl.signal.aborted && setState(s));
    return () => ctl.abort();
  }, [token, attempt]);
  useEffect(() => {
    document.title = typeof state === "object" ? `${state.title || "Shared chat"} · Antares` : "Shared chat · Antares";
  }, [state]);

  if (state === "loading")
    return (
      <main className="shared" aria-busy="true">
        <SharedBrand />
        <p>Loading…</p>
      </main>
    );
  if (typeof state === "string") {
    const { head, body, retry } = {
      gone: { head: "This link does not open", body: "The person who shared it may have stopped sharing, made a new link, or deleted the chat.", retry: false },
      busy: { head: "Too many people are reading shared chats", body: "Wait a minute, then try again.", retry: true },
      error: { head: "Could not load this chat", body: "Check your connection and try again.", retry: true },
    }[state];
    return (
      <main className="shared">
        <SharedBrand />
        <h1>{head}</h1>
        <p role={state === "gone" ? undefined : "alert"}>{body}</p>
        {retry && (
          <button type="button" className="quiet" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        )}
        <p className="shared-foot label">
          <a href="/">Go to Antares</a>
        </p>
      </main>
    );
  }
  return (
    <main className="shared">
      <header className="shared-head">
        <SharedBrand />
        <span className="label">Shared conversation</span>
        <h1>{state.title || "Antares chat"}</h1>
        <p className="label">A copy made on {formatDay(state.sharedAt)}. Messages after that are not included; images and files were left out.</p>
      </header>
      {state.turns.map((t, i) => (
        <article key={i} className={`turn ${t.role}`}>
          <h2 className="who">{t.role === "user" ? "Question" : "Assistant"}</h2>
          {t.role === "user" ? <Markdown text={t.text} /> : <SharedAnswer text={t.text} />}
        </article>
      ))}
      <p className="shared-foot label">
        Shared from <a href="/">Antares</a>.
      </p>
    </main>
  );
}
