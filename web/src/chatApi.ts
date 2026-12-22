// The browser's whole view of the chat backend. It sends cookies and message
// text only: never a profile, key, route prefix or session id (the server picks
// those). Every failure comes back as a code from the fixed API vocabulary.

import { purgeUserState } from "./pwa";
import { purgeDrafts } from "./drafts";
import type { AttachmentRef } from "./MediaPreview";
import { grouped } from "./format";

/** Server default for a new chat (internal/store/chats.go creates chats with Visualize on). */
export const DEFAULT_VISUALIZE = true;

export interface ChatSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  activeRunId: string;
  /** The owner's pin: pinned chats list first. */
  pinned: boolean;
  /** Out of the main list; still readable, searchable and usable. */
  archived: boolean;
  /** A delete that did not complete: the chat still exists and the delete can be retried. */
  deleteFailed: boolean;
  /** Visualize: the assistant is told it may answer with charts, tables and cards in this chat (#153). */
  visualize: boolean;
}

export interface Turn {
  /** Position in the conversation (0 = oldest): the turn's identity across pages. */
  seq: number;
  role: "user" | "assistant";
  text: string;
  /** The server's hash of this turn; quoted back to name it (artifact links). Absent on turns not read from history. */
  ref?: string;
  /** Images the user sent with this turn (owner assets; available is false once deleted). */
  attachments?: AttachmentRef[];
  /** The tools the assistant called while writing this reply, on its last message with text. No timing or outcome: history holds neither. */
  tools?: ToolNote[];
}

export interface ToolNote {
  name: string;
  detail: string;
}

export type ApiResult<T> = { ok: true; value: T } | { ok: false; code: string; status: number; message?: string };

const CODES = [
  "UNAUTHENTICATED",
  "ACCOUNT_PENDING",
  "ACCOUNT_REJECTED",
  "ACCOUNT_SUSPENDED",
  "TENANT_NOT_READY",
  "NOT_FOUND",
  "CAPABILITY_UNAVAILABLE",
  "RATE_LIMITED",
  "BACKEND_UNAVAILABLE",
  "RUN_CONFLICT",
  "UPSTREAM_TIMEOUT",
  "INVALID_REQUEST",
  "FORBIDDEN",
  "HISTORY_CHANGED",
  "SEARCH_TIMEOUT",
  "BUDGET_REACHED",
  "SPENDING_UNKNOWN",
  "MODEL_UNAVAILABLE",
  "MODEL_TRANSPORT_UNAVAILABLE",
  "OPTION_UNSUPPORTED",
  "CATALOGUE_UNAVAILABLE",
  "CHAT_STATE",
  "STEER_REFUSED",
  "QUEUE_FULL",
  "QUEUE_EMPTY",
  "JOB_LIMIT",
  "SCHEDULE_TOO_FREQUENT",
  "JOB_REFUSED",
] as const;

/** Words shown for a code. The server's own message is never displayed. */
export function describeCode(code: string): string {
  switch (code) {
    case "UNAUTHENTICATED":
      return "You are signed out. Sign in again.";
    case "ACCOUNT_PENDING":
    case "ACCOUNT_REJECTED":
    case "ACCOUNT_SUSPENDED":
    case "TENANT_NOT_READY":
      return "Your workspace is not available right now.";
    case "NOT_FOUND":
      return "That conversation no longer exists.";
    case "CAPABILITY_UNAVAILABLE":
      return "The assistant does not support this.";
    case "RATE_LIMITED":
      return "Too many requests. Wait a moment and try again.";
    case "BACKEND_UNAVAILABLE":
      return "The assistant is unavailable. Try again shortly.";
    case "UPSTREAM_TIMEOUT":
      return "The assistant did not answer in time.";
    case "PROMPT_STALE":
      return "That question is no longer waiting for an answer.";
    case "RUN_CONFLICT":
      return "This conversation is already working on a reply.";
    case "INVALID_REQUEST":
      return "That message could not be sent.";
    case "HISTORY_CHANGED":
      return "This conversation changed while you were reading it.";
    case "SEARCH_TIMEOUT":
      return "The search took too long. Try more specific words.";
    case "BUDGET_REACHED":
      return "You have reached a limit you set (the token limit or the daily spending limit), so no new message was sent. Raise or remove it under Options to continue.";
    case "SPENDING_UNKNOWN":
      return "Your spending can't be checked right now, so your daily limit can't be applied. Try again in a moment, or remove the limit.";
    case "MODEL_UNAVAILABLE":
      return "That model or option is not available right now. Nothing was changed.";
    case "MODEL_TRANSPORT_UNAVAILABLE":
      return "The assistant has no working provider for that model right now. Nothing was changed.";
    case "OPTION_UNSUPPORTED":
      return "That setting is not supported for this model. Nothing was changed.";
    case "CATALOGUE_UNAVAILABLE":
      return "The model list could not be read. Try again shortly.";
    case "CHAT_STATE":
      return "This conversation can't be changed that way right now.";
    case "QUEUE_FULL":
      return "This conversation's queue is full. Send or remove a queued message first.";
    case "QUEUE_EMPTY":
      return "Nothing is queued in this conversation.";
    case "NETWORK":
      return "Could not reach Antares. Check your connection.";
    default:
      return "Something went wrong.";
  }
}

async function call<T>(method: string, path: string, parse: (b: unknown) => T | null, body?: unknown, headers?: Record<string, string>, signal?: AbortSignal): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch {
    return { ok: false, code: "NETWORK", status: 0 };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    // not JSON: handled below
  }
  if (!res.ok) {
    const code = codeOf(json);
    if (code === "ACCOUNT_SUSPENDED" || res.status === 401) {
      purgeUserState();
      purgeDrafts(); // the session ended mid-use: unsent text leaves the device too (#172)
    }
    const shown = code === "BUDGET_REACHED" || code === "SPENDING_UNKNOWN" ? serverMessageOf(json) : undefined;
    return { ok: false, code: code ?? "BACKEND_UNAVAILABLE", status: res.status, ...(shown ? { message: shown } : {}) };
  }
  const value = parse(json);
  // A success we cannot read is a failure, never a guessed value.
  return value === null ? { ok: false, code: "BACKEND_UNAVAILABLE", status: res.status } : { ok: true, value };
}

function serverMessageOf(json: unknown): string | undefined {
  if (typeof json !== "object" || json === null) return undefined;
  const e = (json as Record<string, unknown>).error;
  if (typeof e !== "object" || e === null) return undefined;
  const m = (e as Record<string, unknown>).message;
  return typeof m === "string" && m !== "" ? m : undefined;
}

