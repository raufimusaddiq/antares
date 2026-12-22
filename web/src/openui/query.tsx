import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useRendererQuery } from "@openuidev/react-lang";
import { describeCode, queryReply } from "../chatApi";
import { canonicalHttps, isTrustedAddress, replyLive, ReplyContext, type ReplyContextValue } from "./reply";
import { sanitizeQueryData } from "./validate";

export type QueryStateName = "blocked" | "loading" | "live" | "empty" | "error";

export interface QueryEntry {
  raw: string;
  url: string;
  host: string;
  state: QueryStateName;
  fetchedAt?: string;
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
}

function hidden(): boolean {
  return typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden");
}

function isEmptyData(data: unknown): boolean {
  if (data === null || data === undefined || data === "") return true;
  if (Array.isArray(data)) return data.length === 0;
  if (typeof data === "object") return Object.keys(data as Record<string, unknown>).length === 0;
  return false;
}

export interface QueryTransport {
  provider: { public_json: (args: unknown) => Promise<unknown> };
  entries: Record<string, QueryEntry>;
  approve: (raw: string) => void;
}

/**
 * The only transport Query() gets: POST /api/reply-query through the same-origin API helper. It never fetches
 * an address the reader has not supplied or received in a finished tool result until the reader taps Load data.
 */
export function useQueryTransport(reply: ReplyContextValue): QueryTransport {
  const live = replyLive(reply);
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const liveRef = useRef(live);
  liveRef.current = live;
  const [entries, setEntries] = useState<Record<string, QueryEntry>>({});
  const disposedRef = useRef(false);
  const approvedRef = useRef(new Set<string>());
  const pendingRef = useRef(new Map<string, Array<{ resolve: () => void; reject: (e: Error) => void }>>());
  const controllersRef = useRef(new Set<AbortController>());
  const cacheRef = useRef(new Map<string, { data: unknown; fetchedAt: string }>());
  const visibilityRef = useRef(new Set<() => void>());

  useEffect(
    () => () => {
      disposedRef.current = true;
      for (const c of controllersRef.current) c.abort();
      controllersRef.current.clear();
      for (const list of pendingRef.current.values()) for (const p of list) p.reject(new Error("cancelled"));
      pendingRef.current.clear();
      for (const cancel of visibilityRef.current) cancel();
      visibilityRef.current.clear();
    },
    [],
  );

  const put = (key: string, raw: string, state: QueryStateName, fetchedAt?: string) => {
    if (disposedRef.current) return;
    setEntries((prev) => ({ ...prev, [key]: { raw, url: key, host: hostOf(raw), state, ...(fetchedAt ? { fetchedAt } : {}) } }));
  };

  const waitVisible = () =>
    new Promise<void>((resolve, reject) => {
      if (!hidden()) return resolve();
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        document.removeEventListener("visibilitychange", onChange);
        visibilityRef.current.delete(cancel);
      };
      const onChange = () => {
        if (!hidden()) {
          finish();
          resolve();
        }
      };
      const cancel = () => {
        finish();
        reject(new Error("cancelled"));
      };
      visibilityRef.current.add(cancel);
      document.addEventListener("visibilitychange", onChange);
      onChange();
    });

  const approve = (raw: string) => {
    const key = canonicalHttps(raw);
    if (!key) return;
    approvedRef.current.add(key);
    const waiting = pendingRef.current.get(key);
    if (!waiting) return;
    pendingRef.current.delete(key);
    put(key, raw, "loading");
    for (const p of waiting) p.resolve();
  };

  const fetchData = async (key: string, raw: string): Promise<unknown> => {
    const cached = cacheRef.current.get(key);
    if (hidden()) {
      if (cached) return cached.data;
      await waitVisible();
      if (disposedRef.current) throw new Error("cancelled");
    }
    put(key, raw, "loading");
    const ctl = new AbortController();
    controllersRef.current.add(ctl);
    let marked = false;
    try {
      const r = await queryReply(raw, ctl.signal);
      if (disposedRef.current) throw new Error("cancelled");
      if (!r.ok) {
        marked = true;
        put(key, raw, "error");
        throw new Error(describeCode(r.code));
      }
      let data: unknown;
      try {
        data = sanitizeQueryData(r.value.data);
      } catch (err) {
        marked = true;
        put(key, raw, "error");
        throw err;
      }
      if (isEmptyData(data)) {
        marked = true;
        put(key, raw, "empty", r.value.fetchedAt);
        throw new Error("No live data");
      }
      cacheRef.current.set(key, { data, fetchedAt: r.value.fetchedAt });
      put(key, raw, "live", r.value.fetchedAt);
      return data;
    } catch (err) {
      if (!marked && !disposedRef.current && !ctl.signal.aborted) put(key, raw, "error");
      throw err;
    } finally {
      controllersRef.current.delete(ctl);
    }
  };

  const provider = {
    public_json: async (args: unknown): Promise<unknown> => {
      if (!liveRef.current) throw new Error("Live data is unavailable");
      const a = args as Record<string, unknown> | null;
      const keys = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a) : [];
      if (!a || keys.length !== 1 || keys[0] !== "url" || typeof a.url !== "string") throw new Error("Query refused");
      const raw = a.url;
      const key = canonicalHttps(raw);
      if (!key) throw new Error("Query refused");
      if (!approvedRef.current.has(key) && !isTrustedAddress(replyRef.current, raw)) {
        put(key, raw, "blocked");
        await new Promise<void>((resolve, reject) => {
          const list = pendingRef.current.get(key) ?? [];
          list.push({ resolve, reject });
          pendingRef.current.set(key, list);
        });
        if (disposedRef.current) throw new Error("cancelled");
      }
      return fetchData(key, raw);
    },
  };

  return { provider, entries, approve };
}

