// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import RichBlock from "./Block";
import { ReplyContext } from "./reply";
import { recover } from "./validate";

const styles = readFileSync(join(__dirname, "../styles.css"), "utf8");

function cssRule(header: string): string {
  const start = styles.indexOf(header);
  expect(start, header + " is missing from styles.css").toBeGreaterThan(-1);
  let depth = 0;
  for (let i = styles.indexOf("{", start); i < styles.length; i++) {
    if (styles[i] === "{") depth++;
    else if (styles[i] === "}" && --depth === 0) return styles.slice(start, i + 1);
  }
  throw new Error(header + " is not closed");
}

beforeAll(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never;
  globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as never;
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const withReply = (node: React.ReactNode, trusted: string[] = [], live = true) =>
  render(<ReplyContext.Provider value={{ reply: null, trusted, live }}>{node}</ReplyContext.Provider>);

describe("R5: image text keeps its written identity while the picture waits", () => {
  const url = "https://example.org/main.png";
  const source = `root = Card([b])\nb = ImageText("${url}", "Photo", "Depot A", "Main gate")`;

  it("shows title and subtitle before approval and uses a compact named gate button", async () => {
    const { container } = withReply(<RichBlock source={source} />, []);
    expect(container.textContent).toContain("Depot A");
    expect(container.textContent).toContain("Main gate");
    const gate = screen.getByRole("button", { name: "Load picture from example.org" });
    expect(gate.textContent?.trim()).toBe("");
    expect(gate.querySelector("svg")).toBeTruthy();
    fireEvent.click(gate);
    const img = await screen.findByRole("img", { name: "Photo" });
    expect(img.getAttribute("src")).toBe("/api/reply-image?url=" + encodeURIComponent(url));
    expect(container.textContent).toContain("Depot A");
    expect(container.textContent).toContain("Main gate");
  });

  it("shows title and subtitle on shared read-only pages without loading the picture", () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { container } = render(<RichBlock source={source} />);
    expect(container.textContent).toContain("Depot A");
    expect(container.textContent).toContain("Main gate");
    expect(container.querySelector("img")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps title and subtitle on large image text before approval", () => {
    const large = `root = Card([b])\nb = ImageTextLarge("${url}", "Photo", "Depot B", "Side gate")`;
    const { container } = withReply(<RichBlock source={large} />, []);
    expect(container.textContent).toContain("Depot B");
    expect(container.textContent).toContain("Side gate");
    expect(screen.getByRole("button", { name: "Load picture from example.org" })).toBeTruthy();
  });

  it("gives the compact thumbnail gate a 44px touch target", () => {
    expect(styles).toContain(".ou-media-thumb-gate");
    expect(styles).toContain(".openui-image-text__image-container.ou-image-text-gate { width: var(--ctl-lg) !important; height: var(--ctl-lg) !important; }");
  });
});

describe("R7: long tokens wrap without collision or inner horizontal scroll", () => {
  it("allows emergency wrapping in table cells, headers and stacked labels", () => {
    expect(cssRule(".openui-root .openui-table-cell, .openui-root .openui-table-head {")).toMatch(/overflow-wrap:\s*anywhere/);
    expect(cssRule(".openui-root .openui-table-cell {")).toMatch(/min-width:\s*0/);
    expect(cssRule(".ou-table-stack.stacked .openui-table-cell::before {")).toMatch(/overflow-wrap:\s*anywhere/);
    expect(styles).toMatch(/\.ou-table-stack\.stacked \.openui-table-cell\.ou-cell-two-line/);
  });
});

describe("P1: paging brings the new page into view", () => {
  const rows = Array.from({ length: 23 }, (_, i) => i + 1);
  const source = `root = Card([t])\nt = Table([Col("Name", [${rows.map((n) => JSON.stringify("Row " + n)).join(", ")}]), Col("Value", [${rows.join(", ")}])])`;

  it("scrolls to the table after Next/Previous and leaves focus on the pager", async () => {
    const { container } = render(
      <div className="log">
        <ReplyContext.Provider value={{ reply: null, trusted: [], live: true }}>
          <RichBlock source={source} />
        </ReplyContext.Provider>
      </div>,
    );
    const log = container.querySelector(".log") as HTMLElement;
    let scrollTop = 1000;
    Object.defineProperty(log, "scrollTop", { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } });
    log.getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 320, width: 320, height: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const table = container.querySelector(".openui-table-container") as HTMLElement;
    table.getBoundingClientRect = () => ({ top: -500, bottom: 100, left: 0, right: 320, width: 320, height: 600, x: 0, y: -500, toJSON: () => ({}) }) as DOMRect;
    expect(scrollTop).toBe(1000);
    const next = screen.getByRole("button", { name: "Next page" });
    next.focus();
    fireEvent.click(next);
    await waitFor(() => expect(scrollTop).toBeLessThan(1000));
    expect(document.activeElement).toBe(next);
    expect(screen.getByText("Row 11")).toBeTruthy();
    fireEvent.click(next);
    await waitFor(() => expect(screen.getByText("Row 21")).toBeTruthy());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Previous page" })));
  });
});