function codeOf(json: unknown): string | null {
  if (typeof json !== "object" || json === null) return null;
  const e = (json as Record<string, unknown>).error;
  if (typeof e !== "object" || e === null) return null;
  const c = (e as Record<string, unknown>).code;
  return typeof c === "string" && (CODES as readonly string[]).includes(c) ? c : null;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

export function parseChat(v: unknown): ChatSummary | null {
  const o = obj(v);
  if (!o || !str(o.id)) return null;
  return {
    id: str(o.id),
    title: str(o.title),
    createdAt: str(o.createdAt),
    updatedAt: str(o.updatedAt),
    activeRunId: str(o.activeRunId),
    pinned: o.pinned === true,
    archived: o.archived === true,
    deleteFailed: o.deleteFailed === true,
    visualize: o.visualize === true,
  };
}

export interface HistoryPage {
  turns: Turn[];
  /** Empty when this page reaches the start of the conversation. */
  nextCursor: string;
  total: number;
}

/** Removes exactly n trailing "[image]" transport placeholders (as the server's link check does); a "[image]" the user typed stays. */
export function stripImageMarkers(text: string, n: number): string {
  let t = text;
  for (let i = 0; i < n; i++) {
    const trimmed = t.replace(/\s+$/, "");
    if (!trimmed.endsWith("[image]")) return text; // not what the server linked: keep it as received
    t = trimmed.slice(0, -"[image]".length);
  }
  return t.replace(/\s+$/, "");
}

function parseAttachments(v: unknown): AttachmentRef[] {
  if (!Array.isArray(v)) return [];
  const out: AttachmentRef[] = [];
  for (const a of v) {
    const o = obj(a);
    if (o && /^[0-9a-f]{32}$/.test(str(o.assetId)) && str(o.mediaType).startsWith("image/")) out.push({ assetId: str(o.assetId), mediaType: str(o.mediaType), available: o.available === true });
  }
  return out;
}

function parseTools(v: unknown): ToolNote[] {
  if (!Array.isArray(v)) return [];
  const out: ToolNote[] = [];
  for (const t of v) {
    const o = obj(t);
    if (o && str(o.name) !== "") out.push({ name: str(o.name), detail: str(o.detail) });
  }
  return out;
}

export interface ReplyQueryResult {
  data: unknown;
  fetchedAt: string;
}

function parseReplyQuery(v: unknown): ReplyQueryResult | null {
  const o = obj(v);
  if (!o || !Object.hasOwn(o, "data") || typeof o.fetchedAt !== "string" || o.fetchedAt === "") return null;
  return { data: o.data, fetchedAt: o.fetchedAt };
}

/** POST /api/reply-query: the only read-only tool, public_json for a literal https url. */
export function queryReply(url: string, signal?: AbortSignal) {
  return call("POST", "/api/reply-query", parseReplyQuery, { tool: "public_json", args: { url } }, undefined, signal);
}

export function parseHistory(v: unknown): HistoryPage | null {
  const o = obj(v);
  if (!o || !Array.isArray(o.messages)) return null;
  const turns: Turn[] = [];
  for (const m of o.messages) {
    const mo = obj(m);
    if (!mo || (mo.role !== "user" && mo.role !== "assistant")) continue;
    // A turn without a usable position cannot be placed: the page is refused, not guessed at.
    if (typeof mo.seq !== "number" || !Number.isInteger(mo.seq) || mo.seq < 0) return null;
    const attachments = parseAttachments(mo.attachments);
    // The history read renders each image as "[image]"; when the images are shown as thumbnails the markers go.
    const text = attachments.length > 0 ? stripImageMarkers(str(mo.text), attachments.length) : str(mo.text);
    const tools = parseTools(mo.tools);
    turns.push({ seq: mo.seq, role: mo.role, text, ref: str(mo.ref) || undefined, ...(attachments.length > 0 ? { attachments } : {}), ...(tools.length > 0 ? { tools } : {}) });
  }
  for (let i = 1; i < turns.length; i++) if (turns[i].seq <= turns[i - 1].seq) return null;
  return { turns, nextCursor: str(o.nextCursor), total: typeof o.total === "number" ? o.total : turns.length };
}

export interface ChatList {
  chats: ChatSummary[];
  nextCursor: string;
}

const q = (cursor?: string, limit?: number) => {
  const p = [cursor ? `cursor=${encodeURIComponent(cursor)}` : "", limit ? `limit=${limit}` : ""].filter(Boolean);
  return p.length ? `?${p.join("&")}` : "";
};

/** The chats in use (pinned first), or with `archived` the archive. */
export const listChats = (cursor?: string, archived = false) =>
  call("GET", `/api/chats${q(cursor)}${archived ? (cursor ? "&" : "?") + "archived=1" : ""}`, (b): ChatList | null => {
    const o = obj(b);
    if (!o || !Array.isArray(o.chats)) return null;
    return { chats: o.chats.map(parseChat).filter((c): c is ChatSummary => c !== null), nextCursor: str(o.nextCursor) };
  });

export const getChat = (chatId: string) => call("GET", `/api/chats/${encodeURIComponent(chatId)}`, parseChat);

/** Exactly one change per call, as the server requires; it answers with the chat as it now is. */
export type ChatChange = { title: string } | { pinned: boolean } | { archived: boolean } | { visualize: boolean };

export const changeChat = (chatId: string, change: ChatChange) => call("PATCH", `/api/chats/${encodeURIComponent(chatId)}`, parseChat, change);

/** Succeeds only when the server confirms the chat is gone, here and in the assistant. */
export const deleteChat = (chatId: string) =>
  call("DELETE", `/api/chats/${encodeURIComponent(chatId)}`, (b): { deleted: true } | null => (obj(b)?.deleted === true ? { deleted: true } : null));

export const createChat = () => call("POST", "/api/chats", parseChat, {});

/** The newest page, or the page before `cursor`. The page size is the server's. */
export const getMessages = (chatId: string, cursor?: string, limit?: number) =>
  call("GET", `/api/chats/${encodeURIComponent(chatId)}/messages${q(cursor, limit)}`, parseHistory);

export interface RunRef {
  runId: string;
  status: string;
}

const parseRunRef = (b: unknown): RunRef | null => {
  const o = obj(b);
  return o && str(o.runId) ? { runId: str(o.runId), status: str(o.status) } : null;
};

/** key is chosen by the caller so a retry of the same send repeats it. */
export const sendMessage = (chatId: string, input: string, key: string) =>
  call("POST", `/api/chats/${encodeURIComponent(chatId)}/messages`, parseRunRef, { input }, { "Idempotency-Key": key });

export interface CancelResult extends RunRef {
  upstreamStopped: boolean;
}

export const cancelRun = (runId: string) =>
  call("POST", `/api/runs/${encodeURIComponent(runId)}/cancel`, (b): CancelResult | null => {
    const r = parseRunRef(b);
    return r ? { ...r, upstreamStopped: obj(b)?.upstreamStopped === true } : null;
  });

/** Guidance into the caller's own running run (PRD §21.5). Success is the assistant's acceptance; STEER_REFUSED means the
 *  run had ended or the assistant declined it. Nothing is added to the transcript either way. */
export const steerRun = (runId: string, input: string) =>
  call("POST", `/api/runs/${encodeURIComponent(runId)}/steer`, (b) => (obj(b)?.accepted === true ? true : null), { input });

/** A message waiting for the conversation's current reply to end (PRD §27.4). The server's queue is the truth. */
export interface QueuedMessage {
  id: string;
  position: number;
  input: string;
  sending: boolean;
}

/** The queue in order, and why it is not sending on its own ("" when it is). */
export interface ChatQueue {
  items: QueuedMessage[];
  paused: string;
  /** The run this request's change started (resume, or a message queued just as the reply ended); null when none. */
  started: { runId: string; input: string } | null;
}

export function parseQueue(v: unknown): ChatQueue | null {
  const o = obj(v);
  if (!o || typeof o.paused !== "string") return null;
  const items = rows(o.items, (r) =>
    str(r.id) && typeof r.position === "number" && typeof r.input === "string" ? { id: str(r.id), position: r.position, input: r.input, sending: r.status === "SUBMITTING" } : null,
  );
  const st = obj(o.started);
  const started = st && str(st.runId) && typeof st.input === "string" ? { runId: str(st.runId), input: st.input } : null;
  return items ? { items, paused: o.paused, started } : null;
}

const queuePath = (chatId: string) => `/api/chats/${encodeURIComponent(chatId)}/queue`;
export const getQueue = (chatId: string) => call("GET", queuePath(chatId), parseQueue);
export const enqueueMessage = (chatId: string, input: string) => call("POST", queuePath(chatId), parseQueue, { input });
export const editQueued = (chatId: string, itemId: string, input: string) => call("PATCH", `${queuePath(chatId)}/${encodeURIComponent(itemId)}`, parseQueue, { input });
export const removeQueued = (chatId: string, itemId: string) => call("DELETE", `${queuePath(chatId)}/${encodeURIComponent(itemId)}`, parseQueue);
export const pauseQueue = (chatId: string, paused: boolean) => call("PATCH", queuePath(chatId), parseQueue, { paused });
/** Sends the head now, even from a paused queue, once the current reply has ended. */
export const sendQueuedNext = (chatId: string) => call("POST", `${queuePath(chatId)}/next`, parseRunRef);

export const getRun = (runId: string) => call("GET", `/api/runs/${encodeURIComponent(runId)}`, parseRunRef);

/** A decision the assistant is waiting for on a run (approval or question). Read from the server, never held only in the browser. */
export interface RunPrompt {
  promptId: string;
  kind: "approval" | "clarify";
  text: string;
  detail: string;
  choices: string[];
}

const parsePrompt = (v: unknown): RunPrompt | null => {
  const o = obj(v);
  if (!o || !str(o.promptId) || (o.kind !== "approval" && o.kind !== "clarify")) return null;
  const choices = Array.isArray(o.choices) ? o.choices.filter((c): c is string => typeof c === "string") : [];
  return { promptId: str(o.promptId), kind: o.kind, text: str(o.text), detail: str(o.detail), choices };
};

export const getRunPrompts = (runId: string) =>
  call("GET", `/api/runs/${encodeURIComponent(runId)}`, (b): RunPrompt[] | null => {
    const o = obj(b);
    if (!o) return null;
    if (o.prompts === undefined) return [];
    return Array.isArray(o.prompts) ? o.prompts.map(parsePrompt).filter((p): p is RunPrompt => p !== null) : null;
  });

const accepted = (b: unknown) => (obj(b)?.accepted === true ? true : null);

/** Only "once" and "deny" exist: the server refuses a standing grant. */
export const approveRun = (runId: string, promptId: string, choice: "once" | "deny") =>
  call("POST", `/api/runs/${encodeURIComponent(runId)}/approve`, accepted, { promptId, choice });

export const answerRun = (runId: string, promptId: string, answer: string) =>
  call("POST", `/api/runs/${encodeURIComponent(runId)}/clarify`, accepted, { promptId, answer });

export function newIdempotencyKey(): string {
  return `web-${crypto.randomUUID()}`;
}

export const runEventsUrl = (runId: string) => `/api/runs/${encodeURIComponent(runId)}/events`;

// ---- search (UXP-003) ------------------------------------------------------------

/** A run of snippet text. Always rendered as text; `hit` marks the matched span. */
export interface Segment {
  text: string;
  hit: boolean;
}

export interface SearchResult {
  chatId: string;
  chatTitle: string;
  kind: "title" | "message";
  /** The turn's seq for a message hit (the anchor); null for a title hit. */
  turn: number | null;
  role: "title" | "user" | "assistant";
  /** The turn's timestamp (a title hit: when the chat was created); empty when the turn has no timestamp. */
  createdAt: string;
  snippet: Segment[];
}

export interface SearchPage {
  results: SearchResult[];
  nextCursor: string;
  /** How much of the account is searchable; incomplete means results may be missing. */
  index: { complete: boolean; chats: number; pending: number; failed: number; partial: number };
}

export function parseSearch(v: unknown): SearchPage | null {
  const o = obj(v);
  const ix = obj(o?.index);
  if (!o || !ix || !Array.isArray(o.results) || typeof ix.complete !== "boolean") return null;
  const results: SearchResult[] = [];
  for (const r of o.results) {
    const ro = obj(r);
    if (!ro || !str(ro.chatId) || !Array.isArray(ro.snippet)) return null;
    if (ro.kind !== "title" && ro.kind !== "message") return null;
    if (ro.role !== "title" && ro.role !== "user" && ro.role !== "assistant") return null;
    let turn: number | null = null;
    if (ro.kind === "message") {
      // A message hit without a usable anchor cannot be opened at its turn: refused, not guessed at.
      if (typeof ro.turn !== "number" || !Number.isInteger(ro.turn) || ro.turn < 0) return null;
      turn = ro.turn;
    }
    const snippet: Segment[] = [];
    for (const sg of ro.snippet) {
      const so = obj(sg);
      if (!so || typeof so.text !== "string") return null;
      snippet.push({ text: so.text, hit: so.hit === true });
    }
    results.push({ chatId: str(ro.chatId), chatTitle: str(ro.chatTitle), kind: ro.kind, turn, role: ro.role, createdAt: str(ro.createdAt), snippet });
  }
  const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
  return { results, nextCursor: str(o.nextCursor), index: { complete: ix.complete, chats: num(ix.chats), pending: num(ix.pending), failed: num(ix.failed), partial: num(ix.partial) } };
}

export interface SearchOptions {
  /** Only this conversation ("find in this chat"). */
  chatId?: string;
  role?: "user" | "assistant";
  cursor?: string;
}

export function searchChats(text: string, o: SearchOptions = {}) {
  const p = new URLSearchParams({ q: text });
  if (o.role) p.set("role", o.role);
  if (o.cursor) p.set("cursor", o.cursor);
  const path = o.chatId ? `/api/chats/${encodeURIComponent(o.chatId)}/search` : "/api/search/chats";
  return call("GET", `${path}?${p.toString()}`, parseSearch);
}

/** Per-chat usage as the assistant backend reported it. null means it reported nothing, which is not zero. */
export interface ChatUsage {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } | null;
  finishedRuns: number;
  reportedRuns: number;
  /** Per-reply usage, oldest first; tokens null means that reply reported none. */
  turns: { runId: string; status: string; tokens: { input: number; output: number; total: number } | null }[];
  turnsTruncated: boolean;
  /** The size the provider publishes for the last model; null when unknown. Not how full it is. */
  windowTokens: number | null;
  /** How much of the window the conversation fills now. null is unknown (the assistant does not report it): never 0. */
  carriedTokens: number | null;
  /** Estimated spend today and this month against the user's money limits (#152); null when the server sent none. */
  spending: Spending | null;
  /** limit null: the user set none. used null: no finished reply reported usage (unknown, not zero). enforced: a limit is set and usage is known. */
  budget: { limit: number | null; used: number | null; enforced: boolean; reached: boolean; basis: string };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function parseTurns(v: unknown): ChatUsage["turns"] {
  if (!Array.isArray(v)) return [];
  const out: ChatUsage["turns"] = [];
  for (const raw of v) {
    const t = obj(raw);
    if (!t) continue;
    const k = obj(t.tokens);
    const input = k ? num(k.input) : null;
    const output = k ? num(k.output) : null;
    const total = k ? num(k.total) : null;
    out.push({ runId: str(t.runId), status: str(t.status), tokens: input !== null && output !== null && total !== null ? { input, output, total } : null });
  }
  return out;
}

export function parseUsage(v: unknown): ChatUsage | null {
  const o = obj(v);
  const runs = obj(o?.runs);
  const ctx = obj(o?.context);
  const b = obj(o?.budget);
  if (!o || !runs || !ctx || !b) return null;
  const limit = b.limitTokens === null ? null : num(b.limitTokens);
  const used = b.usedTokens === null ? null : num(b.usedTokens);
  if ((b.limitTokens !== null && limit === null) || (b.usedTokens !== null && used === null)) return null;
  const finished = num(runs.finished);
  const reported = num(runs.reported);
  if (finished === null || reported === null) return null;
  const t = obj(o.tokens);
  const tokens = t && num(t.input) !== null && num(t.output) !== null && num(t.total) !== null ? { input: num(t.input)!, output: num(t.output)!, cacheRead: num(t.cacheRead) ?? 0, cacheWrite: num(t.cacheWrite) ?? 0, total: num(t.total)! } : null;
  return {
    tokens,
    finishedRuns: finished,
    reportedRuns: reported,
    turns: parseTurns(o.turns),
    turnsTruncated: o.turnsTruncated === true,
    windowTokens: num(ctx.windowTokens),
    // Only an explicit REPORTED state makes a number an occupancy; anything else stays unknown.
    carriedTokens: ctx.occupancy === "REPORTED" ? num(ctx.carriedTokens) : null,
    budget: { limit, used, enforced: b.enforced === true, reached: b.reached === true, basis: str(b.basis) },
    spending: parseSpending(o.spending),
  };
}

export const getUsage = (chatId: string) => call("GET", `/api/chats/${encodeURIComponent(chatId)}/usage`, parseUsage);

const fmt = grouped;

/** The words shown for a chat's usage. Unknown is "—"; tokens, context and the budget behaviour are stated. */
export function describeUsage(u: ChatUsage): string[] {
  const lines: string[] = [];
  lines.push(u.tokens ? `Used in this chat, all replies (all time): ${fmt(u.tokens.total)} tokens (${fmt(u.tokens.input)} in, ${fmt(u.tokens.output)} out)` : "Used in this chat, all replies (all time): — (none reported)");
  lines.push(`Model context window: ${u.windowTokens !== null ? `${fmt(u.windowTokens)} tokens` : "— (unknown)"}`);
  lines.push(
    u.carriedTokens !== null
      ? `Context in use now: ${fmt(u.carriedTokens)} tokens${u.windowTokens ? ` (${Math.min(100, Math.round((u.carriedTokens / u.windowTokens) * 100))}% of the window)` : ""}`
      : "Context in use now: — (the assistant does not report it; the total above is not how full the window is)",
  );
  if (u.finishedRuns > u.reportedRuns) lines.push(`${u.finishedRuns - u.reportedRuns} finished ${u.finishedRuns - u.reportedRuns === 1 ? "reply" : "replies"} reported no usage and ${u.finishedRuns - u.reportedRuns === 1 ? "is" : "are"} not counted`);
  lines.push(...describeBudget(u));
  return lines;
}

/** The hard blocks in effect, both when both apply; empty when neither does. */
export function describeHardLimits(u: ChatUsage): string {
  const token = u.budget.reached;
  const daily = u.spending?.hardReached === true;
  if (token && daily) return "Token limit and daily spending limit reached";
  if (token) return "Token limit reached";
  if (daily) return "Daily spending limit reached";
  return "";
}

/** The one visible reason beside the composer for a hard block or a soft warning; empty when neither applies. */
export function describeLimitNotice(u: ChatUsage): string {
  const hard = describeHardLimits(u);
  if (hard) return `${hard}: new messages are refused.`;
  const warnings = u.spending?.warnings ?? [];
  if (!warnings.length) return "";
  const names = warnings.map((w) => (w === "daily" ? "daily" : w === "monthly" ? "monthly" : w));
  const first = names[0].charAt(0).toUpperCase() + names[0].slice(1);
  const which = names.length === 1 ? first : `${first} and ${names.slice(1).join(", ")}`;
  return `${which} spending warning reached. Messages still go through.`;
}

/** The usage chip beside the composer (#164): lifetime use and context occupancy at a glance. Unknown stays unknown. */
export function describeGlance(u: ChatUsage): string {
  const hard = describeHardLimits(u);
  if (hard) return hard;
  // A reached warning is shown where the reader looks, not only inside the closed usage panel (review #190).
  if (u.spending?.warnings.length) return `Spending warning: ${u.spending.warnings.join(" and ")} limit reached`;
  const used = u.tokens ? `${fmt(u.tokens.total)} tokens used, all time` : "Usage unknown";
  const ctx = u.carriedTokens !== null && u.windowTokens ? `context ${Math.min(100, Math.round((u.carriedTokens / u.windowTokens) * 100))}% full` : "context in use unknown";
  return `${used} · ${ctx}`;
}

/** Why the chip says "all time" and "context in use unknown": the two figures are not the same period or the same thing. */
export const GLANCE_TITLE =
  "Tokens are this chat's lifetime total, not a period. The assistant does not report how full the context window is, so that stays unknown.";

const BASIS = "counts input + output tokens reported across all your chats, and input includes cache reads";

/** What the budget line says. No limit is the default; an unknown usage is never printed as zero. */
export function describeBudget(u: ChatUsage): string[] {
  const { limit, used, reached } = u.budget;
  if (limit === null) return ["Token limit: none set. You can set one below; it is opt-in and counts all your chats"];
  if (used === null) return [`Token limit: ${fmt(limit)} across all your chats, but usage is unknown (nothing reported yet), so the limit is not being applied`];
  const partial = u.finishedRuns > u.reportedRuns ? "; replies that reported no usage are not counted, so the limit may be reached later than shown" : "";
  if (reached) return [`Token limit reached (${fmt(used)} of ${fmt(limit)}): this chat takes no new messages until you raise or remove the limit. It ${BASIS}`];
  return [`Token limit: ${fmt(used)} of ${fmt(limit)} across all your chats (a new chat does not reset it). It ${BASIS}. At the limit the chat stops taking new messages (a reply already running finishes)${partial}`];
}

const parseBudget = (v: unknown): { limit: number | null; min: number; max: number } | null => {
  const o = obj(v);
  if (!o) return null;
  const limit = o.limitTokens === null ? null : num(o.limitTokens);
  const min = num(o.minTokens);
  const max = num(o.maxTokens);
  if ((o.limitTokens !== null && limit === null) || min === null || max === null) return null;
  return { limit, min, max };
};

/** A user's money limits and what they spent (#152). Amounts are rupiah estimates converted from gateway USD; spent
 *  null is unknown/unavailable, never zero. Soft limits only warn; the daily hard limit refuses new messages. */
export interface Spending {
  currency: string;
  costsAvailable: boolean;
  day: { spent: number | null; unpricedRuns: number; minimum: boolean };
  month: { spent: number | null; unpricedRuns: number; minimum: boolean };
  dailySoft: number | null;
  monthlySoft: number | null;
  dailyHard: number | null;
  warnings: string[];
  hardReached: boolean;
}

const amount = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

export function parseSpending(v: unknown): Spending | null {
  const o = obj(v);
  const d = obj(o?.day);
  const m = obj(o?.month);
  if (!o || !d || !m) return null;
  const win = (w: Record<string, unknown>) => {
    const unpriced = amount(w.unpricedRuns) ?? 0;
    return { spent: amount(w.spent), unpricedRuns: unpriced, minimum: w.minimum === true || unpriced > 0 };
  };
  return {
    currency: str(o.currency) || "IDR",
    costsAvailable: o.costsAvailable !== false,
    day: win(d),
    month: win(m),
    dailySoft: amount(o.dailySoft),
    monthlySoft: amount(o.monthlySoft),
    dailyHard: amount(o.dailyHard),
    warnings: strings(o.warnings),
    hardReached: o.hardReached === true,
  };
}

const rp = (n: number) => `Rp ${fmt(Math.round(n))}`;

/** The spending lines: rupiah estimates, unknown stays unknown, a minimum says so, warnings and the hard limit said differently. */
export function describeSpending(s: Spending): string[] {
  const spent = (w: Spending["day"]) => {
    if (!s.costsAvailable) return "unavailable (costs can't be read right now)";
    if (w.spent === null) return "— (unknown)";
    const n = w.unpricedRuns;
    return `about ${rp(w.spent)}` + (n > 0 ? `; minimum (${n} ${n === 1 ? "call has" : "calls have"} no known price and ${n === 1 ? "is" : "are"} not counted)` : "");
  };
  const lines = [`Estimated spend today (UTC): ${spent(s.day)}`, `Estimated spend this month: ${spent(s.month)}`];
  if (s.dailySoft !== null) lines.push(`Daily warning at ${rp(s.dailySoft)}${s.warnings.includes("daily") ? ": reached" : ""}`);
  if (s.monthlySoft !== null) lines.push(`Monthly warning at ${rp(s.monthlySoft)}${s.warnings.includes("monthly") ? ": reached" : ""}`);
  if (s.dailyHard !== null)
    lines.push(
      s.hardReached
        ? `Daily spending limit of ${rp(s.dailyHard)} reached: until tomorrow (UTC) or until you raise or remove it. A reply already running finishes.`
        : `Daily spending limit at ${rp(s.dailyHard)}: an estimate, not a provider cap.`,
    );
  if (s.dailySoft === null && s.monthlySoft === null && s.dailyHard === null) lines.push("No spending limits set. They are optional.");
  return lines;
}

/** A whole-rupiah limit as typed: digits, optionally grouped in threes with one separator used throughout ("50000",
 * "50.000", "50,000", "50 000"). Empty is null (no limit). Anything else, including a fraction ("1.5", "1,50") or mixed
 * separators, is undefined: refused, never guessed. */
export function parseRupiah(t: string): number | null | undefined {
  const s = t.trim();
  if (s === "") return null;
  if (!/^\d+$/.test(s) && !/^\d{1,3}(?:([.,  ])\d{3})(?:\1\d{3})*$/.test(s)) return undefined;
  const n = Number(s.replace(/\D/g, ""));
  return Number.isSafeInteger(n) && n > 0 && n <= 1e12 ? n : undefined;
}

export type SpendingFields = { dailySoft: string; monthlySoft: string; dailyHard: string };

/** The form text for the server's limits: whole rupiah, empty for none. */
export function spendingFields(s: Pick<Spending, "dailySoft" | "monthlySoft" | "dailyHard">): SpendingFields {
  const show = (n: number | null) => (n === null ? "" : String(Math.round(n)));
  return { dailySoft: show(s.dailySoft), monthlySoft: show(s.monthlySoft), dailyHard: show(s.dailyHard) };
}

/** A refresh of the server's limits updates each field the user has not edited since the last refresh and keeps their
 * unsaved edits in the others. */
export function reconcileSpending(before: SpendingFields, after: SpendingFields, typed: SpendingFields): SpendingFields {
  const pick = (k: keyof SpendingFields) => (typed[k] === before[k] ? after[k] : typed[k]);
  return { dailySoft: pick("dailySoft"), monthlySoft: pick("monthlySoft"), dailyHard: pick("dailyHard") };
}

export const putSpending = (l: { dailySoft: number | null; monthlySoft: number | null; dailyHard: number | null }) =>
  call("PUT", "/api/me/spending-limits", parseSpending, l);

export const putBudget = (limitTokens: number | null) => call("PUT", "/api/me/budget", parseBudget, { limitTokens });

export const MIN_BUDGET = 10_000;
export const MAX_BUDGET = 1_000_000_000;

/** Reads the limit field: "" is no limit (null); raw digits or one consistent grouping in threes in range is that number; anything else is undefined and is never sent. */
export function parseLimitInput(text: string): number | null | undefined {
  const n = parseRupiah(text);
  if (n === undefined || n === null) return n;
  return n >= MIN_BUDGET && n <= MAX_BUDGET ? n : undefined;
}

/** One line per reply: its own tokens, or a dash when it reported none. */
export function describeTurns(u: ChatUsage): string[] {
  return u.turns.map((t, i) => `Reply ${i + 1}: ${t.tokens ? `${fmt(t.tokens.total)} tokens (${fmt(t.tokens.input)} in, ${fmt(t.tokens.output)} out)` : "— (no usage reported)"}`);
}

// ---- model picker (LLM-*) --------------------------------------------------------
// The provider account is shared by every user, so the picker carries no quota or balance: that
// is the admin-only authoritative read (docs/runbooks/kenari-usage.md).
// ---- -------------------------------

export interface ModelChoice {
  provider: string;
  model: string;
  reasoningEffort: string;
  serviceTier: string;
}

export interface ModelPrice {
  source: string;
  currency: string;
  unit: string;
  free: boolean;
  /** null = the catalogue did not publish it. */
  input: number | null;
  output: number | null;
  cacheRead: number | null;
}

export interface ModelEntry {
  id: string;
  available: boolean;
  /** The caller's own preference: hidden from this picker unless "show hidden" is on. */
  hidden: boolean;
  /** null = the catalogue did not say. Never read as false. */
  reasoning: boolean | null;
  /** Effort levels the catalogue publishes for this model that the assistant also accepts. */
  reasoningEfforts: string[];
  modalities: { input: string[]; output: string[] } | null;
  contextWindow: number | null;
  /** The provider is retiring it; it still works. */
  deprecated?: boolean;
  price: ModelPrice | null;
}

export interface ProviderEntry {
  slug: string;
  name: string;
  available: boolean;
  reason: string;
  models: ModelEntry[];
}

export interface ModelCatalog {
  /** When the model list was last read. */
  fetchedAt: string;
  /** True when that read is older than the freshness window because the latest read failed. */
  stale: boolean;
  default: { provider: string; model: string } | null;
  providers: ProviderEntry[];
  /** Controls that are not offered, with the reason (e.g. serviceTier). */
  unsupported: Record<string, string>;
}

const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function parseModels(v: unknown): ModelCatalog | null {
  const o = obj(v);
  if (!o || !Array.isArray(o.providers)) return null;
  const d = obj(o.default);
  return {
    fetchedAt: str(o.fetchedAt),
    stale: o.stale === true,
    default: d && str(d.model) ? { provider: str(d.provider), model: str(d.model) } : null,
    unsupported: Object.fromEntries(Object.entries(obj(o.unsupported) ?? {}).filter(([, r]) => typeof r === "string")) as Record<string, string>,
    providers: arr(o.providers).flatMap((p) => {
      const po = obj(p);
      if (!po || !str(po.slug)) return [];
      return [{
        slug: str(po.slug),
        name: str(po.name) || str(po.slug),
        available: po.available === true,
        reason: str(po.reason),
        models: arr(po.models).flatMap((m) => {
          const mo = obj(m);
          if (!mo || !str(mo.id)) return [];
          const pr = obj(mo.price);
          const mod = obj(mo.modalities);
          return [{
            id: str(mo.id),
            available: po.available === true && mo.available === true,
            hidden: mo.hidden === true,
            reasoning: bool(mo.reasoning),
            reasoningEfforts: strings(mo.reasoningEfforts),
            modalities: mod ? { input: strings(mod.input), output: strings(mod.output) } : null,
            contextWindow: numOrNull(mo.contextWindow),
            ...(mo.deprecated === true ? { deprecated: true } : {}),
            price: pr ? { source: str(pr.source), currency: str(pr.currency), unit: str(pr.unit), free: pr.free === true, input: numOrNull(pr.input), output: numOrNull(pr.output), cacheRead: numOrNull(pr.cacheRead) } : null,
          }];
        }),
      }];
    }),
  };
}

export const getModels = (refresh = false) => call("GET", refresh ? "/api/models?refresh=1" : "/api/models", parseModels);

export function parseModelChoice(v: unknown): ModelChoice | null {
  const o = obj(v);
  return o && str(o.model) ? { provider: str(o.provider), model: str(o.model), reasoningEffort: str(o.reasoningEffort), serviceTier: str(o.serviceTier) } : null;
}

/** The chat's saved choice, or null for the profile default. A failed read is an error, not "default". */
export const getChatModel = (chatId: string) =>
  call("GET", `/api/chats/${encodeURIComponent(chatId)}`, (b): { choice: ModelChoice | null } | null => {
    const o = obj(b);
    return o ? { choice: parseModelChoice(o.model) } : null;
  });

/** The provider is never sent: the server resolves it from the account's own profile. */
export const putChatModel = (chatId: string, body: { reset: true } | { model: string; reasoningEffort?: string }) =>
  call("PUT", `/api/chats/${encodeURIComponent(chatId)}/model`, (b): { choice: ModelChoice | null } | null => {
    const o = obj(b);
    return o ? { choice: parseModelChoice(o.model) } : null;
  }, body);

/** The caller's own hidden models (never another user's); [] reveals everything. */
export const getModelVisibility = () =>
  call("GET", "/api/me/model-visibility", (b): { hidden: string[] } | null => {
    const o = obj(b);
    return o && Array.isArray(o.hidden) ? { hidden: strings(o.hidden) } : null;
  });

export const putModelVisibility = (hidden: string[]) =>
  call("PUT", "/api/me/model-visibility", (b): { hidden: string[] } | null => {
    const o = obj(b);
    return o && Array.isArray(o.hidden) ? { hidden: strings(o.hidden) } : null;
  }, { hidden });

/** Words for a model's published price; a value the catalogue left out is "unknown", never 0. */
export function describePrice(p: ModelPrice | null): string {
  if (!p) return "Price: unknown";
  if (p.free) return "Price: free";
  const money = (v: number | null) => {
    if (v === null) return "unknown";
    return p.currency === "IDR" && p.unit === "micro_idr_per_1m_tokens" ? `Rp ${(v / 1e6).toLocaleString("id-ID")}` : `${v} ${p.currency}`;
  };
  const per = p.currency === "IDR" && p.unit === "micro_idr_per_1m_tokens" ? " per 1M tokens" : ` (${p.unit})`;
  return `Price: in ${money(p.input)}, out ${money(p.output)}, cached in ${money(p.cacheRead)}${per}`;
}

// ---- capability discovery -------------------------------------------------------
// GET /api/capabilities is read live from the assistant backend. Only the exact word
// "available" ever means available: any other value, a missing field or a row we cannot
// read is shown as unsupported, so nothing the server did not confirm is offered.

export interface CapabilityRow {
  id: string;
  label: string;
  available: boolean;
  reason: string;
}

export interface ToolsetRow {
  name: string;
  available: boolean;
  reason: string;
  tools: string[];
  /** MCP servers report how many tools they expose, not their names. */
  toolCount: number;
}

export interface AgentRuntime {
  contextWindow?: number;
  effort?: string;
  missions?: number;
  missionsWaiting?: number;
  jobs?: number;
  waiting?: number;
  inFlight?: number;
  helpers?: number;
}

export interface Inventory {
  capabilities: CapabilityRow[];
  toolsets: ToolsetRow[];
  providers: { slug: string; name: string; models: string[]; totalModels: number }[];
  skills: { name: string; description: string; category: string; enabled?: boolean; toggleable?: boolean; missing?: string[]; missingTools?: string[] }[];
  runtime?: AgentRuntime;
}

function rows<T>(v: unknown, one: (o: Record<string, unknown>) => T | null): T[] | null {
  if (!Array.isArray(v)) return null;
  const out: T[] = [];
  for (const item of v) {
    const o = obj(item);
    const r = o && one(o);
    if (!r) return null; // an unreadable row makes the answer unreadable, never a shorter list
    out.push(r);
  }
  return out;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const optNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function parseRuntime(v: unknown): AgentRuntime | undefined {
  const o = obj(v);
  if (!o) return undefined;
  const rt: AgentRuntime = {
    ...(optNum(o.contextWindow) !== undefined ? { contextWindow: optNum(o.contextWindow) } : {}),
    ...(str(o.effort) ? { effort: str(o.effort) } : {}),
    ...(optNum(o.missions) !== undefined ? { missions: optNum(o.missions) } : {}),
    ...(optNum(o.missionsWaiting) !== undefined ? { missionsWaiting: optNum(o.missionsWaiting) } : {}),
    ...(optNum(o.jobs) !== undefined ? { jobs: optNum(o.jobs) } : {}),
    ...(optNum(o.waiting) !== undefined ? { waiting: optNum(o.waiting) } : {}),
    ...(optNum(o.inFlight) !== undefined ? { inFlight: optNum(o.inFlight) } : {}),
    ...(optNum(o.helpers) !== undefined ? { helpers: optNum(o.helpers) } : {}),
  };
  return Object.keys(rt).length > 0 ? rt : undefined;
}

export function parseInventory(v: unknown): Inventory | null {
  const o = obj(v);
  if (!o) return null;
  const capabilities = rows(o.capabilities, (r) => (str(r.id) ? { id: str(r.id), label: str(r.label) || str(r.id), available: r.status === "available", reason: str(r.reason) } : null));
  const toolsets = rows(o.toolsets, (r) => (str(r.name) ? { name: str(r.name), available: r.status === "available", reason: str(r.reason), tools: strings(r.tools), toolCount: typeof r.toolCount === "number" && r.toolCount > 0 ? Math.floor(r.toolCount) : 0 } : null));
  const providers = rows(o.providers, (r) => (str(r.slug) ? { slug: str(r.slug), name: str(r.name) || str(r.slug), models: strings(r.models), totalModels: typeof r.totalModels === "number" ? r.totalModels : 0 } : null));
  const skills = rows(o.skills, (r) => {
    if (!str(r.name)) return null;
    const missing = strings(r.missing);
    const missingTools = strings(r.missingTools);
    return {
      name: str(r.name),
      description: str(r.description),
      category: str(r.category),
      ...(typeof r.enabled === "boolean" ? { enabled: r.enabled } : {}),
      ...(r.toggleable === true ? { toggleable: true } : {}),
      ...(missing.length > 0 ? { missing } : {}),
      ...(missingTools.length > 0 ? { missingTools } : {}),
    };
  });
  const runtime = parseRuntime(o.runtime);
  return capabilities && toolsets && providers && skills ? { capabilities, toolsets, providers, skills, ...(runtime ? { runtime } : {}) } : null;
}

export const getCapabilities = (signal?: AbortSignal) => call("GET", "/api/capabilities", parseInventory, undefined, undefined, signal);

/** True only when the server reported this capability as available. Unknown ids are not offered. */
export const offers = (inv: Inventory | null, id: string): boolean => inv?.capabilities.find((c) => c.id === id)?.available === true;

/** The user's own additional instructions (#111). */
export interface Personality {
  text: string;
  max: number;
}

export function parsePersonality(v: unknown): Personality | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  return typeof o.text === "string" && typeof o.max === "number" ? { text: o.text, max: o.max } : null;
}

export const getPersonality = () => call("GET", "/api/me/personality", parsePersonality);
export const putPersonality = (text: string) => call("PUT", "/api/me/personality", parsePersonality, { text });
export interface MemoryEpisode {
  id: string;
  date: string;
  summary: string;
  status?: string;
}

/** What the assistant remembers in the caller's own workspace (#248): about the user, its own notes, and recent episodes. */
export interface Memory {
  user: string[];
  memory: string[];
  /** Lists whose file could be read only in part. */
  partial: string[];
  raw?: string;
  episodes?: MemoryEpisode[];
  editable?: boolean;
}

export function parseMemory(v: unknown): Memory | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const list = (x: unknown) => (Array.isArray(x) && x.every((e) => typeof e === "string") ? (x as string[]) : null);
  const user = list(o.user);
  const memory = list(o.memory);
  const partial = list(o.partial) ?? [];
  if (!user || !memory) return null;
  const episodes: MemoryEpisode[] | undefined = Array.isArray(o.episodes)
    ? o.episodes
        .map((item) => {
          const eo = obj(item);
          return eo && str(eo.id) ? { id: str(eo.id), date: str(eo.date), summary: str(eo.summary), ...(str(eo.status) ? { status: str(eo.status) } : {}) } : null;
        })
        .filter((e): e is MemoryEpisode => e !== null)
    : undefined;
  return {
    user,
    memory,
    partial,
    ...(typeof o.raw === "string" ? { raw: o.raw } : {}),
    ...(episodes !== undefined ? { episodes } : {}),
    ...(o.editable === true ? { editable: true } : {}),
  };
}

