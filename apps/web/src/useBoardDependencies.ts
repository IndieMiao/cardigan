import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { CardListItem } from "./api.js";
import {
  type HubLink,
  hubPaths,
  intersectBoxes,
  type LineBox,
  type LineEnd,
} from "./board-dependency-lines.js";
import type { BoardDependencyLine } from "./components/layout/BoardDependencyLayout.js";

/** Set on the card at the other end of a drawn line. */
export const RELATED_ATTRIBUTE = "data-dependency-related";

const boxOf = (element: Element): LineBox => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return { left, right, top, bottom };
};
const cardElement = (target: EventTarget | null) =>
  target instanceof Element
    ? target.closest<HTMLElement>("[data-card-id]")
    : null;

/** C-909: one line to draw, before choosing the card it is spread at. */
interface Edge {
  readonly from: string;
  readonly to: string;
  /** Story to child: dashed, no arrow (see `BoardDependencyLine.parent`). */
  readonly parent: boolean;
}
const edgeKey = (edge: Edge) =>
  `${edge.from}${edge.parent ? "~" : ">"}${edge.to}`;

/** The hovered card's prerequisites, dependents and (C-909) children. */
function hoverEdges(id: string, all: readonly CardListItem[]): Edge[] {
  const dependency = all.find((card) => card.id === id)?.dependency;
  return [
    ...(dependency?.predecessors ?? []).map((c) => ({
      from: c.id,
      to: id,
      parent: false,
    })),
    ...(dependency?.successors ?? []).map((c) => ({
      from: id,
      to: c.id,
      parent: false,
    })),
    ...all
      .filter((card) => card.parent_card_id === id)
      .map((card) => ({ from: id, to: card.id, parent: true })),
  ];
}

/**
 * C-909: while the board is narrowed to a story, the story's line to every
 * child and the dependency lines between its children.
 */
function storyEdges(story: string, all: readonly CardListItem[]): Edge[] {
  const children = all.filter((card) => card.parent_card_id === story);
  const ids = new Set(children.map((card) => card.id));
  return [
    ...children.map((card) => ({ from: story, to: card.id, parent: true })),
    ...children.flatMap((card) => [
      ...(card.dependency?.predecessors ?? [])
        .filter((c) => ids.has(c.id))
        .map((c) => ({ from: c.id, to: card.id, parent: false })),
      ...(card.dependency?.successors ?? [])
        .filter((c) => ids.has(c.id))
        .map((c) => ({ from: card.id, to: c.id, parent: false })),
    ]),
  ];
}

/**
 * C-659: while a board card is hovered or holds keyboard focus, lines to its
 * visible prerequisites and dependents, and (C-909) to its children. Nothing
 * is measured until then, so the board's first load is unchanged. C-909:
 * while the board is narrowed to a `story`, its lines to its children and
 * the lines between them show without hovering.
 *
 * A related card is "visible" when part of it shows inside its lane and the
 * board's scroll viewport. A card in a folded lane points at that lane's
 * strip; a card scrolled out of view, filtered out or not yet loaded gets no
 * line, so no line ever ends in empty space. Each line is one curve from
 * edge to edge (see `hubPaths`), drawn over the board. A hovered line is
 * spread at the hovered card; a story line at whichever end is a visible
 * card, the earlier one first.
 *
 * Call it from a component of its own: hovering then re-renders only the
 * lines, not the board.
 */
