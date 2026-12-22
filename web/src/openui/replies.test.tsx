// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { fetchedLabel } from "./query";
import { ReplyContext, toolResultTexts, trustedAddresses, textAddresses } from "./reply";
import { check, recover, sanitizeQueryData } from "./validate";
import ReaderBlock from "../blog/ReaderBlock";
import { SharedChat } from "../SharedChat";
import { answerBlocks } from "../shareImage";
import { toMarkdown } from "../chatExport";

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});

const json = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const withReply = (node: React.ReactNode, trusted: string[] = [], live = true) =>
  render(<ReplyContext.Provider value={{ reply: null, trusted, live }}>{node}</ReplyContext.Provider>);

const imgProgram = (url: string, alt = "A picture") => `root = Card([i])\ni = Image(${JSON.stringify(alt)}, ${JSON.stringify(url)})`;
const queryProgram = (url: string, defaults = '{title: "default title"}', refresh = "") =>
  `root = Card([t])\nq = Query("public_json", {url: ${JSON.stringify(url)}}, ${defaults}${refresh ? ", " + refresh : ""})\nt = TextContent(q.title)`;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("the image gate", () => {
  const img = "https://images.example.com/cat.png";
  it("accepts https image fields and Markdown images and keeps their source unchanged", () => {
    const fields = [
      `root = Card([x])\nx = Image("cat", "${img}")`,
      `root = Card([x])\nx = ImageBlock("${img}", "cat")`,
      `root = Card([x])\nx = ImageGallery([{src: "${img}", alt: "cat"}])`,
      `root = Card([x])\nx = ImageText("${img}", "cat", "Title")`,
      `root = Card([x])\nx = ImageTextLarge("${img}", "cat", "Title")`,
      `root = Card([x])\nx = ContextCardBlock([h1, h2], "grid", true)\nh1 = ContextCardItem("a", "A", "one", "gray", "${img}")\nh2 = ContextCardItem("b", "B", "two", "gray")`,
      `root = Card([x])\nx = VisualCardBlock([v1, v2], "grid", true)\nv1 = VisualCardItem(BoldText("text", "A"), "a", "${img}")\nv2 = VisualCardItem(BoldText("text", "B"), "b")`,
      `root = Card([x])\nx = ListBlock([ListItem("T", "S", {src: "${img}", alt: "cat"})], "image")`,
      `root = Card([x])\nx = TextContent("see ![cat](${img})")`,
      `root = Card([x])\nx = MarkDownRenderer("see ![cat](${img})")`,
    ];
    for (const source of fields) {
      expect(check(source), source).toEqual({ ok: true });
      expect(recover(source).program, source).toBe(source);
    }
  });

  it("loads every picture prop only through /api/reply-image, never the remote address directly", () => {
    const url = "https://images.example.com/direct.png";
    const encoded = encodeURIComponent(url);
    const proxy = `/api/reply-image?url=${encoded}`;
    const programs = [
      `root = Card([x])\nx = Image("cat", "${url}")`,
      `root = Card([x])\nx = ImageBlock("${url}", "cat")`,
      `root = Card([x])\nx = ImageText("${url}", "cat", "Title")`,
      `root = Card([x])\nx = ImageTextLarge("${url}", "cat", "Title")`,
      `root = Card([x])\nx = ImageGallery([{src: "${url}", alt: "cat"}])`,
      `root = Card([x])\nx = ContextCardBlock([h1], "grid", true)\nh1 = ContextCardItem("a", "A", "one", "gray", "${url}")`,
      `root = Card([x])\nx = VisualCardBlock([v1], "grid", true)\nv1 = VisualCardItem(BoldText("text", "A"), "a", "${url}")`,
      `root = Card([x])\nx = ListBlock([ListItem("T", "S", {src: "${url}", alt: "cat"})], "image")`,
      `root = Card([x])\nx = TextContent("see ![cat](${url})")`,
      `root = Card([x])\nx = MarkDownRenderer("see ![cat](${url})")`,
    ];
    for (const source of programs) {
      const { container, unmount } = withReply(<RichBlock source={source} />, [url]);
      const imgs = [...container.querySelectorAll("img")];
      if (!source.includes("ContextCardBlock") && !source.includes("VisualCardBlock")) {
        expect(imgs.length, source).toBeGreaterThan(0);
      }
      for (const el of imgs) expect(el.getAttribute("src"), source).toBe(proxy);
      for (const el of container.querySelectorAll<HTMLElement>("*")) {
        if (el.style.backgroundImage) expect(el.style.backgroundImage, source).toContain(encoded);
      }
      expect(container.innerHTML, source).not.toContain(url);
      expect(container.innerHTML, source).not.toContain(`url(${url})`);
      unmount();
    }
  });

  it("keeps a shared image variable as text while the picture uses the proxy", () => {
    const url = "https://img.example.org/one.png";
    const source = `root = Card([Image("Corner",u),TextContent(u)])\nu = "${url}"`;
    const { container } = withReply(<RichBlock source={source} />, [url]);
    expect(container.textContent).toContain(url);
    expect(container.textContent).not.toContain("/api/reply-image");
    expect(container.querySelector("img")?.getAttribute("src")).toBe(`/api/reply-image?url=${encodeURIComponent(url)}`);
  });

  it("refuses http, data, relative, same-origin and credential image addresses everywhere", () => {
    const own = `${window.location.origin}/api/admin/users`;
    const bad = [
      "http://images.example.com/cat.png",
      "data:image/png;base64,AAAA",
      "/api/admin/users",
      "images/cat.png",
      "https://user:pass@images.example.com/cat.png",
      own,
    ];
    for (const url of bad) {
      for (const source of [
        `root = Card([x])\nx = Image("cat", ${JSON.stringify(url)})`,
        `root = Card([x])\nx = ImageBlock(${JSON.stringify(url)}, "cat")`,
        `root = Card([x])\nx = ImageGallery([{src: ${JSON.stringify(url)}, alt: "cat"}])`,
        `root = Card([x])\nx = TextContent("![cat](${url})")`,
      ]) {
        expect(check(source).ok, source).toBe(false);
      }
    }
    expect(check('root = Card([x])\nx = Image("cat", "https://")', false).ok).toBe(false);
    expect(check('root = Card([x])\nx = Image("cat", "https://ex', true).ok).toBe(true);
  });

  it("does not proxy a link that merely shares the image address", () => {
    const source = 'root = Card([x, i])\nx = TextContent("[page](https://example.com/page)")\ni = Image("a", "https://example.com/image.png")';
    expect(recover(source).program).toBe(source);
    const { container } = withReply(<RichBlock source={source} />, ["https://example.com/image.png"]);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com/page");
    expect(container.querySelector("img")?.getAttribute("src")).toBe("/api/reply-image?url=" + encodeURIComponent("https://example.com/image.png"));
  });
});

