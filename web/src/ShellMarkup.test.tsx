// @vitest-environment jsdom
// The markup the stylesheet's grid relies on (#139): the header holds the brand and one account group (identity, Menu toggle,
// actions popover), the starting card is real markup, and decorative parts are hidden from assistive technology.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({ listChats: vi.fn(), getMessages: vi.fn(), getRun: vi.fn(), getUsage: vi.fn(), changeChat: vi.fn() }));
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
  cleanup();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
});

describe("shell markup", () => {
  it("puts the brand and one account group in the header, and the conversation list and pane beside it", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    const app = document.querySelector(".chat-app")!;
    expect([...app.children].map((c) => c.tagName + "." + c.className.split(" ")[0])).toEqual(["DIV.drawer-scrim", "HEADER.bar", "NAV.side", "MAIN.pane"]);
    const bar = app.querySelector("header.bar")!;
    expect([...bar.children].map((c) => c.className.split(" ")[0])).toEqual(["brand", "account"]);
    const account = bar.querySelector(".account")!;
    expect(account.querySelector(".who-am-i")?.textContent).toBe("a@example.test");
    const menu = screen.getByRole("button", { name: "Menu" });
    expect(account.contains(menu)).toBe(true);
    expect(account.contains(document.getElementById(menu.getAttribute("aria-controls") ?? ""))).toBe(true);
  });

  it("shows the empty chat as real markup, with the decorative sky hidden from assistive technology", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    await screen.findByText("What can I help with?");
    const pane = document.querySelector("main.pane")!;
    expect(pane.classList.contains("empty")).toBe(true);
    expect(pane.classList.contains("chat-home")).toBe(true);
    const write = pane.querySelector(".write")!;
    expect(write.querySelector(".sky")?.getAttribute("aria-hidden")).toBe("true");
    expect(write.querySelector("h1")?.textContent).toBe("What can I help with?");
    expect(write.querySelector("form.composer")).toBeTruthy();
  });

  it("keeps every icon decorative: the buttons are named by their text", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    for (const name of ["New chat", "Menu", "Sign out"]) expect(screen.getAllByRole("button", { name }).length).toBeGreaterThan(0);
    expect(screen.getByRole("searchbox", { name: "Search conversations" })).toBeTruthy();
    for (const el of document.querySelectorAll("[data-icon]")) expect((el.textContent ?? "").trim().length, el.outerHTML.slice(0, 80)).toBeGreaterThan(0);
  });

  it("collapses and expands the sidebar and persists the preference", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    const app = document.querySelector(".chat-app")!;
    expect(app.getAttribute("data-sidebar")).toBeNull();
    const collapse = screen.getByRole("button", { name: "Collapse sidebar" });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(collapse.getAttribute("aria-controls")).toBe("chat-rail");
    fireEvent.click(collapse);
    expect(app.getAttribute("data-sidebar")).toBe("collapsed");
    expect(localStorage.getItem("antares.sidebar.collapsed")).toBe("1");
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.getAttribute("aria-controls")).toBe("chat-rail");
    fireEvent.click(expand);
    expect(app.getAttribute("data-sidebar")).toBeNull();
    expect(localStorage.getItem("antares.sidebar.collapsed")).toBe("0");
  });

  it("toggles Visualize from the inline composer pill in sync with Options", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    const pill = () => document.querySelector("button.viz-pill") as HTMLButtonElement;
    const checkbox = screen.getByRole("checkbox", { name: /Visualize/ }) as HTMLInputElement;
    expect(pill().getAttribute("aria-pressed")).toBe("true");
    expect(pill().textContent).toBe("Visualize: ON");
    expect(checkbox.checked).toBe(true);
    fireEvent.click(pill());
    expect(pill().getAttribute("aria-pressed")).toBe("false");
    expect(checkbox.checked).toBe(false);
    fireEvent.click(pill());
    expect(pill().getAttribute("aria-pressed")).toBe("true");
    expect(checkbox.checked).toBe(true);
  });

  it("surfaces a failed inline Visualize save as a visible alert and shares busy state with the Options checkbox", async () => {
    const c1 = { id: "c1", title: "Alpha", updatedAt: "2026-12-06T00:00:00Z", pinned: false, archived: false, visualize: false };
    api.listChats.mockResolvedValue(ok({ chats: [c1], nextCursor: "" }));
    let resolveSave!: (v: unknown) => void;
    api.changeChat.mockReturnValue(new Promise((r) => (resolveSave = r)));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Alpha" }));
    const pill = screen.getByRole("button", { name: "Visualize" }) as HTMLButtonElement;
    const checkbox = (await screen.findByRole("checkbox", { name: /Visualize/ })) as HTMLInputElement;
    fireEvent.click(pill);
    expect(pill.disabled).toBe(true);
    expect(checkbox.disabled).toBe(true);
    fireEvent.click(checkbox);
    expect(api.changeChat).toHaveBeenCalledTimes(1);
    resolveSave({ ok: false, code: "BACKEND_UNAVAILABLE", status: 503 });
    await waitFor(() => expect(pill.disabled).toBe(false));
    expect(checkbox.disabled).toBe(false);
    expect(pill.getAttribute("aria-pressed")).toBe("false");
    expect(checkbox.checked).toBe(false);
    expect(screen.getAllByRole("alert").length).toBeGreaterThanOrEqual(1);
  });
});
