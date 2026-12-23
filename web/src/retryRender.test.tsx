// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("./retry", async (orig) => {
  const real = await orig<typeof import("./retry")>();
  return { ...real, planRetry: vi.fn(real.planRetry) };
});

import { Transcript } from "./Chat";
import { planRetry } from "./retry";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("does not plan a retry again when only unrelated props change", () => {
  const turns = [
    { seq: 0, role: "user" as const, text: "question" },
    { seq: 1, role: "assistant" as const, text: "answer" },
  ];
  const props = { onCancel: () => {}, onRetry: () => {}, onReconnect: () => {}, onResend: () => {}, turns, run: null, pending: null };
  const { rerender } = render(<Transcript {...props} chatId="c1" />);
  expect(planRetry).toHaveBeenCalledTimes(1);
  rerender(<Transcript {...props} chatId="c2" />);
  expect(planRetry).toHaveBeenCalledTimes(1);
});
