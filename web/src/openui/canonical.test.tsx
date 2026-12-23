// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { check } from "./validate";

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
const withReply = (node: React.ReactNode, trusted: string[] = [LIVE]) =>
  render(<ReplyContext.Provider value={{ reply: null, trusted, live: true }}>{node}</ReplyContext.Provider>);

describe("media and query requests send the canonical address", () => {
  it("loads a picture through /api/reply-image with the canonical address", async () => {
    const raw = "HTTPS://Images.Example.COM:443/Cat.PNG";
    const canonical = "https://images.example.com/Cat.PNG";
    const source = `root = Card([x])\nx = Image("cat", ${JSON.stringify(raw)})`;
    expect(check(source)).toEqual({ ok: true });
    const { container } = withReply(<RichBlock source={source} />, [canonical]);
    const img = await screen.findByRole("img", { name: "cat" });
    expect(img.getAttribute("src")).toBe(`/api/reply-image?url=${encodeURIComponent(canonical)}`);
    expect(container.innerHTML).not.toContain(encodeURIComponent("https://images.example.com:443"));
  });

  it("queries the server with the canonical address", async () => {
    const raw = "HTTPS://API.Example.COM:443/Report.JSON";
    const canonical = "https://api.example.com/Report.JSON";
    const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ tool: "public_json", args: { url: canonical } });
      return live({ title: "Canonical" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const source = [
      "root = Card([t])",
      `q = Query("public_json", {url: ${JSON.stringify(raw)}}, null)`,
      "t = TextContent(q.title)",
    ].join("\n");
    expect(check(source)).toEqual({ ok: true });
    const { container } = withReply(<RichBlock source={source} />, [canonical]);
    await waitFor(() => expect(container.textContent).toContain("Canonical"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    "https://example.org:8443/a.png",
    "https://example.org:0443/a.png",
    "https://@example.org/a.png",
    "https://example.org/a.png ",
    "https://192.0.2.1/a.png",
    "https://127.0.0.1/a.png",
  ])("shows %s as unavailable directly, without a Load button", (raw) => {
    const source = `root = Card([x])\nx = Image("cat", ${JSON.stringify(raw)})`;
    expect(check(source).ok, raw).toBe(false);
    // The same value can arrive through live data rather than the reply source.
    vi.stubGlobal("fetch", vi.fn(async () => live({ src: raw })));
    const querySource = [
      "root = Card([x])",
      `q = Query("public_json", {url: ${JSON.stringify(LIVE)}}, null)`,
      'x = Image("cat", q.src)',
    ].join("\n");
    const { container } = withReply(<RichBlock source={querySource} />);
    // Before the query finishes it is a placeholder; after it finishes it must be unavailable, never a gate.
    expect(screen.queryByRole("button", { name: /Load picture/ })).toBeNull();
    return waitFor(() => {
      expect(container.textContent).toContain("Fetched at");
      expect(container.querySelector("img")).toBeNull();
      expect(screen.queryByRole("button", { name: /Load picture/ })).toBeNull();
    });
  });
});
