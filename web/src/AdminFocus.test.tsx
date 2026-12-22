// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AdminScreens, UserDetail } from "./Admin";
import type { AdminUser } from "./adminApi";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const user: AdminUser = {
  id: "0123456789abcdef0123456789abcdef", email: "p@example.test", displayName: "P", role: "USER", approvalStatus: "PENDING", tenantStatus: "UNPROVISIONED",
  tenantDetail: "", tenantAttempts: 0, tenantCheckedAt: "", createdAt: "", approvedAt: "", lastLoginAt: "", binding: null,
};

describe("confirm panel", () => {
  it("takes focus when it opens, so the keyboard user is not left on the trigger", () => {
    render(<UserDetail user={user} onDecide={vi.fn(async () => "")} onRequeue={vi.fn(async () => "")} />);
    const trigger = screen.getByRole("button", { name: "Reject" });
    trigger.focus();
    fireEvent.click(trigger);
    const panel = screen.getByRole("form", { name: "Confirm: Reject" });
    expect(document.activeElement).toBe(panel);
  });

  it("returns from user detail to the Users list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ id: user.id, email: user.email, displayName: user.displayName, role: user.role, approvalStatus: user.approvalStatus, tenantStatus: user.tenantStatus }), { status: 200, headers: { "content-type": "application/json" } }))
    );
    const onNavigate = vi.fn();
    render(<AdminScreens route={{ kind: "user", id: user.id }} onNavigate={onNavigate} />);
    fireEvent.click(await screen.findByRole("link", { name: "← Users" }));
    expect(onNavigate).toHaveBeenCalledWith("/admin/users");
  });
});
