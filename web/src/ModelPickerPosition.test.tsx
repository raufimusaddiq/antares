// @vitest-environment jsdom
// The model picker anchors itself in the visible viewport instead of assuming a bottom-docked composer.
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { ModelPicker } from "./ModelPicker";

const rect = (x: number, y: number, width: number, height: number): DOMRect => ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height, toJSON() {} } as DOMRect);

function mountAt(composer: DOMRect, summary: DOMRect, menuHeight = 200) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })));
  const { container } = render(
    <div>
      <div className="chat-topbar" />
      <div className="composer">
        <ModelPicker chatId="c1" disabled={false} />
      </div>
    </div>,
  );
  const topbar = container.querySelector(".chat-topbar")!;
  const comp = container.querySelector(".composer")!;
  const details = container.querySelector<HTMLDetailsElement>("details.model-picker")!;
  const sum = details.querySelector("summary")!;
  const menu = details.querySelector<HTMLElement>(".model-menu")!;
  const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === topbar) return rect(0, 0, 1440, 60);
    if (this === comp) return composer;
    if (this === sum) return summary;
    if (this === details) return rect(summary.x, summary.y, summary.width, summary.height);
    return rect(0, 0, 0, 0);
  });
  Object.defineProperty(menu, "offsetHeight", { configurable: true, get: () => menuHeight });
  details.open = true;
  fireEvent(details, new Event("toggle"));
  return { details, menu, sum, spy, container };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("ModelPicker placement", () => {
  it("anchors 8px above the summary, aligned to the composer, bounded by the top bar", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const { menu } = mountAt(rect(800, 460, 400, 140), rect(900, 500, 200, 40), 200);
    expect(menu.style.position).toBe("fixed");
    expect(menu.style.left).toBe("800px");
    expect(menu.style.width).toBe("400px");
    // topbar ends at 60; usable top is 68; above the trigger ends at 492 => 424px; height 200 => top 292.
    expect(menu.style.maxHeight).toBe("424px");
    expect(menu.style.top).toBe("292px");
    expect(menu.style.bottom).toBe("auto");
  });

  it("flips below the trigger when that has more usable space", () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const { menu } = mountAt(rect(800, 80, 400, 140), rect(900, 100, 200, 40), 200);
    // above: 92-8-68=16px; below: 768-8-148=612px, capped at 30rem=480px.
    expect(menu.style.top).toBe("148px");
    expect(menu.style.maxHeight).toBe("480px");
  });

  it("recomputes on resize and keeps the summary exposed on a short screen", async () => {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 320 });
    const { menu, spy } = mountAt(rect(16, 180, 358, 120), rect(100, 210, 120, 40), 200);
    expect(menu.style.left).toBe("16px");
    expect(menu.style.width).toBe("358px");
    expect(menu.style.maxHeight).toBe("134px");
    expect(menu.style.top).toBe("68px");
    spy.mockRestore();
  });
});
