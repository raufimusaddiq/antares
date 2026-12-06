// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach } from "vitest";
import { RunView, Transcript } from "./Chat";
import { parseHistory } from "./chatApi";
import { MAX_TOOL_ROWS, describeFolded, describeTool, newRun, parseEvent, reduce, type LiveRun, type RunEvent } from "./runState";

afterEach(cleanup);

// Events as the server sends them, parsed exactly as the browser parses them.
const ev = (name: string, data: object = {}): RunEvent => {
  const e = parseEvent(name, JSON.stringify(data));
  if (!e) throw new Error(`unparsed ${name}`);
  return e;
};
const play = (events: RunEvent[], from: LiveRun = newRun("r1")) => events.reduce(reduce, from);
const started = (id: string, label = "lookup") => ev("tool.started", { toolCallId: id, label });
const ended = (id: string, extra: object = {}) => ev("tool.completed", { toolCallId: id, summary: "", failed: false, durationMs: null, ...extra });
const noop = () => {};

describe("tool activity is truthful (#163)", () => {
  it("start, end with duration, failure, and progress order", () => {
    const s = play([started("a", "Web search"), started("b", "Read page"), ended("a", { durationMs: 1500, summary: "3 results" }), ended("b", { failed: true, durationMs: 80 })]);
    expect(s.tools.map((t) => [t.label, t.state, t.durationMs, t.summary])).toEqual([
      ["Web search", "done", 1500, "3 results"],
      ["Read page", "failed", 80, ""],
    ]);
    expect(describeTool(s.tools[0], s.phase)).toBe("done in 1.5 s");
    expect(describeTool(s.tools[1], s.phase)).toBe("failed in 80 ms");
  });

  it("a start with no id, or an end with no matching start, is untracked and never done", () => {
    const s = play([started(""), ended("ghost", { summary: "x" }), ended("")]);
    expect(s.tools.map((t) => t.state)).toEqual(["untracked", "untracked", "untracked"]);
    for (const t of s.tools) expect(describeTool(t, s.phase)).toMatch(/not tracked/);
  });

  it("a duplicate start untracks the earlier running row instead of hiding it; a finished row keeps its outcome", () => {
    const s = play([started("a"), ended("a"), started("a"), started("a"), ended("a")]);
    expect(s.tools.map((t) => t.state)).toEqual(["done", "untracked", "done"]);
  });

  it("run.resumed clears tools and the thinking stage as well as text, so a replay leaves no stale rows", () => {
    const before = play([ev("run.thinking"), started("a"), ev("assistant.delta", { text: "abc" })]);
    const s = play([ev("run.resumed"), started("a"), ended("a")], before);
    expect(s.text).toBe("");
    expect(s.tools).toHaveLength(1);
    expect(s.tools[0].state).toBe("done");
    expect(s.thinking).toBe(false);
  });

  it("an unknown server event changes nothing", () => {
    expect(parseEvent("tool.progress", "{}")).toBeNull();
    expect(parseEvent("reasoning.available", '{"text":"secret"}')).toBeNull();
  });

  it("thinking is a stage only, cleared by the first answer text", () => {
    const thinking = play([ev("run.thinking", { text: "private" })]);
    expect(thinking.thinking).toBe(true);
    expect(JSON.stringify(thinking)).not.toContain("private");
    expect(play([ev("assistant.delta", { text: "hi" })], thinking).thinking).toBe(false);
  });

  it("a noisy stream stays bounded: finished rows fold into counts, running rows are kept", () => {
    const events: RunEvent[] = [started("keep")];
    for (let i = 0; i < 500; i++) events.push(started(`t${i}`), ended(`t${i}`, { failed: i % 10 === 0 }));
    const s = play(events);
    expect(s.tools.length).toBeLessThanOrEqual(MAX_TOOL_ROWS);
    expect(s.tools[0]).toMatchObject({ id: "keep", state: "running" });
    expect(s.folded.count + s.tools.length).toBe(501);
    expect(s.folded.failed + s.tools.filter((t) => t.state === "failed").length).toBe(50);
  });

  it("folded untracked rows are named as untracked, never counted as finished", () => {
    const events: RunEvent[] = [];
    for (let i = 0; i < MAX_TOOL_ROWS + 5; i++) events.push(i < 5 ? started("") : started(`t${i}`), ...(i < 5 ? [] : [ended(`t${i}`, { failed: i === 7 })]));
    const s = play(events);
    expect(s.folded).toEqual({ count: 5, failed: 0, untracked: 5 });
    expect(describeFolded(s.folded)).toBe("5 earlier calls not tracked");
    expect(describeFolded({ count: 4, failed: 1, untracked: 1 })).toBe("3 earlier calls finished (1 failed); 1 earlier call not tracked");
  });

  it("after the reply ends, a call with no reported end says so; after a cancel it may still be running", () => {
    const open = play([started("a")]);
    expect(describeTool(open.tools[0], "streaming")).toBe("running");
    expect(describeTool(open.tools[0], "completed")).toBe("no end reported");
    expect(describeTool(open.tools[0], "failed")).toBe("no end reported");
    expect(describeTool(open.tools[0], "cancelled")).toMatch(/may still be running/);
  });

  it("parses failure and duration strictly", () => {
    expect(parseEvent("tool.completed", '{"toolCallId":"a","failed":"yes","durationMs":-5}')).toEqual({ type: "tool.completed", id: "a", summary: "", failed: false, durationMs: null });
  });
});

