/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// @openuidev/lang-core ships opt-in usage telemetry (a PostHog key, host and sender).
// It is off unless OPENUI_RUNTIME_TELEMETRY_ENABLED is set and our CSP would block it,
// but "nothing credential-shaped reaches the browser" is checked on the bundle
// (internal/webui/webui_test.go), and a vendor analytics key does not belong in it. So
// the build removes the sender instead of allow-listing it: the entry points that
// start a capture, and the sender itself, become no-ops and the rest is tree-shaken. Each rewrite must match
// exactly once or the build fails, so a library upgrade cannot silently reintroduce it.
function stripOpenUITelemetry(): Plugin {
  const rewrites: Record<string, [string, string][]> = {
    "lang-core/dist/shared-": [
      ["function isRuntimeTelemetryEnabled(env) {", "function isRuntimeTelemetryEnabled(env) { return false;"],
      ["function getPostHogConfig(env) {", "function getPostHogConfig(env) { return void 0;"],
    ],
    "lang-core/dist/validation-": [
      ["function recordSystemPromptGeneration(spec, inputShape) {", "function recordSystemPromptGeneration(spec, inputShape) { return;"],
      ["function prepareParserParseTelemetry() {", "function prepareParserParseTelemetry() { return void 0;"],
      ["async function postCapture(event, properties, runtime) {", "async function postCapture(event, properties, runtime) { return;"],
    ],
  };
  return {
    name: "strip-openui-telemetry",
    enforce: "pre",
    transform(code, id) {
      const path = id.replace(/\\/g, "/");
      for (const [file, list] of Object.entries(rewrites)) {
        if (!path.includes(file) || !path.endsWith(".mjs")) continue;
        let out = code;
        for (const [from, to] of list) {
          if (out.split(from).length !== 2) this.error(`strip-openui-telemetry: expected exactly one "${from}" in ${path}; the library changed, review its telemetry again`);
          out = out.replace(from, to);
        }
        return { code: out, map: null };
      }
      return null;
    },
  };
}

// @openuidev/react-ui asks Google's favicon service for every source a reply cites. The page's CSP
// (img-src 'self' blob:) refuses those images, so each one is a blocked request and a console error, and
// the request itself tells Google which pages the reader's answer cites. The library already falls back to
// its own globe icon when a source has no favicon URL, so the build empties the two places that build one.
// Each rewrite must match exactly once or the build fails, so a library upgrade cannot silently bring the
// third-party request back.
function stripThirdPartyFavicons(): Plugin {
  const urlReturn = 'return `https://www.google.com/s2/favicons?sz=128&domain=${new URL(url).hostname}`;';
  const toolIcon = 'src: `https://www.google.com/s2/favicons?domain=${source.host}&sz=64`';
  return {
    name: "strip-third-party-favicons",
    enforce: "pre",
    transform(code, id) {
      const path = id.replace(/\\/g, "/");
      const genui = path.includes("react-ui/dist/genui-lib/index.mjs");
      const root = path.endsWith("react-ui/dist/index.mjs");
      if (!genui && !root) return null;
      let out = code;
      if (out.split(urlReturn).length !== 2) this.error(`strip-third-party-favicons: expected exactly one favicon URL function in ${path}; the library changed, review its favicon requests again`);
      out = out.replace(urlReturn, 'return "";');
      if (root) {
        if (out.split(toolIcon).length !== 2) this.error(`strip-third-party-favicons: expected exactly one tool favicon icon in ${path}; the library changed, review its favicon requests again`);
        out = out.replace(toolIcon, 'src: ""');
      }
      return { code: out, map: null };
    },
  };
}

// The sources carousel's two arrow buttons are icon-only and carry no accessible name, so a screen reader
// announces "button" twice. IconButton spreads its props onto the <button>, so the build names them.
function labelSourceCarousel(): Plugin {
  const rewrites: [string, string][] = [
    ['onClick: () => ref.current?.scroll("left"),\n\t\t\t\t\tdisabled: !scroll.left,', '"aria-label": "Scroll sources left",\n\t\t\t\t\tonClick: () => ref.current?.scroll("left"),\n\t\t\t\t\tdisabled: !scroll.left,'],
    ['onClick: () => ref.current?.scroll("right"),\n\t\t\t\t\tdisabled: !scroll.right,', '"aria-label": "Scroll sources right",\n\t\t\t\t\tonClick: () => ref.current?.scroll("right"),\n\t\t\t\t\tdisabled: !scroll.right,'],
  ];
  return {
    name: "label-source-carousel",
    enforce: "pre",
    transform(code, id) {
      const path = id.replace(/\\/g, "/");
      if (!path.includes("react-ui/dist/genui-lib/index.mjs")) return null;
      let out = code;
      for (const [from, to] of rewrites) {
        if (out.split(from).length !== 2) this.error(`label-source-carousel: expected exactly one "${from.split("\n")[0]}" in ${path}; the library changed, review the carousel again`);
        out = out.replace(from, to);
      }
      return { code: out, map: null };
    },
  };
}

