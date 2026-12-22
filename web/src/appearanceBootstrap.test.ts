// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyAppearance, loadAppearance } from "./appearance";

const web = join(__dirname, "..");
const code = readFileSync(join(web, "public", "appearance-bootstrap.js"), "utf8");
const html = readFileSync(join(web, "index.html"), "utf8");
const root = document.documentElement;
const ATTRS = ["data-theme", "data-openui-theme", "data-text", "data-focus", "data-sidebar"];
const metas = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];

function reset() {
  for (const name of ATTRS) root.removeAttribute(name);
  root.style.removeProperty("color-scheme");
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove());
  for (const [media, content] of [["(prefers-color-scheme: light)", "#f6f3ec"], ["(prefers-color-scheme: dark)", "#131210"]]) {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = content;
    meta.media = media;
    document.head.append(meta);
  }
}

function snapshot() {
  return {
    attrs: Object.fromEntries(ATTRS.map((name) => [name, root.getAttribute(name)])),
    scheme: root.style.getPropertyValue("color-scheme"),
    metas: metas().map((m) => m.content),
  };
}

type Store = { getItem(key: string): string | null };
const stored = (value: string | null): Store => ({ getItem: () => value });
const throwing: Store = { getItem: () => { throw new Error("storage unavailable"); } };

function runBootstrap(storage: Store) {
  reset();
  new Function("localStorage", "document", code)(storage, document);
  return snapshot();
}

function runAppearance(storage: Store) {
  reset();
  vi.stubGlobal("localStorage", storage);
  applyAppearance(loadAppearance());
  return snapshot();
}

afterEach(() => {
  vi.unstubAllGlobals();
  reset();
});

describe("appearance bootstrap before the first paint", () => {
  it("is a same-origin classic script in the head, before the app stylesheet entry", () => {
    expect(html).toContain('<script src="/appearance-bootstrap.js"></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    const scriptAt = html.indexOf('<script src="/appearance-bootstrap.js"></script>');
    const headEnd = html.indexOf("</head>");
    expect(scriptAt).toBeGreaterThan(-1);
    expect(scriptAt).toBeLessThan(headEnd);
    const appAt = html.indexOf('<script type="module" src="/src/main.tsx"></script>');
    expect(scriptAt).toBeLessThan(appAt);
    expect(html.slice(scriptAt, scriptAt + 80)).not.toMatch(/async|defer/);
  });

  it("paints the stored appearance exactly as appearance.ts applies it", () => {
    const cases: (string | null)[] = [
      null,
      JSON.stringify({ theme: "dark", text: "normal", focus: false, sidebar: "normal" }),
      JSON.stringify({ theme: "light", text: "larger", focus: true, sidebar: "wide" }),
      JSON.stringify({ theme: "dark", text: "large", focus: true, sidebar: "narrow" }),
      JSON.stringify({ theme: "system", text: "large", focus: true, sidebar: "narrow" }),
      JSON.stringify({ theme: "purple", text: "huge", focus: "yes", sidebar: "huge" }),
      "",
      "{",
      "null",
    ];
    for (const value of cases) {
      const storage = stored(value);
      expect(runBootstrap(storage), String(value)).toEqual(runAppearance(storage));
    }
  });

  it("handles inaccessible storage by falling back to the defaults", () => {
    expect(runBootstrap(throwing)).toEqual(runAppearance(throwing));
  });
});