function Fetched({ entries }: { entries: QueryEntry[] }) {
  const times = [...new Set(entries.filter((e) => e.state === "live" && e.fetchedAt).map((e) => e.fetchedAt!))];
  if (times.length === 0) return null;
  return (
    <p className="label ou-query-fetched">
      Fetched at{" "}
      {times.map((iso, i) => (
        <span key={iso}>
          {i > 0 ? ", " : ""}
          <time dateTime={iso}>{iso}</time>
        </span>
      ))}
    </p>
  );
}

/** Native Renderer slots for loading, failures, empty data and the reader-approval gate. */
export function QueryChrome({
  entries,
  onApprove,
  hasQueries = false,
  children,
}: {
  entries: Record<string, QueryEntry>;
  onApprove: (raw: string) => void;
  hasQueries?: boolean;
  children: ReactNode;
}) {
  const q = useRendererQuery();
  const list = Object.values(entries);
  const blocked = list.filter((e) => e.state === "blocked");
  const loading = q.isLoading || list.some((e) => e.state === "loading") || (hasQueries && list.length === 0);
  const failed = q.errors.length > 0 || list.some((e) => e.state === "error" || e.state === "empty");
  if (failed) {
    const empty = list.some((e) => e.state === "empty");
    return (
      <div className="ou-query-state" role="status">
        <span className="label">{empty ? "No live data." : "Live data unavailable."}</span>{" "}
        <button type="button" className="quiet" disabled={q.isLoading} onClick={() => q.retry()}>
          Retry
        </button>
      </div>
    );
  }
  if (blocked.length > 0) {
    return (
      <div className="ou-query-state ou-query-gates">
        {blocked.map((e) => (
          <div key={e.url} className="ou-media-frame ou-media-gate" data-reserve="inline">
            <span className="ou-media-gate-row">
              <button type="button" className="quiet" onClick={() => onApprove(e.raw)}>
                Load data
              </button>
              <span className="ou-media-host">{e.host}</span>
            </span>
          </div>
        ))}
      </div>
    );
  }
  if (loading) {
    return (
      <div className="ou-query-state" role="status">
        <span className="label">Loading live data…</span>
      </div>
    );
  }
  return (
    <>
      {children}
      <Fetched entries={list} />
    </>
  );
}

/** Public hook for blocks that need to know whether this reply is in an interactive chat. */
export function useReplyLive(): boolean {
  return replyLive(useContext(ReplyContext));
}
