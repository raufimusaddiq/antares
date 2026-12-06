import { useEffect, useState } from "react";
import { Panel } from "./Panel";
import { describeCode, getChatNotes, putChatNotes, type ChatNotes } from "./chatApi";

export function ChatNotesPanel({ chatId }: { chatId: string }) {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<ChatNotes | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    setNotes(null);
    setDraft("");
    setError("");
    setStatus("");
  }, [chatId]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setError("");
    void getChatNotes(chatId).then((r) => {
      if (!live) return;
      if (r.ok) {
        setNotes(r.value);
        setDraft(r.value.text);
      } else {
        setError(describeCode(r.code));
      }
    });
    return () => {
      live = false;
    };
  }, [open, chatId]);

  const save = async () => {
    setSaving(true);
    setStatus("Saving…");
    setError("");
    const r = await putChatNotes(chatId, draft);
    setSaving(false);
    if (r.ok) {
      setNotes(r.value);
      setDraft(r.value.text);
      setStatus("Saved.");
    } else {
      setStatus("");
      setError(describeCode(r.code));
    }
  };

  return (
    <Panel page={false} className="notes-panel" title="Chat notes" onToggle={setOpen}>
      {open && (
        <>
          {error && <p role="alert">{error}</p>}
          {!notes && !error ? (
            <p className="label">Loading…</p>
          ) : (
            notes && (
              <>
                {notes.plan && (
                  <div className="notes-plan">
                    <strong>Plan</strong>
                    <pre className="plain">{notes.plan}</pre>
                  </div>
                )}
                {notes.tasks.length > 0 && (
                  <ul className="notes-tasks">
                    {notes.tasks.map((t, i) => (
                      <li key={i}>
                        <span aria-hidden="true">{t.done ? "✓" : "○"}</span> {t.text}
                      </li>
                    ))}
                  </ul>
                )}
                <label>
                  Notes <textarea value={draft} maxLength={16384} readOnly={saving} onChange={(e) => setDraft(e.target.value)} />
                </label>
                <button type="button" disabled={saving || draft === notes.text} onClick={() => void save()}>
                  Save notes
                </button>
                {status && <p role="status">{status}</p>}
              </>
            )
          )}
        </>
      )}
    </Panel>
  );
}