// @openuidev/react-ui's TextContentWrapper imports rehype-katex on mount, so every rich reply
// downloads KaTeX (259 KB) even when it holds no math. The build makes that import conditional on
// the text actually carrying math ($$…$$, \(…\) or \[…\]) and re-runs it when the text changes, so a
// streaming reply that gains math still gets it. Each rewrite must match exactly once or the build
// fails, so a library upgrade cannot silently bring the unconditional import back.
function loadKatexOnlyForMath(): Plugin {
  const from = String.raw`	const [rehypeKatex, setRehypeKatex] = useState(null);
	useEffect(() => {
		let cancelled = false;
		import("rehype-katex").then((m) => {
			if (!cancelled) setRehypeKatex(() => m.default);
		});
		return () => {
			cancelled = true;
		};
	}, []);`;
  const to = String.raw`	const [rehypeKatex, setRehypeKatex] = useState(null);
	useEffect(() => {
		let cancelled = false;
		const text = props.textMarkdown ?? "";
		if (text.includes("$$") || text.includes("\\(") || text.includes("\\[")) import("rehype-katex").then((m) => {
			if (!cancelled) setRehypeKatex(() => m.default);
		});
		return () => {
			cancelled = true;
		};
	}, [props.textMarkdown]);`;
  return {
    name: "load-katex-only-for-math",
    enforce: "pre",
    transform(code, id) {
      if (!id.replace(/\\/g, "/").includes("react-ui/dist/genui-lib/index.mjs")) return null;
      if (code.split(from).length !== 2) this.error("load-katex-only-for-math: the library's TextContentWrapper changed; review its KaTeX import again");
      // A function replacer: a string replacement would read the "$$" in the guard as an escaped "$".
      return { code: code.replace(from, () => to), map: null };
    },
  };
}