export const getMemory = () => call("GET", "/api/me/memory", parseMemory);
export const putMemory = (content: string) => call("PUT", "/api/me/memory", parseMemory, { content });
export const deleteMemoryEpisode = (episodeId: string) =>
  call("DELETE", `/api/me/memory/episodes/${encodeURIComponent(episodeId)}`, (b) => (obj(b)?.deleted === true ? true : null));
export const toggleSkill = (name: string, enabled: boolean) =>
  call("POST", `/api/me/skills/${encodeURIComponent(name)}`, (b) => {
    const o = obj(b);
    return o && str(o.name) && typeof o.enabled === "boolean" ? { name: str(o.name), enabled: o.enabled } : null;
  }, { enabled });

// ---- knowledge base (per-user collections & documents) -------------------------------------------------------------

export interface KnowledgeCollection {
  id: string;
  name: string;
  description: string;
  documents: number;
  sections: number;
}

export interface KnowledgeDocument {
  path: string;
  title: string;
  status: string;
  bytes: number;
  note: string;
}

export interface KnowledgeHit {
  collection: string;
  collectionName: string;
  path: string;
  trail: string;
  text: string;
}

const parseCollection = (v: unknown): KnowledgeCollection | null => {
  const o = obj(v);
  if (!o || !str(o.id) || !str(o.name)) return null;
  return {
    id: str(o.id),
    name: str(o.name),
    description: str(o.description),
    documents: typeof o.documents === "number" ? o.documents : 0,
    sections: typeof o.sections === "number" ? o.sections : 0,
  };
};

