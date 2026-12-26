// @vitest-environment jsdom
/** C-1086: the done column names how each card ended and folds old experiment versions. */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CardListItem, CardOutcomeView } from "../api.js";
import { DEFAULT_CARD_DISPLAY } from "../card-display.js";
import { parseRoute } from "../route.js";
import { card, fakeClient } from "../testing/fixtures.js";
import { CardListPage } from "../views/CardListPage.js";
import { Board } from "./Board.js";
import { cardOutcomeLabel, inExperimentFilter } from "./CardOutcome.js";

if (!globalThis.ResizeObserver)
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView ??= () => {};
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.releasePointerCapture ??= () => {};
});
afterEach(() => {
  cleanup();
  window.location.hash = "";
});

const experimentInfo = {
  id: "experiment",
  title: "实验",
  version: 1,
  builtin: true,
};
const done = (
  id: string,
  title: string,
  outcome: CardOutcomeView | undefined,
  extra: Partial<CardListItem> = {},
): CardListItem => ({
  ...card,
  id,
  title,
  status: "done",
  template: "experiment",
  template_version: 1,
  template_info: experimentInfo,
  ...(outcome ? { outcome } : {}),
  ...extra,
});
const replaced = (id: string, by: string, title: string) =>
  done(
    id,
    title,
    { kind: "experiment_superseded", card_id: by },
    { resolution: "superseded", superseded_by: by },
  );

/** KES-C-106's four versions, plus an adopted, a given-up and a merged card. */
const DONE: readonly CardListItem[] = [
  replaced("C-107", "C-111", "实验 v1"),
  replaced("C-111", "C-112", "实验 v2"),
  replaced("C-112", "C-113", "实验 v3"),
  done("C-113", "实验 v4", { kind: "experiment_pending" }),
  done("C-120", "另一个实验", {
    kind: "experiment_adopted",
    card_id: "C-121",
  }),
  done("C-122", "放弃的实验", { kind: "experiment_abandoned" }),
  done(
    "C-124",
    "普通开发卡",
    { kind: "merged" },
    {
      template: "dev",
      template_version: 2,
      template_info: { id: "dev", title: "开发卡", version: 2, builtin: true },
    },
  ),
];

const tag = (tile: Element | null | undefined) =>
  tile?.querySelector("[data-template-tag]")?.textContent ?? null;

test("each series shows only its latest version; the replaced ones fold, closed, under the lane", () => {
  render(
    <Board
      cards={DONE}
      projectId="p-1"
      lanes={{}}
      onLaneChange={() => undefined}
      display={DEFAULT_CARD_DISPLAY}
    />,
  );
  const lane = screen.getByRole("region", { name: "已完成" });
  const fold = lane.querySelector("details");
  if (!fold) throw new Error("missing fold");
  expect(fold.open).toBe(false);
  expect(fold.querySelector("summary")?.textContent).toBe("已被取代 · 3 张");
  const inFold = [...fold.querySelectorAll(".board-card")];
  expect(inFold.map((tile) => tile.getAttribute("data-card-id"))).toEqual([
    "C-107",
    "C-111",
    "C-112",
  ]);
  expect(inFold.map(tag)).toEqual([
    "已被 C-111 取代",
    "已被 C-112 取代",
    "已被 C-113 取代",
  ]);
  // Said once: the head row's tag replaces the replaced-by icon badge.
  expect(within(inFold[0] as HTMLElement).queryByLabelText(/取代/u)).toBeNull();
  const shown = [...lane.querySelectorAll(".board-card")].filter(
    (tile) => !fold.contains(tile),
  );
  expect(
    shown.map((tile) => [tile.getAttribute("data-card-id"), tag(tile)]),
  ).toEqual([
    ["C-113", "实验·待你决定"],
    ["C-120", "实验·已采纳→C-121"],
    ["C-122", "实验·已放弃"],
    ["C-124", "已合并"],
  ]);
  fireEvent.click(within(fold).getByText("已被取代 · 3 张"));
  expect(fold.open).toBe(true);
});

