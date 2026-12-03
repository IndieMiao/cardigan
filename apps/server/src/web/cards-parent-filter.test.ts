import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Card, CardId, CardStatus } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { expect, test } from "vitest";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { readCardsPage } from "./cards-page.js";

/**
 * C-879: `parent=<story>` keeps the story card and its children only. Board
 * lane totals, list totals, pages and cursors all count the same cards.
 */
test("parent filter shows one story and its children, counted and paged consistently", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-parent-filter-"));
  const store = Store.open({ dbPath: ":memory:" });
  try {
    seedWebProject(store, root);
    store.uow.run((tx) => {
      const base = tx.cards.get(project_id, "C-1" as CardId);
      if (!base) throw new Error("Missing fixture");
      const put = (n: number, status: CardStatus, extra: Partial<Card> = {}) =>
        tx.cards.put(project_id, {
          ...base,
          id: `C-${n}` as CardId,
          title: `Card ${n}`,
          status,
          ...extra,
        });
      put(900, "in_progress", { template: "story", story: {} });
      put(901, "in_progress", { template: "story", story: {} });
      // C-900: 12 children, more than one page, across several lanes.
      for (let n = 0; n < 12; n += 1)
        put(910 + n, n < 7 ? "in_progress" : n < 10 ? "done" : "todo", {
          parent_card_id: "C-900" as CardId,
        });
      // Another story's child and an unrelated card stay out.
      put(930, "in_progress", { parent_card_id: "C-901" as CardId });
      put(931, "in_progress");
    });
    const read = (query: string) =>
      readCardsPage(
        store,
        project_id,
        new URL(`http://fixture/cards?view=summary&${query}`),
      );
    const expected = [
      "C-900",
      ...Array.from({ length: 12 }, (_, n) => `C-${910 + n}`),
    ];

    // List: total and every page together are exactly the story and children.
    const first = read("parent=C-900&sort=id&limit=5");
    expect(first.total_filtered).toBe(13);
    const listed: string[] = [];
    for (let page = 1; page <= 3; page += 1)
      listed.push(
        ...read(`parent=C-900&sort=id&limit=5&page=${page}`).cards.map(
          (c) => c.id,
        ),
      );
    expect(listed).toEqual(expected);
    // Summary rows name their parent, so the client can tell them apart.
    expect(first.cards.find((c) => c.id === "C-910")).toMatchObject({
      parent_card_id: "C-900",
    });
    expect(first.cards.find((c) => c.id === "C-900")).not.toHaveProperty(
      "parent_card_id",
    );
    // Combined with another filter, both apply.
    expect(
      read("parent=C-900&sort=id&limit=50&status=done").cards.map((c) => c.id),
    ).toEqual(["C-917", "C-918", "C-919"]);

    // Board: lane totals add up to the filtered total; cursors page each lane
    // within the parent scope until nothing is missed.
    const board = read("parent=C-900&mode=board&sort=id&limit=3");
    expect(board.total_filtered).toBe(13);
    expect(board.lanes.story?.total).toBe(1);
    expect(board.lanes.in_progress?.total).toBe(7);
    expect(board.lanes.done?.total).toBe(3);
    expect(board.lanes.todo?.total).toBe(2);
    expect(
      Object.values(board.lanes).reduce((n, lane) => n + lane.total, 0),
    ).toBe(13);
    const seen = new Set(board.cards.map((c) => c.id));
    for (const [lane, info] of Object.entries(board.lanes)) {
      let cursor = info.next_cursor;
      while (cursor) {
        const next = read(
          `parent=C-900&mode=board&sort=id&limit=3&status=${lane}&cursor=${encodeURIComponent(cursor)}`,
        );
        for (const card of next.cards) seen.add(card.id);
        cursor = next.lanes[lane]?.next_cursor ?? null;
      }
    }
    expect([...seen].sort()).toEqual([...expected].sort());

    // A cursor from another parent's scope is refused, not silently reused.
    const inProgress = board.lanes.in_progress?.next_cursor;
    expect(inProgress).toBeTruthy();
    expect(() =>
      read(
        `parent=C-901&mode=board&sort=id&limit=3&status=in_progress&cursor=${encodeURIComponent(inProgress ?? "")}`,
      ),
    ).toThrow();

    // Another story: itself and its own child only; an unknown id: nothing.
    expect(
      read("parent=C-901&sort=id&limit=50").cards.map((c) => c.id),
    ).toEqual(["C-901", "C-930"]);
    expect(read("parent=C-999&sort=id&limit=50").total_filtered).toBe(0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
