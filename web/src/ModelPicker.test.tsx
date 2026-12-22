// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describePrice, parseModels } from "./chatApi";
import { ModelPicker } from "./ModelPicker";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const model = (id: string, o: Record<string, unknown> = {}) => ({ id, available: true, hidden: false, reasoning: null, reasoningEfforts: [], modalities: null, contextWindow: null, price: null, ...o });

const catalog = {
  source: "literouter",
  fetchedAt: "t",
  default: { provider: "custom", model: "m-plain" },
  unsupported: { serviceTier: "The model catalogue does not publish a service tier, so none can be selected" },
  providers: [
    {
      slug: "custom", name: "Custom", available: true,
      models: [
        model("m-reason", { reasoning: true, reasoningEfforts: ["low", "high"], modalities: { input: ["text", "image"], output: ["text"] }, contextWindow: 1000000, price: { source: "literouter", currency: "IDR", unit: "micro_idr_per_1m_tokens", free: false, input: 2750000000, output: 5500000000, cacheRead: null } }),
        model("m-plain", { reasoning: false, deprecated: true }),
        model("m-quiet", { reasoning: true }),
      ],
    },
    { slug: "beta", name: "Beta", available: false, reason: "paste KEY", models: [model("b1", { available: false })] },
  ],
};

describe("parseModels", () => {
  it("keeps unpublished values null and unavailable models unavailable", () => {
    const c = parseModels(catalog)!;
    expect(c.providers[1].models[0]).toMatchObject({ available: false, reasoning: null, modalities: null, contextWindow: null, price: null });
    expect(c.providers[0].models[0].price).toMatchObject({ currency: "IDR", input: 2750000000, cacheRead: null });
    expect(c.unsupported.serviceTier).toContain("service tier");
  });
  it("rejects what is not a catalog", () => {
    expect(parseModels({})).toBeNull();
    expect(parseModels(null)).toBeNull();
  });
  it("prints a price with its provenance and a missing number as unknown, never 0", () => {
    const c = parseModels(catalog)!;
    expect(describePrice(c.providers[0].models[0].price)).toBe("Price: in Rp 2.750, out Rp 5.500, cached in unknown per 1M tokens");
    expect(describePrice(null)).toBe("Price: unknown");
  });
});

