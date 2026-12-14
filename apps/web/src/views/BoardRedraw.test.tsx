// @vitest-environment jsdom
/**
 * C-1010: a board refresh that brings back the same cards draws nothing again,
 * and only a changed card renders.
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { CardListItem, CardPage } from "../api.js";
import { card as baseCard, fakeClient } from "../testing/fixtures.js";
import { CardListPage, reuseCardPage } from "./CardListPage.js";

const checks = vi.hoisted(() => ({ calls: [] as string[] }));
// BoardCard reads its checks once per render; counting them counts renders.
vi.mock("../card-checking.js", async (actual) => {
  const module = await actual<typeof import("../card-checking.js")>();
  return {
    ...module,
    cardChecking: (card: Parameters<typeof module.cardChecking>[0]) => {
      if ("id" in card && typeof card.id === "string")
        checks.calls.push(card.id);
      return module.cardChecking(card);
    },
  };
});

if (!globalThis.ResizeObserver)
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );

afterEach(() => {
  cleanup();
  checks.calls.length = 0;
  window.history.replaceState(null, "", "/");
  window.localStorage.clear();
});

const card = (overrides: Partial<CardListItem>): CardListItem => ({
  ...baseCard,
  ...overrides,
});
const page = (cards: readonly CardListItem[]): CardPage => ({
  project_id: "p-1",
  filter: "all",
  cards,
  counts: { total: cards.length, needs_me: 0, agent: 0 },
});
// Fresh objects each time, as a new response would be.
const cardsV1 = () => [
  card({ id: "C-1", title: "准备发布" }),
  card({ id: "C-2", title: "写迁移脚本", status: "todo" }),
];

/** Waits until no card has rendered for two consecutive 50 ms windows. */
async function settle() {
  for (let quiet = 0, seen = -1; quiet < 2; ) {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 50));
    });
    quiet = checks.calls.length === seen ? quiet + 1 : 0;
    seen = checks.calls.length;
  }
}

test("reuseCardPage keeps the shown page or the unchanged cards", () => {
  const shown = page(cardsV1());
  expect(reuseCardPage(undefined, shown)).toBe(shown);
  expect(reuseCardPage(shown, page(cardsV1()))).toBe(shown);
  const changed = page([
    card({ id: "C-1", title: "准备发布" }),
    card({ id: "C-2", title: "改过的标题", status: "todo" }),
  ]);
  const next = reuseCardPage(shown, changed);
  expect(next).not.toBe(shown);
  expect(next.cards[0]).toBe(shown.cards[0]);
  expect(next.cards[1]).toBe(changed.cards[1]);
  // Reordering or a page-level change is a new page with the same card objects.
  const reordered = reuseCardPage(shown, page(cardsV1().reverse()));
  expect(reordered).not.toBe(shown);
  expect(reordered.cards).toEqual([shown.cards[1], shown.cards[0]]);
  expect(reordered.cards[0]).toBe(shown.cards[1]);
  const counted = reuseCardPage(shown, {
    ...page(cardsV1()),
    counts: { total: 2, needs_me: 1, agent: 0 },
  });
  expect(counted).not.toBe(shown);
  expect(counted.cards[0]).toBe(shown.cards[0]);
});

test("an SSE revision or a refresh with the same cards does not render the board cards again", async () => {
  let current = cardsV1;
  const cards = vi.fn(async () => page(current()));
  const preferences = vi.fn(async () => ({ board_collapsed_lanes: {} }));
  const api = fakeClient({ cards, preferences });
  const view = render(
    <CardListPage client={api} projectId="p-1" view="board" revision={1} />,
  );
  await screen.findByText("写迁移脚本");
  await waitFor(() => expect(checks.calls).toContain("C-2"));
  // The first paint's follow-up work (tooltips arming) settles first.
  await settle();
  const drawn = checks.calls.length;

  // A live update elsewhere in the project: preferences are read again.
  view.rerender(
    <CardListPage client={api} projectId="p-1" view="board" revision={2} />,
  );
  await waitFor(() => expect(preferences).toHaveBeenCalledTimes(2));
  // The same cards come back from a refresh.
  await act(async () =>
    screen.getByRole("button", { name: "立即刷新" }).click(),
  );
  await waitFor(() => expect(cards).toHaveBeenCalledTimes(2));
  await settle();
  expect(checks.calls.slice(drawn)).toEqual([]);

  // Only the card that changed is drawn.
  current = () => [
    card({ id: "C-1", title: "准备发布" }),
    card({ id: "C-2", title: "写迁移脚本（改）", status: "todo" }),
  ];
  await act(async () =>
    screen.getByRole("button", { name: "立即刷新" }).click(),
  );
  await screen.findByText("写迁移脚本（改）");
  const redrawn = checks.calls.slice(drawn);
  expect(redrawn).toContain("C-2");
  expect(redrawn).not.toContain("C-1");
});
