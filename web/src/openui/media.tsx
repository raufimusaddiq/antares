import { createContext, createElement, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createLibrary, defineComponent, useIsStreaming } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import { MarkDownRenderer as OpenUIMarkDownRenderer } from "@openuidev/react-ui/MarkDownRenderer";
import { Button as OpenUIButton } from "@openuidev/react-ui/Button";
import { IconButton as OpenUIIconButton } from "@openuidev/react-ui/IconButton";
import remarkGfm from "remark-gfm";
import { formatNumber } from "../format";
import { canonicalHttps, isTrustedAddress, replyLive, ReplyContext, type ReplyContextValue } from "./reply";
import { choices, editableDisplay, propsOf as inertPropsOf, tableShape, text as inertText } from "./inert";
import { cleanReply } from "./actions";
import { proxyImageUrl } from "./validate";

export interface MediaApproval {
  approved: ReadonlySet<string>;
  approve: (raw: string) => void;
}

export const MediaApprovalContext = createContext<MediaApproval>({ approved: new Set(), approve: () => {} });

export interface CardSourceProp {
  title?: unknown;
  sourceName?: unknown;
  url?: unknown;
}

export const SourcesContext = createContext<readonly CardSourceProp[]>([]);

function sourceUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    if (typeof window !== "undefined" && u.origin === window.location.origin) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** Inline [n] citations become links only to a source the card actually lists; an orphan stays plain text. */
export function linkCitations(text: string, sources: readonly CardSourceProp[]): string {
  if (!/\[\d+\]/.test(text)) return text;
  let out = "";
  let fence = "";
  let i = 0;
  const lines = text.split("\n");
  const bracketEnd = (line: string, start: number): number => {
    let depth = 0;
    for (let k = start; k < line.length; k++) {
      if (line[k] === "\\") { k++; continue; }
      if (line[k] === "[") depth++;
      else if (line[k] === "]" && --depth === 0) return k + 1;
    }
    return -1;
  };
  const linkEnd = (line: string, start: number): number => {
    const rb = bracketEnd(line, start);
    if (rb < 0) return -1;
    if (line[rb] === "(") {
      let depth = 0;
      for (let k = rb; k < line.length; k++) {
        if (line[k] === "\\") { k++; continue; }
        if (line[k] === "(") depth++;
        else if (line[k] === ")" && --depth === 0) return k + 1;
      }
      return -1;
    }
    if (line[rb] === "[") {
      const close = bracketEnd(line, rb);
      return close;
    }
    return -1;
  };
  const afterWord = (line: string, at: number): boolean => {
    if (at === 0 || !/[A-Za-z0-9_]/.test(line[at - 1])) return true;
    let k = at - 1;
    while (k >= 0 && /[A-Za-z0-9_]/.test(line[k])) k--;
    const token = line.slice(k + 1, at);
    return token.length !== 1 && !/[\d_]/.test(token);
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fm) {
      const run = fm[1][0];
      if (!fence) fence = run.repeat(fm[1].length);
      else if (fm[1][0] === fence[0] && fm[1].length >= fence.length) fence = "";
      out += line + (li < lines.length - 1 ? "\n" : "");
      continue;
    }
    if (fence) {
      out += line + (li < lines.length - 1 ? "\n" : "");
      continue;
    }
    i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === "`") {
        let run = 1;
        while (line[i + run] === "`") run++;
        const close = line.indexOf("`".repeat(run), i + run);
        const end = close < 0 ? line.length : close + run;
        out += line.slice(i, end);
        i = end;
        continue;
      }
      if (ch === "[") {
        const m = /^\[(\d+)\]/.exec(line.slice(i));
        if (m) {
          const end = i + m[0].length;
          const next = line[end] ?? "";
          const adjacent = next === "[" && /^\[\d+\]/.test(line.slice(end));
          const linkOrRef = next === "(" || next === ":" || (next === "[" && !adjacent);
          if (linkOrRef) {
            const span = linkEnd(line, i);
            if (span > i) {
              out += line.slice(i, span);
              i = span;
              continue;
            }
          } else if (afterWord(line, i)) {
            const n = Number(m[1]);
            const src = Number.isInteger(n) && n >= 1 && n <= sources.length ? sources[n - 1] : null;
            const url = src ? sourceUrl(src.url) : null;
            if (url) {
              out += "[\[" + m[1] + "\]](" + url + ")";
              i = end;
              continue;
            }
          }
        } else {
          const span = linkEnd(line, i);
          if (span > i) {
            out += line.slice(i, span);
            i = span;
            continue;
          }
        }
      }
      out += ch;
      i++;
    }
    if (li < lines.length - 1) out += "\n";
  }
  return out;
}

export interface GateEnv {
  reply: ReplyContextValue;
  live: boolean;
  streaming: boolean;
  approval: MediaApproval;
}

export function useGateEnv(): GateEnv {
  const reply = useContext(ReplyContext);
  return {
    reply,
    live: replyLive(reply),
    streaming: useIsStreaming(),
    approval: useContext(MediaApprovalContext),
  };
}

export function originalImageSrc(src: unknown): string | null {
  if (typeof src !== "string" || src === "") return null;
  if (src.startsWith("/api/reply-image?")) {
    try {
      return new URL(src, window.location.origin).searchParams.get("url");
    } catch {
      return null;
    }
  }
  return src;
}

export function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
}

export type MediaMode = "quiet" | "placeholder" | "gate" | "image" | "unavailable";

export interface MediaDecision {
  mode: MediaMode;
  raw: string | null;
  url: string | null;
  host: string;
  key: string;
  alt: string;
}

/** Decide how one picture address may load. Untrusted https addresses wait for the reader's tap. */
export function mediaDecision(src: unknown, alt: unknown, env: GateEnv): MediaDecision {
  const raw = originalImageSrc(src);
  const altText = typeof alt === "string" ? alt.trim() : "";
  const canon = raw ? canonicalHttps(raw) : null;
  const key = canon ?? raw ?? "";
  const host = raw ? hostOf(raw) : "";
  if (!env.live) return { mode: raw ? "quiet" : "unavailable", raw, url: canon, host, key, alt: altText };
  if (env.streaming) return { mode: "placeholder", raw, url: canon, host, key, alt: altText };
  if (!raw || !canon) return { mode: "unavailable", raw, url: null, host, key, alt: altText };
  if (isTrustedAddress(env.reply, raw) || env.approval.approved.has(canon)) {
    return { mode: "image", raw, url: canon, host, key, alt: altText };
  }
  return { mode: "gate", raw, url: canon, host, key, alt: altText };
}

function MediaQuiet({ raw, alt }: { raw: string | null; alt: string }) {
  const host = raw ? hostOf(raw) : "";
  return (
    <span className="ou-media-quiet">
      {alt}
      {alt && host ? " — " : ""}
      {host}
    </span>
  );
}

