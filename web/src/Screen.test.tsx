// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render as mount, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "./App";
import { Screen, type View } from "./Screen";
import { parseAccount, type Account, type AccountState } from "./api";

const noop = () => {};
const render = (view: View) => renderToStaticMarkup(<Screen view={view} onRefresh={noop} onSignOut={noop} />);
afterEach(() => vi.unstubAllGlobals());
const account = (state: AccountState, over: Partial<Account> = {}): View => ({
  screen: "account",
  account: { email: "person@example.test", displayName: "Test Person", requestedAt: "2026-01-02T03:04:05Z", state, canAdmin: false, ...over },
});

const EXPECT: Record<Exclude<AccountState, "ACTIVE">, string> = {
  PENDING: "Waiting for approval",
  REJECTED: "Your access request was not approved",
  SUSPENDED: "Your access is disabled",
  SETTING_UP: "your workspace is being prepared",
  ERROR: "its workspace is not working",
};

describe("status screens", () => {
  for (const [state, text] of Object.entries(EXPECT)) {
    it(`${state} says what happened and offers sign-out, with no chat controls`, () => {
      const html = render(account(state as AccountState));
      expect(html).toContain(text);
      expect(html).toContain("person@example.test");
      expect(html).toContain("Sign out");
      for (const banned of ["<textarea", "<input", "<script", "<iframe", "composer", "Send message"]) {
        expect(html.toLowerCase()).not.toContain(banned.toLowerCase());
      }
    });
  }

  it("pending and setting-up can be refreshed, rejected and suspended cannot", () => {
    expect(render(account("PENDING"))).toContain("Refresh");
    expect(render(account("SETTING_UP"))).toContain("Refresh");
    expect(render(account("REJECTED"))).not.toContain("Refresh");
    expect(render(account("SUSPENDED"))).not.toContain("Refresh");
  });

  it("keeps the status visible and disables only Refresh while refreshing", () => {
    const html = renderToStaticMarkup(<Screen view={account("PENDING")} onRefresh={noop} onSignOut={noop} refreshing />);
    expect(html).toContain("Waiting for approval");
    expect(html).toContain("Refreshing…");
    expect(html).toContain('disabled=""');
    expect(html).not.toContain(">Refresh<");
  });

  it("marks Sign out busy while the sign-out request is in flight", () => {
    const html = renderToStaticMarkup(<Screen view={account("PENDING")} onRefresh={noop} onSignOut={noop} signOutBusy />);
    expect(html).toContain("Signing out…");
    expect(html).toContain('aria-busy="true"');
  });

  it("a user refresh keeps the waiting screen until the answer arrives", async () => {
    const pending = { email: "p@example.test", displayName: "P", requestedAt: "", state: "PENDING", canAdmin: false };
    let n = 0;
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        if (String(input) === "/api/me") {
          if (++n === 1) return Promise.resolve(Response.json(pending));
          return new Promise<Response>((resolve) => (answer = resolve));
        }
        return Promise.resolve(Response.json({}, { status: 404 }));
      }),
    );
    window.history.replaceState(null, "", "/pending");
    mount(<App />);
    await screen.findByText("Waiting for approval");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByText("Waiting for approval")).toBeTruthy();
    const busy = screen.getByRole("button", { name: "Refreshing…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(screen.queryByText(/Loading…/)).toBeNull();
    answer(Response.json(pending));
    await waitFor(() => expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false));
  });

  it("an unknown address says so and offers the way home, signed in or out", () => {
    const html = render({ screen: "not-found" });
    expect(html).toContain("No such page");
    expect(html).toContain("Go to Antares");
    expect(html).toContain('href="/"');
    expect(html).not.toContain("<textarea");
  });

  it("the status screen never carries a composer, even for an active account", () => {
    const html = render(account("ACTIVE"));
    expect(html).toContain("Your workspace is ready");
    expect(html).not.toContain("<textarea");
  });

  it("login offers Google and no password field", () => {
    const html = render({ screen: "login" });
    expect(html).toContain('class="entry"');
    expect(html).toContain('class="site-head"');
    expect(html).toContain('class="sky sky"');
    expect(html).toContain('href="/b"');
    expect(html).toContain("Sign in to Antares");
    expect(html).toContain('class="signin-action"');
    expect(html).toContain("Private AI chat.");
    expect(html).toContain("New accounts need approval.");
    expect(html).toContain("Google shares your name, email and photo.");
    expect(html).toContain('href="/api/auth/google/start"');
    expect(html).toContain("Sign in with Google");
    expect(html).not.toContain("<input");
    expect(html).not.toContain('role="alert"');
  });

  it("a failed sign-in uses its own heading and puts one alert above the Google retry link", () => {
    const html = render({ screen: "login-failed" });
    expect(html).toContain('class="entry"');
    expect(html).toContain('class="welcome failed"');
    expect(html).toContain("Sign-in did not complete<");
    expect(html).not.toContain("Sign in to Antares");
    expect(html).not.toContain("Private AI chat.");
    expect(html).toContain('href="/api/auth/google/start"');
    expect(html).toContain("Sign in with Google");
    expect(html).toContain("Google shares your name, email and photo.");
    expect(html.match(/role="alert"/g)).toHaveLength(1);
    expect(html).toContain("We couldn’t verify your Google sign-in. Try again.");
    expect(html).not.toContain("Sign-in did not complete.");
    expect(html.indexOf('role="alert"')).toBeLessThan(html.indexOf('class="signin-action"'));
  });

  it("an expired session says so, keeps the Google action and preserves the other-device warning", () => {
    const html = renderToStaticMarkup(
      <Screen view={{ screen: "expired" }} onRefresh={noop} onSignOut={noop} signOutMessage="This device's session had already ended, so your other devices may still be signed in." />,
    );
    expect(html).toContain("Session expired. Sign in again.");
    expect(html).toContain("other devices may still be signed in");
    expect(html).toContain('href="/api/auth/google/start"');
    expect(html.match(/role="alert"/g)).toHaveLength(1);
  });

  it("loading shows the mark and Loading… busy, with no auth, identity or chat content", () => {
    const html = render({ screen: "loading" });
    expect(html).toContain('class="entry"');
    expect(html).toContain('class="brandmark"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Loading…");
    for (const banned of ["Sign in with Google", "Read the blog", "What can I help", "Composer", "<textarea", "person@example.test", "<input"]) {
      expect(html).not.toContain(banned);
    }
  });

  it("rejected, suspended and setup screens keep their own copy and actions inside the same frame", () => {
    for (const state of ["REJECTED", "SUSPENDED", "SETTING_UP"] as AccountState[]) {
      const html = render(account(state));
      expect(html).toContain('class="entry"');
      expect(html).toContain('class="site-head"');
      expect(html).toContain('class="sky sky"');
      expect(html).toContain(EXPECT[state as Exclude<AccountState, "ACTIVE" | "PENDING" | "ERROR">]);
      expect(html).toContain("person@example.test");
      expect(html).toContain("Sign out");
    }
    expect(render(account("SETTING_UP"))).toContain("Refresh");
    expect(render(account("REJECTED"))).not.toContain("Refresh");
    expect(render(account("SUSPENDED"))).not.toContain("Refresh");
  });

  it("an unreachable server says status is unknown", () => {
    expect(render({ screen: "unreachable" })).toContain("account status is unknown");
  });

  it("the app keeps the loading frame and no auth or chat content until the session resolves", async () => {
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    mount(<App />);
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(document.querySelector(".entry .brandmark")).toBeTruthy();
    expect(screen.queryByText("Sign in with Google")).toBeNull();
    expect(screen.queryByText("What can I help with?")).toBeNull();
    expect(document.querySelector("textarea")).toBeNull();
    answer(Response.json({ state: "PENDING", email: "p@example.test" }));
    await screen.findByText("Waiting for approval");
  });

  it("keeps sign-in usable, with reserved post space, while public posts are still loading", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const html = render({ screen: "login" });
    expect(html).toContain('href="/api/auth/google/start"');
    expect(html).toContain('class="edition" aria-label="From the blog" data-pending=""');
    expect(html).not.toContain('class="article"');
  });

  it("escapes account data", () => {
    const html = render(account("PENDING", { displayName: "<script>alert(1)</script>", email: 'x"><img src=x onerror=alert(1)>' }));
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("parseAccount", () => {
  it("refuses an unknown or missing state instead of guessing one", () => {
    expect(parseAccount({ state: "SUPERUSER" })).toBeNull();
    expect(parseAccount({})).toBeNull();
    expect(parseAccount(null)).toBeNull();
    expect(parseAccount("PENDING")).toBeNull();
  });
  it("keeps only the fields the screens use", () => {
    const a = parseAccount({ state: "PENDING", email: "a@example.test", id: "u1", role: "ADMIN", tenantStatus: "READY" });
    expect(Object.keys(a!).sort()).toEqual(["canAdmin", "displayName", "email", "requestedAt", "state"]);
  });
});