export const listKnowledge = () =>
  call("GET", "/api/me/knowledge", (b) => {
    const o = obj(b);
    if (!o || !Array.isArray(o.collections)) return null;
    const cols = rows(o.collections, (r) => parseCollection(r));
    return cols ? { collections: cols } : null;
  });

export const createKnowledge = (name: string, description: string) => call("POST", "/api/me/knowledge", parseCollection, { name, description });
export const deleteKnowledge = (id: string) => call("DELETE", `/api/me/knowledge/${encodeURIComponent(id)}`, (b) => (obj(b)?.deleted === true ? true : null));

export const listKnowledgeDocs = (collectionId: string) =>
  call("GET", `/api/me/knowledge/${encodeURIComponent(collectionId)}/documents`, (b) => {
    const o = obj(b);
    if (!o || !Array.isArray(o.documents)) return null;
    const docs = rows(o.documents, (r) =>
      str(r.path)
        ? { path: str(r.path), title: str(r.title), status: str(r.status), bytes: typeof r.bytes === "number" ? r.bytes : 0, note: str(r.note) }
        : null,
    );
    return docs ? { documents: docs } : null;
  });

export const addKnowledgeText = (collectionId: string, name: string, text: string) =>
  call("POST", `/api/me/knowledge/${encodeURIComponent(collectionId)}/documents`, (b) => (obj(b) ? true : null), { name, text });