function MediaGateButton({
  d,
  reserve,
  onApprove,
  label = "Load picture",
}: {
  d: MediaDecision;
  reserve: string;
  onApprove: () => void;
  label?: string;
}) {
  const aria = d.host ? `${label} from ${d.host}` : label;
  if (reserve === "thumb") {
    return (
      <button type="button" className="quiet ou-media-thumb-gate" aria-label={aria} onClick={onApprove}>
        <PictureIcon />
      </button>
    );
  }
  return (
    <div className="ou-media-frame ou-media-gate" data-reserve={reserve}>
      <span className="ou-media-gate-row">
        <button type="button" className="quiet" aria-label={aria} onClick={onApprove}>
          {label}
        </button>
        <span className="ou-media-host">{d.host}</span>
      </span>
    </div>
  );
}

function PictureIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
      <rect x="2.5" y="4" width="15" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="7" cy="8.5" r="1.3" fill="currentColor" />
      <path d="M4 14l4-4 3 3 2-2 3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function useMediaView(src: unknown, alt: unknown) {
  const env = useGateEnv();
  const d = mediaDecision(src, alt, env);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [activatedKey, setActivatedKey] = useState<string | null>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const failed = failedKey === d.key;
  const live = d.mode === "image" && !failed;
  useEffect(() => {
    if (activatedKey === d.key && live) liveRef.current?.focus({ preventScroll: true });
  }, [activatedKey, d.key, live]);
  const approve = () => {
    setActivatedKey(d.key);
    env.approval.approve(d.raw!);
  };
  const fail = () => setFailedKey(d.key);
  return { d, live, failed, liveRef, approve, fail };
}

function mediaNote(d: MediaDecision, failed: boolean, alt: string): string {
  if (!failed && d.mode === "quiet") return [alt, d.host].filter(Boolean).join(" — ");
  if (failed || d.mode === "unavailable") return ["Picture unavailable", alt, d.host].filter(Boolean).join(" — ");
  return "";
}

function PictureSlot({
  d,
  live,
  failed,
  liveRef,
  onApprove,
  onFail,
  reserve,
  large = false,
  alt,
}: {
  d: MediaDecision;
  live: boolean;
  failed: boolean;
  liveRef: RefObject<HTMLDivElement | null>;
  onApprove: () => void;
  onFail: () => void;
  reserve: string;
  large?: boolean;
  alt: string;
}) {
  if (live) {
    return (
      <div ref={liveRef} className="ou-media-live" tabIndex={-1} onErrorCapture={onFail}>
        <img className={large ? "openui-image-text-large__image" : "openui-image-text__image"} src={proxyImageUrl(d.raw!)} alt={alt} />
      </div>
    );
  }
  if (d.mode === "placeholder") {
    return <span className="ou-media-frame ou-media-placeholder" data-reserve={reserve} aria-label={alt || undefined} />;
  }
  if (d.mode === "gate") {
    return <MediaGateButton d={d} reserve={reserve} onApprove={onApprove} />;
  }
  return (
    <span className={failed ? "ou-media-thumb-off ou-media-thumb-failed" : "ou-media-thumb-off"} aria-hidden="true">
      <PictureIcon />
    </span>
  );
}

function MediaUnavailable({ d, reserve }: { d: MediaDecision; reserve: string }) {
  return (
    <div className="ou-media-frame ou-media-fallback" data-reserve={reserve}>
      <span>
        Picture unavailable
        {d.alt ? ` — ${d.alt}` : ""}
        {d.host ? ` — ${d.host}` : ""}
      </span>
    </div>
  );
}

function MediaPlaceholder({ d, reserve }: { d: MediaDecision; reserve: string }) {
  return <div className="ou-media-frame ou-media-placeholder" data-reserve={reserve} aria-label={d.alt || undefined} />;
}

function MediaNode({
  src,
  alt,
  reserve,
  render,
}: {
  src: unknown;
  alt: unknown;
  reserve: string;
  render: (proxy: string, alt: string) => ReactNode;
}) {
  const env = useGateEnv();
  const d = mediaDecision(src, alt, env);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [activatedKey, setActivatedKey] = useState<string | null>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const failed = failedKey === d.key;
  useEffect(() => {
    if (activatedKey === d.key && d.mode === "image" && !failed) liveRef.current?.focus({ preventScroll: true });
  }, [activatedKey, d.key, d.mode, failed]);
  if (d.mode === "quiet") return <MediaQuiet raw={d.raw} alt={d.alt} />;
  if (d.mode === "placeholder") return <MediaPlaceholder d={d} reserve={reserve} />;
  if (d.mode === "gate")
    return (
      <MediaGateButton
        d={d}
        reserve={reserve}
        onApprove={() => {
          setActivatedKey(d.key);
          env.approval.approve(d.raw!);
        }}
      />
    );
  if (d.mode === "unavailable" || failed) return <MediaUnavailable d={d} reserve={reserve} />;
  return (
    <div ref={liveRef} className="ou-media-live" tabIndex={-1} onErrorCapture={() => setFailedKey(d.key)}>
      {render(proxyImageUrl(d.raw!), d.alt)}
    </div>
  );
}

/** A picture in Markdown: same gate and transport as the library's own image components. */
function MarkdownImage({ src, alt }: { src?: unknown; alt?: unknown }) {
  return (
    <MediaNode
      src={src}
      alt={alt}
      reserve="image"
      render={(proxy, altText) => <img src={proxy} alt={altText} className="openui-markdown-image" />}
    />
  );
}

