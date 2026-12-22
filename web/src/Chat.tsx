import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import {
  cancelRun,
  changeChat,
  createChat,
  deleteChat,
  describeCode,
  describeTurns,
  describeUsage,
  describeSpending,
  describeHardLimits,
  describeLimitNotice,
  reconcileSpending,
  parseRupiah,
  spendingFields,
  putSpending,
  type Spending,
  describeGlance,
  GLANCE_TITLE,
  parseLimitInput,
  MIN_BUDGET,
  MAX_BUDGET,
  getChat,
  getMessages,
  getRun,
  getCapabilities,
  getUsage,
  putBudget,
  listChats,
  DEFAULT_VISUALIZE,
  newIdempotencyKey,
  putChatModel,
  runEventsUrl,
  sendMessage,
  steerRun,
  summarizeTurn,
  enqueueMessage,
  type ChatQueue,
  type ChatSummary,
  type ChatUsage,
  type Inventory,
  type ModelChoice,
  offers,
  type SearchResult,
  type Turn,
  type ToolNote,
} from "./chatApi";
import { ModelPicker } from "./ModelPicker";
import { mergeNewest, prependOlder, reachOf } from "./history";
import { SearchPanel } from "./Search";
import { ChatList, type ChatActions } from "./ChatList";
import { MessageBody } from "./MessageBody";
import { Markdown } from "./Markdown";
import { MAX_REPLY, ReplyContext, toolResultTexts, trustedAddresses } from "./openui/reply";
import { answerMarkdown } from "./readable";
import { splitSegments } from "./openui/segments";
import { Artifacts } from "./Artifacts";
import { ChatNotesPanel } from "./ChatNotes";
import { ExportChat } from "./ExportChat";
import { ShareChat, ShareImageDialog } from "./ShareChat";
import { SettingsDialog, SETTINGS_TABS, type SettingsTab } from "./SettingsDialog";
import { useDrawerFocus, restoreDialogFocus, isVisible } from "./focus";
import { OpenChatVisualize } from "./VisualizeToggle";
import { fenceSelection, inFence, indentInFence, toggleList, wrapSelection, type Edit } from "./composerEdit";
import { ImageStrip, useImageAttachments, type Attachment } from "./ImageAttachments";
import { GeneratedMedia, SentImage } from "./MediaPreview";
import { describeImageReason, describeImageSend, getImageInput, imageFilesFrom, sendMessageWithImages, IMAGE_TYPES, type ImageInput } from "./mediaApi";
import { splitMedia } from "./mediaTags";
import { planRetry } from "./retry";
import { VirtualList } from "./VirtualList";
import { EVENT_NAMES, describeFolded, describeTool, isTerminal, newRun, parseEvent, reduce, runNotice, runStatus, type LiveRun, type RunEvent } from "./runState";
import { RunStatus } from "./RunStatus";
import { AntaresMark } from "./brand/AntaresMark";
import { AntaresSky } from "./brand/AntaresSky";
import { Recorder } from "./Recorder";
import { watchKeyboard } from "./keyboard";
import { Dictation } from "./Dictation";
import type { AttachmentRef } from "./MediaPreview";
import { RunPrompts } from "./RunPrompts";
import { QueuePanel } from "./QueuePanel";
import { forgetChatDrafts, loadDraft, matchTemplates, mergeTemplates, saveDraft, type Template } from "./drafts";
import { DraftNotice, sharedTextApplied, takeSharedText, useDraftSync, NO_HOLD, type SendHold } from "./DraftSync";
import { listOwnTemplates, type OwnTemplate } from "./draftApi";
import { Templates } from "./Templates";
import { grouped, rupiah } from "./format";
import { Meter, NEARLY_SPENT, SharedQuotaMeter, useSharedQuota } from "./QuotaBar";
import { chatIdFromPath, chatPath } from "./push";

const MAX_INPUT = 32_000;
const RECONNECT_TRIES = 5;
/** Waits between reads of a chat whose reply ended before its automatic title: at 4, 10 and 22 seconds, past the
 * server's 20-second title budget (internal/chat/title.go). */
const TITLE_RECHECKS = [4000, 6000, 12000] as const;

/** The Settings section an address names (?settings=usage), or null. */
const settingsFromSearch = (search: string): SettingsTab | null => {
  const v = new URLSearchParams(search).get("settings");
  return SETTINGS_TABS.some((t) => t.id === v) ? (v as SettingsTab) : null;
};

type Action = { k: "start"; runId: string } | { k: "event"; ev: RunEvent } | { k: "maybe" } | { k: "clear" };

function runReducer(state: LiveRun | null, a: Action): LiveRun | null {
  switch (a.k) {
    case "start":
      return state && state.runId === a.runId ? state : newRun(a.runId);
    case "event":
      return state ? reduce(state, a.ev) : state;
    case "maybe":
      return state ? { ...state, maybeStillRunning: true } : state;
    case "clear":
      return null;
  }
}

/** The top bar says what the run is doing; only an idle (or completed) chat is Ready. */
function topbarStatus(run: LiveRun | null): string {
  if (!run || run.phase === "completed") return "Ready";
  switch (run.phase) {
    case "streaming":
      return "Replying";
    case "reconnecting":
      return "Reconnecting";
    case "disconnected":
    case "detached":
      return "Live updates disconnected";
    case "failed":
      return "Reply failed";
    case "cancelled":
      return "Reply cancelled";
  }
}

/** Decorative strokes for the four built-in starter prompts only; personal templates stay plain. */
function StarterGlyph({ id }: { id: string }) {
  const paths: Record<string, ReactNode> = {
    "s-compare": <path d="M4 8h14M14 4l4 4-4 4M20 16H6M10 12l-4 4 4 4" />,
    "s-draft": (
      <>
        <path d="M4 20h4L18.5 9.5a2.121 2.121 0 0 0-3-3L5 17v3z" />
        <path d="M13.5 7.5l3 3" />
      </>
    ),
    "s-debug": <path d="M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16" />,
    "s-viz": <path d="M4 20V10M10 20V4M16 20v-7M3 20h18" />,
  };
  if (!paths[id]) return null;
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {paths[id]}
    </svg>
  );
}

