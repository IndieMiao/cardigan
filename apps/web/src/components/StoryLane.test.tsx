// @vitest-environment jsdom
/** C-869: unfinished story cards get their own lane, group and filter value. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { CardListItem } from "../api.js";
import { cardGroupingKey, DEFAULT_CARD_DISPLAY } from "../card-display.js";
import { cardLane } from "../status.js";
import { card, fakeClient } from "../testing/fixtures.js";
import { storyLaneKey } from "../useBoardLanes.js";
import { CardListPage } from "../views/CardListPage.js";
import { Board } from "./Board.js";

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
});

const item = (
  id: string,
  status: CardListItem["status"],
  story?: { finished: number; total: number },
): CardListItem => ({
  ...card,
  id,
  title: `卡片 ${id}`,
  status,
  waiting_on: [],
  ...(story ? { story_progress: story } : {}),
});
const CARDS: readonly CardListItem[] = [
  item("C-1", "in_progress", { finished: 1, total: 2 }),
  item("C-2", "todo", { finished: 0, total: 0 }),
  item("C-3", "done", { finished: 2, total: 2 }),
  item("C-4", "cancelled", { finished: 0, total: 1 }),
  item("C-5", "in_progress"),
  item("C-6", "review"),
];

const lane = (name: string) => screen.getByRole("region", { name });
const ids = (region: HTMLElement) =>
  [...region.querySelectorAll("[data-card-id]")].map((el) =>
    el.getAttribute("data-card-id"),
  );
const count = (region: HTMLElement) =>
  region.querySelector(".board-column-count")?.textContent;

test("cardLane: only unfinished cards with story progress leave their status", () => {
  expect(CARDS.map(cardLane)).toEqual([
    "story",
    "story",
    "done",
    "cancelled",
    "in_progress",
    "review",
  ]);
});

test("the 需求 lane comes first and holds only unfinished stories, with child progress; execution lanes and counts exclude them", () => {
  render(
    <Board
      cards={CARDS}
      projectId="p-1"
      lanes={{}}
      onLaneChange={() => {}}
      display={DEFAULT_CARD_DISPLAY}
    />,
  );
  const columns = document.querySelectorAll(".board-column");
  expect(columns[0]?.getAttribute("aria-label")).toBe("需求");
  const story = lane("需求");
  expect(ids(story)).toEqual(["C-1", "C-2"]);
  expect(count(story)).toBe("2");
  expect(
    within(story).getByRole("button", { name: "折叠需求列" }),
  ).toBeTruthy();
  expect(story.querySelector(".status-story svg")).toBeTruthy();
  const progress = within(story).getByRole("link", {
    name: "子卡：已结束 1/2",
  });
  expect(progress.textContent).toBe("子卡 1/2");
  expect(within(story).getByText("已显示全部 2 张")).toBeTruthy();
  expect(ids(lane("进行中"))).toEqual(["C-5"]);
  expect(count(lane("进行中"))).toBe("1");
  expect(ids(lane("审核中"))).toEqual(["C-6"]);
  // Finished stories are back in their own status lane, progress still shown.
  const done = lane("已完成");
  expect(ids(done)).toEqual(["C-3"]);
  expect(
    within(done).getByRole("link", { name: "子卡：已结束 2/2，全部结束" }),
  ).toBeTruthy();
  // Every card is in exactly one lane.
  const all = [...columns].flatMap((column) => ids(column as HTMLElement));
  expect(all).toHaveLength(CARDS.length);
  expect(new Set(all).size).toBe(all.length);
});

test("server lanes count and page the 需求 lane on their own", () => {
  const load = vi.fn();
  render(
    <Board
      cards={CARDS}
      projectId="p-1"
      lanes={{}}
      onLaneChange={() => {}}
      display={DEFAULT_CARD_DISPLAY}
      remote={{
        lanes: {
          story: { total: 12, held_total: 0, next_cursor: "s1" },
          in_progress: { total: 1, held_total: 0, next_cursor: null },
        },
        pending: false,
        load,
      }}
    />,
  );
  expect(count(lane("需求"))).toBe("12");
  expect(count(lane("进行中"))).toBe("1");
  fireEvent.click(
    within(lane("需求")).getByRole("button", { name: "加载更多需求卡片" }),
  );
  expect(load).toHaveBeenCalledWith("story");
});

test("the 需求 lane folds like the others and keeps the fold in this browser", async () => {
  const setBoardLane = vi.fn(async () => {});
  const api = fakeClient({
    cards: async () => ({ cards: CARDS }),
    preferences: async () => ({ board_collapsed_lanes: {} }),
    setBoardLane,
  });
  const first = render(
    <CardListPage client={api} projectId="p-1" view="board" />,
  );
  const fold = await screen.findByRole("button", { name: "折叠需求列" });
  fireEvent.click(fold);
  expect(lane("需求").className).toContain("board-column-collapsed");
  expect(screen.getByRole("button", { name: "展开需求列" }).textContent).toBe(
    "需求2",
  );
  expect(window.localStorage.getItem(storyLaneKey("p-1"))).toBe("true");
  expect(setBoardLane).not.toHaveBeenCalled();
  first.unmount();
  render(<CardListPage client={api} projectId="p-1" view="board" />);
  const strip = await screen.findByRole("button", { name: "展开需求列" });
  await act(async () => fireEvent.click(strip));
  expect(window.localStorage.getItem(storyLaneKey("p-1"))).toBe("false");
  expect(screen.getByRole("button", { name: "折叠需求列" })).toBeTruthy();
  expect(setBoardLane).not.toHaveBeenCalled();
});

test("the list groups and filters stories by the same lanes and shows child progress", async () => {
  window.localStorage.setItem(cardGroupingKey("p-1"), "status");
  const api = fakeClient({ cards: async () => ({ cards: CARDS }) });
  render(<CardListPage client={api} projectId="p-1" view="list" />);
  const story = await screen.findByRole("rowgroup", { name: "需求" });
  expect(
    within(story)
      .getAllByRole("link", { name: /^卡片 C-/ })
      .map((a) => a.textContent)
      .sort(),
  ).toEqual(["卡片 C-1", "卡片 C-2"]);
  expect(within(story).getByText("子卡 1/2")).toBeTruthy();
  const progressing = screen.getByRole("rowgroup", { name: "进行中" });
  expect(
    within(progressing)
      .getAllByRole("link", { name: /^卡片 C-/ })
      .map((a) => a.textContent),
  ).toEqual(["卡片 C-5"]);
  expect(
    within(screen.getByRole("rowgroup", { name: "已完成" })).getByText(
      "子卡 2/2",
    ),
  ).toBeTruthy();
  // The status filter offers 需求 first and narrows to the same cards.
  fireEvent.click(screen.getByRole("button", { name: "状态：全部" }));
  const storyOption = screen.getByRole("checkbox", { name: "需求" });
  expect(
    storyOption.compareDocumentPosition(
      screen.getByRole("checkbox", { name: "待整理" }),
    ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "进行中" }));
  fireEvent.keyDown(document, { key: "Escape" });
  expect(
    screen.getAllByRole("link", { name: /^卡片 C-/ }).map((a) => a.textContent),
  ).toEqual(["卡片 C-5"]);
  fireEvent.click(screen.getByRole("button", { name: "状态：进行中" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "进行中" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "需求" }));
  fireEvent.keyDown(document, { key: "Escape" });
  expect(
    screen
      .getAllByRole("link", { name: /^卡片 C-/ })
      .map((a) => a.textContent)
      .sort(),
  ).toEqual(["卡片 C-1", "卡片 C-2"]);
});
