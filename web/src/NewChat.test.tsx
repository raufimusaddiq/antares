// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describeCode, type ChatSummary } from "./chatApi";

const api = vi.hoisted(() => ({
  listChats: vi.fn(),
  createChat: vi.fn(),
  changeChat: vi.fn(),
  deleteChat: vi.fn(),
  getMessages: vi.fn(),
  sendMessage: vi.fn(),
  getRun: vi.fn(),
  cancelRun: vi.fn(),
  getRunPrompts: vi.fn(),
  getQueue: vi.fn(),
}));
const drafts = vi.hoisted(() => ({ listOwnTemplates: vi.fn() }));

vi.mock("./chatApi", async (orig) => ({ ...(await orig<typeof import("./chatApi")>()), ...api }));
vi.mock("./draftApi", async (orig) => ({ ...(await orig<typeof import("./draftApi")>()), ...drafts }));

import { Chat } from "./Chat";

const chat = (id: string, extra: Partial<ChatSummary> = {}): ChatSummary => ({ id, title: "", createdAt: "", updatedAt: "", activeRunId: "", pinned: false, archived: false, deleteFailed: false, visualize: true, ...extra });
const ok = <T,>(value: T) => ({ ok: true as const, value });
const page = (texts: string[] = []) => ok({ turns: texts.map((text, seq) => ({ seq, role: seq % 2 ? "assistant" : "user", text })), nextCursor: "", total: texts.length });

class FakeSource {
  static all: FakeSource[] = [];
  static CLOSED = 2;
  readyState = 1;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeSource.all.push(this);
  }
  addEventListener() {}
  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

const mount = async (chats: ChatSummary[]) => {
  api.listChats.mockResolvedValue(ok({ chats, nextCursor: "" }));
  render(<Chat email="a@example.test" onSignOut={() => {}} />);
  await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
};
const newChatButton = () => screen.getAllByRole("button", { name: "New chat" })[0];
const sidebarItems = () => Array.from(document.querySelectorAll("nav.side li a.item")).map((b) => b.getAttribute("aria-current") ?? "-");

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("EventSource", FakeSource);
  api.getMessages.mockResolvedValue(page());
  api.getRun.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
  api.getRunPrompts.mockResolvedValue(ok([])); // unmocked, a live run's prompt list hits the real network and fails as a stray alert
  api.getQueue.mockResolvedValue(ok({ items: [], paused: "", started: null }));
  drafts.listOwnTemplates.mockResolvedValue([]);
});
afterEach(() => {
  FakeSource.all = [];
  Object.values(api).forEach((m) => m.mockReset());
  drafts.listOwnTemplates.mockReset();
});

