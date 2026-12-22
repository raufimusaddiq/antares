import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRendererQuery } from "@openuidev/react-lang";
import { describeCode, queryReply } from "../chatApi";
import { formatDay } from "../format";
import { canonicalHttps, isTrustedAddress, replyLive, type ReplyContextValue } from "./reply";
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
 * Replaces every Query default literal with null: while a query has no live data its
 * values stay neutral (the native query manager returns its defaults until data arrives).
 * The text, links and structure of the program are untouched.
 */
export function neutralizeQueryDefaults(source: string): string {
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const isIdent = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c);
  const skipString = (at: number) => {
    const q = source[at];
    let i = at + 1;
    while (i < source.length) {
      if (source[i] === "\\") {
        i += 2;
        continue;
      }
      if (source[i] === q) return i + 1;
      i++;
    }
    return source.length;
  };
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(i);
      continue;
    }
    if (source.startsWith("Query", i) && !isIdent(source[i - 1]) && !isIdent(source[i + 5])) {
      let j = i + 5;
      while (j < source.length && /\s/.test(source[j])) j++;
      if (source[j] === "(") {
        const args: Array<{ start: number; end: number }> = [];
        let depth = 0;
        let start = j + 1;
        let k = j + 1;
        let closed = -1;
        while (k < source.length) {
          const c = source[k];
          if (c === '"' || c === "'" || c === "`") {
            k = skipString(k);
            continue;
          }
          if (c === "(" || c === "[" || c === "{") depth++;
          else if (c === ")" || c === "]" || c === "}") {
            if (depth === 0 && c === ")") {
              args.push({ start, end: k });
              closed = k;
              break;
            }
            depth--;
          } else if (c === "," && depth === 0) {
            args.push({ start, end: k });
            start = k + 1;
          }
          k++;
        }
        if (closed >= 0 && args.length >= 3) {
          const third = args[2];
          const raw = source.slice(third.start, third.end);
          if (raw.trim() !== "null") {
            const lead = raw.match(/^\s*/)?.[0] ?? "";
            const trail = raw.match(/\s*$/)?.[0] ?? "";
            edits.push({ start: third.start, end: third.end, text: `${lead}null${trail}` });
          }
        }
        i = closed >= 0 ? closed + 1 : source.length;
        continue;
      }
    }
    i++;
  }
  let out = source;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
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
  const lastOkRef = useRef(new Map<string, number>());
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
    setEntries((prev) => {
      const old = prev[key];
      const time = fetchedAt !== undefined ? fetchedAt : old?.fetchedAt;
      return {
        ...prev,
        [key]: { raw, url: key, host: hostOf(raw), state, ...(time ? { fetchedAt: time } : {}) },
      };
    });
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
      if (cached) {
        put(key, raw, "live", cached.fetchedAt);
        return cached.data;
      }
      await waitVisible();
      if (disposedRef.current) throw new Error("cancelled");
    }
    const ctl = new AbortController();
    controllersRef.current.add(ctl);
    let marked = false;
    try {
      // A refresh (including a @Run(query) button) really reloads, but not faster than once per 10 s.
      const lastOk = lastOkRef.current.get(key);
      if (cached && lastOk !== undefined) {
        const wait = 10_000 - (Date.now() - lastOk);
        if (wait > 0) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              ctl.signal.removeEventListener("abort", onAbort);
              resolve();
            }, wait);
            const onAbort = () => {
              clearTimeout(timer);
              reject(new Error("cancelled"));
            };
            ctl.signal.addEventListener("abort", onAbort, { once: true });
          });
          if (disposedRef.current) throw new Error("cancelled");
        }
      }
      put(key, raw, "loading");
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
        put(key, raw, "empty");
        throw new Error("No live data");
      }
      cacheRef.current.set(key, { data, fetchedAt: r.value.fetchedAt });
      lastOkRef.current.set(key, Date.now());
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

/** A short local time; a date too when the fetch was not today. The ISO stays in dateTime only. */
export function fetchedLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return time;
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `${formatDay(day)}, ${time}`;
}

function Fetched({ entries }: { entries: QueryEntry[] }) {
  const times = [...new Set(entries.filter((e) => e.fetchedAt).map((e) => e.fetchedAt!))];
  if (times.length === 0) return null;
  return (
    <p className="label ou-query-fetched">
      Fetched at{" "}
      {times.map((iso, i) => (
        <span key={iso}>
          {i > 0 ? ", " : ""}
          <time dateTime={iso}>{fetchedLabel(iso)}</time>
        </span>
      ))}
    </p>
  );
}

function QueryStateLine({ entry, onApprove, onRetry }: { entry: QueryEntry; onApprove: (raw: string) => void; onRetry: () => void }) {
  if (entry.state === "live") return null;
  if (entry.state === "blocked") {
    return (
      <div className="ou-query-state ou-query-gates">
        <button type="button" className="quiet" onClick={() => onApprove(entry.raw)}>
          Load data
        </button>
        <span className="ou-media-host">{entry.host}</span>
      </div>
    );
  }
  if (entry.state === "loading") {
    return (
      <div className="ou-query-state" role="status">
        <span className="ou-media-host">{entry.host}</span>
        <span>Loading live data…</span>
      </div>
    );
  }
  const stale = entry.state === "error" && entry.fetchedAt;
  const empty = entry.state === "empty";
  return (
    <div className="ou-query-state" role="status">
      <span className="ou-media-host">{entry.host}</span>
      <span>
        {stale ? "Could not refresh live data." : empty ? (entry.fetchedAt ? "Could not refresh live data." : "No live data.") : "Live data unavailable."}
      </span>
      <button type="button" className="quiet" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

/** Native Renderer slots for loading, failures, empty data and the reader-approval gate. */
export function QueryChrome({
  entries,
  onApprove,
  children,
}: {
  entries: Record<string, QueryEntry>;
  onApprove: (raw: string) => void;
  hasQueries?: boolean;
  children: ReactNode;
}) {
  const q = useRendererQuery();
  const list = Object.values(entries);
  return (
    <>
      {children}
      {list.length > 0 && (
        <div className="ou-query-states">
          {list.map((e) => (
            <QueryStateLine key={e.url} entry={e} onApprove={onApprove} onRetry={() => q.retry()} />
          ))}
        </div>
      )}
      <Fetched entries={list} />
    </>
  );
}
