import { useEffect, useRef, useState } from "react";
import "./media.css";
import { assetUrl } from "./mediaApi";
import { mediaKind, mediaUrl } from "./mediaTags";

// Safe previews of media the signed-in user owns (MEDIA-EXT-003/005/007). Every source is
// /api/assets/{id}?inline=1, which the server serves only to the owner, as a validated raster
// image or audio, with nosniff and a sandbox policy. Nothing here takes a URL from message
// text: callers pass an asset id the server issued. Bytes load on demand (lazy images,
// audio preload="none"), never eagerly.

export interface AttachmentRef {
  assetId: string;
  mediaType: string;
  available: boolean;
}

export function Lightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const closed = useRef(false);
  const latest = useRef(onClose);
  latest.current = onClose;
  const finish = () => {
    if (closed.current) return;
    closed.current = true;
    latest.current();
  };
  useEffect(() => {
    const d = dialog.current;
    const prev = document.activeElement as HTMLElement | null;
    const finish = () => {
      if (closed.current) return;
      closed.current = true;
      latest.current();
    };
    if (d && !d.open) {
      if (typeof d.showModal === "function") d.showModal();
      else d.setAttribute("open", "");
    }
    close.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      finish();
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      if (d?.open && typeof d.close === "function") d.close();
      prev?.focus?.();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label={alt}
      data-media="lightbox"
      onCancel={(e) => {
        e.preventDefault();
        finish();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) finish();
      }}
    >
      <img src={src} alt={alt} />
      <a href={src.replace("?inline=1", "")} download>
        Download
      </a>
      <button ref={close} type="button" onClick={finish}>
        Close
      </button>
    </dialog>
  );
}

/** One image the user sent, in history. A deleted asset says so instead of a broken picture. */
export function SentImage({ att, index }: { att: AttachmentRef; index: number }) {
  const [open, setOpen] = useState(false);
  const [broken, setBroken] = useState(false);
  const label = `Image ${index + 1} you sent`;
  if (!att.available || broken) return <span data-media="gone">{label} (no longer available)</span>;
  const src = assetUrl(att.assetId);
  return (
    <>
      <button type="button" data-media="thumbbtn" aria-label={`Open ${label}`} onClick={() => setOpen(true)}>
        <img src={src} alt={label} loading="lazy" decoding="async" data-media="thumb" onError={() => setBroken(true)} />
      </button>
      {open && <Lightbox src={src} alt={label} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Owned audio: native controls give play/pause, seek (the server answers Range) and duration. */
export function OwnedAudio({ assetId, label }: { assetId: string; label: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span data-media="gone">{label} (no longer available)</span>;
  return (
    <figure data-media="audio">
      <figcaption>{label}</figcaption>
      <audio controls preload="none" src={assetUrl(assetId)} onError={() => setFailed(true)} />
      <a href={assetUrl(assetId, false)} download>
        Download
      </a>
    </figure>
  );
}

/** Media the assistant generated in this reply (MEDIA:<path>), loaded from the user's own profile (the media route). */
export function GeneratedMedia({ ids }: { ids: string[] }) {
  const shown = [...new Set(ids.filter((id) => mediaKind(id) !== null))];
  if (shown.length === 0) return null;
  return (
    <div data-media="generated">
      {shown.map((id, i) => (
        <GeneratedItem key={id} id={id} index={i} />
      ))}
    </div>
  );
}

function GeneratedItem({ id, index }: { id: string; index: number }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const kind = mediaKind(id);
  const label = kind === "image" ? `Generated image ${index + 1}` : kind === "audio" ? `Generated audio ${index + 1}` : `Generated video ${index + 1}`;
  if (!kind || failed) return <span data-media="gone">{kind ? label : "Generated media"} (not available)</span>;
  const src = mediaUrl(id);
  if (kind === "audio") return <audio controls preload="none" src={src} aria-label={label} onError={() => setFailed(true)} />;
  if (kind === "video") return <video controls preload="metadata" src={src} aria-label={label} onError={() => setFailed(true)} />;
  return (
    <>
      <button type="button" data-media="genbtn" aria-label={`Open ${label}`} onClick={() => setOpen(true)}>
        <img src={src} alt={label} loading="lazy" decoding="async" onError={() => setFailed(true)} />
      </button>
      {open && <Lightbox src={src} alt={label} onClose={() => setOpen(false)} />}
    </>
  );
}