export async function addKnowledgeFile(collectionId: string, file: File): Promise<{ ok: true; value: boolean } | { ok: false; code: string }> {
  const form = new FormData();
  form.append("file", file);
  let res: Response;
  try {
    res = await fetch(`/api/me/knowledge/${encodeURIComponent(collectionId)}/documents`, { method: "POST", body: form });
  } catch {
    return { ok: false, code: "NETWORK" };
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) return { ok: false, code: str(obj(obj(body)?.error)?.code) || "ERROR" };
  return { ok: true, value: true };
}

export const deleteKnowledgeDoc = (collectionId: string, path: string) =>
  call("DELETE", `/api/me/knowledge/${encodeURIComponent(collectionId)}/documents?path=${encodeURIComponent(path)}`, (b) => (obj(b)?.deleted === true ? true : null));

export const searchKnowledge = (query: string, collectionId?: string) => {
  const p = new URLSearchParams({ q: query });
  if (collectionId) p.set("collection", collectionId);
  return call("GET", `/api/me/knowledge/search?${p.toString()}`, (b) => {
    const o = obj(b);
    if (!o || !Array.isArray(o.hits)) return null;
    const hits = rows(o.hits, (r) => (str(r.text) ? { collection: str(r.collection), collectionName: str(r.collectionName), path: str(r.path), trail: str(r.trail), text: str(r.text) } : null));
    return hits ? { hits } : null;
  });
};

