import { createContext, createElement, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createLibrary, defineComponent, useIsStreaming } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui/genui-lib";
import {
  Image as NativeImage,
  ImageBlock as NativeImageBlock,
  ImageGallery as NativeImageGallery,
  ImageText as NativeImageText,
  ImageTextLarge as NativeImageTextLarge,
  MarkDownRenderer as OpenUIMarkDownRenderer,
} from "@openuidev/react-ui";
import remarkGfm from "remark-gfm";
import { canonicalHttps, isTrustedAddress, replyLive, ReplyContext, type ReplyContextValue } from "./reply";
import { proxyImageUrl } from "./validate";

export interface MediaApproval {
  approved: ReadonlySet<string>;
  approve: (raw: string) => void;
}

export const MediaApprovalContext = createContext<MediaApproval>({ approved: new Set(), approve: () => {} });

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
        return (
          <a href={u.href} target="_blank" rel="noopener noreferrer" className="ou-markdown-link">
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
        <ReplyMarkdown text={text} />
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

function ReplyImageText({ props }: any) {
  return (
    <MediaNode
      src={props.src}
      alt={props.alt ?? props.title}
      reserve="thumb"
      render={(proxy, alt) => (
        <NativeImageText
          src={proxy}
          alt={alt}
          title={props.title}
          subtitle={props.subtitle}
          bold={props.bold}
          layout={props.layout}
          imageSize={props.imageSize}
        />
      )}
    />
  );
}

function ReplyImageTextLarge({ props }: any) {
  return (
    <MediaNode
      src={props.src}
      alt={props.alt ?? props.title}
      reserve="banner"
      render={(proxy, alt) => (
        <NativeImageTextLarge src={proxy} alt={alt} title={props.title} subtitle={props.subtitle} />
      )}
    />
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
        {decisions.map((d, i) => (
          <div key={i} className="ou-media-quiet">
            <MediaQuiet raw={d.raw} alt={d.alt} />
          </div>
        ))}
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

function backgroundDef(name: string, field: "bgImageSrc") {
  return function BackgroundBlock({ props, renderNode, bindSource, statementId }: any) {
    const env = useGateEnv();
    const items = Array.isArray(props.items) ? props.items : [];
    const notes: Array<{ raw: string; alt: string; host: string; key: string; mode: MediaMode }> = [];
    const mapped = items.map((item: any) => {
      const image = item?.props?.[field];
      if (image == null) return item;
      const d = mediaDecision(image, item?.props?.bgImageAlt ?? item?.props?.title, env);
      if (d.mode === "image") return { ...item, props: { ...item.props, [field]: proxyImageUrl(d.raw!) } };
      if (d.mode === "gate" || d.mode === "quiet" || d.mode === "placeholder")
        notes.push({ raw: d.raw ?? "", alt: d.alt, host: d.host, key: d.key, mode: d.mode });
      return { ...item, props: { ...item.props, [field]: undefined } };
    });
    const orig = chatDefs[name].component;
    const inner =
      typeof orig === "function"
        ? createElement(orig, { ...props, props: { ...props, items: mapped }, renderNode, bindSource, statementId })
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

const OVERRIDES: Record<string, (ctx: any) => ReactNode> = {
  Slice: (ctx: any) => <ReplySlice props={ctx.props} />,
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
  TextContent: (ctx: any) =>
    String(ctx.props?.text ?? "").includes("![") ? (
      <ReplyTextContent text={String(ctx.props?.text ?? "")} size={ctx.props?.size} />
    ) : (
      createElement(chatDefs.TextContent.component, ctx)
    ),
  MarkDownRenderer: (ctx: any) =>
    String(ctx.props?.textMarkdown ?? "").includes("![") ? (
      <ReplyMarkdown text={String(ctx.props?.textMarkdown ?? "")} variant={ctx.props?.variant} />
    ) : (
      createElement(chatDefs.MarkDownRenderer.component, ctx)
    ),
  ListBlock: ReplyListBlock,
  ContextCardBlock: backgroundDef("ContextCardBlock", "bgImageSrc"),
  VisualCardBlock: backgroundDef("VisualCardBlock", "bgImageSrc"),
};

export const replyLibrary = createLibrary({
  root: openuiChatLibrary.root,
  componentGroups: openuiChatLibrary.componentGroups,
  components: Object.values(chatDefs).map((def) => (OVERRIDES[def.name] ? overrideDef(def.name, OVERRIDES[def.name]) : def)),
} as never);

/** A read-only subset for published posts: the reader components plus inert picture and data display. */
export function libraryWith(names: readonly string[], extra: readonly string[] = []): ReturnType<typeof createLibrary> {
  const wanted = new Set([...names, ...extra]);
  const components = Object.values(chatDefs)
    .filter((def) => wanted.has(def.name))
    .map((def) => {
      if (def.name === "Card") {
        const ChatCard = def as any;
        return defineComponent({
          name: "Card",
          props: ChatCard.props,
          description: ChatCard.description,
          component: ({ props, renderNode }: any) => createElement(ChatCard.component, { props: { ...props, sources: undefined }, renderNode }),
        });
      }
      return OVERRIDES[def.name] ? overrideDef(def.name, OVERRIDES[def.name]) : def;
    });
  return createLibrary({ root: "Card", components } as never);
}
