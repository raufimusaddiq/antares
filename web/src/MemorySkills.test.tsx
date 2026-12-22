// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MemorySkillsPanel } from "./MemorySkills";


const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const inventory = {
  capabilities: [{ id: "skills", label: "Skills", status: "available" }],
  toolsets: [],
  providers: [],
  skills: [
    { name: "arxiv", description: "Search papers", category: "research" },
    { name: "weather", description: "Forecasts", category: "daily" },
  ],
};
// #248: what the assistant remembers, read only; every test's fetch answers it.
const memory = { user: ["Prefers short answers"], memory: [], partial: ["memory"] };
const withMemory = (f: (path: string, init?: RequestInit) => Promise<Response>) =>
  vi.fn((path: string, init?: RequestInit) => (path === "/api/me/memory" ? Promise.resolve(json(200, memory)) : f(path, init)));
const open = (c: HTMLElement) => {
  const d = c.querySelector("details")!;
  d.open = true;
  fireEvent(d, new Event("toggle"));
};

// #111: the panel reads only while open, shows the memory and lists and searches skills read-only,
// and shows the instructions the server stored.
describe("Memory & Skills", () => {
  it("reads nothing until opened, then searches skills and saves the caller's instructions", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      withMemory(async (path: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path === "/api/capabilities") return json(200, inventory);
        if (init?.method === "PUT") return json(200, { text: "Be brief.", max: 2000 });
        return json(200, { text: "", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    expect(calls).toEqual([]);
    open(container);
    await screen.findByText("arxiv");
    expect(screen.getByText("Prefers short answers")).toBeTruthy();
    expect(screen.getByText(/Only part of this list could be read/)).toBeTruthy(); // the notes file, flagged partial
    fireEvent.change(screen.getByLabelText("Search skills"), { target: { value: "forecast" } });
    expect(screen.queryByText("arxiv")).toBeNull();
    expect(screen.getByText("weather")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "  Be brief.  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save instructions" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("applies from your next message"));
    expect(calls).toContain("PUT /api/me/personality");
    expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toBe("Be brief.");
  });

  it("keeps the editor read-only while a save is pending, so nothing typed is lost", async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      withMemory((path: string, init?: RequestInit) => {
        if (path === "/api/capabilities") return Promise.resolve(json(200, inventory));
        if (init?.method === "PUT") return new Promise<Response>((r) => (answer = r));
        return Promise.resolve(json(200, { text: "", max: 2000 }));
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    await screen.findByText("arxiv");
    const box = screen.getByLabelText("Instructions") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: "Save instructions" }));
    await waitFor(() => expect(box.readOnly).toBe(true));
    answer(json(200, { text: "first", max: 2000 }));
    await waitFor(() => expect(box.readOnly).toBe(false));
    expect(box.value).toBe("first");
  });

  it("a reopen after a failed read shows the skills", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      withMemory(async (path: string) => {
        if (path === "/api/capabilities") return fail ? json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } }) : json(200, inventory);
        return json(200, { text: "", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    expect(await screen.findByRole("alert")).toBeTruthy();
    fail = false;
    const d = container.querySelector("details")!;
    d.open = false;
    fireEvent(d, new Event("toggle"));
    open(container);
    expect(await screen.findByText("arxiv")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the editor is read-only until the instructions are read, so nothing typed is replaced", async () => {
    let answer!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      withMemory((path: string) => (path === "/api/capabilities" ? Promise.resolve(json(200, inventory)) : new Promise<Response>((r) => (answer = r)))),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    const box = screen.getByLabelText("Instructions") as HTMLTextAreaElement;
    expect(box.readOnly).toBe(true);
    answer(json(200, { text: "stored", max: 2000 }));
    await waitFor(() => expect(box.readOnly).toBe(false));
    expect(box.value).toBe("stored");
  });

  it("a failed re-read leaves Save off", async () => {
    let failRead = false;
    vi.stubGlobal(
      "fetch",
      withMemory(async (path: string) => {
        if (path === "/api/capabilities") return json(200, inventory);
        return failRead ? json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } }) : json(200, { text: "old", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    const box = () => screen.getByLabelText("Instructions") as HTMLTextAreaElement;
    await waitFor(() => expect(box().value).toBe("old"));
    failRead = true;
    const d = container.querySelector("details")!;
    d.open = false;
    fireEvent(d, new Event("toggle"));
    open(container);
    await screen.findByText("arxiv");
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.change(box(), { target: { value: "edited" } });
    expect((screen.getByRole("button", { name: "Save instructions" }) as HTMLButtonElement).disabled).toBe(true);
  });

  for (const outcome of ["saved", "failed"] as const) {
    it(`a reopen during a pending save reads nothing over the edit (save ${outcome})`, async () => {
      let put: ((r: Response) => void) | null = null;
      let reads = 0;
      vi.stubGlobal(
        "fetch",
        withMemory((path: string, init?: RequestInit) => {
          if (path === "/api/capabilities") return Promise.resolve(json(200, inventory));
          if (init?.method === "PUT") return new Promise<Response>((r) => (put = r));
          reads++;
          return Promise.resolve(json(200, { text: "old", max: 2000 }));
        }),
      );
      const { container } = render(<MemorySkillsPanel />);
      open(container);
      const box = () => screen.getByLabelText("Instructions") as HTMLTextAreaElement;
      await waitFor(() => expect(box().value).toBe("old"));
      fireEvent.change(box(), { target: { value: "new" } });
      fireEvent.click(screen.getByRole("button", { name: "Save instructions" }));
      await waitFor(() => expect(put).not.toBeNull());
      const d = container.querySelector("details")!;
      d.open = false;
      fireEvent(d, new Event("toggle"));
      open(container); // reopened while the save is pending
      await screen.findByText("arxiv");
      expect(reads).toBe(1); // no second read
      expect(box().value).toBe("new");
      put!(outcome === "saved" ? json(200, { text: "new", max: 2000 }) : json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } }));
      await waitFor(() => expect(box().readOnly).toBe(false));
      expect(box().value).toBe("new"); // saved, or kept to retry
      if (outcome === "failed") {
        expect(screen.getByRole("status").textContent).toContain("Not saved");
        expect((screen.getByRole("button", { name: "Save instructions" }) as HTMLButtonElement).disabled).toBe(false);
      }
    });
  }

  it("says so when no skills are available", async () => {
    vi.stubGlobal(
      "fetch",
      withMemory(async (path: string) => (path === "/api/capabilities" ? json(200, { ...inventory, capabilities: [{ id: "skills", label: "Skills", status: "unsupported", reason: "none installed" }], skills: [] }) : json(200, { text: "", max: 2000 }))),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    expect(await screen.findByText(/No skills are available/)).toBeTruthy();
  });

  it("edits memory notes, forgets an episode, and toggles a skill", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push(`${method} ${path}`);
        if (path === "/api/me/memory" && method === "GET") {
          return json(200, {
            user: ["Alice"],
            memory: ["Likes Go"],
            partial: [],
            raw: "- Likes Go",
            editable: true,
            episodes: [{ id: "ep_1", date: "2026-12-06", summary: "Planned release" }],
          });
        }
        if (path === "/api/me/memory" && method === "PUT") {
          return json(200, {
            user: ["Alice"],
            memory: ["Likes Go & Rust"],
            partial: [],
            raw: "- Likes Go & Rust",
            editable: true,
            episodes: [{ id: "ep_1", date: "2026-12-06", summary: "Planned release" }],
          });
        }
        if (path === "/api/me/memory/episodes/ep_1" && method === "DELETE") return json(200, { deleted: true });
        if (path === "/api/capabilities") {
          return json(200, {
            capabilities: [{ id: "skills", label: "Skills", status: "available" }],
            toolsets: [],
            providers: [],
            skills: [{ name: "research", description: "Search", category: "builtin", enabled: true, toggleable: true }],
          });
        }
        if (path === "/api/me/skills/research" && method === "POST") return json(200, { name: "research", enabled: false });
        return json(200, { text: "", max: 2000 });
      }),
    );
    vi.stubGlobal("confirm", () => true);

    const { container } = render(<MemorySkillsPanel />);
    open(container);
    await screen.findByText("Planned release");

    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    fireEvent.change(screen.getByLabelText("Memory notes (Markdown)"), { target: { value: "- Likes Go & Rust" } });
    fireEvent.click(screen.getByRole("button", { name: "Save notes" }));
    await waitFor(() => expect(calls).toContain("PUT /api/me/memory"));

    fireEvent.click(screen.getByRole("button", { name: "Forget Planned release" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/me/memory/episodes/ep_1"));

    fireEvent.click(screen.getByRole("button", { name: "Disable research" }));
    await waitFor(() => expect(calls).toContain("POST /api/me/skills/research"));
  });

  it("names a remembered session by what the API sent: the summary when there is one, else its date and id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/me/memory") {
          return json(200, {
            user: [],
            memory: [],
            partial: [],
            episodes: [
              { id: "ep_empty", date: "2026-12-09", summary: "", status: "pending" },
              { id: "ep_named", date: "2026-12-06", summary: "Planned release", status: "summarized" },
            ],
          });
        }
        if (path === "/api/capabilities") return json(200, inventory);
        return json(200, { text: "", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    expect(await screen.findByText("ep_empty")).toBeTruthy();
    expect(screen.queryByText("(No summary)")).toBeNull();
    expect(screen.getByText("Planned release")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Forget 9 Dec 2026" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Forget Planned release" })).toBeTruthy();
  });

  it("shows short skill actions while keeping the skill name in the accessible name", async () => {
    const long = "research-skill-" + "x".repeat(80);
    vi.stubGlobal(
      "fetch",
      withMemory(async (path: string) => {
        if (path === "/api/capabilities") {
          return json(200, {
            capabilities: [{ id: "skills", label: "Skills", status: "available" }],
            toolsets: [],
            providers: [],
            skills: [{ name: long, description: "Search", category: "builtin", enabled: true, toggleable: true }],
          });
        }
        return json(200, { text: "", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    await screen.findByText(long);
    const button = screen.getByRole("button", { name: `Disable ${long}` });
    expect(button.textContent).toBe("Disable");
    expect(button.hasAttribute("aria-pressed")).toBe(false);
  });

  it("retries only a failed memory read", async () => {
    let fail = true;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        calls.push(path);
        if (path === "/api/me/memory") {
          return fail ? json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } }) : json(200, { user: ["Always use SQLite"], memory: [], partial: [] });
        }
        if (path === "/api/capabilities") return json(200, inventory);
        return json(200, { text: "", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("unavailable");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Always use SQLite");
    expect(calls.filter((p) => p === "/api/me/memory")).toHaveLength(2);
    expect(calls.filter((p) => p === "/api/capabilities")).toHaveLength(1);
    expect(calls.filter((p) => p === "/api/me/personality")).toHaveLength(1);
  });

  it("retries only a failed capabilities read", async () => {
    let fail = true;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        calls.push(path);
        if (path === "/api/capabilities") {
          return fail ? json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } }) : json(200, inventory);
        }
        if (path === "/api/me/memory") return json(200, memory);
        return json(200, { text: "", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("unavailable");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("arxiv");
    expect(calls.filter((p) => p === "/api/capabilities")).toHaveLength(2);
    expect(calls.filter((p) => p === "/api/me/memory")).toHaveLength(1);
    expect(calls.filter((p) => p === "/api/me/personality")).toHaveLength(1);
  });

  it("retries only a failed instructions read", async () => {
    let fail = true;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        calls.push(path);
        if (path === "/api/capabilities") return json(200, inventory);
        if (path === "/api/me/memory") return json(200, memory);
        return fail ? json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } }) : json(200, { text: "Stored instructions", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    await screen.findByRole("alert");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect((screen.getByLabelText("Instructions") as HTMLTextAreaElement).value).toBe("Stored instructions"));
    expect(calls.filter((p) => p === "/api/me/personality")).toHaveLength(2);
    expect(calls.filter((p) => p === "/api/capabilities")).toHaveLength(1);
    expect(calls.filter((p) => p === "/api/me/memory")).toHaveLength(1);
  });

  it("marks skills with missing tools or binaries unavailable and disables enabling them", async () => {
    vi.stubGlobal(
      "fetch",
      withMemory(async (path: string) => {
        if (path === "/api/capabilities") {
          return json(200, {
            capabilities: [{ id: "skills", label: "Skills", status: "available" }],
            toolsets: [],
            providers: [],
            skills: [
              { name: "diagrams", description: "Draw diagrams", category: "builtin", enabled: false, toggleable: true, missing: ["dot"], missingTools: ["exec"] },
              { name: "legacy", description: "Already on", category: "builtin", enabled: true, toggleable: true, missingTools: ["exec"] },
            ],
          });
        }
        return json(200, { text: "", max: 2000 });
      }),
    );
    const { container } = render(<MemorySkillsPanel />);
    open(container);
    await screen.findByText("diagrams");
    expect(screen.getByText(/Unavailable · needs tools: exec · needs binaries: dot/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Enable diagrams" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Disable legacy" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
