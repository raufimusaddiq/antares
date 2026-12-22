// Chat export (PRD §21.8). Markdown is built in the browser from the owner's own
// history pages, one page at a time, and stops at the first refusal: if the chat
// stops being ours part-way (NOT_FOUND, sign-out) nothing partial is saved. Media
// is never fetched or embedded; a link in the text stays text.

import { describeCode, getMessages, type Turn } from "./chatApi";
import { answerMarkdown } from "./readable";

// Every page request makes the server rebuild the whole transcript, so export asks for the
// largest page the server allows (maxHistoryPage in internal/chat/history.go): ~4x fewer reads.
// PAGE x MAX_PAGES is 20000 turns: keep it equal to the transcript ceiling (maxTranscriptMsgs
// in the Go client) so an export never silently stops short of what exists.
const PAGE = 100;
const MAX_PAGES = 200;

export type Loaded = { ok: true; turns: Turn[] } | { ok: false; error: string };

/** Every turn of a chat, oldest first. */
export async function loadAllTurns(chatId: string, onProgress: (loaded: number, total: number) => void = () => {}, stop: () => boolean = () => false): Promise<Loaded> {
  let cursor = "";
  let turns: Turn[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    if (stop()) return { ok: false, error: "cancelled" }; // the chat is no longer the open one: fetch nothing more
    const r = await getMessages(chatId, cursor || undefined, PAGE);
    if (!r.ok) return { ok: false, error: describeCode(r.code) };
    turns = [...r.value.turns, ...turns];
    onProgress(turns.length, r.value.total);
    if (r.value.nextCursor === "") return { ok: true, turns };
    cursor = r.value.nextCursor;
  }
  return { ok: false, error: "This conversation is too long to export." };
}

/** Turns as readable Markdown: plain Markdown stays verbatim; rich OpenUI replies use the shared checked projection. */
export function toMarkdown(title: string, turns: Turn[], exportedAt: Date): string | Promise<string> {
  const head = `# ${title.replace(/\s+/g, " ").trim() || "Antares chat"}\n\nExported ${exportedAt.toISOString().slice(0, 10)} from Antares.\n`;
  const parts = turns.map((t) => {
    const body = t.role === "user" ? t.text.replace(/\r\n?/g, "\n") : answerMarkdown(t.text.replace(/\r\n?/g, "\n"));
    const label = t.role === "user" ? "You" : "Assistant";
    if (typeof body === "string") return `\n## ${label}\n\n${body.trim()}\n`;
    return body.then((text) => `\n## ${label}\n\n${text.trim()}\n`);
  });
  if (parts.every((p): p is string => typeof p === "string")) return head + parts.join("");
  return Promise.all(parts).then((all) => head + all.join(""));
}

export function fileName(title: string, ext: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return `${slug || "antares-chat"}.${ext}`;
}

export function saveText(name: string, text: string, type = "text/markdown") {
  saveBlob(name, new Blob([text], { type: `${type};charset=utf-8` }));
}

export function saveBlob(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
