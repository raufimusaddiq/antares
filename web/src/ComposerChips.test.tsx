// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { act } from "react";

// Renders the whole Chat over several requests in turn: on a busy runner that can pass the 5 s default.
vi.setConfig({ testTimeout: 30000 });
configure({ asyncUtilTimeout: 30_000 });

const api = vi.hoisted(() => ({ listChats: vi.fn(), getMessages: vi.fn(), createChat: vi.fn(), sendMessage: vi.fn(), getCapabilities: vi.fn(), getChatModel: vi.fn(), getModels: vi.fn(), getUsage: vi.fn(), putChatModel: vi.fn(), putBudget: vi.fn(), putSpending: vi.fn() }));
vi.mock("./chatApi", async (orig) => ({ ...(await orig<typeof import("./chatApi")>()), ...api }));

import { Chat } from "./Chat";

const ok = <T,>(value: T) => ({ ok: true as const, value });
const summaryText = (text: string) => (_content: string, el: Element | null) => el?.tagName === "SUMMARY" && el.textContent === text;
const usage = { tokens: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, total: 1000 }, finishedRuns: 1, reportedRuns: 1, turns: [], turnsTruncated: false, windowTokens: 128000, carriedTokens: null, spending: null, budget: { limit: null, used: null, enforced: false, reached: false, basis: "" } };
const spending = { currency: "IDR", costsAvailable: true, day: { spent: 5000, unpricedRuns: 0, minimum: false }, month: { spent: 12000, unpricedRuns: 1, minimum: true }, dailySoft: 4000, monthlySoft: 20000, dailyHard: 6000, warnings: ["daily"], hardReached: false };

beforeEach(() => {
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  api.listChats.mockResolvedValue(ok({ chats: [{ id: "c1", title: "Talk", createdAt: "", updatedAt: "", activeRunId: "", pinned: false, archived: false, deleteFailed: false }], nextCursor: "" }));
  api.getMessages.mockResolvedValue(ok({ turns: [], nextCursor: "", total: 0 }));
  api.getCapabilities.mockResolvedValue(ok({ capabilities: [{ id: "models", label: "", available: true, reason: "" }], toolsets: [], providers: [], skills: [] }));
  api.getChatModel.mockResolvedValue(ok({ choice: { provider: "custom", model: "m-reason", reasoningEffort: "low", serviceTier: "" } }));
  api.getUsage.mockResolvedValue(ok(usage));
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.values(api).forEach((m) => m.mockReset());
});