// ---- chat notes (per-conversation scratchpad & plan) ---------------------------------------------------------------

export interface ChatNotes {
  text: string;
  tasks: { text: string; done: boolean }[];
  plan: string;
}

const parseChatNotes = (v: unknown): ChatNotes | null => {
  const o = obj(v);
  if (!o) return null;
  const tasks = Array.isArray(o.tasks)
    ? o.tasks
        .map((t) => {
          const to = obj(t);
          return to && str(to.text) ? { text: str(to.text), done: to.done === true } : null;
        })
        .filter((t): t is { text: string; done: boolean } => t !== null)
    : [];
  return { text: str(o.text), tasks, plan: str(o.plan) };
};

export const getChatNotes = (chatId: string) => call("GET", `/api/chats/${encodeURIComponent(chatId)}/notes`, parseChatNotes);
export const putChatNotes = (chatId: string, text: string) => call("PUT", `/api/chats/${encodeURIComponent(chatId)}/notes`, parseChatNotes, { text });
/** One gateway group of the usage dashboard (#151); estimate is rupiah, null when costs are unavailable. */
export interface UsageTotals {
  runs: number;
  calls?: number;
  unreported: number;
  unpriced: number;
  input: number;
  output: number;
  cacheRead: number;
  estimate: number | null;
  minimum?: boolean;
}
export interface UsageByChat {
  chatId: string;
  title: string;
  deleted: boolean;
  runs: number;
  unreported: number;
  input: number;
  output: number;
  cacheRead: number;
}
export interface UsageRange {
  days: number;
  since: string;
  currency: string;
  costsAvailable: boolean;
  costSince?: string;
  total: UsageTotals;
  byModel: (UsageTotals & { model: string })[];
  byChat: UsageByChat[];
  byDay: (UsageTotals & { day: string })[];
}

