// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { KnowledgePanel } from "./Knowledge";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("KnowledgePanel", () => {
  it("loads nothing until opened, then creates, adds a note, searches, and deletes", async () => {
    const calls: string[] = [];
    let cols = [{ id: "col_1", name: "Docs", description: "Project docs", documents: 1, sections: 2 }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push(`${method} ${path}`);
        if (method === "GET" && path === "/api/me/knowledge") return json(200, { collections: cols });
        if (method === "POST" && path === "/api/me/knowledge") {
          const added = { id: "col_2", name: "Notes", description: "Mine", documents: 0, sections: 0 };
          cols = [...cols, added];
          return json(201, added);
        }
        if (method === "GET" && path === "/api/me/knowledge/col_1/documents") {
          return json(200, { documents: [{ path: "readme.md", title: "Readme", status: "indexed", bytes: 12 }] });
        }
        if (method === "POST" && path === "/api/me/knowledge/col_1/documents") return json(201, { saved: [{ path: "memo.md", status: "indexed" }] });
        if (method === "DELETE" && path.startsWith("/api/me/knowledge/col_1/documents")) return json(200, { deleted: true });
        if (method === "DELETE" && path === "/api/me/knowledge/col_1") {
          cols = cols.filter((c) => c.id !== "col_1");
          return json(200, { deleted: true });
        }
        if (method === "GET" && path.startsWith("/api/me/knowledge/search")) {
          return json(200, { hits: [{ collection: "col_1", collectionName: "Docs", path: "readme.md", trail: "Intro", text: "Hello knowledge" }] });
        }
        return json(404, { error: { code: "NOT_FOUND", message: "missing" } });
      }),
    );

    const { container } = render(<KnowledgePanel />);
    expect(calls).toEqual([]);
    const d = container.querySelector("details")!;
    d.open = true;
    fireEvent(d, new Event("toggle"));

    await screen.findByText("Docs");
    fireEvent.click(screen.getByRole("button", { name: "Documents" }));
    await screen.findByText("Readme");

    fireEvent.change(screen.getByLabelText("Note title"), { target: { value: "memo" } });
    fireEvent.change(screen.getByLabelText("Content"), { target: { value: "Memo body" } });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    await waitFor(() => expect(calls).toContain("POST /api/me/knowledge/col_1/documents"));

    fireEvent.change(screen.getByLabelText("Search knowledge"), { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("Hello knowledge");

    fireEvent.change(screen.getByLabelText("Collection name"), { target: { value: "Notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Create collection" }));
    await screen.findByText("Notes");

    vi.stubGlobal("confirm", () => true);
    fireEvent.click(screen.getByRole("button", { name: "Delete Docs" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/me/knowledge/col_1"));
  });
});
