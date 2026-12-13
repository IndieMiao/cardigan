/**
 * M5.3 hash routes (plan §2: no routing library).
 *
 * Every URL the app produces must parse back, and anything else must fall
 * through to "no route" so the shell can send the reader to a real screen.
 */
import { expect, test } from "vitest";
import { parseRoute, routeHash } from "./route.js";

test("board, list and card routes round-trip", () => {
  for (const route of [
    { kind: "cards", projectId: "p-fictional" },
    {
      kind: "cards",
      projectId: "p-fictional",
      filters: { view: "list", status: "in_progress,review", card: "C-1" },
    },
    { kind: "board", projectId: "p-fictional" },
    { kind: "list", projectId: "p-fictional" },
    { kind: "needs-you", projectId: "p-fictional" },
    { kind: "snapshot", projectId: "p-fictional" },
    // C-983: the favorites page, `#/p/<project>/favorites`.
    { kind: "favorites", projectId: "p-fictional" },
    { kind: "execution", projectId: "p-fictional" },
    { kind: "activity", projectId: "p-fictional" },
    { kind: "release-notes", projectId: "p-fictional" },
    // C-885: the memory page with its view and the open entry.
    {
      kind: "memory",
      projectId: "p-fictional",
      filters: { view: "pending", entry: "art/palette" },
    },
    { kind: "card", projectId: "p-fictional", cardId: "C-1" },
    {
      kind: "card",
      projectId: "p-fictional",
      cardId: "C-1",
      anchor: "decision-Q-2",
    },
    {
      kind: "card",
      projectId: "p-fictional",
      cardId: "C-1",
      anchor: "entry-C-1#7",
    },
  ] as const) {
    expect(parseRoute(routeHash(route))).toEqual(route);
  }
  expect(routeHash({ kind: "cards", projectId: "p-fictional" })).toBe(
    "#/p/p-fictional/cards",
  );
  expect(routeHash({ kind: "board", projectId: "p-fictional" })).toBe(
    "#/p/p-fictional/board",
  );
  expect(
    routeHash({ kind: "card", projectId: "p-fictional", cardId: "C-1" }),
  ).toBe("#/p/p-fictional/cards/C-1");
  expect(
    routeHash({
      kind: "card",
      projectId: "p-fictional",
      cardId: "C-1",
      anchor: "decision-Q-2",
    }),
  ).toBe("#/p/p-fictional/cards/C-1?at=decision-Q-2");
});

test("C-132: legacy decision and human action anchors from old links still locate", () => {
  expect(parseRoute("#/p/p-1/cards/C-1?at=decision-q(2)")).toEqual({
    kind: "card",
    projectId: "p-1",
    cardId: "C-1",
    anchor: "decision-Q-2",
  });
  expect(
    parseRoute("#/p/p-1/cards/C-1?at=human-action-h%2812%29"),
  ).toMatchObject({ anchor: "human-action-H-12" });
  expect(parseRoute("#/p/p-1/cards/C-1?at=decision-q(02)")).toMatchObject({
    anchor: "decision-q(02)",
  });
});

test("identifiers are URL-encoded", () => {
  const hash = routeHash({ kind: "list", projectId: "p/with space" });
  expect(hash).toBe("#/p/p%2Fwith%20space/list");
  expect(parseRoute(hash)).toEqual({ kind: "list", projectId: "p/with space" });
});

test("unknown or incomplete hashes have no route", () => {
  for (const hash of [
    "",
    "#",
    "#/",
    "#/p/p-1",
    "#/p/p-1/not-a-view",
    "#/p//board",
    "#/projects/p-1/board",
    "#decision-q(2)",
  ]) {
    expect(parseRoute(hash), hash).toBeUndefined();
  }
});

test("a malformed escape does not throw", () => {
  expect(parseRoute("#/p/%E0%A4%A/board")).toBeUndefined();
});
