import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Card, CardId, WorkItem, WorkItemId } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { expect, test } from "vitest";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { readCardsPage } from "./cards-page.js";

/**
 * C-966: a board's project-wide aggregates (template options, lane totals,
 * roles, story progress) are kept per cached command list of the table they
 * read. While nothing is written they are reused; any write to the table
 * replaces its list, so the next page reads them again and equals a page of
 * a fresh Store (empty caches) on the same database.
 */
test("C-966 page aggregates are reused between writes and follow every write to their tables", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-cards-lists-"));
  const dbPath = join(root, "cardigan.db");
  const store = Store.open({ dbPath });
  try {
    seedWebProject(store, root);
    const url = (query: string) =>
      new URL(`http://fixture/cards?view=summary&${query}`);
    const queries = [
      "mode=board&sort=updated&limit=10",
      "mode=board&sort=id&limit=10&role=reviewer",
      "mode=board&sort=priority&limit=10&template=dev",
      "sort=id&limit=50",
    ];
    const fresh = (query: string) => {
      const other = Store.open({ dbPath, migrate: false });
      try {
        return readCardsPage(other, project_id, url(query));
      } finally {
        other.close();
      }
    };
    const expectFresh = () => {
      for (const query of queries)
        expect(readCardsPage(store, project_id, url(query))).toEqual(
          fresh(query),
        );
    };
    expectFresh();

    // Nothing written: the same rows come back (kept, not re-read).
    const board = readCardsPage(store, project_id, url(queries[0] as string));
    const again = readCardsPage(store, project_id, url(queries[0] as string));
    expect(again.roles).toBe(board.roles);
    expect(again.templates).toBe(board.templates);
    expect(again).toEqual(board);

    const base = store.uow.read((tx) =>
      tx.cards.get(project_id, "C-1" as CardId),
    );
    const item = store.uow.read((tx) =>
      tx.work_items.list(project_id).find((w) => w.card_id === "C-2"),
    );
    if (!base || !item) throw new Error("Missing fixture");
    const putCard = (n: number, extra: Partial<Card>) =>
      store.uow.run((tx) =>
        tx.cards.put(project_id, {
          ...base,
          id: `C-${n}` as CardId,
          title: `Card ${n}`,
          ...extra,
        }),
      );

    // A new role: the role list and the role filter's lanes.
    store.uow.run((tx) =>
      tx.work_items.put(project_id, {
        ...item,
        id: "W-90" as WorkItemId,
        role_id: "designer",
      } as WorkItem),
    );
    expect(
      readCardsPage(store, project_id, url(queries[0] as string)).roles,
    ).toContain("designer");
    expectFresh();

    // A story with children: lanes, totals and its progress.
    putCard(91, { status: "in_progress", template: "story", story: {} });
    putCard(92, { status: "done", parent_card_id: "C-91" as CardId });
    expectFresh();
    const story = () =>
      readCardsPage(store, project_id, url("sort=id&limit=50")).cards.find(
        (c) => c.id === "C-91",
      );
    expect(story()?.story_progress).toEqual({ finished: 1, total: 1 });
    putCard(93, { status: "in_progress", parent_card_id: "C-91" as CardId });
    expect(story()?.story_progress).toEqual({ finished: 1, total: 2 });

    // A card moving lanes and a template no card used before.
    putCard(92, {
      status: "cancelled",
      parent_card_id: "C-91" as CardId,
      template: "design",
    });
    expect(story()?.story_progress).toEqual({ finished: 1, total: 2 });
    expectFresh();
    // A rolled-back write leaves the kept rows as they were.
    const before = readCardsPage(store, project_id, url(queries[0] as string));
    expect(() =>
      store.uow.run((tx) => {
        tx.cards.put(project_id, { ...base, status: "done" });
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(readCardsPage(store, project_id, url(queries[0] as string))).toEqual(
      before,
    );
    expectFresh();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