describe("New chat", () => {
  it("opens an empty conversation and writes no chat row until the first message is sent", async () => {
    await mount([chat("c1", { title: "Old talk" })]);
    api.getMessages.mockResolvedValue(page(["hello", "hi there"]));
    fireEvent.click(screen.getByRole("link", { name: "Old talk" }));
    await screen.findByText("hi there");

    api.createChat.mockResolvedValue(ok(chat("c2")));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    api.getMessages.mockResolvedValue(page());
    fireEvent.click(newChatButton());

    expect(api.createChat).not.toHaveBeenCalled();
    expect(sidebarItems()).toEqual(["-"]); // the old chat is still there, nothing new is listed or selected
    expect(screen.queryByText("hi there")).toBeNull();
    expect(screen.queryByText("Start a conversation below.")).toBeNull();
    expect(document.activeElement?.id).toBe("composer-input");

    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "first" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(sidebarItems()).toEqual(["page", "-"]));
    expect(api.createChat).toHaveBeenCalledTimes(1);
  });

  it("a new chat shows the server default on, and only a different choice is saved into the created chat", async () => {
    await mount([]);
    api.createChat.mockResolvedValue(ok(chat("c2", { visualize: true })));
    api.changeChat.mockResolvedValue(ok(chat("c2", { visualize: false })));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    fireEvent.click(newChatButton());
    const box = (await screen.findByRole("checkbox", { name: /Visualize/ })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    fireEvent.click(box);
    expect(box.checked).toBe(false);
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "plain text" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
    expect(api.changeChat).toHaveBeenCalledWith("c2", { visualize: false });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("saves nothing when the choice matches the created chat", async () => {
    await mount([]);
    api.createChat.mockResolvedValue(ok(chat("c2", { visualize: true })));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    fireEvent.click(newChatButton());
    expect(((await screen.findByRole("checkbox", { name: /Visualize/ })) as HTMLInputElement).checked).toBe(true);
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "draw it" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
    expect(api.changeChat).not.toHaveBeenCalled();
  });

  it("saves on when the created chat came back off", async () => {
    await mount([]);
    api.createChat.mockResolvedValue(ok(chat("c2", { visualize: false })));
    api.changeChat.mockResolvedValue(ok(chat("c2", { visualize: true })));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    fireEvent.click(newChatButton());
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "draw it" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
    expect(api.changeChat).toHaveBeenCalledWith("c2", { visualize: true });
  });

  it("keeps the draft and sends nothing when saving the choice fails, then retries in the same chat", async () => {
    await mount([]);
    api.createChat.mockResolvedValue(ok(chat("c2", { visualize: true })));
    api.changeChat.mockResolvedValueOnce({ ok: false, code: "BACKEND_UNAVAILABLE", status: 503 }).mockResolvedValueOnce(ok(chat("c2", { visualize: false })));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    fireEvent.click(newChatButton());
    const checkbox = (await screen.findByRole("checkbox", { name: /Visualize/ })) as HTMLInputElement;
    fireEvent.click(checkbox);
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "plain text" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("could not be saved");
    expect((document.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false);
    expect(document.querySelector(".viz-pill")?.getAttribute("aria-pressed")).toBe("false");
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.createChat).toHaveBeenCalledTimes(1);
    expect((document.getElementById("composer-input") as HTMLTextAreaElement).value).toBe("plain text");
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
    expect(api.changeChat).toHaveBeenCalledTimes(2);
    expect(api.changeChat.mock.calls[1]).toEqual(["c2", { visualize: false }]);
    expect(api.createChat).toHaveBeenCalledTimes(1);
  });

  it("pressing it again on the empty screen creates nothing", async () => {
    await mount([]);
    fireEvent.click(newChatButton());
    fireEvent.click(newChatButton());
    fireEvent.click(newChatButton());
    expect(api.createChat).not.toHaveBeenCalled();
    expect(sidebarItems()).toEqual([]);
  });

  it("shows why when creating the chat fails on send, and keeps the text in the box", async () => {
    await mount([chat("c1", { title: "Old talk" })]);
    fireEvent.click(newChatButton());

    api.createChat.mockResolvedValue({ ok: false, code: "UPSTREAM_UNAVAILABLE" });
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "first" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toBe("");
    expect(sidebarItems()).toEqual(["-"]);
    expect((document.getElementById("composer-input") as HTMLTextAreaElement).value).toBe("first");

    // and it can be tried again
    api.createChat.mockResolvedValue(ok(chat("c2")));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(sidebarItems()).toEqual(["page", "-"]));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("mid-run: the run is neither lost nor duplicated, and reopening the chat re-attaches to it", async () => {
    await mount([chat("c1", { title: "Busy", activeRunId: "r1" })]);
    await waitFor(() => expect(FakeSource.all.length).toBe(1));
    expect(FakeSource.all[0].url).toContain("r1");

    fireEvent.click(newChatButton());
    expect(sidebarItems()).toEqual(["-"]);
    expect(FakeSource.all[0].closed).toBe(true);
    expect(api.createChat).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.cancelRun).not.toHaveBeenCalled();
    expect(FakeSource.all.length).toBe(1); // nothing re-sent, nothing duplicated

    fireEvent.click(screen.getByRole("link", { name: "Busy" }));
    await waitFor(() => expect(FakeSource.all.length).toBe(2));
    expect(FakeSource.all[1].url).toContain("r1");
  });

  it("a first message the server refuses leaves no chat row, and the text goes back into the box", async () => {
    await mount([chat("c1", { title: "Old talk" })]);
    api.createChat.mockResolvedValue(ok(chat("c2")));
    api.deleteChat.mockResolvedValue(ok(true));
    fireEvent.click(newChatButton());

    api.sendMessage.mockResolvedValueOnce({ ok: false, code: "BUDGET_REACHED", status: 429 });
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "first" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(api.deleteChat).toHaveBeenCalledWith("c2"));
    await waitFor(() => expect(sidebarItems()).toEqual(["-"]));
    expect(screen.queryByText("Start a conversation below.")).toBeNull();
    expect((document.getElementById("composer-input") as HTMLTextAreaElement).value).toBe("first");
    expect(screen.getByRole("alert").textContent).toBe(describeCode("BUDGET_REACHED"));

    // and it can be sent again
    api.createChat.mockResolvedValue(ok(chat("c3")));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(sidebarItems()).toEqual(["page", "-"]));
  });

  it("a failed rollback delete keeps the row listed", async () => {
    await mount([]);
    api.createChat.mockResolvedValue(ok(chat("c2")));
    api.deleteChat.mockResolvedValue({ ok: false, code: "NETWORK", status: 0 });
    fireEvent.click(newChatButton());
    api.sendMessage.mockResolvedValueOnce({ ok: false, code: "BACKEND_UNAVAILABLE", status: 400 });
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "first" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(api.deleteChat).toHaveBeenCalledWith("c2"));
    await waitFor(() => expect(sidebarItems()).toEqual(["-"]));
  });

  it.each([
    ["NETWORK", 0],
    ["BACKEND_UNAVAILABLE", 200],
    ["BACKEND_UNAVAILABLE", 503],
  ])("an unsure first send (%s, status %i) keeps the row and sends again with the same key", async (code, status) => {
    await mount([]);
    api.createChat.mockResolvedValue(ok(chat("c2")));
    fireEvent.click(newChatButton());
    api.sendMessage.mockResolvedValueOnce({ ok: false, code, status });
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "first" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await screen.findByText("Send again");
    expect(api.deleteChat).not.toHaveBeenCalled();
    expect(sidebarItems()).toEqual(["page"]);
    const key = api.sendMessage.mock.calls[0][2];
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    fireEvent.click(screen.getByText("Send again"));
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2));
    expect(api.sendMessage.mock.calls[1][2]).toBe(key);
    expect(api.createChat).toHaveBeenCalledTimes(1);
  });

  it("offers the saved templates as starters on the new-chat screen", async () => {
    drafts.listOwnTemplates.mockResolvedValue([{ id: "t1", name: "summarise", body: "Summarise the text below." }]);
    await mount([]);
    fireEvent.click(await screen.findByRole("button", { name: "summarise" }));
    expect((document.getElementById("composer-input") as HTMLTextAreaElement).value).toBe("Summarise the text below.");
  });

  it("shows up to four personal template shortcuts at home and keeps all entries in My templates", async () => {
    drafts.listOwnTemplates.mockResolvedValue(Array.from({ length: 6 }, (_, i) => ({ id: "t" + i, name: "template " + i, body: "Body " + i })));
    await mount([]);
    await screen.findByRole("button", { name: "template 0" });
    expect(document.querySelectorAll(".chat-home .write .starters li")).toHaveLength(4);
    expect(screen.getByText("My templates (6)")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Edit template / })).toHaveLength(6);
  });

  it("gives the four built-in starters decorative icons and keeps the prompt bodies", async () => {
    await mount([]);
    const builtIns = document.querySelectorAll(".chat-home .write .starters button");
    expect(builtIns).toHaveLength(4);
    expect([...builtIns].every((b) => b.querySelector('svg[aria-hidden="true"]'))).toBe(true);
    expect([...builtIns].map((b) => b.textContent)).toEqual(["Compare options", "Tighten a draft", "Debug code", "Visualize data"]);
    fireEvent.click(builtIns[0]);
    expect((document.getElementById("composer-input") as HTMLTextAreaElement).value).toBe("Compare the trade-offs, performance, and cost of ");
  });

  it("keeps personal template names plain without the built-in glyphs", async () => {
    drafts.listOwnTemplates.mockResolvedValue([{ id: "t1", name: "my list", body: "Body" }]);
    await mount([]);
    const own = await screen.findByRole("button", { name: "my list" });
    expect(own.textContent).toBe("my list");
    expect(own.querySelector("svg")).toBeNull();
  });

  it("empty home omits the repeated title and idle badge while keeping the phone controls named", async () => {
    await mount([]);
    expect(screen.queryByText("New conversation")).toBeNull();
    expect(screen.queryByText("Ready")).toBeNull();
    const topbar = document.querySelector(".chat-topbar")!;
    const chats = within(topbar as HTMLElement).getByRole("button", { name: "Chats — open sidebar" });
    expect(chats.textContent).toBe("Chats");
    const newChat = within(topbar as HTMLElement).getByRole("button", { name: "New chat" });
    expect(newChat.textContent).toBe("New chat");
  });

  it("opening an existing conversation restores the title and Ready status", async () => {
    await mount([chat("c1", { title: "Old talk" })]);
    fireEvent.click(screen.getByRole("link", { name: "Old talk" }));
    expect(await screen.findByRole("heading", { name: "Old talk" })).toBeTruthy();
    expect(screen.getByText("Ready")).toBeTruthy();
  });

  it("shows no starters when the user has saved none", async () => {
    await mount([]);
    expect(screen.queryByRole("list", { name: "Your templates" })).toBeNull();
  });

  it("keeps one composer instance and the draft when New chat is pressed again on the empty chat", async () => {
    await mount([]);
    const box = document.getElementById("composer-input") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "keep this draft" } });
    fireEvent.click(newChatButton());
    expect(document.getElementById("composer-input")).toBe(box);
    expect(box.value).toBe("keep this draft");
    expect(api.createChat).not.toHaveBeenCalled();
  });

  it("shows the sky and welcome heading in the empty chat and not on a conversation with history", async () => {
    await mount([]);
    expect(screen.getByText("What can I help with?")).toBeTruthy();
    expect(document.querySelector("main.chat-home .write .sky")).toBeTruthy();
  });

  it("hides the sky and welcome heading when opening a chat with history", async () => {
    api.getMessages.mockResolvedValue(page(["hello", "hi there"]));
    await mount([chat("c1", { title: "Old talk" })]);
    await screen.findByText("hi there");
    expect(screen.queryByText("What can I help with?")).toBeNull();
    expect(document.querySelector("main.chat-home")).toBeNull();
    expect(document.querySelector(".sky")).toBeNull();
  });

  it("removes the art and heading once the first message exists", async () => {
    await mount([]);
    api.createChat.mockResolvedValue(ok(chat("c2")));
    api.sendMessage.mockResolvedValue(ok({ runId: "r9", status: "PENDING" }));
    api.getMessages.mockResolvedValue(page(["first"]));
    fireEvent.change(document.getElementById("composer-input")!, { target: { value: "first" } });
    fireEvent.submit(document.querySelector("form.composer")!);
    await waitFor(() => expect(screen.queryByText("What can I help with?")).toBeNull());
    expect(document.querySelector(".sky")).toBeNull();
    expect(screen.getByText("first")).toBeTruthy();
  });
});


