// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyAppearance, DEFAULT_APPEARANCE } from "./appearance";

const root = document.documentElement;
const web = join(__dirname, "..");
const metas = () => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];

function addMetas() {
  const light = document.createElement("meta");
  light.name = "theme-color";
  light.content = "#f6f3ec";
  light.media = "(prefers-color-scheme: light)";
  const dark = document.createElement("meta");
  dark.name = "theme-color";
  dark.content = "#131210";
  dark.media = "(prefers-color-scheme: dark)";
  document.head.append(light, dark);
}

afterEach(() => {
  metas().forEach((m) => m.remove());
  localStorage.clear();
});

describe("appearance metadata follows the app's paper and charcoal", () => {
  it("keeps matching light and dark fallbacks in the document and the installed manifest", () => {
    const html = readFileSync(join(web, "index.html"), "utf8");
    expect(html).toContain('content="#f6f3ec" media="(prefers-color-scheme: light)"');
    expect(html).toContain('content="#131210" media="(prefers-color-scheme: dark)"');
    const manifest = JSON.parse(readFileSync(join(web, "public", "manifest.webmanifest"), "utf8")) as { background_color: string; theme_color: string };
    expect(manifest.background_color).toBe("#f6f3ec");
    expect(manifest.theme_color).toBe("#f6f3ec");
  });

  it("synchronizes explicit themes and leaves the system pair to the OS media queries", () => {
    addMetas();
    const theme = () => metas().map((m) => m.content);
    applyAppearance({ ...DEFAULT_APPEARANCE, theme: "light" });
    expect(theme()).toEqual(["#f6f3ec", "#f6f3ec"]);
    applyAppearance({ ...DEFAULT_APPEARANCE, theme: "dark" });
    expect(theme()).toEqual(["#131210", "#131210"]);
    applyAppearance(DEFAULT_APPEARANCE);
    expect(theme()).toEqual(["#f6f3ec", "#131210"]);
    expect(root.hasAttribute("data-theme")).toBe(false);
  });
});
