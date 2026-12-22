// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { VirtualList } from "./VirtualList";

let height = 1200;
let viewport = 400;
let top = 0;
let resized: () => void;
const key = (x: string) => x;
const props = { items: ["a", "b", "c"], itemKey: key, render: key, label: "Conversation", hasMore: false, loadingMore: false, topNote: "", onLoadMore: () => {} };

beforeEach(() => {
  height = 1200;
  viewport = 400;
  top = 0;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => viewport);
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(() => top);
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation((y) => { top = Math.max(0, Math.min(y, height - viewport)); });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {vi.restoreAllMocks();});

it("follows streaming at the bottom, holds the reader's position above it, and resumes on jump", () => {
  const { rerender } = render(<VirtualList {...props} footer="First delta" />);
  const feed = screen.getByRole("feed");
  expect(feed.scrollTop).toBe(800);
  height = 1400;
  rerender(<VirtualList {...props} footer="More streaming text" />);
  expect(feed.scrollTop).toBe(1000);
  feed.scrollTop = 300;
  // A render can arrive before the browser dispatches its next scroll event.
  height = 1600;
  rerender(<VirtualList {...props} footer="Another delta" />);
  expect(feed.scrollTop).toBe(300);
  expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();
  fireEvent.scroll(feed);
  act(() => { height = 1800; resized(); });
  expect(feed.scrollTop).toBe(300);
  fireEvent.click(screen.getByRole("button", { name: "Jump to latest" }));
  expect(feed.scrollTop).toBe(1400);
  height = 2000;
  rerender(<VirtualList {...props} footer="Final delta" />);
  expect(feed.scrollTop).toBe(1600);
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
});

it("keeps following when the viewport shrinks for the phone keyboard or a taller composer", () => {
  render(<VirtualList {...props} footer="Streaming" />);
  expect(top).toBe(800);
  act(() => { viewport = 250; resized(); });
  expect(top).toBe(950);
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
});

it("holds the reader's position when the viewport shrinks while scrolled up", () => {
  render(<VirtualList {...props} footer="Streaming" />);
  const feed = screen.getByRole("feed");
  feed.scrollTop = 300;
  fireEvent.scroll(feed);
  act(() => { viewport = 250; resized(); });
  expect(feed.scrollTop).toBe(300);
  expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();
});

it("stops auto-follow on an upward scroll inside the 24px tolerance and shows Jump only past it", () => {
  const { rerender } = render(<VirtualList {...props} footer="First" />);
  const feed = screen.getByRole("feed");
  feed.scrollTop = 790;
  fireEvent.scroll(feed);
  height = 1210;
  rerender(<VirtualList {...props} footer="More" />);
  expect(feed.scrollTop).toBe(790);
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  height = 1230;
  rerender(<VirtualList {...props} footer="Even more" />);
  expect(feed.scrollTop).toBe(790);
  expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();
});

it("stops auto-follow when the reader moved up before the scroll event and content grows", () => {
  const { rerender } = render(<VirtualList {...props} footer="First" />);
  const feed = screen.getByRole("feed");
  feed.scrollTop = 790;
  height = 1210;
  rerender(<VirtualList {...props} footer="More" />);
  expect(feed.scrollTop).toBe(790);
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
});

it("still follows when content grew after the pin and a late scroll event arrives at the pinned scrollTop", () => {
  const { rerender } = render(<VirtualList {...props} footer="First" />);
  const feed = screen.getByRole("feed");
  expect(feed.scrollTop).toBe(800);
  height = 1600;
  fireEvent.scroll(feed); // a scroll event from the last pin, read before the next one
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  rerender(<VirtualList {...props} footer="More streaming text" />);
  expect(feed.scrollTop).toBe(1200);
  expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
});

it("a 2px scroll up stops following and content growth does not re-pin", () => {
  const { rerender } = render(<VirtualList {...props} footer="First" />);
  const feed = screen.getByRole("feed");
  feed.scrollTop = 798;
  fireEvent.scroll(feed);
  height = 1400;
  rerender(<VirtualList {...props} footer="More" />);
  expect(feed.scrollTop).toBe(798);
});

it("lets the reader scroll up from the bottom without snapping back", () => {
  render(<VirtualList {...props} footer="Done" />);
  const feed = screen.getByRole("feed");
  feed.scrollTop = 790;
  fireEvent.scroll(feed);
  expect(feed.scrollTop).toBe(790);
});
