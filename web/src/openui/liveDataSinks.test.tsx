// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { outsideUrl, safeUrl } from "./actions";
import RichBlock from "./Block";
import { linkCitations, mediaDecision } from "./media";
import { canonicalHttps, ReplyContext } from "./reply";
import { sanitizeQueryData } from "./validate";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const LIVE = "https://api.example.com/live.json";
const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const live = (data: unknown) => json(200, { data, fetchedAt: "2026-12-22T10:00:00Z" });

// Dangerous schemes in mixed case, with leading whitespace/control characters, and as HTML entities.
const DANGEROUS = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  " javascript:alert(1)",
  "java\nscript:alert(1)",
  "java\tscript:alert(1)",
  "\u0000javascript:alert(1)",
  "&#106;avascript:alert(1)",
  "javascript&#58;alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "DaTa:text/html,x",
  " data:text/html,x",
  "&#100;ata:text/html,x",
  "data&#58;text/html,x",
  "vbscript:msgbox(1)",
  "VbScRiPt:msgbox(1)",
  " vbscript:msgbox(1)",
  "&#118;bscript:msgbox(1)",
  "file:///etc/passwd",
  "FILE:///etc/passwd",
  " file:///etc/passwd",
  "&#102;ile:///etc/passwd",
];

const BAD_SCHEME = /^(?:javascript|data|vbscript|file):/;
const normalize = (s: string) => s.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase();

function inert(container: HTMLElement) {
  for (const el of container.querySelectorAll("[href], [src]")) {
    const raw = el.getAttribute("href") ?? el.getAttribute("src") ?? "";
    expect(BAD_SCHEME.test(normalize(raw)), `${el.tagName} ${raw}`).toBe(false);
  }
  for (const el of container.querySelectorAll<HTMLElement>("*")) {
    expect(BAD_SCHEME.test(normalize(el.style.backgroundImage)), el.style.backgroundImage).toBe(false);
  }
}

const withReply = (node: React.ReactNode, trusted: string[] = [LIVE]) =>
  render(<ReplyContext.Provider value={{ reply: null, trusted, live: true }}>{node}</ReplyContext.Provider>);

describe("live data strings are text unless a guarded sink makes them a URL", () => {
  it("accepts file:report.pdf, data:2024 and every obfuscated dangerous prefix as plain values", () => {
    expect(sanitizeQueryData({ file: "file:report.pdf", year: "data:2024", note: "see file:report.pdf and data:2024" })).toEqual({
      file: "file:report.pdf",
      year: "data:2024",
      note: "see file:report.pdf and data:2024",
    });
    for (const v of DANGEROUS) expect(sanitizeQueryData({ v })).toEqual({ v });
  });

  it("renders a query whose fields are file:report.pdf and data:2024 instead of refusing the whole query", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => live({ file: "file:report.pdf", year: "data:2024", note: "see file:report.pdf and data:2024" })),
    );
    const source = [
      "root = Card([a, b, c])",
      `q = Query("public_json", {url: ${JSON.stringify(LIVE)}}, null)`,
      'a = TextContent("File " + q.file)',
      'b = TextContent("Year " + q.year)',
      "c = TextContent(q.note)",
    ].join("\n");
    const { container } = withReply(<RichBlock source={source} />);
    await waitFor(() => expect(container.textContent).toContain("File file:report.pdf"));
    expect(container.textContent).toContain("Year data:2024");
    expect(container.textContent).toContain("see file:report.pdf and data:2024");
    expect(container.textContent).toContain("Fetched at");
    expect(container.textContent).not.toContain("Live data unavailable.");
    expect(container.querySelector(".ou-fallback")).toBeNull();
  });

  it("keeps EditableTable URL cells inert for every dangerous value", () => {
    const values = [...new Set(["file:report.pdf", "data:2024", ...DANGEROUS])];
    const rows = values.map((v, i) => `{id: "${i + 1}", values: [${JSON.stringify(v)}]}`).join(", ");
    const source = [
      "root = Card([table])",
      `table = EditableTable("links", [col], [${rows}])`,
      'col = {type: "url", key: "link", header: "Link"}',
    ].join("\n");
    const { container } = withReply(<RichBlock source={source} />);
    expect(container.querySelector(".ou-fallback")).toBeNull();
    expect(container.textContent).toContain("file:report.pdf");
    expect(container.textContent).toContain("data:2024");
    inert(container);
  });

  it("rejects every dangerous or obfuscated scheme in the shared URL and media guards", () => {
    for (const v of DANGEROUS) {
      expect(canonicalHttps(v), v).toBeNull();
      expect(outsideUrl(v), v).toBeNull();
      expect(safeUrl({ params: { url: v } }), v).toBeNull();
      expect(linkCitations("cite [1]", [{ title: "t", sourceName: "s", url: v }]), v).toBe("cite [1]");
      const env = {
        reply: { reply: null, trusted: [v] as Iterable<string>, live: true },
        live: true,
        streaming: false,
        approval: { approved: new Set<string>(), approve: () => {} },
      };
      const d = mediaDecision(v, "pic", env);
      expect(d.mode, v).toBe("unavailable");
      expect(d.url, v).toBeNull();
    }
  });

  it.each(DANGEROUS)("keeps %s inert in live Markdown, images and @OpenUrl actions", async (v) => {
    vi.stubGlobal("fetch", vi.fn(async () => live({ text: v, label: "x", url: v })));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const source = [
      "root = Card([plain, textLink, mdLink, mdImage, pic, button])",
      `q = Query("public_json", {url: ${JSON.stringify(LIVE)}}, null)`,
      "plain = TextContent(q.text)",
      'textLink = TextContent("[" + q.label + "](" + q.url + ")")',
      'mdLink = MarkDownRenderer("see [" + q.label + "](" + q.url + ")")',
      'mdImage = MarkDownRenderer("see ![" + q.label + "](" + q.url + ")")',
      'pic = Image("Pic", q.url)',
      'button = Button("Open", @OpenUrl(q.url), "primary")',
    ].join("\n");
    const { container, unmount } = withReply(<RichBlock source={source} />);
    await waitFor(() => expect(container.textContent).toContain("Fetched at"));
    expect(container.textContent).not.toContain("Live data unavailable.");
    inert(container);
    expect(container.querySelectorAll("img, script")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(openSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain("That link could not be opened.");
    unmount();
  });
});
