import { splitMedia, mediaKind } from "./mediaTags";
import { splitSegments } from "./openui/segments";
import type { Block } from "./shareBlocks";

// One lazy converter for whole-answer Copy, Markdown/PDF export and share pictures. Plain Markdown that carries no
// OpenUI block or media marker stays byte for byte as written; anything rich goes through the checked OpenUI
// recovery and the same block projection as the picture, so raw openui-lang never reaches a reader.

function needsProjection(text: string): boolean {
  if (splitMedia(text).ids.length > 0) return true;
  return splitSegments(text).some((s) => s.kind !== "md");
}

function mediaBlocks(ids: string[]): Block[] {
  return ids.map((id): Block => {
    const kind = mediaKind(id);
    return { kind: "media", label: kind ? `Generated ${kind}` : "Generated media" };
  });
}

/** The blocks a reply is drawn or written from: Markdown segments, checked OpenUI projections and media names. */
export async function projectAnswer(answer: string): Promise<Block[]> {
  const media = splitMedia(answer);
  const segments = splitSegments(media.text);
  const out: Block[] = [];
  const { mdBlocks } = await import("./shareBlocks");
  const ou = segments.some((s) => s.kind === "openui") ? await import("./openui/shareBlocks") : null;
  for (const s of segments) {
    if (s.kind === "md") out.push(...mdBlocks(s.text));
    else out.push(...(ou ? ou.openuiBlocks(s.source) : []));
  }
  out.push(...mediaBlocks(media.ids));
  return out;
}

/** Readable Markdown for a whole reply. Plain Markdown returns synchronously and unchanged. */
export function answerMarkdown(answer: string): string | Promise<string> {
  if (!needsProjection(answer)) return answer;
  return (async () => {
    const { blocksToMarkdown } = await import("./shareBlocks");
    return blocksToMarkdown(await projectAnswer(answer));
  })();
}
