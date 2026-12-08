// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CardListItem, CardStatus, DependencyCard } from "../api.js";
import {
  curvePath,
  hubPaths,
  LINE_ARROW,
  LINE_SPREAD,
  type LineEnd,
  PARENT_RADIUS,
  roundedPath,
} from "../board-dependency-lines.js";
import { DEFAULT_CARD_DISPLAY } from "../card-display.js";
import { card } from "../testing/fixtures.js";
import { Board, type BoardLanes } from "./Board.js";

if (!globalThis.ResizeObserver)
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });

type Rect = { left: number; top: number; right: number; bottom: number };
/** Synthetic layout: card id → viewport box; everything else is the board. */
let rects: Record<string, Rect>;
let lane: Rect;
const BOARD: Rect = { left: 0, top: 0, right: 1400, bottom: 900 };
const STRIP: Rect = { left: 1300, top: 0, right: 1340, bottom: 900 };
const COUNT: Rect = { left: 1316, top: 40, right: 1324, bottom: 60 };
/** Lane columns: 334px wide (4px padding round 326px cards), 16px gaps. */
const COLUMNS: Record<string, Rect> = {
  todo: { left: -4, top: 0, right: 330, bottom: 900 },
  in_progress: { left: 346, top: 0, right: 680, bottom: 900 },
  review: { left: 696, top: 0, right: 1030, bottom: 900 },
  done: { left: 1292, top: 0, right: 1348, bottom: 900 },
};

