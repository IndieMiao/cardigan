// @vitest-environment jsdom
/**
 * C-1010: a board card's tooltips mount on first pointer move or focus. The
 * trigger elements are never replaced, so focus and held references survive.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_CARD_DISPLAY } from "../card-display.js";
import { card } from "../testing/fixtures.js";
import { BoardCard } from "./BoardCard.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
if (!globalThis.PointerEvent)
  Object.defineProperty(globalThis, "PointerEvent", {
    configurable: true,
    value: MouseEvent,
  });

const renderCard = (onOpenCard = vi.fn()) =>
  render(
    <BoardCard
      card={card}
      projectId="p-1"
      display={DEFAULT_CARD_DISPLAY}
      onOpenCard={onOpenCard}
    />,
  );
const titleLink = () =>
  screen.getByRole("link", { name: new RegExp(card.title) });

test("before use the triggers carry no Radix trigger state", () => {
  renderCard();
  expect(titleLink().hasAttribute("data-state")).toBe(false);
  expect(screen.queryByRole("tooltip")).toBeNull();
});

test("the first pointer move opens the hint after the delay on the same element", async () => {
  renderCard();
  const link = titleLink();
  vi.useFakeTimers();
  fireEvent.pointerMove(link, { pointerType: "mouse" });
  act(() => vi.advanceTimersByTime(1000));
  vi.useRealTimers();
  const tooltip = await screen.findByRole("tooltip");
  expect(tooltip.textContent).toBe(card.title);
  expect(titleLink()).toBe(link);
  expect(link.isConnected).toBe(true);
  expect(link.getAttribute("aria-describedby")).toBe(tooltip.id);
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  expect(link.hasAttribute("aria-describedby")).toBe(false);
});

test("keyboard focus opens the hint at once and keeps focus; Escape and blur close it", async () => {
  renderCard();
  const link = titleLink();
  act(() => link.focus());
  expect(document.activeElement).toBe(link);
  expect((await screen.findByRole("tooltip")).textContent).toBe(card.title);
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  expect(document.activeElement).toBe(link);
  act(() => link.blur());
  act(() => link.focus());
  expect(await screen.findByRole("tooltip")).toBeTruthy();
  act(() => link.blur());
  await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
});

test("a press that focuses the element does not open the hint", async () => {
  renderCard();
  const link = titleLink();
  fireEvent.pointerDown(link, { pointerType: "touch" });
  act(() => link.focus());
  fireEvent.pointerUp(document);
  await act(async () => {});
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(document.activeElement).toBe(link);
});

test("the element's own handlers still run", () => {
  const onOpenCard = vi.fn();
  renderCard(onOpenCard);
  fireEvent.click(titleLink());
  expect(onOpenCard).toHaveBeenCalledWith(card.id, titleLink());
});
