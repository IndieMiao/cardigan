import { memo, type RefObject } from "react";
import type { CardListItem } from "../api.js";
import { useBoardDependencies } from "../useBoardDependencies.js";
import { BoardDependencyLines } from "./layout/BoardDependencyLayout.js";

/**
 * C-659: the hover/focus dependency lines; C-909: with a `story`, its lines
 * to its children and between them stay drawn. Owns the hover state, so moving the
 * pointer across cards re-renders only this overlay, not the board. Render
 * it right after the board inside the board's frame, so the lines paint over
 * the cards (C-668).
 */
export const BoardDependencies = memo(function BoardDependencies({
  board,
  frame,
  cards,
  story,
}: {
  board: RefObject<HTMLElement | null>;
  frame: RefObject<HTMLElement | null>;
  cards: readonly CardListItem[];
  /** The story the board is narrowed to. */
  story?: string | undefined;
}) {
  const lines = useBoardDependencies(board, frame, cards, story);
  return lines.length > 0 ? <BoardDependencyLines lines={lines} /> : null;
});
