import { useState } from "react";
import { changeChat, describeCode, type ChatSummary } from "./chatApi";

// The per-chat Visualize toggle (#153, LLM-008). On, this chat's next messages tell the assistant it may add a chart,
// table or card; what it sends is still checked and rendered by the safe renderer (web/src/openui). Saved on the
// server per chat; the checkbox shows what the server stored, not what was clicked.
// onSaving receives each pending save, so Chat can hold sending until it settles: no run reads a half-changed setting.
export function VisualizeToggle({
  chat,
  onChanged,
  onSaving,
  busy: controlledBusy,
  error: controlledError,
  onToggle,
}: {
  chat: ChatSummary;
  onChanged?: (c: ChatSummary) => void;
  onSaving?: (p: Promise<{ ok: boolean }>) => void;
  busy?: boolean;
  error?: string;
  onToggle?: (next: boolean) => void;
}) {
  const [ownBusy, setOwnBusy] = useState(false);
  const [ownError, setOwnError] = useState("");
  const busy = onToggle ? Boolean(controlledBusy) : ownBusy;
  const error = onToggle ? (controlledError ?? "") : ownError;
  return (
    <label className="visualize-toggle">
      <input
        type="checkbox"
        checked={chat.visualize}
        disabled={busy}
        onChange={async (e) => {
          const next = e.target.checked;
          if (onToggle) {
            onToggle(next);
            return;
          }
          setOwnBusy(true);
          setOwnError("");
          const pending = changeChat(chat.id, { visualize: next });
          onSaving?.(pending);
          const r = await pending;
          setOwnBusy(false);
          if (r.ok) onChanged?.(r.value);
          else setOwnError(describeCode(r.code));
        }}
      />{" "}
      Visualize: charts, tables and cards in replies (this chat, from the next message)
      {error && <span role="alert"> {error}</span>}
    </label>
  );
}

/** The toggle for the chat on screen: from the loaded list, or (opened from a search result on a later page) the chat
 * that search read by id. Nothing is shown when neither is known. */
export function OpenChatVisualize({
  chat,
  onChanged,
  onSaving,
  busy,
  error,
  onToggle,
}: {
  chat: ChatSummary | undefined;
  onChanged?: (c: ChatSummary) => void;
  onSaving?: (p: Promise<{ ok: boolean }>) => void;
  busy?: boolean;
  error?: string;
  onToggle?: (next: boolean) => void;
}) {
  return chat ? <VisualizeToggle chat={chat} onChanged={onChanged} onSaving={onSaving} busy={busy} error={error} onToggle={onToggle} /> : null;
}
