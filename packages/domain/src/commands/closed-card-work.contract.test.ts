import { describe, expect, test } from "vitest";
import type { Card, WorkItem } from "../entities.js";
import { recordMergePreparation, recordMergeResult } from "../index.js";
import { closedCardWorkPending, workItemSettled } from "./closed-card-work.js";
import { settleClosedCardWorkItems } from "./closed-card-work-sweep.js";
import type { CommandState } from "./core.js";
import { createCard, updateCard } from "./pm.js";
import { setProjectPreferences } from "./preferences.js";
import { system, systemMergeFixture } from "./system-merge/test-fixtures.js";
import { systemConfirmMerge } from "./system-merge.js";
import { markCardDone } from "./templates.js";
import { apply, fixture, human, id, ports, value } from "./test-fixtures.js";

const io = ports();

function withCard() {
  const base: CommandState = { ...fixture(), cards: [], work_items: [] };
  const created = value(
    createCard(
      base,
      human,
      {
        template_id: "general",
        title: "整理规则",
        goal: "写下规则",
        source: { kind: "quote", text: "请整理" },
      },
      io,
    ),
  );
  return { state: apply(base, created), card: created.data };
}

const item = (
  card: Card,
  n: number,
  kind: WorkItem["kind"],
  status: WorkItem["status"],
  required = false,
): WorkItem =>
  ({
    id: id("work_item", n),
    card_id: card.id,
    kind,
    role_id: kind === "produce" ? "coder" : "reviewer",
    title: `项 ${n}`,
    status,
    required,
    depends_on: [],
    completion_criteria: [],
    ...(kind === "verify"
      ? { target_work_item_id: id("work_item", 80), max_review_rounds: 5 }
      : {}),
  }) as WorkItem;

const closedEvents = (s: CommandState) =>
  s.events.filter((e) => e.type === "card_work_items_closed");
const statusOf = (s: CommandState, n: number) =>
  s.work_items.find((w) => w.id === id("work_item", n))?.status;

describe("C-1021 卡结束时名下工作项都处于终态", () => {
  test("marking a card done cancels its open optional items and keeps accepted or passed ones", () => {
    const { state, card } = withCard();
    const open: CommandState = {
      ...state,
      work_items: [
        item(card, 80, "produce", "accepted", true),
        item(card, 81, "produce", "in_progress"),
        item(card, 82, "produce", "blocked"),
        item(card, 83, "verify", "ready"),
        item(card, 84, "verify", "passed"),
        item(card, 85, "verify", "failed"),
        item(card, 86, "produce", "cancelled"),
      ],
    };
    const effect = value(
      markCardDone(open, human, { card_id: card.id, result: "完成" }, io),
    );
    const done = apply(open, effect);
    expect(done.cards.find((c) => c.id === card.id)?.status).toBe("done");
    expect(
      done.work_items
        .filter((w) => w.card_id === card.id)
        .every(workItemSettled),
    ).toBe(true);
    expect([80, 81, 82, 83, 84, 85, 86].map((n) => statusOf(done, n))).toEqual([
      "accepted",
      "cancelled",
      "cancelled",
      "cancelled",
      "passed",
      "cancelled",
      "cancelled",
    ]);
    // Only the item status changes; required flags stay as recorded.
    expect(
      done.work_items.find((w) => w.id === id("work_item", 81)),
    ).toMatchObject({ required: false, card_id: card.id });
    const [event] = closedEvents(done);
    expect(closedEvents(done)).toHaveLength(1);
    expect(event).toMatchObject({
      card_id: card.id,
      actor: { kind: "system" },
      payload: {
        card_id: card.id,
        card_status: "done",
        work_items: [
          { work_item_id: id("work_item", 81), previous_status: "in_progress" },
          { work_item_id: id("work_item", 82), previous_status: "blocked" },
          { work_item_id: id("work_item", 83), previous_status: "ready" },
          { work_item_id: id("work_item", 85), previous_status: "failed" },
        ],
      },
    });
    const entry = effect.timeline.find((t) => t.event_seq === event?.seq);
    expect(entry).toMatchObject({ type: "system", author: "system" });
    expect(entry?.body).toContain("随卡结束，记为取消");
    expect(entry?.body).toContain(`${id("work_item", 81)}（原为进行中）`);
    expect(closedCardWorkPending(done)).toBe(false);
  });

  test("a card whose items are all settled closes without an extra entry", () => {
    const { state, card } = withCard();
    const ready = {
      ...state,
      work_items: [item(card, 80, "produce", "accepted", true)],
    };
    const done = apply(
      ready,
      value(
        markCardDone(ready, human, { card_id: card.id, result: "完成" }, io),
      ),
    );
    expect(closedEvents(done)).toEqual([]);
  });

  test("cancelling a card leaves every item terminal, still through the card's own cancellation", () => {
    const { state, card } = withCard();
    const open: CommandState = {
      ...state,
      work_items: [
        item(card, 80, "produce", "in_progress", true),
        item(card, 84, "verify", "passed"),
        item(card, 83, "verify", "ready"),
      ],
    };
    const cancelled = apply(
      open,
      value(
        updateCard(open, human, { card_id: card.id, status: "cancelled" }, io),
      ),
    );
    expect(
      cancelled.work_items
        .filter((w) => w.card_id === card.id)
        .every(workItemSettled),
    ).toBe(true);
    expect(statusOf(cancelled, 84)).toBe("passed");
    expect(closedEvents(cancelled)).toEqual([]);
  });

  test("a merge that completes the card cancels its open optional items and keeps the merge record", async () => {
    const { f, completion } = await systemMergeFixture();
    f.commit({
      ok: true,
      value: {
        data: null,
        changes: f.state.cards.map((c) => ({
          collection: "cards" as const,
          entity: { ...c, flow_version: 5 },
        })),
        events: [],
        timeline: [],
        token_requests: [],
      },
    });
    f.commit(setProjectPreferences(f.state, human, { auto_merge: "on" }, f.io));
    const gated = (): CommandState => ({
      ...f.state,
      project_settings: { merge_gate_enabled: true },
    });
    const head = "a".repeat(40);
    f.commit(
      recordMergePreparation(
        gated(),
        system,
        {
          card_id: f.card.id,
          completion_id: completion.id,
          base_sha: head,
          noop: true,
        },
        f.io,
      ),
    );
    const q = gated().decisions.findLast(
      (q) => q.trigger === "merge_confirmation" && q.status === "open",
    );
    if (!q) throw new Error("Missing merge confirmation");
    f.commit(systemConfirmMerge(gated(), system, { decision_id: q.id }, f.io));
    // An optional reviewer that never ran (not part of the merge plan).
    const producer = f.state.work_items.find(
      (w) => w.card_id === f.card.id && w.kind === "produce",
    );
    const optional = {
      ...item(f.card, 91, "verify", "ready"),
      target_work_item_id: producer?.id,
    } as WorkItem;
    f.commit({
      ok: true,
      value: {
        data: null,
        changes: [{ collection: "work_items" as const, entity: optional }],
        events: [],
        timeline: [],
        token_requests: [],
      },
    });
    const deliveries = JSON.stringify(f.state.deliveries);
    const reviews = JSON.stringify(f.state.reviews);
    const decisions = JSON.stringify(f.state.decisions);
    f.commit(
      recordMergeResult(
        gated(),
        system,
        {
          card_id: f.card.id,
          completion_id: completion.id,
          result: {
            kind: "merged",
            merge_sha: head,
            previous_sha: head,
            noop: true,
          },
        },
        f.io,
      ),
    );
    expect(f.state.cards.find((c) => c.id === f.card.id)?.status).toBe("done");
    expect(statusOf(f.state, 91)).toBe("cancelled");
    expect(
      f.state.work_items
        .filter((w) => w.card_id === f.card.id)
        .every(workItemSettled),
    ).toBe(true);
    expect(f.state.events.some((e) => e.type === "card_merged")).toBe(true);
    expect(closedEvents(f.state)).toHaveLength(1);
    expect(JSON.stringify(f.state.deliveries)).toBe(deliveries);
    expect(JSON.stringify(f.state.reviews)).toBe(reviews);
    expect(JSON.stringify(f.state.decisions)).toBe(decisions);
  });
});