const reqNum = (o: Record<string, unknown>, k: string): number | null => (typeof o[k] === "number" && Number.isFinite(o[k]) ? (o[k] as number) : null);

function totals(v: unknown): UsageTotals | null {
  const o = obj(v);
  if (!o) return null;
  const runs = reqNum(o, "runs");
  const input = reqNum(o, "input");
  const output = reqNum(o, "output");
  const cacheRead = reqNum(o, "cacheRead");
  if (runs === null || input === null || output === null || cacheRead === null) return null;
  const e = o.estimate;
  if (e !== undefined && e !== null && typeof e !== "number") return null;
  const calls = o.calls === undefined ? undefined : reqNum(o, "calls");
  if (o.calls !== undefined && calls === null) return null;
  const unpriced = o.unpriced === undefined ? 0 : reqNum(o, "unpriced");
  const unreported = o.unreported === undefined ? 0 : reqNum(o, "unreported");
  if (unpriced === null || unreported === null) return null;
  return { runs, ...(calls !== undefined ? { calls: calls ?? undefined } : {}), unreported, unpriced, input, output, cacheRead, estimate: typeof e === "number" ? e : null, minimum: o.minimum === true || unpriced > 0 };
}

export function parseUsageRange(v: unknown): UsageRange | null {
  const o = obj(v);
  if (!o || !Array.isArray(o.byModel) || !Array.isArray(o.byChat) || !Array.isArray(o.byDay)) return null;
  const total = totals(o.total);
  const byModel = o.byModel.map((r) => { const o2 = obj(r); const t = totals(r); return o2 && t && typeof o2.model === "string" ? { ...t, model: o2.model } : null; });
  const byChat = o.byChat.map((r) => {
    const c = obj(r);
    if (!c || typeof c.chatId !== "string" || typeof c.title !== "string" || typeof c.deleted !== "boolean") return null;
    const runs = reqNum(c, "runs"), input = reqNum(c, "input"), output = reqNum(c, "output"), cacheRead = reqNum(c, "cacheRead");
    const unreported = c.unreported === undefined ? 0 : reqNum(c, "unreported");
    if (runs === null || input === null || output === null || cacheRead === null || unreported === null) return null;
    return { chatId: c.chatId, title: c.title, deleted: c.deleted, runs, unreported, input, output, cacheRead };
  });
  const byDay = o.byDay.map((r) => { const o2 = obj(r); const t = totals(r); return o2 && t && typeof o2.day === "string" ? { ...t, day: o2.day } : null; });
  if (!total || byModel.some((x) => x === null) || byChat.some((x) => x === null) || byDay.some((x) => x === null)) return null;
  if (reqNum(o, "days") === null || typeof o.since !== "string" || typeof o.currency !== "string" || typeof o.costsAvailable !== "boolean") return null;
  if (o.costSince !== undefined && o.costSince !== null && typeof o.costSince !== "string") return null;
  return { days: o.days as number, since: o.since, currency: o.currency, costsAvailable: o.costsAvailable, costSince: typeof o.costSince === "string" && o.costSince ? o.costSince : undefined, total, byModel: byModel as UsageRange["byModel"], byChat: byChat as UsageRange["byChat"], byDay: byDay as UsageRange["byDay"] };
}

