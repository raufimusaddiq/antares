// @vitest-environment jsdom
// #150: "Sign out everywhere" ends the account's sessions on every device; plain "Sign out" ends only this one. A 401
// means "already signed out here", which is enough for a plain sign-out and not enough for everywhere.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { signOut } from "./api";
import { App, signOutWords } from "./App";
import { AdminShell } from "./Admin";
import { Chat } from "./Chat";
import { BlogShell } from "./blog/BlogShell";
import { SettingsDialog } from "./SettingsDialog";

const chatApi = vi.hoisted(() => ({ listChats: vi.fn(), getMessages: vi.fn(), getRun: vi.fn(), getUsage: vi.fn(), getCapabilities: vi.fn() }));
vi.mock("./chatApi", async (orig) => ({ ...(await orig<typeof import("./chatApi")>()), ...chatApi }));

const calls: string[] = [];
const answer = (status: number) => vi.stubGlobal("fetch", vi.fn(async (path: string) => (calls.push(path), new Response(null, { status }))));
beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal("navigator", {});
  localStorage.clear();
});
afterEach(() => {
  localStorage.clear();
});

describe("sign out everywhere (#150)", () => {
  it("posts to logout-all only when asked, and purges this device", async () => {
    answer(204);
    localStorage.setItem("antares:draft:v1:a%40x.test:chat:c1", "unsent");
    expect(await signOut(true)).toBe("ok");
    expect(calls).toEqual(["/api/auth/logout-all"]);
    expect(localStorage.getItem("antares:draft:v1:a%40x.test:chat:c1")).toBeNull();
    expect(await signOut()).toBe("ok");
    expect(calls.at(-1)).toBe("/api/auth/logout");
  });

  it("a 401 is success for a plain sign-out but not for everywhere: the other devices may still be signed in", async () => {
    answer(401);
    expect(await signOut()).toBe("ok");
    expect(await signOut(true)).toBe("expired");
    expect(signOutWords("expired", true)).toMatch(/other devices may still be signed in.*Sign in again/);
  });

  it("a failure is stated, and for everywhere says other devices may still be signed in", async () => {
    answer(500);
    expect(await signOut(true)).toBe("failed");
    expect(signOutWords("failed", true)).toMatch(/other devices may still be signed in/);
    expect(signOutWords("failed", false)).toBe("Could not sign out. Try again.");
    expect(signOutWords("ok", true)).toBe("");
  });
});