beforeEach(() => {
  lane = { left: 0, top: 40, right: 1400, bottom: 900 };
  rects = {
    "C-1": { left: 0, top: 100, right: 326, bottom: 200 },
    "C-2": { left: 350, top: 100, right: 676, bottom: 200 },
    "C-3": { left: 700, top: 300, right: 1026, bottom: 400 },
    "C-4": { left: 350, top: 220, right: 676, bottom: 320 },
    "C-5": { left: 350, top: 500, right: 676, bottom: 600 },
  };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const element = this as HTMLElement;
      const box = element.dataset.cardId
        ? rects[element.dataset.cardId]
        : element.classList.contains("board-column")
          ? (COLUMNS[element.dataset.status ?? ""] ?? BOARD)
          : element.classList.contains("board-lane-cards")
            ? lane
            : element.classList.contains("column-toggle")
              ? STRIP
              : element.classList.contains("board-column-count")
                ? COUNT
                : BOARD;
      const { left, top, right, bottom } = box ?? {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
      };
      return {
        left,
        top,
        right,
        bottom,
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
        toJSON: () => ({}),
      } as DOMRect;
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ref = (id: string, status = "todo"): DependencyCard => ({
  id,
  title: id,
  status,
  satisfied: false,
});
function tile(
  id: string,
  status: CardStatus,
  predecessors: string[] = [],
  successors: string[] = [],
): CardListItem {
  return {
    ...card,
    id,
    title: `卡片 ${id}`,
    status,
    waiting_on: [],
    ...(predecessors.length || successors.length
      ? {
          dependency: {
            predecessors: predecessors.map((p) => ref(p)),
            successors: successors.map((s) => ref(s)),
            waiting_on: [],
            critical_path_length: 0,
          },
        }
      : {}),
  };
}

const CARDS = [
  tile("C-1", "todo", [], ["C-2"]),
  // C-9 is filtered out of the board; C-6 sits in the folded "done" lane.
  tile("C-2", "in_progress", ["C-1", "C-9"], ["C-3", "C-6", "C-5"]),
  tile("C-3", "review", ["C-2"]),
  tile("C-4", "in_progress"),
  tile("C-5", "in_progress", ["C-2"]),
  tile("C-6", "done", ["C-2"]),
];

function setup(
  cards = CARDS,
  lanes: BoardLanes = { done: true },
  story?: string,
) {
  const props = {
    projectId: "p-1",
    onLaneChange: () => {},
    display: DEFAULT_CARD_DISPLAY,
    storyFilter: story,
  };
  const view = render(<Board {...props} cards={cards} lanes={lanes} />);
  const board = screen.getByRole("region", { name: "看板" });
  const linkOf = (id: string) =>
    board.querySelector(
      `[data-card-id="${id}"] .card-tile-link`,
    ) as HTMLElement;
  const rerender = (next: BoardLanes) =>
    view.rerender(<Board {...props} cards={cards} lanes={next} />);
  return { ...view, board, linkOf, rerender };
}

function hover(target: Element, pointerType = "mouse") {
  const event = new MouseEvent("pointerover", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  fireEvent(target, event);
}
const svg = (container: HTMLElement) =>
  container.querySelector("[data-board-dependencies]");
const edges = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-edge]")].map((e) =>
    e.getAttribute("data-edge"),
  );
const endOf = (id: string, status: string): LineEnd => {
  const { left, right } = COLUMNS[status] as Rect;
  return { box: rects[id] as Rect, column: { left, right } };
};
const related = (board: HTMLElement) =>
  [...board.querySelectorAll("[data-dependency-related]")].map(
    (e) => (e as HTMLElement).dataset.cardId,
  );

test("the board draws no dependency lines by default", () => {
  const { container, board } = setup();
  expect(svg(container)).toBeNull();
  expect(related(board)).toEqual([]);
});

test("hovering a card draws lines to visible prerequisites and dependents, leaving clears them", () => {
  const { container, board, linkOf } = setup();
  hover(linkOf("C-2"));
  const lines = svg(container);
  expect(lines?.getAttribute("aria-hidden")).toBe("true");
  // C-9 is not on the board; C-6 points at the folded lane's strip.
  expect(edges(container)).toEqual([
    "C-1>C-2",
    "C-2>C-3",
    "C-2>C-6",
    "C-2>C-5",
  ]);
  expect(related(board).sort()).toEqual(["C-1", "C-3", "C-5"]);
  // Rendered after the board in its frame: the curves paint over the cards.
  expect(board.nextElementSibling).toBe(lines);
  const d = (key: string) =>
    container.querySelector(`[data-edge="${key}"]`)?.getAttribute("d") ?? "";
  const strip: LineEnd = {
    box: {
      left: STRIP.left,
      right: STRIP.right,
      top: COUNT.top,
      bottom: COUNT.bottom,
    },
    column: {
      left: COLUMNS.done?.left ?? 0,
      right: COLUMNS.done?.right ?? 0,
    },
  };
  expect(edges(container).map(d)).toEqual(
    hubPaths(
      endOf("C-2", "in_progress"),
      [
        { other: endOf("C-1", "todo"), outgoing: false },
        { other: endOf("C-3", "review"), outgoing: true },
        { other: strip, outgoing: true },
        { other: endOf("C-5", "in_progress"), outgoing: true },
      ],
      BOARD,
    ),
  );
  // C-673: each line carries its flowing dots on a path of the same shape.
  expect(
    [...container.querySelectorAll("[data-flow]")].map((e) => [
      e.getAttribute("data-flow"),
      e.getAttribute("d"),
    ]),
  ).toEqual(edges(container).map((key) => [key, d(key ?? "")]));
  // Every line is a single cubic Bézier: no straight runs, no corners.
  for (const key of edges(container) as string[])
    expect(d(key)).toMatch(/^M-?[\d.]+ -?[\d.]+C(-?[\d.]+ -?[\d.]+ ?){3}$/);
  // From the prerequisite's facing edge into the hovered card's left edge.
  expect(d("C-1>C-2")).toMatch(/^M326 150C/);
  expect(d("C-1>C-2")).toMatch(new RegExp(` ${350 - LINE_ARROW} -?[\\d.]+$`));
  // C-1 comes in on C-2's left, C-3 and the folded strip leave on its right,
  // so the same-lane C-5 bows out on the quieter left. Lines on one side
  // start apart, top to bottom in the order of the other ends' heights:
  // left C-1 (150), C-5 (550); right the strip (count at 50), C-3 (350).
  expect(d("C-1>C-2")).toMatch(new RegExp(` ${150 - LINE_SPREAD / 2}$`));
  expect(d("C-2>C-5")).toMatch(new RegExp(`^M350 ${150 + LINE_SPREAD / 2}C`));
  expect(d("C-2>C-6")).toMatch(new RegExp(`^M676 ${150 - LINE_SPREAD / 2}C`));
  expect(d("C-2>C-3")).toMatch(new RegExp(`^M676 ${150 + LINE_SPREAD / 2}C`));
  // Into the strip by its count, into C-3's left edge, round into C-5's
  // left edge.
  expect(d("C-2>C-6")).toMatch(new RegExp(` ${STRIP.left - LINE_ARROW} 50$`));
  expect(d("C-2>C-3")).toMatch(new RegExp(` ${700 - LINE_ARROW} 350$`));
  expect(d("C-2>C-5")).toMatch(new RegExp(` ${350 - LINE_ARROW} 550$`));
  // Moving to the gap or off the board removes every line and highlight.
  hover(board);
  expect(svg(container)).toBeNull();
  expect(related(board)).toEqual([]);
  hover(linkOf("C-2"));
  expect(svg(container)).not.toBeNull();
  fireEvent.pointerLeave(board);
  expect(svg(container)).toBeNull();
  expect(related(board)).toEqual([]);
});

test("a card without dependencies draws nothing; touch does not trigger hover", () => {
  const { container, linkOf } = setup();
  hover(linkOf("C-4"));
  expect(svg(container)).toBeNull();
  hover(linkOf("C-2"), "touch");
  expect(svg(container)).toBeNull();
});

test("keyboard focus shows the lines and blur hides them", () => {
  const { container, linkOf } = setup();
  act(() => linkOf("C-2").focus());
  expect(edges(container)).toContain("C-1>C-2");
  act(() => linkOf("C-2").blur());
  expect(svg(container)).toBeNull();
});

test("related cards scrolled out of their lane get no line", () => {
  rects["C-3"] = { left: 700, top: 905, right: 1026, bottom: 1005 };
  // Only 4px of C-1 shows at the top of its lane: treated as out of view.
  rects["C-1"] = { left: 0, top: 0, right: 326, bottom: 44 };
  const { container, board, linkOf } = setup();
  hover(linkOf("C-2"));
  expect(edges(container)).toEqual(["C-2>C-6", "C-2>C-5"]);
  expect(related(board)).toEqual(["C-5"]);
});

test("a partly visible card is joined at the middle of its visible part", () => {
  rects["C-3"] = { left: 700, top: 800, right: 1026, bottom: 1000 };
  const { container, linkOf } = setup();
  hover(linkOf("C-2"));
  const d = container.querySelector('[data-edge="C-2>C-3"]')?.getAttribute("d");
  expect(d).toMatch(/ 850$/);
});

test("lines follow scrolling and leave nothing behind when the lane folds", async () => {
  const { container, board, linkOf, rerender } = setup();
  hover(linkOf("C-2"));
  rects["C-3"] = { left: 700, top: 500, right: 1026, bottom: 600 };
  fireEvent.scroll(board.querySelector(".board-lane-cards") as Element);
  await waitFor(() =>
    expect(
      container.querySelector('[data-edge="C-2>C-3"]')?.getAttribute("d"),
    ).toMatch(/ 550$/),
  );
  // Folding the hovered card's lane removes it: no stale lines remain.
  rerender({ done: true, in_progress: true });
  await waitFor(() => expect(svg(container)).toBeNull());
  expect(related(board)).toEqual([]);
});

test("unrelated lanes folding while hovering redraws to the strip", async () => {
  const { container, linkOf, rerender } = setup(CARDS, {});
  hover(linkOf("C-2"));
  expect(edges(container)).toContain("C-2>C-3");
  rerender({ review: true });
  await waitFor(() =>
    expect(
      container.querySelector('[data-edge="C-2>C-3"]')?.getAttribute("d"),
    ).toMatch(new RegExp(`${STRIP.left - LINE_ARROW} 50$`)),
  );
});

/** C-909: story C-1 with children C-2, C-3 and C-6 (folded "done" lane). */
const child = (item: CardListItem, parent: string): CardListItem => ({
  ...item,
  parent_card_id: parent,
});
const STORY = [
  tile("C-1", "todo"),
  child(tile("C-2", "in_progress", [], ["C-3"]), "C-1"),
  child(tile("C-3", "review", ["C-2"]), "C-1"),
  tile("C-4", "in_progress"),
  child(tile("C-6", "done"), "C-1"),
];
const pathOf = (container: HTMLElement, key: string) =>
  container.querySelector(`[data-edge="${key}"]`)?.getAttribute("d") ?? "";
const parents = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-parent]")].map((e) =>
    e.getAttribute("data-edge"),
  );

