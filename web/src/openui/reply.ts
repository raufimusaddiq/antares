import { createContext } from "react";

// The only thing a model-generated component can do: put text into the reader's
// composer. It never sends; the reader reviews and presses Send, so the follow-up
// is an ordinary authenticated message in the current chat (PRD §7.4). No import
// of the OpenUI runtime, so this file is in the main bundle with Chat.
export const MAX_REPLY = 4000; // a follow-up with a filled-in form fits

export type ReplyFn = (text: string) => void;

/**
 * What a rich reply may do and what it may load. The decision is made by the chat
 * (which knows the reader's own messages and the tool results it has for this
 * chat) and passed in here; shared pages and readers pass nothing at all.
 */
export type TrustedSource = Iterable<string> | ((url: string) => boolean) | null;

export interface ReplyInfo {
  reply?: ReplyFn | null;
  /** Exact addresses the reader supplied in a message or that came in a real tool result for this chat. */
  trusted?: TrustedSource;
  /** True only in the signed-in chat: shared pages and readers never load a picture or live data. */
  live?: boolean;
}

export type ReplyContextValue = ReplyFn | ReplyInfo | null;

export const ReplyContext = createContext<ReplyContextValue>(null);

export function replyCallback(v: ReplyContextValue): ReplyFn | null {
  if (!v) return null;
  return typeof v === "function" ? v : v.reply ?? null;
}

/** A provider means a chat reply; a missing provider means a shared page or blog reader. */
export function replyLive(v: ReplyContextValue): boolean {
  if (!v) return false;
  return typeof v === "function" ? true : v.live !== false;
}

/** A private, loopback, link-local or otherwise non-public literal host. */
function privateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || /\.(?:localhost|local|internal|lan|home|invalid)$/.test(h)) return true;
  if (h.includes(":")) return h === "::" || h === "::1" || /^(?:f[cd]|fe[89ab])/.test(h) || /^::ffff:(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(h);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** A canonical absolute https address outside this origin with no user name or password, or null. */
export function canonicalHttps(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (privateHost(u.hostname)) return null;
    if (typeof window !== "undefined" && u.origin === window.location.origin) return null;
    return u.href;
  } catch {
    return null;
  }
}

const TRAILING = /[.,;:!?)\]}>'"]+$/;

/** Absolute http(s) addresses written in a piece of plain text, with sentence punctuation trimmed. */
export function textAddresses(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    let raw = m[0];
    while (TRAILING.test(raw)) {
      const last = raw[raw.length - 1];
      // Keep a closing parenthesis that balances one inside the address.
      if (last === ")" && (raw.match(/\(/g)?.length ?? 0) >= (raw.match(/\)/g)?.length ?? 0)) break;
      raw = raw.replace(TRAILING, "");
    }
    try {
      const u = new URL(raw);
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      if (u.username || u.password) continue;
      if (typeof window !== "undefined" && u.origin === window.location.origin) continue;
      out.push(u.href);
    } catch {
      // not an address
    }
  }
  return out;
}

/** Finished tool result previews the client holds, never an argument, running call or failure. */
export function toolResultTexts(
  tools: readonly { state: string; summary?: string; detail?: string }[],
): string[] {
  return tools.filter((t) => t.state === "done" && typeof t.summary === "string" && t.summary !== "").map((t) => t.summary!);
}

/** Addresses a reply may load by itself: the reader's own messages and real (finished) tool results, never arguments. */
export function trustedAddresses(
  turns: readonly { role: string; text: string }[],
  toolResults: readonly string[],
): string[] {
  const out = new Set<string>();
  for (const t of turns) if (t.role === "user") for (const u of textAddresses(t.text)) out.add(u);
  for (const text of toolResults) for (const u of textAddresses(text)) out.add(u);
  return [...out];
}

export function isTrustedAddress(v: ReplyContextValue, raw: string): boolean {
  const canon = canonicalHttps(raw);
  if (!canon || !v || typeof v === "function") return false;
  const source = v.trusted;
  if (!source) return false;
  if (typeof source === "function") return source(canon);
  for (const candidate of source) {
    if (canonicalHttps(candidate) === canon) return true;
  }
  return false;
}
