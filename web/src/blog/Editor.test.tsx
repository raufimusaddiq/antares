// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import Editor from "./Editor";
import { EMPTY_DOC, type Check, type Post } from "./types";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const post: Post = { id: "p1abcdef", title: "Server title", summary: "", slug: "", coverUrl: "", status: "draft", latestVersion: 3, publishedVersion: 0, doc: EMPTY_DOC, check: null, updatedAt: "" };
const props = { post, email: "a@example.com", onPost: () => {}, onSettings: () => {}, onPublish: () => {}, onBack: () => {} };

describe("editor", () => {
  it("restores what this browser kept after a reload, and sends it to the server with the version it was opened at", async () => {
    // What a reload left behind: text typed after the last confirmed save.
    localStorage.setItem("antares:drafts-owner", encodeURIComponent("a@example.com"));
    localStorage.setItem(
      `antares:draft:v1:${encodeURIComponent("a@example.com")}:chat:post:p1abcdef`,
      JSON.stringify({ base: 3, title: "Typed offline", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "kept text" }] }] } }),
    );
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 500 }); // the server is not reachable for this test: the copy must survive
    });
    render(<Editor {...props} />);
    expect((screen.getByLabelText("Title") as HTMLTextAreaElement).value).toBe("Typed offline");
    await waitFor(() => expect(document.body.textContent).toContain("kept text"));
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0), { timeout: 3000 });
    expect(bodies[0]).toMatchObject({ baseVersion: 3, title: "Typed offline" });
    expect(localStorage.length).toBeGreaterThan(0); // still held: the server has not confirmed it
  });

  it("never sends a kept copy over a newer server version: it waits for the author's choice", async () => {
    localStorage.setItem(
      `antares:draft:v1:${encodeURIComponent("a@example.com")}:chat:post:p1abcdef`,
      JSON.stringify({ base: 2, title: "Typed on v2" }), // the server is at v3 now
    );
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: RequestInit) => {
      bodies.push(init.body);
      return new Response("{}", { status: 500 });
    });
    render(<Editor {...props} />);
    expect(screen.getByRole("status").textContent).toBe("Conflict");
    expect(screen.getByRole("alert").textContent).toContain("Your latest text is kept here");
    expect(screen.getByRole("button", { name: "Keep my text" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use the saved version" })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1200));
    expect(bodies).toHaveLength(0);
    expect((screen.getByLabelText("Title") as HTMLTextAreaElement).value).toBe("Typed on v2"); // kept, shown
    expect(localStorage.length).toBeGreaterThan(0);
  });

  it("keeps a short save status in the bar and puts the offline explanation on its own line", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    render(<Editor {...props} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Changed offline" } });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Offline"), { timeout: 3000 });
    expect(document.querySelector(".blog-save-note")?.textContent).toContain("kept on this device");
  });

  it("opens the server's text when this browser holds nothing newer", () => {
    render(<Editor {...props} />);
    expect((screen.getByLabelText("Title") as HTMLTextAreaElement).value).toBe("Server title");
    expect(screen.getByRole("status").textContent).toBe("Saved");
  });

  it("marks an empty post as empty on the first paint, so its placeholder is not a frame late", () => {
    const { container } = render(<Editor {...props} />);
    expect(container.querySelector('.blog-body[data-empty="true"]')).not.toBeNull();
  });

  it("does not mark a post with text as empty", () => {
    const withText = { ...post, doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Words" }] }] } };
    const { container } = render(<Editor {...props} post={withText} />);
    expect(container.querySelector(".blog-body")).not.toBeNull();
    expect(container.querySelector('.blog-body[data-empty="true"]')).toBeNull();
  });

  it("keeps newlines out of the title", async () => {
    render(<Editor {...props} />);
    const title = screen.getByLabelText("Title") as HTMLTextAreaElement;
    fireEvent.change(title, { target: { value: "First line\nSecond line" } });
    expect(title.value).toBe("First line Second line");
    expect(title.value).not.toContain("\n");
  });

  it("gives the empty body's hint to assistive technology, and keeps the attribute through re-renders", async () => {
    const { container } = render(<Editor {...props} />);
    const body = () => container.querySelector("[contenteditable=true]");
    await waitFor(() => expect(body()).not.toBeNull());
    expect(body()?.getAttribute("aria-describedby")).toBe("blog-body-hint");
    expect(container.querySelector("#blog-body-hint")?.textContent).toBe("Tell your story…");
    // A re-render (typing a title) must not drop it: the editor re-applies its options on every render.
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "A title" } });
    expect(body()?.getAttribute("aria-describedby")).toBe("blog-body-hint");
    cleanup();
    const withText = { ...post, doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Words" }] }] } };
    const r2 = render(<Editor {...props} post={withText} />);
    await waitFor(() => expect(r2.container.querySelector("[contenteditable=true]")).not.toBeNull());
    expect(r2.container.querySelector("#blog-body-hint")?.textContent).toBe(""); // nothing to announce once there is text
  });


  it("says an administrator took the post down, why, and does not let it be published, while editing stays open", () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    const onPublish = vi.fn();
    render(<Editor {...props} onPublish={onPublish} post={{ ...post, status: "published", takedown: { at: "2026-11-09T00:00:00Z", reason: "Advertising a booking site" } }} />);
    expect(document.body.textContent).toContain("An administrator took this post down on 9 Nov");
    expect(document.body.textContent).toContain("Reason: Advertising a booking site");
    const publish = screen.getByRole("button", { name: "Publish" }) as HTMLButtonElement;
    expect(publish.disabled).toBe(true);
    expect(publish.getAttribute("aria-describedby")).toBe("blog-takedown");
    fireEvent.click(publish);
    expect(onPublish).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Title") as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("updates an already-published post instead of publishing it again, and links to what is live", () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    render(<Editor {...props} post={{ ...post, status: "published", slug: "my-post" }} />);
    const update = screen.getByRole("button", { name: "Update" }) as HTMLButtonElement;
    expect(update.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Publish" })).toBeNull();
    expect(screen.getByRole("link", { name: "View live post" }).getAttribute("href")).toBe("/b/my-post");
  });

  it("offers an image description while an image is selected, up to 500 characters, and keeps decorative images empty", async () => {
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
    const imageDoc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Before" }] }, { type: "image", attrs: { src: "/api/blog/media/p1abcdef/img", alt: "" } }] };
    render(<Editor {...props} post={{ ...post, doc: imageDoc }} />);
    const view = document.querySelector(".ProseMirror") as HTMLElement & {
      editor: {
        state: { doc: { descendants: (fn: (node: { type: { name: string } }, pos: number) => void) => void } };
        commands: { setNodeSelection: (pos: number) => void };
        getJSON: () => { content?: { type: string; attrs?: { alt?: string } }[] };
      };
    };
    await waitFor(() => expect(view.editor).toBeTruthy());
    let imagePos = -1;
    view.editor.state.doc.descendants((n, pos) => {
      if (n.type.name === "image") imagePos = pos;
    });
    expect(imagePos).toBeGreaterThan(-1);
    act(() => view.editor.commands.setNodeSelection(imagePos));
    const field = screen.getByLabelText("Image description (optional)") as HTMLInputElement;
    expect(field.value).toBe("");
    fireEvent.change(field, { target: { value: "A cat on a sofa" } });
    const alt = () => view.editor.getJSON().content?.find((n) => n.type === "image")?.attrs?.alt;
    await waitFor(() => expect(alt()).toBe("A cat on a sofa"));
    fireEvent.change(field, { target: { value: "😀".repeat(600) } });
    await waitFor(() => expect(Array.from(alt() ?? "")).toHaveLength(500));
    fireEvent.change(field, { target: { value: "" } });
    await waitFor(() => expect(alt()).toBe(""));
  });

  it("closes the assistance panel from its own control, restores the trigger and keeps the check lifecycle alive", async () => {
    const running: Check = {
      id: "c1",
      state: "running",
      reason: "",
      progress: { stage: "reading", stageSince: "2026-11-11T10:00:00Z", lastEventAt: "2026-11-11T10:00:00Z", lookups: 0, startedAt: "2026-11-11T10:00:00Z", now: "2026-11-11T10:00:00Z" },
      notes: [],
      notices: [],
      blocks: [],
      edits: [],
    };
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      return new Response(JSON.stringify(running), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    render(<Editor {...props} canCheck post={{ ...post, check: running }} />);
    const trigger = screen.getByRole("button", { name: "Check with the editor" });
    const panel = document.querySelector(".blog-panel") as HTMLElement;
    expect(panel.hidden).toBe(true);
    fireEvent.click(trigger);
    await waitFor(() => expect(panel.hidden).toBe(false));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Checking with the editor" }));
    fireEvent.click(screen.getByRole("button", { name: "Close suggestions" }));
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(panel.hidden).toBe(false);
    expect(calls.some((c) => c.includes("/check/cancel"))).toBe(false);
    expect(calls.some((c) => c.startsWith("POST "))).toBe(false);
  });
});

