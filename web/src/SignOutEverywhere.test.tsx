// @vitest-environment jsdom
// #150: "Sign out everywhere" ends the account's sessions on every device; plain "Sign out" ends only this one. A 401
// means "already signed out here", which is enough for a plain sign-out and not enough for everywhere.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { signOut } from "./api";
import { App, signOutWords } from "./App";
import { AdminShell } from "./Admin";
import { SettingsDialog } from "./SettingsDialog";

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
});
