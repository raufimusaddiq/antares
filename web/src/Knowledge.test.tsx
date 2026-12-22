// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { KnowledgePanel } from "./Knowledge";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const open = (c: HTMLElement) => {
  const d = c.querySelector("details")!;
  d.open = true;
  fireEvent(d, new Event("toggle"));
};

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
    open(container);

    await screen.findByText("Docs");
    expect(screen.getByRole("button", { name: "Delete Docs" }).textContent).toBe("Delete");
    fireEvent.click(screen.getByRole("button", { name: "Show documents in Docs" }));
    await screen.findByText("Readme");
    expect(screen.getByRole("button", { name: "Hide documents in Docs" }).textContent).toBe("Hide");
    expect(screen.getByRole("button", { name: "Remove Readme from Docs" }).textContent).toBe("Remove");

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

  it("offers a scoped retry when collections fail to load", async () => {
    let fail = true;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        calls.push(path);
        if (path === "/api/me/knowledge") {
          return fail ? json(503, { error: { code: "RATE_LIMITED", message: "slow" } }) : json(200, { collections: [] });
        }
        return json(404, { error: { code: "NOT_FOUND", message: "missing" } });
      }),
    );
    const { container } = render(<KnowledgePanel />);
    open(container);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Too many requests");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("No knowledge collections yet.");
    expect(calls.filter((p) => p === "/api/me/knowledge")).toHaveLength(2);
  });


  it("says collections could not load on 404 instead of talking about a conversation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(404, { error: { code: "NOT_FOUND", message: "missing" } })));
    const { container } = render(<KnowledgePanel />);
    open(container);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn’t load collections.");
    expect(alert.textContent).not.toContain("conversation");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("offers a scoped retry when documents fail to load, instead of an empty collection", async () => {
    let fail = true;
    let docsCalls = 0;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        calls.push(path);
        if (path === "/api/me/knowledge") return json(200, { collections: [{ id: "col_1", name: "Docs", description: "", documents: 1, sections: 0 }] });
        if (path === "/api/me/knowledge/col_1/documents") {
          docsCalls += 1;
          if (fail) return json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } });
          return json(200, { documents: [{ path: "readme.md", title: "Readme", status: "indexed", bytes: 12 }] });
        }
        return json(404, { error: { code: "NOT_FOUND", message: "missing" } });
      }),
    );
    const { container } = render(<KnowledgePanel />);
    open(container);
    await screen.findByText("Docs");
    fireEvent.click(screen.getByRole("button", { name: "Show documents in Docs" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("unavailable");
    expect(screen.queryByText("No documents in this collection yet.")).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Readme");
    expect(docsCalls).toBe(2);
    expect(calls.filter((p) => p === "/api/me/knowledge")).toHaveLength(1);
  });

});
