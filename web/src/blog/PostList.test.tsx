// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PostList } from "./PostList";
import { BlogShell } from "./BlogShell";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const post = (over: Record<string, unknown>) => ({ id: "p0", title: "A post", summary: "", slug: "", coverUrl: "", status: "draft", latestVersion: 1, publishedVersion: 0, doc: { type: "doc", content: [] }, check: null, updatedAt: "2026-11-08T10:00:00Z", publishedAt: "", interactive: false, ...over });
const FIVE = [
  post({ id: "d1", title: "Draft one", status: "draft" }),
  post({ id: "c1", title: "Checking one", status: "checking" }),
  post({ id: "r1", title: "Ready one", status: "ready" }),
  post({ id: "pub1", title: "Published one", status: "published", slug: "published-one", publishedAt: "2026-11-08T10:00:00Z", interactive: true }),
  post({ id: "u1", title: "Unpublished one", status: "unpublished", slug: "was-public" }),
];

type Call = { method: string; url: string };
/** A fake server: the list answers with `posts` (a function, so a test can change it), anything else with `other`. */
function serve(posts: () => unknown, other: (c: Call) => Response = () => json(post({}))) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const c = { method: init?.method ?? "GET", url: String(url) };
    calls.push(c);
    return c.method === "GET" && c.url === "/api/blog/posts" ? (typeof posts() === "number" ? json({}, posts() as number) : json(posts())) : other(c);
  });
  return calls;
}
const mount = (onOpen = vi.fn(), onChats = vi.fn()) => ({ onOpen, onChats, ...render(<PostList email="writer@example.test" onOpen={onOpen} onChats={onChats} />) });
/** Open the "⋯" menu of a row. */
const menuOf = (title: string) => {
  fireEvent.click(within(row(title)).getByRole("button", { name: `More actions for ${title}` }));
  return within(screen.getByRole("menu"));
};
const row = (title: string) => screen.getByText(title).closest("li") as HTMLElement;

describe("My posts: states", () => {
  it("says it is loading until the server answers", async () => {
    let release: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", () => new Promise<Response>((r) => (release = r)));
    mount();
    expect(screen.getByText(/loading your posts/i).getAttribute("aria-busy")).toBe("true");
    release(json([]));
    await screen.findByText("No posts yet");
    expect(screen.queryByText(/loading your posts/i)).toBeNull();
  });

  it("invites a first post when there are none, and opens the new draft", async () => {
    const calls = serve(() => [], () => json(post({ id: "new1" })));
    const { onOpen } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Write your first post" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("new1"));
    expect(calls.filter((c) => c.method === "POST")).toEqual([{ method: "POST", url: "/api/blog/posts" }]);
  });

  it("says what went wrong and tries again on request", async () => {
    let up = false;
    serve(() => (up ? [post({ id: "d1", title: "Back again" })] : 500));
    mount();
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not load your posts/i);
    up = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Back again");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows a status chip in the words of the design for each of the five states", async () => {
    serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    const chips = (t: string) => within(row(t)).getByText(/^(Draft|Checking|Ready to publish|Published|Unpublished)$/).textContent;
    expect(chips("Draft one")).toBe("Draft");
    expect(chips("Checking one")).toBe("Checking");
    expect(chips("Ready one")).toBe("Ready to publish");
    expect(chips("Published one")).toBe("Published");
    expect(chips("Unpublished one")).toBe("Unpublished");
    expect(within(row("Published one")).getByText("Interactive")).toBeTruthy();
    expect(within(row("Draft one")).queryByText("Interactive")).toBeNull();
  });

  it("calls an untitled post Untitled", async () => {
    serve(() => [post({ id: "x", title: "" })]);
    mount();
    expect(await screen.findByText("Untitled")).toBeTruthy();
  });
});