function SafeLink({ href, children }: { href?: unknown; children?: ReactNode }) {
  // Links from model text passed the gate; this also covers links that came from live data.
  if (typeof href === "string") {
    try {
      const u = new URL(href);
      if ((u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && u.origin !== window.location.origin) {
        const label = Array.isArray(children) ? children.join("") : String(children ?? "");
        const citation = /^\[\d+\]$/.test(label);
        return (
          <a href={u.href} target="_blank" rel="noopener noreferrer" className={citation ? "ou-markdown-link ou-citation-link" : "ou-markdown-link"}>
            {children}
          </a>
        );
      }
    } catch {
      // refused link: show its words only
    }
  }
  return <span>{children}</span>;
}

const MD_OPTIONS = {
  remarkPlugins: [[remarkGfm, { singleTilde: false }]],
  components: { img: MarkdownImage, a: SafeLink },
};

function ReplyMarkdown({ text, variant }: { text: string; variant?: "clear" | "card" | "sunk" }) {
  return <OpenUIMarkDownRenderer textMarkdown={text} variant={variant} className="ou-markdown" options={MD_OPTIONS as never} />;
}

const BODY_SIZE_VARS: Record<string, string> = {
  small: "--openui-text-body-sm",
  default: "--openui-text-body-default",
  large: "--openui-text-body-lg",
  "small-heavy": "--openui-text-body-sm-heavy",
  "large-heavy": "--openui-text-body-lg-heavy",
};

function ReplyTextContent({ text, size }: { text: string; size?: string }) {
  const sources = useContext(SourcesContext);
  const varName = BODY_SIZE_VARS[size ?? "default"] ?? BODY_SIZE_VARS.default;
  const style =
    (size ?? "default") === "default"
      ? undefined
      : ({
          "--openui-text-body-default": `var(${varName})`,
          "--openui-text-body-default-letter-spacing": `var(${varName}-letter-spacing)`,
        } as never);
  return (
    <div style={style}>
      <div className="ou-text-content">
        <ReplyMarkdown text={linkCitations(text, sources)} />
      </div>
    </div>
  );
}

function GateNotes({ notes, approve }: { notes: Array<{ raw: string; alt: string; host: string; key: string; mode: MediaMode }>; approve: (raw: string) => void }) {
  if (notes.length === 0) return null;
  return (
    <div className="ou-media-notes">
      {notes.map((n, i) =>
        n.mode === "gate" ? (
          <MediaGateButton
            key={i}
            d={{ mode: "gate", raw: n.raw, url: n.key, host: n.host, key: n.key, alt: n.alt }}
            reserve="thumb"
            onApprove={() => approve(n.raw)}
          />
        ) : n.mode === "quiet" ? (
          <span key={i} className="ou-media-quiet">
            {n.alt}
            {n.alt && n.host ? " — " : ""}
            {n.host}
          </span>
        ) : (
          <span key={i} className="ou-media-placeholder ou-media-frame" data-reserve="thumb" />
        ),
      )}
    </div>
  );
}

// ---- library wrappers over OpenUI's own image-bearing components ----

const chatDefs = openuiChatLibrary.components as Record<string, any>;

// The components already bundled in openuiChatLibrary, used with plain props instead of a second copy of the library.
const NativeImage = (p: any) => createElement(chatDefs.Image.component, { props: { src: p.src, alt: p.alt } });
const NativeImageBlock = (p: any) => createElement(chatDefs.ImageBlock.component, { props: { src: p.src, alt: p.alt } });
const NativeImageGallery = (p: any) => createElement(chatDefs.ImageGallery.component, { props: { images: p.images } });

function overrideDef(name: string, component: (ctx: any) => ReactNode) {
  const def = chatDefs[name];
  return defineComponent({
    name,
    props: def.props,
    description: def.description,
    component,
  });
}

function ReplyImage({ props }: any) {
  return (
    <MediaNode
      src={props.src}
      alt={props.alt}
      reserve="image"
      render={(proxy, alt) => <NativeImage src={proxy} alt={alt} />}
    />
  );
}

function ReplyImageBlock({ props }: any) {
  return (
    <MediaNode
      src={props.src}
      alt={props.alt}
      reserve="block"
      render={(proxy, alt) => <NativeImageBlock src={proxy} alt={alt} />}
    />
  );
}

function ImageTextBlock({
  variant,
  size,
  title,
  subtitle,
}: {
  variant: "text-subtext" | "highlight-text-number-subtext" | "highlight-text";
  size: "xs" | "sm";
  title: string;
  subtitle: string;
}) {
  return (
    <div className={`openui-text-block openui-text-block--${variant} openui-text-block--size-${size} openui-text-block--align-left openui-text-block--type-text`}>
      <span className="openui-text-block__primary">{title}</span>
      {subtitle && <span className="openui-text-block__secondary">{subtitle}</span>}
    </div>
  );
}

function ReplyImageText({ props }: any) {
  const layout = props.layout === "vertical" ? "vertical" : "horizontal";
  const title = String(props.title ?? "");
  const subtitle = typeof props.subtitle === "string" ? props.subtitle : "";
  const alt = typeof props.alt === "string" ? props.alt : "";
  const imageAlt = alt || title;
  const media = useMediaView(props.src, imageAlt);
  const note = mediaNote(media.d, media.failed, alt);
  const size = typeof props.imageSize === "number" ? props.imageSize : layout === "horizontal" ? 40 : undefined;
  const style = size !== undefined ? { width: size, height: size } : undefined;
  const gateClass = media.d.mode === "gate" ? " ou-image-text-gate" : "";
  return (
    <div className={`openui-image-text openui-image-text--${layout}`}>
      <div className={`openui-image-text__image-container${gateClass}`} style={style}>
        <PictureSlot
          d={media.d}
          live={media.live}
          failed={media.failed}
          liveRef={media.liveRef}
          onApprove={media.approve}
          onFail={media.fail}
          reserve="thumb"
          alt={imageAlt}
        />
      </div>
      <div className="openui-image-text__content">
        <ImageTextBlock
          variant={props.bold ? "highlight-text-number-subtext" : "text-subtext"}
          size={layout === "horizontal" ? "xs" : "sm"}
          title={title}
          subtitle={subtitle}
        />
        {note && <span className="ou-media-quiet ou-image-text-note">{note}</span>}
      </div>
    </div>
  );
}

function ReplyImageTextLarge({ props }: any) {
  const title = String(props.title ?? "");
  const subtitle = typeof props.subtitle === "string" ? props.subtitle : "";
  const alt = typeof props.alt === "string" ? props.alt : "";
  const imageAlt = alt || title;
  const media = useMediaView(props.src, imageAlt);
  const note = mediaNote(media.d, media.failed, alt);
  return (
    <div className="openui-image-text-large">
      <div className="openui-image-text-large__image-wrap">
        <PictureSlot
          d={media.d}
          live={media.live}
          failed={media.failed}
          liveRef={media.liveRef}
          onApprove={media.approve}
          onFail={media.fail}
          reserve="banner"
          large
          alt={imageAlt}
        />
      </div>
      <div className="openui-image-text-large__content">
        <ImageTextBlock variant="highlight-text" size="sm" title={title} subtitle={subtitle} />
        {note && <span className="ou-media-quiet ou-image-text-note">{note}</span>}
      </div>
    </div>
  );
}

function ReplyImageGallery({ props }: any) {
  const env = useGateEnv();
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const [approvalTick, setApprovalTick] = useState(0);
  const galleryRef = useRef<HTMLDivElement>(null);
  const gatesRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef(false);
  const images = Array.isArray(props.images) ? (props.images as Array<Record<string, unknown>>) : [];
  const decisions = images.map((img) => mediaDecision(img?.src, img?.alt, env));
  const keyOf = (i: number, d: MediaDecision) => `${i}:${d.key}`;
  useEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    const next = gatesRef.current?.querySelector<HTMLButtonElement>("button");
    if (next) next.focus({ preventScroll: true });
    else galleryRef.current?.focus({ preventScroll: true });
  }, [approvalTick, env.approval.approved, failed]);
  if (images.length === 0) return null;
  if (!env.live) {
    return (
      <div className="ou-gallery-quiet">
        {decisions.map((d, i) => {
          const details = typeof images[i]?.details === "string" ? images[i].details.trim() : "";
          const label = [d.alt, details].filter(Boolean).join(" — ");
          return (
            <div key={i} className="ou-media-quiet">
              {label}
              {label && d.host ? " — " : ""}
              {d.host}
            </div>
          );
        })}
      </div>
    );
  }
  if (env.streaming) {
    return (
      <div className="ou-gallery-streaming">
        {decisions.map((_, i) => (
          <div key={i} className="ou-media-frame ou-media-placeholder" data-reserve="gallery" />
        ))}
      </div>
    );
  }
  const live = decisions
    .map((d, i) => ({ d, i }))
    .filter(({ d, i }) => d.mode === "image" && !failed.has(keyOf(i, d)));
  const unavailable = decisions
    .map((d, i) => ({ d, i }))
    .filter(({ d, i }) => d.mode === "unavailable" || (d.mode === "image" && failed.has(keyOf(i, d))));
  const groups = new Map<string, MediaDecision[]>();
  for (const d of decisions) {
    if (d.mode !== "gate") continue;
    const list = groups.get(d.host) ?? [];
    list.push(d);
    groups.set(d.host, list);
  }
  const onGalleryError = (e: { target: EventTarget | null }) => {
    const t = e.target as HTMLElement | null;
    if (!t || t.tagName !== "IMG") return;
    const src = t.getAttribute("src");
    if (!src) return;
    const found = decisions.findIndex(
      (d, i) => d.mode === "image" && !failed.has(keyOf(i, d)) && proxyImageUrl(d.raw!) === src,
    );
    if (found < 0) return;
    setFailed((prev) => new Set(prev).add(keyOf(found, decisions[found])));
  };
  const captions = images.map((img) => {
    const alt = typeof img?.alt === "string" ? img.alt.trim() : "";
    const details = typeof img?.details === "string" ? img.details.trim() : "";
    return [alt, details].filter(Boolean).join(" — ");
  }).filter(Boolean);
  return (
    <div className="ou-media-gallery">
      {live.length > 0 && (
        <div ref={galleryRef} className="ou-media-live" tabIndex={-1} onErrorCapture={onGalleryError}>
          <NativeImageGallery
            images={live.map(({ d, i }) => ({
              src: proxyImageUrl(d.raw!),
              alt: typeof images[i]?.alt === "string" ? (images[i].alt as string) : undefined,
              details: typeof images[i]?.details === "string" ? (images[i].details as string) : undefined,
            }))}
          />
        </div>
      )}
      {(groups.size > 0 || unavailable.length > 0) && (
        <div ref={gatesRef} className="ou-media-notes">
          {[...groups.values()].map((group, gi) => (
            <MediaGateButton
              key={gi}
              d={group[0]}
              reserve="gallery"
              label={group.length > 1 ? `Load ${group.length} pictures` : "Load picture"}
              onApprove={() => {
                pendingFocus.current = true;
                setApprovalTick((n) => n + 1);
                for (const d of group) env.approval.approve(d.raw!);
              }}
            />
          ))}
          {unavailable.map(({ d, i }) => (
            <MediaUnavailable key={`${i}:${d.key}`} d={d} reserve="gallery" />
          ))}
        </div>
      )}
      {captions.length > 0 && (
        <ul className="ou-gallery-captions">
          {captions.map((c, i) => <li key={i}>{c}</li>)}
        </ul>
      )}
    </div>
  );
}