// Radix Select and react-remove-scroll inject inline <style> elements into the DOM (a viewport rule and a
// body scroll lock). The strict style-src 'self' refuses them, logging a CSP violation every time a select opens.
// The two rules live in styles.css instead; the build removes the injected elements.
function stripOpenUIInlineStyles(): Plugin {
  const selectStyle = /\/\* @__PURE__ \*\/ jsx\(\s*"style",\s*\{\s*dangerouslySetInnerHTML:\s*\{\s*__html: `\[data-radix-select-viewport\][^`]*`\s*\},\s*nonce\s*\}\s*\),/;
  const scrollStyle = "return React.createElement(Style, { styles: getStyles(gap, !noRelative, gapMode, !noImportant ? '!important' : '') });";
  return {
    name: "strip-openui-inline-styles",
    enforce: "pre",
    transform(code, id) {
      const p = id.replace(/\\/g, "/");
      if (p.includes("@radix-ui/react-select/dist/index.mjs")) {
        if (!selectStyle.test(code)) this.error("strip-openui-inline-styles: Radix Select style tag changed; review it");
        return { code: code.replace(selectStyle, ""), map: null };
      }
      if (p.includes("@openuidev/react-ui/dist/genui-lib/index.mjs")) {
        const dateInput = [
          '		className: clsx("openui-date-picker-renderer-floating-input-container", {',
          '			"openui-date-picker-renderer-floating-input-container-open": isOpen,',
          '			"openui-date-picker-renderer-floating-input-container-not-open": !isOpen,',
          '			"openui-date-picker-renderer-floating-input-container-has-no-selected-date": !hasSelectedDate',
          '		}),',
          '		onClick: (e) => {',
          '			e.stopPropagation();',
          '			setIsOpen(!isOpen);',
          '		},',
        ].join("\n");
        const dateFixed = [
          '		role: "button",',
          '		tabIndex: 0,',
          '		"aria-haspopup": "dialog",',
          '		"aria-expanded": isOpen,',
          '		className: clsx("openui-date-picker-renderer-floating-input-container", {',
          '			"openui-date-picker-renderer-floating-input-container-open": isOpen,',
          '			"openui-date-picker-renderer-floating-input-container-not-open": !isOpen,',
          '			"openui-date-picker-renderer-floating-input-container-has-no-selected-date": !hasSelectedDate',
          '		}),',
          '		onClick: (e) => {',
          '			e.stopPropagation();',
          '			setIsOpen(!isOpen);',
          '		},',
          '		onKeyDown: (e) => {',
          '			if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setIsOpen(!isOpen); }',
          '		},',
        ].join("\n");
        if (!code.includes(dateInput)) this.error("strip-openui-inline-styles: DatePicker trigger changed; review it");
        let out = code.replace(dateInput, dateFixed);
        const openEffect = `		if (!isOpen) return;
		const handleInteraction = (e) => {`;
        const openFixed = `		if (!isOpen) return;
		const focusTimer = setTimeout(() => { const day = menuRef.current?.querySelector('button[aria-selected="true"], td button:not([disabled])'); day?.focus(); }, 0);
		const onEscape = (e) => { if (e.key === "Escape") setIsOpen(false); };
		document.addEventListener("keydown", onEscape);
		const handleInteraction = (e) => {`;
        const cleanup = `		return () => {
			document.body.removeEventListener("mousedown", handleInteraction);`;
        const cleanupFixed = `		return () => {
			clearTimeout(focusTimer);
			document.removeEventListener("keydown", onEscape);
			document.body.removeEventListener("mousedown", handleInteraction);`;
        if (!out.includes(openEffect) || !out.includes(cleanup)) this.error("strip-openui-inline-styles: DatePicker effect changed; review it");
        out = out.replace(openEffect, openFixed).replace(cleanup, cleanupFixed);
        return { code: out, map: null };
      }
      if (p.includes("@openuidev/lang-core/dist/validation-") && p.endsWith(".mjs")) {
        const from = `	if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0) return true;`;
        const to = `	if (value instanceof Date) return false;
` + from;
        if (!code.includes(from)) this.error("strip-openui-inline-styles: validation isEmpty changed; review it");
        return { code: code.replace(from, to), map: null };
      }
      if (p.includes("@radix-ui/react-roving-focus/dist/index.mjs")) {
        const from = `      tabStopId,
      children,
      ...itemProps
    } = props;`;
        const to = `      tabStopId,
      children,
      asChild,
      ...itemProps
    } = props;`;
        const from2 = `          Primitive.span,
          {`;
        const to2 = `          asChild ? Slot : Primitive.span,
          {`;
        if (!code.includes(from) || !code.includes(from2)) this.error("strip-openui-inline-styles: roving focus item changed; review it");
        let out = 'import { Slot } from "@radix-ui/react-slot";\n' + code.replace(from, to).replace(from2, to2);
        return { code: out, map: null };
      }
      if (p.includes("react-remove-scroll-bar/dist/es2015/component.js")) {
        if (code.split(scrollStyle).length !== 2) this.error("strip-openui-inline-styles: RemoveScrollBar changed; review it");
        return { code: code.replace(scrollStyle, "return null;"), map: null };
      }
      return null;
    },
  };
}

// @openuidev/react-ui's CodeBlock imports react-syntax-highlighter statically, so the whole Prism
// grammar set (~1 MB) rode inside the chunk every rich reply loads, code or not. The build swaps in
// src/openui/LazyPrism (a lazy chunk fetched when code first shows) and the two theme objects the
// library uses, instead of the package index that bundles every theme. Each rewrite must match exactly
// once or the build fails, so a library upgrade cannot silently bring the static import back.
function lazyCodeHighlighter(): Plugin {
  const themes = 'import oneLight from "react-syntax-highlighter/dist/esm/styles/prism/one-light.js";\nimport vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus.js";';
  const rewritesFor = (path: string): [string, string][] => {
    if (path.includes("react-ui/dist/genui-lib/index.mjs")) return [
      ['import { oneLight, vscDarkPlus } from "react-syntax-highlighter/dist/cjs/styles/prism/index.js";', themes],
      ['import { Prism } from "react-syntax-highlighter";', 'import { LazyPrism as Prism } from "antares-lazy-prism";'],
    ];
    if (path.endsWith("react-ui/dist/components/MarkDownRenderer/MarkDownRenderer.js")) return [
      ['import { oneLight, vscDarkPlus } from "react-syntax-highlighter/dist/cjs/styles/prism";', themes],
    ];
    if (path.endsWith("react-ui/dist/components/CodeBlock/CodeBlock.js")) return [
      ['import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";', 'import { LazyPrism as SyntaxHighlighter } from "antares-lazy-prism";'],
      ['import { vscDarkPlus } from "react-syntax-highlighter/dist/cjs/styles/prism";', 'import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus.js";'],
    ];
    return [];
  };
  return {
    name: "lazy-code-highlighter",
    enforce: "pre",
    transform(code, id) {
      const path = id.replace(/\\/g, "/");
      const rewrites = rewritesFor(path);
      if (rewrites.length === 0) return null;
      let out = code;
      for (const [from, to] of rewrites) {
        if (out.split(from).length !== 2) this.error(`lazy-code-highlighter: expected exactly one "${from}" in ${path}; the library changed, review its code highlighting again`);
        out = out.replace(from, () => to);
      }
      return { code: out, map: null };
    },
  };
}

// The radar's auto-wrapped category labels break words in half on a phone because the square chart eats the
// whole container, leaving no label width. Reserve side room below 480px so words stay whole (the svg already
// paints labels outside its square); wider screens keep their sizing.
function reserveRadarLabelWidth(): Plugin {
  const from = "const chartSize = Math.max(minChartSize, Math.min(maxChartSize, containerWidth || 300, availableHeight));";
  const to = "const __cw = containerWidth || 300;\n\tconst chartSize = Math.max(minChartSize, Math.min(maxChartSize, __cw < 480 ? __cw * 0.58 : __cw, availableHeight));";
  return {
    name: "reserve-radar-label-width",
    enforce: "pre",
    transform(code, id) {
      if (!id.replace(/\\/g, "/").includes("react-ui/dist/genui-lib/index.mjs")) return null;
      if (code.split(from).length !== 2) this.error("reserve-radar-label-width: the radar chart sizing changed; review it");
      return { code: code.replace(from, () => to), map: null };
    },
  };
}

// OpenUI's Icon resolves any lucide name through lucide-react/dynamicIconImports, whose ~1700 dynamic
// imports would each become a chunk (and bloat the embedded binary). The assistant can name any lucide icon, so
// none is dropped: the library's import is pointed at a map with every lucide key (aliases included) whose
// loader fetches ONE module holding every icon component, so the catalogue is a single lazy chunk fetched
// when a reply first shows an icon. An icon the app also imports statically stays in the shared chunk.
const ICON_MAP = "\0antares-lucide-map";
const ICON_ALL = "\0antares-lucide-all";
function lucideIconChunk(): Plugin {
  const iconsDir = "lucide-react/dist/esm/icons/";
  return {
    name: "lucide-icon-chunk",
    enforce: "pre",
    resolveId(id) {
      if (id.endsWith("lucide-react/dynamicIconImports.mjs")) return ICON_MAP;
      if (id.replace(/\\/g, "/").endsWith("lucideDynamicImports.mjs")) return ICON_MAP;
      if (id === ICON_ALL) return ICON_ALL;
      return null;
    },
    async load(id) {
      if (id !== ICON_MAP && id !== ICON_ALL) return null;
      const all = await this.resolve("lucide-react/dist/esm/dynamicIconImports.js");
      if (!all) return this.error("lucide-icon-chunk: cannot find lucide-react's icon map");
      const keys = [...readFileSync(all.id, "utf8").matchAll(/^ {2}"([^"]+)": \(\) => import\('\.\/icons\/([^']+)'\)/gm)].map((m) => [m[1], m[2]] as const);
      if (keys.length < 1000) return this.error("lucide-icon-chunk: lucide's icon map changed shape; review the loader again");
      if (id === ICON_MAP) {
        const entries = keys.map(([k, f]) => `  ${JSON.stringify(k)}: () => import(${JSON.stringify(ICON_ALL)}).then((m) => ({ default: m.default[${JSON.stringify(f)}] })),`);
        return `export default {\n${entries.join("\n")}\n};\n`;
      }
      const files = [...new Set(keys.map(([, f]) => f))];
      const imports = files.map((f, n) => `import i${n} from "${iconsDir}${f}";`);
      return `${imports.join("\n")}\nexport default {\n${files.map((f, n) => `  ${JSON.stringify(f)}: i${n},`).join("\n")}\n};\n`;
    },
  };
}

// The bundle is built into the directory the Go binary embeds (internal/webui),
// so `go build` needs no Node. Production never runs Node: this is build-time only.
export default defineConfig({
  plugins: [react(), stripOpenUITelemetry(), stripOpenUIInlineStyles(), stripThirdPartyFavicons(), labelSourceCarousel(), loadKatexOnlyForMath(), lazyCodeHighlighter(), reserveRadarLabelWidth(), lucideIconChunk()],
  resolve: { alias: { "antares-lazy-prism": fileURLToPath(new URL("./src/openui/LazyPrism.tsx", import.meta.url)) } },
  build: {
    outDir: "../internal/webui/dist",
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "lucide-shared", test: /node_modules\/lucide-react\//, minShareCount: 2 },
          ],
        },
      },
    },
  },
  server: { proxy: { "/api": "http://localhost:8080" } },
  // Every test file starts clean: rendered trees unmounted (src/testSetup.ts) and stubbed globals restored.
  // "list" runs afterEach hooks in the order written, so the setup file's unmount comes before a
  // test file's mockReset: a still-mounted chat must not call a mock that was just reset.
  test: { setupFiles: ["./src/testSetup.ts"], unstubGlobals: true, sequence: { hooks: "list" } },
});