describe("My posts: the shell", () => {
  it("uses the chat's rail: brand, one New post, Chats, Blog posts as the current page, Read the blog, and the account's Menu", async () => {
    serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    const rail = screen.getByRole("navigation", { name: "Antares" });
    expect(document.querySelector(".chat-app > header.bar .brand")?.textContent).toBe("Antares");
    expect(within(rail).getAllByRole("button", { name: "New post" })).toHaveLength(1); // once, not in the page too
    expect(within(rail).getByRole("button", { name: "Chats" })).toBeTruthy();
    expect(within(rail).getByRole("button", { name: "Read the blog" })).toBeTruthy();
    expect(within(rail).getByText("Blog posts").getAttribute("aria-current")).toBe("page");
    expect(within(rail).queryByRole("button", { name: "Blog posts" })).toBeNull(); // the page you are on is not a control
    expect(document.querySelector(".chat-app > header.bar .who-am-i")?.textContent).toBe("writer@example.test");
  });

  it("puts Settings and Sign out behind the account Menu, as the chat does", async () => {
    serve(() => FIVE);
    const signOut = vi.fn();
    render(<PostList email="writer@example.test" onOpen={() => {}} onChats={() => {}} onSignOut={signOut} />);
    await screen.findByText("Draft one");
    const toggle = screen.getByRole("button", { name: "Menu" });
    const panel = document.getElementById(toggle.getAttribute("aria-controls") ?? "") as HTMLElement;
    expect(panel.contains(screen.getByRole("button", { name: "Settings" }))).toBe(true);
    fireEvent.click(within(panel).getByRole("button", { name: "Sign out" }));
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("opens the phone drawer, focuses Close, makes the page inert, and Escape returns focus to its button", async () => {
    serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    const app = document.querySelector(".chat-app")!;
    const openBtn = screen.getByRole("button", { name: "Open sidebar" });
    expect(app.getAttribute("data-drawer")).toBeNull();
    expect(openBtn.getAttribute("aria-expanded")).toBe("false");
    expect(openBtn.getAttribute("aria-controls")).toBe("blog-rail");
    fireEvent.click(openBtn);
    expect(app.getAttribute("data-drawer")).toBe("open");
    expect(openBtn.getAttribute("aria-expanded")).toBe("true");
    const closeBtn = screen.getByRole("button", { name: "Close sidebar" });
    expect(document.activeElement).toBe(closeBtn);
    expect(document.querySelector(".blog-list")?.hasAttribute("inert")).toBe(true);
    expect(document.querySelector(".blog-topbar")?.hasAttribute("inert")).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(app.getAttribute("data-drawer")).toBeNull();
    expect(document.querySelector(".blog-list")?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(openBtn);
  });

  it("closes only the account Menu on Escape and returns focus to Menu", async () => {
    serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    const menu = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menu);
    const signOut = screen.getByRole("button", { name: "Sign out" });
    signOut.focus();
    fireEvent.keyDown(signOut, { key: "Escape" });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(menu);
  });

  it("returns focus to Menu after Settings unmounts and shows sign-out feedback next to Sign out", async () => {
    render(
      <BlogShell email="writer@example.test" onNewPost={() => {}} onChats={() => {}} onReadBlog={() => {}} onSignOut={() => {}} signOutError="Could not sign out. Try again.">
        <main className="blog-list"><p>body</p></main>
      </BlogShell>,
    );
    const menu = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menu);
    expect(screen.getByRole("alert").textContent).toBe("Could not sign out. Try again.");
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull());
    expect(document.activeElement).toBe(menu);
  });

  it("goes back to the chats, and starts a post from the rail", async () => {
    const calls = serve(() => FIVE, () => json(post({ id: "new1" })));
    const { onChats, onOpen } = mount();
    await screen.findByText("Draft one");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Antares" })).getByRole("button", { name: "Chats" }));
    expect(onChats).toHaveBeenCalledTimes(1);
    fireEvent.click(within(screen.getByRole("navigation", { name: "Antares" })).getByRole("button", { name: "New post" }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith("new1"));
    expect(calls.filter((c) => c.method === "POST")).toEqual([{ method: "POST", url: "/api/blog/posts" }]);
  });
});

describe("My posts: row actions", () => {
  it("offers View post and Unpublish only on a published post, and View goes to its address", async () => {
    serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    const pub = menuOf("Published one");
    expect(pub.getAllByRole("menuitem").map((m) => m.textContent)).toEqual(["View post", "Duplicate", "Unpublish", "Delete"]);
    expect(pub.getByRole("menuitem", { name: "View post" }).getAttribute("href")).toBe("/b/published-one");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    for (const t of ["Draft one", "Checking one", "Ready one", "Unpublished one"]) {
      const m = menuOf(t);
      expect(m.getAllByRole("menuitem").map((x) => x.textContent)).toEqual(["Duplicate", "Delete"]);
      expect(m.queryByRole("menuitem", { name: "Open" })).toBeNull();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    }
  });

  it("opens a post with its visible Open button, not a duplicate menu item", async () => {
    serve(() => FIVE);
    const { onOpen } = mount();
    await screen.findByText("Ready one");
    fireEvent.click(within(row("Ready one")).getByRole("button", { name: "Open Ready one" }));
    expect(onOpen).toHaveBeenCalledWith("r1");
    expect(menuOf("Draft one").queryByRole("menuitem", { name: "Open" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  });

  it("unpublishes and duplicates through the right routes, then reloads the list", async () => {
    const calls = serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    fireEvent.click(menuOf("Published one").getByRole("menuitem", { name: "Unpublish" }));
    await waitFor(() => expect(calls).toContainEqual({ method: "POST", url: "/api/blog/posts/pub1/unpublish" }));
    fireEvent.click(menuOf("Draft one").getByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() => expect(calls).toContainEqual({ method: "POST", url: "/api/blog/posts/d1/duplicate" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "GET").length).toBeGreaterThanOrEqual(3));
  });

  it("keeps the list on screen while it reloads, so focus stays on the row's ⋯ button", async () => {
    let release: (r: Response) => void = () => {};
    let n = 0;
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => {
      const m = init?.method ?? "GET";
      if (m === "GET" && u === "/api/blog/posts") return ++n === 1 ? Promise.resolve(json(FIVE)) : new Promise<Response>((r) => (release = r)); // the second load is held open
      return Promise.resolve(json(post({})));
    });
    mount();
    await screen.findByText("Draft one");
    const more = within(row("Draft one")).getByRole("button", { name: "More actions for Draft one" });
    fireEvent.click(menuOf("Draft one").getByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() => expect(n).toBe(2)); // reloading
    expect(screen.queryByText(/loading your posts/i)).toBeNull();
    expect(screen.getByText("Draft one")).toBeTruthy();
    expect(document.activeElement).toBe(more);
    release(json(FIVE));
  });

  it("shows why an action failed and keeps the list", async () => {
    serve(() => FIVE, () => json({ error: { code: "CONFLICT" } }, 409));
    mount();
    await screen.findByText("Draft one");
    fireEvent.click(menuOf("Draft one").getByRole("menuitem", { name: "Duplicate" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/changed somewhere else/i);
    expect(screen.getByText("Draft one")).toBeTruthy();
  });
});

describe("My posts: focus after a delete", () => {
  /** Delete the row called `title`; the server then has `rest`. */
  async function deleteIt(title: string, id: string, all: ReturnType<typeof post>[]) {
    let posts = all;
    serve(() => posts, (c) => {
      if (c.method === "DELETE") posts = posts.filter((p) => p.id !== id);
      return json({});
    });
    mount();
    await screen.findByText(title);
    fireEvent.click(menuOf(title).getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete post" }));
    await waitFor(() => expect(screen.queryByText(title)).toBeNull());
  }

  it("goes to the row that took the place of a deleted one", async () => {
    await deleteIt("Checking one", "c1", FIVE);
    await waitFor(() => expect(document.activeElement).toBe(within(row("Ready one")).getByRole("button", { name: "More actions for Ready one" })));
  });

  it("goes to the previous row when the last one is deleted", async () => {
    await deleteIt("Unpublished one", "u1", FIVE);
    await waitFor(() => expect(document.activeElement).toBe(within(row("Published one")).getByRole("button", { name: "More actions for Published one" })));
  });

  it("goes to New post when no post is left", async () => {
    await deleteIt("Only one", "o1", [post({ id: "o1", title: "Only one" })]);
    await screen.findByText("No posts yet");
    await waitFor(() => expect(document.activeElement?.textContent).toBe("New post"));
    expect(document.activeElement?.closest(".side")).not.toBeNull(); // the rail's, which is the only New post there is
  });
});

describe("My posts: delete confirmation", () => {
  it("asks first, and nothing is deleted until the author says so", async () => {
    const calls = serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    fireEvent.click(menuOf("Draft one").getByRole("menuitem", { name: "Delete" }));
    const dlg = screen.getByRole("alertdialog", { name: "Delete post" });
    expect(dlg.textContent).toContain("Delete “Draft one”?");
    expect(dlg.textContent).toMatch(/cannot be undone/i);
    expect(dlg.textContent).not.toMatch(/public now/i);
    fireEvent.click(within(dlg).getByRole("button", { name: "Keep it" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("warns that a published post stops being readable", async () => {
    serve(() => FIVE);
    mount();
    await screen.findByText("Draft one");
    fireEvent.click(menuOf("Published one").getByRole("menuitem", { name: "Delete" }));
    expect(screen.getByRole("alertdialog").textContent).toMatch(/public now and will stop being readable/i);
  });

  it("deletes the post it was opened for, then reloads the list", async () => {
    let posts = FIVE;
    const calls = serve(() => posts, (c) => {
      if (c.method === "DELETE") posts = posts.filter((p) => p.id !== "d1");
      return json({});
    });
    mount();
    await screen.findByText("Draft one");
    fireEvent.click(menuOf("Draft one").getByRole("menuitem", { name: "Delete" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete post" }));
    await waitFor(() => expect(calls).toContainEqual({ method: "DELETE", url: "/api/blog/posts/d1" }));
    await waitFor(() => expect(screen.queryByText("Draft one")).toBeNull());
    expect(screen.getByText("Checking one")).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
