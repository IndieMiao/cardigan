import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Card, CardId, CardStatus, Event } from "@cardigan/domain";
import { newUlid, Store } from "@cardigan/store";
import { expect, test } from "vitest";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { readCardsPage } from "./cards-page.js";
import { HttpRejection } from "./http.js";

/**
 * C-1086: the board names how done cards ended and filters “实验待决定”.
 * KES-C-106's four versions: three replaced, the latest undecided; an
 * adopted and a given-up experiment, and a merged development card.
 */
test("experiment filter, lane fold count and outcomes on summary rows", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-experiment-filter-"));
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
          template: "experiment",
          template_version: 1,
          merge_policy: "none",
          ...extra,
        });
      const c = (n: number) => `C-${n}` as CardId;
      put(107, "done", { resolution: "superseded", superseded_by: c(111) });
      put(111, "done", {
        continues: c(107),
        resolution: "superseded",
        superseded_by: c(112),
      });
      put(112, "done", {
        continues: c(111),
        resolution: "superseded",
        superseded_by: c(113),
      });
      put(113, "done", { continues: c(112), resolution: "done" });
      put(120, "done", {
        resolution: "done",
        adoption: {
          card_id: c(121),
          mode: "redo",
          by: "human",
          at: "2026-12-27T00:00:00.000Z",
        },
      });
      put(121, "todo", { template: "story" });
      put(122, "done", {
        resolution: "done",
        abandoned: { by: "human", at: "2026-12-27T00:00:00.000Z" },
      });
      // C-1088: the owner answered “放弃” on the version review (不再做).
      put(126, "done", { resolution: "wontdo" });
      put(127, "done", { resolution: "duplicate" });
      // Still running: not an outcome yet. Not builtin: not an experiment.
      put(123, "in_progress");
      put(124, "done", { template: "dev", template_version: 2 });
      put(125, "done", { template: "dev", template_version: 2 });
      tx.events.append(project_id, {
        id: newUlid(Date.parse("2026-12-27T00:00:00.000Z"), new Uint8Array(10)),
        card_id: c(124),
        seq: tx.ids.nextEventSequence(project_id, c(124)),
        type: "card_merged",
        actor: { kind: "system", project_id },
        payload: { card_id: c(124) },
        created_at: "2026-12-27T00:00:00.000Z",
      } as Event);
    });
    const read = (query: string) =>
      readCardsPage(
        store,
        project_id,
        new URL(`http://fixture/cards?view=summary&sort=id&${query}`),
      );
    const ids = (query: string) => read(query).cards.map((card) => card.id);

    expect(ids("experiment=pending&limit=50")).toEqual(["C-113"]);
    expect(ids("experiment=adopted&limit=50")).toEqual(["C-120"]);
    expect(ids("experiment=abandoned&limit=50")).toEqual(["C-122", "C-126"]);
    expect(ids("experiment=superseded&limit=50")).toEqual([
      "C-107",
      "C-111",
      "C-112",
    ]);
    expect(() => read("experiment=maybe")).toThrow(HttpRejection);

    // The done lane counts the replaced versions it folds.
    const board = read("mode=board&limit=50");
    expect(board.lanes.done?.superseded_total).toBe(3);
    expect(board.lanes.in_progress?.superseded_total).toBe(0);
    // Filtered boards count the same cards.
    expect(
      read("mode=board&limit=50&experiment=pending").lanes.done,
    ).toMatchObject({ total: 1, superseded_total: 0 });

    const outcome = (id: string) =>
      board.cards.find((card) => card.id === id)?.outcome ?? null;
    expect(outcome("C-107")).toEqual({
      kind: "experiment_superseded",
      card_id: "C-111",
    });
    expect(outcome("C-113")).toEqual({ kind: "experiment_pending" });
    expect(outcome("C-120")).toEqual({
      kind: "experiment_adopted",
      card_id: "C-121",
    });
    expect(outcome("C-122")).toEqual({ kind: "experiment_abandoned" });
    expect(outcome("C-126")).toEqual({ kind: "experiment_abandoned" });
    expect(outcome("C-127")).toBeNull();
    expect(outcome("C-123")).toBeNull();
    expect(outcome("C-124")).toEqual({ kind: "merged" });
    expect(outcome("C-125")).toBeNull();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
