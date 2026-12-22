import { useEffect, useState } from "react";
import { listPublic } from "./blogApi";
import { formatDay } from "../format";
import type { PublicSummary } from "./types";

/**
 * The newest published post, as one whole card, as an extra on the sign-in and waiting
 * screens. It appears after the page and only when there is something to show, so it
 * never delays or blocks signing in. Empty, failed, slow or rate limited all look the
 * same: a reserved empty section while loading, then nothing once the answer arrives.
 */
export function LatestPosts() {
  const [post, setPost] = useState<PublicSummary | null>(null);
  const [state, setState] = useState<"pending" | "ready" | "failed">("pending");
  useEffect(() => {
    const ctl = new AbortController();
    void listPublic({ limit: 1 }, ctl.signal).then(
      (r) => {
        if (ctl.signal.aborted) return;
        if (!r.ok || r.value.length === 0) return setState("failed");
        setPost(r.value[0]);
        setState("ready");
      },
      () => {
        if (!ctl.signal.aborted) setState("failed");
      },
    );
    return () => ctl.abort();
  }, []);
  if (state === "pending") return <section className="edition" aria-label="From the blog" data-pending="" />;
  if (state === "failed" || !post) return null;
  return (
    <section className="edition" aria-label="From the blog">
      <a className="article" href={`/b/${post.slug}`}>
        <span className="article-copy">
          <span className="by">Latest post · {formatDay(post.publishedAt)}</span>
          <strong>{post.title}</strong>
        </span>
        <svg className="ic" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
          <path d="M5 19 19 5M6 5h13v13" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </a>
    </section>
  );
}

/** The plain link to the public index, kept for callers outside the entry header. */
export function ReadTheBlog() {
  return (
    <a className="btn read-blog" href="/b" data-icon="book">
      Read the blog
    </a>
  );
}
