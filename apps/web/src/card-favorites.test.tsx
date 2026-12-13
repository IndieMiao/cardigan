// @vitest-environment jsdom
/**
 * C-983: favorite stars on the board, the card detail and the favorites page.
 * One click sends one request; the server's answer shows in every view until
 * a read that started after it; a failure restores the star and says so.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { App } from "./App.js";
import type {
  CardFavoriteState,
  CardiganClient,
  CardListItem,
  FavoriteCard,
} from "./api.js";
import { CardFavoritesProvider, favoriteMarks } from "./card-favorites.js";
import { FavoriteButton } from "./components/FavoriteButton.js";
import { card, cardDetail, fakeClient } from "./testing/fixtures.js";
import { FavoritesPage } from "./views/FavoritesPage.js";

afterEach(() => {
  cleanup();
  window.location.hash = "";
});
if (!globalThis.ResizeObserver)
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const stored = (cardId: string, favorited: boolean): CardFavoriteState => ({
  project_id: "p-1",
  card_id: cardId,
  favorited,
  favorited_at: favorited ? "2026-01-01T00:00:00.000Z" : null,
});

const star = (scope: HTMLElement, cardId = "C-1") =>
  within(scope).getByRole("button", { name: `收藏 ${cardId}` });

test("two views of one card share a click: one request, the server's state in both", async () => {
  const writes: boolean[] = [];
  const answer = deferred<CardFavoriteState>();
  const client = fakeClient({
    setCardFavorite: async (_project, cardId, favorited) => {
      writes.push(favorited);
      await answer.promise;
      return stored(cardId, favorited);
    },
  });
  // A board row and a detail, both read before the click: not favorited.
  const row = { favorited: false };
  const detail = { favorited: false };
  render(
    <CardFavoritesProvider client={client}>
      <div data-testid="board">
        <FavoriteButton projectId="p-1" cardId="C-1" source={row} />
      </div>
      <div data-testid="detail">
        <FavoriteButton projectId="p-1" cardId="C-1" source={detail} />
      </div>
    </CardFavoritesProvider>,
  );
  const board = star(screen.getByTestId("board"));
  const shown = star(screen.getByTestId("detail"));
  expect(board.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(board);
  // Shown at once in both, the write still pending: further clicks do nothing.
  expect(board.getAttribute("aria-pressed")).toBe("true");
  expect(shown.getAttribute("aria-pressed")).toBe("true");
  expect(shown.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(shown);
  fireEvent.click(board);
  expect(writes).toEqual([true]);
  await act(async () => answer.resolve(stored("C-1", true)));
  expect(board.getAttribute("aria-disabled")).toBeNull();
  expect(shown.getAttribute("aria-pressed")).toBe("true");
  // Each click is its own request.
  const back = deferred<CardFavoriteState>();
  client.setCardFavorite = async (_project, cardId, favorited) => {
    writes.push(favorited);
    return back.promise.then(() => stored(cardId, favorited));
  };
  fireEvent.click(shown);
  await act(async () => back.resolve(stored("C-1", false)));
  expect(writes).toEqual([true, false]);
  expect(board.getAttribute("aria-pressed")).toBe("false");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failed save restores the star and says 保存失败 beside it", async () => {
  const client = fakeClient({
    setCardFavorite: async () => {
      throw new Error("网络中断");
    },
  });
  render(
    <CardFavoritesProvider client={client}>
      <FavoriteButton
        projectId="p-1"
        cardId="C-1"
        source={{ favorited: true }}
      />
    </CardFavoritesProvider>,
  );
  const button = star(document.body);
  fireEvent.click(button);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("保存失败");
  // The alert sits right after the star in the same group.
  expect(button.nextElementSibling).toBe(alert);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect(button.getAttribute("aria-disabled")).toBeNull();
  // A new click clears the failure while it saves again.
  client.setCardFavorite = () => new Promise(() => {});
  fireEvent.click(button);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a read older than the server's answer does not undo it; a newer read is the server's word", async () => {
  const client = fakeClient({
    setCardFavorite: async (_project, cardId, favorited) =>
      stored(cardId, favorited),
  });
  const marks = favoriteMarks(client);
  const before = marks.readStarted();
  await marks.toggle(client, "p-1", "C-1", false);
  const stale = { favorited: false };
  marks.noteRead([stale], before);
  expect(marks.shown("p-1", "C-1", stale).favorited).toBe(true);
  // Unknown reads (cached data) also keep the answer.
  expect(marks.shown("p-1", "C-1", { favorited: false }).favorited).toBe(true);
  // Say another tab unfavorited it meanwhile: a later read shows that.
  const later = marks.readStarted();
  const fresh = { favorited: false };
  marks.noteRead([fresh], later);
  expect(marks.shown("p-1", "C-1", fresh).favorited).toBe(false);
  // Marks are per project and card.
  expect(marks.shown("p-2", "C-1", { favorited: false }).favorited).toBe(false);
  // Without a provider or a client that writes favorites there is no star.
  render(<FavoriteButton projectId="p-1" cardId="C-1" source={stale} />);
  const { setCardFavorite: _omit, ...readOnly } = client;
  render(
    <CardFavoritesProvider client={readOnly as CardiganClient}>
      <FavoriteButton projectId="p-1" cardId="C-1" source={stale} />
    </CardFavoritesProvider>,
  );
  render(
    <CardFavoritesProvider client={client}>
      <FavoriteButton projectId="p-1" cardId="C-1" source={{}} />
    </CardFavoritesProvider>,
  );
  expect(screen.queryByRole("button")).toBeNull();
});

const favorites: FavoriteCard[] = [
  {
    id: "C-3",
    title: "最近收藏的卡",
    status: "review",
    priority: 3,
    updated_at: "2026-01-01T00:00:00.000Z",
    favorited_at: "2026-01-03T00:00:00.000Z",
  },
  {
    id: "C-1",
    title: "较早收藏的卡",
    status: "done",
    priority: null,
    updated_at: "2026-01-01T00:00:00.000Z",
    favorited_at: "2026-01-02T00:00:00.000Z",
  },
  {
    id: "C-2",
    title: "最早收藏的卡",
    status: "in_progress",
    priority: 1,
    updated_at: "2026-01-01T00:00:00.000Z",
    favorited_at: "2026-01-01T00:00:00.000Z",
  },
];

function renderFavorites(client: CardiganClient) {
  return render(
    <CardFavoritesProvider client={client}>
      <FavoritesPage client={client} projectId="p-1" />
    </CardFavoritesProvider>,
  );
}

test("the favorites page lists cards flat in the server's order and opens the detail", async () => {
  const client = fakeClient({
    favoriteCards: async () => ({ project_id: "p-1", cards: favorites }),
    setCardFavorite: async (_project, cardId, favorited) =>
      stored(cardId, favorited),
  });
  renderFavorites(client);
  const table = await screen.findByRole("region", { name: "收藏的卡片" });
  // No status lanes or groups: one body, one row per card.
  expect(table.querySelectorAll("tbody")).toHaveLength(1);
  const rows = within(table).getAllByRole("row").slice(1);
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining("最近收藏的卡"),
    expect.stringContaining("较早收藏的卡"),
    expect.stringContaining("最早收藏的卡"),
  ]);
  const first = rows[0] as HTMLElement;
  expect(
    within(first)
      .getByRole("link", { name: "最近收藏的卡" })
      .getAttribute("href"),
  ).toBe("#/p/p-1/cards/C-3");
  expect(within(first).getByText("审核中")).toBeTruthy();
  expect(
    within(first).getByRole("button", { name: "优先级：高" }),
  ).toBeTruthy();
  expect(
    within(rows[1] as HTMLElement).getByRole("button", { name: "优先级：无" }),
  ).toBeTruthy();
  expect(star(first, "C-3").getAttribute("aria-pressed")).toBe("true");
});

test("unfavoriting a row removes it once stored and moves focus on; the last one leaves the empty state", async () => {
  const fail = { next: false };
  const client = fakeClient({
    favoriteCards: async () => ({
      project_id: "p-1",
      cards: favorites.slice(0, 2),
    }),
    setCardFavorite: async (_project, cardId, favorited) => {
      if (fail.next) throw new Error("服务暂不可用");
      return stored(cardId, favorited);
    },
  });
  renderFavorites(client);
  const table = await screen.findByRole("region", { name: "收藏的卡片" });
  const first = star(table, "C-3");
  first.focus();
  fireEvent.click(first);
  await waitFor(() =>
    expect(
      within(table).queryByRole("button", { name: "收藏 C-3" }),
    ).toBeNull(),
  );
  const next = star(table, "C-1");
  await waitFor(() => expect(document.activeElement).toBe(next));
  // A failed unfavorite keeps the row, filled, with the failure beside it.
  fail.next = true;
  fireEvent.click(next);
  expect(await within(table).findByRole("alert")).toBeTruthy();
  expect(star(table, "C-1").getAttribute("aria-pressed")).toBe("true");
  fail.next = false;
  fireEvent.click(star(table, "C-1"));
  expect(await screen.findByText("没有收藏的卡片")).toBeTruthy();
  expect(screen.queryByRole("region", { name: "收藏的卡片" })).toBeNull();
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "收藏" }),
    ),
  );
});

test("no favorites: only 没有收藏的卡片", async () => {
  renderFavorites(
    fakeClient({
      favoriteCards: async () => ({ project_id: "p-1", cards: [] }),
      setCardFavorite: async (_project, cardId, favorited) =>
        stored(cardId, favorited),
    }),
  );
  const empty = await screen.findByText("没有收藏的卡片");
  expect(empty.closest("section")?.textContent).toBe("收藏没有收藏的卡片");
});

test("in the app: the board star and the open drawer agree, and 收藏 lists what the server returns", async () => {
  window.location.hash = "#/p/p-1/cards?view=board&card=C-1";
  const server = new Map<string, boolean>();
  const listed: CardListItem = { ...card, favorited: false };
  const writes = vi.fn();
  const client = fakeClient({
    cards: async (_project, filter) => ({
      project_id: "p-1",
      filter,
      cards: [{ ...listed, favorited: server.get("C-1") ?? false }],
      counts: { total: 1, needs_me: 0, agent: 1 },
    }),
    card: async () => cardDetail({ favorited: server.get("C-1") ?? false }),
    setCardFavorite: async (_project, cardId, favorited) => {
      writes(cardId, favorited);
      server.set(cardId, favorited);
      return stored(cardId, favorited);
    },
    favoriteCards: async () => ({
      project_id: "p-1",
      cards: server.get("C-1")
        ? [{ ...favorites[1], id: "C-1", title: card.title } as FavoriteCard]
        : [],
    }),
  });
  render(<App client={client} />);
  const dialog = await screen.findByRole("dialog");
  const inDrawer = await waitFor(() => star(dialog));
  const onBoard = await waitFor(() =>
    star(document.querySelector(".board-card") as HTMLElement),
  );
  expect(onBoard.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(onBoard);
  await waitFor(() => expect(writes).toHaveBeenCalledWith("C-1", true));
  await waitFor(() =>
    expect(inDrawer.getAttribute("aria-pressed")).toBe("true"),
  );
  expect(onBoard.getAttribute("aria-pressed")).toBe("true");
  // The sidebar's 收藏 entry opens the page, which reads the server's list.
  const entry = within(
    screen.getByRole("navigation", { name: "视图", hidden: true }),
  ).getByRole("link", { name: "收藏", hidden: true });
  expect(entry.getAttribute("href")).toBe("#/p/p-1/favorites");
  window.location.hash = "#/p/p-1/favorites";
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  const table = await screen.findByRole("region", { name: "收藏的卡片" });
  expect(within(table).getByRole("link", { name: card.title })).toBeTruthy();
});
