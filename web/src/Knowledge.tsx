import { useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { Panel } from "./Panel";
import {
  addKnowledgeFile,
  addKnowledgeText,
  createKnowledge,
  deleteKnowledge,
  deleteKnowledgeDoc,
  describeCode,
  listKnowledge,
  listKnowledgeDocs,
  searchKnowledge,
  type KnowledgeCollection,
  type KnowledgeDocument,
  type KnowledgeHit,
} from "./chatApi";

export function KnowledgePanel({ page = false }: { page?: boolean } = {}) {
  const [open, setOpen] = useState(page);
  const [collections, setCollections] = useState<KnowledgeCollection[] | null>(null);
  const [collectionsError, setCollectionsError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [docs, setDocs] = useState<KnowledgeDocument[] | null>(null);
  const [docsError, setDocsError] = useState("");
  const [docsReadError, setDocsReadError] = useState("");
  const [noteName, setNoteName] = useState("");
  const [noteText, setNoteText] = useState("");

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<KnowledgeHit[] | null>(null);
  const [searching, setSearching] = useState(false);

  const reload = async () => {
    setCollectionsError("");
    const r = await listKnowledge();
    if (r.ok) {
      setCollections(r.value.collections);
    } else {
      setCollections(null);
      setCollectionsError(r.code === "NOT_FOUND" ? "Couldn’t load collections." : describeCode(r.code));
    }
  };

  useEffect(() => {
    if (open) void reload();
  }, [open]);

  const loadDocs = async (id: string) => {
    setDocsReadError("");
    setDocsError("");
    const r = await listKnowledgeDocs(id);
    if (r.ok) {
      setDocs(r.value.documents);
    } else {
      setDocs(null);
      setDocsReadError(describeCode(r.code));
    }
  };

  const openCollection = async (id: string) => {
    if (selectedId === id) {
      setSelectedId(null);
      setDocs(null);
      setDocsReadError("");
      return;
    }
    setSelectedId(id);
    setDocs(null);
    setDocsError("");
    setDocsReadError("");
    await loadDocs(id);
  };

  const refreshDocs = async (id: string) => {
    await loadDocs(id);
    await reload();
  };

  const onCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setBusy(true);
    const r = await createKnowledge(newName.trim(), newDesc.trim());
    setBusy(false);
    if (r.ok) {
      setNewName("");
      setNewDesc("");
      await reload();
    } else {
      setError(describeCode(r.code));
    }
  };

  const onDeleteCollection = async (c: KnowledgeCollection) => {
    if (!window.confirm(`Delete collection "${c.name}" and all its documents?`)) return;
    setBusy(true);
    const r = await deleteKnowledge(c.id);
    setBusy(false);
    if (r.ok) {
      if (selectedId === c.id) {
        setSelectedId(null);
        setDocs(null);
        setDocsReadError("");
      }
      await reload();
    } else {
      setError(describeCode(r.code));
    }
  };

  const onAddNote = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedId || !noteName.trim() || !noteText.trim()) return;
    setBusy(true);
    const r = await addKnowledgeText(selectedId, noteName.trim(), noteText);
    setBusy(false);
    if (r.ok) {
      setNoteName("");
      setNoteText("");
      await refreshDocs(selectedId);
    } else {
      setDocsError(describeCode(r.code));
    }
  };

  const onUploadFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !selectedId) return;
    setBusy(true);
    const r = await addKnowledgeFile(selectedId, file);
    setBusy(false);
    if (r.ok) await refreshDocs(selectedId);
    else setDocsError(describeCode(r.code));
  };

  const onDeleteDoc = async (docPath: string) => {
    if (!selectedId || !window.confirm(`Remove "${docPath}" from this collection?`)) return;
    setBusy(true);
    const r = await deleteKnowledgeDoc(selectedId, docPath);
    setBusy(false);
    if (r.ok) await refreshDocs(selectedId);
    else setDocsError(describeCode(r.code));
  };

  const onSearch = async (e: FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) {
      setHits(null);
      return;
    }
    setSearching(true);
    const r = await searchKnowledge(q);
    setSearching(false);
    if (r.ok) setHits(r.value.hits);
    else setError(describeCode(r.code));
  };

  return (
    <Panel page={page} className="knowledge-panel" title="Knowledge" onToggle={setOpen}>
      {open && (
        <>
          <p className="label">Upload documents and notes into your private collections so the assistant can search them during your chats.</p>
          {error && <p role="alert">{error}</p>}

          <form className="knowledge-search" onSubmit={(e) => void onSearch(e)}>
            <label>
              Search knowledge{" "}
              <input type="search" value={query} placeholder="Search documents…" onChange={(e) => setQuery(e.target.value)} />
            </label>{" "}
            <button type="submit" disabled={searching || !query.trim()}>
              {searching ? "Searching…" : "Search"}
            </button>
          </form>

          {hits !== null && (
            <div className="knowledge-hits">
              <h4>Search results</h4>
              {hits.length === 0 ? (
                <p className="label">No matching passages.</p>
              ) : (
                <ul>
                  {hits.map((h, i) => (
                    <li key={`${h.collection}:${h.path}:${i}`}>
                      <strong>{h.collectionName || h.collection}</strong> · {h.path}
                      {h.trail && <span className="label"> ({h.trail})</span>}
                      <p>{h.text}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <h3>Collections</h3>
          {collections === null ? (
            collectionsError ? (
              <p className="notice" role="alert">
                {collectionsError}{" "}
                <button type="button" className="quiet" onClick={() => void reload()}>
                  Try again
                </button>
              </p>
            ) : (
              <p className="label">Loading…</p>
            )
          ) : collections.length === 0 ? (
            <p className="label">No knowledge collections yet.</p>
          ) : (
            <ul className="knowledge-collections">
              {collections.map((c) => (
                <li key={c.id}>
                  <div className="knowledge-col-head">
                    <div>
                      <strong>{c.name}</strong>{" "}
                      <span className="label">
                        · {c.documents} {c.documents === 1 ? "document" : "documents"}
                      </span>
                      {c.description && <p className="label">{c.description}</p>}
                    </div>
                    <div className="actions">
                      <button
                        type="button"
                        className="quiet"
                        aria-expanded={selectedId === c.id}
                        aria-label={`${selectedId === c.id ? "Hide" : "Show"} documents in ${c.name}`}
                        onClick={() => void openCollection(c.id)}
                      >
                        {selectedId === c.id ? "Hide" : "Documents"}
                      </button>{" "}
                      <button type="button" className="quiet" aria-label={`Delete ${c.name}`} disabled={busy} onClick={() => void onDeleteCollection(c)}>
                        Delete
                      </button>
                    </div>
                  </div>
                  {selectedId === c.id && (
                    <div className="knowledge-docs">
                      {docsReadError && (
                        <p className="notice" role="alert">
                          {docsReadError}{" "}
                          <button type="button" className="quiet" onClick={() => void loadDocs(c.id)}>
                            Try again
                          </button>
                        </p>
                      )}
                      {docsError && <p role="alert">{docsError}</p>}
                      {docs === null ? (
                        !docsReadError && <p className="label">Loading documents…</p>
                      ) : docs.length === 0 ? (
                        <p className="label">No documents in this collection yet.</p>
                      ) : (
                        <ul>
                          {docs.map((d) => (
                            <li key={d.path}>
                              <span>
                                <strong>{d.title || d.path}</strong>
                                {d.status && <span className="label"> · {d.status}</span>}
                              </span>{" "}
                              <button
                                type="button"
                                className="quiet"
                                aria-label={`Remove ${d.title || d.path} from ${c.name}`}
                                disabled={busy}
                                onClick={() => void onDeleteDoc(d.path)}
                              >
                                Remove
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                      <label>
                        Upload file <input type="file" disabled={busy} onChange={(e) => void onUploadFile(e)} />
                      </label>
                      <form onSubmit={(e) => void onAddNote(e)}>
                        <label>
                          Note title <input value={noteName} maxLength={120} placeholder="e.g. architecture-notes" onChange={(e) => setNoteName(e.target.value)} />
                        </label>{" "}
                        <label>
                          Content <textarea value={noteText} rows={3} placeholder="Paste Markdown or plain text…" onChange={(e) => setNoteText(e.target.value)} />
                        </label>{" "}
                        <button type="submit" disabled={busy || !noteName.trim() || !noteText.trim()}>
                          Add note
                        </button>
                      </form>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}

          <h3>New collection</h3>
          <form onSubmit={(e) => void onCreate(e)}>
            <label>
              Collection name <input value={newName} maxLength={120} required placeholder="e.g. Project docs" onChange={(e) => setNewName(e.target.value)} />
            </label>{" "}
            <label>
              Description <input value={newDesc} maxLength={500} placeholder="Optional summary" onChange={(e) => setNewDesc(e.target.value)} />
            </label>{" "}
            <button type="submit" disabled={busy || !newName.trim()}>
              Create collection
            </button>
          </form>
        </>
      )}
    </Panel>
  );
}
