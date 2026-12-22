// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("./chatApi", async (original) => ({
  ...(await original<typeof import("./chatApi")>()),
  listChats: vi.fn().mockResolvedValue({ ok: true, value: { chats: [], nextCursor: "" } }),
}));
import { Chat } from "./Chat";

afterEach(cleanup);

it.each(["M", "Â"])("reaches the composer with Alt+Shift+M (key %s) outside fields and preserves typing, selection and IME input inside them", async (key) => {
  render(<Chat email="test@example.test" onSignOut={() => {}} />);
  await screen.findByText("No conversations yet.");
  const composer = screen.getByRole("textbox", { name: "Message" });
  const newChat = screen.getAllByRole("button", { name: "New chat" })[0];
  newChat.focus();
  const shortcut = { key, code: "KeyM", altKey: true, shiftKey: true };
  expect(fireEvent.keyDown(newChat, shortcut)).toBe(false);
  expect(document.activeElement).toBe(composer);
  // The search filter appears once there is something to search for; its select must keep typing too.
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "x" } });
  const filter = screen.getByRole("combobox");
  for (const field of [screen.getByRole("searchbox"), filter, composer]) {
    field.focus();
    expect(fireEvent.keyDown(field, shortcut)).toBe(true);
    expect(document.activeElement).toBe(field);
  }
  const editable = document.createElement("div");
  editable.setAttribute("contenteditable", "true");
  editable.tabIndex = 0;
  const child = editable.appendChild(document.createElement("span"));
  document.body.appendChild(editable);
  editable.focus();
  expect(fireEvent.keyDown(child, shortcut)).toBe(true);
  expect(document.activeElement).toBe(editable);
  editable.remove();
  for (const event of [{ ...shortcut, ctrlKey: true }, { ...shortcut, metaKey: true }, { ...shortcut, isComposing: true }, { ...shortcut, code: "KeyN" }, { ...shortcut, altKey: false }, { ...shortcut, shiftKey: false }]) {
    newChat.focus();
    expect(fireEvent.keyDown(newChat, event)).toBe(true);
    expect(document.activeElement).toBe(newChat);
  }
});
