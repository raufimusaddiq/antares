// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RuntimeUpdateCard, useRuntimeStatus } from "./AdminRuntime";
import { parseRuntimeStatus, parseRuntimeUpdateResult, type RuntimeStatus } from "./adminRuntimeApi";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const okStatus = (over: Partial<RuntimeStatus> = {}): RuntimeStatus => ({
  state: "OK",
  pullTarget: "ghcr.io/example/runtime:latest",
  activeImage: "ghcr.io/example/runtime@sha256:0123456789abcdef0123456789abcdef",
  imageId: "sha256:111122223333444455556666",
  digest: "ghcr.io/example/runtime@sha256:0123456789abcdef0123456789abcdef",
  createdAt: "2026-12-07T10:00:00Z",
  latestDigest: "sha256:0123456789abcdef0123456789abcdef",
  latestCheckedAt: "2026-12-07T10:05:00Z",
  updateAvailable: false,
  containers: { total: 4, running: 4, upToDate: 4, outdated: 0 },
  tenants: { ready: 4, configuring: 0, failed: 0, unprovisioned: 1 },
  ...over,
});

describe("Assistant runtime parsers", () => {
  it("parses valid status and update responses and rejects malformed payloads", () => {
    expect(parseRuntimeStatus(okStatus())).not.toBeNull();
    expect(parseRuntimeStatus({ state: "OK", tenants: { ready: 1, configuring: 0, failed: 0, unprovisioned: 0 } })).toBeNull();
    expect(parseRuntimeStatus({ state: "UNKNOWN", tenants: { ready: 0, configuring: 0, failed: 0, unprovisioned: 0 } })).toBeNull();
    expect(
      parseRuntimeUpdateResult({
        pullTarget: "ghcr.io/example/runtime:latest",
        activeImage: "ghcr.io/example/runtime@sha256:abc",
        imageId: "sha256:999",
        digest: "ghcr.io/example/runtime@sha256:abc",
        createdAt: "2026-12-07T12:00:00Z",
        updated: true,
        reverifying: 3,
      })
    )?.toMatchObject({ updated: true, reverifying: 3 });
    expect(parseRuntimeUpdateResult({ updated: "yes", reverifying: 1 })).toBeNull();
    expect(
      parseRuntimeStatus(
        okStatus({
          lastUpdate: { at: "2026-12-07T12:00:00Z", outcome: "failed", reason: "check_failed" },
        })
      )?.lastUpdate
    ).toMatchObject({ outcome: "failed", reason: "check_failed" });
    expect(parseRuntimeStatus({ ...okStatus(), lastUpdate: { at: "x", outcome: "nope", reason: "x" } })).toBeNull();
    expect(parseRuntimeStatus(okStatus({ updateAvailable: true }))?.updateAvailable).toBe(true);
    expect(parseRuntimeStatus({ ...okStatus(), updateAvailable: "yes" })).toBeNull();
    const legacy = parseRuntimeStatus({
      state: "OK",
      pullTarget: "ghcr.io/example/runtime:latest",
      activeImage: "ghcr.io/example/runtime@sha256:0123456789abcdef0123456789abcdef",
      imageId: "sha256:111122223333444455556666",
      digest: "ghcr.io/example/runtime@sha256:0123456789abcdef0123456789abcdef",
      createdAt: "2026-12-07T10:00:00Z",
      containers: { total: 4, running: 4, upToDate: 4, outdated: 0 },
      tenants: { ready: 4, configuring: 0, failed: 0, unprovisioned: 1 },
    });
    expect(legacy?.updateAvailable).toBeNull();
    expect(legacy?.latestDigest).toBe("");
  });
});

