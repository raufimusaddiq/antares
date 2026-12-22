import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { NodeSelection } from "@tiptap/pm/state";
import { AssistPanel } from "./AssistPanel";
import { makeBridge, type DraftBridge } from "./draftBridge";
import { pressed, useFormatState, type Tri } from "./formatState";
import { useIsPhone, useKeyboardOffset, useTypingFocus } from "./phoneDock";
import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import { Autosaver, loadLocalCopy, localCopyBase, type SaveState } from "./autosave";
import { describeBlogError, uploadImage } from "./blogApi";
import { safeHref } from "./DocView";
import { formatDay } from "../format";
import type { DocNode, Post } from "./types";

// The writing surface, from the Editor frames of the design file. It is lazy-loaded (BlogApp) so readers and chat
// users never download it. The document is the editor's JSON; no HTML is stored or sent.

const SAVE_WORDS: Record<SaveState, string> = {
  saved: "Saved",
  saving: "Saving…",
  offline: "Offline",
  conflict: "Conflict",
  error: "Not saved",
};
const SAVE_NOTES: Partial<Record<SaveState, string>> = {
  offline: "Your text is kept on this device and will save when the connection returns.",
  error: "Could not save. Retrying…",
};

export interface EditorProps {
  post: Post;
  email: string;
  onPost: (p: Post) => void;
  onSettings: () => void;
  onPublish: (flush: () => Promise<boolean>) => void;
  onBack: () => void;
  /** Hands the live editor's bridge (apply a suggestion, undo it) to the Publish screen, which sits over this editor. */
  onBridge?: (b: DraftBridge | null) => void;
  /** The Publish screen is open over the editor. */
  publishing?: boolean;
  /** The assistant can check posts (the server confirmed it); without it the editor offers no check. */
  canCheck?: boolean;
}

/** True for a document with nothing in it: no nodes, or only paragraphs with no content. */
function docIsEmpty(doc: DocNode | undefined): boolean {
  // The same meaning as the editor's own isEmpty: text blocks (paragraph, heading, …) holding nothing, or only empty text.
  const empty = (n: DocNode): boolean => {
    if (n.type === "text") return !n.text;
    if (n.type === "image" || n.type === "horizontalRule" || n.type === "hardBreak") return false;
    return (n.content ?? []).every(empty);
  };
  return (doc?.content ?? []).every(empty);
}

const BODY_HINT = "Tell your story…";

const ToolIcon = ({ children }: { children: ReactNode }) => (
  <svg className="tb-icon" viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {children}
  </svg>
);

