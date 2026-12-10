import { Panel } from "./Panel";
import { useEffect, useState, type FormEvent } from "react";
import { createJob, deleteJob, describeJobCode, jobAction, listJobRuns, listJobs, type Job, type JobRun } from "./chatApi";
import { formatWhen } from "./format";

// Scheduled tasks (#105, PRD §12): the account's own jobs in its own workspace. Read and changed only while the
// panel is open. A task's results stay in the workspace: the assistant offers no route to read them back, so the panel
// shows when a task last ran and how that went, not what it produced.

/** A time in UTC, as the panel says: "27 Oct 2026, 09:00 UTC". */
export const when = (s: string | null) => {
  if (!s) return "—";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? "—" : formatWhen(s);
};

export function JobsPanel({ page = false }: { page?: boolean } = {}) {
  const [open, setOpen] = useState(page);
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [max, setMax] = useState(10);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({ name: "", schedule: "", prompt: "" });
  const [openHistoryId, setOpenHistoryId] = useState<string | null>(null);
  const [runsByJob, setRunsByJob] = useState<Record<string, JobRun[]>>({});
  const [historyLoading, setHistoryLoading] = useState("");

  const reload = async () => {
    const r = await listJobs();
    if (r.ok) {
      setJobs(r.value.jobs);
      setMax(r.value.max);
      setError("");
    } else {
      setJobs(null);
      setError(describeJobCode(r.code));
    }
  };
  useEffect(() => {
    if (open) void reload();
  }, [open]);

  const act = async (fn: () => Promise<{ ok: boolean; code?: string }>) => {
    setBusy(true);
    const r = await fn();
    setBusy(false);
    if (!r.ok) {
      setError(describeJobCode((r as { code: string }).code));
      return false;
    }
    await reload();
    return true;
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act(() => createJob(draft)).then((ok) => ok && setDraft({ name: "", schedule: "", prompt: "" }));
  };

  const toggleHistory = async (id: string) => {
    if (openHistoryId === id) {
      setOpenHistoryId(null);
      return;
    }
    setOpenHistoryId(id);
    setHistoryLoading(id);
    const r = await listJobRuns(id);
    setHistoryLoading("");
    if (r.ok) {
      setRunsByJob((prev) => ({ ...prev, [id]: r.value.runs }));
    } else {
      setError(describeJobCode(r.code));
    }
  };

  return (
    <Panel page={page} className="jobs-panel" title="Scheduled tasks" onToggle={setOpen}>
      {open && (
        <>
          <p className="label">Tasks run in your own workspace with the same tools as your chats, at most once an hour. Times are UTC.</p>
          {error && <p role="alert">{error}</p>}
          {jobs === null ? (
            !error && <p className="label">Loading…</p>
          ) : jobs.length === 0 ? (
            <p className="label">No scheduled tasks.</p>
          ) : (
            <ul className="jobs">
              {jobs.map((j) => (
                <li key={j.id}>
                  <strong>{j.name}</strong> · {j.schedule} · {j.paused ? "paused" : j.state}
                  <br />
                  <span className="label">
                    Next {when(j.nextRunAt)} · last ran {when(j.lastRunAt)}
                    {j.lastStatus ? ` (${j.lastStatus})` : ""}
                  </span>
                  <div className="actions">
                    <button type="button" className="quiet" disabled={busy} onClick={() => void act(() => jobAction(j.id, j.paused ? "resume" : "pause"))}>
                      {j.paused ? "Resume" : "Pause"} {j.name}
                    </button>
                    <button type="button" className="quiet" disabled={busy} onClick={() => void act(() => jobAction(j.id, "run"))}>
                      Run {j.name} now
                    </button>
                    <button type="button" className="quiet" aria-expanded={openHistoryId === j.id} onClick={() => void toggleHistory(j.id)}>
                      History
                    </button>
                    <button type="button" className="quiet" disabled={busy} onClick={() => window.confirm(`Delete the task "${j.name}"?`) && void act(() => deleteJob(j.id))}>
                      Delete {j.name}
                    </button>
                  </div>
                  {openHistoryId === j.id && (
                    <div className="job-history">
                      {historyLoading === j.id ? (
                        <p className="label">Loading history…</p>
                      ) : (runsByJob[j.id] ?? []).length === 0 ? (
                        <p className="label">No runs recorded yet.</p>
                      ) : (
                        <ul>
                          {(runsByJob[j.id] ?? []).map((run) => (
                            <li key={run.id}>
                              <span className="label">
                                {when(run.startedAt)} · {run.status}
                              </span>
                              <p>{run.result || "No output"}</p>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {jobs !== null && jobs.length < max && (
            <form onSubmit={submit}>
              <label>
                Name <input value={draft.name} maxLength={100} required placeholder="e.g. Morning digest" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </label>{" "}
              <label>
                Schedule <input value={draft.schedule} maxLength={100} required placeholder="every 2h, or 0 9 * * *" onChange={(e) => setDraft({ ...draft, schedule: e.target.value })} />
              </label>{" "}
              <label>
                Instructions <textarea value={draft.prompt} maxLength={4000} required onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} />
              </label>{" "}
              <button type="submit" disabled={busy}>
                Add task
              </button>
            </form>
          )}
        </>
      )}
    </Panel>
  );
}
