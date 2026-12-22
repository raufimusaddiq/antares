import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { describeCode, describePrice, getChatModel, getModels, getModelVisibility, putChatModel, putModelVisibility, type ModelCatalog, type ModelChoice, type ModelEntry } from "./chatApi";
import { grouped } from "./format";

/** This chat's saved model: not read yet, unreadable (the choice shown may not be the saved one), or known (null = the default). */
type SavedChoice = { kind: "unread" } | { kind: "unreadable" } | { kind: "known"; choice: ModelChoice | null };

/** The catalogue read: at rest, failed (the earlier list stays), or in flight, remembering whether it follows a failure. */
type ListRead = { kind: "idle" } | { kind: "failed" } | { kind: "loading"; failedBefore: boolean };

/**
 * Model picker for one chat (PRD LLM-001..007, CTX-004, issue #115). The models and their metadata
 * come from the model list (LiteRouter); a model whose provider the assistant cannot use is shown but cannot
 * be chosen, the reasoning control offers only the levels the catalogue publishes for that model and
 * the assistant accepts, a service tier is never offered (the reason is shown), and anything the
 * catalogue did not publish reads "unknown". Hiding a model changes only this account's own list.
 */
export function ModelPicker({
  chatId,
  disabled,
  onChanged,
  draftChoice = null,
  onDraftChange,
  reloadTick = 0,
}: {
  chatId: string | null;
  disabled: boolean;
  onChanged?: () => void;
  draftChoice?: ModelChoice | null;
  onDraftChange?: (next: ModelChoice | null) => void;
  reloadTick?: number;
}) {
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [saved, setSaved] = useState<SavedChoice>(() => (chatId === null ? { kind: "known", choice: draftChoice } : { kind: "unread" }));
  const choice = chatId === null ? draftChoice : saved.kind === "known" ? saved.choice : undefined; // undefined = not read yet, or unreadable
  const readFailed = chatId !== null && saved.kind === "unreadable";
  const [query, setQuery] = useState("");
  const [msg, setMsg] = useState("");
  const [showHidden, setShowHidden] = useState(false);
  // A catalogue read that failed (the list on screen, if any, is the earlier one) and a chat setting that could not be read.
  const [listRead, setListRead] = useState<ListRead>({ kind: "idle" });
  const loading = listRead.kind === "loading";
  const loadFailed = listRead.kind === "failed" || (listRead.kind === "loading" && listRead.failedBefore);
  const [readTick, setReadTick] = useState(0);
  // The open picker floats over the conversation: Escape or a press outside it closes it, like the account menu.
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDetailsElement | null>(null);
  const place = useCallback(() => {
    const d = box.current;
    if (!d?.open) return;
    const menu = d.querySelector<HTMLElement>(".model-menu");
    const summary = d.querySelector<HTMLElement>("summary");
    const composer = d.closest<HTMLElement>(".composer");
    if (!menu || !summary || !composer) return;
    const vv = window.visualViewport;
    const vTop = vv ? vv.offsetTop : 0;
    const vBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
    const vLeft = vv ? vv.offsetLeft : 0;
    const vRight = vv ? vv.offsetLeft + vv.width : window.innerWidth;
    const sr = summary.getBoundingClientRect();
    const cr = composer.getBoundingClientRect();
    if (!sr.height && !cr.width) return;
    const topbar = document.querySelector<HTMLElement>(".chat-topbar");
    const topBound = Math.max(vTop, topbar ? topbar.getBoundingClientRect().bottom : vTop) + 8;
    const clearance = 8;
    const aboveBottom = sr.top - clearance;
    const belowTop = sr.bottom + clearance;
    const aboveSpace = Math.max(0, aboveBottom - topBound);
    const belowSpace = Math.max(0, vBottom - clearance - belowTop);
    const placeBelow = belowSpace > aboveSpace;
    const maxHeight = Math.max(0, Math.min(30 * 16, placeBelow ? belowSpace : aboveSpace));
    const width = Math.max(0, Math.min(cr.width, vRight - vLeft - clearance * 2));
    const left = Math.min(Math.max(cr.left, vLeft + clearance), Math.max(vLeft + clearance, vRight - clearance - width));
    Object.assign(menu.style, {
      position: "fixed",
      left: `${Math.round(left)}px`,
      right: "auto",
      bottom: "auto",
      width: `${Math.round(width)}px`,
      maxHeight: `${Math.floor(maxHeight)}px`,
      top: "0px",
    });
    const height = menu.offsetHeight;
    const top = placeBelow ? belowTop : Math.max(topBound, aboveBottom - height);
    menu.style.top = `${Math.round(top)}px`;
  }, []);
  useEffect(() => {
    const away = (e: Event) => {
      const d = box.current;
      if (!d?.open) return;
      if (e.type === "keydown" ? (e as KeyboardEvent).key !== "Escape" : d.contains(e.target as Node)) return;
      d.open = false;
      setOpen(false);
      if (e.type === "keydown") d.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", away);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", away);
    };
  }, []);
  useLayoutEffect(() => {
    if (open) place();
  }, [open, place, catalog, query, showHidden, msg, choice]);
  useEffect(() => {
    if (!open) return;
    const d = box.current;
    const composer = d?.closest<HTMLElement>(".composer");
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };
    place();
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    if (ro) {
      if (composer) ro.observe(composer);
      const menu = d?.querySelector(".model-menu");
      if (menu) ro.observe(menu);
    }
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      ro?.disconnect();
    };
  }, [open, place]);
  // Only the newest catalogue request may answer: an older one that lands last must not replace it.
  const loadSeq = useRef(0);

  // Every response is applied only if it belongs to this chat and is the newest request for it. A save
  // that resolves after the chat changed, or after a newer save or read, is dropped: it must never show
  // as another chat's model, nor be sent back as that chat's provider/model.
  const gen = useRef(0);
  const chat = useRef<string | null>(chatId);
  chat.current = chatId;
  // The choice the next change builds on. It moves when a change is requested (not when its response
  // arrives), so two quick changes compose instead of the second overwriting the first from stale state.
  const want = useRef<ModelChoice | null | undefined>(chatId === null ? draftChoice : undefined);
  // Writes for a chat go out one at a time, in the order made, through a queue that belongs to the CHAT
  // and outlives chat switches (A -> B -> A reuses A's queue), so a write still queued for A can never be
  // overtaken by a later write for A. Each write carries the whole choice, so a write that a newer one for
  // the same chat has superseded before it was dispatched is skipped: the newest write is what the server keeps.
  const queues = useRef(new Map<string, Promise<unknown>>());
  const newest = useRef(new Map<string, number>());
  const counter = useRef(0);
  const enqueue = (forChat: string, job: () => Promise<void>) => {
    queues.current.set(forChat, (queues.current.get(forChat) ?? Promise.resolve()).then(job));
  };

  useEffect(() => {
    gen.current += 1;
    if (chatId === null) {
      want.current = draftChoice;
      setSaved({ kind: "known", choice: draftChoice });
      setMsg("");
      return;
    }
    const mine = gen.current;
    want.current = undefined;
    setSaved({ kind: "unread" });
    setMsg("");
    // The read waits behind this chat's own pending writes, so it reports the choice they leave.
    enqueue(chatId, async () => {
      const r = await getChatModel(chatId);
      if (gen.current !== mine || chat.current !== chatId) return;
      want.current = r.ok ? r.value.choice : undefined;
      setSaved(r.ok ? { kind: "known", choice: r.value.choice } : { kind: "unreadable" });
    });
    return () => {
      gen.current += 1; // a read still in flight for the old chat is now stale
    };
  }, [chatId, readTick, reloadTick]);

  useEffect(() => {
    if (chatId === null) {
      want.current = draftChoice;
      setSaved({ kind: "known", choice: draftChoice });
    }
  }, [chatId, draftChoice]);

  const load = (refresh: boolean) => {
    const mine = ++loadSeq.current;
    setListRead((was) => ({ kind: "loading", failedBefore: was.kind === "failed" || (was.kind === "loading" && was.failedBefore) }));
    void getModels(refresh).then((r) => {
      if (mine !== loadSeq.current) return; // a newer request owns the answer
      setListRead(r.ok ? { kind: "idle" } : { kind: "failed" });
      if (r.ok) {
        if (hiddenPending.current === 0) hiddenWant.current = new Set(r.value.providers.flatMap((p) => p.models).filter((m) => m.hidden).map((m) => m.id));
        setCatalog(hiddenWant.current && hiddenPending.current > 0 ? withHidden(r.value, hiddenWant.current) : r.value);
        setMsg("");
      } else {
        // The list already on screen stays choosable (the server validates every pick); the failure is stated, never hidden.
        setMsg(describeCode(r.code));
      }
    });
  };

  /** next = the choice after this change, or null to reset. */
  const change = (next: ModelChoice | null) => {
    if (chatId === null) {
      want.current = next;
      setSaved({ kind: "known", choice: next });
      setMsg("");
      onDraftChange?.(next);
      return;
    }
    const forChat = chatId;
    want.current = next;
    gen.current += 1;
    const seq = ++counter.current;
    newest.current.set(forChat, seq);
    const body = next ? { model: next.model, reasoningEffort: next.reasoningEffort || undefined } : { reset: true as const };
    const current = () => newest.current.get(forChat) === seq && chat.current === forChat;
    enqueue(forChat, async () => {
      if (newest.current.get(forChat) !== seq) return; // superseded before it was sent
      const r = await putChatModel(forChat, body);
      if (!current()) return; // a newer write for this chat exists, or the chat is not on screen
      if (r.ok) {
        want.current = r.value.choice;
        setSaved({ kind: "known", choice: r.value.choice });
        setMsg("");
        onChanged?.(); // what the chat can accept (images) follows its model
      } else {
        setMsg(describeCode(r.code));
        const back = await getChatModel(forChat); // the failed change is not the saved one: show what the server holds
        if (current() && back.ok) {
          want.current = back.value.choice;
          setSaved({ kind: "known", choice: back.value.choice });
        }
      }
    });
  };
  const patch = (p: Partial<ModelChoice>) => {
    const base = chatId === null ? (want.current ?? draftChoice) : want.current;
    if (base) change({ ...base, ...p });
  };

  // The account's hidden set. Every change updates the intended set at once and the PUTs go out one at
  // a time, each carrying the intended set as it is when it is sent, so two quick changes compose
  // (hide A then B keeps both) and a late answer for the first cannot bring A back. The set belongs to
  // the account, not to a chat, so a chat switch does not touch it.
  const hiddenWant = useRef<Set<string> | null>(null);
  const hiddenQueue = useRef<Promise<unknown>>(Promise.resolve());
  const hiddenPending = useRef(0);
  const showHiddenSet = (ids: Set<string>) => setCatalog((c) => c && withHidden(c, ids));

  const setHidden = (id: string, hide: boolean) => {
    const next = new Set(hiddenWant.current ?? (catalog?.providers ?? []).flatMap((p) => p.models).filter((m) => m.hidden).map((m) => m.id));
    if (hide) next.add(id);
    else next.delete(id);
    hiddenWant.current = next;
    showHiddenSet(next);
    hiddenPending.current += 1;
    hiddenQueue.current = hiddenQueue.current.then(async () => {
      const r = await putModelVisibility([...(hiddenWant.current ?? next)]);
      hiddenPending.current -= 1;
      if (r.ok) {
        setMsg("");
        if (hiddenPending.current === 0) {
          hiddenWant.current = new Set(r.value.hidden);
          showHiddenSet(hiddenWant.current);
        }
        return;
      }
      setMsg(describeCode(r.code));
      if (hiddenPending.current === 0) {
        // Show what the server holds, not the change that failed.
        const back = await getModelVisibility();
        if (back.ok && hiddenPending.current === 0) {
          hiddenWant.current = new Set(back.value.hidden);
          showHiddenSet(hiddenWant.current);
        }
      }
    });
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (catalog?.providers ?? []).map((p) => ({ ...p, models: p.models.filter((m) => (showHidden || !m.hidden || m.id === choice?.model) && (!q || `${p.name} ${m.id}`.toLowerCase().includes(q))) }));
  }, [catalog, query, showHidden, choice?.model]);
  const catalogueModels = catalog?.providers.flatMap((p) => p.models) ?? [];
  const catalogueEmpty = catalog !== null && catalogueModels.length === 0;
  const queryText = query.trim();
  const visibleGroups = shown.filter((p) => p.models.length > 0 || (!p.available && (catalog?.providers.find((o) => o.slug === p.slug)?.models.length ?? 0) === 0));
  const hiddenMatches = !showHidden && queryText !== "" && (catalog?.providers ?? []).some((p) => p.models.some((m) => m.hidden && `${p.name} ${m.id}`.toLowerCase().includes(queryText.toLowerCase())));
  const allHidden = !showHidden && catalogueModels.length > 0 && catalogueModels.every((m) => m.hidden);

  // The chip beside the composer (#164): the saved model and effort, or the assistant's default named as such.
  // "Model:" stays in the text (and so the accessible name) as a prefix the phone layout can hide: on a narrow chip
  // the model name, not the label, must win the space.
  const name =
    choice === undefined
      ? ""
      : choice
        ? `${choice.model}${choice.reasoningEffort ? ` · ${choice.reasoningEffort} effort` : ""}`
        : catalog?.default
          ? `Default (${catalog.default.model})`
          : "Default";
  const current = catalog?.providers.flatMap((p) => p.models).find((m) => m.id === choice?.model);

  return (
    <details
      ref={box}
      className="usage model-picker"
      onToggle={(e) => {
        const next = e.currentTarget.open;
        setOpen(next);
        if (next) {
          const menu = e.currentTarget.querySelector<HTMLElement>(".model-menu");
          if (menu) menu.scrollTop = 0;
          load(true);
          place();
        }
      }}
    >
      <summary title={name || undefined}>
        {name ? (
          <>
            <span className="model-prefix">Model: </span>
            <span className="model-choice">
              {choice === null && catalog?.default ? (
                <>
                  <span className="model-default-short">Default</span>
                  <span className="model-default-full">{name}</span>
                </>
              ) : (
                name
              )}
            </span>
          </>
        ) : (
          "Model"
        )}
      </summary>
      {/* A popover above the chip with its own scroll: a long catalogue never pushes the composer off screen. */}
      <div className="model-menu">
      {readFailed && (
        <p role="alert">
          This chat's model could not be read, so the choice shown may not be the saved one.{" "}
          <button type="button" onClick={() => setReadTick((n) => n + 1)}>Retry</button>
        </p>
      )}
      {msg && (
        <p role="alert">
          {msg}
          {catalog && loadFailed ? " The list below may be out of date." : ""}{" "}
          {loadFailed && (
            <button type="button" disabled={loading} onClick={() => load(true)}>Retry</button>
          )}
        </p>
      )}
      {!catalog && !msg && <p>Loading models…</p>}
      {catalog && (
        <>
          <label>
            Search models <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <label>
            <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> Show hidden models
          </label>
          {disabled && <p>A reply is running. The choice applies to your next message.</p>}
          {catalog.fetchedAt && (
            <p>
              <small>
                Model list from LiteRouter, read {catalog.fetchedAt}
                {catalog.stale ? ". It could not be refreshed, so it may be out of date." : "."}
              </small>
            </p>
          )}
          {choice !== undefined && name && <p className="model-current">Current model: {name}</p>}
          {catalogueEmpty && <p>The catalogue lists no models for this assistant.</p>}
          {!catalogueEmpty && visibleGroups.every((p) => p.models.length === 0) && (
            <p className="label">
              {queryText !== ""
                ? hiddenMatches
                  ? "No visible models match your search. Check Show hidden models to include hidden models."
                  : "No models match your search."
                : allHidden
                  ? "All models are hidden. Check Show hidden models to see them."
                  : "No models are available to show."}
            </p>
          )}
          {visibleGroups.map((p) => (
            <fieldset key={p.slug}>
              <legend>
                {p.name}
                {!p.available && " (unavailable)"}
              </legend>
              {!p.available && p.reason && <p>{p.reason}</p>}
              {p.models.map((m) => (
                <div key={m.id} className="model-row">
                  <label>
                    <input
                      type="radio"
                      name="model"
                      disabled={!m.available}
                      checked={choice?.model === m.id}
                      onChange={() => change({ provider: p.slug, model: m.id, reasoningEffort: "", serviceTier: "" })}
                    />{" "}
                    {m.id}
                    {!m.available && " (unavailable)"}
                  </label>{" "}
                  <button type="button" aria-label={`${m.hidden ? "Show" : "Hide"} ${m.id}`} onClick={() => setHidden(m.id, !m.hidden)}>
                    {m.hidden ? "Show" : "Hide"}
                  </button>{" "}
                  <small>{badges(m)}</small>
                </div>
              ))}
            </fieldset>
          ))}
          {choice && current && (
            <div>
              {current.reasoningEfforts.length > 0 && (
                <label>
                  Reasoning effort{" "}
                  <select
                    value={choice.reasoningEffort}
                    onChange={(e) => patch({ reasoningEffort: e.target.value })}
                  >
                    <option value="">Default</option>
                    {current.reasoningEfforts.map((x) => (
                      <option key={x} value={x}>
                        {x}
                      </option>
                    ))}
                  </select>
                </label>
              )}{" "}
              <p>
                <small>
                  {current.reasoning === true && current.reasoningEfforts.length === 0 ? "This model reasons, but the catalogue does not publish its levels, so none can be chosen. " : ""}
                  Service tier: not offered{catalog.unsupported.serviceTier ? ` (${catalog.unsupported.serviceTier})` : ""}.
                </small>
              </p>
            </div>
          )}
          {choice && <button type="button" onClick={() => change(null)}>Use the default model</button>}
        </>
      )}
      </div>
    </details>
  );
}