export const getUsageRange = (days: 7 | 30 | 90) => call("GET", `/api/me/usage?days=${days}`, parseUsageRange);
/** A scheduled task (#105), as the server shows it: no model, delivery target or workspace detail. */
export interface Job {
  id: string;
  name: string;
  prompt: string;
  schedule: string;
  state: string;
  paused: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: string | null;
}

const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function parseJob(v: unknown): Job | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  const id = strOrNull(o.id);
  if (!id || typeof o.paused !== "boolean") return null;
  return { id, name: str(o.name), prompt: str(o.prompt), schedule: str(o.schedule), state: str(o.state), paused: o.paused, nextRunAt: strOrNull(o.nextRunAt), lastRunAt: strOrNull(o.lastRunAt), lastStatus: strOrNull(o.lastStatus) };
}

export function parseJobs(v: unknown): { jobs: Job[]; max: number } | null {
  if (typeof v !== "object" || v === null || !Array.isArray((v as { jobs?: unknown }).jobs)) return null;
  const jobs = ((v as { jobs: unknown[] }).jobs).map(parseJob);
  if (jobs.some((j) => j === null)) return null;
  const max = (v as { max?: unknown }).max;
  return { jobs: jobs as Job[], max: typeof max === "number" ? max : 10 };
}

export interface JobRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  result: string;
}

export const listJobs = () => call("GET", "/api/jobs", parseJobs);
export const createJob = (j: { name: string; schedule: string; prompt: string }) => call("POST", "/api/jobs", parseJob, j);
export const jobAction = (id: string, action: "pause" | "resume" | "run") => call("POST", `/api/jobs/${encodeURIComponent(id)}/${action}`, parseJob, {});
export const deleteJob = (id: string) => call("DELETE", `/api/jobs/${encodeURIComponent(id)}`, () => true);
export const listJobRuns = (id: string) =>
  call("GET", `/api/jobs/${encodeURIComponent(id)}/runs`, (b) => {
    const o = obj(b);
    if (!o || !Array.isArray(o.runs)) return null;
    const runs = rows(o.runs, (r) =>
      str(r.id) ? { id: str(r.id), startedAt: str(r.startedAt), finishedAt: strOrNull(r.finishedAt), status: str(r.status), result: str(r.result) } : null,
    );
    return runs ? { runs } : null;
  });

/** Words for a scheduled-task failure; anything else is describeCode's. */
export function describeJobCode(code: string): string {
  switch (code) {
    case "JOB_LIMIT":
      return "You have the maximum of 10 scheduled tasks. Delete one first.";
    case "SCHEDULE_TOO_FREQUENT":
      return "A task can run at most once an hour, for example \"every 2h\", \"0 9 * * *\" (09:00 UTC daily) or a single date and time.";
    case "JOB_REFUSED":
      return "The assistant did not accept this task. Check the schedule and the instructions.";
    case "NOT_FOUND":
      return "That task no longer exists.";
    case "CAPABILITY_UNAVAILABLE":
      return "Scheduled tasks are not available on this assistant.";
    case "INVALID_REQUEST":
      return "A task needs a name, a schedule and instructions.";
    default:
      return describeCode(code);
  }
}

// ---- the shared plan quota (GET /api/quota) ------------------------------------------------------------------------

/** The share of each quota window used on the one plan every account shares; no amounts (QuotaBar.tsx). */
export interface SharedQuota {
  state: "OK" | "NOT_CONFIGURED" | "UNAVAILABLE" | "NONE";
  plan: string;
  windows: { key: string; usedFrac: number; resetsAt: string }[];
}

export function parseSharedQuota(v: unknown): SharedQuota | null {
  const o = obj(v);
  const state = o && str(o.state);
  if (!o || (state !== "OK" && state !== "NOT_CONFIGURED" && state !== "UNAVAILABLE" && state !== "NONE")) return null;
  const windows: SharedQuota["windows"] = [];
  for (const w of Array.isArray(o.windows) ? o.windows : []) {
    const wo = obj(w);
    const f = wo ? num(wo.usedFrac) : null;
    if (!wo || f === null || !str(wo.key)) return null;
    windows.push({ key: str(wo.key), usedFrac: f, resetsAt: str(wo.resetsAt) });
  }
  return { state, plan: str(o.plan), windows };
}

export const getQuota = (signal?: AbortSignal) => call("GET", "/api/quota", parseSharedQuota, undefined, undefined, signal);

/** The owner's link to one chat (#250). The address is known only when it is made: the server keeps a hash. */
export interface ShareStatus {
  shared: boolean;
  createdAt: string;
  turns: number;
}
export interface NewShare {
  token: string;
  createdAt: string;
  turns: number;
}
function parseShareStatus(v: unknown): ShareStatus | null {
  const o = obj(v);
  return o && typeof o.shared === "boolean" ? { shared: o.shared, createdAt: str(o.createdAt), turns: typeof o.turns === "number" ? o.turns : 0 } : null;
}
function parseNewShare(v: unknown): NewShare | null {
  const o = obj(v);
  return o && /^[A-Za-z0-9_-]{43}$/.test(str(o.token)) ? { token: str(o.token), createdAt: str(o.createdAt), turns: typeof o.turns === "number" ? o.turns : 0 } : null;
}
export const getShare = (chatId: string) => call("GET", `/api/chats/${encodeURIComponent(chatId)}/share`, parseShareStatus);
export const createShare = (chatId: string) => call("POST", `/api/chats/${encodeURIComponent(chatId)}/share`, parseNewShare);
export const stopShare = (chatId: string) => call("DELETE", `/api/chats/${encodeURIComponent(chatId)}/share`, () => true);
/** A short summary of one answer for its picture (#261), written by a small model; the turn is named by seq and ref. */
export const summarizeTurn = (chatId: string, seq: number, ref: string, signal?: AbortSignal) =>
  call(
    "POST",
    `/api/chats/${encodeURIComponent(chatId)}/messages/${seq}/summary?ref=${encodeURIComponent(ref)}`,
    (v) => str(obj(v)?.summary) || null,
    undefined,
    undefined,
    signal,
  );
export const shareUrl = (token: string) => `${window.location.origin}/s/${token}`;
