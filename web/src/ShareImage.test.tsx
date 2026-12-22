// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ShareImageDialog } from "./ShareChat";
import { renderShareImage } from "./shareImage";

vi.mock("./shareImage", () => ({ renderShareImage: vi.fn(async () => ({ blob: new Blob(["png"], { type: "image/png" }), cut: false })) }));
URL.createObjectURL = () => "blob:x";
URL.revokeObjectURL = () => {};
const drawn = vi.mocked(renderShareImage);

// #261: the picture opens on the whole answer; a summary is asked for only when Summary is tapped, and when none can be
// written the whole answer stays.
describe("Share as image", () => {
  it("draws the whole answer, and asks for the summary only on request", async () => {
    const summarize = vi.fn(async () => ({ ok: true as const, value: "# Short\n- one point" }));
    render(<ShareImageDialog question="q?" answer="the long answer" summarize={summarize} onClose={() => {}} />);
    await waitFor(() => expect(drawn).toHaveBeenLastCalledWith("q?", "the long answer", expect.any(Date), undefined));
    expect(screen.getByRole("button", { name: "Full answer" }).getAttribute("aria-pressed")).toBe("true");
    expect(summarize).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Generate summary" }));
    await waitFor(() => expect(drawn).toHaveBeenLastCalledWith("q?", "the long answer", expect.any(Date), "# Short\n- one point"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Summary" }).getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "Full answer" }));
    fireEvent.click(screen.getByRole("button", { name: "Summary" }));
    await waitFor(() => expect(drawn).toHaveBeenLastCalledWith("q?", "the long answer", expect.any(Date), "# Short\n- one point"));
    expect(summarize).toHaveBeenCalledTimes(1);
  });
  it("shows the server's refusal for a budget limit and keeps the whole answer", async () => {
    const summarized = "This conversation has reached the token limit you set; raise or remove it to continue";
    const summarize = vi.fn(async () => ({ ok: false as const, code: "BUDGET_REACHED", status: 403, message: summarized }));
    render(<ShareImageDialog question="q?" answer="the answer" summarize={summarize} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate summary" }));
    await waitFor(() => expect(screen.getByText(summarized)).toBeTruthy());
    expect(screen.queryByText(/No summary could be written/)).toBeNull();
    expect(screen.getByRole("button", { name: "Full answer" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(drawn).toHaveBeenLastCalledWith("q?", "the answer", expect.any(Date), undefined));
  });
  it("keeps the whole answer, and says so, when no summary can be written", async () => {
    const summarize = vi.fn(async () => ({ ok: false as const, code: "SUMMARY_UNAVAILABLE", status: 503 }));
    render(<ShareImageDialog question="q?" answer="the answer" summarize={summarize} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Generate summary" }));
    await waitFor(() => expect(screen.getByText(/No summary could be written/)).toBeTruthy());
    expect(screen.getByRole("button", { name: "Full answer" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(drawn).toHaveBeenLastCalledWith("q?", "the answer", expect.any(Date), undefined));
  });
  it("says when the picture is shortened to fit and names its mode in the alt text", async () => {
    drawn.mockResolvedValueOnce({ blob: new Blob(["png"], { type: "image/png" }), cut: true });
    const summarize = vi.fn(async () => ({ ok: true as const, value: "# Short" }));
    render(<ShareImageDialog question="q?" answer="the long answer" summarize={summarize} onClose={() => {}} />);
    const img = await screen.findByRole("img");
    expect(img.getAttribute("alt")).toBe("The question and full answer as an image, shortened to fit");
    expect(screen.getByText("Shortened to fit.")).toBeTruthy();
    drawn.mockResolvedValueOnce({ blob: new Blob(["png"], { type: "image/png" }), cut: true });
    fireEvent.click(screen.getByRole("button", { name: "Generate summary" }));
    const summaryImg = await screen.findByRole("img", { name: "The question and summary as an image, shortened to fit" });
    expect(summaryImg).toBeTruthy();
    expect(screen.getByText("Shortened to fit.")).toBeTruthy();
  });
});
