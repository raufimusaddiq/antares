import { useId, useState } from "react";
import { artifactUrl, findArtifacts } from "./artifactRefs";

/**
 * Preview and download for the HTML/SVG blocks in one assistant turn. The preview
 * is an iframe whose `sandbox` has no tokens at all: no scripts, no same-origin,
 * no forms, popups, downloads or top navigation, so it gets an opaque origin that
 * cannot see our cookies, storage or DOM. The server also answers the frame URL
 * with a CSP `sandbox` and `default-src 'none'`. Never add `allow-scripts` together
 * with `allow-same-origin`, and never inline the markup into this document.
 */
export function Artifacts({ chatId, seq, turnRef, text }: { chatId: string; seq: number; turnRef: string; text: string }) {
  const [open, setOpen] = useState<number | null>(null);
  const id = useId();
  const items = findArtifacts(text);
  if (items.length === 0) return null;
  return (
    <ul className="artifacts" aria-label="Attachments">
      {items.map((a) => {
        const name = `${a.kind.toUpperCase()} ${a.index + 1}`;
        const frame = `${id}-preview-${a.index}`;
        const showing = open === a.index;
        return (
          <li key={a.index}>
            <span className="label">{name}</span>{" "}
            <button
              type="button"
              className="quiet"
              aria-expanded={showing}
              aria-controls={showing ? frame : undefined}
              aria-label={`${showing ? "Hide preview" : "Preview"} ${name}`}
              onClick={() => setOpen(showing ? null : a.index)}
            >
              {showing ? "Hide preview" : "Preview"}
            </button>{" "}
            <a
              className="btn"
              aria-label={`Download ${name}`}
              href={artifactUrl(chatId, seq, turnRef, a.index)}
              download={`antares-turn${seq}-artifact${a.index + 1}.${a.kind}`}
            >
              Download
            </a>
            {showing && (
              <iframe
                id={frame}
                className="preview"
                title={`${name} preview`}
                sandbox=""
                referrerPolicy="no-referrer"
                loading="lazy"
                src={artifactUrl(chatId, seq, turnRef, a.index, true)}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}
