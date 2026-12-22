import { Panel } from "./Panel";
import { formatDay } from "./format";
import { useEffect, useRef, useState } from "react";
import { deleteMemoryEpisode, describeCode, getCapabilities, getMemory, getPersonality, putMemory, putPersonality, toggleSkill, type Inventory, type Memory } from "./chatApi";

// Memory & Skills (#111, PRD §26.1 Memory/knowledge and Persona, KNOW-001..007). Everything here is the caller's own
// workspace: what the assistant remembers (read only, #248: read from the workspace by the provisioning helper, as
// the assistant offers no memory route), its installed skills (read-only), and the caller's own additional instructions,
// applied from the next message.
// Read only while the panel is open.

export function MemorySkillsPanel({ page = false }: { page?: boolean } = {}) {
  const [open, setOpen] = useState(page);
  const [inv, setInv] = useState<Inventory | null>(null);
  const [invError, setInvError] = useState("");
  const [skillActionError, setSkillActionError] = useState("");
  const [memory, setMemory] = useState<Memory | null>(null);
  const [memoryError, setMemoryError] = useState("");
  const [query, setQuery] = useState("");
  const [text, setText] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [max, setMax] = useState(2000);
  const [status, setStatus] = useState("");
  const [personalityError, setPersonalityError] = useState("");
  const [saving, setSaving] = useState(false);
  const [editingMem, setEditingMem] = useState(false);
  const [memDraft, setMemDraft] = useState("");
  const [memSaving, setMemSaving] = useState(false);
  const [memStatus, setMemStatus] = useState("");
  const [skillBusy, setSkillBusy] = useState("");
  const seq = useRef(0); // orders reads and writes of the instructions: only the newest one's answer is applied
  const memSeq = useRef(0);
  const capSeq = useRef(0);
  const savingRef = useRef(false);

  const readMemory = async () => {
    const mine = ++memSeq.current;
    setMemory(null);
    setMemoryError("");
    const r = await getMemory();
    if (mine !== memSeq.current) return;
    if (r.ok) setMemory(r.value);
    else setMemoryError(describeCode(r.code));
  };

  const readCapabilities = async () => {
    const mine = ++capSeq.current;
    setInv(null);
    setInvError("");
    setSkillActionError("");
    const r = await getCapabilities();
    if (mine !== capSeq.current) return;
    if (r.ok) setInv(r.value);
    else setInvError(describeCode(r.code));
  };

  const readPersonality = async () => {
    // A save still pending owns the box: no read replaces the edit it is sending, and if it fails the edit stays to retry.
    if (savingRef.current) return;
    setPersonalityError("");
    // Until this read succeeds there is no baseline, so Save stays off: stale text cannot overwrite another session.
    setSaved(null);
    const mine = ++seq.current;
    const r = await getPersonality();
    if (mine !== seq.current) return; // a later read or a save since then has the newer answer
    if (r.ok) {
      setText(r.value.text);
      setSaved(r.value.text);
      setMax(r.value.max);
    } else {
      setStatus("");
      setPersonalityError(describeCode(r.code));
    }
  };

  useEffect(() => {
    if (!open) return;
    void readMemory();
    void readCapabilities();
    void readPersonality();
    return () => {
      memSeq.current += 1;
      capSeq.current += 1;
      seq.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const save = async () => {
    setSaving(true); // the editor is read-only until the server answers, so nothing typed meanwhile is overwritten
    savingRef.current = true;
    setStatus("Saving…");
    ++seq.current; // any read already in flight is older than this write: its answer is dropped
    const r = await putPersonality(text);
    ++seq.current; // and so is any read that started while the write was pending
    savingRef.current = false;
    setSaving(false);
    if (r.ok) {
      setText(r.value.text);
      setSaved(r.value.text); // what the server stored, not what was typed
      setStatus(r.value.text ? "Saved. It applies from your next message." : "Cleared. Your next message carries no extra instructions.");
    } else setStatus(`Not saved: ${describeCode(r.code)}`);
  };

  const saveMemory = async () => {
    setMemSaving(true);
    setMemStatus("Saving notes…");
    const r = await putMemory(memDraft);
    setMemSaving(false);
    if (r.ok) {
      setMemory(r.value);
      setEditingMem(false);
      setMemStatus("Memory notes saved.");
    } else {
      setMemStatus(`Not saved: ${describeCode(r.code)}`);
    }
  };

  const forgetEpisode = async (id: string) => {
    if (!window.confirm("Forget this remembered session? This cannot be undone.")) return;
    const r = await deleteMemoryEpisode(id);
    if (r.ok) {
      setMemory((prev) => (prev ? { ...prev, episodes: (prev.episodes ?? []).filter((ep) => ep.id !== id) } : prev));
      setMemStatus("Session forgotten.");
    } else {
      setMemStatus(describeCode(r.code));
    }
  };

  const onToggleSkill = async (name: string, next: boolean) => {
    setSkillBusy(name);
    setSkillActionError("");
    const r = await toggleSkill(name, next);
    setSkillBusy("");
    if (r.ok) {
      const refreshed = await getCapabilities();
      if (refreshed.ok) setInv(refreshed.value);
    } else {
      setSkillActionError(describeCode(r.code));
    }
  };

  const skillsRow = inv?.capabilities.find((c) => c.id === "skills");
  const q = query.trim().toLowerCase();
  const skills = (inv?.skills ?? []).filter((s) => !q || `${s.name} ${s.category} ${s.description}`.toLowerCase().includes(q));

  return (
    <Panel page={page} className="memory-panel" title="Memory & Skills" onToggle={setOpen}>
      {open && (
        <>
          <h3>Memory</h3>
          {memoryError ? (
            <p className="notice" role="alert">
              {memoryError}{" "}
              <button type="button" className="quiet" onClick={() => void readMemory()}>
                Try again
              </button>
            </p>
          ) : !memory ? (
            <p className="label">Loading…</p>
          ) : (
            <>
              <MemoryList title="About you" entries={memory.user} partial={memory.partial.includes("user")} empty="Nothing remembered about you yet." />
              <MemoryList title="The assistant's notes" entries={memory.memory} partial={memory.partial.includes("memory")} empty="No notes yet." />
              {memory.editable && !editingMem && (
                <button
                  type="button"
                  className="quiet"
                  onClick={() => {
                    setMemDraft(memory.raw ?? "");
                    setEditingMem(true);
                    setMemStatus("");
                  }}
                >
                  Edit notes
                </button>
              )}
              {editingMem && (
                <div className="memory-editor">
                  <label>
                    Memory notes (Markdown)
                    <textarea value={memDraft} maxLength={32768} readOnly={memSaving} onChange={(e) => setMemDraft(e.target.value)} />
                  </label>
                  <div className="actions">
                    <button type="button" disabled={memSaving} onClick={() => void saveMemory()}>
                      Save notes
                    </button>{" "}
                    <button type="button" className="quiet" disabled={memSaving} onClick={() => setEditingMem(false)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {(memory.episodes ?? []).length > 0 && (
                <>
                  <h4>Recent remembered sessions</h4>
                  <ul className="memory-episodes">
                    {(memory.episodes ?? []).map((ep) => (
                      <li key={ep.id}>
                        <div>
                          {ep.date && <span className="label">{formatDay(ep.date)} · </span>}
                          <span>{ep.summary.trim() || ep.id}</span>
                          {ep.status && <span className="label"> · {ep.status}</span>}
                        </div>
                        <button type="button" className="quiet" onClick={() => void forgetEpisode(ep.id)} aria-label={`Forget ${ep.summary.trim() || formatDay(ep.date) || ep.id}`}>
                          Forget
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {memStatus && <p role="status">{memStatus}</p>}
            </>
          )}
          <p className="label">The assistant updates memory as you chat; you can also edit its notes or forget sessions above.</p>

          <h3>Skills</h3>
          {invError ? (
            <p className="notice" role="alert">
              {invError}{" "}
              <button type="button" className="quiet" onClick={() => void readCapabilities()}>
                Try again
              </button>
            </p>
          ) : !inv ? (
            <p className="label">Loading…</p>
          ) : !skillsRow?.available ? (
            <p className="label">No skills are available{skillsRow?.reason ? `: ${skillsRow.reason}` : "."}</p>
          ) : (
            <>
              {skillActionError && (
                <p className="notice" role="alert">
                  {skillActionError}
                </p>
              )}
              <label>
                Search skills <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} />
              </label>
              {skills.length === 0 ? (
                <p className="label">No skill matches.</p>
              ) : (
                <ul className="skills">
                  {skills.map((s) => {
                    const missingTools = s.missingTools ?? [];
                    const missingBins = s.missing ?? [];
                    const unavailable = missingTools.length > 0 || missingBins.length > 0;
                    const reqParts: string[] = [];
                    if (missingTools.length > 0) reqParts.push(`needs tools: ${missingTools.join(", ")}`);
                    if (missingBins.length > 0) reqParts.push(`needs binaries: ${missingBins.join(", ")}`);
                    return (
                      <li key={s.name} className="skill-row" data-unavailable={unavailable ? "true" : undefined}>
                        <div className="skill-head">
                          <div>
                            <strong>{s.name}</strong>
                            {s.category && <span className="label"> · {s.category}</span>}
                          </div>
                          {s.toggleable && typeof s.enabled === "boolean" && (
                            <button
                              type="button"
                              className="quiet"
                              aria-label={`${s.enabled ? "Disable" : "Enable"} ${s.name}`}
                              disabled={skillBusy === s.name || (unavailable && !s.enabled)}
                              onClick={() => void onToggleSkill(s.name, !s.enabled)}
                            >
                              {s.enabled ? "Disable" : "Enable"}
                            </button>
                          )}
                        </div>
                        {s.description && <p>{s.description}</p>}
                        {unavailable && <p className="label skill-req">Unavailable · {reqParts.join(" · ")}</p>}
                      </li>
                    );
                  })}
                </ul>
              )}
              {!skills.some((s) => s.toggleable) && <p className="label">Read-only: skills are installed and removed by the operator.</p>}
            </>
          )}

          <h3>Your instructions</h3>
          <p className="label">Added to each of your messages as preferences. The assistant's base instructions are set by the operator, are not shown here and always come first.</p>
          {personalityError && (
            <p className="notice" role="alert">
              {personalityError}{" "}
              <button type="button" className="quiet" onClick={() => void readPersonality()}>
                Try again
              </button>
            </p>
          )}
          <label>
            Instructions <textarea value={text} maxLength={max} readOnly={saving || saved === null} aria-busy={saving || saved === null} onChange={(e) => setText(e.target.value)} />
          </label>
          <button type="button" disabled={saving || saved === null || text.trim() === saved} onClick={() => void save()}>
            Save instructions
          </button>
          {status && <p role="status">{status}</p>}
        </>
      )}
    </Panel>
  );
}

function MemoryList({ title, entries, partial, empty }: { title: string; entries: string[]; partial: boolean; empty: string }) {
  return (
    <>
      <h4>{title}</h4>
      {partial && <p className="label">Only part of this list could be read: it was changed outside the assistant. Ask the operator to check it.</p>}
      {entries.length === 0 && partial ? null : entries.length === 0 ? (
        <p className="label">{empty}</p>
      ) : (
        <ul className="memory-entries">
          {entries.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
    </>
  );
}