describe("model and usage beside the composer (#164)", () => {
  it("shows the chat's model and Options inside the unified composer, and usage glance below it", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    const chip = await screen.findByText(summaryText("Model: m-reason · low effort"));
    const composer = chip.closest("form.composer")!;
    expect(composer).toBeTruthy();
    expect(document.getElementById("chat-extras")!.contains(chip)).toBe(false);
    // One open away from the list: the chip is the picker itself (open it, then pick).
    expect(chip.tagName).toBe("SUMMARY");
    const glance = await screen.findByRole("button", { name: "1.000 tokens used, all time · context in use unknown" });
    expect(glance.closest(".composer-meta")).toBeTruthy();
    fireEvent.click(glance);
    expect(document.getElementById("chat-extras")!.classList.contains("open")).toBe(true);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the chat's extras in the Options drawer, with usage shown once", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await screen.findByRole("button", { name: "1.000 tokens used, all time · context in use unknown" });
    const drawer = document.getElementById("chat-extras")!;
    expect(drawer.classList.contains("open")).toBe(false);
    const summary = await screen.findByText("Usage details and limits");
    expect(drawer.contains(summary)).toBe(true);
    expect(screen.queryAllByText("1.000 tokens used, all time")).toHaveLength(0); // never a second copy of the chip's figure
    expect(drawer.contains(screen.getByRole("group", { name: "Voice" }))).toBe(true);
    expect(drawer.contains(document.querySelector('[data-policy="drafts"]'))).toBe(true);
    const toggle = document.querySelector(".extras-toggle")!;
    expect(toggle.closest("form.composer")).toBeTruthy();
    fireEvent.click(toggle);
    expect(drawer.classList.contains("open")).toBe(true);
  });

  it("offers no Copy source action for rich replies in Options", async () => {
    api.getMessages.mockResolvedValue(ok({ turns: [{ seq: 0, role: "user", text: "chart please" }, { seq: 1, role: "assistant", text: 'root = Card([TextContent("hi")])' }], nextCursor: "", total: 2 }));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await screen.findByText("chart please");
    expect(screen.queryByRole("button", { name: /Copy source/ })).toBeNull();
  });

  it("moves focus into Options on manual open and returns to Options on Escape", async () => {
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    const toggle = await screen.findByRole("button", { name: "Options" });
    const drawer = document.getElementById("chat-extras")!;
    fireEvent.click(toggle);
    expect(drawer.classList.contains("open")).toBe(true);
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(toggle);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(drawer.classList.contains("open")).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  it("opens Options for a reached limit without stealing focus", async () => {
    api.getUsage.mockResolvedValue(ok({ ...usage, budget: { limit: 10000, used: 20000, enforced: true, reached: true, basis: "" } }));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await waitFor(() => expect(document.getElementById("chat-extras")!.classList.contains("open")).toBe(true));
    expect(document.getElementById("chat-extras")!.contains(document.activeElement)).toBe(false);
  });

  it("lets the user pick a model before creating a chat and saves it on first message", async () => {
    api.listChats.mockResolvedValue(ok({ chats: [], nextCursor: "" }));
    api.getModels.mockResolvedValue(ok({
      source: "literouter",
      fetchedAt: "t",
      default: { provider: "custom", model: "m-plain" },
      unsupported: { serviceTier: "" },
      providers: [{
        slug: "custom", name: "Custom", available: true, reason: "",
        models: [{ id: "m-reason", available: true, hidden: false, reasoning: true, reasoningEfforts: ["low"], modalities: null, contextWindow: null, price: null }],
      }],
    }));
    api.createChat.mockResolvedValue(ok({ id: "c-new", title: "", createdAt: "", updatedAt: "", activeRunId: "", pinned: false, archived: false, deleteFailed: false, visualize: true }));
    api.putChatModel.mockResolvedValue(ok({ choice: { provider: "custom", model: "m-reason", reasoningEffort: "", serviceTier: "" } }));
    api.sendMessage.mockResolvedValue(ok({ runId: "r1", status: "PENDING" }));

    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    const pickerSummary = await screen.findByText(summaryText("Model: Default"));
    fireEvent.click(pickerSummary);
    const radio = await screen.findByRole("radio", { name: /m-reason/ });
    fireEvent.click(radio);
    expect(await screen.findByText(summaryText("Model: m-reason"))).toBeTruthy();
    expect(api.createChat).not.toHaveBeenCalled();

    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "hello" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await vi.waitFor(() => expect(api.putChatModel).toHaveBeenCalledWith("c-new", { model: "m-reason", reasoningEffort: undefined }));
    expect(api.sendMessage).toHaveBeenCalled();
  });
});

describe("limits, usage and meters (#152, #151)", () => {
  it("names a daily hard block without calling it token exhaustion and opens only the usages once", async () => {
    api.getUsage.mockResolvedValue(ok({ ...usage, spending: { ...spending, dailySoft: null, monthlySoft: null, warnings: [], hardReached: true, day: { spent: 5000, unpricedRuns: 0, minimum: false } } }));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await waitFor(() => expect(document.getElementById("chat-extras")!.classList.contains("open")).toBe(true));
    const toggle = screen.getByRole("button", { name: "Options" });
    expect(toggle.textContent).toBe("Options");
    expect(document.querySelector(".limit-notice")!.textContent).toBe("Daily spending limit reached: new messages are refused.");
    const details = document.querySelector("details.usage") as HTMLDetailsElement;
    expect(details.open).toBe(true);
    expect(details.querySelector("summary")!.textContent).toBe("Daily spending limit reached");
    details.open = false; // manual close sticks: the section is not forced back open
    fireEvent.click(toggle);
    expect(document.getElementById("chat-extras")!.classList.contains("open")).toBe(false);
    fireEvent.click(toggle);
    expect(document.getElementById("chat-extras")!.classList.contains("open")).toBe(true);
    expect(document.querySelector("details.usage")).toBe(details);
    expect(details.open).toBe(false);
  });

  it("keeps a soft spending warning visible beside the composer without opening Options", async () => {
    api.getUsage.mockResolvedValue(ok({ ...usage, spending: { ...spending, warnings: ["daily"], hardReached: false } }));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await waitFor(() => expect(document.querySelector(".limit-notice")).toBeTruthy());
    expect(document.querySelector(".limit-notice")!.textContent).toBe("Daily spending warning reached. Messages still go through.");
    expect(document.getElementById("chat-extras")!.classList.contains("open")).toBe(false);
    expect(screen.getByRole("button", { name: "Spending warning: daily limit reached" })).toBeTruthy();
  });

  it("renders labelled meters only for known ratios and states estimates and minimum", async () => {
    const full = {
      ...usage,
      windowTokens: 100000,
      carriedTokens: 25000,
      budget: { limit: 2000000, used: 1200, enforced: true, reached: false, basis: "" },
      spending: { ...spending, warnings: [], hardReached: false },
    };
    api.getUsage.mockResolvedValue(ok(full));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await screen.findByText("Usage details and limits");
    expect(screen.getAllByRole("meter").map((m) => m.getAttribute("aria-label"))).toEqual([
      "Token limit across all chats",
      "Context in use now",
      "Today estimated spend vs daily warning",
      "Month estimated spend vs monthly warning",
      "Today estimated spend vs daily spending limit",
    ]);
    const spoken = (name: string) => screen.getByRole("meter", { name }).getAttribute("aria-valuetext");
    expect(spoken("Token limit across all chats")).toContain("1.200 of 2.000.000 tokens");
    expect(spoken("Context in use now")).toBe("25% · 25.000 of 100.000 tokens");
    expect(spoken("Today estimated spend vs daily warning")).toBe("125% · Rp 5.000 of Rp 4.000 estimated");
    expect(screen.getByRole("meter", { name: "Today estimated spend vs daily warning" }).getAttribute("aria-valuenow")).toBe("100");
    expect(spoken("Month estimated spend vs monthly warning")).toBe("60% · Rp 12.000 of Rp 20.000 estimated, minimum");
    expect(spoken("Today estimated spend vs daily spending limit")).toContain("Rp 5.000 of Rp 6.000 estimated");
  });

  it("omits meters for unknown usage, unavailable costs and unset limits", async () => {
    api.getUsage.mockResolvedValue(ok({ ...usage, carriedTokens: null, spending: { ...spending, costsAvailable: false, day: { spent: null, unpricedRuns: 0, minimum: false }, month: { spent: null, unpricedRuns: 0, minimum: false }, dailySoft: null, monthlySoft: null, dailyHard: null, warnings: [], hardReached: false } }));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await screen.findByText("Usage details and limits");
    expect(screen.queryAllByRole("meter")).toHaveLength(0);
  });

  it("shows a usage read failure in place with a retry that restores the section", async () => {
    api.getUsage.mockResolvedValueOnce({ ok: false, code: "BACKEND_UNAVAILABLE", status: 503 }).mockResolvedValueOnce(ok(usage));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    const message = await screen.findByText(/Could not read usage/);
    const alert = message.closest('[role="alert"]')!;
    expect(alert.textContent).toContain("Could not read usage");
    fireEvent.click(within(alert as HTMLElement).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Usage details and limits")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(api.getUsage).toHaveBeenCalledTimes(2);
  });

  it("disables only the budget form while saving, groups the limit and reports a failed readback", async () => {
    const withBudget = { ...usage, budget: { limit: 6000000, used: 1200, enforced: true, reached: false, basis: "" }, spending };
    api.getUsage.mockResolvedValueOnce(ok(withBudget)).mockResolvedValueOnce({ ok: false, code: "BACKEND_UNAVAILABLE", status: 503 });
    let finish!: (v: unknown) => void;
    api.putBudget.mockReturnValue(new Promise((r) => (finish = r)));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await waitFor(() => expect(document.querySelector("details.usage")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    const input = screen.getByLabelText(/Token limit across all your chats/) as HTMLInputElement;
    expect(input.value).toBe("6.000.000");
    fireEvent.change(input, { target: { value: "7.500.000" } });
    const form = input.closest("form")!;
    const spendingInput = screen.getByLabelText(/Daily warning/) as HTMLInputElement;
    fireEvent.submit(form);
    expect(api.putBudget).toHaveBeenCalledWith(7500000);
    expect(input.disabled).toBe(true);
    expect(within(form).getByRole("status").textContent).toBe("Saving…");
    expect(spendingInput.disabled).toBe(false);
    await act(async () => finish(ok({ limit: 7500000, min: 10000, max: 1000000000 })));
    await waitFor(() => expect(input.value).toBe("7.500.000"));
    expect(input.disabled).toBe(false);
    expect(within(form).getByRole("status").textContent).toBe("Saved, but usage could not be read back.");
    const readAlert = document.querySelector("details.usage [role=\"alert\"]")!;
    expect(readAlert.textContent).toContain("Saved, but usage could not be read back");
    api.getUsage.mockResolvedValueOnce(ok({ ...withBudget, budget: { ...withBudget.budget, limit: 7500000 } }));
    fireEvent.click(within(readAlert as HTMLElement).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(document.querySelector("details.usage [role=\"alert\"]")).toBeNull());
    expect(document.querySelector("details.usage")!.textContent).toContain("7.500.000");
  });

  it("refuses mixed grouping in the token form with grouped bounds and keeps the typed text", async () => {
    api.getUsage.mockResolvedValue(ok({ ...usage, budget: { limit: 6000000, used: 1200, enforced: true, reached: false, basis: "" } }));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await waitFor(() => expect(document.querySelector("details.usage")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    const input = screen.getByLabelText(/Token limit across all your chats/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "7.500,000" } });
    fireEvent.submit(input.closest("form")!);
    expect(api.putBudget).not.toHaveBeenCalled();
    expect(within(input.closest("form")!).getByRole("alert").textContent).toContain("10.000 to 1.000.000.000");
    expect(input.value).toBe("7.500,000");
  });

  it("disables only the spending form while saving and keeps typed limits on failure", async () => {
    api.getUsage.mockResolvedValue(ok({ ...usage, budget: { limit: 6000000, used: 1200, enforced: true, reached: false, basis: "" }, spending }));
    let finish!: (v: unknown) => void;
    api.putSpending.mockReturnValue(new Promise((r) => (finish = r)));
    render(<Chat email="a@example.test" onSignOut={() => {}} />);
    fireEvent.click(await screen.findByRole("link", { name: "Talk" }));
    await waitFor(() => expect(document.querySelector("details.usage")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Options" }));
    const daily = screen.getByLabelText(/Daily warning/) as HTMLInputElement;
    fireEvent.change(daily, { target: { value: "4.500" } });
    const form = daily.closest("form")!;
    const budgetInput = screen.getByLabelText(/Token limit across all your chats/) as HTMLInputElement;
    fireEvent.submit(form);
    expect(api.putSpending).toHaveBeenCalledWith({ dailySoft: 4500, monthlySoft: 20000, dailyHard: 6000 });
    expect(daily.disabled).toBe(true);
    expect(within(form).getByRole("status").textContent).toBe("Saving…");
    expect(budgetInput.disabled).toBe(false);
    await act(async () => finish({ ok: false, code: "INTERNAL", status: 500 }));
    await waitFor(() => expect(within(form).getByRole("alert").textContent).toBe("Could not save the limits. Nothing was changed."));
    expect(daily.disabled).toBe(false);
    expect(daily.value).toBe("4.500");
  });
});
