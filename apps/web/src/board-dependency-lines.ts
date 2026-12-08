/**
 * C-659 / C-668: geometry for the board's hover dependency lines. Boxes are
 * in the overlay's coordinate space.
 *
 * Every line is one cubic Bézier from the edge of one card straight to the
 * edge of the other. Cards in different lanes connect through their facing
 * sides (the right edge of the left card, the left edge of the right card);
 * cards in one lane bow out of the same side. Both ends leave the edge
 * horizontally, so the curve bends smoothly and the arrow points into the
 * card. The handles grow with the vertical distance too (design review
 * V-3201): neighbouring lanes swing out over the cards in an S, and one lane
 * arcs out over its neighbour, instead of running down the narrow gap
 * between lanes. Lines that meet the hovered card on one side are spread
 * along it.
 */
export interface LineBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** A card (or a folded lane's strip) and the lane column that holds it. */
export interface LineEnd {
  readonly box: LineBox;
  readonly column: { readonly left: number; readonly right: number };
}

/**
 * One line at the hovered card: to `other` when `outgoing`, else from it.
 * C-909: a `plain` line (story to child) has no arrow; between lanes it
 * bows below the cards (see `parentPath`).
 */
export interface HubLink {
  readonly other: LineEnd;
  readonly outgoing: boolean;
  readonly plain?: boolean;
}

export type Side = "left" | "right";

/** Arrowhead length; the path stops short so the tip touches the box edge. */
export const LINE_ARROW = 6;
/** Spacing between lines that meet the hovered card on the same side. */
export const LINE_SPREAD = 6;
/** Spread lines keep this far from the card's top and bottom corners. */
const SPREAD_INSET = 12;
/**
 * Handle length: the larger of half the horizontal span (between lanes
 * only) and a share of the vertical one, within [min, max]. A same-lane
 * loop bows out by ¾ of its handle; an S between neighbouring lanes swings
 * about ⅓ of its handle to either side.
 */
const HANDLE = {
  across: { min: 24, perHeight: 0.5, max: 200 },
  loop: { min: 24, perHeight: 0.35, max: 180 },
} as const;
/**
 * C-909 (design review V-3705): a plain line between lanes is routed through
 * the empty gaps, never along or through the cards it connects past: it
 * leaves its card's side facing the other card `PARENT_INSET` above the
 * bottom, drops down the column gap beside that card to below both cards,
 * runs across, rises in the column gap beside the other card and enters its
 * facing side `PARENT_INSET` above its bottom (the middle of a shorter box,
 * such as a folded lane's count), well clear of the dependency lines at the
 * cards' middles. Corners are rounded by `PARENT_RADIUS`.
 */
export const PARENT_INSET = 16;
/** The bottom run lies this far below the lower card, clear of lane footers. */
export const PARENT_DEPTH = 40;
/** Spacing between plain lines sharing a gap, a side or a bottom run. */
export const PARENT_STEP = 6;
export const PARENT_RADIUS = 6;
/** The clear gap between two lanes' cards (16px gap and 4px padding each). */
const LANE_GAP = 24;
/** A sliver smaller than this is treated as scrolled out of view. */
const MIN_VISIBLE = 8;

export function intersectBoxes(a: LineBox, b: LineBox): LineBox | null {
  const box = {
    left: Math.max(a.left, b.left),
    right: Math.min(a.right, b.right),
    top: Math.max(a.top, b.top),
    bottom: Math.min(a.bottom, b.bottom),
  };
  return box.right - box.left >= MIN_VISIBLE &&
    box.bottom - box.top >= MIN_VISIBLE
    ? box
    : null;
}

const middle = (box: LineBox) => (box.top + box.bottom) / 2;
const centre = (box: LineBox) => (box.left + box.right) / 2;
const round = (value: number) => Math.round(value * 10) / 10;
const outward = (side: Side) => (side === "right" ? 1 : -1);
const opposite = (side: Side): Side => (side === "right" ? "left" : "right");
const edge = (box: LineBox, side: Side) =>
  side === "right" ? box.right : box.left;
const sameLane = (a: LineEnd, b: LineEnd) =>
  Math.abs(a.column.left - b.column.left) < 1;

/** See `HANDLE`. */
export function handleLength(dx: number, dy: number, loop: boolean): number {
  const rule = loop ? HANDLE.loop : HANDLE.across;
  const wanted = Math.max(
    loop ? 0 : Math.abs(dx) / 2,
    Math.min(Math.abs(dy) * rule.perHeight, rule.max),
  );
  return Math.max(wanted, rule.min);
}

/**
 * Which side of each card the line uses. Different lanes face each other;
 * one lane bows out on the `prefer`red side, or on the other one when the
 * preferred bow would leave the board's visible area and the other would
 * not; when neither fits, on the side with more room.
 */
export function linkSides(
  hub: LineEnd,
  other: LineEnd,
  viewport: LineBox,
  prefer: Side = "right",
): { readonly hub: Side; readonly other: Side } {
  if (sameLane(hub, other)) {
    const bow =
      (handleLength(0, middle(hub.box) - middle(other.box), true) * 3) / 4 +
      LINE_ARROW / 2;
    const room = {
      right: viewport.right - Math.max(hub.box.right, other.box.right),
      left: Math.min(hub.box.left, other.box.left) - viewport.left,
    };
    const spare = opposite(prefer);
    const side =
      room[prefer] >= bow || (room[spare] < bow && room[prefer] >= room[spare])
        ? prefer
        : spare;
    return { hub: side, other: side };
  }
  return hub.column.left < other.column.left
    ? { hub: "right", other: "left" }
    : { hub: "left", other: "right" };
}

/**
 * `count` heights along a box's side, `LINE_SPREAD` apart and centred on its
 * middle; squeezed together when the box is too short to fit them.
 */
export function spreadAnchors(box: LineBox, count: number): number[] {
  const centre = middle(box);
  if (count <= 1) return [centre];
  const room = Math.max(box.bottom - box.top - 2 * SPREAD_INSET, 0);
  const step = Math.min(LINE_SPREAD, room / (count - 1));
  return Array.from(
    { length: count },
    (_, i) => centre + (i - (count - 1) / 2) * step,
  );
}

type Point = readonly [number, number];

/**
 * A cubic from `start` (on a card edge facing `startSide`) to `arrow` short
 * of `end` (on an edge facing `endSide`). Both handles are horizontal and
 * point out of their card. Handles are cut back at the edges of `bounds`, so
 * the curve (inside its control points' hull) never leaves it.
 */
export function curvePath(
  start: Point,
  startSide: Side,
  end: Point,
  endSide: Side,
  bounds?: { readonly left: number; readonly right: number },
  arrow = LINE_ARROW,
): string {
  const [x0, y0] = start;
  const x3 = end[0] + outward(endSide) * arrow,
    y3 = end[1];
  const handle = handleLength(x3 - x0, y3 - y0, startSide === endSide);
  const clamp = (x: number) =>
    bounds ? Math.min(Math.max(x, bounds.left), bounds.right) : x;
  const x1 = clamp(x0 + outward(startSide) * handle),
    x2 = clamp(x3 + outward(endSide) * handle);
  const p = (x: number, y: number) => `${round(x)} ${round(y)}`;
  return `M${p(x0, y0)}C${p(x1, y0)} ${p(x2, y3)} ${p(x3, y3)}`;
}

/**
 * An orthogonal path through `points` (each step horizontal or vertical) with
 * its corners rounded by up to `radius`, never more than half of either step.
 */
export function roundedPath(points: readonly Point[], radius: number): string {
  const p = (x: number, y: number) => `${round(x)} ${round(y)}`;
  const [first, ...rest] = points as [Point, ...Point[]];
  let d = `M${p(...first)}`;
  rest.forEach((corner, n) => {
    const before = points[n] as Point,
      after = points[n + 2];
    if (!after) {
      d += `L${p(...corner)}`;
      return;
    }
    const lengthIn = Math.hypot(corner[0] - before[0], corner[1] - before[1]),
      lengthOut = Math.hypot(after[0] - corner[0], after[1] - corner[1]);
    const r = Math.min(radius, lengthIn / 2, lengthOut / 2);
    const towards = (from: Point, to: Point, length: number): Point =>
      length === 0
        ? from
        : [
            from[0] + ((to[0] - from[0]) / length) * r,
            from[1] + ((to[1] - from[1]) / length) * r,
          ];
    const enter = towards(corner, before, lengthIn),
      leave = towards(corner, after, lengthOut);
    d += `L${p(...enter)}Q${p(...corner)} ${p(...leave)}`;
  });
  return d;
}

/**
 * `count` positions across a lane gap, `PARENT_STEP` apart (closer when they
 * do not fit) and centred in it, from the card at `edge` facing `outwards`;
 * position 0 is nearest the card.
 */
function channels(edge: number, outwards: number, count: number): number[] {
  const span = Math.min(LANE_GAP / 2, PARENT_STEP * (count - 1));
  const step = count > 1 ? span / (count - 1) : 0;
  return Array.from(
    { length: count },
    (_, n) => edge + outwards * (LANE_GAP / 2 - span / 2 + n * step),
  );
}

type Route =
  | { readonly points: readonly Point[] }
  | { readonly direct: readonly [Point, Point] };

/**
 * C-909: the route of every plain link of `hub` to another lane (`below`),
 * from the hub to the other end; see `hubPaths`.
 */
function parentRoutes(
  hub: LineEnd,
  links: readonly HubLink[],
  below: readonly boolean[],
  sides: readonly { readonly hub: Side; readonly other: Side }[],
  viewport: LineBox,
): (Route | undefined)[] {
  const routes = new Array<Route | undefined>(links.length);
  const from = centre(hub.box);
  for (const side of ["left", "right"] as const) {
    const out = outward(side);
    // Nearest first; one lane's cards top to bottom.
    const at = links
      .map((link, i) => ({ i, box: link.other.box }))
      .filter(({ i }) => below[i] && sides[i]?.hub === side)
      .sort(
        (a, b) =>
          Math.abs(centre(a.box) - from) - Math.abs(centre(b.box) - from) ||
          a.box.bottom - b.box.bottom,
      );
    const count = at.length;
    if (!count) continue;
    // Each runs deeper than the one before it.
    const floors: number[] = [];
    at.forEach(({ box }, n) => {
      const wanted = Math.max(hub.box.bottom, box.bottom) + PARENT_DEPTH;
      const previous = floors[n - 1];
      floors[n] = Math.min(
        previous === undefined
          ? wanted
          : Math.max(wanted, previous + PARENT_STEP),
        viewport.bottom - 1,
      );
    });
    // At the hub the deepest leaves lowest and drops nearest the card.
    const lowest = Math.max(middle(hub.box), hub.box.bottom - PARENT_INSET);
    const room = lowest - Math.min(lowest, middle(hub.box) + PARENT_STEP);
    const rise = count > 1 ? Math.min(PARENT_STEP, room / (count - 1)) : 0;
    const drops = channels(edge(hub.box, side), out, count);
    // Beside the other end, the deepest of those sharing a gap rises nearest
    // its card.
    const rises: number[] = [];
    const gaps = new Map<number, number[]>();
    at.forEach(({ box }, n) => {
      const key = Math.round(edge(box, opposite(side)));
      gaps.set(key, [...(gaps.get(key) ?? []), n]);
    });
    for (const [x, shared] of gaps) {
      const xs = channels(x, -out, shared.length);
      [...shared].reverse().forEach((n, m) => {
        rises[n] = xs[m] as number;
      });
    }
    at.forEach(({ i, box }, n) => {
      const k = count - 1 - n;
      const y0 = lowest - k * rise,
        y1 = Math.max(middle(box), box.bottom - PARENT_INSET);
      const x0 = edge(hub.box, side),
        x1 = edge(box, opposite(side));
      const drop = drops[k] as number,
        up = rises[n] as number,
        floor = floors[n] as number;
      routes[i] =
        (up - drop) * out < 2 * PARENT_RADIUS
          ? {
              direct: [
                [x0, y0],
                [x1, y1],
              ],
            }
          : {
              points: [
                [x0, y0],
                [drop, y0],
                [drop, floor],
                [up, floor],
                [up, y1],
                [x1, y1],
              ],
            };
    });
  }
  return routes;
}

/**
 * The path of every link of the hovered card `hub`, in the given order.
 * Same-lane links bow out on the side fewer other-lane links use (the right
 * on a tie), so they cross as few other lines as possible. Links
 * meeting the hub on one side are spread along it, ordered by the other
 * end's height so that neighbouring lines do not cross at the hub; the
 * other end always takes the middle of its card's side. Plain links to
 * another lane are routed through the gaps instead (see `PARENT_INSET`);
 * those on one side of the hub nest: the farther the other end, the lower
 * it leaves the hub, the nearer the hub it drops and the deeper it runs, so
 * no two of them cross or overlap. Into neighbouring lanes, with no lane
 * between to pass, a plain line crosses the gap directly.
 */
export function hubPaths(
  hub: LineEnd,
  links: readonly HubLink[],
  viewport: LineBox,
): string[] {
  const below = links.map(
    (link) => Boolean(link.plain) && !sameLane(hub, link.other),
  );
  const across = links
    .filter((link, i) => !below[i] && !sameLane(hub, link.other))
    .map((link) => linkSides(hub, link.other, viewport).hub);
  const count = (side: Side) => across.filter((s) => s === side).length;
  const prefer = count("left") < count("right") ? "left" : "right";
  const sides = links.map((link) =>
    linkSides(hub, link.other, viewport, prefer),
  );
  const anchors = new Array<number>(links.length);
  for (const side of ["left", "right"] as const) {
    const at = links
      .map((link, i) => ({ i, y: middle(link.other.box) }))
      .filter(({ i }) => sides[i]?.hub === side && !below[i])
      .sort((a, b) => a.y - b.y);
    const ys = spreadAnchors(hub.box, at.length);
    at.forEach(({ i }, n) => {
      anchors[i] = ys[n] as number;
    });
  }
  const routes = parentRoutes(hub, links, below, sides, viewport);
  return links.map((link, i) => {
    const side = sides[i] as { hub: Side; other: Side };
    const other = link.other.box;
    const route = routes[i];
    if (route && "points" in route)
      return roundedPath(
        link.outgoing ? route.points : [...route.points].reverse(),
        PARENT_RADIUS,
      );
    if (route) {
      const [atHub, atOther] = route.direct;
      return link.outgoing
        ? curvePath(atHub, side.hub, atOther, side.other, viewport, 0)
        : curvePath(atOther, side.other, atHub, side.hub, viewport, 0);
    }
    const atHub: Point = [edge(hub.box, side.hub), anchors[i] as number],
      atOther: Point = [edge(other, side.other), middle(other)];
    const arrow = link.plain ? 0 : LINE_ARROW;
    return link.outgoing
      ? curvePath(atHub, side.hub, atOther, side.other, viewport, arrow)
      : curvePath(atOther, side.other, atHub, side.hub, viewport, arrow);
  });
}
