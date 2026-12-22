import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { AntaresSky } from "./AntaresSky";

const ids = (html: string) => [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const refs = (html: string) => [
  ...[...html.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]),
  ...[...html.matchAll(/\bhref="#([^"]+)"/g)].map((m) => m[1]),
];

describe("AntaresSky", () => {
  it("gives two instances unique ids and valid references", () => {
    const html = renderToStaticMarkup(
      <>
        <AntaresSky />
        <AntaresSky />
      </>,
    );
    const allIds = ids(html);
    expect(allIds.length).toBeGreaterThan(0);
    expect(new Set(allIds).size).toBe(allIds.length);
    for (const ref of refs(html)) expect(allIds).toContain(ref);
    expect(html.match(/<svg\b/g)?.length).toBe(2);
  });

  it("is hidden from assistive technology", () => {
    const html = renderToStaticMarkup(<AntaresSky className="extra" />);
    const svg = html.match(/<svg\b[^>]*>/)?.[0] ?? "";
    expect(svg).toContain('aria-hidden="true"');
    expect(svg).toContain('focusable="false"');
    expect(svg).not.toContain('role="img"');
    expect(svg).not.toContain("<title");
    expect(html).not.toContain("style=");
  });
});
