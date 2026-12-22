// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { APPEARANCE_KEY, applyAppearance, DEFAULT_APPEARANCE, loadAppearance, saveAppearance } from "./appearance";
import { AppearancePanel, DiagnosticsPanel } from "./Settings";

const root = document.documentElement;
const openPanel = (c: HTMLElement) => {
  const d = c.querySelector("details")!;
  d.open = true;
  fireEvent(d, new Event("toggle"));
};

beforeEach(() => {
  localStorage.clear();
  for (const a of ["data-theme", "data-openui-theme", "data-text", "data-focus", "data-sidebar"]) root.removeAttribute(a);
});

// #113: appearance is per device, survives a reload, and refuses values it does not know.
describe("appearance", () => {
  it("defaults when nothing or garbage is stored, and keeps only known values", () => {
    expect(APPEARANCE_KEY).toBe("antares:appearance:v1"); // the documented key (docs/runbooks/identity.md)
    expect(loadAppearance()).toEqual(DEFAULT_APPEARANCE);
    localStorage.setItem(APPEARANCE_KEY, "{not json");
    expect(loadAppearance()).toEqual(DEFAULT_APPEARANCE);
    localStorage.setItem(APPEARANCE_KEY, JSON.stringify({ theme: "neon", text: "huge", focus: "yes", sidebar: "wide" }));
    expect(loadAppearance()).toEqual({ ...DEFAULT_APPEARANCE, sidebar: "wide" });
  });

  it("a choice is saved, read back after a reload, and applied to the page", () => {
    const chosen = { theme: "dark", text: "larger", focus: true, sidebar: "narrow" } as const;
    saveAppearance(chosen);
    expect(loadAppearance()).toEqual(chosen);
    applyAppearance(loadAppearance());
    expect([root.dataset.theme, root.dataset.openuiTheme, root.dataset.text, root.hasAttribute("data-focus"), root.dataset.sidebar]).toEqual(["dark", "dark", "larger", true, "narrow"]);
    applyAppearance(DEFAULT_APPEARANCE); // the defaults leave no attribute behind
    expect(["data-theme", "data-openui-theme", "data-text", "data-focus", "data-sidebar"].some((a) => root.hasAttribute(a))).toBe(false);
  });

  it("the panel applies and saves a change at once", () => {
    render(<AppearancePanel />);
    fireEvent.change(screen.getByLabelText("Theme"), { target: { value: "light" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(root.dataset.theme).toBe("light");
    expect(root.hasAttribute("data-focus")).toBe(true);
    expect(loadAppearance()).toMatchObject({ theme: "light", focus: true });
  });

  // A light theme on a dark OS must draw native controls light: color-scheme follows the choice, not the OS.
  it.each([
    ["light", "light"],
    ["dark", "dark"],
    ["system", "light dark"],
  ] as const)("theme %s sets color-scheme %s", (theme, scheme) => {
    applyAppearance({ ...DEFAULT_APPEARANCE, theme });
    expect(root.style.getPropertyValue("color-scheme")).toBe(scheme);
  });
});

// #113: diagnostics read only public, secret-free endpoints and show nothing that identifies the session.
describe("diagnostics", () => {
  it("shows the build and the connection, and nothing from the cookie or the account", async () => {
    document.cookie = "visible_cookie=COOKIE-VALUE-123";
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        asked.push(path);
        const body = path === "/api/version" ? `{"revision":"0123456789abcdef"}` : path === "/source-hash.txt" ? "fedcba9876543210\n" : "ok";
        return new Response(body, { status: 200 });
      }),
    );
    const { container } = render(<DiagnosticsPanel />);
    expect(asked).toEqual([]); // nothing is fetched until the panel is opened
    openPanel(container);
    await waitFor(() => expect(container.textContent).toContain("0123456789ab"));
    const text = container.textContent ?? "";
    expect(text).toContain("fedcba987654");
    expect(text).toContain("ready");
    expect(text).not.toContain("COOKIE-VALUE-123");
    expect(text).not.toMatch(/@|token|key|secret/i);
    expect([...new Set(asked)].sort()).toEqual(["/api/version", "/readyz", "/source-hash.txt"]);
  });

  it("keeps the initial loading label, then the previous values while a recheck is pending", async () => {
    let version = "111111111111";
    let readyCalls = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/readyz") {
          readyCalls += 1;
          if (readyCalls === 1) return new Promise<Response>((r) => (releaseFirst = () => r(new Response("ok", { status: 200 }))));
          if (readyCalls === 2) return new Promise<Response>((r) => (releaseSecond = () => r(new Response("ok", { status: 200 }))));
          return new Response("ok", { status: 200 });
        }
        if (path === "/api/version") return new Response(JSON.stringify({ revision: version }), { status: 200 });
        return new Response("aaaaaaaaaaaa", { status: 200 });
      }),
    );
    const { container } = render(<DiagnosticsPanel />);
    openPanel(container);
    expect(container.textContent).toContain("Checking…");
    releaseFirst();
    await waitFor(() => expect(container.textContent).toContain("111111111111"));
    version = "222222222222";
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    const button = screen.getByRole("button", { name: "Refreshing…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(container.textContent).toContain("111111111111");
    expect(container.textContent).not.toContain("222222222222");
    releaseSecond();
    await waitFor(() => expect(container.textContent).toContain("222222222222"));
    expect(screen.getByRole("button", { name: "Check again" }).hasAttribute("disabled")).toBe(false);
  });

  it("says unknown or unreachable instead of guessing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    const { container } = render(<DiagnosticsPanel />);
    openPanel(container);
    await waitFor(() => expect(container.textContent).toContain("unreachable"));
    expect(container.textContent).toContain("unknown");
  });
});