describe("P4: counting uses of a name ignores keys, members and strings", () => {
  it("removes an unused named url after inlining the query literal", () => {
    const source = [
      "root = Card([t])",
      'url = "https://data.example.org/demo"',
      'q = Query("public_json", {url: url}, null)',
      't = TextContent("Data: " + q.title)',
    ].join("\n");
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.verdict).toEqual({ ok: true });
    expect(got.program).toContain('{url: "https://data.example.org/demo"}');
    expect(got.program).not.toMatch(/^url\s*=/m);
  });

  it("does not count a member name or a string as a reference to the named url", () => {
    const source = [
      "root = Card([t])",
      'url = "https://data.example.org/demo"',
      'q = Query("public_json", {url: url}, null)',
      't = TextContent("url " + (q.url ?? "none"))',
    ].join("\n");
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.verdict).toEqual({ ok: true });
    expect(got.program).not.toMatch(/^url\s*=/m);
  });

  it("keeps the named url when another displayed component uses it", () => {
    const source = [
      "root = Card([t, addr])",
      'url = "https://data.example.org/demo"',
      'q = Query("public_json", {url: url}, null)',
      't = TextContent(q.title)',
      "addr = TextContent(url)",
    ].join("\n");
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.verdict).toEqual({ ok: true });
    expect(got.program).toMatch(/^url\s*=/m);
    expect(got.program).toContain("addr = TextContent(url)");
  });
});

describe("optional: a malformed later root does not replace an earlier complete answer", () => {
  it("keeps the earlier answer instead of showing a refusal", () => {
    const source = 'root = Card([a])\na = TextContent("Confirmed 5")\nroot = Card([missing])';
    const got = recover(source);
    expect(got.ok).toBe(true);
    expect(got.verdict.ok).toBe(true);
    expect(got.program).toContain("Confirmed 5");
    expect(got.program).not.toContain("missing");
    const { container } = render(<RichBlock source={source} />);
    expect(container.querySelector(".ou-fallback")).toBeNull();
    expect(container.textContent).toContain("Confirmed 5");
  });
});

describe("P6: phone carousel stacks its slides", () => {
  it("stacks carousel items vertically and stops sideways scrolling on phones", () => {
    const content = cssRule(".openui-root .openui-carousel-content {");
    expect(content).toMatch(/flex-direction:\s*column/);
    expect(content).toMatch(/overflow:\s*visible/);
    expect(content).not.toMatch(/overflow-x:\s*auto/);
    expect(cssRule(".openui-root .openui-carousel-item {")).toMatch(/width:\s*100%/);
  });
});

describe("P6b: card-block carousels stack on phones", () => {
  it("stacks medium and small card-block carousel tracks and items without sideways scroll", () => {
    for (const size of ["medium", "small"]) {
      const carousel = cssRule(`.openui-root .openui-${size}-card-block__carousel {`);
      expect(carousel).toMatch(/overflow:\s*visible/);
      expect(carousel).not.toMatch(/overflow-x:\s*auto/);
      expect(cssRule(`.openui-root .openui-${size}-card-block__carousel-track {`)).toMatch(/display:\s*block/);
      const item = cssRule(`.openui-root .openui-${size}-card-block__carousel-item {`);
      expect(item).toMatch(/width:\s*100%/);
      expect(item).toMatch(/flex-shrink:\s*0|min-width:\s*0/);
    }
  });
});

describe("P7: reply controls use the calm selected look", () => {
  it("styles active tabs with the peri surface and ink text in both themes", () => {
    const active = cssRule('.openui-root .openui-tabs-clear .openui-tabs-trigger[data-state="active"] {');
    expect(active).toMatch(/background:\s*var\(--peri\)/);
    expect(active).toMatch(/color:\s*var\(--ink\)/);
    expect(active).toMatch(/border[^;]*var\(--hair\)/);
    expect(active).not.toContain("--cobalt");
  });

  it("keeps primary form buttons in the app's normal button colour", () => {
    const primary = cssRule(".openui-root .openui-button-base-primary {");
    expect(primary).toMatch(/background:\s*var\(--cobalt\)/);
    expect(primary).toMatch(/color:\s*var\(--cobalt-ink\)/);
  });
});
