// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer, TurnControls } from "./Chat";
import { ModelPicker } from "./ModelPicker";

afterEach(cleanup);

const styles = readFileSync(join(__dirname, "styles.css"), "utf8");
const entry = readFileSync(join(__dirname, "entry.css"), "utf8");

describe("final visual check: composer layout (item 9)", () => {
  it("keeps the model prefix whole and lets only the choice wrap", () => {
    expect(styles).toMatch(/\.composer-bar \.model-picker > summary \{[^}]*max-inline-size:\s*min\(19rem, 100%\)/);
    expect(styles).toMatch(/\.composer-bar \.model-picker > summary \.model-prefix \{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap;[^}]*overflow-wrap:\s*normal/);
    expect(styles).toMatch(/\.composer-bar \.model-picker > summary \.model-choice \{[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere/);
    const html = renderToStaticMarkup(<ModelPicker chatId={null} disabled={false} />);
    expect(html).toContain('class="model-prefix"');
    expect(html).toContain('class="model-choice"');
    cleanup();
  });

  it("uses an icon-only square Send on phones with the existing arrow and keeps its accessible name", () => {
    expect(styles).toMatch(/\.composer button\[type="submit"\] \{[^}]*max\(44px, 2\.75rem\)[^}]*padding:\s*0/);
    expect(styles).toMatch(/\.composer button\[type="submit"\] \.btn-label \{[^}]*clip: rect\(0 0 0 0\)/);
    expect(styles).not.toMatch(/\.composer button\[type="submit"\] \.icon \{\s*display:\s*none/);
    expect(styles).toMatch(/\.composer-bar \.extras-toggle \{[^}]*padding:\s*0 6px;[^}]*gap:\s*4px/);
    expect(styles).toMatch(/\.composer-bar \.extras-toggle::after \{[^}]*margin-left:\s*0/);
    expect(styles).toMatch(/@container \(max-width: 512px\)[\s\S]*?\.model-default-short \{\s*display:\s*inline/);
    const html = renderToStaticMarkup(
      <Composer value="" busy={false} onChange={() => {}} onSubmit={() => {}} toolsRight={<div className="model-picker" />} />,
    );
    expect(html).toContain('class="composer-send-group"');
    expect(html).toContain('class="btn-label">Send</span>');
    expect(html).toContain('class="icon"');
  });

  it("puts the home composer controls on the same tighter row", () => {
    expect(entry).toMatch(/\.chat-home \.write \.composer \.composer-bar \.extras-toggle \{[^}]*padding-inline:\s*6px;[^}]*gap:\s*4px/);
    expect(entry).toMatch(/\.chat-home \.write \.composer \.composer-bar \.model-picker > summary \{[^}]*font-size:\s*var\(--fs-small\);[^}]*padding-inline:\s*8px/);
    expect(entry).toMatch(/\.chat-home \.composer textarea \{[^}]*order:\s*0/);
  });
});

describe("final visual check: answer controls (item 10)", () => {
  it("uses compact 4px icon gaps and resets the icon margin", () => {
    expect(styles).toMatch(/\.turn-controls > button\[data-icon\] \{[^}]*padding-inline:\s*4px;[^}]*gap:\s*4px/);
    expect(styles).toMatch(/\.turn-controls > button\[data-icon\]::before \{[^}]*margin-right:\s*0/);
  });

  it("hides only the idle Copy label in a narrow reply and keeps the accessible text", () => {
    expect(styles).toMatch(/\.turn \{[^}]*container-type:\s*inline-size/);
    expect(styles).toMatch(/@container \(max-width: 20rem\)[\s\S]*?\.turn-copy-label \{[^}]*clip: rect\(0 0 0 0\)/);
    const { container } = render(<TurnControls copyText="answer" reuse={{ label: "Reuse question", onClick: () => {} }} onImage={() => {}} />);
    const copy = container.querySelector('button[data-control="copy"]')!;
    expect(copy.querySelector(".turn-copy-label")?.textContent).toBe("Copy");
    expect(copy.textContent).toBe("Copy");
  });
});

describe("final visual check: short home and Options (item 11)", () => {
  it("hides art and starters at short height and with the keyboard, matching the grid specificity", () => {
    expect(entry).toMatch(/@media \(max-height: 560px\) \{[\s\S]*?\.chat-home \.write :is\(\.sky, \.starters\) \{\s*display: none;/);
    expect(entry).toMatch(/:root\[data-keyboard="open"\] \.chat-home \.write :is\(\.sky, \.starters\) \{\s*display: none;/);
  });

  it("matches the Options panel edges to the composer and scrolls only the panel on phones", () => {
    expect(entry).toMatch(/\.chat-home \.write \.extras\.open \{[^}]*width:\s*100%;[^}]*margin-inline:\s*0/);
    expect(entry).toMatch(/\.chat-home \.write:has\(\.extras\.open\) :is\(\.sky, \.starters\) \{\s*display: none;/);
    expect(entry).toMatch(/\.chat-home \.write:has\(\.extras\.open\) \{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*min-height:\s*0/);
    expect(entry).toMatch(/\.chat-home \.write:has\(\.extras\.open\) (?:> )?\.composer \{[^}]*flex:\s*none/);
    expect(entry).toMatch(/\.chat-home \.write:has\(\.extras\.open\) \.extras\.open \{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/);
    expect(entry).toMatch(/\.chat-home \.write:has\(\.extras\.open\) \.composer textarea \{[^}]*min-height:\s*3\.25rem/);
    expect(entry).toMatch(/@media \(max-height: 455px\) \{[\s\S]*?\.chat-home \.write:has\(\.extras\.open\) h1 \{[^}]*clip: rect\(0 0 0 0\)/);
    expect(entry).toMatch(/@media \(max-height: 455px\) \{[\s\S]*?\.chat-home \.write:has\(\.extras\.open\) \.composer \{[^}]*padding-block:\s*4px/);
    expect(entry).toMatch(/@media \(max-height: 455px\) \{[\s\S]*?\.chat-home \.write:has\(\.extras\.open\) \.extras\.open \{[^}]*padding-block:\s*4px;[^}]*margin-block:\s*0 4px/);
    expect(entry).toMatch(/@media \(max-height: 455px\) \{[\s\S]*?\.chat-home \.write:has\(\.extras\.open\) \.model-choice \{[^}]*text-overflow:\s*ellipsis/);
    expect(entry).toMatch(/@media \(max-height: 455px\) \{[\s\S]*?\.chat-home \.write:has\(\.extras\.open\) \.composer-bar \{[^}]*flex-wrap:\s*nowrap/);
    expect(entry).toMatch(/\.chat-home:has\(\.extras\.open\) \{[^}]*overflow-y:\s*hidden;[^}]*padding-bottom:\s*env\(safe-area-inset-bottom\)/);
    expect(entry).toMatch(/\.chat-home \.write:has\(\.extras\.open\) \{[^}]*padding-block:\s*0/);
    expect(styles).toMatch(/@media \(max-width: 40rem\), \(max-height: 560px\) \{[\s\S]*?\.conversation:has\(\.extras\.open\) \.log,[\s\S]*?\.conversation:has\(\[data-media="strip"\]\) \.log \{ padding-block: 0; \}/);
  });
});
