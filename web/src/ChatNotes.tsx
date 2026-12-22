import { useEffect, useRef, useState } from "react";
import { Panel } from "./Panel";
import { describeCode, getChatNotes, putChatNotes, type ChatNotes } from "./chatApi";

export function ChatNotesPanel({ chatId }: { chatId: string }) {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<ChatNotes | null>(null);
  const [loadedChat, setLoadedChat] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const chatRef = useRef(chatId);
  chatRef.current = chatId;
  const editSeq = useRef(0);
  const chatSeq = useRef(0);
  const readSeq = useRef(0);

  useEffect(() => {
    chatSeq.current += 1;
    editSeq.current += 1;
    readSeq.current += 1;
    setNotes(null);
    setLoadedChat(null);
    setDraft("");
    setError("");
    setStatus("");
    setSaving(false);
  }, [chatId]);

  useEffect(() => {
    if (!open) return;
    const current = loadedChat === chatId ? notes : null;
    if (current && draft !== current.text) return; // a dirty draft for this chat survives closing the disclosure
    const chatAt = chatSeq.current;
    const editAt = editSeq.current;
    const read = ++readSeq.current;
    let live = true;
    setError("");
    void getChatNotes(chatId).then((r) => {
      if (!live || chatAt !== chatSeq.current || read !== readSeq.current || editAt !== editSeq.current) return;
      if (r.ok) {
        setNotes(r.value);
        setLoadedChat(chatId);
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
    const chat = chatId;
    const chatAt = chatSeq.current;
    const edit = ++editSeq.current;
    setSaving(true);
    setStatus("Saving…");
    setError("");
    const r = await putChatNotes(chat, draft);
    if (chat !== chatRef.current || chatAt !== chatSeq.current || edit !== editSeq.current) return;
    setSaving(false);
    if (r.ok) {
      setNotes(r.value);
      setLoadedChat(chat);
      setDraft(r.value.text);
      setStatus("Saved.");
    } else {
      setStatus("");
      setError(describeCode(r.code));
    }
  };

  const current = loadedChat === chatId ? notes : null;

  return (
    <Panel page={false} className="notes-panel" title="Chat notes" onToggle={setOpen}>
      {open && (
        <>
          {error && <p role="alert">{error}</p>}
          {!current && !error ? (
            <p className="label">Loading…</p>
          ) : (
            current && (
              <>
                {current.plan && (
                  <div className="notes-plan">
                    <strong>Plan</strong>
                    <pre className="plain">{current.plan}</pre>
                  </div>
                )}
                {current.tasks.length > 0 && (
                  <ul className="notes-tasks">
                    {current.tasks.map((t, i) => (
                      <li key={i}>
                        {t.done && (
                          <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M20 6 9 17l-5-5" />
                          </svg>
                        )}
                        <span className="sr">{t.done ? "Done: " : "Pending: "}</span>
                        {t.text}
                      </li>
                    ))}
                  </ul>
                )}
                <label>
                  Notes <textarea value={draft} maxLength={16384} readOnly={saving} onChange={(e) => { editSeq.current += 1; setDraft(e.target.value); }} />
                </label>
                <button type="button" disabled={saving || draft === current.text} onClick={() => void save()}>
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
