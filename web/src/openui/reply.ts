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

// Mirrors internal/publicnet's FetchURL rules: an https address with no whitespace/control characters, no
// user or password, only port 443 (or no port), and a public literal address or a dotted public name.
// The server rejects anything else, so the client must not offer a Load button for it either.
const MAX_HTTPS = 2048;

function ipv4Public([a, b, c]: number[]): boolean {
  return !(
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function parseIPv6(host: string): number[] | null {
  let h = host.toLowerCase();
  if (h.includes("%")) return null;
  const v4 = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  if (v4) {
    const parts = v4[2].split(".").map(Number);
    if (parts.some((p) => p > 255)) return null;
    h = v4[1] + ((parts[0] << 8) | parts[1]).toString(16) + ":" + ((parts[2] << 8) | parts[3]).toString(16);
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const isHex = (s: string) => /^[0-9a-f]{1,4}$/.test(s);
  if (!head.every(isHex) || !tail.every(isHex)) return null;
  let groups: string[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  return groups.map((g) => parseInt(g, 16));
}

function ipv6Public(groups: number[]): boolean {
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return ipv4Public([groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255]);
  }
  if (groups.every((g) => g === 0)) return false;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return false;
  if ((groups[0] & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((groups[0] & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((groups[0] & 0xff00) === 0xff00) return false; // multicast ff00::/8
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) return false;
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return false;
  if (groups[0] === 0x100 && groups.slice(1, 4).every((g) => g === 0)) return false;
  if (groups[0] === 0x2001 && (groups[1] === 0 || groups[1] === 0xdb8)) return false;
  if (groups[0] === 0x2002) return false;
  return true;
}

function publicHostname(host: string): boolean {
  let h = host.toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h === "" || h === "localhost" || /\.(?:localhost|local|internal|lan|home|invalid)$/.test(h)) return false;
  if (h.includes(":")) {
    const groups = parseIPv6(h);
    return groups !== null && ipv6Public(groups);
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    return parts.every((p) => p <= 255) && ipv4Public(parts);
  }
  if (/^[\d.]+$/.test(h)) return false;
  const dot = h.lastIndexOf(".");
  if (dot < 0) return false;
  const tld = h.slice(dot + 1);
  if (tld === "" || /^\d+$/.test(tld)) return false;
  return true;
}

/** A canonical absolute https address outside this origin with no user name or password, or null. */
export function canonicalHttps(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_HTTPS) return null;
  if (raw.trim() !== raw || /[\u0000-\u001f\u007f]/.test(raw) || /%(?![0-9a-fA-F]{2})/.test(raw)) return null;
  const authority = /^https:\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (authority === undefined || authority === "" || authority.includes("@")) return null;
  let hostPart = authority;
  let port = "";
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return null;
    hostPart = authority.slice(0, end + 1);
    const rest = authority.slice(end + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      port = rest.slice(1);
    }
  } else {
    const colon = authority.indexOf(":");
    if (colon >= 0) {
      if (authority.indexOf(":", colon + 1) >= 0) return null;
      hostPart = authority.slice(0, colon);
      port = authority.slice(colon + 1);
    }
  }
  if (hostPart === "" || (port !== "" && port !== "443")) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return null;
    if (u.username !== "" || u.password !== "") return null;
    if (u.hostname === "" || !publicHostname(u.hostname)) return null;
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