/** An explicit local diagnostic: never the normal Copy, and media markers are redacted. */
function CopySource({ text }: { text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [state]);
  const copy = async () => {
    const redacted = text.replace(/MEDIA:(?:"[^"\n]*"?|'[^'\n]*'?|\S+)/g, "MEDIA:<omitted>");
    try {
      await navigator.clipboard.writeText(redacted);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return (
    <button type="button" className="quiet" onClick={() => void copy()}>
      {state === "copied" ? "Source copied" : state === "failed" ? "Copy failed" : "Copy source"}
    </button>
  );
}

/** The read of the next older page of a conversation. */
type OlderPage = { kind: "idle" } | { kind: "loading" } | { kind: "failed"; message: string };

/** What the assistant supports, as read from the server: not yet answered, answered, or unreadable. */
type InventoryRead = { kind: "checking" } | { kind: "ready"; inventory: Inventory } | { kind: "failed" };

interface Pending {
  input: string;
  key: string;
  failure: string; // empty while sending
  hold: SendHold; // this send's claim on the server draft, kept for a resend
  images?: AttachmentRef[]; // the staged images sent with it; a resend or retry carries them again, never drops them
}

// ---- presentational pieces (no hooks: rendered to static markup in tests) -----

export function RunView({ run, onCancel, onRetry, onReconnect, retryLabel = "" }: { run: LiveRun; onCancel: () => void; onRetry: () => void; onReconnect: () => void; retryLabel?: string }) {
  const notice = runNotice(run);
  const live = run.phase === "streaming" || run.phase === "reconnecting";
  const disconnected = run.phase === "disconnected" || run.phase === "detached";
  return (
    <article className={`turn assistant run-${run.phase}`} aria-label="Assistant reply">
      <h2 className="who">Assistant</h2>
      <Activity run={run} live={live} />
      {run.text !== "" && (
        <div className={run.phase === "completed" ? "" : "partial"}>
          {run.phase !== "completed" && !live && <p className="label">Partial response</p>}
          <AssistantBody text={run.text} streaming={live} media={false} />
        </div>
      )}
      {/* Under the newest content, where a reader following the reply is looking. */}
      {(live || disconnected) && (
        <div className="run-bar">
          {live && <RunStatus text={runStatus(run)} />}
          <button type="button" className="quiet" onClick={onCancel}>
            Cancel
          </button>
          {disconnected && (
            <button type="button" className="quiet" onClick={onReconnect}>
              Reconnect
            </button>
          )}
        </div>
      )}
      {notice && (
        <p className="notice" role={run.phase === "reconnecting" ? "status" : "alert"}>
          {notice}
        </p>
      )}
      {(run.phase === "failed" || run.phase === "cancelled") && retryLabel && (
        <button type="button" className="quiet" onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </article>
  );
}

// Activity is one group per reply: open while the reply runs, folded once it ends, and opened again on request.
// A row shows the tool's name, its state and duration, and the result preview only when the server sent one.
function Activity({ run, live }: { run: LiveRun; live: boolean }) {
  const n = run.tools.length + run.folded.count;
  if (n === 0) return null;
  const failed = run.folded.failed + run.tools.filter((t) => t.state === "failed").length;
  return (
    <details className="activity" key={live ? "live" : "ended"} open={live || undefined}>
      <summary>
        Activity: {n} tool {n === 1 ? "call" : "calls"}
        {failed > 0 ? `, ${failed} failed` : ""}
      </summary>
      <ul className="tools" aria-label="Tool activity">
        {run.folded.count > 0 && (
          <li className="label">{describeFolded(run.folded)}</li>
        )}
        {run.tools.map((t, i) => (
          <li key={`${t.id}-${i}`} data-tool={t.state}>
            {t.label || "Tool"}
            {t.detail && <span className="plain"> “{t.detail}”</span>}: {describeTool(t, run.phase)}
            {t.summary && <span className="plain"> {t.summary}</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** The tools of a reply read back from history: the names and what they were asked, folded. */
function HistoryActivity({ tools }: { tools: ToolNote[] }) {
  const n = tools.length;
  return (
    <details className="activity">
      <summary>
        Activity: {n} tool {n === 1 ? "call" : "calls"}
      </summary>
      <ul className="tools" aria-label="Tool activity">
        {tools.map((t, i) => (
          <li key={i}>
            {t.name}
            {t.detail && <span className="plain"> “{t.detail}”</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

const turnKey = (t: Turn) => String(t.seq);

/**
 * The working alternative beside the turn controls the assistant cannot honour (#166): it writes the earlier text into
 * the composer as a new message. Nothing is rewound, edited or sent; the user sends it, or not.
 */
export interface TurnReuse {
  label: string;
  onClick: () => void;
}

/** The turn's one working action, when there is one: it reuses earlier text as a new message (#166, #139 stage 3: an
 * action the assistant cannot honour, such as regenerate, edit or rewind, is not shown at all). */
export function TurnControls({
  reuse,
  onImage,
  copyText,
  latest = false,
}: {
  reuse?: TurnReuse;
  onImage?: () => void;
  copyText?: string;
  latest?: boolean;
}) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copied === "idle") return;
    const t = window.setTimeout(() => setCopied("idle"), 1800);
    return () => window.clearTimeout(t);
  }, [copied]);
  const onCopy = async () => {
    if (!copyText) return;
    try {
      const readable = await answerMarkdown(copyText);
      await navigator.clipboard.writeText(readable);
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
  };
  if (!reuse && !onImage && !copyText) return null;
  return (
    <div className="turn-controls" role="group" aria-label="Turn controls" data-latest={latest ? "true" : undefined}>
      {copyText && (
        <button type="button" className="quiet" data-control="copy" data-icon="copy" onClick={() => void onCopy()}>
          <span className={copied === "idle" ? "turn-copy-label" : undefined}>
            {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy"}
          </span>
        </button>
      )}
      {reuse && (
        <button type="button" className="quiet" data-control="reuse" data-icon="edit" onClick={reuse.onClick}>
          {reuse.label}
        </button>
      )}
      {onImage && (
        <button type="button" className="quiet" data-control="image" data-icon="share" onClick={onImage}>
          Share image
        </button>
      )}
    </div>
  );
}

/** The images a user turn carried. Previews load on demand from the owner's asset route. */
function SentImages({ refs }: { refs: readonly AttachmentRef[] }) {
  if (refs.length === 0) return null;
  return (
    <div data-media="sent" role="group" aria-label="Images you sent">
      {refs.map((r, i) => (
        <SentImage key={r.assetId} att={r} index={i} />
      ))}
    </div>
  );
}

export interface TranscriptProps {
  turns: Turn[];
  pending: Omit<Pending, "hold"> | null;
  run: LiveRun | null;
  /** More (older) turns exist on the server. */
  hasMore?: boolean;
  loadingMore?: boolean;
  olderError?: string;
  onLoadMore?: () => void;
  /** The turn a search result opened at: scrolled to and marked. */
  focusSeq?: number | null;
  focusNonce?: number;
  /** Where "Jump to latest" goes (the chip row under the conversation). */
  jumpSlot?: HTMLElement | null;
  /** The chat these turns belong to; without it nothing is offered for download. */
  chatId?: string;
  /** The capability answer the turn controls read; null shows them disabled as unknown. */
  /** Bumped when the run's stream reports a prompt opened or closed; the prompts themselves come from the server. */
  promptTick?: number;
  /** The queue sits after the run inside this scrollable transcript, in its own order. */
  queue?: ReactNode;
  /** Puts an earlier message's text into the composer as a new message (the alternative to edit and regenerate). */
  onReuse?: (text: string) => void;
  onCancel: () => void;
  onRetry: () => void;
  onReconnect: () => void;
  onResend: () => void;
}

const never = () => {};

/** The chat with the latest activity: the list puts pinned chats first, but a person lands where they last were. */
const mostRecent = (l: ChatSummary[]): ChatSummary => l.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a));

/** Words for a failed management action. The server's own text is never shown. */
function describeManage(code: string, what: "change" | "delete"): string {
  if (what === "delete" && code === "RUN_CONFLICT") return "The assistant is still working on a reply in this conversation. Wait for it to finish, then delete.";
  if (what === "delete" && code === "CHAT_STATE") return "This conversation is already being deleted, here or in another window. It is still here until that finishes; check again in a moment.";
  if (what === "delete" && code === "CAPABILITY_UNAVAILABLE") return "The assistant does not offer deleting conversations, so nothing was deleted.";
  if (what === "delete" && (code === "BACKEND_UNAVAILABLE" || code === "UPSTREAM_TIMEOUT")) return "The assistant did not confirm the delete, so the conversation was not deleted. Try again shortly.";
  return describeCode(code);
}

export function Transcript(props: TranscriptProps) {
  // An assistant turn with no text and no tool calls has nothing to say: one is left where a step produced nothing,
  // and rendering it put an empty "Assistant" article in the list (and a second heading in the accessibility tree).
  const turns = useMemo(() => props.turns.filter((t) => t.role !== "assistant" || t.text.trim() !== "" || t.tools), [props.turns]);
  const { pending, run, hasMore = false, loadingMore = false, olderError = "", onLoadMore = never, focusSeq = null, focusNonce = 0, jumpSlot = null, chatId, onReuse, queue } = props;
  // Compact: the controls sit on the newest turn of each role only, not on every message.
  const lastUser = turns.reduce((n, t) => (t.role === "user" ? t.seq : n), -1);
  const lastAssistant = turns.reduce((n, t) => (t.role === "assistant" ? t.seq : n), -1);
  // "Reuse question" reuses the question the newest answer replied to: the newest user turn before it.
  const askedText = turns.reduce((q, t) => (t.role === "user" && t.seq < lastAssistant ? t.text : q), "");
  const retry = planRetry(turns);
  const retryLabel = retry.kind === "send" ? "Resend message" : retry.kind === "redraft" ? "Return to draft" : "";
  // The picture of an answer carries the question just before it (#250), when that question is loaded.
  const [image, setImage] = useState<{ question: string; answer: string; seq: number; turnRef?: string } | null>(null);
  // A reply made of several messages (tool steps, then the answer) gets one picture: of its last message with text.
  const answers = useMemo(() => {
    const last = new Set<number>();
    let seq = -1;
    for (const t of turns) {
      if (t.role === "user") {
        if (seq >= 0) last.add(seq);
        seq = -1;
      } else if (t.role === "assistant" && t.text.trim()) seq = t.seq;
    }
    if (seq >= 0) last.add(seq);
    return last;
  }, [turns]);
  const questionOf = useMemo(() => {
    const m = new Map<number, string>();
    let q = "";
    for (const t of turns) {
      if (t.role === "user") q = t.text;
      else m.set(t.seq, q);
    }
    return m;
  }, [turns]);
  const renderTurn = useCallback(
    (t: Turn) => (
      <article className={`turn ${t.role}`} data-found={t.seq === focusSeq ? "true" : undefined} aria-current={t.seq === focusSeq ? "location" : undefined}>
        <h2 className="who">{t.role === "user" ? "You" : "Assistant"}</h2>
        {t.role === "assistant" && t.tools && <HistoryActivity tools={t.tools} />}
        {t.role === "user" ? <Markdown text={t.text} /> : t.role === "assistant" ? <AssistantBody text={t.text} streaming={false} /> : <MessageBody text={t.text} streaming={false} />}
        {t.role === "user" && t.attachments && <SentImages refs={t.attachments} />}
        {t.role === "assistant" && chatId && t.ref && <Artifacts chatId={chatId} seq={t.seq} turnRef={t.ref} text={t.text} />}
        {chatId && t.role === "user" && t.seq === lastUser && (
          <TurnControls reuse={onReuse && { label: "Edit as new message", onClick: () => onReuse(t.text) }} latest />
        )}
        {chatId && t.role === "assistant" && (
          <TurnControls
            copyText={t.text.trim() ? t.text : undefined}
            reuse={t.seq === lastAssistant && onReuse && askedText ? { label: "Reuse question", onClick: () => onReuse(askedText) } : undefined}
            onImage={answers.has(t.seq) ? () => setImage({ question: questionOf.get(t.seq) ?? "", answer: t.text, seq: t.seq, turnRef: t.ref }) : undefined}
            latest={t.seq === lastAssistant}
          />
        )}
      </article>
    ),
    [focusSeq, chatId, lastUser, lastAssistant, onReuse, askedText, questionOf, answers],
  );
  const note = loadingMore ? (
    "Loading older messages…"
  ) : olderError ? (
    <>
      Older messages unavailable: {olderError}{" "}
      <button type="button" className="quiet" onClick={onLoadMore}>
        Retry
      </button>
    </>
  ) : hasMore ? (
    "Scroll up for older messages"
  ) : turns.length > 0 ? (
    "Start of the conversation"
  ) : (
    ""
  );
  const footer = (
    <>
      {pending && (
        <article className="turn user pending">
          <h2 className="who">You</h2>
          <Markdown text={pending.input} />
          <SentImages refs={pending.images ?? []} />
          {pending.failure ? (
            <p className="notice" role="alert">
              Not sent: {pending.failure}{" "}
              <button type="button" className="quiet" onClick={props.onResend}>
                Send again
              </button>
            </p>
          ) : (
            <p className="label">Sending…</p>
          )}
        </article>
      )}
      {run && !isTerminal(run.phase) && <RunPrompts runId={run.runId} tick={props.promptTick ?? 0} />}
      {run && <RunView run={run} onCancel={props.onCancel} onRetry={props.onRetry} onReconnect={props.onReconnect} retryLabel={retryLabel} />}
      {queue}
    </>
  );
  return (
    <>
      <VirtualList
        items={turns}
        itemKey={turnKey}
        render={renderTurn}
        footer={footer}
        label="Conversation"
        hasMore={hasMore && !olderError}
        loadingMore={loadingMore}
        topNote={note}
        onLoadMore={onLoadMore}
        focusKey={focusSeq === null ? undefined : String(focusSeq)}
        focusNonce={focusNonce}
        jumpSlot={jumpSlot}
      />
      {image && (
        <ShareImageDialog
          question={image.question}
          answer={image.answer}
          summarize={chatId && image.turnRef ? (signal) => summarizeTurn(chatId, image.seq, image.turnRef!, signal) : undefined}
          onClose={() => setImage(null)}
        />
      )}
    </>
  );
}

// On macOS Ctrl+B/E are caret movement in a text field, so the shortcuts there are Cmd only.
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** What the composer needs to attach images. Absent = the composer is text only. */
export interface ComposerImages {
  /** The server's verdict for this chat's model (GET /api/chats/{id}/input). False hides the picker. */
  available: boolean;
  reason: string | null;
  items: Attachment[];
  notice: string | null;
  /** An image is still uploading or failed: sending waits, nothing is dropped. */
  pending: boolean;
  onFiles: (files: File[]) => void;
  onRemove: (key: string) => void;
  onRetry: (key: string) => void;
}

const IMAGE_ACCEPT = IMAGE_TYPES.join(",");

/** Where a steer stands. "late" is a refusal from a run that had already ended; "refused" is the assistant declining a live one. */
export type SteerNote = "sending" | "accepted" | "refused" | "late" | "failed";

/** Steer is its own intent beside Send (PRD §21.5, issue #149): present only while a live run can take it. */
export interface ComposerSteer {
  available: boolean;
  note: SteerNote | null;
  failure: string;
  onSteer: () => void;
}

const STEER_WORDS: Record<SteerNote, string> = {
  sending: "Sending guidance…",
  accepted: "Guidance accepted. The assistant will take it into account in this reply.",
  refused: "The assistant did not accept guidance right now. Your text is still here.",
  late: "Too late: the reply had already finished. Your text is still here; send it as a new message.",
  failed: "",
};

/** Queue is the third intent (PRD §27.4, issue #110): while a reply runs, the text waits to be sent as a new message after it. */
export interface ComposerQueue {
  failure: string;
  onQueue: () => void;
}

export interface ComposerVisualize {
  on: boolean;
  busy?: boolean;
  onToggle: () => void;
}

export function Composer(props: { value: string; busy: boolean; onChange: (v: string) => void; onSubmit: () => void; templates?: readonly Template[]; images?: ComposerImages; steer?: ComposerSteer; queue?: ComposerQueue; visualize?: ComposerVisualize; toolsLeft?: ReactNode; toolsRight?: ReactNode }) {
  const steer = props.steer;
  const queue = props.queue;
  const img = props.images;
  const viz = props.visualize;
  const blocked = img?.pending === true;
  const empty = props.value.trim() === "";
  const [refusal, setRefusal] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  // An image the model cannot take is refused out loud, never discarded and never sent anyway.
  const takeFiles = (files: File[]): boolean => {
    if (files.length === 0 || !img) return false;
    if (img.available) {
      setRefusal("");
      img.onFiles(files);
    } else {
      setRefusal(describeImageReason(img.reason));
    }
    return true;
  };
  const coarse = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  const matches = matchTemplates(props.value, props.templates);
  const insert = (t: Template) => {
    props.onChange(t.body);
    document.getElementById("composer-input")?.focus();
  };
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const onShortcut = (e: globalThis.KeyboardEvent) => {
      if (e.code !== "KeyM" || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.defaultPrevented || e.isComposing) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      area.current?.focus();
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  const caret = useRef<[number, number] | null>(null);
  useLayoutEffect(() => {
    if (caret.current && area.current) area.current.setSelectionRange(...caret.current);
    caret.current = null;
  }, [props.value]);
  const apply = (e: KeyboardEvent<HTMLTextAreaElement>, edit: Edit | null) => {
    if (!edit) return;
    e.preventDefault();
    caret.current = [edit.start, edit.end];
    props.onChange(edit.value);
  };
  // Escape inside a code fence hands Tab back to the browser until the next other key (no keyboard trap).
  const released = useRef(false);
  const [releasedNote, setReleasedNote] = useState(false);
  const composing = useRef(false);
  const release = (on: boolean) => {
    released.current = on;
    setReleasedNote(on);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const t = e.currentTarget;
    // Mid-composition keys (an IME's Enter, Tab or shortcut) belong to the IME. Safari reports the Enter
    // that ends a composition after compositionend, with keyCode 229 and isComposing already false.
    if (e.nativeEvent.isComposing || e.keyCode === 229 || composing.current) return;
    if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
    if (e.key === "Escape") {
      if (inFence(t.value, t.selectionStart)) release(true);
      return;
    }
    const wasReleased = released.current;
    if (released.current) release(false);
    const mod = (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey;
    if (mod && !e.shiftKey) {
      apply(e, wrapSelection(t.value, t.selectionStart, t.selectionEnd, e.key));
    } else if (mod && e.code === "Digit8") {
      apply(e, toggleList(t.value, t.selectionStart, t.selectionEnd));
    } else if (mod && e.code === "KeyE") {
      apply(e, fenceSelection(t.value, t.selectionStart, t.selectionEnd));
    } else if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !wasReleased) {
      apply(e, indentInFence(t.value, t.selectionStart, t.selectionEnd));
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (matches.length > 0) insert(matches[0]); // an open template menu: Enter picks, it does not send "/sum"
      else if (!empty && !props.busy && !blocked) props.onSubmit();
    }
  };
  return (
    <form
      className="composer"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!empty && !props.busy && !blocked) props.onSubmit();
      }}
      onDragOver={(e) => {
        if (img && Array.from(e.dataTransfer?.types ?? []).includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        const files = imageFilesFrom(e.dataTransfer);
        if (takeFiles(files)) e.preventDefault();
      }}
    >
      {img && <ImageStrip items={img.items} onRemove={img.onRemove} onRetry={img.onRetry} />}
      {(refusal || img?.notice) && (
        <p data-media="notice" role="alert">
          {refusal || img?.notice}
        </p>
      )}
      {matches.length > 0 && (
        <ul className="templates" aria-label="Templates">
          {matches.map((t) => (
            <li key={t.name}>
              <button type="button" className="quiet" onClick={() => insert(t)}>
                /{t.name}
              </button>
            </li>
          ))}
        </ul>
      )}
      <label htmlFor="composer-input" className="sr">
        Message
      </label>
      <textarea
        ref={area}
        id="composer-input"
        aria-keyshortcuts="Alt+Shift+M"
        rows={2}
        maxLength={MAX_INPUT}
        value={props.value}
        placeholder="Write a message"
        onChange={(e) => props.onChange(e.target.value)}
        aria-describedby="composer-hint"
        onKeyDown={onKey}
        onPaste={(e) => {
          // Only a pasted image is taken over; pasted text goes in as usual.
          const files = imageFilesFrom(e.clipboardData);
          if (takeFiles(files)) e.preventDefault();
        }}
        onBlur={() => release(false)}
        onCompositionStart={() => (composing.current = true)}
        onCompositionEnd={() => (composing.current = false)}
      />
      <span id="composer-hint" className="sr">
        Enter sends, Shift+Enter adds a line. Inside a code block, Tab indents; press Escape then Tab, or Shift+Tab, to move on.
      </span>
      <span className="sr" role="status">
        {releasedNote ? "Tab now moves focus out of the code block." : ""}
      </span>
      <div className="composer-bar">
        <div className="composer-bar-left">
          {img?.available && (
            <>
              <input
                ref={picker}
                type="file"
                accept={IMAGE_ACCEPT}
                multiple
                hidden
                aria-label="Choose images"
                onChange={(e) => {
                  takeFiles(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
              <button type="button" className="quiet" data-icon="clip" onClick={() => picker.current?.click()}>
                <span className="btn-label">Attach image</span>
              </button>
              {coarse && (
                <>
                  <input
                    ref={camera}
                    type="file"
                    accept={IMAGE_ACCEPT}
                    capture="environment"
                    hidden
                    aria-label="Take a photo"
                    onChange={(e) => {
                      takeFiles(Array.from(e.target.files ?? []));
                      e.target.value = "";
                    }}
                  />
                  <button type="button" className="quiet" data-icon="camera" onClick={() => camera.current?.click()}>
                    <span className="btn-label">Take photo</span>
                  </button>
                </>
              )}
            </>
          )}
          {viz && (
            <button
              type="button"
              className={viz.on ? "quiet viz-pill on" : "quiet viz-pill"}
              aria-pressed={viz.on}
              disabled={viz.busy}
              onClick={viz.onToggle}
              title="Toggle rich OpenUI charts, tables, and cards"
            >
              <span className="btn-label">{viz.on ? "Visualize: ON" : "Visualize"}</span>
            </button>
          )}
          {props.toolsLeft}
        </div>
        <div className="composer-bar-right">
          {props.toolsRight}
          <div className="composer-send-group">
            {steer?.available && (
              <button type="button" data-intent="steer" onClick={steer.onSteer} disabled={empty || blocked || steer.note === "sending"} aria-describedby="steer-note">
                <span className="btn-label">Steer</span>
              </button>
            )}
            {queue && (
              <button type="button" data-intent="queue" onClick={queue.onQueue} disabled={empty || blocked}>
                <span className="btn-label">Queue</span>
              </button>
            )}
            <button type="submit" disabled={empty || props.busy || blocked}>
              <span className="btn-label">Send</span>
              <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M5 12h14M13 6l6 6-6 6" />
              </svg>
            </button>
          </div>
        </div>
      </div>
      {blocked && (
        <span data-media="wait" role="status">
          Waiting for images: let uploads finish, or retry or remove a failed one.
        </span>
      )}
      {queue?.failure && (
        <span role="alert" data-queue="failed">
          {queue.failure}
        </span>
      )}
      {steer?.note && (
        <span id="steer-note" role="status" data-steer={steer.note}>
          {steer.note === "failed" ? steer.failure : STEER_WORDS[steer.note]}
        </span>
      )}
    </form>
  );
}

// ---- the app --------------------------------------------------------------------

export function Chat({ email, onSignOut, canAdmin = false, onAdmin, onBlog, onReadBlog, initialChatId = null, signOutBusy = false, signOutError = "" }: { email: string; onSignOut: (everywhere?: boolean) => void; canAdmin?: boolean; onAdmin?: () => void; onBlog?: () => void; onReadBlog?: () => void; initialChatId?: string | null; signOutBusy?: boolean; signOutError?: string }) {
  const quota = useSharedQuota(); // the plan quota every account shares (QuotaBar.tsx)
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [listState, setListState] = useState<"loading" | "ready" | "error">("loading");
  const [current, setCurrent] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [turnsError, setTurnsError] = useState("");
  const [cursor, setCursor] = useState(""); // where the next older page starts; "" = start of the conversation
  const [older, setOlder] = useState<OlderPage>({ kind: "idle" }); // the read of the next older page: one state, not two flags
  const loadingOlder = older.kind === "loading";
  const olderError = older.kind === "failed" ? older.message : "";
  const [chatsCursor, setChatsCursor] = useState("");
  const [loadingChats, setLoadingChats] = useState(false);
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null); // the phone's home for the open chat's actions
  const [relist, setRelist] = useState(0); // bumped to read the chat list again (a chat came back from the archive)
  const [archiveTick, setArchiveTick] = useState(0); // the archive is read again after a change that touches it
  const [searchEpoch, setSearchEpoch] = useState(0); // a rename or delete makes an open search's titles and hits stale
  const chatsRef = useRef<ChatSummary[]>([]);
  chatsRef.current = chats;
  const openTitle = useRef(""); // title of the open chat, kept when it leaves the list (archived)
  const [run, dispatch] = useReducer(runReducer, null);
  // Real tool result previews seen while a run is live, kept per chat for this session so a finished reply can
  // still load an address that came from a tool result after the streamed text is replaced by history.
  const [toolResults, setToolResults] = useState<Record<string, string[]>>({});
  useEffect(() => {
    const chatId = current;
    if (!chatId || !run) return;
    const done = toolResultTexts(run.tools);
    if (done.length === 0) return;
    setToolResults((prev) => {
      const old = prev[chatId] ?? [];
      const merged = [...new Set([...old, ...done])];
      return merged.length === old.length ? prev : { ...prev, [chatId]: merged };
    });
  }, [run, current]);
  const [promptTick, setPromptTick] = useState(0);
  const [pending, setPending] = useState<Pending | null>(null);
  const [draft, setDraft] = useState("");
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftNow = useRef(""); // what the box holds right now, for code that runs after an await
  draftNow.current = draft;
  // Typing writes the draft of the chat on screen. Switching chats loads that chat's draft;
  // nothing else ever writes, so text typed in one chat cannot land in another's key.
  const onDraft = (v: string) => {
    setDraft(v);
    saveDraft(email, currentRef.current, v);
  };
  // A rich block's button/input adds text to the draft of the chat on screen and never sends it.
  const addToDraft = (t: string) => {
    onDraft((draft.trim() === "" ? "" : draft.replace(/\s*$/, "\n")) + t.slice(0, MAX_REPLY));
    document.getElementById("composer-input")?.focus();
  };
  // Edit as new message / Ask again: the earlier text goes into the composer, after anything already typed there.
  // Stable for the transcript's memoised rows; it always writes into the draft as it is now.
  const reuseInto = useRef<(t: string) => void>(() => {});
  reuseInto.current = (t: string) => {
    onDraft((draftRef.current.trim() === "" ? "" : draftRef.current.replace(/\s*$/, "\n\n")) + t.slice(0, MAX_INPUT));
    document.getElementById("composer-input")?.focus();
  };
  const reuseText = useCallback((t: string) => reuseInto.current(t), []);
  const [banner, setBanner] = useState("");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("antares.sidebar.collapsed") === "1";
    } catch {
      return false;
    }
  });
  const toggleSidebar = (next: boolean) => {
    setSidebarCollapsed(next);
    try {
      localStorage.setItem("antares.sidebar.collapsed", next ? "1" : "0");
    } catch {
      // ignore private-mode storage errors
    }
  };
  const [drawerOpen, setDrawerOpen] = useState(false);
  const appRef = useRef<HTMLDivElement>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  const drawerReturnRef = useRef(false);
  const focusComposerAfterDrawer = useRef(false);
  const closeDrawer = useCallback((refocus = false) => {
    drawerReturnRef.current = refocus;
    setDrawerOpen(false);
  }, []);
  useDrawerFocus({ open: drawerOpen, root: appRef, close: drawerCloseRef, onClose: () => closeDrawer(true) });
  useEffect(() => {
    if (drawerOpen || !drawerReturnRef.current) return;
    drawerReturnRef.current = false;
    const opener = drawerTriggerRef.current;
    if (opener && isVisible(opener)) opener.focus();
  }, [drawerOpen]);
  useEffect(() => {
    if (drawerOpen || !focusComposerAfterDrawer.current) return;
    focusComposerAfterDrawer.current = false;
    document.getElementById("composer-input")?.focus();
  }, [drawerOpen]);
  const [vizBusy, setVizBusy] = useState(false);
  const [vizError, setVizError] = useState("");
  useEffect(() => setVizError(""), [current]);
  // Phone drawer: reveal the open chat's link when the drawer opens or the chat changes, never on unrelated list updates.
  useEffect(() => {
    document.querySelector<HTMLElement>(".side a.item[aria-current=\"page\"]")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [current, drawerOpen]);
  // The account actions live behind the Menu toggle at every width (rail footer on a wide screen, header on a phone); the
  // per-chat options are behind their toggle on a phone only. Both stay one tap away.
  const [menuOpen, setMenuOpen] = useState(false);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  const signOutAlertRef = useRef<HTMLParagraphElement>(null);
  const [settings, setSettings] = useState<SettingsTab | null>(() => settingsFromSearch(window.location.search));
  useEffect(() => {
    if (!signOutError || settings || (!menuOpen && !drawerOpen)) return;
    signOutAlertRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [signOutError, menuOpen, drawerOpen, settings]);
  const settingsRef = useRef<SettingsTab | null>(settings);
  settingsRef.current = settings;
  const settingsReturnRef = useRef<HTMLElement | null>(null);
  const settingsWasOpen = useRef(settings !== null);
  useEffect(() => {
    if (settings !== null) {
      settingsWasOpen.current = true;
      return;
    }
    if (!settingsWasOpen.current) return;
    settingsWasOpen.current = false;
    const target = settingsReturnRef.current;
    settingsReturnRef.current = null;
    restoreDialogFocus(target, appRef.current);
  }, [settings]);
  const [moreOpen, setMoreOpen] = useState(false);
  const extrasRef = useRef<HTMLDivElement>(null);
  const extrasToggleRef = useRef<HTMLButtonElement>(null);
  const focusExtrasRef = useRef(false);
  const toggleExtras = () => {
    const next = !moreOpen;
    focusExtrasRef.current = next;
    setMoreOpen(next);
  };
  useEffect(() => {
    if (!moreOpen || !focusExtrasRef.current) return;
    focusExtrasRef.current = false;
    const first = [...(extrasRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], summary, input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? [])].find(isVisible);
    first?.focus();
  }, [moreOpen]);
  useEffect(() => {
    if (!moreOpen) return;
    const onEsc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as Node | null;
      if (!extrasRef.current?.contains(target) && target !== extrasToggleRef.current) return;
      e.preventDefault();
      setMoreOpen(false);
      extrasToggleRef.current?.focus();
    };
    document.addEventListener("keydown", onEsc);
    return () => document.removeEventListener("keydown", onEsc);
  }, [moreOpen]);
  const [jumpSlot, setJumpSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const away = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.(".bar")) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menuOpen]);
  const [focus, setFocus] = useState<{ chat: string; seq: number; nonce: number } | null>(null); // a search result being opened at its turn

  useEffect(() => setDraft(loadDraft(email, current)), [email, current]);
  // Text the OS shared to the app: it waits in the new-chat draft, never in a chat and never sent.
  const [share, setShare] = useState<string | null>(takeSharedText);
  const sync = useDraftSync(email, current, draft, onDraft, share, () => {
    sharedTextApplied();
    setShare(null);
  });

  const [ownTemplates, setOwnTemplates] = useState<OwnTemplate[]>([]);
  const [draftVisualize, setDraftVisualize] = useState(DEFAULT_VISUALIZE); // the Visualize choice for a chat not created yet: saved with its first message
  // A Visualize choice from the empty screen still waiting to be saved into its newly created chat, so Send retries it there.
  const vizIntent = useRef<{ chatId: string; value: boolean } | null>(null);
  const [draftModel, setDraftModel] = useState<ModelChoice | null>(null);
  const [modelReloadTick, setModelReloadTick] = useState(0);
  useEffect(() => {
    void listOwnTemplates().then((l) => l && setOwnTemplates(l));
  }, []);

  const es = useRef<EventSource | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const attempts = useRef(0);
  const currentRef = useRef<string | null>(null);
  const att = useImageAttachments();
  const { discard: discardImages, release: releaseImages } = att;
  const turnsRef = useRef<Turn[]>([]);
  const cursorRef = useRef("");
  const focusCount = useRef(0); // distinguishes opening the same result twice
  const nav = useRef(0); // bumped whenever the reader picks a chat, so a slow create cannot override that choice
  const olderInflight = useRef(""); // "chat|cursor" of the older-page request in flight: one at a time, never twice
  currentRef.current = current;
  turnsRef.current = turns;
  cursorRef.current = cursor;

  const detach = useCallback(() => {
    es.current?.close();
    es.current = null;
    window.clearTimeout(timer.current);
  }, []);

  useEffect(() => {
    document.body.classList.add("chat");
    const unwatch = watchKeyboard(); // iOS: keep the conversation readable with the keyboard up (keyboard.ts)
    return () => {
      document.body.classList.remove("chat");
      unwatch();
      detach();
    };
  }, [detach]);

  // The newest page. "replace" opens a chat; "merge" refreshes the tail (after a
  // run) without throwing away older pages the reader already scrolled back to.
  const loadTurns = useCallback(async (chatId: string, mode: "replace" | "merge" = "merge"): Promise<boolean> => {
    const r = await getMessages(chatId);
    if (currentRef.current !== chatId) return false;
    if (!r.ok) {
      setTurnsError(describeCode(r.code));
      return false;
    }
    setTurnsError("");
    const page = r.value;
    if (mode === "replace") {
      setTurns(page.turns);
      setCursor(page.nextCursor);
      return true;
    }
    const m = mergeNewest(turnsRef.current, page.turns);
    setTurns(m.turns);
    // The held list begins after this page's start only when nothing older was held.
    if (m.reset || m.turns.length === 0 || m.turns[0].seq >= (page.turns[0]?.seq ?? 0)) setCursor(page.nextCursor);
    return true;
  }, []);

  const loadOlder = useCallback(async () => {
    const chatId = currentRef.current;
    const at = cursorRef.current;
    if (!chatId || !at) return;
    const key = `${chatId}|${at}`;
    if (olderInflight.current === key || olderInflight.current !== "") return;
    olderInflight.current = key;
    setOlder({ kind: "loading" });
    const r = await getMessages(chatId, at);
    if (olderInflight.current === key) olderInflight.current = "";
    if (currentRef.current !== chatId) return;
    if (!r.ok) {
      if (r.code === "HISTORY_CHANGED") {
        // The transcript no longer lines up with what is on screen: start again from the newest page.
        setOlder({ kind: "idle" });
        setBanner(describeCode(r.code) + " It has been reloaded.");
        void loadTurns(chatId, "replace");
      } else setOlder({ kind: "failed", message: describeCode(r.code) });
      return;
    }
    setOlder({ kind: "idle" });
    setTurns((held) => prependOlder(held, r.value.turns));
    setCursor(r.value.nextCursor);
  }, [loadTurns]);

  /** Puts a chat's (automatic) title in the list; a title that did not change leaves the list as it is. */
  const showTitle = useCallback((chatId: string, title: string) => {
    if (title) setChats((l) => (l.some((x) => x.id === chatId && x.title !== title) ? l.map((x) => (x.id === chatId ? { ...x, title } : x)) : l));
  }, []);

  /** The reply ended before its chat's title was written: read the chat again until it has one, for as long as the
   * server may take to write it (its title job gives up after 20 seconds). */
  const awaitTitle = useCallback(
    (chatId: string, delays: readonly number[] = TITLE_RECHECKS) => {
      if (delays.length === 0) return;
      window.setTimeout(() => {
        void getChat(chatId).then((c) => {
          if (c.ok && c.value.title) showTitle(chatId, c.value.title);
          else if (c.ok) awaitTitle(chatId, delays.slice(1));
        });
      }, delays[0]);
    },
    [showTitle],
  );

  const attach = useCallback(
    (runId: string, chatId: string) => {
      detach();
      dispatch({ k: "start", runId });
      const source = new EventSource(runEventsUrl(runId));
      es.current = source;
      let errors = 0;
      const finish = (ev: RunEvent) => {
        source.close();
        if (es.current === source) es.current = null;
        setChats((l) => l.map((c) => (c.id === chatId && c.activeRunId === runId ? { ...c, activeRunId: "" } : c)));
        if (ev.type === "run.completed") {
          // The stored transcript is canonical; the streamed text stays on
          // screen if it cannot be fetched.
          void loadTurns(chatId).then((ok) => {
            if (ok && currentRef.current === chatId) dispatch({ k: "clear" });
            // The server sends the next queued message before it announces the end: follow the run it became.
            void getChat(chatId).then((c) => {
              // A chat's first message gets it a title in the background (like ChatGPT): show it once it is there.
              if (c.ok) showTitle(chatId, c.value.title);
              if (c.ok && !c.value.title) awaitTitle(chatId);
              const next = c.ok ? c.value.activeRunId : "";
              if (!next || next === runId || currentRef.current !== chatId) return;
              const head = queueRef.current?.items[0];
              setChats((l) => l.map((x) => (x.id === chatId ? { ...x, activeRunId: next } : x)));
              if (head) setTurns((t) => [...t, { seq: t.length > 0 ? t[t.length - 1].seq + 1 : 0, role: "user", text: head.input }]);
              attach(next, chatId);
            });
          });
        }
      };
      source.onopen = () => {
        errors = 0;
        attempts.current = 0;
        dispatch({ k: "event", ev: { type: "stream.open" } });
      };
      for (const name of EVENT_NAMES) {
        source.addEventListener(name, (m) => {
          const ev = parseEvent(name, (m as MessageEvent<string>).data);
          if (!ev) return;
          dispatch({ k: "event", ev });
          if (ev.type === "run.completed" || ev.type === "run.failed" || ev.type === "run.cancelled") finish(ev);
          if (ev.type === "run.disconnected") {
            source.close();
            if (es.current === source) es.current = null;
            if (attempts.current < RECONNECT_TRIES) {
              dispatch({ k: "event", ev: { type: "stream.lost" } });
              const wait = 1000 * 2 ** attempts.current++;
              timer.current = window.setTimeout(() => currentRef.current === chatId && attach(runId, chatId), wait);
            }
          }
        });
      }
      for (const name of ["run.prompt", "run.prompt.settled"]) source.addEventListener(name, () => setPromptTick((n) => n + 1));
      source.onerror = () => {
        errors++;
        if (source.readyState === EventSource.CLOSED || errors > RECONNECT_TRIES) {
          // The server refused (or the connection keeps failing). Ask what state
          // the run is really in before saying anything about it.
          source.close();
          if (es.current === source) es.current = null;
          void getRun(runId).then((r) => {
            if (currentRef.current !== chatId) return;
            if (r.ok && r.value.status === "COMPLETED") {
              void loadTurns(chatId).then((ok) => ok && dispatch({ k: "clear" }));
            } else if (r.ok && r.value.status === "CANCELLED") dispatch({ k: "event", ev: { type: "run.cancelled" } });
            else if (r.ok && (r.value.status === "FAILED" || r.value.status === "TIMED_OUT")) {
              dispatch({ k: "event", ev: { type: "run.failed", code: "", status: r.value.status } });
            } else if (r.ok && (r.value.status === "RUNNING" || r.value.status === "PENDING")) {
              dispatch({ k: "event", ev: { type: "stream.closed" } });
            } else dispatch({ k: "event", ev: { type: "run.disconnected" } });
          });
        } else dispatch({ k: "event", ev: { type: "stream.lost" } });
      };
    },
    [detach, loadTurns, showTitle, awaitTitle],
  );

  // The open chat as it was opened: a chat from search, from Archived, or one archived while open is not in `chats`, and
  // its controls (Visualize) still show its state.
  const [openSummary, setOpenSummary] = useState<ChatSummary | null>(null);
  // The address follows what is on screen: /chat/<id>, or "/" for a new chat, plus an open Settings section. A chat can be
  // bookmarked, reloaded into, opened in a new tab, and reached with Back/Forward.
  const writeUrl = useCallback((path: string, mode: "push" | "replace" | "keep", tab: SettingsTab | null = settingsRef.current) => {
    if (mode === "keep") return;
    const to = path + (tab ? `?settings=${tab}` : "");
    if (to !== window.location.pathname + window.location.search) window.history[mode === "push" ? "pushState" : "replaceState"](null, "", to);
  }, []);
  const open = useCallback(
    (c: ChatSummary, mode: "push" | "replace" | "keep" = "push") => {
      setOpenSummary(c);
      nav.current++;
      openTitle.current = c.title;
      writeUrl(chatPath(c.id), mode);
      discardImages(); // staged images belong to the message being written in the chat being left
      detach();
      attempts.current = 0;
      setCurrent(c.id);
      currentRef.current = c.id;
      setTurns([]);
      setCursor("");
      setOlder({ kind: "idle" });
      olderInflight.current = "";
      setTurnsError("");
      setPending(null);
      setBanner("");
      setFocus(null);
      dispatch({ k: "clear" });
      void loadTurns(c.id, "replace");
      if (c.activeRunId) attach(c.activeRunId, c.id);
    },
    [attach, detach, loadTurns, writeUrl],
  );

  // Back/Forward and a reload land on the chat the address names. The server still decides whether it is the reader's.
  const openById = useCallback(
    async (id: string) => {
      const known = chatsRef.current.find((x) => x.id === id);
      if (known) return open(known, "keep");
      const got = await getChat(id);
      if (!got.ok) return; // not this account's chat: nothing of it is shown
      setChats((l) => (l.some((x) => x.id === got.value.id) ? l : [got.value, ...l]));
      open(got.value, "keep");
    },
    [open],
  );

  // A search result: the owning chat, at the matching turn. The turn may be in an
  // older page than the newest one, so pages are fetched back until it is held.
  const visualizeSaving = useRef(0); // Visualize saves not yet answered; submit refuses while any is pending
  const openResult = useCallback(
    async (r: SearchResult) => {
      let c: ChatSummary | undefined = chats.find((x) => x.id === r.chatId);
      if (!c) {
        const got = await getChat(r.chatId);
        if (!got.ok) {
          setBanner(describeCode(got.code));
          return;
        }
        c = got.value;
      }
      if (r.chatId !== currentRef.current) open(c);
      if (r.turn !== null) setFocus({ chat: r.chatId, seq: r.turn, nonce: ++focusCount.current });
    },
    [chats, open],
  );

  useEffect(() => {
    if (!focus || focus.chat !== current) return;
    if (turnsError) {
      setFocus(null);
      return;
    }
    switch (reachOf(turns, cursor, focus.seq)) {
      case "older":
        if (olderError) {
          // Older pages cannot be fetched, so the turn cannot be reached: say so instead of leaving the click pending.
          setFocus(null);
          setBanner(`Could not reach that message: ${olderError}`);
        } else if (!loadingOlder) void loadOlder();
        break;
      case "gone":
        setFocus(null);
        setBanner("That message is no longer in the conversation.");
        break;
    }
  }, [focus, current, turns, cursor, loadingOlder, olderError, turnsError, loadOlder]);

  useEffect(() => {
    let live = true;
    void listChats().then((r) => {
      if (!live) return;
      if (!r.ok) {
        setListState("error");
        setBanner(describeCode(r.code));
        return;
      }
      setChats(r.value.chats);
      setChatsCursor(r.value.nextCursor);
      setListState("ready");
      if (initialChatId) {
        // A notification link: the server decides whether this chat is the reader's own.
        // Someone else's id and a deleted one both come back NOT_FOUND, and neither opens.
        void getChat(initialChatId).then((c) => {
          if (!live) return;
          if (c.ok) {
            setChats((l) => (l.some((x) => x.id === c.value.id) ? l : [c.value, ...l]));
            open(c.value, "keep"); // the address already names it
          } else {
            if (r.value.chats.length > 0) open(mostRecent(r.value.chats), "keep"); // open() clears the banner, so say it after
            setBanner("That conversation is not available to this account.");
            writeUrl("/", "replace"); // the link named nothing of the reader's: the address falls back to the app root
          }
        });
        return;
      }
      if (share !== null) return; // a share lands in the new-chat draft; opening the latest chat would hide it
      if (r.value.chats.length > 0) open(mostRecent(r.value.chats), "replace"); // PRD §16: "/" lands on the newest chat; the address is replaced (no history entry) so it names what is shown
    });
    return () => {
      live = false;
    };
    // open is stable; this runs once on mount.
  }, []);

  const moreChats = useCallback(async () => {
    if (!chatsCursor || loadingChats) return;
    setLoadingChats(true);
    const r = await listChats(chatsCursor);
    setLoadingChats(false);
    if (!r.ok) {
      setBanner(describeCode(r.code));
      return;
    }
    setChats((l) => [...l, ...r.value.chats.filter((c) => !l.some((x) => x.id === c.id))]);
    setChatsCursor(r.value.nextCursor);
  }, [chatsCursor, loadingChats]);

  const newChat = useCallback(async (): Promise<ChatSummary | null> => {
    const r = await createChat();
    if (!r.ok) {
      setBanner(describeCode(r.code));
      return null;
    }
    setChats((l) => [r.value, ...l]);
    return r.value;
  }, []);

  // New chat opens an empty conversation and writes nothing: the chat row is created (and listed) when the
  // first message is sent, so leaving without typing leaves no empty chat behind.
  const startChat = useCallback(() => {
    const focusComposer = () => document.getElementById("composer-input")?.focus();
    if (currentRef.current !== null) {
      nav.current++;
      discardImages();
      detach();
      attempts.current = 0;
      openTitle.current = ""; // a new chat has no title yet
      writeUrl("/", "push"); // a new chat is the app root, not a chat address
      setCurrent(null);
      currentRef.current = null;
      setTurns([]);
      setCursor("");
      setOlder({ kind: "idle" });
      olderInflight.current = "";
      setTurnsError("");
      setPending(null);
      dispatch({ k: "clear" });
    }
    setDraftModel(null);
    setDraftVisualize(DEFAULT_VISUALIZE);
    setBanner("");
    if (drawerOpen) focusComposerAfterDrawer.current = true;
    setDrawerOpen(false);
    if (!drawerOpen) focusComposer();
  }, [detach, discardImages, writeUrl, drawerOpen]);

  const submit = useCallback(
    async (input: string, key: string, hold: SendHold, images: AttachmentRef[] = []) => {
      // This submission owns `hold` and ends it exactly once, whichever way it leaves (SendHold.release ignores repeats).
      try {
        setBanner("");
        let chat = current;
        let created = false;
        const chosenModel = draftModel;
        const chosenViz = draftVisualize;
        const restoreAfterStop = () => {
          const typed = draftNow.current;
          if (hold.text.trim() !== "") onDraft(typed.trim() === "" ? hold.text : `${hold.text.replace(/\s*$/, "")}\n\n${typed}`);
          setDraftModel(chosenModel);
        };
        const saveVisualize = async (chatId: string, stored: boolean, want: boolean): Promise<boolean> => {
          if (want === stored) {
            if (vizIntent.current?.chatId === chatId) vizIntent.current = null;
            return true;
          }
          visualizeSaving.current++;
          let v: Awaited<ReturnType<typeof changeChat>> | { ok: false; code: string; status: number };
          try {
            v = await changeChat(chatId, { visualize: want });
          } catch {
            v = { ok: false, code: "NETWORK", status: 0 };
          } finally {
            visualizeSaving.current--;
          }
          if (!v?.ok) {
            vizIntent.current = { chatId, value: want };
            setBanner("The Visualize setting could not be saved. Nothing was sent; your message is still in the box.");
            return false;
          }
          vizIntent.current = null;
          const actual = v.value.visualize;
          setChats((l) => l.map((x) => (x.id === chatId ? { ...x, visualize: actual } : x)));
          setOpenSummary((u) => (u?.id === chatId ? { ...u, visualize: actual } : u));
          return true;
        };
        if (!chat) {
          created = true;
          const c = await newChat();
          if (!c) {
            // Nothing was sent and no retry entry exists, so the message goes back into the box (ahead of anything typed
            // since) and into this browser's copy: it is the only place it still lives if autosave had not run yet.
            if (currentRef.current === null && hold.text.trim() !== "") {
              const typed = draftNow.current;
              onDraft(typed.trim() === "" ? hold.text : `${hold.text.replace(/\s*$/, "")}\n\n${typed}`);
            }
            return;
          }
          nav.current++;
          detach();
          setCurrent(c.id);
          currentRef.current = c.id;
          setTurns([]);
          setCursor("");
          chat = c.id;
          // The choice made on the empty screen is saved into the created chat only when it differs from what the server stored.
          if (!(await saveVisualize(c.id, c.visualize, chosenViz))) {
            restoreAfterStop();
            return;
          }
          setDraftVisualize(DEFAULT_VISUALIZE);
          if (chosenModel) {
            const m = await putChatModel(c.id, { model: chosenModel.model, reasoningEffort: chosenModel.reasoningEffort || undefined });
            if (!m.ok) setBanner(`The model (${chosenModel.model}) could not be saved; this message is sent with the default model.`);
            else {
              setModelTick((n) => n + 1);
              setModelReloadTick((n) => n + 1);
            }
            setDraftModel(null);
          }
        } else {
          const summary = chatsRef.current.find((x) => x.id === chat);
          const pending = vizIntent.current?.chatId === chat ? vizIntent.current.value : summary?.visualize;
          if (summary && pending !== undefined && !(await saveVisualize(chat, summary.visualize, pending))) {
            restoreAfterStop();
            return;
          }
        }
        dispatch({ k: "clear" });
        setPending({ input, key, failure: "", hold, images });
        const r = images.length > 0 ? await sendMessageWithImages(chat, input, key, images.map((i) => i.assetId)) : await sendMessage(chat, input, key);
        // Every outcome ends the hold: admitted deletes the server draft (and the reader's other devices lose it);
        // refused keeps it and resumes syncing whatever is typed next.
        hold.release(r.ok);
        // Only a definite refusal (a 4xx) rolls back. A network failure, timeout, unreadable 2xx or 5xx may still have
        // started a run on the server, so those keep the row and 'Send again' with the same key.
        if (!r.ok && created && images.length === 0 && r.status >= 400 && r.status < 500) {
          // A first message the server refused leaves no chat behind: the row it created is removed (here and on the
          // server), the screen goes back to the empty new chat, and the text returns to the box to be sent again.
          // If the delete fails the row stays listed, so the list matches the server.
          const d = await deleteChat(chat);
          if (d.ok) setChats((l) => l.filter((x) => x.id !== chat));
          if (currentRef.current === chat) {
            nav.current++;
            detach();
            writeUrl("/", "replace");
            setCurrent(null);
            currentRef.current = null;
            setTurns([]);
            setCursor("");
            setPending(null);
            dispatch({ k: "clear" });
            setDraftModel(chosenModel);
            setDraftVisualize(chosenViz);
            const typed = draftNow.current;
            if (hold.text.trim() !== "") onDraft(typed.trim() === "" ? hold.text : `${hold.text.replace(/\s*$/, "")}\n\n${typed}`);
            setBanner(describeCode(r.code));
          }
          return;
        }
        if (currentRef.current !== chat) {
          if (!r.ok && hold.text.trim() !== "" && loadDraft(email, chat) === "") {
            // Refused while the reader was elsewhere: the pending entry is gone, so keep the message in that chat's own
            // draft for when they come back. Never over a draft that has text.
            saveDraft(email, chat, hold.text);
          }
          return;
        }
        if (!r.ok) {
          // Kept with the same key: sending again repeats the request, it cannot double-send.
          setPending({ input, key, failure: images.length > 0 ? describeImageSend(r.code) : describeCode(r.code), hold, images });
          return;
        }
        if (images.length > 0) releaseImages(); // admitted: the strip is done, the staged assets stay for the history thumbnails
        setPending(null);
        setChats((l) => l.map((x) => (x.id === chat ? { ...x, activeRunId: r.value.runId } : x)));
        // A message into an archived chat makes it active on the server; it is not in this list yet, so read the list again.
        if (!chatsRef.current.some((x) => x.id === chat)) {
          setRelist((n) => n + 1);
          setArchiveTick((n) => n + 1);
        }
        setTurns((t) => [...t, { seq: t.length > 0 ? t[t.length - 1].seq + 1 : 0, role: "user", text: input, ...(images.length > 0 ? { attachments: images } : {}) }]);
        attach(r.value.runId, chat);
      } finally {
        hold.release(false); // a path that left without an answer (no-op if already released)
      }
    },
    [attach, current, detach, newChat, email, releaseImages, draftModel, draftVisualize, onDraft],
  );

  // A disconnected run still occupies the chat: reconnect or cancel it first.
  const busy = pending !== null || (run !== null && !isTerminal(run.phase));

  // Usage is read whenever the chat changes or a reply ends. Keep the last figures and state a failed read in place
  // with Retry instead of dropping the section; a write that saved followed by a failed read is named as such.
  const [usageData, setUsageData] = useState<{ chat: string; value: ChatUsage } | null>(null);
  const [usageError, setUsageError] = useState<{ chat: string; message: string; afterWrite: boolean } | null>(null);
  const [usageLoading, setUsageLoading] = useState<string | null>(null);
  const usage = usageData?.chat === current ? usageData.value : null;
  const usageErr = usageError?.chat === current ? usageError : null;
  const usageBusy = usageLoading === current;
  const usageSeq = useRef(0);
  const usageDetailsRef = useRef<HTMLDetailsElement>(null);
  const loadUsage = useCallback(async (afterWrite = false): Promise<boolean> => {
    const chat = currentRef.current;
    if (!chat) return false;
    const mine = ++usageSeq.current;
    setUsageLoading(chat);
    const r = await getUsage(chat);
    if (mine !== usageSeq.current || currentRef.current !== chat) return false;
    setUsageLoading((cur) => (cur === chat ? null : cur));
    if (r.ok) {
      setUsageData({ chat, value: r.value });
      setUsageError(null);
      return true;
    }
    setUsageError({ chat, message: describeCode(r.code), afterWrite });
    return false;
  }, []);
  useEffect(() => {
    usageSeq.current += 1;
    setUsageData(null);
    setUsageError(null);
    setUsageLoading(null);
  }, [current]);
  useEffect(() => {
    if (!current || busy) {
      usageSeq.current += 1;
      setUsageLoading(null);
      return;
    }
    void loadUsage();
    return () => {
      usageSeq.current += 1;
    };
  }, [current, busy, loadUsage]);
  const tokenReached = usage?.budget.reached === true;
  const dailyHard = usage?.spending?.hardReached === true;
  const hardPrev = useRef({ chat: current, token: false, daily: false });
  useEffect(() => {
    const prev = hardPrev.current;
    const fresh = (tokenReached && (!prev.token || prev.chat !== current)) || (dailyHard && (!prev.daily || prev.chat !== current));
    hardPrev.current = { chat: current, token: tokenReached, daily: dailyHard };
    if (!fresh) return;
    setMoreOpen(true);
    if (usageDetailsRef.current) usageDetailsRef.current.open = true;
  }, [current, tokenReached, dailyHard]);
  useEffect(() => {
    if (usageErr && usageDetailsRef.current) usageDetailsRef.current.open = true;
  }, [usageErr]);

  // The model picker is offered only when discovery confirms models (capability "models"); a failed
  // or unreadable discovery offers nothing.
  // An unreadable discovery is not "unsupported": it says so and can be asked again, so one transient
  // failure does not take the picker away for the rest of the session.
  const [read, setRead] = useState<InventoryRead>({ kind: "checking" });
  const inventory = read.kind === "ready" ? read.inventory : null;
  const inventoryFailed = read.kind === "failed";
  const [inventoryTick, setInventoryTick] = useState(0);
  // The address may name a section this account is not offered; the dialog shows the first one instead.
  const jobsTab = offers(inventory, "jobs");
  const settingsTab: SettingsTab | null = settings === "jobs" && !jobsTab ? "general" : settings;
  // Deleting a conversation removes the assistant's session too, so it is offered only when the assistant says it can.
  const deleteBlocked = offers(inventory, "chat_delete")
    ? ""
    : inventory
      ? inventory.capabilities.find((c) => c.id === "chat_delete")?.reason || "The assistant does not offer deleting conversations."
      : inventoryFailed
        ? "What the assistant supports could not be read, so deleting is off."
        : "Checking what the assistant supports…";
  const listArchive = useCallback((cursor?: string) => listChats(cursor, true), []);

  // A chat that was deleted or archived somewhere else is gone from the server's list: read it again.
  const reloadChats = useCallback(async () => {
    const r = await listChats();
    if (!r.ok) return;
    setChats(r.value.chats);
    setChatsCursor(r.value.nextCursor);
  }, []);

  useEffect(() => {
    if (relist > 0) void reloadChats();
  }, [relist, reloadChats]);

  // Leave the open chat without opening another (it was deleted and nothing else is listed).
  const leaveChat = useCallback(() => {
    nav.current++;
    discardImages();
    detach();
    attempts.current = 0;
    writeUrl("/", "replace");
    setCurrent(null);
    currentRef.current = null;
    setTurns([]);
    setCursor("");
    setOlder({ kind: "idle" });
    olderInflight.current = "";
    setTurnsError("");
    setPending(null);
    setFocus(null);
    dispatch({ k: "clear" });
  }, [detach, discardImages, writeUrl]);

  // Back/Forward move between chats, and a Settings section is part of the address too.
  useEffect(() => {
    const onPop = () => {
      setSettings(settingsFromSearch(window.location.search));
      const id = chatIdFromPath(window.location.pathname);
      if (id === null) {
        if (window.location.pathname === "/") leaveChat();
        return;
      }
      if (id !== currentRef.current) void openById(id);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [leaveChat, openById]);

  // The tab says which conversation is open.
  useEffect(() => {
    const title = current !== null ? chats.find((c) => c.id === current)?.title || openTitle.current || "Conversation" : "New chat";
    document.title = `${title} · Antares`;
  }, [current, chats]);

  // Settings is a place in the address, so a section can be linked; closing returns to the chat's own address.
  // The dialog is an overlay, not a page: it takes over the current entry instead of adding one to history.
  const openSettings = (tab: SettingsTab) => {
    settingsReturnRef.current = menuToggleRef.current;
    setSettings(tab);
    writeUrl(window.location.pathname, "replace", tab);
  };
  const closeSettings = () => {
    setSettings(null);
    writeUrl(window.location.pathname, "replace", null);
  };
  const chooseSettingsTab = (tab: SettingsTab) => {
    setSettings(tab);
    writeUrl(window.location.pathname, "replace", tab);
  };

  const chatActions: ChatActions = useMemo(() => {
    const failed = async (code: string, what: "change" | "delete") => {
      if (code === "NOT_FOUND") void reloadChats(); // already gone elsewhere: the list should say so
      return describeManage(code, what);
    };
    return {
      rename: async (c, title) => {
        const r = await changeChat(c.id, { title });
        if (!r.ok) return failed(r.code, "change");
        setChats((l) => l.map((x) => (x.id === c.id ? { ...x, title: r.value.title } : x)));
        if (currentRef.current === c.id) openTitle.current = r.value.title;
        setSearchEpoch((n) => n + 1);
        setArchiveTick((n) => n + 1);
        return "";
      },
      pin: async (c, pinned) => {
        const r = await changeChat(c.id, { pinned });
        if (!r.ok) return failed(r.code, "change");
        await reloadChats(); // the server decides the order
        return "";
      },
      archive: async (c, archived) => {
        const r = await changeChat(c.id, { archived });
        if (!r.ok) return failed(r.code, "change");
        if (archived) setChats((l) => l.filter((x) => x.id !== c.id));
        else await reloadChats();
        setArchiveTick((n) => n + 1);
        return "";
      },
      remove: async (c) => {
        const r = await deleteChat(c.id);
        // Only the server's word removes anything here. NOT_FOUND is the same word: it is already gone.
        if (!r.ok && r.code !== "NOT_FOUND") {
          void reloadChats(); // a failed delete leaves the chat flagged, and the list shows it
          setArchiveTick((n) => n + 1);
          return describeManage(r.code, "delete");
        }
        forgetChatDrafts(email, c.id);
        const rest = chats.filter((x) => x.id !== c.id);
        setChats(rest);
        setSearchEpoch((n) => n + 1);
        setArchiveTick((n) => n + 1);
        if (currentRef.current === c.id) {
          const next = rest.length > 0 ? mostRecent(rest) : null;
          if (next) open(next);
          else leaveChat();
        }
        return "";
      },
    };
  }, [chats, email, leaveChat, open, reloadChats]);
  useEffect(() => {
    const ctl = new AbortController();
    void getCapabilities(ctl.signal).then((r) => {
      if (ctl.signal.aborted) return;
      // A failed re-read keeps saying it failed while it is asked again: only an answer replaces it.
      setRead(r.ok ? { kind: "ready", inventory: r.value } : { kind: "failed" });
    });
    return () => ctl.abort();
  }, [inventoryTick]);

  // Whether the next message may carry images is the server's answer for this chat's model (from the
  // model catalogue), read again when the chat, its model or its run state changes. Unknown is "off".
  const [imageInput, setImageInput] = useState<ImageInput | null>(null);
  const [modelTick, setModelTick] = useState(0);
  useEffect(() => setImageInput(null), [current]);
  useEffect(() => {
    if (!current || busy) return;
    const ctl = new AbortController();
    void getImageInput(current, ctl.signal).then((r) => !ctl.signal.aborted && setImageInput(r.ok ? r.value : null));
    return () => ctl.abort();
  }, [current, busy, modelTick]);

  const onSubmit = () => {
    // A Visualize change still being saved decides how this message would run, so nothing is sent until it settles.
    // Refused before anything is cleared or held: the text stays where it is, in this chat, and a second press meets
    // the same refusal.
    if (visualizeSaving.current > 0) {
      setBanner("Visualize is still being saved. Send again in a moment.");
      return;
    }
    const input = draft.trim();
    setSteer(null); // a new message starts a new run; the last steer's outcome no longer describes it
    const hold = sync.hold();
    setDraft("");
    saveDraft(email, currentRef.current, "");
    const refs: AttachmentRef[] = att.items.filter((a) => a.status === "ready" && a.assetId).map((a) => ({ assetId: a.assetId as string, mediaType: a.file.type, available: true }));
    void submit(input, newIdempotencyKey(), hold, refs);
  };

  const onCancel = () => {
    if (!run) return;
    void cancelRun(run.runId).then((r) => {
      if (!r.ok) {
        setBanner(describeCode(r.code));
        return;
      }
      if (r.value.status === "CANCELLED") {
        detach();
        dispatch({ k: "event", ev: { type: "run.cancelled" } });
        if (!r.value.upstreamStopped) dispatch({ k: "maybe" });
      }
      // Any other status means the run ended on its own first: the stream reports it.
    });
  };

  // Steer goes to the live run only; it never becomes a user turn. The draft is cleared only when the assistant accepted it
  // and the text was not changed meanwhile; a refusal keeps it, and a refusal from a run that had ended is called too late.
  // The outcome belongs to the chat it was sent from, so it stays on screen after the run ends, until the next send.
  const [steer, setSteer] = useState<{ chatId: string | null; note: SteerNote; failure: string } | null>(null);
  const canSteer = run !== null && run.phase === "streaming" && offers(inventory, "steer");
  const onSteer = () => {
    const text = draft.trim();
    if (!run || !canSteer || text === "") return;
    const { runId } = run;
    const chat = currentRef.current;
    const note = (n: SteerNote, failure = "") => setSteer({ chatId: chat, note: n, failure });
    note("sending");
    void steerRun(runId, text).then(async (r) => {
      if (r.ok) {
        note("accepted");
        if (currentRef.current === chat && draftRef.current.trim() === text) {
          setDraft("");
          saveDraft(email, chat, "");
        }
        return;
      }
      if (r.code !== "STEER_REFUSED") {
        note("failed", describeCode(r.code));
        return;
      }
      const now = await getRun(runId);
      const over = now.ok && ["COMPLETED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(now.value.status);
      note(over ? "late" : "refused");
    });
  };

  const steerShown = steer !== null && steer.chatId === current;

  // Queue: the text waits on the server and is sent as a new message after the reply ends. The draft is cleared only
  // when the server stored it and the text was not changed meanwhile; a refusal keeps it and says why.
  const queueRef = useRef<ChatQueue | null>(null);
  const [queueTick, setQueueTick] = useState(0);
  const [queueFailure, setQueueFailure] = useState("");
  useEffect(() => setQueueFailure(""), [current]);
  const onQueue = () => {
    const text = draft.trim();
    const chat = currentRef.current;
    if (!chat || text === "") return;
    void enqueueMessage(chat, text).then((r) => {
      if (currentRef.current !== chat) return;
      if (!r.ok) {
        setQueueFailure(describeCode(r.code));
        return;
      }
      setQueueFailure("");
      queueRef.current = r.value;
      setQueueTick((n) => n + 1);
      // The reply ended while this was on its way, so the server sent it at once: follow that run.
      if (r.value.started) onQueueSent(r.value.started.runId, r.value.started.input);
      if (draftRef.current.trim() === text) {
        setDraft("");
        saveDraft(email, chat, "");
      }
    });
  };
  const onQueueSent = (runId: string, input: string) => {
    const chat = currentRef.current;
    if (!chat) return;
    setChats((l) => l.map((x) => (x.id === chat ? { ...x, activeRunId: runId } : x)));
    setTurns((t) => [...t, { seq: t.length > 0 ? t[t.length - 1].seq + 1 : 0, role: "user", text: input }]);
    attach(runId, chat);
  };

  // Nothing to read yet: the conversation area shows the starting card instead of an empty list.
  const empty = turns.length === 0 && !pending && !run && !turnsError && current === null;
  const activeChatSummary = current ? chats.find((c) => c.id === current) ?? (openSummary?.id === current ? openSummary : undefined) : undefined;
  const currentTitle = current !== null ? activeChatSummary?.title || openTitle.current || "Conversation" : "New conversation";
  const toggleVisualize = (next: boolean) => {
    if (!current) {
      setDraftVisualize(next);
      return;
    }
    if (!activeChatSummary || vizBusy) return;
    setVizBusy(true);
    setVizError("");
    const pendingSave = changeChat(activeChatSummary.id, { visualize: next });
    visualizeSaving.current++;
    void pendingSave
      .finally(() => {
        visualizeSaving.current--;
        setVizBusy(false);
      })
      .then((r) => {
        if (r.ok) {
          if (vizIntent.current?.chatId === r.value.id) vizIntent.current = null;
          setChats((l) => l.map((x) => (x.id === r.value.id ? { ...x, visualize: r.value.visualize } : x)));
          setOpenSummary((u) => (u?.id === r.value.id ? { ...u, visualize: r.value.visualize } : u));
        } else {
          const msg = describeCode(r.code);
          setVizError(msg);
          if (!moreOpen) setBanner(msg);
        }
      });
  };
  const toggleQuickVisualize = () => toggleVisualize(current ? !activeChatSummary?.visualize : !draftVisualize);
  const hardText = usage ? describeHardLimits(usage) : "";
  const usageSummary = hardText || (usage?.spending?.warnings.length ? `Spending warning: ${usage.spending.warnings.join(" and ")} limit reached` : "Usage details and limits");
  const limitNotice = usage ? describeLimitNotice(usage) : "";
  const extrasPanel = (
          <div id="chat-extras" ref={extrasRef} className={moreOpen ? "extras open" : "extras"}>
            <div className="chat-actions-slot" ref={setActionsSlot} />
            {current !== null && <ExportChat chatId={current} title={chats.find((c) => c.id === current)?.title ?? openTitle.current} />}
            {current !== null && (() => {
              const rich = [...turns].reverse().find((t) => t.role === "assistant" && splitSegments(t.text).some((s) => s.kind === "openui"));
              return rich ? <CopySource text={rich.text} /> : null;
            })()}
            {current !== null && <ShareChat chatId={current} />}
            {current !== null && <ChatNotesPanel chatId={current} />}
            {(usage || usageErr) && (
              <details ref={usageDetailsRef} className="usage">
                <summary>{usageSummary}</summary>
                {usageErr && (
                  <p role="alert">
                    {usageErr.afterWrite ? "Saved, but usage could not be read back" : "Could not read usage"}: {usageErr.message}{" "}
                    <button type="button" className="quiet" disabled={usageBusy} onClick={() => void loadUsage(usageErr.afterWrite)}>
                      {usageBusy ? "Reading…" : "Try again"}
                    </button>
                  </p>
                )}
                {usage && (
                  <>
                    <ul>
                      {[...describeUsage(usage), ...(usage.spending ? describeSpending(usage.spending) : [])].map((l) => (
                        <li key={l}>{l}</li>
                      ))}
                    </ul>
                    <UsageMeters usage={usage} />
                    {usage.turns.length > 0 && (
                      <details>
                        <summary>Per reply{usage.turnsTruncated ? " (newest 100)" : ""}</summary>
                        <ul>
                          {describeTurns(usage).map((l) => (
                            <li key={l}>{l}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                    <BudgetForm limit={usage.budget.limit} onSaved={() => loadUsage(true)} />
                    {usage.spending && <SpendingForm spending={usage.spending} onSaved={() => loadUsage(true)} />}
                  </>
                )}
              </details>
            )}
            {/* A new, still blank chat is real and listed: its toggle shows, so the first message can ask for visuals. */}
            {current ? (
              <OpenChatVisualize
                chat={activeChatSummary}
                busy={vizBusy}
                error={moreOpen ? vizError : ""}
                onToggle={toggleVisualize}
              />
            ) : (
              // No chat exists yet: the choice is held here and saved into the chat the first message creates.
              <label className="visualize-toggle">
                <input type="checkbox" checked={draftVisualize} onChange={(e) => setDraftVisualize(e.target.checked)} />{" "}
                Visualize: charts, tables and cards in replies (this chat, from its first message)
              </label>
            )}
            <div className="extras-row" role="group" aria-label="Voice">
              <Dictation onText={(t) => onDraft(draft.trim() === "" ? t : `${draft.replace(/\s*$/, "")} ${t}`)} />
              <Recorder />
            </div>
            <Templates own={ownTemplates} onChange={setOwnTemplates} />
            <p className="label extras-foot" data-policy="drafts">
              Unsent text is kept on this device until you sign out or your session ends, and text older than 7 days is cleared the next time you open Antares. Your account keeps a copy for your other devices.
            </p>
          </div>
  );
  const composer = (
          <Composer
            value={draft}
            busy={busy}
            onChange={onDraft}
            onSubmit={onSubmit}
            queue={busy && current && run !== null && !isTerminal(run.phase) ? { failure: queueFailure, onQueue } : undefined}
            steer={canSteer || steerShown ? { available: canSteer, note: steerShown ? steer.note : null, failure: steerShown ? steer.failure : "", onSteer } : undefined}
            templates={mergeTemplates(ownTemplates)}
            visualize={
              current
                ? activeChatSummary
                  ? { on: activeChatSummary.visualize, busy: vizBusy, onToggle: toggleQuickVisualize }
                  : undefined
                : { on: draftVisualize, onToggle: toggleQuickVisualize }
            }
            toolsLeft={
              <button ref={extrasToggleRef} type="button" className="quiet extras-toggle" data-icon="chevron" aria-expanded={moreOpen} aria-controls="chat-extras" onClick={toggleExtras}>
                Options
              </button>
            }
            toolsRight={
              offers(inventory, "models") ? (
                <ModelPicker
                  chatId={current}
                  disabled={busy}
                  draftChoice={draftModel}
                  onDraftChange={setDraftModel}
                  reloadTick={modelReloadTick}
                  onChanged={() => setModelTick((n) => n + 1)}
                />
              ) : undefined
            }
            images={{
              available: imageInput?.available === true,
              reason: imageInput ? imageInput.reason : current ? "CATALOGUE_UNAVAILABLE" : "NO_CHAT",
              items: att.items,
              notice: att.notice,
              pending: att.pending,
              onFiles: att.add,
              onRemove: att.remove,
              onRetry: att.retry,
            }}
          />
  );
  const builtInStarters = ownTemplates.length === 0;
  const startersList = (
        <ul className="starters" aria-label={ownTemplates.length > 0 ? "Your templates" : "Starter prompts"}>
          {(ownTemplates.length > 0
            ? ownTemplates.slice(0, 4).map((t) => ({ id: t.id, name: t.name, body: t.body }))
            : [
                { id: "s-compare", name: "Compare options", body: "Compare the trade-offs, performance, and cost of " },
                { id: "s-draft", name: "Tighten a draft", body: "Tighten and improve the clarity of this draft:\n\n" },
                { id: "s-debug", name: "Debug code", body: "Help me find and fix the bug in this code:\n\n" },
                { id: "s-viz", name: "Visualize data", body: "Summarize the key findings. Use a chart or table only if it helps:\n\n" },
              ]
          ).map((t) => (
            <li key={t.id}>
              <button type="button" className="quiet" onClick={() => reuseText(t.body)}>
                {builtInStarters && <StarterGlyph id={t.id} />}
                {t.name}
              </button>
            </li>
          ))}
        </ul>
  );
  const limitMeta = (
    <>
          {limitNotice && (
            <p className="limit-notice" role="status">
              {limitNotice}
            </p>
          )}
          {(usage || (current && inventoryFailed)) && (
            <div className="composer-meta">
              {current && inventoryFailed && (
                <p role="status">
                  Could not check which models are available.{" "}
                  <button type="button" onClick={() => setInventoryTick((n) => n + 1)}>Retry model check</button>
                </p>
              )}
              {usage && (
                <button type="button" className="quiet" data-chip="usage" title={GLANCE_TITLE} aria-controls="chat-extras" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)}>
                  {describeGlance(usage)}
                </button>
              )}
            </div>
          )}
    </>
  );
  const transcriptBlock = (
    <>
          <ReplyContext.Provider
            value={{
              reply: addToDraft,
              trusted: trustedAddresses(turns, [
                ...(current ? (toolResults[current] ?? []) : []),
                ...toolResultTexts(run?.tools ?? []),
              ]),
              live: true,
            }}
          >
          <Transcript
            key={current ?? "new"}
            chatId={current ?? undefined}
            onReuse={reuseText}
            turns={turns}
            pending={pending}
            run={run}
            promptTick={promptTick}
            queue={current !== null ? <QueuePanel chatId={current} busy={busy} tick={queueTick} onSent={onQueueSent} onQueue={(q) => (queueRef.current = q)} /> : undefined}
            hasMore={cursor !== ""}
            loadingMore={loadingOlder}
            olderError={olderError}
            onLoadMore={() => void loadOlder()}
            focusNonce={focus?.nonce ?? 0}
            jumpSlot={jumpSlot}
            focusSeq={focus && focus.chat === current && reachOf(turns, cursor, focus.seq) === "held" ? focus.seq : null}
            onCancel={onCancel}
            onRetry={() => {
              // Text and images come from the same turn of this chat (see retry.ts); never from state left by another send.
              const plan = planRetry(turns);
              if (plan.kind === "send") void submit(plan.text, newIdempotencyKey(), NO_HOLD, plan.images); // a re-ask of an earlier message, not the draft
              else if (plan.kind === "redraft") {
                onDraft(draft.trim() === "" ? plan.text : `${draft.replace(/\s*$/, "")}\n\n${plan.text}`);
                setBanner(plan.why);
              }
            }}
            onReconnect={() => {
              if (run && current) {
                attempts.current = 0;
                attach(run.runId, current);
              }
            }}
            onResend={() => {
              if (!pending) return;
              // A resend gets its own hold on the same draft (the first was released when the send was refused).
              void submit(pending.input, pending.key, pending.hold.again(), pending.images ?? []);
            }}
          />
          </ReplyContext.Provider>
          <span className="jump-slot" ref={setJumpSlot} />
    </>
  );
  return (
    <div
      ref={appRef}
      className="chat-app"
      data-sidebar={sidebarCollapsed ? "collapsed" : undefined}
      data-drawer={drawerOpen ? "open" : undefined}
    >
      <div className="drawer-scrim" aria-hidden="true" onClick={() => closeDrawer(true)} />
      <header
        className="bar"
        onKeyDown={(e) => {
          if (e.key === "Escape" && menuOpen) {
            e.preventDefault();
            e.stopPropagation();
            setMenuOpen(false);
            menuToggleRef.current?.focus();
          }
        }}
      >
        <strong className="brand">
          <AntaresMark size={20} />
          <span className="brand-name">Antares</span>
          <button
            type="button"
            className="quiet sidebar-toggle"
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            aria-expanded={!sidebarCollapsed}
            aria-controls="chat-rail"
            onClick={() => toggleSidebar(true)}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M9 4v16" />
            </svg>
          </button>
          <button
            ref={drawerCloseRef}
            type="button"
            className="quiet mobile-drawer-close"
            aria-label="Close sidebar"
            title="Close sidebar"
            aria-expanded={drawerOpen}
            aria-controls="chat-rail"
            onClick={() => closeDrawer(true)}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M6 6l12 12M18 6l-12 12" />
            </svg>
          </button>
        </strong>
        <div className="account">
          {/* Desktop: above the account line. On a phone it moves into the menu (only one is ever displayed). */}
          <SharedQuotaMeter quota={quota} className="quota-side" />
          <span className="who-am-i">{email}</span>
          <button ref={menuToggleRef} type="button" className="quiet bar-toggle" data-icon="chevron" aria-expanded={menuOpen} aria-controls="bar-actions" onClick={() => setMenuOpen((o) => !o)}>
            Menu
          </button>
          <div id="bar-actions" className={menuOpen ? "bar-actions open" : "bar-actions"}>
            <SharedQuotaMeter quota={quota} className="quota-menu" />
            <button type="button" className="quiet" data-icon="settings" onClick={() => { setMenuOpen(false); openSettings("general"); }}>
              Settings
            </button>
            {onBlog && (
              <button type="button" className="quiet" data-icon="edit" onClick={() => { setMenuOpen(false); onBlog(); }}>
                Blog posts
              </button>
            )}
            {onReadBlog && (
              <button type="button" className="quiet" data-icon="book" onClick={() => { setMenuOpen(false); onReadBlog(); }}>
                Read the blog
              </button>
            )}
            {canAdmin && onAdmin && (
              <button type="button" className="quiet" data-icon="shield" onClick={onAdmin}>
                Admin
              </button>
            )}
            <button type="button" className="quiet" data-icon="logout" disabled={signOutBusy} aria-busy={signOutBusy || undefined} onClick={() => onSignOut()}>
              {signOutBusy ? "Signing out…" : "Sign out"}
            </button>
            {signOutError && !settingsTab && menuOpen && <p ref={signOutAlertRef} className="notice" role="alert">{signOutError}</p>}
          </div>
        </div>
      </header>
      {settingsTab && <SettingsDialog tab={settingsTab} jobs={jobsTab} onClose={closeSettings} onTab={chooseSettingsTab} onSignOutEverywhere={() => onSignOut(true)} signOutBusy={signOutBusy} signOutError={signOutError} />}
      <nav id="chat-rail" className="side" aria-label="Conversations">
        {signOutError && !settingsTab && !menuOpen && drawerOpen && <p ref={signOutAlertRef} className="notice" role="alert">{signOutError}</p>}
        <button type="button" data-icon="plus" onClick={() => void startChat()}>
          New chat
        </button>
        {(onBlog || onReadBlog) && (
          <div className="rail-blogs">
            {onBlog ? (
              <button type="button" className="quiet rail-blog" data-icon="edit" onClick={onBlog}>
                Blog posts
              </button>
            ) : (
              onReadBlog && (
                <button type="button" className="quiet rail-blog" data-icon="book" onClick={onReadBlog}>
                  Read the blog
                </button>
              )
            )}
            {onBlog && onReadBlog && (
              <button type="button" className="quiet rail-read" data-icon="book" onClick={onReadBlog} aria-label="Read the blog" title="Read the blog" />
            )}
          </div>
        )}
        <SearchPanel
          key={searchEpoch}
          current={current}
          onOpen={(r) => {
            closeDrawer(false);
            void openResult(r);
          }}
        />
        {listState === "loading" && <p className="label">Loading…</p>}
        {listState === "ready" && chats.length === 0 && <p className="label">No conversations yet.</p>}
        <ChatList
          chats={chats}
          current={current}
          onOpen={open}
          onAfterOpen={() => closeDrawer(false)}
          actions={chatActions}
          deleteBlocked={deleteBlocked}
          listArchive={listArchive}
          archiveTick={archiveTick}
          slot={actionsSlot}
          more={
            chatsCursor && (
              <button type="button" className="quiet" disabled={loadingChats} onClick={() => void moreChats()}>
                {loadingChats ? "Loading…" : "Show more"}
              </button>
            )
          }
        />
      </nav>
      <main className={empty ? "pane empty chat-home" : "pane"} inert={drawerOpen}>
        <div className="chat-topbar">
          <div className="chat-topbar-left">
            <button
              ref={drawerTriggerRef}
              type="button"
              className="quiet mobile-drawer-open"
              aria-label={empty ? "Chats — open sidebar" : "Open sidebar"}
              title={empty ? "Chats — open sidebar" : "Open sidebar"}
              aria-expanded={drawerOpen}
              aria-controls="chat-rail"
              onClick={() => setDrawerOpen(true)}
            >
              <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M4 6h16M4 12h16M4 18h16" />
              </svg>
              {empty && <span className="btn-label">Chats</span>}
            </button>
            {sidebarCollapsed && (
              <button
                type="button"
                className="quiet sidebar-toggle"
                aria-label="Expand sidebar"
                title="Expand sidebar"
                aria-expanded={!sidebarCollapsed}
                aria-controls="chat-rail"
                onClick={() => toggleSidebar(false)}
              >
                <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <path d="M9 4v16" />
                </svg>
              </button>
            )}
            {!empty && <h1 className="chat-topbar-title">{currentTitle}</h1>}
          </div>
          <div className="chat-topbar-actions">
            {(!empty || topbarStatus(run) !== "Ready") && (
              <span className="chat-topbar-status" aria-hidden="true" data-phase={run?.phase ?? "idle"}>
                {topbarStatus(run)}
              </span>
            )}
            <button
              type="button"
              className="quiet mobile-new-chat"
              aria-label={empty ? "New chat" : "Start new chat"}
              title="New chat"
              onClick={() => void startChat()}
            >
              <svg className="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M12 5v14M5 12h14" />
              </svg>
              {empty && <span className="btn-label">New chat</span>}
            </button>
          </div>
        </div>
        {banner && (
          <p className="notice" role="alert">
            {banner}
          </p>
        )}
        {signOutError && !settingsTab && !menuOpen && !drawerOpen && <p className="notice" role="alert">{signOutError}</p>}
        {turnsError && (
          <p className="notice" role="alert">
            History unavailable: {turnsError}
          </p>
        )}
        <div className={empty ? "write" : "conversation"}>
          {empty && (
            <>
              <AntaresSky className="sky" />
              <h1>What can I help with?</h1>
            </>
          )}
          {!empty && transcriptBlock}
          {extrasPanel}
          <DraftNotice sync={sync} />
          {composer}
          {empty && startersList}
          {limitMeta}
        </div>
      </main>
    </div>
  );
}

/** Known ratios as 6px labelled meters; unknown or unset denominators have no bar. */
function UsageMeters({ usage }: { usage: ChatUsage }) {
  const { budget, carriedTokens, windowTokens, spending } = usage;
  const rows: ReactNode[] = [];
  if (budget.limit !== null && budget.used !== null && budget.limit > 0) {
    const ratio = budget.used / budget.limit;
    rows.push(<Meter key="budget" label="Token limit across all chats" ratio={ratio} note={`${grouped(budget.used)} of ${grouped(budget.limit)} tokens`} nearly={budget.reached || ratio >= NEARLY_SPENT} />);
  }
  if (carriedTokens !== null && windowTokens !== null && windowTokens > 0) {
    const ratio = carriedTokens / windowTokens;
    rows.push(<Meter key="context" label="Context in use now" ratio={ratio} note={`${grouped(carriedTokens)} of ${grouped(windowTokens)} tokens`} nearly={ratio >= NEARLY_SPENT} />);
  }
  if (spending?.costsAvailable) {
    const money = (n: number) => rupiah(Math.round(n));
    const add = (key: string, label: string, spent: number | null, limit: number | null, minimum: boolean) => {
      if (spent === null || limit === null || limit <= 0) return;
      const ratio = spent / limit;
      rows.push(<Meter key={key} label={label} ratio={ratio} note={`${money(spent)} of ${money(limit)} estimated${minimum ? ", minimum" : ""}`} nearly={ratio >= 1} />);
    };
    add("day-warning", "Today estimated spend vs daily warning", spending.day.spent, spending.dailySoft, spending.day.minimum);
    add("month-warning", "Month estimated spend vs monthly warning", spending.month.spent, spending.monthlySoft, spending.month.minimum);
    add("day-limit", "Today estimated spend vs daily spending limit", spending.day.spent, spending.dailyHard, spending.day.minimum);
  }
  return rows.length ? <div className="usage-meters">{rows}</div> : null;
}

/** Optional money limits (#152): two warnings and one hard limit, in whole rupiah. Empty means none. */
function SpendingForm({ spending, onSaved }: { spending: Spending; onSaved: () => Promise<boolean> }) {
  const server = spendingFields(spending);
  const [v, setV] = useState(server);
  const base = useRef(server);
  const key = `${server.dailySoft}|${server.monthlySoft}|${server.dailyHard}`;
  useEffect(() => {
    const before = base.current;
    base.current = server;
    setV((typed) => reconcileSpending(before, server, typed));
  }, [key]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [status, setStatus] = useState("");
  const read = parseRupiah;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const l = { dailySoft: read(v.dailySoft), monthlySoft: read(v.monthlySoft), dailyHard: read(v.dailyHard) };
        if (l.dailySoft === undefined || l.monthlySoft === undefined || l.dailyHard === undefined) {
          setErr("Use whole rupiah amounts, or leave a field empty for no limit. Nothing was changed.");
          setStatus("");
          return;
        }
        setBusy(true);
        setErr("");
        setStatus("Saving…");
        void putSpending(l as { dailySoft: number | null; monthlySoft: number | null; dailyHard: number | null }).then(async (r) => {
          if (!r.ok) {
            setBusy(false);
            setStatus("");
            setErr("Could not save the limits. Nothing was changed.");
            return;
          }
          const readBack = await onSaved();
          setBusy(false);
          setStatus(readBack ? "Saved." : "Saved, but usage could not be read back.");
        });
      }}
    >
      <label>
        Daily warning (Rp, a warning only){" "}
        <input inputMode="numeric" disabled={busy} value={v.dailySoft} onChange={(e) => setV({ ...v, dailySoft: e.target.value })} />
      </label>{" "}
      <label>
        Monthly warning (Rp, a warning only){" "}
        <input inputMode="numeric" disabled={busy} value={v.monthlySoft} onChange={(e) => setV({ ...v, monthlySoft: e.target.value })} />
      </label>{" "}
      <label>
        Daily spending limit (Rp, refuses new messages){" "}
        <input inputMode="numeric" disabled={busy} value={v.dailyHard} onChange={(e) => setV({ ...v, dailyHard: e.target.value })} />
      </label>{" "}
      <button type="submit" disabled={busy}>
        {busy ? "Saving…" : "Save spending limits"}
      </button>
      {status && <p role="status">{status}</p>}
      {err && <p role="alert">{err}</p>}
    </form>
  );
}

/** Opt-in per-chat token limit. Empty means no limit; saving re-reads the usage so the stated state is the server's. */
function BudgetForm({ limit, onSaved }: { limit: number | null; onSaved: () => Promise<boolean> }) {
  const [text, setText] = useState(limit === null ? "" : grouped(limit));
  const [pending, setPending] = useState<"" | "save" | "remove">("");
  const [err, setErr] = useState("");
  const [status, setStatus] = useState("");
  useEffect(() => setText(limit === null ? "" : grouped(limit)), [limit]);
  const save = async (value: number | null, action: "save" | "remove") => {
    if (pending) return;
    setPending(action);
    setErr("");
    setStatus(action === "remove" ? "Removing…" : "Saving…");
    const r = await putBudget(value);
    if (!r.ok) {
      setPending("");
      setStatus("");
      setErr(`Could not save the limit. Use a whole number from ${grouped(MIN_BUDGET)} to ${grouped(MAX_BUDGET)}.`);
      return;
    }
    setText(r.value.limit === null ? "" : grouped(r.value.limit));
    const readBack = await onSaved();
    setPending("");
    setStatus(readBack ? "Saved." : "Saved, but usage could not be read back.");
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (pending) return;
        const v = parseLimitInput(text);
        if (v === undefined) {
          setErr(`Enter a whole number from ${grouped(MIN_BUDGET)} to ${grouped(MAX_BUDGET)}, or leave it empty for no limit. Nothing was changed.`);
          setStatus("");
          return;
        }
        void save(v, "save");
      }}
    >
      <label>
        Token limit across all your chats (empty = none){" "}
        <input inputMode="numeric" disabled={pending !== ""} value={text} onChange={(e) => setText(e.target.value)} />
      </label>{" "}
      <button type="submit" disabled={pending !== ""}>
        {pending === "save" ? "Saving…" : "Save limit"}
      </button>
      {limit !== null && (
        <button type="button" disabled={pending !== ""} onClick={() => void save(null, "remove")}>
          {pending === "remove" ? "Removing…" : "Remove limit"}
        </button>
      )}
      {status && <p role="status">{status}</p>}
      {err && <p role="alert">{err}</p>}
    </form>
  );
}

/** An assistant reply: its text, then any media it generated. Media is shown from history only, where the server has
 * sealed each file's location into an id; a live reply's tags are just taken out of the text. */
function AssistantBody({ text, streaming, media = true }: { text: string; streaming: boolean; media?: boolean }) {
  const m = useMemo(() => splitMedia(text), [text]);
  // A split MEDIA prefix at the very end of a live delta is not prose; it is held back until the marker completes.
  const shown = streaming ? m.text.replace(/(^|\s)MED(?:I(?:A:?)?)?$/, "") : m.text;
  const hasMedia = media && !streaming && m.ids.some((id) => /^(image|audio|video)-/.test(id));
  const hasText = shown.trim() !== "";
  const body = hasText ? <MessageBody text={shown} streaming={streaming} /> : null;
  if (!hasMedia) return body;
  return (
    <div className="assistant-media" data-media="reply">
      {body}
      <GeneratedMedia ids={m.ids} />
    </div>
  );
}
