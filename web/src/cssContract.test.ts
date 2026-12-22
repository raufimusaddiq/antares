import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The visual contract (web/README.md "Visual contract") as checks on the stylesheet: flat surfaces, a CSP-safe asset policy,
// the same tokens in both themes, and the contrast the contract promises. jsdom applies no CSS, so layout and occlusion are
// measured in a real browser (scripts/browser-check.mjs); this file pins what a text file can prove.
const css = readFileSync(join(__dirname, "styles.css"), "utf8");
const entry = readFileSync(join(__dirname, "entry.css"), "utf8");
const pub = join(__dirname, "..", "public");

function block(header: string): string {
  const start = css.indexOf(header);
  expect(start, `${header} is missing from styles.css`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(start, i + 1);
  }
  throw new Error(`${header} is not closed`);
}
const tokens = (body: string) => Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
const light = tokens(block(":root {"));
const dark = tokens(block("@media (prefers-color-scheme: dark)"));

describe("flat surfaces, no glass", () => {
  it("has no blur, no radial or ambient layer, no translucent tiers", () => {
    expect(css).not.toMatch(/backdrop-filter/);
    expect(css).not.toMatch(/radial-gradient/);
    expect(css).not.toMatch(/body::(before|after)/);
    expect(css).not.toMatch(/--(chrome|raised|rest|solid|amb)-/);
  });
  it("has no linear-gradient anywhere (flat editorial surfaces)", () => {
    expect(css).not.toMatch(/linear-gradient/);
  });
  it("keeps the note above the history in the flow (it must never cover text)", () => {
    const rule = css.match(/\.vstatus\s*\{[^}]*\}/)?.[0] ?? "";
    expect(rule).not.toMatch(/sticky|fixed|absolute|height:\s*0/);
  });
});