test("a story filter keeps the story's lines to its children and between them, without hovering", async () => {
  const { container, board } = setup(STORY, { done: true }, "C-1");
  await waitFor(() => expect(edges(container)).toHaveLength(4));
  expect(edges(container)).toEqual([
    "C-1~C-2",
    "C-1~C-3",
    "C-1~C-6",
    "C-2>C-3",
  ]);
  expect(parents(container)).toEqual(["C-1~C-2", "C-1~C-3", "C-1~C-6"]);
  // Nothing is highlighted until a card is hovered.
  expect(related(board)).toEqual([]);
  const strip: LineEnd = {
    box: {
      left: STRIP.left,
      right: STRIP.right,
      top: COUNT.top,
      bottom: COUNT.bottom,
    },
    column: {
      left: COLUMNS.done?.left ?? 0,
      right: COLUMNS.done?.right ?? 0,
    },
  };
  expect(
    ["C-1~C-2", "C-1~C-3", "C-1~C-6"].map((key) => pathOf(container, key)),
  ).toEqual(
    hubPaths(
      endOf("C-1", "todo"),
      [
        { other: endOf("C-2", "in_progress"), outgoing: true, plain: true },
        { other: endOf("C-3", "review"), outgoing: true, plain: true },
        { other: strip, outgoing: true, plain: true },
      ],
      BOARD,
    ),
  );
  expect(pathOf(container, "C-2>C-3")).toEqual(
    hubPaths(
      endOf("C-2", "in_progress"),
      [{ other: endOf("C-3", "review"), outgoing: true }],
      BOARD,
    )[0],
  );
  // Parent lines leave the story's facing side near its bottom and run
  // through the gaps and below the cards into each child's facing side
  // (a folded lane's count at its middle); the neighbouring lane's C-2 is
  // joined straight across the gap. No arrow, no dots.
  expect(pathOf(container, "C-1~C-2")).toBe(
    curvePath([326, 172], "right", [350, 184], "left", BOARD, 0),
  );
  expect(pathOf(container, "C-1~C-3")).toBe(
    roundedPath(
      [
        [326, 178],
        [338, 178],
        [338, 440],
        [688, 440],
        [688, 384],
        [700, 384],
      ],
      PARENT_RADIUS,
    ),
  );
  expect(pathOf(container, "C-1~C-6")).toBe(
    roundedPath(
      [
        [326, 184],
        [332, 184],
        [332, 446],
        [1288, 446],
        [1288, 50],
        [1300, 50],
      ],
      PARENT_RADIUS,
    ),
  );
  const line = (key: string) =>
    container.querySelector(`[data-edge="${key}"]`) as SVGPathElement;
  expect(line("C-1~C-2").getAttribute("marker-end")).toBeNull();
  expect(line("C-2>C-3").getAttribute("marker-end")).toMatch(/^url\(#/);
  const flows = [...container.querySelectorAll("[data-flow]")].map((e) =>
    e.getAttribute("data-flow"),
  );
  expect(flows).toEqual(["C-2>C-3"]);
  // Leaving the board keeps them.
  fireEvent.pointerLeave(board);
  expect(edges(container)).toHaveLength(4);
});

test("hovering a card under a story filter highlights its related cards without doubling lines", async () => {
  const { container, board, linkOf } = setup(STORY, { done: true }, "C-1");
  await waitFor(() => expect(edges(container)).toHaveLength(4));
  hover(linkOf("C-2"));
  expect(edges(container)).toEqual([
    "C-1~C-2",
    "C-1~C-3",
    "C-1~C-6",
    "C-2>C-3",
  ]);
  expect(related(board)).toEqual(["C-3"]);
  hover(board);
  expect(related(board)).toEqual([]);
  expect(edges(container)).toHaveLength(4);
});

test("on the plain board, hovering a story shows its child lines and leaving clears them", () => {
  const { container, board, linkOf } = setup(STORY);
  expect(svg(container)).toBeNull();
  hover(linkOf("C-1"));
  expect(edges(container)).toEqual(["C-1~C-2", "C-1~C-3", "C-1~C-6"]);
  expect(parents(container)).toEqual(["C-1~C-2", "C-1~C-3", "C-1~C-6"]);
  expect(related(board).sort()).toEqual(["C-2", "C-3"]);
  // A child's own dependency lines are unchanged and not dashed.
  hover(linkOf("C-2"));
  expect(edges(container)).toEqual(["C-2>C-3"]);
  expect(parents(container)).toEqual([]);
  fireEvent.pointerLeave(board);
  expect(svg(container)).toBeNull();
});

test("a story scrolled out of view draws no child lines; children's dependencies stay", async () => {
  rects["C-1"] = { left: 0, top: 905, right: 326, bottom: 1005 };
  const { container } = setup(STORY, { done: true }, "C-1");
  await waitFor(() => expect(edges(container)).toEqual(["C-2>C-3"]));
});

test("a child scrolled out of view gets no line", async () => {
  rects["C-3"] = { left: 700, top: 905, right: 1026, bottom: 1005 };
  const { container } = setup(STORY, { done: true }, "C-1");
  await waitFor(() => expect(edges(container)).toEqual(["C-1~C-2", "C-1~C-6"]));
});

test("a story in a folded lane joins its visible children from the strip", async () => {
  const { container } = setup(STORY, { todo: true, done: true }, "C-1");
  await waitFor(() => expect(edges(container)).toHaveLength(3));
  // C-6 is folded too: neither end shows, so it has no line.
  expect([...edges(container)].sort()).toEqual([
    "C-1~C-2",
    "C-1~C-3",
    "C-2>C-3",
  ]);
  expect(pathOf(container, "C-1~C-2")).toMatch(
    // The strip stands for the todo lane, left of C-2 (the synthetic strip
    // box sits at the far right): from its count into C-2's left side near
    // its bottom.
    /^M1340 50C.* 350 184$/,
  );
  expect(pathOf(container, "C-1~C-3")).toMatch(/^M1340 50C.* 700 384$/);
});

test("story lines follow scrolling and folding without hovering", async () => {
  const { container, rerender } = setup(STORY, { done: true }, "C-1");
  await waitFor(() => expect(edges(container)).toHaveLength(4));
  rects["C-3"] = { left: 700, top: 500, right: 1026, bottom: 600 };
  fireEvent.scroll(container.querySelector(".board-lane-cards") as Element);
  await waitFor(() =>
    expect(pathOf(container, "C-1~C-3")).toMatch(/L700 584$/),
  );
  expect(pathOf(container, "C-2>C-3")).toMatch(
    new RegExp(` ${700 - LINE_ARROW} 550$`),
  );
  // Folding the children's lane moves both lines to its strip.
  rerender({ done: true, review: true });
  await waitFor(() =>
    expect(pathOf(container, "C-1~C-3")).toMatch(/L1300 50$/),
  );
  expect(pathOf(container, "C-2>C-3")).toMatch(
    new RegExp(` ${STRIP.left - LINE_ARROW} 50$`),
  );
  // Unfolding brings them back to the card.
  rerender({ done: true });
  await waitFor(() =>
    expect(pathOf(container, "C-1~C-3")).toMatch(/L700 584$/),
  );
});

test("a hover change measures the board once", () => {
  const { container, linkOf } = setup();
  const scan = vi.spyOn(Element.prototype, "querySelectorAll");
  const draws = () =>
    scan.mock.calls.filter(([selector]) => selector === "[data-card-id]")
      .length;
  hover(linkOf("C-2"));
  expect(edges(container)).toContain("C-1>C-2");
  expect(draws()).toBe(1);
  hover(linkOf("C-1"));
  expect(draws()).toBe(2);
});