/** One line of metadata for a model; anything the catalogue did not publish is "unknown". */
function badges(m: ModelEntry): string {
  const kinds = (l: string[]) => (l.length ? l.join(", ") : "unknown");
  return [
    `Input: ${m.modalities ? kinds(m.modalities.input) : "unknown"}`,
    `Output: ${m.modalities ? kinds(m.modalities.output) : "unknown"}`,
    `Reasoning: ${m.reasoning === null ? "unknown" : m.reasoning ? "yes" : "no"}`,
    `Context window: ${m.contextWindow === null ? "unknown" : `${grouped(m.contextWindow)} tokens`}`,
    mediaPrice(m) ?? describePrice(m.price),
    ...(m.deprecated ? ["Being retired: still works for now"] : []),
  ].join(" · ");
}

const withHidden = (c: ModelCatalog, ids: Set<string>): ModelCatalog => ({
  ...c,
  providers: c.providers.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m, hidden: ids.has(m.id) })) })),
});

/** LiteRouter's API prices models per token and reports 0 for an image, video or speech model, whose price is on its
 * catalogue page instead. That 0 is not the price, so it is not shown; a model LiteRouter marks free stays "free". */
export function mediaPrice(m: ModelEntry): string | null {
  if (m.price?.free) return null;
  const out = m.modalities?.output ?? [];
  return out.some((k) => k !== "text") ? "Price: not listed" : null;
}