describe("the activity group", () => {
  it("shows the running tool, then Activity, then the answer, open while the reply runs", () => {
    const s = play([started("a", "Web search")]);
    const { container } = render(<RunView run={s} onCancel={noop} onRetry={noop} onReconnect={noop} />);
    expect(screen.getByRole("status").textContent).toBe("Using Web search…");
    const group = container.querySelector("details.activity") as HTMLDetailsElement;
    expect(group.open).toBe(true);
    expect(group.querySelector("summary")!.textContent).toBe("Activity: 1 tool call");
    expect(screen.getByText(/Web search: running/)).toBeTruthy();
  });

  it("names what a tool was asked, and says nothing about a duration the assistant never timed", () => {
    const s = play([ev("tool.started", { toolCallId: "a", label: "web_search", detail: "best ramen" }), ended("a", { durationMs: null })]);
    render(<RunView run={s} onCancel={noop} onRetry={noop} onReconnect={noop} />);
    expect(screen.getByText(/web_search/).closest("li")!.textContent).toBe("web_search “best ramen”: done");
  });

  it("keeps a finished reply's tool activity when the chat is read back from history", () => {
    const page = parseHistory({
      messages: [
        { seq: 0, role: "user", text: "find it" },
        { seq: 1, role: "assistant", text: "here it is", tools: [{ name: "web_search", detail: "best ramen" }, { name: "read_file" }, { detail: "no name" }] },
      ],
    })!;
    const { container } = render(<Transcript turns={page.turns} pending={null} run={null} onCancel={noop} onRetry={noop} onReconnect={noop} onResend={noop} />);
    const group = container.querySelector("details.activity") as HTMLDetailsElement;
    expect(group.open).toBe(false);
    expect(group.querySelector("summary")!.textContent).toBe("Activity: 2 tool calls");
    expect([...group.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["web_search “best ramen”", "read_file"]);
    expect(container.querySelectorAll("details.activity")).toHaveLength(1);
  });

  // The owner saw only "Working…" through long runs: the line now names the step the stream reported.
  it.each([
    ["nothing reported yet", [], "Working…"],
    ["reasoning", [ev("run.thinking")], "Thinking…"],
    ["status note", [ev("run.status", { text: "Compacting conversation…" })], "Compacting conversation…"],
    ["a tool running, by its name", [started("a", "web_search")], "Using web search…"],
    ["the newest of two running tools", [started("a", "web_search"), started("b", "web_extract")], "Using web extract…"],
    ["between steps", [started("a", "web_search"), ended("a")], "Working…"],
    ["writing the answer", [started("a"), ended("a"), ev("assistant.delta", { text: "Hi" })], "Writing…"],
  ])("says what the reply is doing: %s", (_, events, says) => {
    render(<RunView run={play(events as RunEvent[])} onCancel={noop} onRetry={noop} onReconnect={noop} />);
    expect(screen.getByRole("status").textContent).toBe(says);
  });

  it("shows how long the current step has run, from 5 s, restarting when the step changes; none once the reply ends", () => {
    vi.useFakeTimers();
    try {
      const view = (r: LiveRun) => <RunView run={r} onCancel={noop} onRetry={noop} onReconnect={noop} />;
      const searching = play([started("a", "web_search")]);
      const { container, rerender } = render(view(searching));
      const clock = () => container.querySelector(".run-status .elapsed")?.textContent ?? null;
      act(() => vi.advanceTimersByTime(4000));
      expect(clock()).toBeNull();
      act(() => vi.advanceTimersByTime(61_000));
      expect(clock()).toBe("1:05");
      rerender(view(play([ended("a")], searching)));
      expect(clock()).toBeNull();
      rerender(view(play([ended("a"), ev("run.completed", { status: "COMPLETED", output: "x" })], searching)));
      expect(container.querySelector(".run-status")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("folds after the reply ends and opens again on request, with failures counted", () => {
    const s = play([started("a"), ended("a", { failed: true }), ev("run.completed", { status: "COMPLETED", output: "answer" })]);
    const { container } = render(<RunView run={s} onCancel={noop} onRetry={noop} onReconnect={noop} />);
    const group = container.querySelector("details.activity") as HTMLDetailsElement;
    expect(group.open).toBe(false);
    expect(group.querySelector("summary")!.textContent).toBe("Activity: 1 tool call, 1 failed");
    // Folded, not removed: the rows are still there for the reader who opens it, and the answer follows.
    expect(group.querySelector('li[data-tool="failed"]')).toBeTruthy();
    expect(group.hasAttribute("open")).toBe(false);
    expect(screen.getByText("answer")).toBeTruthy();
  });
});
