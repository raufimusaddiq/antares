// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatNotesPanel } from "./ChatNotes";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("ChatNotesPanel", () => {
  it("loads notes only when opened and saves edits", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push(`${method} ${path}`);
        if (method === "GET") return json(200, { text: "Initial note", tasks: [{ text: "Step one", done: true }], plan: "Ship it" });
        return json(200, { text: "Updated note", tasks: [{ text: "Step one", done: true }], plan: "Ship it" });
      }),
    );

    const { container } = render(<ChatNotesPanel chatId="c1" />);
    expect(calls).toEqual([]);
    const d = container.querySelector("details")!;
    d.open = true;
    fireEvent(d, new Event("toggle"));

    await screen.findByText("Ship it");
    expect(screen.getByText(/Step one/)).toBeTruthy();
    const box = screen.getByLabelText("Notes") as HTMLTextAreaElement;
    expect(box.value).toBe("Initial note");

    fireEvent.change(box, { target: { value: "Updated note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save notes" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved."));
    expect(calls).toContain("PUT /api/chats/c1/notes");
  });
});
