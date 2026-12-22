// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ChatNotesPanel } from "./ChatNotes";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const toggle = (c: HTMLElement, open: boolean) => {
  const d = c.querySelector("details")!;
  d.open = open;
  fireEvent(d, new Event("toggle"));
};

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
    toggle(container, true);

    await screen.findByText("Ship it");
    expect(screen.getByText(/Step one/)).toBeTruthy();
    const box = screen.getByLabelText("Notes") as HTMLTextAreaElement;
    expect(box.value).toBe("Initial note");

    fireEvent.change(box, { target: { value: "Updated note" } });
    fireEvent.click(screen.getByRole("button", { name: "Save notes" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved."));
    expect(calls).toContain("PUT /api/chats/c1/notes");
  });

  it("keeps dirty text for the same chat across closing and reopening notes", async () => {
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_path: string, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "GET") {
          reads += 1;
          return json(200, { text: "Initial note", tasks: [], plan: "" });
        }
        return json(200, { text: "Dirty draft", tasks: [], plan: "" });
      }),
    );
    const { container } = render(<ChatNotesPanel chatId="c1" />);
    toggle(container, true);
    const box = (await screen.findByLabelText("Notes")) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Dirty draft" } });
    toggle(container, false);
    toggle(container, true);
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("Dirty draft");
    expect(reads).toBe(1);
  });

  it("ignores a late read that would replace text edited while it was loading", async () => {
    let release!: (r: Response) => void;
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        reads += 1;
        if (reads === 1) return json(200, { text: "Initial note", tasks: [], plan: "" });
        return new Promise<Response>((r) => (release = r));
      }),
    );
    const { container } = render(<ChatNotesPanel chatId="c1" />);
    toggle(container, true);
    const box = (await screen.findByLabelText("Notes")) as HTMLTextAreaElement;
    expect(box.value).toBe("Initial note");
    toggle(container, false);
    toggle(container, true);
    await waitFor(() => expect(release).toBeDefined());
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Edited while loading" } });
    release(json(200, { text: "Server changed", tasks: [], plan: "" }));
    await new Promise((r) => setTimeout(r, 20));
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("Edited while loading");
  });

  it("clears notes on a chat change and ignores a save that resolved for the previous chat", async () => {
    let releaseSave!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "PUT") return new Promise<Response>((r) => (releaseSave = r));
        if (path === "/api/chats/c1/notes") return json(200, { text: "First", tasks: [], plan: "" });
        return json(200, { text: "Second", tasks: [], plan: "" });
      }),
    );
    const { container, rerender } = render(<ChatNotesPanel chatId="c1" />);
    toggle(container, true);
    await screen.findByDisplayValue("First");
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "For c1" } });
    fireEvent.click(screen.getByRole("button", { name: "Save notes" }));
    await waitFor(() => expect(releaseSave).toBeDefined());
    rerender(<ChatNotesPanel chatId="c2" />);
    await screen.findByDisplayValue("Second");
    releaseSave(json(200, { text: "Saved c1", tasks: [], plan: "" }));
    await new Promise((r) => setTimeout(r, 20));
    expect((screen.getByLabelText("Notes") as HTMLTextAreaElement).value).toBe("Second");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("exposes done and pending task states in text, and draws a check only for done", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(200, { text: "", tasks: [{ text: "Ship it", done: true }, { text: "Wait", done: false }], plan: "" })),
    );
    const { container } = render(<ChatNotesPanel chatId="c1" />);
    toggle(container, true);
    const list = await screen.findByRole("list");
    expect(list.textContent).toContain("Done: Ship it");
    expect(list.textContent).toContain("Pending: Wait");
    const checks = list.querySelectorAll("svg");
    expect(checks).toHaveLength(1);
    expect(checks[0].getAttribute("aria-hidden")).toBe("true");
  });
});
