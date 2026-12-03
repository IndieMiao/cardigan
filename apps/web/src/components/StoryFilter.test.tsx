// @vitest-environment jsdom
/**
 * C-879: the story card's "only this story and its children" filter: entries
 * on the board, the list and the story detail, the toolbar tag that clears it
 * and restores the view, and the `parent` request with its counts and pages.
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
import type { CardDetail, CardListItem, CardPage } from "../api.js";
import { parseRoute } from "../route.js";
import {
  rememberStoryReturn,
  storyFilterRoute,
  storyReturnFilters,
} from "../story-filter.js";
import { card, cardDetail, fakeClient } from "../testing/fixtures.js";
import { CardDetailPage } from "../views/CardDetailPage.js";
import { CardListPage } from "../views/CardListPage.js";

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
  window.history.replaceState(null, "", "/");
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const item = (
  id: string,
  status: CardListItem["status"],
  extra: Partial<CardListItem> = {},
): CardListItem => ({
  ...card,
  id,
  title: `卡片 ${id}`,
  status,
  waiting_on: [],
  ...extra,
});
const CARDS: readonly CardListItem[] = [
  item("C-1", "in_progress", { story_progress: { finished: 1, total: 2 } }),
  item("C-2", "todo", { story_progress: { finished: 0, total: 0 } }),
  item("C-7", "done", { parent_card_id: "C-1" }),
  item("C-8", "in_progress", { parent_card_id: "C-1" }),
  item("C-9", "in_progress", { parent_card_id: "C-2" }),
  item("C-5", "review"),
];
const shown = () =>
  [...document.querySelectorAll("[data-card-id]")]
    .map((el) => el.getAttribute("data-card-id"))
    .sort();
const filters = () => parseRoute(window.location.hash)?.filters ?? {};

test("the board's story card narrows to the story and its children; the toolbar tag restores the view", async () => {
  window.location.hash = "#/p/p-1/cards?view=board&q=卡片&sort=id";
  const cards = vi.fn(async () => ({ cards: CARDS }));
  render(
    <CardListPage
      client={fakeClient({ cards })}
      projectId="p-1"
      view="board"
    />,
  );
  await screen.findByRole("region", { name: "需求" });
  expect(shown()).toEqual(["C-1", "C-2", "C-5", "C-7", "C-8", "C-9"]);
  // Only story cards with children have the entry; it is a toggle, not a
  // link to the card.
  expect(screen.queryByRole("button", { name: "只看 C-5 和子卡" })).toBeNull();
  expect(screen.queryByRole("button", { name: "只看 C-2 和子卡" })).toBeNull();
  const entry = screen.getByRole("button", { name: "只看 C-1 和子卡" });
  expect(entry.getAttribute("aria-pressed")).toBe("false");
  expect(entry.closest(".board-card-meta")).toBeTruthy();
  await act(async () => fireEvent.click(entry));

  // The route keeps the view and sort, drops what would hide part of the
  // story, and asks the server for `parent`.
  expect(filters()).toEqual({ view: "board", sort: "id", parent: "C-1" });
  await waitFor(() => expect(shown()).toEqual(["C-1", "C-7", "C-8"]));
  expect(cards).toHaveBeenLastCalledWith(
    "p-1",
    "all",
    expect.objectContaining({ parent: "C-1", mode: "board" }),
    expect.anything(),
  );
  expect(cards.mock.lastCall?.[2]).toMatchObject({ q: "", template: "" });
  // No drawer opened.
  expect(filters()).not.toHaveProperty("card");
  const pressed = screen.getByRole("button", { name: "取消只看 C-1 和子卡" });
  expect(pressed.getAttribute("aria-pressed")).toBe("true");
  // The board re-renders; focus stays on the story's entry.
  expect(document.activeElement).toBe(pressed);
  // The toolbar shows 需求 C-1 ×, first, and no separate filter row.
  const tag = screen.getByRole("button", { name: "清除筛选：需求 C-1" });
  expect(tag.textContent).toBe("需求C-1");
  expect(tag.querySelector("svg")).toBeTruthy();
  expect(tag.closest(".ui-filter-field")?.previousElementSibling).toBeNull();

  tag.focus();
  await act(async () => fireEvent.click(tag));
  expect(filters()).toEqual({ view: "board", q: "卡片", sort: "id" });
  // The tag is gone; keyboard focus moves to the toolbar's first field.
  expect(document.activeElement).toBe(screen.getByLabelText("类型：全部"));
  await waitFor(() =>
    expect(shown()).toEqual(["C-1", "C-2", "C-5", "C-7", "C-8", "C-9"]),
  );
  expect(screen.queryByRole("button", { name: /清除筛选/ })).toBeNull();
});

test("pressing the active story's button clears the filter the same way", async () => {
  window.location.hash = "#/p/p-1/cards?view=list&q=卡片";
  render(
    <CardListPage
      client={fakeClient({ cards: async () => ({ cards: CARDS }) })}
      projectId="p-1"
      view="list"
    />,
  );
  // The list's entry sits next to 子卡 n/m, in the progress cell.
  const entry = await screen.findByRole("button", { name: "只看 C-1 和子卡" });
  expect(entry.closest("td")?.textContent).toBe("子卡 1/2");
  await act(async () => fireEvent.click(entry));
  expect(filters()).toEqual({ view: "list", parent: "C-1" });
  const titles = () =>
    screen
      .getAllByRole("link", { name: /^卡片 C-/ })
      .map((a) => a.textContent)
      .sort();
  await waitFor(() =>
    expect(titles()).toEqual(["卡片 C-1", "卡片 C-7", "卡片 C-8"]),
  );
  await act(async () =>
    fireEvent.click(
      screen.getByRole("button", { name: "取消只看 C-1 和子卡" }),
    ),
  );
  expect(filters()).toEqual({ view: "list", q: "卡片" });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "只看 C-1 和子卡" }),
  );
});

test("with 进度 hidden the list keeps the entry after the story's title", async () => {
  window.localStorage.setItem(
    "cardigan.cards.display",
    JSON.stringify({ progress: false }),
  );
  render(
    <CardListPage
      client={fakeClient({ cards: async () => ({ cards: CARDS }) })}
      projectId="p-1"
      view="list"
    />,
  );
  const entry = await screen.findByRole("button", { name: "只看 C-1 和子卡" });
  expect(entry.closest(".card-table-heading")).toBeTruthy();
});

test("a refreshed or shared link keeps the filter; the server's pages and total are used and clearing drops only parent", async () => {
  window.location.hash = "#/p/p-1/cards?view=list&parent=C-1";
  const children = Array.from({ length: 12 }, (_, n) =>
    item(`C-${100 + n}`, "in_progress", { parent_card_id: "C-1" }),
  );
  const all = [CARDS[0] as CardListItem, ...children];
  const cards = vi.fn(
    async (
      _project: string,
      _filter: string,
      options?: Readonly<Record<string, string>>,
    ): Promise<CardPage> => {
      const page = Number(options?.page ?? 1);
      const rows = options?.parent === "C-1" ? all : [...CARDS];
      return {
        project_id: "p-1",
        filter: "all",
        server_filtered: true,
        cards: rows.slice((page - 1) * 10, page * 10),
        counts: { total: CARDS.length + 12, needs_me: 0, agent: 0 },
        total_filtered: rows.length,
        page,
        page_size: 10,
      };
    },
  );
  render(
    <CardListPage client={fakeClient({ cards })} projectId="p-1" view="list" />,
  );
  await screen.findByRole("button", { name: "清除筛选：需求 C-1" });
  expect(cards.mock.lastCall?.[2]).toMatchObject({ parent: "C-1" });
  const pages = screen.getByRole("navigation", { name: "卡片分页" });
  expect(within(pages).getByText("共 13 张卡片")).toBeTruthy();
  expect(within(pages).getByText("第 1 / 2 页")).toBeTruthy();
  await act(async () =>
    fireEvent.click(within(pages).getByRole("button", { name: "下一页" })),
  );
  await waitFor(() =>
    expect(cards.mock.lastCall?.[2]).toMatchObject({
      parent: "C-1",
      page: "2",
    }),
  );
  await waitFor(() =>
    expect(screen.getAllByRole("link", { name: /^卡片 C-/ })).toHaveLength(3),
  );
  // Nothing was remembered for this tab: clearing keeps the rest of the link.
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "清除筛选：需求 C-1" })),
  );
  expect(filters()).toEqual({ view: "list", count: "10" });
});

const storyDetail = (): CardDetail =>
  cardDetail({
    card: {
      ...card,
      id: "C-1",
      title: "需求：导出报表",
      goal: "导出",
      acceptance_criteria: [],
      story: { discussion_rounds: 1, question_groups: [] },
      story_progress: {
        children: [{ id: "C-7", title: "子卡", status: "done" }],
        counts: {
          backlog: 0,
          todo: 0,
          in_progress: 0,
          review: 0,
          awaiting_merge: 0,
          done: 1,
          cancelled: 0,
        },
        finished: 1,
        total: 1,
      },
    },
    work_items: [],
    deliveries: [],
    review_matrix: [],
    attachments: [],
  });

test("the story detail's 子卡进度 links to the filtered cards page without opening a card", async () => {
  window.location.hash = "#/p/p-1/cards/C-1";
  render(
    <CardDetailPage
      client={fakeClient({ card: async () => storyDetail() })}
      projectId="p-1"
      cardId="C-1"
    />,
  );
  const progress = await screen.findByRole("region", { name: "子卡进度" });
  const entry = within(progress).getByRole("link", {
    name: "只看 C-1 和子卡",
  });
  expect(entry.getAttribute("href")).toBe("#/p/p-1/cards?parent=C-1");
  // Beside the section title.
  expect(entry.previousElementSibling?.textContent).toBe("子卡进度");
  fireEvent.click(entry);
  expect(window.location.hash).toBe("#/p/p-1/cards?parent=C-1");
});

test("from the cards page's drawer the entry keeps the page's view, closes the drawer and is restored by the tag", async () => {
  window.location.hash = "#/p/p-1/cards?view=list&q=导出&card=C-1";
  render(
    <CardDetailPage
      client={fakeClient({ card: async () => storyDetail() })}
      projectId="p-1"
      cardId="C-1"
      inDrawer
    />,
  );
  const progress = await screen.findByRole("region", { name: "子卡进度" });
  fireEvent.click(
    within(progress).getByRole("link", { name: "只看 C-1 和子卡" }),
  );
  expect(filters()).toEqual({ view: "list", parent: "C-1" });
  expect(storyReturnFilters("p-1", filters())).toEqual({
    view: "list",
    q: "导出",
  });
});

test("the remembered view is used once and only for the same story", () => {
  rememberStoryReturn("p-1", "C-1", { view: "list", q: "x", card: "C-3" });
  // Another story's filter does not take C-1's memory.
  expect(storyReturnFilters("p-1", { view: "board", parent: "C-2" })).toEqual({
    view: "board",
  });
  rememberStoryReturn("p-1", "C-1", { view: "list", q: "x" });
  // Switching stories keeps the view from before the first.
  rememberStoryReturn("p-1", "C-2", { view: "board", parent: "C-1" });
  expect(storyReturnFilters("p-1", { view: "board", parent: "C-2" })).toEqual({
    view: "list",
    q: "x",
  });
  expect(storyReturnFilters("p-1", { view: "board", parent: "C-2" })).toEqual({
    view: "board",
  });
  expect(
    storyFilterRoute("p-1", "C-1", {
      view: "list",
      q: "x",
      template: "dev",
      status: "todo",
      overview: "human",
      page: "3",
      card: "C-4",
      sort: "id",
      count: "20",
    }).filters,
  ).toEqual({ view: "list", sort: "id", count: "20", parent: "C-1" });
});