describe("sign-out feedback in the active shells", () => {
  it("shows the refusal beside Admin's sign-out action and re-enables retry", () => {
    const props = { email: "a@example.test", route: { kind: "users" } as const, onNavigate: () => {}, onSignOut: () => {} };
    const { rerender } = render(
      <AdminShell {...props} signOutBusy signOutError="Could not sign out. Try again.">
        <p>Users page</p>
      </AdminShell>,
    );
    expect(screen.getByRole("alert").textContent).toBe("Could not sign out. Try again.");
    expect((screen.getByRole("button", { name: "Signing out…" }) as HTMLButtonElement).disabled).toBe(true);
    rerender(
      <AdminShell {...props} signOutError="Could not sign out. Try again.">
        <p>Users page</p>
      </AdminShell>,
    );
    expect((screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows pending and error beside Chat's Sign out even when its menu is closed, and re-enables retry", async () => {
    vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
    chatApi.listChats.mockResolvedValue({ ok: true, value: { chats: [], nextCursor: "" } });
    chatApi.getMessages.mockResolvedValue({ ok: true, value: { turns: [], nextCursor: "", total: 0 } });
    chatApi.getRun.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
    chatApi.getUsage.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
    chatApi.getCapabilities.mockResolvedValue({ ok: false, code: "NOT_FOUND", status: 0 });
    const props = { email: "a@example.test", onSignOut: () => {} };
    const { rerender } = render(<Chat {...props} signOutBusy signOutError="Could not sign out. Try again." />);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    const menu = screen.getByRole("button", { name: "Menu" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    const alert = screen.getByText("Could not sign out. Try again.");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(document.getElementById("bar-actions")?.contains(alert)).toBe(false);
    expect((screen.getByRole("button", { name: "Signing out…" }) as HTMLButtonElement).disabled).toBe(true);
    rerender(<Chat {...props} signOutError="Could not sign out. Try again." />);
    expect((screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows pending and error beside Sign out everywhere in Settings", () => {
    render(
      <SettingsDialog tab="general" jobs={false} onClose={() => {}} onSignOutEverywhere={() => {}} signOutBusy signOutError="Could not sign out everywhere. Try again." />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Could not sign out everywhere. Try again.");
    expect((screen.getByRole("button", { name: "Signing out…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the active My posts shell on a refused sign-out and shows one alert outside the menu", async () => {
    let answerLogout: ((r: Response) => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/me") return Response.json({ email: "writer@example.test", displayName: "W", requestedAt: "", state: "ACTIVE", canAdmin: false });
        if (url.includes("/api/blog/capabilities")) return Response.json({ writing: true, check: false, webSearch: false });
        if (url === "/api/blog/posts") return Response.json([]);
        if (url === "/api/auth/logout") return new Promise<Response>((resolve) => (answerLogout = resolve));
        return Response.json({}, { status: 404 });
      }),
    );
    window.history.replaceState(null, "", "/blog");
    render(<App />);
    await screen.findByText("No posts yet");
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect((screen.getByRole("button", { name: "Signing out…" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(answerLogout).not.toBeNull());
    answerLogout!(new Response(null, { status: 500 }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain("Could not sign out");
    expect(screen.getByText("No posts yet")).toBeTruthy();
    expect(document.querySelector(".who-am-i")?.textContent).toBe("writer@example.test");
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    expect(screen.getByRole("alert").textContent).toContain("Could not sign out");
    expect((screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps Chat's refusal inside the open menu, reveals it, and moves it to the shell notice when closed", async () => {
    vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
    chatApi.listChats.mockResolvedValue({ ok: true, value: { chats: [], nextCursor: "" } });
    chatApi.getMessages.mockResolvedValue({ ok: true, value: { turns: [], nextCursor: "", total: 0 } });
    chatApi.getRun.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
    chatApi.getUsage.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
    chatApi.getCapabilities.mockResolvedValue({ ok: false, code: "NOT_FOUND", status: 0 });
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const props = { email: "a@example.test", onSignOut: () => {} };
      const { rerender } = render(<Chat {...props} />);
      await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      rerender(<Chat {...props} signOutError="Could not sign out. Try again." />);
      await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: "nearest" }));
      const alert = screen.getByRole("alert");
      const menu = document.getElementById("bar-actions")!;
      expect(menu.contains(alert)).toBe(true);
      expect(alert.previousElementSibling?.textContent).toContain("Sign out");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Menu" }));
      const shellAlert = screen.getByRole("alert");
      expect(document.getElementById("bar-actions")?.contains(shellAlert)).toBe(false);
      expect(shellAlert.closest("main")).toBeTruthy();
      expect(shellAlert.closest(".account")).toBeNull();
      expect(screen.getAllByRole("alert")).toHaveLength(1);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("keeps My posts' refusal inside the open menu, reveals it, and moves it to the shell notice when closed", () => {
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const props = { email: "writer@example.test", onNewPost: () => {}, onChats: () => {}, onReadBlog: () => {}, onSignOut: () => {} };
      render(<BlogShell {...props} signOutError="Could not sign out. Try again."><main className="blog-list"><p>body</p></main></BlogShell>);
      const menuButton = screen.getByRole("button", { name: "Menu" });
      fireEvent.click(menuButton);
      expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
      const alert = screen.getByRole("alert");
      expect(document.getElementById("blog-bar-actions")?.contains(alert)).toBe(true);
      expect(alert.previousElementSibling?.textContent).toContain("Sign out");
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      fireEvent.click(menuButton);
      const shellAlert = screen.getByRole("alert");
      expect(document.getElementById("blog-bar-actions")?.contains(shellAlert)).toBe(false);
      expect(shellAlert.closest(".account")).toBeNull();
      expect(screen.getAllByRole("alert")).toHaveLength(1);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});