export function useBoardDependencies(
  board: RefObject<HTMLElement | null>,
  frame: RefObject<HTMLElement | null>,
  cards: readonly CardListItem[],
  story?: string,
): readonly BoardDependencyLine[] {
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const active = hovered ?? focused;
  const [lines, setLines] = useState<readonly BoardDependencyLine[]>([]);
  const drawn = useRef("");
  const marked = useRef<HTMLElement[]>([]);
  const latest = useRef(cards);
  latest.current = cards;
  /** The last draw ran before the board's frame was attached. */
  const missed = useRef(false);
  const live = Boolean(active || story);

  const draw = useCallback(() => {
    for (const element of marked.current)
      element.removeAttribute(RELATED_ATTRIBUTE);
    marked.current = [];
    const commit = (next: BoardDependencyLine[]) => {
      const key = next
        .map((line) => `${line.key}:${line.d}:${line.parent ? 1 : 0}`)
        .join("|");
      if (key === drawn.current) return;
      drawn.current = key;
      setLines(next);
    };
    const root = board.current,
      host = frame.current;
    missed.current = Boolean((active || story) && root && !host);
    if (!(active || story) || !root || !host) return commit([]);
    const tiles = new Map<string, HTMLElement>();
    for (const tile of root.querySelectorAll<HTMLElement>("[data-card-id]"))
      if (tile.dataset.cardId) tiles.set(tile.dataset.cardId, tile);
    const find = (id: string) => tiles.get(id);
    const all = latest.current;
    const origin = host.getBoundingClientRect(),
      viewport = boxOf(root);
    const local = (box: LineBox): LineBox => ({
      left: box.left - origin.left,
      right: box.right - origin.left,
      top: box.top - origin.top,
      bottom: box.bottom - origin.top,
    });
    const end = (box: LineBox, holder: Element | null): LineEnd => {
      const column = holder ? boxOf(holder) : box;
      return {
        box: local(box),
        column: {
          left: column.left - origin.left,
          right: column.right - origin.left,
        },
      };
    };
    const visible = (element: Element) => {
      let box: LineBox | null = boxOf(element);
      const lane = element.closest(".board-lane-cards");
      if (lane) box = intersectBoxes(box, boxOf(lane));
      return box && intersectBoxes(box, viewport);
    };
    /** A card's visible end on the board, if it shows. */
    const cardEnd = (id: string) => {
      const element = find(id);
      const box = element && visible(element);
      return element && box
        ? { element, end: end(box, element.closest(".board-column")) }
        : null;
    };
    /** A card not on the board: its folded lane's strip, if any. */
    const stripEnd = (id: string): LineEnd | null => {
      if (find(id)) return null;
      const status = all.find((card) => card.id === id)?.status;
      // A folded lane: point at its strip, level with the lane's count.
      const strip = [
          ...root.querySelectorAll<HTMLElement>(".board-column-collapsed"),
        ].find((lane) => lane.dataset.status === status),
        toggle = strip?.querySelector(".column-toggle"),
        count = strip?.querySelector(".board-column-count");
      if (!strip || !toggle || !count) return null;
      const { left, right } = boxOf(toggle),
        { top, bottom } = boxOf(count);
      const box = intersectBoxes({ left, right, top, bottom }, viewport);
      return box ? end(box, strip) : null;
    };

    type Link = HubLink & { readonly key: string; readonly parent: boolean };
    const hubs = new Map<string, { end: LineEnd; links: Link[] }>();
    const taken = new Set<string>();
    /** Adds `edge` at the visible card `hub`; false when it cannot show. */
    const add = (edge: Edge, hub: string, highlight: boolean) => {
      if (edge.from === edge.to) return true;
      const at = cardEnd(hub);
      if (!at) return false;
      const otherId = hub === edge.from ? edge.to : edge.from;
      const shown = cardEnd(otherId);
      // A hovered card's related cards light up even when the story already
      // drew the line between them.
      if (shown && highlight) {
        shown.element.setAttribute(RELATED_ATTRIBUTE, "");
        marked.current.push(shown.element);
      }
      const key = edgeKey(edge);
      if (taken.has(key)) return true;
      const other = shown?.end ?? stripEnd(otherId);
      if (!other) return true;
      taken.add(key);
      const group = hubs.get(hub) ?? { end: at.end, links: [] };
      hubs.set(hub, group);
      group.links.push({
        key,
        other,
        outgoing: hub === edge.from,
        parent: edge.parent,
        plain: edge.parent,
      });
      return true;
    };

    if (story)
      for (const edge of storyEdges(story, all))
        add(edge, edge.from, false) || add(edge, edge.to, false);
    if (active) {
      if (!find(active)) {
        // The card left the board (lane folded, filtered, refreshed away).
        setHovered(null);
        setFocused(null);
      } else if (cardEnd(active))
        for (const edge of hoverEdges(active, all)) add(edge, active, true);
    }
    const next: BoardDependencyLine[] = [];
    for (const { end: hub, links } of hubs.values()) {
      const paths = hubPaths(hub, links, local(viewport));
      links.forEach((link, i) => {
        next.push({
          key: link.key,
          d: paths[i] as string,
          ...(link.parent ? { parent: true } : {}),
        });
      });
    }
    commit(next);
  }, [active, story, board, frame]);

  // A new hover target or new card data re-measures; a no-op while nothing
  // is hovered or focused and the board is not narrowed to a story.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cards only trigger a redraw; draw reads the latest list.
  useLayoutEffect(draw, [draw, cards]);

  useEffect(() => {
    const root = board.current;
    if (!root) return;
    const over = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      setHovered(cardElement(event.target)?.dataset.cardId ?? null);
    };
    const leave = () => setHovered(null);
    const focusIn = (event: FocusEvent) =>
      setFocused(cardElement(event.target)?.dataset.cardId ?? null);
    const focusOut = (event: FocusEvent) => {
      if (
        !(event.relatedTarget instanceof Node) ||
        !root.contains(event.relatedTarget)
      )
        setFocused(null);
    };
    root.addEventListener("pointerover", over);
    root.addEventListener("pointerleave", leave);
    root.addEventListener("focusin", focusIn);
    root.addEventListener("focusout", focusOut);
    return () => {
      root.removeEventListener("pointerover", over);
      root.removeEventListener("pointerleave", leave);
      root.removeEventListener("focusin", focusIn);
      root.removeEventListener("focusout", focusOut);
    };
  }, [board]);

  // Follow the board's sideways scroll, every lane's own scroll, resizes and
  // the board's own re-renders (folding, more cards, refresh).
  useEffect(() => {
    const root = board.current;
    if (!live || !root) return;
    let frameId = 0;
    const schedule = () => {
      if (frameId) return;
      frameId = requestAnimationFrame(() => {
        frameId = 0;
        draw();
      });
    };
    // The board's frame wraps these lines, so its ref is only set after the
    // layout effect's first draw: a story's lines start here.
    if (missed.current) draw();
    root.addEventListener("scroll", schedule, { capture: true, passive: true });
    const resize =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(schedule);
    resize?.observe(root);
    const mutation =
      typeof MutationObserver === "undefined"
        ? undefined
        : new MutationObserver(schedule);
    mutation?.observe(root, { childList: true, subtree: true });
    return () => {
      root.removeEventListener("scroll", schedule, { capture: true });
      resize?.disconnect();
      mutation?.disconnect();
      cancelAnimationFrame(frameId);
    };
  }, [live, board, draw]);

  // Leave no highlight behind when the board unmounts.
  useEffect(
    () => () => {
      for (const element of marked.current)
        element.removeAttribute(RELATED_ATTRIBUTE);
    },
    [],
  );
  return lines;
}