describe("the phone layout keeps the composer and drawer inside the visible area", () => {
  it("drops the home-indicator inset while the iOS keyboard is up (the visual viewport already ends there)", () => {
    expect(css).toMatch(/:root\[data-keyboard="open"\] \.chat-app \{ padding-bottom: 0; \}/);
    expect(css).toMatch(/:root\[data-keyboard="open"\] \.composer \{ margin-bottom: 0\.375rem; \}/);
  });
  it("does not let the wide-window search width spill out of the phone drawer", () => {
    expect(css).toMatch(/\.chat-app \.side \.search \{ width: 100%; max-width: 100%; \}/);
  });
  it("keeps the phone composer bar to one row when the controls fit, instead of wrapping mid-row", () => {
    expect(css).toMatch(/\.composer-bar-left \{ display: flex; flex-wrap: nowrap; align-items: center; gap: 0\.25rem;/);
    expect(css).toMatch(/\.composer-bar-right \{[^}]*margin-left: auto;/);
  });
  it("spends the narrow model chip on the model name, keeping 'Model:' only for the accessible name", () => {
    expect(css).toMatch(/\.composer-bar \.model-picker > summary \.model-prefix \{[^}]*clip: rect\(0 0 0 0\)/);
  });
});

describe("the admin search and filter rows", () => {
  it("leaves a gap between the search box and the filter pills below it", () => {
    expect(block(".filters {")).toMatch(/margin: 0\.5rem 0 0\.75rem;/);
  });
});

describe("assets obey img-src 'self'", () => {
  it("references only same-origin files that exist, never a data: URI", () => {
    expect(css).not.toMatch(/url\(\s*["']?data:/);
    const urls = [...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(10);
    for (const u of urls) {
      expect(u, u).toMatch(/^\/(icons|fonts)\//);
      expect(existsSync(join(pub, u)), `${u} is missing from web/public`).toBe(true);
    }
  });
  it("gives every data-icon used by the markup a mask file", () => {
    const names = new Set([...css.matchAll(/\[data-icon="([\w-]+)"\]\s*\{\s*--icon/g)].map((m) => m[1]));
    for (const used of ["plus", "search", "edit", "regenerate", "rewind", "copy", "clip", "camera", "mic", "bookmark", "bell", "download", "logout", "shield", "arrow-down"]) expect(names.has(used), used).toBe(true);
  });
});

describe("one set of tokens in both themes", () => {
  const colour = ["--canvas", "--rail", "--card", "--ink", "--ink-2", "--hair", "--field-edge", "--danger", "--cobalt", "--cobalt-ink", "--peri", "--mint", "--blush", "--code", "--mark", "--mark-fill", "--mark-ink", "--focus"];
  it("the dark theme reassigns every colour the contract names", () => {
    for (const t of colour) {
      expect(light[t], `${t} (light)`).toMatch(/^#[0-9a-f]{6}$/);
      expect(dark[t] ?? light[t], `${t} (dark)`).toMatch(/^#[0-9a-f]{6}$/);
    }
    for (const t of ["--canvas", "--rail", "--card", "--ink", "--ink-2", "--field-edge", "--danger", "--cobalt", "--cobalt-ink", "--peri", "--mint", "--blush", "--mark-fill"]) expect(dark[t], `${t} must be redefined for dark`).toBeDefined();
  });
  it("the explicit dark theme carries the same new tokens", () => {
    const explicit = tokens(block(':root[data-theme="dark"]'));
    for (const t of ["--field-edge", "--danger", "--mark-fill"]) expect(explicit[t], `${t} in explicit dark`).toBe(dark[t]);
  });
  it("defines the spacing scale", () => {
    const spaces: Record<string, string> = { "--space-4": "0.25rem", "--space-8": "0.5rem", "--space-12": "0.75rem", "--space-16": "1rem", "--space-20": "1.25rem", "--space-24": "1.5rem", "--space-32": "2rem" };
    for (const [name, value] of Object.entries(spaces)) expect(light[name], name).toBe(value);
  });
});

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const ratio = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

describe("contrast the contract promises (WCAG AA 4.5:1 for text)", () => {
  const pairs: [string, string][] = [
    ["--ink", "--canvas"], ["--ink", "--card"], ["--ink", "--rail"], ["--ink-2", "--canvas"], ["--ink-2", "--card"], ["--ink-2", "--rail"],
    ["--cobalt-ink", "--cobalt"], ["--mark-ink", "--mark"], ["--ink", "--peri"], ["--ink", "--mint"], ["--ink", "--blush"], ["--code-ink", "--code"], ["--cobalt", "--canvas"],
    ["--danger", "--card"], ["--danger", "--canvas"], ["--danger", "--rail"],
  ];
  for (const [name, theme] of [["light", light], ["dark", { ...light, ...dark }]] as const) {
    for (const [fg, bg] of pairs) {
      it(`${name}: ${fg} on ${bg}`, () => {
        expect(ratio(theme[fg], theme[bg]), `${theme[fg]} on ${theme[bg]}`).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
  it("keeps the active Visualize pill calm like a selected period button and overrides narrow/wide rail widths when collapsed", () => {
    const rules = css.match(/\.composer button\.viz-pill\.on[^{]*\{[^}]*\}/g) ?? [];
    expect(rules.length).toBeGreaterThanOrEqual(2);
    for (const rule of rules) {
      expect(rule).toMatch(/background(?:-color)?:\s*var\(--peri\)/);
      expect(rule).toMatch(/color:\s*var\(--ink\)/);
      expect(rule).toMatch(/border(?:-color)?:\s*var\(--hair\)/);
      expect(rule).not.toMatch(/var\(--mark(?:-ink)?\)/);
    }
    expect(css).toMatch(/:root\[data-sidebar\]\s+\.chat-app\[data-sidebar="collapsed"\]/);
  });
  it("keeps the desktop conversation top bar and its h1 visible on phones as the single-row header", () => {
    const topbarRules = css.match(/\.chat-topbar\s*\{[^}]*\}/g) ?? [];
    const titleRules = css.match(/\.chat-topbar-title\s*\{[^}]*\}/g) ?? [];
    expect(topbarRules.length).toBeGreaterThanOrEqual(2);
    for (const rule of [...topbarRules, ...titleRules]) expect(rule).not.toMatch(/display:\s*none/);
  });
});

describe("contrast of essential boundaries and focus", () => {
  const edges = [["--field-edge", "--card"], ["--field-edge", "--canvas"], ["--field-edge", "--rail"], ["--focus", "--card"], ["--focus", "--canvas"], ["--focus", "--rail"], ["--mark-fill", "--rail"]];
  for (const [name, theme] of [["light", light], ["dark", { ...light, ...dark }]] as const) {
    for (const [fg, bg] of edges) {
      it(`${name}: ${fg} on ${bg} is at least 3:1`, () => {
        expect(ratio(theme[fg], theme[bg]), `${theme[fg]} on ${theme[bg]}`).toBeGreaterThanOrEqual(3);
      });
    }
  }
});

describe("accessibility fallbacks", () => {
  it("has the contrast and reduced-motion blocks", () => {
    expect(block("@media (prefers-contrast: more)")).toMatch(/--hair:\s*var\(--ink\)/);
    expect(block("@media (prefers-reduced-motion: reduce)")).toMatch(/animation: none/);
  });
});

// #139 stage 2 (web/README.md "The chat's extras"): no control reads as broken or as a drop zone, and the unavailable
// turn controls are muted, not underlined links.
describe("controls look like what they are", () => {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");
  it("has no dashed border anywhere (disabled is a solid, faded outline)", () => {
    expect(rules).not.toMatch(/dashed/);
    expect(block("button:where(:not(.openui-root *)):disabled {")).toMatch(/opacity:/);
  });
  it("draws the turn controls as one family with no dotted underline", () => {
    const tc = rules.slice(rules.indexOf(".turn-controls > button {"));
    expect(tc.slice(0, tc.indexOf("}"))).not.toMatch(/underline/);
    expect(rules).not.toMatch(/\.turn-controls > button \{[^}]*underline dotted/);
  });
  it("keeps the extras in a drawer at every width: hidden unless open, outside any media query", () => {
    // Brace depth 0 at the rule's start: a top-level rule, not one inside an @media block.
    const topLevel = (re: RegExp) => {
      const m = re.exec(rules);
      expect(m, String(re)).not.toBeNull();
      let depth = 0;
      for (const ch of rules.slice(0, m!.index)) depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
      return depth;
    };
    expect(topLevel(/\.extras \{ display: none; \}/)).toBe(0);
    expect(topLevel(/\.extras\.open \{[^}]*display: block/)).toBe(0);
    expect(topLevel(/\.extras-toggle \{[^}]*display: inline-flex/)).toBe(0);
  });
});

describe("a wide table scrolls inside its card instead of being clipped", () => {
  it("keeps the table container's own overflow (a card that clips cannot be scrolled by touch)", () => {
    const rule = css.match(/\.openui-root \.openui-table-container \{[^}]*\}/)?.[0];
    expect(rule).toBeDefined();
    expect(rule).not.toMatch(/overflow:\s*hidden/);
  });
});

// A button inherits the UA's centre alignment, so a heading that wraps indents its second line away from the text under it.
describe("section headings sit flush with the text under them", () => {
  it("aligns a foldable section and an accordion trigger to the start", () => {
    const rule = css.match(/\.openui-root :is\(\.openui-foldable-section-trigger, \.openui-accordion-trigger\) \{[^}]*\}/)?.[0];
    expect(rule).toMatch(/text-align:\s*start/);
  });
});

describe("the Settings dialog keeps one size across its tabs", () => {
  it("gives the dialog a fixed height and lets the body fill it, so a short tab does not shrink it", () => {
    expect(css.match(/\.settings-dialog \{[^}]*\}/)?.[0]).toMatch(/height:\s*min\(640px/);
    expect(css.match(/\.settings-body \{[^}]*\}/)?.[0]).toMatch(/flex:\s*1/);
  });
  it("hides the closed dialog, which the flex display would otherwise keep on screen", () => {
    expect(css.match(/\.settings-dialog:not\(\[open\]\) \{[^}]*\}/)?.[0]).toMatch(/display:\s*none/);
  });
});

// One size scale (docs/design/antares.figcraft): 52 hand-picked font sizes and 13 control heights became these steps.
// The checks below are deliberately narrow: a new literal is a decision to add a step, and it has to be made here.
describe("one size scale", () => {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@media print \{[\s\S]*?\n\}\n/, "");
  const declared = (prop: string) => [...rules.matchAll(new RegExp(`${prop}\\s*:\\s*([^;}]+)`, "g"))].map((m) => m[1].trim());

  it("draws type from the scale, never from a one-off size", () => {
    const allowed = /^var\(--fs-[a-z-]+\)$|^(inherit|0\.88em|0\.85em|112\.5%|125%)$/;
    const off = declared("font-size").filter((v) => !allowed.test(v));
    expect(off, `font-size literals outside the scale: ${off.join(", ")}`).toEqual([]);
  });

  it("gives every control one of the three heights", () => {
    // Bars and multi-line boxes are not controls: the top bar, the page shells, and the notes/textarea bodies.
    const allowed = /^var\(--ctl-(sm|md|lg)\)$|^(0|100dvh|100vh|50vh|1\.2em|3\.25rem|4rem|5rem)$/;
    const off = declared("min-height").filter((v) => !allowed.test(v));
    expect(off, `min-height literals outside the scale: ${off.join(", ")}`).toEqual([]);
  });

  it("draws corners from the design file's four radius steps", () => {
    const step = "var\\(--r-(xs|sm|md|lg|pill)\\)|50%|0";
    const allowed = new RegExp(`^(${step})( (${step}))*$`);
    const off = declared("border-radius").filter((v) => !allowed.test(v));
    expect(off, `border-radius literals outside the scale: ${off.join(", ")}`).toEqual([]);
  });

  it("keeps padding, margin and gap on the 2px grid", () => {
    const off: string[] = [];
    for (const prop of ["padding", "padding-inline", "padding-block", "margin", "margin-inline", "margin-block", "gap", "row-gap", "column-gap"]) {
      for (const value of declared(prop)) {
        for (const part of value.split(/\s+/)) {
          const m = /^-?([\d.]+)rem$/.exec(part);
          if (m && Math.abs((Number(m[1]) * 16) % 2) > 1e-9) off.push(`${prop}: ${value}`);
        }
      }
    }
    expect(off, `spacing off the 2px grid: ${off.join(", ")}`).toEqual([]);
  });

  it("never styles one top-level selector twice with the same property", () => {
    const seen = new Map<string, Set<string>>();
    const repeats: string[] = [];
    const stack: string[] = [];
    let sel = "";
    for (let i = 0; i < rules.length; i++) {
      const ch = rules[i];
      if (ch === "{") {
        const head = sel.trim();
        sel = "";
        if (head.startsWith("@")) {
          stack.push(head);
          continue;
        }
        let depth = 0;
        let j = i;
        for (; j < rules.length; j++) {
          if (rules[j] === "{") depth++;
          else if (rules[j] === "}" && --depth === 0) break;
        }
        // The vendored @tiptap/base rules are copied verbatim and split across blocks on purpose.
        if (stack.length === 0 && !head.startsWith(".ProseMirror")) {
          const earlier = seen.get(head) ?? new Set<string>();
          const here = new Set<string>();
          for (const decl of rules.slice(i + 1, j).split(";")) {
            const name = decl.slice(0, decl.indexOf(":")).trim();
            if (!name || name.startsWith("--")) continue;
            if (earlier.has(name)) repeats.push(`${head} { ${name} }`);
            here.add(name);
          }
          seen.set(head, new Set([...earlier, ...here]));
        }
        i = j;
      } else if (ch === "}") {
        stack.pop();
        sel = "";
      } else sel += ch;
    }
    expect([...new Set(repeats)], `a later rule repeats an earlier one's property: ${[...new Set(repeats)].join(", ")}`).toEqual([]);
  });
});

describe("shared controls, fields and motion", () => {
  it("defaults buttons to the secondary surface with 8px corners and 14/20 text", () => {
    const base = block("a.btn, button:where(:not(.openui-root *)) {");
    expect(base).toMatch(/background: var\(--card\)/);
    expect(base).toMatch(/border-radius: var\(--r-sm\)/);
    expect(base).not.toMatch(/var\(--r-pill\)/);
    expect(base).toMatch(/font-size: var\(--fs-body-sm\)/);
    expect(base).toMatch(/line-height: 1\.25rem/);
    expect(base).toMatch(/padding: 0\.375rem var\(--space-12\)/);
  });
  it("keeps one primary class and destructive error ink", () => {
    const primary = block("a.btn, button.btn:where(:not(.openui-root *)) {");
    expect(primary).toMatch(/background: var\(--cobalt\)/);
    expect(primary).toMatch(/color: var\(--cobalt-ink\)/);
    const danger = block("button.danger:where(:not(.openui-root *)) { background: var(--card)");
    expect(danger).toMatch(/color: var\(--danger\)/);
    expect(danger).not.toMatch(/var\(--blush\)/);
    expect(css).not.toMatch(/:is\(\.chat-app,[^}]*button\.btn/);
  });
  it("gives fields the shared edge, type role and 8px corners", () => {
    for (const header of [
      "select:where(:not(.openui-root *)) {",
      'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="search"]):where(:not(.openui-root *)) {',
      'input[type="search"]:where(:not(.openui-root *)) {',
      "textarea:where(:not(.openui-root *)) {",
      ".settings-body :is(select, input:not([type=\"checkbox\"]):not([type=\"radio\"]):not([type=\"file\"]), textarea) {",
      ".composer { position: relative",
      ".blog-search { display: flex;",
      ".model-menu input[type=\"search\"] {",
      ".blog-title {",
      ".purpose-row select {",
      ".confirm textarea {",
      "input.switch {",
    ]) {
      const rule = block(header);
      expect(rule, header).toMatch(/border[^;]*var\(--field-edge\)/);
    }
    expect(block("select:where(:not(.openui-root *)) {")).toMatch(/font-size: var\(--fs-body\)/);
  });
  it("uses --focus at 2px/2px on focus-within field wrappers and switches", () => {
    for (const header of [".composer:focus-within {", ".blog-search:focus-within {"]) expect(block(header)).toMatch(/outline: 2px solid var\(--focus\); outline-offset: 2px;/);
    expect(block("input.switch:focus-visible {")).toMatch(/outline: 2px solid var\(--focus\)/);
    expect(block("input.switch:focus-visible {")).not.toMatch(/--focus-halo/);
    expect(block("@media (forced-colors: active)")).toMatch(/outline: 2px solid Highlight/);
  });
  it("paints lists and cards at once with no hover or press translation", () => {
    expect(css).not.toMatch(/\.side ul > li[^{]*\{[^}]*animation/);
    expect(css).not.toMatch(/\.stat-tile[^{]*\{[^}]*animation/);
    expect(css).not.toMatch(/card-in/);
    expect(css).not.toMatch(/\.latest-posts li[^{]*\{[^}]*animation/);
    const moves = [...css.matchAll(/([^{}]+)\{[^}]*transform:\s*translateY\(/g)].map((m) => m[1].trim()).filter((s) => /:hover|:active/.test(s));
    expect(moves, `interactive translation: ${moves.join(", ")}`).toEqual([]);
  });
  it("gives coarse pointers 44px targets across chat, settings, blog and admin", () => {
    expect(css).toMatch(/@media \(max-width: 40rem\), \(pointer: coarse\), \(any-pointer: coarse\)/);
    expect(css).toMatch(/@media \(pointer: coarse\), \(any-pointer: coarse\)/);
    for (const selector of [
      ".chat-app button",
      ".chat-app .side li.archive-toggle button",
      ".settings-dialog > header button",
      ".settings-body :is(select",
      ".model-menu label",
      ".blog-public-head :is(a, button).btn.plain",
      ".blog-menu-list [role=\"menuitem\"]",
      ".admin-app .admin-nav a.navlink",
      ".admin-main button",
    ]) expect(css).toContain(selector);
    expect(css).toMatch(/\.admin-app button, \.admin-app a\.btn[^}]*min-height: var\(--ctl-lg\)/);
    expect(css).toMatch(/label:has\(> input\[type="checkbox"\], > input\[type="radio"\]\) \{ min-height: var\(--ctl-lg\); \}/);
  });
  it("keeps functional labels in sentence case", () => {
    for (const header of [".quota-title {", ".side li.side-group {", ".admin-table thead th {", ".stat-tile dt {", ".chip {", ".codehead .label {", ".blog-brand .label {", ".suggestion-old .label, .suggestion-new .label {"]) {
      expect(block(header), header).not.toMatch(/text-transform:\s*uppercase/);
    }
  });
});

describe("first-impression entry styles (J)", () => {
  const rules = entry.replace(/\/\*[\s\S]*?\*\//g, "");
  it("imports after styles.css and only paints the entry frame", () => {
    const main = readFileSync(join(__dirname, "main.tsx"), "utf8");
    expect(main.indexOf('import "./styles.css"')).toBeGreaterThan(-1);
    expect(main.indexOf('import "./entry.css"')).toBeGreaterThan(main.indexOf('import "./styles.css"'));
    expect(rules).not.toMatch(/chat-home-mobile/);
    expect(rules).not.toMatch(/linear-gradient|radial-gradient|backdrop-filter/);
  });
  it("uses rem for type and control heights so the text-size setting scales it", () => {
    const decls = rules.replace(/@[a-z-]+[^{]*\{/gi, "");
    for (const m of decls.matchAll(/font-size:\s*([^;]+);/g)) expect(m[1], m[0]).not.toMatch(/\dpx/);
    for (const m of decls.matchAll(/(?:min-height|height):\s*([^;]+);/g)) expect(m[1], m[0]).not.toMatch(/\dpx/);
    for (const m of decls.matchAll(/line-height:\s*([^;]+);/g)) expect(m[1], m[0]).not.toMatch(/\d(?:px|rem|em|%)/);
  });
});

describe("the web app manifest is valid", () => {
  it("gives the share target an enctype, which a browser otherwise reports as missing", () => {
    const manifest = JSON.parse(readFileSync(join(pub, "manifest.webmanifest"), "utf8")) as { share_target?: { enctype?: string } };
    expect(manifest.share_target?.enctype).toMatch(/^(application\/x-www-form-urlencoded|multipart\/form-data)$/);
  });
});

describe("final visual check must-fix contracts", () => {
  const media = readFileSync(join(__dirname, "media.css"), "utf8");
  it("keeps the sign-out refusal inside the account menu scroller", () => {
    const rule = block(".bar-actions .notice {");
    expect(rule).toMatch(/margin:\s*4px 0 0/);
    expect(rule).toMatch(/padding:\s*8px 12px/);
    expect(rule).toMatch(/white-space:\s*normal/);
  });
  it("gives usage meters their own container and stacks below 38rem, and wraps usage forms", () => {
    expect(block(".usage-meters {")).toMatch(/container-type:\s*inline-size/);
    expect(css).toMatch(/@container \(max-width: 37\.99rem\)[\s\S]*?\.usage-meters \.quota-row \{[^}]*grid-template-columns: minmax\(0, 1fr\)[^}]*gap: 4px/);
    expect(css).toMatch(/\.usage-meters \.quota-label, \.usage-meters \.quota-pct \{[^}]*justify-self: start;[^}]*text-align: left/);
    const form = block(".extras details.usage > form {");
    expect(form).toMatch(/display:\s*flex/);
    expect(form).toMatch(/flex-wrap:\s*wrap/);
    expect(form).toMatch(/gap:\s*8px/);
    const label = block(".extras details.usage > form label {");
    expect(label).toMatch(/display:\s*grid/);
    expect(label).toMatch(/gap:\s*4px/);
    expect(label).toMatch(/flex:\s*1 1 14rem/);
    expect(label).toMatch(/min-width:\s*0/);
    expect(block(".extras details.usage > form input {")).toMatch(/width:\s*100%[^}]*min-width:\s*0/);
  });
  it("floats the model menu from the measured viewport without the old 12rem phone floor", () => {
    expect(block(".model-menu {")).toMatch(/position:\s*fixed/);
    expect(css).not.toMatch(/max\(12rem/);
  });
  it("lays out narrow attachment strips as a capped two-column grid with a 40px preview and 44px remove icon", () => {
    expect(media).toMatch(/\.composer \[data-media="strip"\] \{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)[^}]*gap:\s*4px[^}]*max-height:\s*clamp\(70px,\s*calc\(var\(--keyboard-h,\s*100dvh\) - 15rem\),\s*112px\)[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/);
    expect(media).toMatch(/\.composer \[data-media="thumb"\] \{ width: 40px; height: 40px; \}/);
    expect(media).toMatch(/\.composer \[data-media="item"\] \{[^}]*grid-template-columns: 40px minmax\(0, 1fr\) var\(--ctl-lg\)/);
    expect(media).toMatch(/\[data-media="remove"\][^}]*min-width:\s*var\(--ctl-lg\)[^}]*min-height:\s*var\(--ctl-lg\)/);
    expect(media).toMatch(/\.composer \[data-media="item"\]\[data-status="failed"\] \{[^}]*grid-column:\s*1 \/ -1;[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\) auto var\(--ctl-lg\)/);
    expect(media).toMatch(/\.composer \[data-media="item"\]\[data-status="failed"\] \[data-media="thumb"\] \{ display: none; \}/);
    expect(media).toMatch(/@media \(max-width: 40rem\) and \(max-height: 360px\) \{[\s\S]*?\.composer \[data-media="strip"\] \{ max-height: 74px; \}/);
    expect(media).toMatch(/@media \(max-width: 40rem\), \(max-height: 560px\) \{[\s\S]*?\.composer \[data-media="wait"\]\[role="status"\] \{[^}]*clip-path:\s*inset\(50%\)/);
    expect(media).toMatch(/@media \(max-width: 40rem\) and \(max-height: 36rem\)[\s\S]*?\.composer \[data-media="detail"\]/);
    expect(css).not.toMatch(/\.composer \[data-media="item"\] \{ flex: none;/);
  });
  it("keeps template forms inside the Options panel and wraps their actions", () => {
    expect(css).toMatch(/\.template-manager form \{ display: grid; grid-template-columns: minmax\(0, 1fr\)[^}]*min-width: 0; max-width: 100%; box-sizing: border-box/);
    expect(css).toMatch(/\.template-manager label \{[^}]*display: grid;[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(css).toMatch(/\.template-manager :is\(input, textarea\) \{[^}]*min-width: 0;[^}]*max-width: 100%;[^}]*box-sizing: border-box/);
    expect(css).toMatch(/\.template-manager li \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.template-manager code \{[^}]*overflow-wrap: anywhere/);
  });
  it("stacks narrow Markdown tables into labelled rows with table roles", () => {
    const wrap = block(".tablewrap.stacked {");
    expect(wrap).toMatch(/overflow-x:\s*hidden/);
    const row = block(".tablewrap.stacked td, .tablewrap.stacked th {");
    expect(row).toMatch(/grid-template-columns:\s*minmax\(0, 2fr\) minmax\(0, 3fr\)/);
    expect(row).toMatch(/gap:\s*12px/);
    expect(row).toMatch(/padding:\s*8px 12px/);
    expect(css).toMatch(/\.tablewrap\.stacked thead \{[^}]*clip-path:\s*inset\(50%\)/);
    expect(block(".tablewrap.stacked .cell-value {")).toMatch(/overflow-wrap:\s*anywhere/);
  });
  it("gives the narrow provider usage caption a full-width block layout", () => {
    const blockCss = block("@container (max-width: 736px) {");
    expect(blockCss).toMatch(/\.provider-usage \.usage-table > caption \{[^}]*display:\s*block;[^}]*width:\s*100%;[^}]*padding:\s*12px 14px 4px;[^}]*text-align:\s*left;[^}]*white-space:\s*normal;/);
  });
  it("keeps Settings fields inside the dialog and stacks phone labels above fields", () => {
    const page = block(".settings-page {");
    expect(page).toMatch(/min-inline-size:\s*0/);
    expect(page).toMatch(/max-inline-size:\s*100%/);
    expect(page).toMatch(/box-sizing:\s*border-box/);
    const forms = block(".knowledge-panel form, .jobs-panel form {");
    expect(forms).toMatch(/display:\s*grid/);
    expect(forms).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(forms).toMatch(/gap:\s*8px/);
    expect(forms).toMatch(/justify-items:\s*stretch/);
    expect(css).toMatch(/\.knowledge-panel form button, \.jobs-panel form button \{[^}]*justify-self:\s*start/);
    const phone = block("@media (max-width: 640px) {");
    expect(phone).toMatch(/\.settings-page \{[^}]*padding-inline:\s*16px/);
    expect(phone).toMatch(/\.settings-body label:not\(:has\(> input\[type="checkbox"\]\)\) \{[^}]*flex-direction:\s*column;[^}]*gap:\s*4px/);
  });
  it("keeps placeholder hints readable in settings and search boxes", () => {
    const settingsHint = block(".settings-body :is(input, textarea)::placeholder {");
    expect(settingsHint).toMatch(/color:\s*var\(--ink-2\)/);
    expect(settingsHint).toMatch(/opacity:\s*1/);
    expect(css).toMatch(/\.side \.search input::placeholder[^{]*\{[^}]*color:\s*var\(--ink-2\)/);
    expect(css).toMatch(/\.blog-search input::placeholder[^{]*\{[^}]*color:\s*var\(--ink-2\)/);
  });
  it("bounds the Google action on phones and drops failed/short-large-text art", () => {
    expect(entry).toMatch(/min-width:\s*min\(17\.25rem, 100%\)/);
    expect(entry).toMatch(/max-inline-size:\s*100%/);
    expect(entry).toMatch(/\.entry \.welcome > \.signin-action \{[^}]*width:\s*100%[^}]*min-inline-size:\s*0/);
    expect(entry).toMatch(/@media \(max-width: 359px\) \{[\s\S]*?\.entry \.signin-action \{ padding-inline: 0\.75rem; \}/);
    expect(entry).toMatch(/@media \(max-width: 560px\) \{[\s\S]*?\.entry \.welcome\.failed \.sky \{ display: none; \}/);
    expect(entry).toMatch(/@media \(max-height: 560px\) \{[\s\S]*?:root\[data-text\] \.entry \.welcome \.sky \{ display: none; \}/);
  });
});

describe("nice visual check contracts", () => {
  it("uses readable UI type for explanatory labels and stacked usage cell labels, keeping metadata mono", () => {
    expect(block(".side .label {")).toMatch(/font:\s*400 0\.875rem\/1\.25rem var\(--font-ui\)/);
    expect(block(".side .label {")).toMatch(/color:\s*var\(--ink-2\)/);
    const p = block("p.label {");
    expect(p).toMatch(/font:\s*400 0\.875rem\/1\.25rem var\(--font-ui\)/);
    expect(p).toMatch(/color:\s*var\(--ink-2\)/);
    expect(p).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(block(".usage-panel .usage-table .cell-label {")).toMatch(/font:\s*400 0\.875rem\/1\.25rem var\(--font-ui\)/);
    expect(block(".provider-usage .usage-table .cell-label {")).toMatch(/font:\s*400 0\.875rem\/1\.25rem var\(--font-ui\)/);
    expect(css).toMatch(/^\.label \{ color: var\(--ink-2\); font-family: var\(--font-mono\);/m);
  });
  it("drops the pink focus halo while keeping the 2px focus outline", () => {
    const globalFocus = block(":focus-visible {");
    expect(globalFocus).toMatch(/outline:\s*2px solid var\(--focus\); outline-offset:\s*2px/);
    expect(globalFocus).not.toMatch(/box-shadow|--focus-halo/);
    expect(block(".blog-prose:focus-visible {")).toMatch(/outline:\s*2px solid var\(--focus\); outline-offset:\s*2px/);
    expect(block(".blog-takeover h1:focus {")).not.toMatch(/box-shadow/);
    expect(block("@media (forced-colors: active)")).toMatch(/outline:\s*2px solid Highlight/);
  });
  it("stretches a fifth Settings tab across the phone nav", () => {
    expect(css).toMatch(/\.settings-body > nav > button:last-child:nth-child\(odd\) \{[^}]*grid-column:\s*1 \/ -1;[^}]*justify-content:\s*flex-start/);
  });
  it("gives the notification read error a quiet card with its own retry", () => {
    const rule = block(".notice.notify-error {");
    for (const decl of ["display: flex", "flex-wrap: wrap", "gap: 8px", "background: var(--canvas)", "color: var(--ink)", "border: 1px solid var(--hair)", "box-shadow: none", "padding: 12px", "margin-inline: 0"]) expect(rule).toContain(decl);
  });
  it("leaves an 8px gap above the drawer search", () => {
    const search = block(".side .search {");
    expect(search).toMatch(/width:\s*100%/);
    expect(css).toMatch(/\.side \.search \{ margin-block-start:\s*0\.5rem; \}/);
  });
  it("reserves the post card height on phones so entry actions stay anchored", () => {
    expect(entry).toMatch(/@media \(max-width: 640px\) \{[\s\S]*?\.entry \.edition[^{]*\{[^}]*min-height:\s*6\.5625rem[^}]*height:\s*6\.5625rem/);
  });
  it("uses the dark etched ink only for Scorpius's internal detail", () => {
    expect(entry).toMatch(/\.entry \{\s*--sky-detail: currentColor/);
    expect(entry).toMatch(/:root\[data-theme="dark"\] \.entry \{[^}]*--sky-detail:\s*#141311/);
    expect(entry).toMatch(/@media \(prefers-color-scheme: dark\) \{[\s\S]*?:root:not\(\[data-theme="light"\]\) \.entry \{[^}]*--sky-detail:\s*#141311/);
    for (const cls of ["sky-hatch", "sky-inner", "sky-stipple", "sky-rim"]) expect(entry).toMatch(new RegExp("\\.sky-" + cls.slice(4) + "[^}]*var\\(--sky-detail\\)"));
  });
  it("keeps the signed-in blog index header on one row at phone widths", () => {
    expect(css).toMatch(/:has\(> \.blog-public-actions > :nth-child\(2\):last-child\) \.blog-public-actions \{[^}]*gap:\s*0\.25rem/);
    expect(css).toMatch(/:has\(> \.blog-public-actions > :nth-child\(2\):last-child\) \.blog-public-actions :is\(a, button\)\.btn \{[^}]*padding-inline:\s*0\.5rem;[^}]*white-space:\s*normal/);
    expect(css).toMatch(/:has\(> \.blog-public-actions > :nth-child\(2\):last-child\) \.blog-brand \{[^}]*font-size:\s*var\(--fs-title-md\)/);
  });
});