function ReplyListBlock({ props, renderNode, bindSource, statementId }: any) {
  const env = useGateEnv();
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const items = Array.isArray(props.items) ? props.items : [];
  const notes: Array<{ raw: string; alt: string; host: string; key: string; mode: MediaMode }> = [];
  const mapped = items.map((item: any) => {
    const image = item?.props?.image;
    if (!image || typeof image !== "object") return item;
    const d = mediaDecision(image.src, image.alt ?? item?.props?.title, env);
    if (d.mode === "image") {
      const proxy = proxyImageUrl(d.raw!);
      if (failed.has(proxy)) return { ...item, props: { ...item.props, image: undefined } };
      return { ...item, props: { ...item.props, image: { ...image, src: proxy } } };
    }
    if (d.mode === "gate" || d.mode === "quiet" || d.mode === "placeholder")
      notes.push({ raw: d.raw ?? "", alt: d.alt, host: d.host, key: d.key, mode: d.mode });
    return { ...item, props: { ...item.props, image: undefined } };
  });
  const orig = chatDefs.ListBlock.component;
  const inner =
    typeof orig === "function"
      ? createElement(orig, { ...props, props: { ...props, items: mapped }, renderNode, bindSource, statementId })
      : null;
  const onErrorCapture = (e: { target: EventTarget | null }) => {
    const t = e.target as HTMLElement | null;
    if (!t || t.tagName !== "IMG") return;
    const src = t.getAttribute("src");
    if (src) setFailed((prev) => (prev.has(src) ? prev : new Set(prev).add(src)));
  };
  return (
    <>
      <GateNotes notes={notes} approve={env.approval.approve} />
      <div className="ou-media-list" onErrorCapture={onErrorCapture}>
        {inner}
      </div>
    </>
  );
}

function backgroundDef(name: string, field: "bgImageSrc", readOnly = false) {
  return function BackgroundBlock({ props, renderNode, bindSource, statementId }: any) {
    const env = useGateEnv();
    const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
    const items = Array.isArray(props.items) ? props.items : [];
    const notes: Array<{ raw: string; alt: string; host: string; key: string; mode: MediaMode }> = [];
    const live: string[] = [];
    const mapped = items.map((item: any) => {
      const image = item?.props?.[field];
      if (image == null) return item;
      const d = mediaDecision(image, item?.props?.bgImageAlt ?? item?.props?.title, env);
      if (d.mode === "image") {
        const proxy = proxyImageUrl(d.raw!);
        if (failed.has(proxy)) return { ...item, props: { ...item.props, [field]: undefined } };
        live.push(proxy);
        return { ...item, props: { ...item.props, [field]: proxy } };
      }
      if (d.mode === "gate" || d.mode === "quiet" || d.mode === "placeholder")
        notes.push({ raw: d.raw ?? "", alt: d.alt, host: d.host, key: d.key, mode: d.mode });
      return { ...item, props: { ...item.props, [field]: undefined } };
    });
    const liveKey = live.join("\n");
    useEffect(() => {
      if (!liveKey || typeof window === "undefined" || typeof window.Image !== "function") return;
      let cancelled = false;
      const probes: HTMLImageElement[] = [];
      for (const url of liveKey.split("\n")) {
        const img = new window.Image();
        img.onerror = () => {
          if (!cancelled) setFailed((prev) => (prev.has(url) ? prev : new Set(prev).add(url)));
        };
        probes.push(img);
        img.src = url;
      }
      return () => {
        cancelled = true;
        for (const img of probes) img.onerror = null;
      };
    }, [liveKey]);
    const orig = chatDefs[name].component;
    const baseProps = readOnly ? { ...props, action: undefined } : props;
    const inner =
      typeof orig === "function"
        ? createElement(orig, { ...baseProps, props: { ...baseProps, items: mapped }, renderNode, bindSource, statementId })
        : null;
    return (
      <>
        <GateNotes notes={notes} approve={env.approval.approve} />
        {inner}
      </>
    );
  };
}