test("the server's fold count wins over the loaded page; a running experiment keeps its plain tag", () => {
  const running = done("C-130", "进行中的实验", undefined, {
    status: "in_progress",
  });
  render(
    <Board
      cards={[...DONE.slice(2), running]}
      projectId="p-1"
      lanes={{}}
      onLaneChange={() => undefined}
      display={DEFAULT_CARD_DISPLAY}
      remote={{
        lanes: {
          done: { total: 7, superseded_total: 3, next_cursor: "next" },
          in_progress: { total: 1, next_cursor: null },
        },
        pending: false,
        load: () => undefined,
      }}
    />,
  );
  const lane = screen.getByRole("region", { name: "已完成" });
  expect(lane.querySelector("summary")?.textContent).toBe("已被取代 · 3 张");
  const progress = screen.getByRole("region", { name: "进行中" });
  expect(tag(progress.querySelector(".board-card"))).toBe("实验");
  expect(progress.querySelector("details")).toBeNull();
});

test("labels and the client-side filter follow the outcome", () => {
  expect(
    cardOutcomeLabel({ kind: "experiment_superseded", card_id: "C-9" }),
  ).toBe("已被 C-9 取代");
  expect(cardOutcomeLabel({ kind: "experiment_adopted", card_id: "C-9" })).toBe(
    "实验·已采纳→C-9",
  );
  expect(DONE.filter((c) => inExperimentFilter(c, "pending"))).toEqual([
    DONE[3],
  ]);
  expect(DONE.filter((c) => inExperimentFilter(c, ""))).toHaveLength(
    DONE.length,
  );
});

test("the board's 实验 filter asks the server for undecided experiments and lives in the route", async () => {
  window.location.hash = "#/p/p-1/cards?view=board";
  const read = vi.fn(
    async (
      _project: string,
      _filter: string,
      options: Readonly<Record<string, string>> = {},
    ) => ({
      project_id: "p-1",
      filter: "all" as const,
      counts: { total: DONE.length, needs_me: 0, agent: 0 },
      server_filtered: true,
      cards: DONE.filter((c) =>
        inExperimentFilter(c, options.experiment ?? ""),
      ),
    }),
  );
  render(
    <CardListPage
      client={fakeClient({ cards: read })}
      projectId="p-1"
      view="board"
    />,
  );
  await screen.findByText("普通开发卡");
  const filter = screen.getByRole("combobox", { name: "实验：全部" });
  fireEvent.pointerDown(filter, { button: 0, pointerType: "mouse" });
  expect(
    (await screen.findAllByRole("option")).map((option) => option.textContent),
  ).toEqual(["全部", "实验待决定", "实验已采纳", "实验已放弃", "实验已被取代"]);
  fireEvent.click(screen.getByRole("option", { name: "实验待决定" }));
  await waitFor(() => expect(screen.queryByText("普通开发卡")).toBeNull());
  expect(screen.getByText("实验 v4")).toBeTruthy();
  expect(read.mock.calls.at(-1)?.[2]).toMatchObject({ experiment: "pending" });
  expect(parseRoute(window.location.hash)).toMatchObject({
    kind: "cards",
    filters: { view: "board", experiment: "pending" },
  });
});

test("asked for the replaced versions themselves, the board does not fold them", () => {
  render(
    <Board
      cards={DONE.slice(0, 3)}
      projectId="p-1"
      lanes={{}}
      onLaneChange={() => undefined}
      display={DEFAULT_CARD_DISPLAY}
      foldSuperseded={false}
    />,
  );
  const lane = screen.getByRole("region", { name: "已完成" });
  expect(lane.querySelector("details")).toBeNull();
  expect(
    [...lane.querySelectorAll(".board-card")].map((tile) =>
      tile.getAttribute("data-card-id"),
    ),
  ).toEqual(["C-107", "C-111", "C-112"]);
});