describe("SSE refusals", () => {
  it.each(["RUNNING", "PENDING"])("keeps a %s run active when EventSource is refused", async (status) => {
    api.getRun.mockResolvedValue(ok({ runId: "r1", status }));
    await mount([chat("c1", { title: "Busy", activeRunId: "r1" })]);
    await waitFor(() => expect(FakeSource.all).toHaveLength(1));
    const source = FakeSource.all[0];
    source.readyState = FakeSource.CLOSED;
    act(() => source.onerror?.());
    expect(await screen.findByText("Live updates disconnected. The run is still active. Reconnect to resume updates.")).toBeTruthy();
    expect(api.getRun).toHaveBeenCalledWith("r1");
    expect(screen.queryByRole("button", { name: "Resend message" })).toBeNull();
    expect(document.querySelector(".chat-topbar-status")?.textContent).toBe("Live updates disconnected");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(api.cancelRun).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(FakeSource.all).toHaveLength(2));
    expect(FakeSource.all[1].url).toContain("r1");
  });

  it("still reports a confirmed run failure after a stream refusal", async () => {
    api.getMessages.mockResolvedValue(page(["first question"]));
    api.getRun.mockResolvedValue(ok({ runId: "r1", status: "FAILED" }));
    await mount([chat("c1", { title: "Busy", activeRunId: "r1" })]);
    await waitFor(() => expect(FakeSource.all).toHaveLength(1));
    FakeSource.all[0].readyState = FakeSource.CLOSED;
    act(() => FakeSource.all[0].onerror?.());
    expect(await screen.findByText("This response did not finish: the assistant reported an error.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resend message" })).toBeTruthy();
    expect(document.querySelector(".chat-topbar-status")?.textContent).toBe("Reply failed");
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  });
});