function respond(map: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${path.split("?")[0]}`;
    const body = key in map ? map[key] : null;
    return new Response(JSON.stringify(body), { status: body === null ? 404 : 200, headers: { "Content-Type": "application/json" } });
  }));
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ModelPicker", () => {
  it("disables a model the assistant reports unavailable, and shows controls only where supported", async () => {
    respond({ "GET /api/models": catalog, "GET /api/chats/c1": { id: "c1", model: { provider: "custom", model: "m-plain" } } });
    const el = document.createElement("div");
    document.body.append(el);
    await act(async () => createRoot(el).render(<ModelPicker chatId="c1" disabled={false} />));
    await act(async () => { el.querySelector("details")!.open = true; await new Promise((r) => setTimeout(r)); });
    const radios = [...el.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(radios.map((r) => [r.disabled, r.checked])).toEqual([[false, false], [false, true], [false, false], [true, false]]);
    expect(el.textContent).toContain("Context window: unknown"); // never inferred
    expect(el.textContent).toContain("Context window: 1.000.000 tokens");
    expect(el.textContent).toContain("Input: text, image");
    expect(el.textContent!.split("Being retired: still works for now")).toHaveLength(2); // only the model marked so
    expect(el.querySelector("select")).toBeNull(); // m-plain publishes no reasoning levels
    expect(el.textContent).toContain("Service tier: not offered"); // with the reason, never a toggle
    expect(el.textContent).toContain("The model catalogue does not publish a service tier");
    expect(el.textContent).not.toMatch(/usage|quota|% used/i); // the shared account figure is admin-only (#146)
  });
});

// ---- races: responses arrive in a different order than the requests were made ----------

import { fireEvent, render, screen, waitFor } from "@testing-library/react";

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  resolve: (status: number, body: unknown) => void;
}

/** Every request waits until the test answers it, so the test decides the order of the responses. */
function deferred() {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) =>
    new Promise<Response>((res) => {
      calls.push({
        method: init?.method ?? "GET",
        path: path.split("?")[0],
        body: init?.body ? JSON.parse(String(init.body)) : null,
        resolve: (status, body) => res(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
      });
    }),
  ));
  const find = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);
  return { calls, find };
}

/** The read is queued behind the chat's pending writes, so it appears asynchronously: wait for it, then answer. */
async function answerGet(d: ReturnType<typeof deferred>, path: string, n: number, body: unknown) {
  await waitFor(() => expect(d.find("GET", path).length).toBeGreaterThan(n));
  await act(async () => d.find("GET", path)[n].resolve(200, body));
}

const chatOf = (id: string, model: unknown) => ({ id, model });
const mA = { provider: "custom", model: "m-reason" };
const mB = { provider: "custom", model: "m-plain" };

async function open(d: ReturnType<typeof deferred>) {
  const details = document.querySelector("details")!;
  details.open = true; // jsdom fires the toggle event itself, once
  await waitFor(() => expect(d.find("GET", "/api/models").length).toBeGreaterThan(0));
  await act(async () => d.find("GET", "/api/models").at(-1)!.resolve(200, catalog));
}

const checkedModel = () => [...document.querySelectorAll<HTMLInputElement>("input[type=radio]")].filter((r) => r.checked).map((r) => r.parentElement!.textContent!.trim());

describe("ModelPicker races", () => {
  
  it("a save started in chat A that resolves after switching to chat B does not change B", async () => {
    const d = deferred();
    const { rerender } = render(<ModelPicker chatId="A" disabled={false} />);
    await waitFor(() => expect(d.find("GET", "/api/chats/A")).toHaveLength(1));
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await open(d);

    fireEvent.click(screen.getByLabelText("m-reason"));
    await waitFor(() => expect(d.find("PUT", "/api/chats/A/model")).toHaveLength(1)); // A's save is in flight

    rerender(<ModelPicker chatId="B" disabled={false} />); // the same instance, as when the parent does not key it
    await waitFor(() => expect(d.find("GET", "/api/chats/B")).toHaveLength(1));
    await answerGet(d, "/api/chats/B", 0, chatOf("B", mB));
    expect(checkedModel()).toEqual(["m-plain"]);

    await act(async () => d.find("PUT", "/api/chats/A/model")[0].resolve(200, { chatId: "A", model: mA })); // A's answer arrives late
    expect(checkedModel()).toEqual(["m-plain"]); // B still shows B's own choice

    // B is not overwritten by A's choice: changing B sends B's provider/model to B
    await waitFor(() => expect(screen.queryByLabelText(/Priority/)).toBeNull()); // no service tier is ever offered
    fireEvent.click(screen.getByText("Use the default model"));
    await waitFor(() => expect(d.find("PUT", "/api/chats/B/model")).toHaveLength(1));
    expect(d.find("PUT", "/api/chats/B/model")[0].body).toEqual({ reset: true });
    expect(d.find("PUT", "/api/chats/A/model")).toHaveLength(1); // nothing was ever sent to A again
  });

  it("A's late save is not what B's effort change builds on", async () => {
    const d = deferred();
    const { rerender } = render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await open(d);
    fireEvent.click(screen.getByLabelText("m-reason"));
    await waitFor(() => expect(d.find("PUT", "/api/chats/A/model")).toHaveLength(1));
    rerender(<ModelPicker chatId="B" disabled={false} />);
    await waitFor(() => expect(d.find("GET", "/api/chats/B")).toHaveLength(1));
    await answerGet(d, "/api/chats/B", 0, chatOf("B", { ...mA, reasoningEffort: "low" }));
    await act(async () => d.find("PUT", "/api/chats/A/model")[0].resolve(200, { chatId: "A", model: { ...mA, reasoningEffort: "high", serviceTier: "priority" } }));
    fireEvent.change(await screen.findByLabelText(/Reasoning effort/), { target: { value: "high" } });
    await waitFor(() => expect(d.find("PUT", "/api/chats/B/model")).toHaveLength(1));
    // B keeps its own state (no priority tier from A) and only the effort differs
    expect(d.find("PUT", "/api/chats/B/model")[0].body).toEqual({ model: "m-reason", reasoningEffort: "high" });
  });

  it("overlapping saves go out in order and only the newest response is applied", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await open(d);

    fireEvent.click(screen.getByLabelText("m-reason"));
    await waitFor(() => expect(d.find("PUT", "/api/chats/A/model")).toHaveLength(1));
    fireEvent.click(screen.getByLabelText("m-plain")); // second change while the first is still in flight
    await new Promise((r) => setTimeout(r, 20));
    expect(d.find("PUT", "/api/chats/A/model")).toHaveLength(1); // the second waits for the first: no overlap on the wire
    expect(d.find("PUT", "/api/chats/A/model")[0].body).toMatchObject({ model: "m-reason" });

    await act(async () => d.find("PUT", "/api/chats/A/model")[0].resolve(200, { chatId: "A", model: mA }));
    expect(checkedModel()).toEqual([]); // the older answer is not shown as the final state
    await waitFor(() => expect(d.find("PUT", "/api/chats/A/model")).toHaveLength(2));
    expect(d.find("PUT", "/api/chats/A/model")[1].body).toMatchObject({ model: "m-plain" });
    await act(async () => d.find("PUT", "/api/chats/A/model")[1].resolve(200, { chatId: "A", model: mB }));
    expect(checkedModel()).toEqual(["m-plain"]);
  });

  it("a failed newest save shows what the server holds, not the failed choice", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", mA));
    await open(d);
    fireEvent.click(screen.getByLabelText("m-plain"));
    await waitFor(() => expect(d.find("PUT", "/api/chats/A/model")).toHaveLength(1));
    await act(async () => d.find("PUT", "/api/chats/A/model")[0].resolve(422, { error: { code: "MODEL_UNAVAILABLE" } }));
    await waitFor(() => expect(d.find("GET", "/api/chats/A")).toHaveLength(2)); // re-read
    await answerGet(d, "/api/chats/A", 1, chatOf("A", mA));
    expect(checkedModel()).toEqual(["m-reason"]);
    expect(screen.getByRole("alert").textContent).toContain("not available");
  });
});

describe("ModelPicker settings", () => {
  
  it("offers only the published effort levels, and says so when a reasoning model publishes none", async () => {
    const d = deferred();
    const { rerender } = render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", mA));
    await open(d);
    const select = (await screen.findByLabelText(/Reasoning effort/)) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["", "low", "high"]);
    rerender(<ModelPicker chatId="B" disabled={false} />);
    await answerGet(d, "/api/chats/B", 0, chatOf("B", { provider: "custom", model: "m-quiet" }));
    await waitFor(() => expect(screen.queryByLabelText(/Reasoning effort/)).toBeNull());
    expect(document.body.textContent).toContain("does not publish its levels");
  });

  it("hides a model for this account only through the visibility endpoint, and a hidden model can be shown again", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await open(d);
    fireEvent.click(screen.getByLabelText("Hide m-reason"));
    await waitFor(() => expect(d.find("PUT", "/api/me/model-visibility")).toHaveLength(1));
    expect(d.find("PUT", "/api/me/model-visibility")[0].body).toEqual({ hidden: ["m-reason"] });
    await act(async () => d.find("PUT", "/api/me/model-visibility")[0].resolve(200, { hidden: ["m-reason"] }));
    expect(screen.queryByLabelText("m-reason")).toBeNull();
    fireEvent.click(screen.getByLabelText("Show hidden models"));
    fireEvent.click(await screen.findByLabelText("Show m-reason"));
    await waitFor(() => expect(d.find("PUT", "/api/me/model-visibility")).toHaveLength(2));
    expect(d.find("PUT", "/api/me/model-visibility")[1].body).toEqual({ hidden: [] });
  });

  it("two quick hides keep both, whatever order the answers arrive in", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await open(d);
    fireEvent.click(screen.getByLabelText("Hide m-reason"));
    fireEvent.click(screen.getByLabelText("Hide m-plain")); // before the first answer
    expect(screen.queryByLabelText("m-reason")).toBeNull(); // both are gone at once
    expect(screen.queryByLabelText("m-plain")).toBeNull();
    await waitFor(() => expect(d.find("PUT", "/api/me/model-visibility")).toHaveLength(1));
    expect(d.find("PUT", "/api/me/model-visibility")).toHaveLength(1); // one write at a time
    await act(async () => d.find("PUT", "/api/me/model-visibility")[0].resolve(200, { hidden: ["m-plain", "m-reason"] }));
    await waitFor(() => expect(d.find("PUT", "/api/me/model-visibility")).toHaveLength(2));
    for (const c of d.find("PUT", "/api/me/model-visibility")) expect([...(c.body!.hidden as string[])].sort()).toEqual(["m-plain", "m-reason"]); // no write drops A
    await act(async () => d.find("PUT", "/api/me/model-visibility")[1].resolve(200, { hidden: ["m-plain", "m-reason"] }));
    expect(screen.queryByLabelText("m-reason")).toBeNull();
    expect(screen.queryByLabelText("m-plain")).toBeNull();
  });

  it("a failed hide shows what the server holds and says so", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await open(d);
    fireEvent.click(screen.getByLabelText("Hide m-reason"));
    await waitFor(() => expect(d.find("PUT", "/api/me/model-visibility")).toHaveLength(1));
    await act(async () => d.find("PUT", "/api/me/model-visibility")[0].resolve(500, { error: { code: "INTERNAL" } }));
    await waitFor(() => expect(d.find("GET", "/api/me/model-visibility")).toHaveLength(1));
    await act(async () => d.find("GET", "/api/me/model-visibility")[0].resolve(200, { hidden: [] }));
    expect(screen.getByLabelText("m-reason")).toBeTruthy(); // back, because the server still shows it
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("never renders a hidden id the catalogue does not list as a model", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await open(d);
    fireEvent.click(screen.getByLabelText("Hide m-reason"));
    await waitFor(() => expect(d.find("PUT", "/api/me/model-visibility")).toHaveLength(1));
    await act(async () => d.find("PUT", "/api/me/model-visibility")[0].resolve(200, { hidden: ["m-reason", "ghost-model"] }));
    expect(screen.queryByText("ghost-model")).toBeNull();
    fireEvent.click(screen.getByLabelText("Show hidden models"));
    expect(screen.queryByText("ghost-model")).toBeNull();
    expect(screen.queryByLabelText("ghost-model")).toBeNull();
  });

  it("names a catalogue outage instead of showing another list", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    const details = document.querySelector("details")!;
    details.open = true; // jsdom fires the toggle event itself, once
    await waitFor(() => expect(d.find("GET", "/api/models").length).toBeGreaterThan(0));
    await act(async () => d.find("GET", "/api/models")[0].resolve(503, { error: { code: "CATALOGUE_UNAVAILABLE" } }));
    expect(screen.getByRole("alert").textContent).toContain("model list could not be read");
    expect(screen.queryByRole("radio")).toBeNull();
  });
});

// ---- A -> B -> A with writes still queued -------------------------------------------------

/** A fake server: a PUT takes effect when it ARRIVES (is sent), a read reports the state when it is answered. */
function serverFake(initial: Record<string, unknown>) {
  const server: Record<string, unknown> = { ...initial };
  const arrivals: { chat: string; model: string }[] = [];
  const pending: { method: string; chat: string; answer: () => void }[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) =>
    new Promise<Response>((res) => {
      const reply = (status: number, body: unknown) => res(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
      const method = init?.method ?? "GET";
      const url = path.split("?")[0];
      if (url === "/api/models") return pending.push({ method, chat: "", answer: () => reply(200, catalog) });
      const chat = url.split("/")[3];
      if (method === "PUT") {
        const b = JSON.parse(String(init!.body));
        server[chat] = b.reset ? null : { provider: "custom", model: b.model, reasoningEffort: b.reasoningEffort, serviceTier: b.serviceTier };
        arrivals.push({ chat, model: b.reset ? "(default)" : b.model });
        return pending.push({ method, chat, answer: () => reply(200, { chatId: chat, model: server[chat] }) });
      }
      pending.push({ method, chat, answer: () => reply(200, chatOf(chat, server[chat])) });
    }),
  ));
  const next = async (method: string, chat: string) => {
    await waitFor(() => expect(pending.some((p) => p.method === method && p.chat === chat)).toBe(true));
    const i = pending.findIndex((p) => p.method === method && p.chat === chat);
    const [p] = pending.splice(i, 1);
    await act(async () => p.answer());
  };
  return { server, arrivals, pending, next };
}

describe("ModelPicker keeps one chat's writes ordered across chat switches", () => {
  
  it("A1,A2 queued, switch to B, back to A, A3: the stale A2 never overwrites the server", async () => {
    const f = serverFake({ A: null, B: mB });
    const { rerender } = render(<ModelPicker chatId="A" disabled={false} />);
    await f.next("GET", "A");
    const details = document.querySelector("details")!;
    details.open = true; // jsdom fires the toggle event itself, once
    await f.next("GET", ""); // /api/models

    fireEvent.click(screen.getByLabelText("m-reason")); // A1: sent, answer withheld
    await waitFor(() => expect(f.arrivals).toEqual([{ chat: "A", model: "m-reason" }]));
    fireEvent.click(screen.getByLabelText("m-plain")); // A2: queued behind A1, not sent yet

    rerender(<ModelPicker chatId="B" disabled={false} />);
    await f.next("GET", "B");
    rerender(<ModelPicker chatId="A" disabled={false} />); // back to A while A1 is still pending
    fireEvent.click(screen.getByLabelText("m-reason")); // A3

    await f.next("PUT", "A"); // A1 answered: only now may the queue move on (A2 is skipped, A3 supersedes it)
    await f.next("GET", "A"); // the read made on returning to A waited behind the writes; A3 changed things since, so it is dropped
    await f.next("PUT", "A"); // A3 answered
    await new Promise((r) => setTimeout(r, 30));

    // The SERVER's final choice for A is A3, and A2 (superseded while queued) was never sent after it.
    expect(f.server.A).toMatchObject({ provider: "custom", model: "m-reason" });
    expect(f.arrivals.at(-1)).toEqual({ chat: "A", model: "m-reason" });
    expect(f.arrivals.filter((a) => a.chat === "A" && a.model === "m-plain")).toEqual([]);
    expect(f.server.B).toEqual(mB); // B untouched
    expect(f.arrivals.filter((a) => a.chat === "B")).toEqual([]);
    expect(checkedModel()).toEqual(["m-reason"]);
  });
});

// ---- #145: the picker is reliable on demand -----------------------------------------------

describe("ModelPicker on demand (#145)", () => {
  
  // jsdom fires the toggle event itself (a second, manual one would be a second request); let it run before the next step.
  const toggle = async (open: boolean) => {
    document.querySelector("details")!.open = open;
    await act(async () => new Promise((r) => setTimeout(r)));
  };
  const answerModels = async (d: ReturnType<typeof deferred>, n: number, status: number, body: unknown) => {
    await waitFor(() => expect(d.find("GET", "/api/models").length).toBeGreaterThan(n));
    await act(async () => d.find("GET", "/api/models")[n].resolve(status, body));
  };

  it("a failed read offers Retry, and Retry loads the catalogue without closing the panel", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await answerModels(d, 0, 503, { error: { code: "BACKEND_UNAVAILABLE" } });
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await answerModels(d, 1, 200, catalog);
    expect(screen.getAllByRole("radio").length).toBeGreaterThan(0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("a failed refresh keeps the list already on screen and says it may be out of date", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await answerModels(d, 0, 200, catalog);
    await toggle(false);
    await toggle(true);
    await answerModels(d, 1, 503, { error: { code: "BACKEND_UNAVAILABLE" } });
    expect(screen.getAllByRole("radio").length).toBeGreaterThan(0); // the earlier list is still choosable
    expect(screen.getByRole("alert").textContent).toMatch(/may be out of date/i);
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("an older answer that arrives last never replaces a newer one", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await toggle(false);
    await toggle(true);
    await waitFor(() => expect(d.find("GET", "/api/models")).toHaveLength(2));
    const newer = { ...catalog, providers: [{ ...catalog.providers[0], models: [model("m-new")] }] };
    await act(async () => d.find("GET", "/api/models")[1].resolve(200, newer));
    await act(async () => d.find("GET", "/api/models")[0].resolve(200, catalog)); // the first request, answered last
    expect(screen.getByLabelText("m-new")).toBeTruthy();
    expect(screen.queryByLabelText("m-reason")).toBeNull();
  });

  it("an unreadable chat setting is stated and can be retried, not shown as a bare 'Model'", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await waitFor(() => expect(d.find("GET", "/api/chats/A")).toHaveLength(1));
    await act(async () => d.find("GET", "/api/chats/A")[0].resolve(500, { error: { code: "INTERNAL" } }));
    expect(screen.getByRole("alert").textContent).toMatch(/this chat's model could not be read/i);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await answerGet(d, "/api/chats/A", 1, chatOf("A", mA));
    await waitFor(() => expect(document.querySelector("summary")!.textContent).toBe("Model: m-reason"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("states an empty catalogue instead of showing nothing", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await answerModels(d, 0, 200, { ...catalog, providers: [] });
    expect(document.body.textContent).toMatch(/lists no models/i);
  });

  it("says when the model list is stale and when it was last read", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await answerModels(d, 0, 200, { ...catalog, fetchedAt: "2026-10-25T10:00:00Z", stale: true });
    expect(document.body.textContent).toMatch(/could not be refreshed/i);
    expect(document.body.textContent).toContain("2026-10-25T10:00:00Z");
  });

  it("omits empty provider groups and says when the search matches no model", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await answerModels(d, 0, 200, catalog);
    fireEvent.change(screen.getByLabelText(/Search models/), { target: { value: "zzz" } });
    expect(document.querySelectorAll("fieldset")).toHaveLength(0);
    expect(document.body.textContent).toContain("No models match your search.");
    expect(document.body.textContent).not.toContain("lists no models");
  });

  it("distinguishes hidden matches and shows them only when asked", async () => {
    const hiddenCatalog = { ...catalog, providers: catalog.providers.map((p) => ({ ...p, models: p.models.map((m) => ({ ...m, hidden: m.id === "m-reason" })) })) };
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await answerModels(d, 0, 200, hiddenCatalog);
    fireEvent.change(screen.getByLabelText(/Search models/), { target: { value: "m-reason" } });
    expect(document.querySelectorAll("fieldset")).toHaveLength(0);
    expect(document.body.textContent).toContain("No visible models match your search. Check Show hidden models to include hidden models.");
    fireEvent.click(screen.getByLabelText("Show hidden models"));
    expect(screen.getByLabelText("m-reason")).toBeTruthy();
    expect(document.querySelectorAll("fieldset")).toHaveLength(1);
  });

  it("says all models are hidden and keeps only empty groups that explain unavailability", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await toggle(true);
    await answerModels(d, 0, 200, {
      ...catalog,
      providers: [
        { ...catalog.providers[0], models: catalog.providers[0].models.map((m) => ({ ...m, hidden: true })) },
        { slug: "empty", name: "Empty", available: true, reason: "", models: [] },
        { slug: "off", name: "Off", available: false, reason: "Paste a key", models: [] },
      ],
    });
    expect(document.body.textContent).toContain("All models are hidden. Check Show hidden models to see them.");
    expect([...document.querySelectorAll("fieldset legend")].map((el) => el.textContent)).toEqual(["Off (unavailable)"]);
  });
});

describe("the model chip beside the composer (#164)", () => {
  const summary = () => document.querySelector("summary")!.textContent;

  it("names the saved model and its effort", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", { ...mA, reasoningEffort: "high" }));
    await waitFor(() => expect(summary()).toBe("Model: m-reason · high effort"));
    expect(document.querySelector("summary .model-prefix")?.textContent).toBe("Model: ");
  });

  it("calls no saved choice the default, shows the short label on the chip and names it inside once the catalogue is read", async () => {
    const d = deferred();
    render(<ModelPicker chatId="A" disabled={false} />);
    await answerGet(d, "/api/chats/A", 0, chatOf("A", null));
    await waitFor(() => expect(summary()).toBe("Model: Default"));
    await open(d);
    expect(document.querySelector(".model-default-short")?.textContent).toBe("Default");
    expect(document.querySelector(".model-default-full")?.textContent).toBe("Default (m-plain)");
    expect(document.querySelector(".model-current")?.textContent).toContain("Default (m-plain)");
  });
});