describe("native image loading and safety", () => {
  it("loads a trusted https address automatically through /api/reply-image and shows failure quietly with reserved space", async () => {
    const url = "https://images.example.com/a.png";
    const { container } = withReply(<RichBlock source={imgProgram(url, "A cat")} />, [url]);
    const img = await screen.findByRole("img", { name: "A cat" });
    expect(img.getAttribute("src")).toBe(`/api/reply-image?url=${encodeURIComponent(url)}`);
    fireEvent.error(img);
    await waitFor(() => expect(container.textContent).toContain("Picture unavailable"));
    expect(container.textContent).toContain("A cat");
    expect(container.textContent).toContain("images.example.com");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".ou-media-frame[data-reserve]")).not.toBeNull();
  });

  it("waits for a tap when the address is not in the reader's messages or a real tool result", async () => {
    const url = "https://images.example.com/secret.png?token=very-secret-looking-query";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { container } = withReply(<RichBlock source={imgProgram(url, "Secret")} />, []);
    expect(container.querySelector("img")).toBeNull();
    const button = screen.getByRole("button", { name: /Load picture from images\.example\.com/ });
    expect(container.textContent).toContain("images.example.com");
    expect(fetchSpy).not.toHaveBeenCalled();
    fireEvent.click(button);
    const img = await screen.findByRole("img", { name: "Secret" });
    expect(img.getAttribute("src")).toBe(`/api/reply-image?url=${encodeURIComponent(url)}`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a prefix or a different query of a trusted address does not count", () => {
    const user = "look at https://images.example.com/a.png?token=abc";
    const trusted = trustedAddresses([{ role: "user", text: user }], []);
    for (const { node, live } of [
      { node: <RichBlock source={imgProgram("https://images.example.com/a.png?token=abc123")} />, live: true },
      { node: <RichBlock source={imgProgram("https://images.example.com/a.png")} />, live: true },
      { node: <RichBlock source={imgProgram("https://images.example.com/a.png?token=abc&x=1")} />, live: true },
    ]) {
      const { container, unmount } = withReply(node, trusted, live);
      expect(container.querySelector("img")).toBeNull();
      expect(screen.getByRole("button", { name: /Load picture/ })).toBeTruthy();
      unmount();
    }
    const { container } = withReply(<RichBlock source={imgProgram("https://images.example.com/a.png?token=abc")} />, trusted);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      `/api/reply-image?url=${encodeURIComponent("https://images.example.com/a.png?token=abc")}`,
    );
  });

  it("never counts assistant text, a sources list or tool arguments; finished tool results count", () => {
    const url = "https://api.example.com/data.json?x=1";
    expect(trustedAddresses([{ role: "assistant", text: url }], [])).toEqual([]);
    expect(trustedAddresses([{ role: "user", text: "no url" }], [url])).toEqual([url]);
    expect(textAddresses("See (https://example.com/a?b=1).")).toEqual(["https://example.com/a?b=1"]);
    expect(toolResultTexts([{ state: "done", summary: url, detail: "https://wrong.example.com/arg" }])).toEqual([url]);
    expect(toolResultTexts([{ state: "failed", summary: url, detail: url }, { state: "running", summary: url }])).toEqual([]);
    const source = `root = Card([i], [{title: "t", sourceName: "s", url: "${url}"}])\ni = Image("a", "${url}")`;
    const { container, unmount } = withReply(<RichBlock source={source} />, []);
    expect(container.querySelector('img[src*="/api/reply-image"]')).toBeNull();
    expect(screen.getByRole("button", { name: /Load picture from api\.example\.com/ })).toBeTruthy();
    unmount();
  });

  it("loads nothing while streaming until the address and reply are complete", async () => {
    const url = "https://images.example.com/streamed.png";
    const source = imgProgram(url);
    const { container, rerender } = render(<RichBlock source={source} streaming />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByRole("button", { name: /Load picture/ })).toBeNull();
    rerender(
      <ReplyContext.Provider value={{ reply: null, trusted: [url], live: true }}>
        <RichBlock source={source} streaming={false} />
      </ReplyContext.Provider>,
    );
    expect((await screen.findByRole("img")).getAttribute("src")).toContain("/api/reply-image?url=");
  });

  it("renders all 12 gallery pictures through the image transport", async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `https://images.example.com/${i + 1}.png`);
    const source = `root = Card([g])\ng = ImageGallery([${urls.map((u, i) => `{src: ${JSON.stringify(u)}, alt: "Pic ${i + 1}"}`).join(", ")}])`;
    const { container } = withReply(<RichBlock source={source} />, urls);
    await screen.findByRole("button", { name: "Show All" });
    expect(container.querySelectorAll("img").length).toBe(5);
    fireEvent.click(screen.getByRole("button", { name: "Show All" }));
    await screen.findByText("All Photos");
    const imgs = [...document.querySelectorAll("img")];
    expect(imgs.length).toBeGreaterThanOrEqual(12);
    for (const u of urls) expect(imgs.some((img) => img.getAttribute("src") === `/api/reply-image?url=${encodeURIComponent(u)}`)).toBe(true);
  });
});

