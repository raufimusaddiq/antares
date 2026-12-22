// @vitest-environment jsdom
// #139 stage 3: the Settings dialog holds every account and device panel as a section. Only the open section is
// mounted, so it loads when shown; a panel shown as a page has no disclosure to open.
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Panel } from "./Panel";
import { SettingsDialog } from "./SettingsDialog";


const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

describe("Panel", () => {
  it("is a disclosure in a menu and a plain section as a page", () => {
    const toggled = vi.fn();
    const { container, rerender } = render(<Panel page={false} className="memory-panel" title="Memory" onToggle={toggled}><p>body</p></Panel>);
    expect(container.querySelector("details > summary")?.textContent).toBe("Memory");
    rerender(<Panel page className="memory-panel" title="Memory"><p>body</p></Panel>);
    expect(container.querySelector("details")).toBeNull();
    expect(screen.getByRole("region", { name: "Memory" }).textContent).toBe("body");
  });
});

describe("SettingsDialog", () => {
  it("opens on its section, mounts only that section, and loads a section when it is shown", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      calls.push(path);
      if (path === "/api/capabilities") return json({ capabilities: [], toolsets: [], providers: [], skills: [] });
      return json({ text: "", max: 2000 });
    }));
    const onSignOutEverywhere = vi.fn();
    render(<SettingsDialog tab="general" jobs={false} onClose={() => {}} onSignOutEverywhere={onSignOutEverywhere} />);
    expect(screen.getByRole("button", { name: "General" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("button", { name: "Scheduled tasks" })).toBeNull(); // not offered
    expect(screen.getByRole("region", { name: "Appearance" })).toBeTruthy();
    expect(calls.some((c) => c.includes("personality"))).toBe(false); // the Memory page is not mounted yet
    fireEvent.click(screen.getByRole("button", { name: "Sign out everywhere" }));
    expect(onSignOutEverywhere).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Memory & skills" }));
    expect(screen.getByRole("button", { name: "Memory & skills" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("region", { name: "Appearance" })).toBeNull();
    await screen.findByRole("region", { name: "Memory & Skills" });
    await vi.waitFor(() => expect(calls).toContain("/api/me/personality"));
  });

  it("scrolls the selected tab into view", async () => {
    const seen: HTMLElement[] = [];
    Element.prototype.scrollIntoView = function (this: HTMLElement) { seen.push(this); };
    render(<SettingsDialog tab="jobs" jobs onClose={() => {}} onSignOutEverywhere={() => {}} />);
    await vi.waitFor(() => expect(seen.some((el) => el.getAttribute("data-settings-tab") === "jobs")).toBe(true));
  });

  it("offers Scheduled tasks only when the account has them, and closes from its button", () => {
    const onClose = vi.fn();
    render(<SettingsDialog tab="jobs" jobs onClose={onClose} onSignOutEverywhere={() => {}} />);
    expect(screen.getByRole("button", { name: "Scheduled tasks" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("lists the six sections in source order with only the open one marked current", () => {
    render(<SettingsDialog tab="usage" jobs onClose={() => {}} onSignOutEverywhere={() => {}} />);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(within(nav).getAllByRole("button").map((b) => b.textContent)).toEqual([
      "General", "Memory & skills", "Knowledge", "Usage", "Scheduled tasks", "Diagnostics",
    ]);
    expect(within(nav).getAllByRole("button").filter((b) => b.getAttribute("aria-current") === "page").map((b) => b.textContent)).toEqual(["Usage"]);
  });

  it("wraps the phone section list into two equal columns without horizontal scrolling", () => {
    const css = readFileSync(join(__dirname, "styles.css"), "utf8");
    expect(css).toContain(".settings-body { display: block; overflow-y: auto; max-height: none; }");
    expect(css).toContain(".settings-body > nav { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.25rem; padding: 0.5rem;");
    expect(css).toContain(".settings-body > nav button { width: 100%; min-width: 0; min-height: var(--ctl-lg); padding: 0.25rem 0.5rem; white-space: normal; overflow-wrap: anywhere; }");
    expect(css).not.toMatch(/\.settings-body > nav \{[^}]*overflow-x: auto/);
  });
});

describe("SettingsDialog sign out everywhere", () => {
  it("shows a failed sign-out in the dialog, where it was pressed", () => {
    render(<SettingsDialog tab="general" jobs={false} onClose={() => {}} onSignOutEverywhere={() => {}} signOutError="Could not sign out everywhere. Try again." />);
    expect(screen.getByRole("alert").textContent).toBe("Could not sign out everywhere. Try again.");
  });

  it("disables the action while a sign-out is pending and shows its label", () => {
    render(<SettingsDialog tab="general" jobs={false} onClose={() => {}} onSignOutEverywhere={() => {}} signOutBusy />);
    const button = screen.getByRole("button", { name: "Signing out…" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});
