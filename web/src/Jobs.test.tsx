// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { JobsPanel, when } from "./Jobs";


const open = (c: HTMLElement) => {
  const d = c.querySelector("details")!;
  d.open = true;
  fireEvent(d, new Event("toggle"));
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const job = { id: "0123456789ab", name: "Morning digest", prompt: "news", schedule: "0 9 * * *", state: "scheduled", paused: false, nextRunAt: null, lastRunAt: null, lastStatus: null };

// #105: the panel reads the account's own tasks only while open, says plainly when the assistant has none, and
// explains a refused schedule in words.
describe("scheduled tasks", () => {
  it("fetches nothing until opened, then lists and acts on the caller's tasks", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path === "/api/jobs" && (init?.method ?? "GET") === "GET") return json(200, { jobs: [job], max: 10 });
        return json(200, { ...job, paused: true });
      }),
    );
    const { container } = render(<JobsPanel />);
    expect(calls).toEqual([]);
    open(container);
    await screen.findByText("Morning digest");
    fireEvent.click(screen.getByRole("button", { name: "Pause Morning digest" }));
    await waitFor(() => expect(calls).toContain("POST /api/jobs/0123456789ab/pause"));
  });

  it("says when the assistant has no scheduled tasks", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(501, { error: { code: "CAPABILITY_UNAVAILABLE", message: "x" } })));
    const { container } = render(<JobsPanel />);
    open(container);
    expect((await screen.findByRole("alert")).textContent).toBe("Scheduled tasks are not available on this assistant.");
    expect(screen.queryByRole("button", { name: "Add task" })).toBeNull();
  });

  it("explains a schedule that runs too often", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_p: string, init?: RequestInit) => ((init?.method ?? "GET") === "GET" ? json(200, { jobs: [], max: 10 }) : json(400, { error: { code: "SCHEDULE_TOO_FREQUENT", message: "x" } }))),
    );
    const { container } = render(<JobsPanel />);
    open(container);
    await screen.findByText("No scheduled tasks.");
    expect(screen.getByLabelText("Name").getAttribute("placeholder")).toBeTruthy(); // an example, like Schedule's
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Ping" } });
    fireEvent.change(screen.getByLabelText("Schedule"), { target: { value: "every 5m" } });
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "ping" } });
    fireEvent.click(screen.getByRole("button", { name: "Add task" }));
    expect((await screen.findByRole("alert")).textContent).toContain("at most once an hour");
  });

  it("loads and renders job run history when History is clicked", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/jobs") return json(200, { jobs: [job], max: 10 });
        if (path === "/api/jobs/0123456789ab/runs") {
          return json(200, { runs: [{ id: "r1", startedAt: "2026-12-06T09:00:00Z", finishedAt: "2026-12-06T09:00:05Z", status: "success", result: "Digest ready" }] });
        }
        return json(404, { error: { code: "NOT_FOUND", message: "x" } });
      }),
    );
    const { container } = render(<JobsPanel />);
    open(container);
    await screen.findByText("Morning digest");
    fireEvent.click(screen.getByRole("button", { name: "History of Morning digest" }));
    await screen.findByText("Digest ready");
  });

  it("shows a failed history read as an alert with its own retry, not an empty history", async () => {
    let runs = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/jobs") return json(200, { jobs: [job], max: 10 });
        if (path === "/api/jobs/0123456789ab/runs") {
          runs += 1;
          if (runs === 1) return json(503, { error: { code: "BACKEND_UNAVAILABLE", message: "x" } });
          return json(200, { runs: [{ id: "r1", startedAt: "2026-12-06T09:00:00Z", finishedAt: "2026-12-06T09:00:05Z", status: "success", result: "Digest ready" }] });
        }
        return json(404, { error: { code: "NOT_FOUND", message: "x" } });
      }),
    );
    const { container } = render(<JobsPanel />);
    open(container);
    await screen.findByText("Morning digest");
    fireEvent.click(screen.getByRole("button", { name: "History of Morning digest" }));
    expect((await screen.findByRole("alert")).textContent).toContain("unavailable");
    expect(screen.queryByText("No runs recorded yet.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Digest ready");
    expect(runs).toBe(2);
  });

  it("keeps each job's history loading state and short wrapped actions with object-specific names", async () => {
    const other = { ...job, id: "abcdef012345", name: "Evening digest" };
    let releaseFirst!: (r: Response) => void;
    let releaseSecond!: (r: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/jobs") return json(200, { jobs: [job, other], max: 10 });
        if (path === "/api/jobs/0123456789ab/runs") return new Promise<Response>((r) => (releaseFirst = r));
        if (path === "/api/jobs/abcdef012345/runs") return new Promise<Response>((r) => (releaseSecond = r));
        return json(404, { error: { code: "NOT_FOUND", message: "x" } });
      }),
    );
    const { container } = render(<JobsPanel />);
    open(container);
    await screen.findByText("Morning digest");
    fireEvent.click(screen.getByRole("button", { name: "History of Morning digest" }));
    await waitFor(() => expect(releaseFirst).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "History of Evening digest" }));
    await waitFor(() => expect(releaseSecond).toBeDefined());
    releaseFirst(json(200, { runs: [] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getAllByText("Loading history…")).toHaveLength(1);
    releaseSecond(json(200, { runs: [] }));
    await screen.findByText("No runs recorded yet.");
  });

  it("names long job actions accessibly while keeping short visible verbs", async () => {
    const long = "A".repeat(100);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path === "/api/jobs") return json(200, { jobs: [{ ...job, name: long }], max: 10 });
        return json(200, {});
      }),
    );
    const { container } = render(<JobsPanel />);
    open(container);
    await screen.findByText(long);
    expect(screen.getByRole("button", { name: `Pause ${long}` }).textContent).toBe("Pause");
    expect(screen.getByRole("button", { name: `Run ${long} now` }).textContent).toBe("Run now");
    expect(screen.getByRole("button", { name: `History of ${long}` }).textContent).toBe("History");
    expect(screen.getByRole("button", { name: `Delete ${long}` }).textContent).toBe("Delete");
  });
});

it("shows times in UTC, as the panel says", () => {
  expect(when("2026-10-27T02:30:00+07:00")).toBe("26 Oct 2026, 19:30 UTC");
  expect(when(null)).toBe("—");
  expect(when("not a time")).toBe("—");
});
