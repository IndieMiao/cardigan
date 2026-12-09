import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Card, CardId, CardStatus } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { expect, test } from "vitest";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { readCardsPage } from "./cards-page.js";

/**
 * C-869: unfinished story cards leave the execution lanes for their own
 * "story" lane; counts, pages and the status filter all use that lane, and
 * story rows carry their children's finished/total.
 */
test("unfinished stories form their own lane with child progress; execution lanes exclude them", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-story-lane-"));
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
      // Open stories in several statuses, one finished and one cancelled.
      put(901, "in_progress", { template: "story", story: {} });
      put(902, "in_progress", { template: "story", story: {} });
      put(903, "todo", { template: "story", story: {} });
      put(904, "done", { template: "story", story: {} });
      put(905, "cancelled", { template: "story", story: {} });
      // A story-template card without the story workflow stays put.
      put(906, "in_progress", { template: "story" });
      // C-901's children: one done, one cancelled, one in progress.
      put(911, "done", { parent_card_id: "C-901" as CardId });
      put(912, "cancelled", { parent_card_id: "C-901" as CardId });
      put(913, "in_progress", { parent_card_id: "C-901" as CardId });
      put(914, "done", { parent_card_id: "C-904" as CardId });
    });
    const read = (query: string) =>
      readCardsPage(
        store,
        project_id,
        new URL(`http://fixture/cards?view=summary&${query}`),
      );
    const laneOf = new Map<string, string>();
    const board = read("mode=board&sort=id&limit=10");
    for (const [lane, info] of Object.entries(board.lanes)) {
      const ids = read(`mode=board&sort=id&limit=50&status=${lane}`).cards.map(
        (c) => c.id,
      );
      // The lane count matches the cards actually listed in the lane.
      expect(ids).toHaveLength(info.total);
      for (const id of ids) laneOf.set(id, lane);
    }
    expect(Object.keys(board.lanes)[0]).toBe("story");
    expect(
      [...laneOf].filter(([, lane]) => lane === "story").map(([id]) => id),
    ).toEqual(["C-901", "C-902", "C-903"]);
    expect(laneOf.get("C-904")).toBe("done");
    expect(laneOf.get("C-905")).toBe("cancelled");
    expect(laneOf.get("C-906")).toBe("in_progress");
    expect(laneOf.get("C-913")).toBe("in_progress");
    // Every card sits in exactly one lane; totals add up to the filtered total.
    expect(laneOf.size).toBe(board.total_filtered);
    expect(
      Object.values(board.lanes).reduce((n, lane) => n + lane.total, 0),
    ).toBe(board.total_filtered);

    // Story rows carry finished (done + cancelled) of all children.
    const all = new Map(read("limit=50&sort=id").cards.map((c) => [c.id, c]));
    expect(all.get("C-901")?.story_progress).toEqual({ finished: 2, total: 3 });
    expect(all.get("C-902")?.story_progress).toEqual({ finished: 0, total: 0 });
    expect(all.get("C-904")?.story_progress).toEqual({ finished: 1, total: 1 });
    expect(all.get("C-906")).not.toHaveProperty("story_progress");
    expect(all.get("C-913")).not.toHaveProperty("story_progress");

    // The list's status filter uses the same lanes.
    const ids = (query: string) =>
      read(`limit=50&sort=id&${query}`).cards.map((c) => c.id);
    expect(ids("status=story")).toEqual(["C-901", "C-902", "C-903"]);
    const inProgress = ids("status=in_progress");
    expect(inProgress).toContain("C-906");
    expect(inProgress).not.toContain("C-901");
    expect(ids("status=done")).toContain("C-904");
    expect(ids("status=story,done")).toEqual(
      expect.arrayContaining(["C-901", "C-902", "C-903", "C-904"]),
    );
    expect(read("limit=50&status=in_progress").total_filtered).toBe(
      inProgress.length,
    );

    // The story lane pages with its own cursor.
    const first = read("mode=board&sort=id&limit=2");
    expect(first.lanes.story).toMatchObject({ total: 3 });
    expect(
      first.cards.filter((c) => laneOf.get(c.id) === "story").map((c) => c.id),
    ).toEqual(["C-901", "C-902"]);
    const next = read(
      `mode=board&sort=id&limit=2&status=story&cursor=${encodeURIComponent(first.lanes.story?.next_cursor ?? "")}`,
    );
    expect(next.cards.map((c) => c.id)).toEqual(["C-903"]);
    expect(next.lanes.story?.next_cursor).toBeNull();
    expect(() => read("status=epic")).toThrow();
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** C-937: summary rows count a story's unanswered checklist questions. */
test("story summary rows carry the unanswered question count; settled or non-story cards omit it", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-story-questions-"));
  const store = Store.open({ dbPath: ":memory:" });
  try {
    seedWebProject(store, root);
    store.uow.run((tx) => {
      const base = tx.cards.get(project_id, "C-1" as CardId);
      if (!base) throw new Error("Missing fixture");
      const q = (question: string) => ({
        question,
        recommended: "默认",
        impact: "影响",
      });
      const settled = {
        source: "answer" as const,
        value: "已答",
        entry_id: "C-1#1" as never,
      };
      const put = (n: number, extra: Partial<Card>) =>
        tx.cards.put(project_id, {
          ...base,
          id: `C-${n}` as CardId,
          title: `Card ${n}`,
          status: "in_progress",
          ...extra,
        });
      put(921, {
        template: "story",
        story: {
          question_groups: [
            {
              id: "C-921#1" as never,
              questions: [q("一"), { ...q("二"), resolution: settled }],
            },
            { id: "C-921#2" as never, questions: [q("三"), q("四")] },
          ],
        },
      });
      put(922, {
        template: "story",
        story: {
          question_groups: [
            {
              id: "C-922#1" as never,
              questions: [{ ...q("一"), resolution: settled }],
            },
          ],
        },
      });
      put(923, { template: "story", story: {} });
    });
    const all = new Map(
      readCardsPage(
        store,
        project_id,
        new URL("http://fixture/cards?view=summary&limit=50&sort=id"),
      ).cards.map((c) => [c.id, c]),
    );
    expect(all.get("C-921")).toHaveProperty("open_questions", 3);
    expect(all.get("C-922")).not.toHaveProperty("open_questions");
    expect(all.get("C-923")).not.toHaveProperty("open_questions");
    expect(all.get("C-1")).not.toHaveProperty("open_questions");
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
