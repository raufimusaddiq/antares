// @vitest-environment jsdom
// Behaviour of the phone-layout toggles (#138). jsdom applies no CSS, so this proves the state, ARIA and keyboard
// contract only; the layout itself is checked in a real browser by scripts/browser-check.mjs (ONLY=mobile-layout).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const api = vi.hoisted(() => ({ listChats: vi.fn(), getMessages: vi.fn(), getRun: vi.fn(), getUsage: vi.fn() }));
vi.mock("./chatApi", async (orig) => ({ ...(await orig<typeof import("./chatApi")>()), ...api }));

import { Chat } from "./Chat";

const ok = <T,>(value: T) => ({ ok: true as const, value });

beforeEach(() => {
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  api.listChats.mockResolvedValue(ok({ chats: [], nextCursor: "" }));
  api.getMessages.mockResolvedValue(ok({ turns: [], nextCursor: "", total: 0 }));
  api.getRun.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
  api.getUsage.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
});
afterEach(() => {
  Object.values(api).forEach((m) => m.mockReset());
});

const mount = async (props: { canAdmin?: boolean } = {}) => {
  render(<Chat email="a@example.test" onSignOut={() => {}} onAdmin={() => {}} {...props} />);
  await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
};

describe("phone layout toggles", () => {
  it("keeps the account actions inside the menu the toggle controls, and Escape closes it", async () => {
    await mount({ canAdmin: true });
    const menu = screen.getByRole("button", { name: "Menu" });
    const panel = document.getElementById(menu.getAttribute("aria-controls") ?? "");
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(panel?.classList.contains("open")).toBe(false);
    for (const name of ["Sign out", "Admin"]) expect(panel?.contains(screen.getByRole("button", { name }))).toBe(true);
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    expect(panel?.classList.contains("open")).toBe(true);
    const signOut = screen.getByRole("button", { name: "Sign out" });
    signOut.focus();
    fireEvent.keyDown(signOut, { key: "Escape" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menu);
  });

  it("closes the menu on a press outside the header", async () => {
    await mount();
    const menu = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menu);
    fireEvent.pointerDown(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true"); // inside the header: untouched
    fireEvent.pointerDown(document.body);
    expect(menu.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the search box in the rail without a toggle or hidden state", async () => {
    await mount();
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close search" })).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search conversations" })).toBeTruthy();
    expect(document.querySelector(".search")?.classList.contains("open")).toBe(false);
    expect(document.querySelector(".search-toggle")).toBeNull();
  });

  it("focuses Close sidebar on open, makes the conversation inert, traps Tab and returns focus on Escape", async () => {
    api.listChats.mockResolvedValue(ok({ chats: [{ id: "c1", title: "Talk", createdAt: "", updatedAt: "", activeRunId: "" }], nextCursor: "" }));
    await mount();
    const app = document.querySelector(".chat-app")!;
    const pane = document.querySelector("main.pane")!;
    const openBtn = screen.getByRole("button", { name: /open sidebar$/i });
    expect(app.getAttribute("data-drawer")).toBeNull();
    expect(openBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(openBtn);
    expect(app.getAttribute("data-drawer")).toBe("open");
    expect(openBtn.getAttribute("aria-expanded")).toBe("true");
    const closeBtn = screen.getByRole("button", { name: "Close sidebar" });
    expect(document.activeElement).toBe(closeBtn);
    expect(pane.hasAttribute("inert")).toBe(true);
    const last = screen.getByRole("button", { name: "Show archived" });
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.keyDown(closeBtn, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(app.getAttribute("data-drawer")).toBeNull();
    expect(pane.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(openBtn);
    // Choosing a chat closes the drawer as well.
    fireEvent.click(openBtn);
    expect(app.getAttribute("data-drawer")).toBe("open");
    fireEvent.click(screen.getByRole("link", { name: "Talk" }));
    expect(app.getAttribute("data-drawer")).toBeNull();
  });

  it("keeps the conversation list in the rail without a separate Chats toggle", async () => {
    api.listChats.mockResolvedValue(ok({ chats: [{ id: "c1", title: "Talk", createdAt: "", updatedAt: "", activeRunId: "" }], nextCursor: "" }));
    await mount();
    expect(screen.queryByRole("button", { name: "Chats" })).toBeNull();
    expect(document.querySelector(".chats-toggle")).toBeNull();
    expect(screen.getByRole("link", { name: "Talk" }).getAttribute("title")).toBe("Talk");
    expect(document.querySelector("nav.side ul")?.classList.contains("open")).toBe(false);
  });

  it("closes only the top layer on Escape: the account Menu before the drawer", async () => {
    await mount();
    const app = document.querySelector(".chat-app")!;
    fireEvent.click(screen.getByRole("button", { name: /open sidebar$/i }));
    const menu = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menu);
    const signOut = screen.getByRole("button", { name: "Sign out" });
    signOut.focus();
    fireEvent.keyDown(signOut, { key: "Escape" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(app.getAttribute("data-drawer")).toBe("open");
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(app.getAttribute("data-drawer")).toBeNull();
  });

  it("closes a row menu on Escape without closing the drawer, and renders it in the body portal", async () => {
    api.listChats.mockResolvedValue(ok({ chats: [{ id: "c1", title: "Talk", createdAt: "", updatedAt: "", activeRunId: "" }], nextCursor: "" }));
    await mount();
    const app = document.querySelector(".chat-app")!;
    fireEvent.click(screen.getByRole("button", { name: /open sidebar$/i }));
    const more = screen.getByRole("button", { name: "Actions for Talk" });
    fireEvent.click(more);
    const menu = screen.getByRole("menu", { name: "Actions for Talk" });
    expect(menu.closest(".side")).toBeNull();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(app.getAttribute("data-drawer")).toBe("open");
    expect(document.activeElement).toBe(more);
  });

  it("keeps Settings above the drawer on Escape and restores focus to Menu after its Close button unmounts it", async () => {
    await mount();
    const app = document.querySelector(".chat-app")!;
    fireEvent.click(screen.getByRole("button", { name: /open sidebar$/i }));
    const menu = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menu);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    const close = screen.getByRole("button", { name: "Close settings" });
    fireEvent.keyDown(close, { key: "Escape" });
    expect(app.getAttribute("data-drawer")).toBe("open");
    expect(screen.getByRole("button", { name: "Close settings" })).toBeTruthy();
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull());
    expect(app.getAttribute("data-drawer")).toBe("open");
    expect(document.activeElement).toBe(menu);
  });

  it("falls back to the visible drawer opener when Settings was opened from the address", async () => {
    window.history.replaceState(null, "", "/?settings=general");
    try {
      await mount();
      fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull());
      expect(document.activeElement).toBe(screen.getByRole("button", { name: /open sidebar$/i }));
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("reveals the active chat link when the drawer opens", async () => {
    api.listChats.mockResolvedValue(ok({ chats: [{ id: "c1", title: "Talk", createdAt: "", updatedAt: "", activeRunId: "" }], nextCursor: "" }));
    const seen: HTMLElement[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: HTMLElement) { seen.push(this); };
    try {
      await mount();
      seen.length = 0;
      fireEvent.click(screen.getByRole("button", { name: /open sidebar$/i }));
      expect(seen.some((el) => el.matches('a.item[aria-current="page"]'))).toBe(true);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("puts the per-chat options behind a toggle", async () => {
    await mount();
    const toggle = screen.getByRole("button", { name: "Options" });
    const drawer = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(drawer?.classList.contains("open")).toBe(false);
    expect(drawer?.textContent).toContain("My templates");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(drawer?.classList.contains("open")).toBe(true);
  });

  it("opens the options once when the token limit is reached, and the toggle can close and reopen them", async () => {
    const usage = { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 }, finishedRuns: 1, reportedRuns: 1, turns: [], turnsTruncated: false, windowTokens: null, carriedTokens: null, spending: null, budget: { limit: 10000, used: 20000, enforced: true, reached: true, basis: "" } };
    api.listChats.mockResolvedValue(ok({ chats: [{ id: "c1", title: "Talk", createdAt: "", updatedAt: "", activeRunId: "" }], nextCursor: "" }));
    api.getUsage.mockResolvedValue(ok(usage));
    await mount();
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    const drawer = () => document.getElementById("chat-extras");
    await waitFor(() => expect(drawer()?.classList.contains("open")).toBe(true));
    const toggle = screen.getByRole("button", { name: /^Options/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true"); // what is shown and what is announced agree
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(drawer()?.classList.contains("open")).toBe(false); // the log can grow back
    expect(toggle.textContent).toBe("Options"); // the fixed toggle label does not carry the reason
    expect(document.querySelector(".limit-notice")?.textContent).toContain("Token limit reached"); // the visible line still says why
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(drawer()?.classList.contains("open")).toBe(true);
  });
});

describe("history drawer styles", () => {
  const css = readFileSync(join(__dirname, "styles.css"), "utf8");
  it("exempts the open drawer from keyboard hiding and fits it to the visible height", () => {
    expect(css).toContain(':root[data-keyboard="open"] .chat-app:not([data-drawer="open"]) > .side { display: none; }');
    expect(css).toContain("height: calc(var(--keyboard-h, 100dvh) - 9rem)");
    expect(css).not.toContain(".search.open");
  });
  it("sizes rail search to the rail and keeps status separate from the truncating title", () => {
    expect(css).toContain(".side .search { display: block; width: 100%; max-width: 100%; min-width: 0; }");
    expect(css).toContain(".side .item-title { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }");
    expect(css).toContain(".side .item-tags { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: 0.25rem; min-width: 0; }");
  });
});
