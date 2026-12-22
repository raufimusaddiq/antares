// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({ listChats: vi.fn(), getMessages: vi.fn(), createChat: vi.fn(), sendMessage: vi.fn(), getCapabilities: vi.fn(), getChatModel: vi.fn(), getModels: vi.fn(), getUsage: vi.fn(), putChatModel: vi.fn() }));
vi.mock("./chatApi", async (orig) => ({ ...(await orig<typeof import("./chatApi")>()), ...api }));

import { Chat } from "./Chat";

const ok = <T,>(value: T) => ({ ok: true as const, value });
const summaryText = (text: string) => (_content: string, el: Element | null) => el?.tagName === "SUMMARY" && el.textContent === text;
const usage = { tokens: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, total: 1000 }, finishedRuns: 1, reportedRuns: 1, turns: [], turnsTruncated: false, windowTokens: 128000, carriedTokens: null, spending: null, budget: { limit: null, used: null, enforced: false, reached: false, basis: "" } };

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
    api.createChat.mockResolvedValue(ok({ id: "c-new", title: "", createdAt: "", updatedAt: "", activeRunId: "", pinned: false, archived: false, deleteFailed: false }));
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
