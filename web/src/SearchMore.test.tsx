// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SearchPanel } from "./Search";


const body = (cursor: string) =>
  JSON.stringify({
    results: [{ chatId: "a".repeat(32), chatTitle: "T", kind: "message", turn: 1, role: "user", createdAt: "", snippet: [{ text: "x", hit: true }] }],
    nextCursor: cursor,
    index: { complete: true, chats: 1, pending: 0, failed: 0, partial: 0 },
  });

const resultBody = (title: string, cursor: string) =>
  JSON.stringify({
    results: [{ chatId: "a".repeat(32), chatTitle: title, kind: "message", turn: 1, role: "user", createdAt: "", snippet: [{ text: "x", hit: true }] }],
    nextCursor: cursor,
    index: { complete: true, chats: 1, pending: 0, failed: 0, partial: 0 },
  });

describe("More results belongs to the query that produced it", () => {
  it("repeats the searched text and filters after the box has been edited", async () => {
    const f = vi.fn(async (_u: string) => new Response(body(f.mock.calls.length === 1 ? "cur1" : ""), { status: 200 }));
    vi.stubGlobal("fetch", f);
    render(<SearchPanel current={null} onOpen={() => {}} />);
    const box = screen.getByRole("searchbox");
    fireEvent.change(box, { target: { value: "alpha" } });
    fireEvent.submit(box.closest("form")!);
    await screen.findByText("More results");
    fireEvent.change(box, { target: { value: "beta" } }); // edited, not submitted
    fireEvent.click(screen.getByText("More results"));
    await waitFor(() => expect(f).toHaveBeenCalledTimes(2));
    const second = String(f.mock.calls[1][0]);
    expect(second).toContain("q=alpha");
    expect(second).not.toContain("beta");
    expect(second).toContain("cursor=cur1");
  });

  it("keeps loaded matches, params and cursor after a failed page and retries that page inline", async () => {
    const f = vi.fn(async (_url: string) => {
      if (f.mock.calls.length === 1) return new Response(resultBody("First", "cur1"), { status: 200 });
      if (f.mock.calls.length === 2) return new Response(JSON.stringify({ error: { code: "BACKEND_UNAVAILABLE" } }), { status: 503 });
      return new Response(resultBody("Second", ""), { status: 200 });
    });
    vi.stubGlobal("fetch", f);
    render(<SearchPanel current={null} onOpen={() => {}} />);
    const box = screen.getByRole("searchbox");
    fireEvent.change(box, { target: { value: "alpha" } });
    fireEvent.submit(box.closest("form")!);
    await screen.findByText("First");
    fireEvent.click(screen.getByText("More results"));
    await screen.findByText(/More results unavailable/);
    expect(screen.getByText("First")).toBeTruthy(); // loaded matches stay
    expect(screen.queryByText("No matches for")).toBeNull();
    fireEvent.change(box, { target: { value: "beta" } }); // edited, not submitted
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => expect(f).toHaveBeenCalledTimes(3));
    const third = String(f.mock.calls[2][0]);
    expect(third).toContain("q=alpha");
    expect(third).not.toContain("beta");
    expect(third).toContain("cursor=cur1");
    await screen.findByText("Second");
    expect(screen.getByText("First")).toBeTruthy(); // appended, not replaced
  });
});