describe("RuntimeUpdateCard", () => {
  it("renders status, triggers update, and shows rollout notice", async () => {
    const trigger = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        pullTarget: "ghcr.io/example/runtime:latest",
        activeImage: "ghcr.io/example/runtime@sha256:newdigest",
        imageId: "sha256:99998888777766665555",
        digest: "ghcr.io/example/runtime@sha256:newdigest",
        createdAt: "2026-12-07T12:00:00Z",
        updated: true,
        reverifying: 4,
      },
    });
    const onRefresh = vi.fn();
    render(<RuntimeUpdateCard status={okStatus()} onRefresh={onRefresh} trigger={trigger} />);

    expect(screen.getByText("Up to date")).toBeTruthy();
    expect(screen.getByText("4/4")).toBeTruthy();

    const btn = screen.getByRole("button", { name: "Update all containers" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);

    await waitFor(() => expect(trigger).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("4 accounts are recreating containers");
    expect(onRefresh).toHaveBeenCalled();
  });

  it("disables update button when provisioner is unsupported or unavailable and shows error on failure", async () => {
    const { rerender } = render(<RuntimeUpdateCard status={okStatus({ state: "UNSUPPORTED", containers: null })} onRefresh={() => {}} />);
    expect((screen.getByRole("button", { name: "Update all containers" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Provisioner outdated")).toBeTruthy();

    const onRefreshFail = vi.fn();
    const triggerFail = vi.fn().mockResolvedValue({ ok: false, code: "PROVISIONER_FAILED", status: 502 });
    rerender(<RuntimeUpdateCard status={okStatus()} onRefresh={onRefreshFail} trigger={triggerFail} />);
    fireEvent.click(screen.getByRole("button", { name: "Update all containers" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not pull the latest assistant runtime image");
    expect(onRefreshFail).toHaveBeenCalledTimes(1);
  });

  it("shows a failed update badge instead of up to date and the plain reason", () => {
    render(
      <RuntimeUpdateCard
        status={okStatus({
          containers: { total: 4, running: 4, upToDate: 4, outdated: 0 },
          lastUpdate: { at: "2026-12-07T12:00:00Z", outcome: "failed", reason: "check_failed" },
        })}
        onRefresh={() => {}}
      />
    );
    const badge = screen.getByText("Last update failed");
    expect(badge.className).toBe("badge bad");
    expect(screen.queryByText("Up to date")).toBeNull();
    expect(screen.getByText(/Last update: .*the new version did not pass its check, so nothing was changed/)).toBeTruthy();
  });

  it("shows the kept-old reason and renders unknown reasons generically", () => {
    const { rerender } = render(
      <RuntimeUpdateCard
        status={okStatus({
          containers: { total: 4, running: 4, upToDate: 2, outdated: 2 },
          lastUpdate: { at: "2026-12-07T12:00:00Z", outcome: "kept_old", reason: "tenant_kept_old" },
        })}
        onRefresh={() => {}}
      />
    );
    expect(screen.getByText("2 outdated")).toBeTruthy();
    expect(screen.getByText(/an account could not start on the new version and stayed on the old one/)).toBeTruthy();

    rerender(
      <RuntimeUpdateCard
        status={okStatus({ lastUpdate: { at: "2026-12-07T12:00:00Z", outcome: "kept_old", reason: "copy_failed" } })}
        onRefresh={() => {}}
      />
    );
    expect(screen.getByText(/data could not be copied first/)).toBeTruthy();

    rerender(
      <RuntimeUpdateCard
        status={okStatus({
          lastUpdate: { at: "2026-12-07T12:00:00Z", outcome: "failed", reason: "constructor" },
        })}
        onRefresh={() => {}}
      />
    );
    expect(screen.getByText("Last update failed")).toBeTruthy();
    expect(screen.queryByText(/constructor/)).toBeNull();
    expect(screen.getByText(/the reason was not recorded/)).toBeTruthy();
  });

  it("reports IMAGE_REJECTED and refreshes after a failed compatibility check", async () => {
    const onRefresh = vi.fn();
    const trigger = vi.fn().mockResolvedValue({ ok: false, code: "IMAGE_REJECTED", status: 502 });
    render(<RuntimeUpdateCard status={okStatus()} onRefresh={onRefresh} trigger={trigger} />);
    fireEvent.click(screen.getByRole("button", { name: "Update all containers" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("compatibility check");
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("does not claim the runtime is up to date when the active image was not verified", () => {
    render(
      <RuntimeUpdateCard
        status={okStatus({ imageId: "", createdAt: "", digest: "", containers: { total: 4, running: 4, upToDate: 0, outdated: 0 } })}
        onRefresh={() => {}}
      />
    );
    expect(screen.queryByText("Up to date")).toBeNull();
    expect(screen.getByText("Not verified")).toBeTruthy();
    expect(screen.getByText("—/4")).toBeTruthy();
  });

  it("shows New version available when the registry digest differs and the not-checked badge when unknown", () => {
    const { rerender } = render(<RuntimeUpdateCard status={okStatus({ updateAvailable: true })} onRefresh={() => {}} />);
    expect(screen.getByText("New version available")).toBeTruthy();
    expect(screen.queryByText("Up to date")).toBeNull();

    rerender(<RuntimeUpdateCard status={okStatus({ updateAvailable: null })} onRefresh={() => {}} />);
    expect(screen.getByText("Latest not checked")).toBeTruthy();
    expect(screen.queryByText("Up to date")).toBeNull();

    rerender(
      <RuntimeUpdateCard
        status={
          parseRuntimeStatus({
            state: "OK",
            pullTarget: "ghcr.io/example/runtime:latest",
            activeImage: "ghcr.io/example/runtime@sha256:0123456789abcdef0123456789abcdef",
            imageId: "sha256:111122223333444455556666",
            digest: "ghcr.io/example/runtime@sha256:0123456789abcdef0123456789abcdef",
            createdAt: "2026-12-07T10:00:00Z",
            containers: { total: 4, running: 4, upToDate: 4, outdated: 0 },
            tenants: { ready: 4, configuring: 0, failed: 0, unprovisioned: 1 },
          })!
        }
        onRefresh={() => {}}
      />
    );
    expect(screen.getByText("Latest not checked")).toBeTruthy();
  });

  it("explains a missing provisioner configuration", () => {
    render(<RuntimeUpdateCard status={okStatus({ state: "NOT_CONFIGURED", containers: null })} onRefresh={() => {}} />);
    expect(screen.getByText("Not configured")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("not configured");
  });
});

function RuntimeHarness() {
  const { state, ownUpdating, refreshing, reload } = useRuntimeStatus();
  if (state.kind === "loading") return <p role="status">Loading runtime</p>;
  if (state.kind === "forbidden") return <p role="alert">Forbidden</p>;
  if (state.kind === "error") return <p role="alert">{state.message}</p>;
  return (
    <RuntimeUpdateCard
      status={state.value}
      onRefresh={() => reload()}
      onUpdateSuccess={() => reload(true)}
      ownUpdating={ownUpdating}
      refreshing={refreshing}
    />
  );
}

const updateResult = {
  pullTarget: "ghcr.io/example/runtime:latest",
  activeImage: "ghcr.io/example/runtime@sha256:newdigest",
  imageId: "sha256:99998888777766665555",
  digest: "ghcr.io/example/runtime@sha256:newdigest",
  createdAt: "2026-12-07T12:00:00Z",
  updated: true,
  reverifying: 4,
};

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("RuntimeUpdateCard after Update", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the runtime card and shows a manual refresh pending until it answers", async () => {
    let gets = 0;
    let release: (r: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "POST") return jsonResponse(updateResult);
        gets++;
        if (gets === 1) return jsonResponse(okStatus());
        return new Promise<Response>((resolve) => (release = resolve));
      })
    );
    render(<RuntimeHarness />);
    await waitFor(() => expect(screen.getByText("Up to date")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const refreshing = await screen.findByRole("button", { name: "Refreshing…" });
    expect((refreshing as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Update all containers" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Up to date")).toBeTruthy();
    expect(screen.queryByText("Loading runtime")).toBeNull();
    release(jsonResponse(okStatus({ updateAvailable: true })));
    expect(await screen.findByText("New version available")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps the card and retries every 5 s while the admin's own account is updating", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let gets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "POST") return jsonResponse(updateResult);
        gets++;
        if (gets === 1) return jsonResponse(okStatus());
        if (gets === 2) return jsonResponse({ error: { code: "TENANT_NOT_READY", message: "Your workspace is not ready" } }, 409);
        return jsonResponse(okStatus({ updateAvailable: true }));
      })
    );
    render(<RuntimeHarness />);
    await waitFor(() => expect(screen.getByText("Up to date")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Update all containers" }));
    await waitFor(() => expect(gets).toBe(2));
    expect(screen.getByRole("heading", { name: "Assistant runtime" })).toBeTruthy();
    expect(screen.getByText(/Your own account is updating too/)).toBeTruthy();
    expect(screen.queryByText(/Sign in again/)).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await waitFor(() => expect(gets).toBe(3));
    await waitFor(() => expect(screen.getByText("New version available")).toBeTruthy());
    expect(screen.queryByText(/Your own account is updating too/)).toBeNull();
  });

  it("shows the normal error after five minutes of TENANT_NOT_READY", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let gets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "POST") return jsonResponse(updateResult);
        gets++;
        if (gets === 1) return jsonResponse(okStatus());
        return jsonResponse({ error: { code: "TENANT_NOT_READY", message: "Your workspace is not ready" } }, 409);
      })
    );
    render(<RuntimeHarness />);
    await waitFor(() => expect(screen.getByText("Up to date")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Update all containers" }));
    await waitFor(() => expect(gets).toBe(2));
    expect(screen.getByText(/Your own account is updating too/)).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
    });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Sign in again"));
    expect(screen.queryByRole("heading", { name: "Assistant runtime" })).toBeNull();
  });

  it("any other failure behaves as today", async () => {
    let gets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "POST") return jsonResponse(updateResult);
        gets++;
        if (gets === 1) return jsonResponse(okStatus());
        return jsonResponse({ error: { code: "PROVISIONER_FAILED", message: "boom" } }, 502);
      })
    );
    render(<RuntimeHarness />);
    await waitFor(() => expect(screen.getByText("Up to date")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Update all containers" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not pull the latest assistant runtime image"));
  });
});