export default function Editor({ post, email, onPost, onSettings, onPublish, onBack, onBridge, publishing = false, canCheck = false }: EditorProps) {
  const [panel, setPanel] = useState(false);
  const [save, setSave] = useState<SaveState>("saved");
  const [latest, setLatest] = useState<Post | null>(null);
  const [title, setTitle] = useState(() => loadLocalCopy(email, post.id)?.title ?? post.title);
  const [note, setNote] = useState("");
  // Seeded from the text the editor opens with (the saved one or a kept local copy), so an empty post shows its placeholder on the first paint.
  const [empty, setEmpty] = useState(() => docIsEmpty(loadLocalCopy(email, post.id)?.doc ?? post.doc));
  const saver = useRef<Autosaver | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  const checkRef = useRef<HTMLButtonElement>(null);

  const editor = useEditor({
    injectCSS: false, // see the rules at the end of styles.css: the CSP refuses an injected <style>
    extensions: [StarterKit.configure({ heading: { levels: [2, 3, 4] }, link: { openOnClick: false, autolink: false, protocols: ["https", "http", "mailto"] } }), Image],
    content: (loadLocalCopy(email, post.id)?.doc ?? post.doc) as object,
    // The hint element is always there and only its text changes, so the attribute never has to be set or removed (the editor
    // re-applies these options on every render).
    editorProps: {
      attributes: { "aria-label": "Post body", "aria-describedby": "blog-body-hint", class: "blog-prose" },
      // On a phone the toolbar can sit above the keyboard: keep the caret's line clear of it when the page scrolls to the caret.
      scrollMargin: typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 40rem)").matches ? { top: 8, right: 8, bottom: 96, left: 8 } : 5,
    },
    onUpdate: ({ editor: e }) => {
      setEmpty(e.isEmpty);
      saver.current?.change({ doc: e.getJSON() as DocNode });
    },
  });

  useEffect(() => {
    if (editor) setEmpty(editor.isEmpty);
  }, [editor]);


  useEffect(() => {
    const s = new Autosaver({ id: post.id, email, version: post.latestVersion, onState: (st, l) => (setSave(st), setLatest(l)), onSaved: onPost });
    saver.current = s;
    // A kept local copy typed against the server's current version is sent at once. One typed against an older version
    // is never sent over what the server has since: the author chooses.
    const local = loadLocalCopy(email, post.id);
    if (local) {
      const base = localCopyBase(email, post.id);
      if (base === post.latestVersion) s.change(local);
      else s.hold(local, base ?? 0, post);
    }
    const hide = () => document.visibilityState === "hidden" && void s.flush();
    document.addEventListener("visibilitychange", hide);
    const online = () => void s.flush();
    window.addEventListener("online", online);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("online", online);
      void s.flush().finally(() => s.dispose());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one saver per opened post
  }, [post.id]);

  const takeTheirs = () => {
    const p = saver.current?.takeTheirs();
    if (p) {
      onPost(p);
      setTitle(p.title);
      editor?.commands.setContent(p.doc as object);
    }
  };

  const addImage = async (file: File) => {
    setNote("Uploading image…");
    const r = await uploadImage(post.id, file);
    if (!r.ok) return setNote(r.status === 415 ? "That file type is not supported. Use PNG, JPEG, WebP or GIF." : describeBlogError(r, "upload the image"));
    setNote("");
    editor?.chain().focus().setImage({ src: r.value.url, alt: "" }).run();
  };

  const link = () => {
    const prev = editor?.getAttributes("link").href as string | undefined;
    const url = window.prompt("Link address (https://…)", prev ?? "https://");
    if (url === null) return;
    if (url === "") editor?.chain().focus().unsetLink().run();
    // safeHref alone accepts "example.com" (it resolves against a base); a stored link must carry its own scheme.
    else if (/^(https?:\/\/|mailto:)/i.test(url.trim()) && safeHref(url.trim())) editor?.chain().focus().setLink({ href: url.trim() }).run();
    else setNote("A link must start with https://, http:// or mailto:.");
  };

  const fmt = useFormatState(editor);
  const imageAlt = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      if (!e) return null;
      const { selection } = e.state;
      if (!(selection instanceof NodeSelection) || selection.node.type.name !== "image") return null;
      return typeof selection.node.attrs.alt === "string" ? selection.node.attrs.alt : "";
    },
  });
  // On a phone, while typing, the toolbar docks above the keyboard (the approved design); everywhere else it stays where it was.
  const phone = useIsPhone();
  const typing = useTypingFocus(".blog-prose", ".blog-toolbar");
  const docked = phone && typing;
  const toolbarRef = useRef<HTMLDivElement>(null);
  useKeyboardOffset(toolbarRef, docked, rootRef);
  // While the dock is up, keep the caret's line in the room above it (the keyboard may cover all the space below).
  useEffect(() => {
    if (!docked || !editor) return;
    const run = () => {
      try {
        const bar = toolbarRef.current;
        if (!bar) return;
        const rect = bar.getBoundingClientRect();
        if (rect.height <= 0) return; // no layout (jsdom)
        const top = rect.top;
        const vv = window.visualViewport;
        const limit = Math.min(top, vv ? vv.offsetTop + vv.height : window.innerHeight) - 12;
        const { top: y, bottom } = editor.view.coordsAtPos(editor.state.selection.from);
        if (bottom <= 0 && y <= 0) return; // no layout (jsdom)
        if (bottom > limit) window.scrollBy(0, bottom - limit);
        else if (y < 8) window.scrollBy(0, y - 8);
      } catch {
        // no layout (jsdom)
      }
    };
    const id = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : (setTimeout(run, 0), 0);
    return () => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
      else clearTimeout(id);
    };
  }, [docked, editor]);
  const bridge = useMemo(() => (editor ? makeBridge(editor) : null), [editor]);
  useEffect(() => {
    onBridge?.(bridge);
    return () => onBridge?.(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the bridge follows the editor
  }, [bridge]);
  const flushNow = useCallback(() => saver.current?.flush() ?? Promise.resolve(false), []);
  const closePanel = useCallback(() => {
    setPanel(false);
    checkRef.current?.focus();
  }, []);
  // The design draws short labels (B, I, H2, • List); the accessible name stays the full word.
  const b = (label: string, on: () => void, state: Tri | undefined, shown: string | undefined, icon: ReactNode) => (
    <button type="button" className="quiet" aria-pressed={state === undefined ? undefined : pressed(state)} aria-label={label} onClick={on}>
      {icon}
      <span className="tb-text">{shown ?? label}</span>
    </button>
  );
  const chain = () => editor!.chain().focus();
  // An already-published post is updated, not published again, and the author can see what is live.
  const live = post.status === "published" && !post.takedown ? post.slug : "";

  return (
    <main ref={rootRef} className={[panel ? "blog-editor has-panel" : "blog-editor", docked ? "kb-docked" : ""].join(" ").trim()}>
      <header className="blog-bar">
        <button type="button" className="quiet" onClick={onBack}>
          My posts
        </button>
        <span className={`blog-save blog-save-${save}`} role="status">
          {SAVE_WORDS[save]}
        </span>
        <button type="button" className="quiet" aria-label="Post settings" onClick={onSettings}>
          Settings
        </button>
        {canCheck && (
          <button ref={checkRef} type="button" className="quiet check-btn" aria-expanded={panel} aria-controls="blog-panel" onClick={() => (panel ? closePanel() : setPanel(true))}>
            Check with the editor
          </button>
        )}
        {live && (
          <a className="quiet" href={`/b/${live}`}>
            View live post
          </a>
        )}
        <button type="button" className="btn" data-publish disabled={save === "conflict" || !!post.takedown} aria-describedby={post.takedown ? "blog-takedown" : undefined} onClick={() => onPublish(() => saver.current?.flush() ?? Promise.resolve(false))}>
          {live ? "Update" : "Publish"}
        </button>
        {SAVE_NOTES[save] && <p className="blog-save-note">{SAVE_NOTES[save]}</p>}
      </header>
      {post.takedown && (
        <p id="blog-takedown" className="blog-takedown" role="status">
          An administrator took this post down on {formatDay(post.takedown.at, false)}{post.takedown.reason ? `. Reason: ${post.takedown.reason}` : "."} You can keep editing, but it cannot be published again until it is restored.
        </p>
      )}
      {save === "conflict" && latest && (
        <div className="blog-conflict" role="alert">
          <p>This post was changed in another tab or device. Your latest text is kept here.</p>
          <button type="button" className="btn" onClick={() => saver.current?.keepMine()}>
            Keep my text
          </button>
          <button type="button" className="quiet" onClick={takeTheirs}>
            Use the saved version
          </button>
        </div>
      )}
      <textarea
        ref={(el) => {
          if (el) {
            el.style.height = "auto";
            el.style.height = `${el.scrollHeight}px`;
          }
        }}
        className="blog-title"
        aria-label="Title"
        placeholder="Title"
        rows={1}
        value={title}
        maxLength={200}
        onChange={(e) => {
          const value = e.target.value.replace(/\s*\n\s*/g, " ");
          setTitle(value);
          e.target.style.height = "auto";
          e.target.style.height = `${e.target.scrollHeight}px`;
          saver.current?.change({ title: value });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
      />
      {editor && (
        <div
          ref={toolbarRef}
          className={docked ? "blog-toolbar blog-toolbar-docked" : "blog-toolbar"}
          role="toolbar"
          aria-label="Formatting"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button")) e.preventDefault(); // a tap on a button must not take the focus (and the keyboard) away from the text
          }}
          onKeyDown={(e) => {
            const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
            const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
            if (i < 0) return;
            let next = -1;
            if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (i + 1) % buttons.length;
            else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (i - 1 + buttons.length) % buttons.length;
            else if (e.key === "Home") next = 0;
            else if (e.key === "End") next = buttons.length - 1;
            if (next < 0) return;
            e.preventDefault();
            buttons[next].focus();
          }}
        >
          {b("Bold", () => chain().toggleBold().run(), fmt.bold, "B", <ToolIcon><path d="M6 4.5h4.5a3 3 0 0 1 0 6H6zM6 10.5h5a3 3 0 0 1 0 6H6z" /></ToolIcon>)}
          {b("Italic", () => chain().toggleItalic().run(), fmt.italic, "I", <ToolIcon><path d="M9 4.5h4M7 15.5h4M12 4.5l-3 11" /></ToolIcon>)}
          {b("Heading", () => chain().toggleHeading({ level: 2 }).run(), fmt.heading2, "H2", <ToolIcon><path d="M4 5v10M10 5v10M4 10h6M13 9a2 2 0 1 1 3.4 1.4L13 15h4" /></ToolIcon>)}
          {b("Subheading", () => chain().toggleHeading({ level: 3 }).run(), fmt.heading3, "H3", <ToolIcon><path d="M4 5v10M10 5v10M4 10h6M13 8a2 2 0 0 1 3.4 1.3 2 2 0 0 1-3.4 1.3M16.4 11.4A2 2 0 1 1 13 13.5" /></ToolIcon>)}
          {b("Bullets", () => chain().toggleBulletList().run(), fmt.bullets, "• List", <ToolIcon><path d="M8 6h8M8 10h8M8 14h8" /><circle cx="4.5" cy="6" r=".9" fill="currentColor" stroke="none" /><circle cx="4.5" cy="10" r=".9" fill="currentColor" stroke="none" /><circle cx="4.5" cy="14" r=".9" fill="currentColor" stroke="none" /></ToolIcon>)}
          {b("Numbers", () => chain().toggleOrderedList().run(), fmt.numbers, "1. List", <ToolIcon><path d="M8 6h8M8 10h8M8 14h8M3 5l1-.7V8M3 10.5a1.3 1.3 0 1 1 2.2.9L3 14h2.2" /></ToolIcon>)}
          {b("Quote", () => chain().toggleBlockquote().run(), fmt.quote, undefined, <ToolIcon><path d="M4 6h5v4H6a3 3 0 0 0-2 2zM11 6h5v4h-3a3 3 0 0 0-2 2z" /></ToolIcon>)}
          {b("Code", () => chain().toggleCodeBlock().run(), fmt.code, undefined, <ToolIcon><path d="M7.5 6.5L4 10l3.5 3.5M12.5 6.5L16 10l-3.5 3.5M11 4.5l-2 11" /></ToolIcon>)}
          {b("Link", link, fmt.link, undefined, <ToolIcon><path d="M8.5 11.5l3-3M7 13l-1 1a2.5 2.5 0 0 1-3.5-3.5l1-1M13 7l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1" /></ToolIcon>)}
          {b("Image", () => fileInput.current?.click(), undefined, undefined, <ToolIcon><rect x="3" y="4.5" width="14" height="11" rx="2" /><circle cx="7" cy="8.5" r="1.2" /><path d="M4 14l4-3.5 3 2.5 2-1.5 3 2.5" /></ToolIcon>)}
          {b("Divider", () => chain().setHorizontalRule().run(), undefined, undefined, <ToolIcon><path d="M3 10h14" /></ToolIcon>)}
          <input
            ref={fileInput}
            type="file"
            hidden
            accept="image/png,image/jpeg,image/webp,image/gif"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void addImage(f);
            }}
          />
        </div>
      )}
      {imageAlt !== null && imageAlt !== undefined && (
        <div className="blog-image-alt">
          <label htmlFor="blog-image-alt-input">Image description (optional)</label>
          <input
            id="blog-image-alt-input"
            value={imageAlt}
            aria-describedby="blog-image-alt-hint"
            onChange={(e) => {
              const alt = Array.from(e.target.value).slice(0, 500).join("");
              editor?.commands.updateAttributes("image", { alt });
            }}
          />
          <p id="blog-image-alt-hint" className="label">
            Up to 500 characters. Leave blank if decorative.
          </p>
        </div>
      )}
      {note && (
        <p className="label" role="status">
          {note}
        </p>
      )}
      {/* An empty body is a blank box: say where to type. A placeholder drawn by CSS, so no editor extension is needed. */}
      <div className="blog-body" data-empty={empty ? "true" : undefined}>
        <span id="blog-body-hint" className="blog-sr">
          {empty ? BODY_HINT : ""}
        </span>
        <EditorContent editor={editor} />
      </div>
      {canCheck && <AssistPanel postId={post.id} initial={post.check} editor={editor} bridge={bridge} flush={flushNow} paused={publishing} canCheck={canCheck} open={panel} onClose={closePanel} />}
    </main>
  );
}