describe("C-1021 一次性收尾已结束卡的残留工作项", () => {
  function legacy() {
    const { state, card } = withCard();
    const other: Card = { ...card, id: id("card", 2), status: "in_progress" };
    const cancelled: Card = { ...card, id: id("card", 3), status: "cancelled" };
    const s: CommandState = {
      ...state,
      cards: [{ ...card, status: "done" }, other, cancelled],
      work_items: [
        item(card, 80, "produce", "accepted", true),
        item(card, 81, "produce", "in_progress"),
        item(card, 83, "verify", "in_progress"),
        item(other, 90, "produce", "in_progress", true),
        item(cancelled, 95, "verify", "waiting_decision"),
      ],
    };
    return { s, card, other, cancelled };
  }

  test("the system sweep settles items of done and cancelled cards only, once", () => {
    const { s, card, cancelled } = legacy();
    expect(closedCardWorkPending(s)).toBe(true);
    const before = JSON.stringify(s);
    const effect = value(settleClosedCardWorkItems(s, system, io));
    expect(JSON.stringify(s)).toBe(before);
    const next = apply(s, effect);
    expect([80, 81, 83, 90, 95].map((n) => statusOf(next, n))).toEqual([
      "accepted",
      "cancelled",
      "cancelled",
      "in_progress",
      "cancelled",
    ]);
    expect(closedEvents(next).map((e) => e.card_id)).toEqual([
      card.id,
      cancelled.id,
    ]);
    expect(
      effect.changes.every(
        (c) =>
          c.collection === "work_items" &&
          [81, 83, 95].map((n) => id("work_item", n)).includes(c.entity.id),
      ),
    ).toBe(true);
    expect(closedCardWorkPending(next)).toBe(false);
    const again = value(settleClosedCardWorkItems(next, system, io));
    expect(again.changes).toEqual([]);
    expect(again.events).toEqual([]);
  });

  test("the sweep is system-only", () => {
    const { s } = legacy();
    expect(settleClosedCardWorkItems(s, human, io).ok).toBe(false);
  });
});