function propOf(v: any): Record<string, any> {
  return v && typeof v === "object" && v.props && typeof v.props === "object" ? v.props : (v ?? {});
}

function ChartDataTable({ kind, rows, columns, caption }: { kind: string; rows: string[][]; columns: string[]; caption: string }) {
  return (
    <div className="ou-chart" data-ou-chart={kind}>
      <table className="sr ou-chart-data">
        <caption>{caption}</caption>
        <thead>
          <tr>{columns.map((c, i) => <th key={i} scope="col">{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{r.map((cell, j) => (j === 0 ? <th key={j} scope="row">{cell}</th> : <td key={j}>{cell}</td>))}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ChartOverride(name: string, kind: string) {
  return function Chart(ctx: any) {
    const p = ctx.props ?? {};
    const labels = Array.isArray(p.labels) ? p.labels : [];
    let columns: string[] = [];
    let rows: string[][] = [];
    let caption = kind + " chart";
    if (kind === "scatter") {
      const datasets = Array.isArray(p.datasets) ? p.datasets : [];
      columns = ["Series", "X", "Y", "Z"];
      rows = datasets.flatMap((ds: any) => {
        const dp = propOf(ds);
        const pts = Array.isArray(dp.points) ? dp.points : [];
        return pts.map((pt: any) => {
          const pp = propOf(pt);
          return [String(dp.name ?? ""), String(pp.x ?? ""), String(pp.y ?? ""), pp.z === undefined || pp.z === null ? "" : String(pp.z)];
        });
      });
    } else if (kind === "pie" || kind === "radial" || kind === "stacked") {
      const values = Array.isArray(p.values) ? p.values : [];
      if (labels.length > 0 && values.length > 0) {
        columns = ["Label", "Value"];
        rows = labels.map((l: any, i: number) => [String(l ?? ""), String(values[i] ?? "")]);
      } else {
        columns = ["Label", "Value"];
        rows = labels.map((l: any) => {
          const lp = propOf(l);
          return [String(lp.category ?? l ?? ""), String(lp.value ?? "")];
        });
      }
    } else {
      const series = Array.isArray(p.series) ? p.series : [];
      const names = series.map((s: any) => String(propOf(s).category ?? propOf(s).name ?? ""));
      columns = ["Label", ...names.map((n: string, i: number) => n || "Series " + (i + 1))];
      const vals = series.map((s: any) => (Array.isArray(propOf(s).values) ? propOf(s).values : []));
      const count = Math.max(labels.length, ...vals.map((v: any[]) => v.length), 0);
      rows = Array.from({ length: count }, (_, i) => [
        String(labels[i] ?? (i < count ? "Index " + (i + 1) : "")),
        ...vals.map((v: any[]) => String(v[i] ?? "")),
      ]);
      const xl = p.xLabel ? String(p.xLabel) : "";
      const yl = p.yLabel ? String(p.yLabel) : "";
      if (xl || yl) caption = kind + " chart" + (xl ? " — X: " + xl : "") + (yl ? " — Y: " + yl : "");
    }
    const native = createElement(chatDefs[name].component, ctx);
    return (
      <div className="ou-chart-wrap">
        {native}
        <ChartDataTable kind={kind} rows={rows} columns={columns} caption={caption} />
      </div>
    );
  };
}

function TableFit({ columns, children }: { columns: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const frame = useRef<number | null>(null);
  const [stacked, setStacked] = useState(false);
  useEffect(() => () => {
    if (frame.current !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame.current);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const need = columns * 7 * rem;
      const next = el.clientWidth > 0 && el.clientWidth + 0.5 < need;
      setStacked((was) => (was === next ? was : next));
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [columns]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const markLines = () => {
      if (!el.classList.contains("stacked")) return;
      const view = el.ownerDocument.defaultView;
      const ctx = view?.CanvasRenderingContext2D ? el.ownerDocument.createElement("canvas").getContext("2d") : null;
      for (const cell of el.querySelectorAll<HTMLTableCellElement>("tbody td")) {
        const label = cell.getAttribute("data-label") ?? "";
        const value = (cell.textContent ?? "").trim();
        if (!label || !value || cell.clientWidth <= 0) {
          cell.classList.remove("ou-cell-two-line");
          continue;
        }
        const cs = getComputedStyle(cell);
        let labelWidth = label.length * 7;
        let valueWidth = value.length * 7;
        if (ctx) {
          ctx.font = `600 ${cs.fontSize} ${cs.fontFamily}`;
          labelWidth = ctx.measureText(label).width;
          ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          valueWidth = ctx.measureText(value).width;
        }
        const inner = cell.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0) - 12;
        const overfull = inner > 0 && (labelWidth > inner * 0.4 || valueWidth > inner * 0.6);
        cell.classList.toggle("ou-cell-two-line", overfull);
      }
    };
    const labelRows = () => {
      const labels = [...el.querySelectorAll("thead th")].map((th) => th.textContent?.trim() ?? "");
      el.querySelectorAll("tbody tr").forEach((tr) => {
        [...tr.children].forEach((cell, i) => cell.setAttribute("data-label", labels[i] ?? ""));
      });
      markLines();
    };
    labelRows();
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(labelRows) : null;
    mo?.observe(el, { childList: true, subtree: true, characterData: true });
    let width = el.clientWidth;
    const ro = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          if (el.clientWidth === width) return;
          width = el.clientWidth;
          labelRows();
        })
      : null;
    ro?.observe(el);
    return () => {
      mo?.disconnect();
      ro?.disconnect();
    };
  });
  const bringPageIntoView = (clicked: HTMLElement | null) => {
    const el = ref.current;
    if (!el) return;
    const log = el.closest(".log") as HTMLElement | null;
    const table = el.querySelector(".openui-table-container") as HTMLElement | null;
    if (!log || !table) return;
    const firstRow = el.classList.contains("stacked") ? (el.querySelector("tbody tr") as HTMLElement | null) : null;
    const target = firstRow ?? table;
    const logRect = log.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const max = Math.max(0, log.scrollHeight - log.clientHeight);
    const next = Math.max(0, Math.min(max, log.scrollTop + targetRect.top - logRect.top - 8));
    if (Math.abs(next - log.scrollTop) > 0.5) log.scrollTop = next;
    const status = el.querySelector("[data-ou-page-status]");
    const page = [...el.querySelectorAll("span")].find((s) => /^\s*\d+\s*\/\s*\d+\s*$/.test(s.textContent ?? ""));
    if (status && page) status.textContent = `Page ${page.textContent?.trim()}, ${el.querySelectorAll("tbody tr").length} rows`;
    const active = document.activeElement as HTMLElement | null;
    const focused = active && el.contains(active)
      ? (active.closest('button[aria-label="Next page"], button[aria-label="Previous page"]') as HTMLButtonElement | null)
      : null;
    const pager = focused ?? (clicked && el.contains(clicked) ? (clicked as HTMLButtonElement) : null);
    if (pager && pager.disabled) {
      const otherLabel = pager.getAttribute("aria-label") === "Next page" ? "Previous page" : "Next page";
      const other = el.querySelector<HTMLButtonElement>(`button[aria-label="${otherLabel}"]`);
      if (other && !other.disabled) other.focus({ preventScroll: true });
    }
  };
  const onPageClick = (event: { target: EventTarget | null }) => {
    const button = (event.target as HTMLElement | null)?.closest?.('button[aria-label="Next page"], button[aria-label="Previous page"]');
    if (!button || !ref.current?.contains(button)) return;
    const clicked = button as HTMLElement;
    const run = () => {
      frame.current = null;
      bringPageIntoView(clicked);
    };
    if (typeof requestAnimationFrame === "function") {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = requestAnimationFrame(() => {
        frame.current = requestAnimationFrame(run);
      });
    } else {
      setTimeout(run, 0);
    }
  };
  return (
    <div
      ref={ref}
      className={stacked ? "ou-table-stack stacked" : "ou-table-stack"}
      onClickCapture={onPageClick}
    >
      {children}
      <span className="sr" role="status" aria-live="polite" data-ou-page-status="" />
    </div>
  );
}

function ReplyTable(ctx: any) {
  const cols = Array.isArray(ctx.props?.columns) ? ctx.props.columns : [];
  const shape = tableShape(cols.map((c: any) => ({
    label: String((c?.props ?? c)?.label ?? ""),
    data: (c?.props ?? c)?.data,
  })));
  if (shape.kind === "rows") {
    const columns = cols.map((c: any, index: number) => {
      const p = c?.props ?? c ?? {};
      const values = shape.columns[index].values;
      if (!values.some((v) => typeof v === "number")) return c;
      const label = shape.columns[index].label;
      const data = values.map((v) => (typeof v === "number" ? formatNumber(v, label) : v));
      return c?.props ? { ...c, props: { ...p, data } } : { ...p, data };
    });
    return <TableFit columns={shape.columns.length}>{createElement(chatDefs.Table.component, { ...ctx, props: { ...ctx.props, columns } })}</TableFit>;
  }
  const cellText = (v: unknown, label: string) =>
    typeof v === "number"
      ? formatNumber(v, label)
      : typeof v === "object" && v !== null
        ? String((v as any).props?.label ?? (v as any).props?.title ?? "")
        : String(v ?? "");
  const sections = shape.columns.map((column) => ({
    type: "element",
    typeName: "SectionItem",
    props: {
      value: column.label,
      trigger: column.label,
      content: column.values.length
        ? [{
            type: "element",
            typeName: "ListBlock",
            props: {
              items: column.values.map((v: unknown) => ({
                type: "element",
                typeName: "ListItem",
                props: { title: cellText(v, column.label) },
              })),
            },
          }]
        : [],
    },
  }));
  return createElement(chatDefs.SectionBlock.component, { ...ctx, props: { sections, isFoldable: false } });
}

function ReplyEditableTable(ctx: any) {
  const streaming = useIsStreaming();
  const p = ctx.props ?? {};
  const cols = Array.isArray(p.columns) ? p.columns : [];
  const data = Array.isArray(p.data) ? p.data : [];
  const colOk = (c: any) => { const cp = c?.props ?? c; return cp && typeof cp.key === "string" && typeof cp.type === "string"; };
  const rowOk = (r: any) => { const rp = r?.props ?? r; return rp && typeof rp.id === "string" && Array.isArray(rp.values) && rp.values.length >= cols.length; };
  if (streaming && (cols.length === 0 || data.length === 0 || !cols.every(colOk) || !data.every(rowOk))) return null;
  return createElement(chatDefs.EditableTable.component, ctx);
}

function ReplySlice({ props }: any) {
  const category = String(props?.category ?? "");
  const value = props?.value;
  return (
    <span className="ou-slice">
      <span className="ou-slice-label">{category}</span>
      {value !== undefined && value !== null ? <span className="ou-slice-value">{String(value)}</span> : null}
    </span>
  );
}

function ReplyFollowUpBlock(ctx: any) {
  const items = (Array.isArray(ctx.props?.items) ? ctx.props.items : []).filter((item: any) => {
    const p = item?.props && typeof item.props === "object" ? item.props : item;
    return typeof p?.text === "string" && cleanReply(p.text) !== null;
  });
  if (items.length === 0) return null;
  return createElement(chatDefs.FollowUpBlock.component, { ...ctx, props: { ...ctx.props, items } });
}

function ReplyCard(ctx: any) {
  const sources = Array.isArray(ctx.props?.sources) ? (ctx.props.sources as CardSourceProp[]) : [];
  return (
    <SourcesContext.Provider value={sources}>
      {createElement(chatDefs.Card.component, ctx)}
    </SourcesContext.Provider>
  );
}

function ReplyMarkdownBlock(ctx: any) {
  const sources = useContext(SourcesContext);
  const text = String(ctx.props?.textMarkdown ?? "");
  return <ReplyMarkdown text={linkCitations(text, sources)} variant={ctx.props?.variant} />;
}

function hasCitation(text: string): boolean {
  return /\[\d+\]/.test(text);
}

const READ_ONLY_NULL = new Set(["Input", "TextArea", "DatePicker"]);

function ReadOnlyChoices({ items }: { items: unknown }) {
  const list = choices(items);
  if (list.length === 0) return null;
  return (
    <div className="ou-readonly-choices">
      {list.map((choice, i) => (
        <div key={i} className="ou-readonly-choice">
          {choice.label && <span className="ou-readonly-label">{choice.label}</span>}
          {choice.description && <span className="ou-readonly-hint">{choice.description}</span>}
        </div>
      ))}
    </div>
  );
}

function ReadOnlyChoiceItem({ props }: any) {
  const list = choices([props]);
  if (list.length === 0) return null;
  return (
    <div className="ou-readonly-choices">
      {list.map((choice, i) => (
        <div key={i} className="ou-readonly-choice">
          {choice.label && <span className="ou-readonly-label">{choice.label}</span>}
          {choice.description && <span className="ou-readonly-hint">{choice.description}</span>}
        </div>
      ))}
    </div>
  );
}

function ReadOnlyInput({ input }: { input: unknown }) {
  if (!input || typeof input !== "object") return null;
  const node = input as { typeName?: string; props?: unknown };
  const type = String(node.typeName ?? "");
  const p = inertPropsOf(input);
  if (type === "RadioGroup" || type === "CheckBoxGroup" || type === "SwitchGroup" || type === "OptionCards" || type === "Chips" || type === "Select") {
    return <ReadOnlyChoices items={p.items} />;
  }
  if (type === "Slider") {
    const label = inertText(p.label);
    return label ? <span className="ou-readonly-hint">{label}</span> : null;
  }
  if (type === "RadioItem" || type === "CheckBoxItem" || type === "SwitchItem" || type === "OptionCard" || type === "ChipItem" || type === "SelectItem") {
    return <ReadOnlyChoiceItem props={p} />;
  }
  return null;
}

function ReadOnlyField({ props }: any) {
  const label = inertText(props?.label);
  const hint = inertText(props?.hint);
  if (!label && !hint && !props?.input) return null;
  return (
    <div className="ou-readonly-field">
      {label && <span className="openui-label ou-readonly-label">{label}</span>}
      {hint && <span className="openui-hint ou-readonly-hint">{hint}</span>}
      <ReadOnlyInput input={props?.input} />
    </div>
  );
}

function ReadOnlyForm({ props }: any) {
  const fields = Array.isArray(props?.fields) ? props.fields : [];
  return (
    <div className="ou-readonly-form">
      {fields.map((field: any, i: number) => (
        <ReadOnlyField key={i} props={field?.props ?? {}} />
      ))}
    </div>
  );
}

function ReadOnlyOptions({ props }: any) {
  return <ReadOnlyChoices items={props?.items} />;
}

function ReadOnlySlider({ props }: any) {
  const label = inertText(props?.label);
  return label ? <span className="ou-readonly-text">{label}</span> : null;
}

function ReadOnlyIconButton({ props }: any) {
  const label = inertText(props?.name);
  return label ? <span className="ou-readonly-text">{label}</span> : null;
}

function ReadOnlyEditableTable({ props }: any) {
  const columns = Array.isArray(props?.columns) ? props.columns : [];
  const data = Array.isArray(props?.data) ? props.data : [];
  if (columns.length === 0) return null;
  return (
    <table className="openui-table ou-readonly-table">
      <thead>
        <tr className="openui-table-row">
          {columns.map((c: any, i: number) => (
            <th key={i} className="openui-table-head"><span className="openui-table-head-label">{String(c?.header ?? "")}</span></th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.map((row: any, ri: number) => (
          <tr key={String(row?.id ?? ri)} className="openui-table-row">
            {columns.map((c: any, ci: number) => {
              const raw = editableDisplay(c, row?.values?.[ci]);
              return (
                <td key={ci} className="openui-table-cell">
                  {typeof raw === "number" ? formatNumber(raw, String(c?.header ?? "")) : String(raw ?? "")}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function removeItemActions(item: any): any {
  if (!item || typeof item !== "object") return item;
  const props = item.props && typeof item.props === "object" ? item.props : null;
  if (!props) return item;
  return { ...item, props: { ...props, action: undefined, actionLabel: undefined } };
}

function ReadOnlyListBlock(ctx: any) {
  const items = Array.isArray(ctx.props?.items) ? ctx.props.items.map(removeItemActions) : [];
  return ReplyListBlock({ ...ctx, props: { ...ctx.props, items } });
}

function ReadOnlyCard(ctx: any) {
  const sources = Array.isArray(ctx.props?.sources) ? (ctx.props.sources as CardSourceProp[]) : [];
  const inner = createElement(chatDefs.Card.component, { ...ctx, props: { ...ctx.props, sources: undefined } });
  return <SourcesContext.Provider value={sources}>{inner}</SourcesContext.Provider>;
}

function readOnlyTexts(items: any[], field: string): string[] {
  return items.map((item: any) => {
    const p = item?.props && typeof item.props === "object" ? item.props : item;
    return typeof p?.[field] === "string" ? p[field].trim() : "";
  }).filter(Boolean);
}

function ReadOnlyFollowUps({ props }: any) {
  const items = Array.isArray(props?.items) ? props.items : [];
  const texts = readOnlyTexts(items, "text");
  if (texts.length === 0) return null;
  return (
    <div className="ou-readonly-suggestions">
      {texts.map((t, i) => <span key={i} className="ou-readonly-text">{t}</span>)}
    </div>
  );
}

function ReadOnlyFollowUpItem({ props }: any) {
  return typeof props?.text === "string" && props.text.trim() ? <span className="ou-readonly-text">{props.text.trim()}</span> : null;
}

function ReadOnlyButtons({ props }: any) {
  const items = Array.isArray(props?.buttons) ? props.buttons : [];
  const texts = readOnlyTexts(items, "label");
  if (texts.length === 0) return null;
  return (
    <div className="ou-readonly-buttons">
      {texts.map((t, i) => <span key={i} className="ou-readonly-text">{t}</span>)}
    </div>
  );
}

function ReadOnlyButton({ props }: any) {
  return typeof props?.label === "string" && props.label.trim() ? <span className="ou-readonly-text">{props.label.trim()}</span> : null;
}

function WithoutCardAction(name: string) {
  return function ReadOnlyCardBlock(ctx: any) {
    const orig = chatDefs[name].component;
    return typeof orig === "function" ? createElement(orig, { ...ctx, props: { ...ctx.props, action: undefined } }) : null;
  };
}

const READ_ONLY_COMPONENTS: Record<string, (ctx: any) => ReactNode> = {
  FollowUpBlock: ReadOnlyFollowUps,
  FollowUpItem: ReadOnlyFollowUpItem,
  Buttons: ReadOnlyButtons,
  Button: ReadOnlyButton,
  IconButton: ReadOnlyIconButton,
  Form: ReadOnlyForm,
  FormControl: ({ props }: any) => <ReadOnlyField props={props} />,
  Chips: ReadOnlyOptions,
  OptionCards: ReadOnlyOptions,
  RadioGroup: ({ props }: any) => <ReadOnlyChoices items={props?.items} />,
  CheckBoxGroup: ({ props }: any) => <ReadOnlyChoices items={props?.items} />,
  SwitchGroup: ({ props }: any) => <ReadOnlyChoices items={props?.items} />,
  Select: ({ props }: any) => <ReadOnlyChoices items={props?.items} />,
  RadioItem: ({ props }: any) => <ReadOnlyChoiceItem props={props} />,
  CheckBoxItem: ({ props }: any) => <ReadOnlyChoiceItem props={props} />,
  SwitchItem: ({ props }: any) => <ReadOnlyChoiceItem props={props} />,
  OptionCard: ({ props }: any) => <ReadOnlyChoiceItem props={props} />,
  ChipItem: ({ props }: any) => <ReadOnlyChoiceItem props={props} />,
  SelectItem: ({ props }: any) => <ReadOnlyChoiceItem props={props} />,
  Slider: ReadOnlySlider,
  EditableTable: ReadOnlyEditableTable,
  ListBlock: ReadOnlyListBlock,
  SnippetCardBlock: WithoutCardAction("SnippetCardBlock"),
  OverviewCardBlock: WithoutCardAction("OverviewCardBlock"),
  CompositeCardBlock: WithoutCardAction("CompositeCardBlock"),
  ContextCardBlock: backgroundDef("ContextCardBlock", "bgImageSrc", true),
  VisualCardBlock: backgroundDef("VisualCardBlock", "bgImageSrc", true),
};
for (const name of READ_ONLY_NULL) READ_ONLY_COMPONENTS[name] = () => null;

function ReplyEntityList(ctx: any) {
  const props = ctx.props ?? {};
  const hasMetadata = props.header != null || props.footer != null;
  return createElement(chatDefs.EntityList.component, {
    ...ctx,
    props: hasMetadata && props.size === "small" ? { ...props, size: "default" } : props,
  });
}

const actionUnavailable = (action: unknown): boolean =>
  !!action && typeof action === "object" && (action as { unavailable?: unknown }).unavailable === true;

const BUTTON_VARIANTS: Record<string, string> = { primary: "primary", secondary: "secondary", ghost: "tertiary", tertiary: "tertiary" };

/** A Button whose action still depends on unknown data stays visible, with the native disabled state. */
function ReplyButton(ctx: any) {
  const p = ctx.props ?? {};
  if (!actionUnavailable(p.action)) return createElement(chatDefs.Button.component, ctx);
  return createElement(OpenUIButton, {
    variant: (BUTTON_VARIANTS[p.variant] ?? "primary") as "primary" | "secondary" | "tertiary",
    size: p.size ?? "medium",
    buttonType: p.type,
    disabled: true,
  }, p.label);
}

/** An IconButton whose action still depends on unknown data stays visible, with the native disabled state. */
function ReplyIconButton(ctx: any) {
  const p = ctx.props ?? {};
  if (!actionUnavailable(p.action)) return createElement(chatDefs.IconButton.component, ctx);
  const icon = p.icon?.props?.name ? createElement(chatDefs.Icon.component, { props: p.icon.props }) : null;
  return createElement(OpenUIIconButton, {
    icon,
    variant: p.variant ?? "secondary",
    size: p.size ?? "medium",
    shape: p.shape ?? "square",
    disabled: true,
    "aria-label": p.name,
  });
}

const OVERRIDES: Record<string, (ctx: any) => ReactNode> = {
  Button: ReplyButton,
  IconButton: ReplyIconButton,
  Slice: (ctx: any) => <ReplySlice props={ctx.props} />,
  Table: ReplyTable,
  EntityList: ReplyEntityList,
  EditableTable: ReplyEditableTable,
  BarChart: ChartOverride("BarChart", "bar"),
  LineChart: ChartOverride("LineChart", "line"),
  AreaChart: ChartOverride("AreaChart", "area"),
  HorizontalBarChart: ChartOverride("HorizontalBarChart", "horizontal"),
  RadarChart: ChartOverride("RadarChart", "radar"),
  PieChart: ChartOverride("PieChart", "pie"),
  RadialChart: ChartOverride("RadialChart", "radial"),
  SingleStackedBarChart: ChartOverride("SingleStackedBarChart", "stacked"),
  ScatterChart: ChartOverride("ScatterChart", "scatter"),
  Image: ReplyImage,
  ImageBlock: ReplyImageBlock,
  ImageText: ReplyImageText,
  ImageTextLarge: ReplyImageTextLarge,
  ImageGallery: ReplyImageGallery,
  CodeBlock: (ctx: any) => (
    <div className="ou-code-shell">
      {ctx.props?.language ? <span className="ou-code-lang">{String(ctx.props.language)}</span> : null}
      {createElement(chatDefs.CodeBlock.component, ctx)}
    </div>
  ),
  Card: ReplyCard,
  TextContent: (ctx: any) => {
    const text = String(ctx.props?.text ?? "");
    return text.includes("![") || hasCitation(text) ? (
      <ReplyTextContent text={text} size={ctx.props?.size} />
    ) : (
      createElement(chatDefs.TextContent.component, ctx)
    );
  },
  MarkDownRenderer: (ctx: any) => {
    const text = String(ctx.props?.textMarkdown ?? "");
    return text.includes("![") || hasCitation(text) ? <ReplyMarkdownBlock {...ctx} /> : createElement(chatDefs.MarkDownRenderer.component, ctx);
  },
  ListBlock: ReplyListBlock,
  FollowUpBlock: ReplyFollowUpBlock,
  ContextCardBlock: backgroundDef("ContextCardBlock", "bgImageSrc"),
  VisualCardBlock: backgroundDef("VisualCardBlock", "bgImageSrc"),
};

export const replyLibrary = createLibrary({
  root: openuiChatLibrary.root,
  componentGroups: openuiChatLibrary.componentGroups,
  components: Object.values(chatDefs).map((def) => (OVERRIDES[def.name] ? overrideDef(def.name, OVERRIDES[def.name]) : def)),
} as never);

/** The same schemas as the chat library, with every action-only control and input omitted: shared pages read, never act. */
export const readOnlyLibrary = createLibrary({
  root: openuiChatLibrary.root,
  componentGroups: openuiChatLibrary.componentGroups,
  components: Object.values(chatDefs).map((def) => {
    if (READ_ONLY_COMPONENTS[def.name]) return overrideDef(def.name, READ_ONLY_COMPONENTS[def.name]);
    if (OVERRIDES[def.name]) return overrideDef(def.name, OVERRIDES[def.name]);
    return def;
  }),
} as never);

/** A read-only subset for published posts: the reader components plus inert picture and data display. */
export function libraryWith(names: readonly string[], extra: readonly string[] = []): ReturnType<typeof createLibrary> {
  const wanted = new Set([...names, ...extra]);
  const components = Object.values(chatDefs)
    .filter((def) => wanted.has(def.name))
    .map((def) => {
      if (def.name === "Card") return overrideDef("Card", (ctx: any) => ReadOnlyCard({ ...ctx, props: { ...ctx.props, sources: ctx.props?.sources } }));
      if (READ_ONLY_COMPONENTS[def.name]) return overrideDef(def.name, READ_ONLY_COMPONENTS[def.name]);
      return OVERRIDES[def.name] ? overrideDef(def.name, OVERRIDES[def.name]) : def;
    });
  return createLibrary({ root: "Card", components } as never);
}