describe("the Query gate and transport", () => {
  const url = "https://api.example.com/data.json";
  const defaults = '{title: "default title"}';

  it("allows only Query(public_json, literal https url, defaults, refresh) and clamps refresh to 60s", () => {
    expect(check(queryProgram(url))).toEqual({ ok: true });
    expect(check(queryProgram(url, defaults, "30"))).toEqual({ ok: true });
    const source30 = queryProgram(url, defaults, "30");
    expect(recover(source30).program).toBe(source30);
    expect(check(queryProgram(url, defaults, "60"))).toEqual({ ok: true });
    expect(check(queryProgram(url, defaults, "-1")).ok).toBe(false);
    for (const bad of [
      `root = Card([t])\nq = Query("other_tool", {url: "${url}"}, {})\nt = TextContent(q.title)`,
      `root = Card([t])\nq = Query("public_json", {url: "http://api.example.com/data"}, {})\nt = TextContent(q.title)`,
      `root = Card([t])\nu = "${url}"\nq = Query("public_json", {url: u}, {})\nt = TextContent(q.title)`,
      `root = Card([t])\nq = Query("public_json", {url: "${url}", extra: 1}, {})\nt = TextContent(q.title)`,
      `root = Card([t])\nq = Query("public_json", {url: "${url}"}, {text: "[x](javascript:alert(1))"})\nt = TextContent(q.title)`,
      `root = Card([t])\nq = Mutation("public_json", {url: "${url}"})\nt = TextContent(q.title)`,
      `$s = "x"\nroot = Card([t])\nq = Query("public_json", {url: "${url}"}, {})\nt = TextContent(q.title)`,
    ]) {
      expect(check(bad).ok, bad).toBe(false);
    }
  });

  it("shows loading, never defaults as live, then fetched data and when it was fetched", async () => {
    let resolve!: (r: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = withReply(<RichBlock source={queryProgram(url, defaults)} />, [url]);
    expect(container.textContent).toContain("Loading live data");
    expect(container.textContent).not.toContain("default title");
    expect(container.querySelector("img")).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe("/api/reply-query");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(JSON.parse(String(init.body))).toEqual({ tool: "public_json", args: { url } });
    await act(async () => resolve(json(200, { data: { title: "Live title" }, fetchedAt: "2026-12-22T10:00:00Z" })));
    await waitFor(() => expect(container.textContent).toContain("Live title"));
    expect(container.textContent).toContain("Fetched at");
    const time = container.querySelector("time");
    expect(time?.getAttribute("dateTime")).toBe("2026-12-22T10:00:00Z");
    expect(time?.textContent).not.toBe("2026-12-22T10:00:00Z");
  });

  it("renders expressions over query results, bounded and sanitised", async () => {
    const program = `root = Card([c])\nq = Query("public_json", {url: "${url}"}, {items: []})\nc = TextContent(@Count(q.items))`;
    const fetchMock = vi.fn(async () => json(200, { data: { items: [1, 2, 3] }, fetchedAt: "2026-12-22T10:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = withReply(<RichBlock source={program} />, [url]);
    await waitFor(() => expect(container.textContent).toContain("3"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts query results with built-in expressions, but sanitises their text, links and images", () => {
    const program = `root = Card([c])\nq = Query("public_json", {url: "${url}"}, {items: []})\nc = TextContent(@Count(q.items))`;
    expect(check(program)).toEqual({ ok: true });
    expect(sanitizeQueryData({ text: "live", items: [1, 2] })).toEqual({ text: "live", items: [1, 2] });
    expect(() => sanitizeQueryData({ text: "[x](javascript:alert(1))" })).toThrow();
    expect(() => sanitizeQueryData({ text: "![x](http://example.com/a.png)" })).toThrow();
    expect(sanitizeQueryData({ text: "![x](https://example.com/a.png)" })).toEqual({
      text: "![x](https://example.com/a.png)",
    });
    expect(() => sanitizeQueryData({ text: "x".repeat(20_001) })).toThrow();
  });

  it("shows the Load data gate for an untrusted address, makes no request, and loads after the tap", async () => {
    const secret = "https://api.example.com/data.json?token=super-long-secret-looking-query";
    const fetchMock = vi.fn(async () => json(200, { data: { title: "After tap" }, fetchedAt: "2026-12-22T10:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = withReply(<RichBlock source={queryProgram(secret, defaults)} />, []);
    const button = screen.getByRole("button", { name: "Load data" });
    expect(container.textContent).toContain("api.example.com");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("default title");
    fireEvent.click(button);
    await waitFor(() => expect(container.textContent).toContain("After tap"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("loads trusted queries with refresh no faster than 60 seconds, only while visible, and stops on unmount", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => json(200, { data: { title: "Tick" }, fetchedAt: "2026-12-22T10:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = withReply(<RichBlock source={queryProgram(url, defaults, "30")} />, [url]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows error and empty states with Retry and never the defaults", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls++;
      if (calls === 1) return json(502, { error: { code: "QUERY_FAILED", message: "nope" } });
      return json(200, { data: { title: "Recovered" }, fetchedAt: "2026-12-22T10:00:00Z" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = withReply(<RichBlock source={queryProgram(url, defaults)} />, [url]);
    await waitFor(() => expect(container.textContent).toContain("Live data unavailable."));
    expect(container.textContent).not.toContain("default title");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(container.textContent).toContain("Recovered"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows an empty state with Retry", async () => {
    const fetchMock = vi.fn(async () => json(200, { data: [], fetchedAt: "2026-12-22T10:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const { container } = withReply(<RichBlock source={queryProgram(url, defaults)} />, [url]);
    await waitFor(() => expect(container.textContent).toContain("No live data."));
    expect(container.textContent).not.toContain("default title");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("loads nothing while streaming until the reply is complete", async () => {
    const fetchMock = vi.fn(async () => json(200, { data: { title: "Done" }, fetchedAt: "2026-12-22T10:00:00Z" }));
    vi.stubGlobal("fetch", fetchMock);
    const source = queryProgram(url, defaults);
    const { rerender, container } = render(
      <ReplyContext.Provider value={{ reply: null, trusted: [url], live: true }}>
        <RichBlock source={source} streaming />
      </ReplyContext.Provider>,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("default title");
    rerender(
      <ReplyContext.Provider value={{ reply: null, trusted: [url], live: true }}>
        <RichBlock source={source} streaming={false} />
      </ReplyContext.Provider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(container.textContent).toContain("Done"));
  });
});

describe("read-only pages, share pictures, copy and export", () => {
  const url = "https://images.example.com/a.png";
  const queryUrl = "https://api.example.com/live.json";

  it("shows alt and host for pictures and a quiet note for live data, with no request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const a = render(<RichBlock source={imgProgram(url, "Alt words")} />);
    expect(a.container.textContent).toContain("Alt words");
    expect(a.container.textContent).toContain("images.example.com");
    expect(a.container.querySelector("img")).toBeNull();
    a.unmount();
    const b = render(<RichBlock source={queryProgram(queryUrl)} />);
    expect(b.container.textContent).toContain("Live data is available in the chat.");
    expect(b.container.textContent).not.toContain("default title");
    expect(fetchMock).not.toHaveBeenCalled();
    b.unmount();
  });

  it("the blog reader and shared page make no image or query request", async () => {
    const fetchMock = vi.fn(async (path: string) => {
      if (String(path).startsWith("/api/shared/")) {
        return json(200, {
          title: "Shared",
          sharedAt: "2026-12-22T00:00:00Z",
          turns: [
            { role: "assistant", text: queryProgram(queryUrl) },
            { role: "assistant", text: imgProgram(url, "Shared pic") },
          ],
        });
      }
      return json(404, {});
    });
    vi.stubGlobal("fetch", fetchMock);
    const r = render(<ReaderBlock markup={imgProgram(url, "Blog pic")} fallback="plain" />);
    expect(r.container.textContent).toContain("Blog pic");
    expect(r.container.textContent).toContain("images.example.com");
    expect(r.container.querySelector("img")).toBeNull();
    r.unmount();
    const q = render(<ReaderBlock markup={queryProgram(queryUrl)} fallback="plain" />);
    expect(q.container.textContent).toContain("Live data is available in the chat.");
    q.unmount();
    const s = render(<SharedChat token={"A".repeat(40) + "b-_"} />);
    await screen.findByRole("heading", { name: "Shared" });
    expect(await screen.findByText(/Live data is available in the chat/)).toBeTruthy();
    expect(screen.getByText(/Shared pic/)).toBeTruthy();
    expect(screen.getByText(/images.example.com/)).toBeTruthy();
    const calls = fetchMock.mock.calls.map(([p]) => String(p));
    expect(calls.every((p) => p.startsWith("/api/shared/"))).toBe(true);
    expect(s.container.querySelector("img")).toBeNull();
    s.unmount();
  });

  it("share pictures render alt and host and live-data note; copy/export fetch nothing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await answerBlocks(imgProgram(url, "Pic alt"))).toEqual([{ kind: "image", alt: "Pic alt", host: "images.example.com", url }]);
    expect(await answerBlocks(queryProgram(queryUrl))).toEqual(
      expect.arrayContaining([{ kind: "para", runs: [{ text: "Live data is available in the chat." }], muted: true }]),
    );
    const md = await toMarkdown("Chat", [{ seq: 0, role: "assistant", text: imgProgram(url, "Pic alt") }], new Date("2026-12-22T00:00:00Z"));
    expect(md).toContain("https://images.example.com/a.png");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
const proxySrc = (url: string) => `/api/reply-image?url=${encodeURIComponent(url)}`;

describe("reply data and picture review cases", () => {
  const urlA = "https://api.example.com/a.json";
  const urlB = "https://api.example.com/b.json";

  it("keeps the written reply and other live data while one query loads then fails, and retries only the failed one", async () => {
    let releaseB!: (r: Response) => void;
    let callsA = 0;
    let callsB = 0;
    const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.args.url === urlA) {
        callsA++;
        return json(200, { data: { title: "Live A" }, fetchedAt: "2026-12-22T10:00:00Z" });
      }
      callsB++;
      if (callsB === 1) return new Promise<Response>((r) => (releaseB = r));
      return json(200, { data: { title: "Live B" }, fetchedAt: "2026-12-22T10:00:00Z" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const source = `root = Card([written, a, b])
written = TextContent("Written words stay")
qa = Query("public_json", {url: ${JSON.stringify(urlA)}}, {title: "DEFAULT A"})
qb = Query("public_json", {url: ${JSON.stringify(urlB)}}, {title: "DEFAULT B"})
a = TextContent(qa.title)
b = TextContent(qb.title)`;
    const { container, unmount } = withReply(<RichBlock source={source} />, [urlA, urlB]);
    expect(container.textContent).toContain("Written words stay");
    expect(container.textContent).not.toContain("DEFAULT A");
    expect(container.textContent).not.toContain("DEFAULT B");
    await waitFor(() => expect(container.textContent).toContain("Live A"));
    expect(container.textContent).toContain("Loading live data");
    expect(container.textContent).toContain("Written words stay");
    await act(async () => releaseB(json(502, { error: { code: "QUERY_FAILED" } })));
    await waitFor(() => expect(container.textContent).toContain("Live data unavailable."));
    expect(container.textContent).toContain("Live A");
    expect(container.textContent).toContain("Written words stay");
    const beforeA = callsA;
    const beforeB = callsB;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(container.textContent).toContain("Live B"));
    expect(callsB).toBeGreaterThan(beforeB);
    expect(callsA).toBe(beforeA);
    unmount();
  });

  it("keeps the last data and its time with a quiet note after a failed refresh", async () => {
    vi.useFakeTimers();
    let n = 0;
    const fetchMock = vi.fn(async () => {
      n++;
      if (n === 2) return json(502, { error: { code: "QUERY_FAILED" } });
      return json(200, { data: { title: n === 1 ? "Before" : "After" }, fetchedAt: n === 1 ? "2026-12-21T10:00:00Z" : "2026-12-22T10:00:00Z" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container, unmount } = withReply(<RichBlock source={queryProgram(urlA, '{title: "DEFAULT"}', "60")} />, [urlA]);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.textContent).toContain("Before");
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(container.textContent).toContain("Could not refresh live data.");
    expect(container.textContent).toContain("Before");
    expect(container.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-21T10:00:00Z");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.textContent).toContain("After");
    expect(container.querySelector("time")?.getAttribute("dateTime")).toBe("2026-12-22T10:00:00Z");
    unmount();
  });

  it("shows today as local time only, older as a date too, and never puts ISO in text", () => {
    const now = new Date(2026, 11, 22, 12, 0);
    const today = new Date(2026, 11, 22, 10, 30).toISOString();
    const old = new Date(2026, 11, 20, 10, 30).toISOString();
    expect(fetchedLabel(today, now)).not.toContain("2026-");
    expect(fetchedLabel(old, now)).toContain("20 Dec 2026");
  });

  it("keeps approved gallery pictures when others wait and groups waiting pictures by host", async () => {
    const a = "https://img.example.com/a.png";
    const b = "https://img.example.com/b.png";
    const c = "https://img.example.com/c.png";
    const d = "https://other.example.com/d.png";
    const source = `root = Card([g])
g = ImageGallery([{src: ${JSON.stringify(a)}, alt: "A"}, {src: ${JSON.stringify(b)}, alt: "B"}, {src: ${JSON.stringify(c)}, alt: "C"}, {src: ${JSON.stringify(d)}, alt: "D"}])`;
    const { container, unmount } = withReply(<RichBlock source={source} />, [a]);
    expect(await screen.findByRole("img", { name: "A" })).toBeTruthy();
    expect(container.querySelector("img")?.getAttribute("src")).toBe(`/api/reply-image?url=${encodeURIComponent(a)}`);
    const two = screen.getByRole("button", { name: /Load 2 pictures from img\.example\.com/ });
    const one = screen.getByRole("button", { name: /Load picture from other\.example\.com/ });
    expect(two).toBeTruthy();
    expect(one).toBeTruthy();
    fireEvent.click(two);
    await screen.findByRole("img", { name: "B" });
    expect(screen.getByRole("img", { name: "C" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Load picture from other\.example\.com/ })).toBeTruthy();
    unmount();
  });

  it("makes only the broken gallery picture unavailable and keeps the others", async () => {
    const urls = ["https://img.example.com/1.png", "https://img.example.com/2.png", "https://img.example.com/3.png"];
    const source = `root = Card([g])
g = ImageGallery([${urls.map((u, i) => `{src: ${JSON.stringify(u)}, alt: "P${i + 1}"}`).join(", ")}])`;
    const { container } = withReply(<RichBlock source={source} />, urls);
    const one = await screen.findByRole("img", { name: "P1" });
    fireEvent.error(one);
    await waitFor(() => expect(container.textContent).toContain("Picture unavailable"));
    expect(container.querySelector(`img[src="${proxySrc(urls[0])}"]`)).toBeNull();
    expect(container.querySelector(`img[src="${proxySrc(urls[1])}"]`)).not.toBeNull();
    expect(container.querySelector(`img[src="${proxySrc(urls[2])}"]`)).not.toBeNull();
  });

  it("removes a list picture that fails to load without leaving a broken image", async () => {
    const url = "https://img.example.com/list.png";
    const source = `root = Card([l])
l = ListBlock([ListItem("Title", "Sub", {src: ${JSON.stringify(url)}, alt: "Thumb"})], "image")`;
    const { container } = withReply(<RichBlock source={source} />, [url]);
    const img = await screen.findByRole("img", { name: "Thumb" });
    fireEvent.error(img);
    await waitFor(() => expect(container.querySelector("img")).toBeNull());
    expect(container.textContent).toContain("Title");
  });

  it("resets picture failure on address change, names the Load button with its host and moves focus to the picture", async () => {
    const a = "https://img.example.com/a.png";
    const b = "https://img.example.com/b.png";
    const { container, rerender } = withReply(<RichBlock source={imgProgram(a, "A")} />, [a]);
    const first = await screen.findByRole("img", { name: "A" });
    fireEvent.error(first);
    await waitFor(() => expect(container.textContent).toContain("Picture unavailable"));
    expect(screen.queryAllByRole("status")).toEqual([]);
    rerender(<ReplyContext.Provider value={{ reply: null, trusted: [b], live: true }}><RichBlock source={imgProgram(b, "B")} /></ReplyContext.Provider>);
    await screen.findByRole("img", { name: "B" });
    const c = "https://img.example.com/c.png";
    const gate = withReply(<RichBlock source={imgProgram(c, "C")} />, []);
    const button = screen.getByRole("button", { name: /Load picture from img\.example\.com/ });
    button.focus();
    fireEvent.click(button);
    await screen.findByRole("img", { name: "C" });
    expect(document.activeElement?.classList.contains("ou-media-live")).toBe(true);
    expect(gate.container.querySelectorAll("[role=status]").length).toBe(0);
  });

  it("ignores old speculative trusted aliases", () => {
    const url = "https://img.example.com/alias.png";
    const value = { reply: null, trustedUrls: [url], allowed: [url], autoLoad: [url], live: true } as never;
    render(<ReplyContext.Provider value={value}><RichBlock source={imgProgram(url, "Alias")} /></ReplyContext.Provider>);
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: /Load picture from img\.example\.com/ })).toBeTruthy();
  });
});

describe("readable tables and read-only cards", () => {
  const visual = (url: string) => `root = Card([b])
b = VisualCardBlock([v1, v2], "grid", true, @ToAssistant("More"))
v1 = VisualCardItem(BoldText("text", "Eiffel Tower", "Open daily"), "eiffel", "${url}")
v2 = VisualCardItem(BoldText("text", "The Louvre", "Largest museum"), "louvre")`;

  it("formats numeric table cells with the header-aware formatter and keeps numeric strings, stacking narrow tables", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    const source = `root = Card([t])
t = Table([Col("Amount",[6000000,1234.5]),Col("Code",["6000000","42"]),Col("Year",[2024,2025])])`;
    const { container } = withReply(<RichBlock source={source} />, [], false);
    expect(container.querySelector(".ou-table-stack.stacked")).not.toBeNull();
    const cells = [...container.querySelectorAll(".openui-table-cell")].map((td) => [td.getAttribute("data-label"), td.textContent]);
    expect(cells).toContainEqual(["Amount", "6.000.000"]);
    expect(cells).toContainEqual(["Amount", "1.234,5"]);
    expect(cells).toContainEqual(["Code", "6000000"]);
    expect(cells).toContainEqual(["Code", "42"]);
    expect(cells).toContainEqual(["Year", "2024"]);
    expect(container.querySelector(".ou-table-stack.stacked .openui-table-header")).not.toBeNull();
  });

  it("collapses a failed or absent VisualCard picture, keeps the text, and keeps the approval button", async () => {
    const url = "https://img.example.com/missing.png";
    class Probe {
      onerror: (() => void) | null = null;
      onload: (() => void) | null = null;
      set src(_: string) { queueMicrotask(() => this.onerror?.()); }
      get src() { return ""; }
    }
    vi.stubGlobal("Image", Probe);
    const { container, unmount } = withReply(<RichBlock source={visual(url)} />, [url]);
    expect(container.querySelector('[style*="--openui-visual-card-image"]')).not.toBeNull();
    await waitFor(() => expect(container.querySelector('[style*="--openui-visual-card-image"]')).toBeNull());
    expect(container.textContent).toContain("Eiffel Tower");
    expect(container.textContent).toContain("The Louvre");
    unmount();
    const context = `root = Card([b])
b = ContextCardBlock([c1, c2], "grid", true, @ToAssistant("More"))
c1 = ContextCardItem("a", "Alpha", "One", "gray", "${url}")
c2 = ContextCardItem("b", "Beta", "Two", "gray")`;
    const ctx = withReply(<RichBlock source={context} />, [url]);
    expect(ctx.container.querySelector('[style*="background-image"]')).not.toBeNull();
    await waitFor(() => expect(ctx.container.querySelector('[style*="background-image"]')).toBeNull());
    expect(ctx.container.textContent).toContain("Alpha");
    expect(ctx.container.textContent).toContain("Beta");
    ctx.unmount();
    const gated = "https://img.example.com/gated.png";
    const gate = withReply(<RichBlock source={visual(gated)} />, []);
    expect(gate.container.querySelector('[style*="--openui-visual-card-image"]')).toBeNull();
    expect(screen.getByRole("button", { name: /Load picture/ })).toBeTruthy();
    expect(gate.container.textContent).toContain("Eiffel Tower");
  });

  it.each([
    ["SnippetCardBlock", `root = Card([b])
b = SnippetCardBlock([i1, i2], "grid", true, @ToAssistant("More"))
i1 = SnippetCardItem("rev", l1, r1)
l1 = IconText(ic1, "neutral", "m", "Revenue", "Month to date", false, "horizontal")
ic1 = Icon("circle-dollar-sign", "finance")
r1 = BoldText("number", "$48,200", "+8.1%", "metric")
i2 = SnippetCardItem("users", l2, r2)
l2 = IconText(ic2, "neutral", "m", "Active Users", "This month", false, "horizontal")
ic2 = Icon("users", "people")
r2 = BoldText("number", "1,204", "+3.4%", "metric")`, "Revenue"],
    ["OverviewCardBlock", `root = Card([b])
b = OverviewCardBlock([o1, o2], "grid", true, @ToAssistant("More"))
o1 = OverviewCardItem("visitors", t1, m1)
t1 = IconText(ic1, "neutral", "m", "Annual Visitors", "2024 arrivals", false, "vertical")
ic1 = Icon("users", "people")
m1 = MetricIndicatorInline("48.7M", "tourists")
o2 = OverviewCardItem("museums", t2, m2)
t2 = IconText(ic2, "neutral", "m", "Museums", "Cultural sites", false, "vertical")
ic2 = Icon("landmark", "buildings")
m2 = MetricIndicatorInline("2,370+", "across the city")`, "Annual Visitors"],
    ["ContextCardBlock", `root = Card([b])
b = ContextCardBlock([c1, c2], "grid", true, @ToAssistant("More"))
c1 = ContextCardItem("museums", "Art & Museums", "143 museums.", "gray")
c2 = ContextCardItem("food", "Gastronomy", "9,000 restaurants.", "gray")`, "Art & Museums"],
    ["CompositeCardBlock", `root = Card([b])
b = CompositeCardBlock([c1, c2], "grid", true, @ToAssistant("More"))
c1 = CompositeCardItem("widget-pro", h1, [t1], f1)
h1 = IconText(ic1, "neutral", "m", "Widget Pro", "Best seller", true, "horizontal")
ic1 = Icon("package", "shopping")
t1 = Text("text", "Compact desk widget.", "Hardware")
f1 = { price: p1, button: b1 }
p1 = BoldText("number", "$29.00")
b1 = Button("View details", @ToAssistant("Show details"), "secondary")
c2 = CompositeCardItem("widget-mini", h2, [t2], f2)
h2 = IconText(ic2, "neutral", "m", "Widget Mini", "New arrival", true, "horizontal")
ic2 = Icon("box", "shopping")
t2 = Text("text", "Pocket sized widget.", "Hardware")
f2 = { price: p2, button: b2 }
p2 = BoldText("number", "$14.00")
b2 = Button("View details", @ToAssistant("Show details"), "secondary")`, "Widget Pro"],
    ["VisualCardBlock", visual(""), "Eiffel Tower"],
  ])("%s is inert on a shared page: no button role, tab stop, chevron or click", async (_name, source, text) => {
    const { container } = render(<RichBlock source={source} />);
    const block = container.querySelector(".ou-block");
    expect(block).not.toBeNull();
    expect(block!.textContent).toContain(text);
    expect(block!.querySelectorAll('[role="button"], button, [tabindex="0"]').length).toBe(0);
    expect(block!.querySelectorAll(".openui-value-card__chevron, .openui-overview-card__chevron, .openui-context-card__chevron, .openui-visual-first-card__action").length).toBe(0);
    expect(block!.querySelectorAll('[class*="--clickable"]').length).toBe(0);
  });
});
