import { expect, test } from "vitest";
import {
  type Actor,
  canRecheckMerge,
  currentMergeExecutionFailure,
  MERGE_EXECUTION_REQUEUED,
  mergeAttention,
  mergeAwaitsNoCheck,
  recheckMerge,
  recordMergeResult,
} from "../index.js";
import { mergeFixture } from "./merge/test-fixtures.js";
import { human, now, value } from "./test-fixtures.js";

const system: Actor = { kind: "system", project_id: human.project_id };
const reason =
  "合并 C-1 在「同步源仓库」环节失败：超过 600 秒未返回，已中止该步骤。未发布未经检查的代码";
const later = (minutes: number) =>
  new Date(Date.parse(now) + minutes * 60_000).toISOString();

async function failedMerge() {
  const f = mergeFixture("auto");
  const { product, completion } = await f.accept();
  const failure = {
    card_id: f.card.id,
    completion_id: completion.id,
    result: { kind: "failed" as const, reason },
  };
  f.commit(recordMergeResult(f.state, system, failure, f.io));
  return { f, product, completion, failure };
}

test("C-854: a failed merge execution is run again without a new delivery; deliveries and reviews stay bound", async () => {
  const { f, completion, failure } = await failedMerge();
  const events = () => f.state.events;
  expect(
    currentMergeExecutionFailure(events(), f.card.id, completion.id)?.type,
  ).toBe("merge_failed");
  expect(mergeAwaitsNoCheck(events(), f.card.id, completion.id)).toBe(true);
  expect(canRecheckMerge(events(), f.card.id, completion.id)).toBe(true);
  // Only the human or an authorized host_ops may ask.
  expect(
    recheckMerge(f.state, f.actor(f.coder), { card_id: f.card.id }, f.io),
  ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  const deliveries = f.state.deliveries;
  const reviews = f.state.reviews;
  const effect = value(
    recheckMerge(f.state, human, { card_id: f.card.id }, f.io),
  );
  f.commit({ ok: true, value: effect });
  expect(effect.data).toEqual({
    completion_id: completion.id,
    status: "requeued",
  });
  expect(effect.events.map((e) => e.type)).toEqual([MERGE_EXECUTION_REQUEUED]);
  // Nothing bound to the completion changes; the card keeps waiting to merge.
  expect(effect.changes).toEqual([]);
  expect(f.state.deliveries).toEqual(deliveries);
  expect(f.state.reviews).toEqual(reviews);
  expect(f.state.cards[0]?.status).toBe("awaiting_merge");
  expect(
    currentMergeExecutionFailure(events(), f.card.id, completion.id),
  ).toBeUndefined();
  expect(mergeAwaitsNoCheck(events(), f.card.id, completion.id)).toBe(false);
  // Nothing left to requeue until the next failure.
  expect(canRecheckMerge(events(), f.card.id, completion.id)).toBe(false);
  expect(recheckMerge(f.state, human, { card_id: f.card.id }, f.io).ok).toBe(
    false,
  );
  // The same failure after the requeue is a new fact, recorded again once.
  const again = value(recordMergeResult(f.state, system, failure, f.io));
  f.commit({ ok: true, value: again });
  expect(again.events.map((e) => e.type)).toEqual(["merge_failed"]);
  expect(
    value(recordMergeResult(f.state, system, failure, f.io)).events,
  ).toEqual([]);
  expect(canRecheckMerge(events(), f.card.id, completion.id)).toBe(true);
});

test("C-854: after a failed merge execution the producer redelivers without a return for rework", async () => {
  const f = mergeFixture("auto");
  const { completion } = await f.accept();
  // Waiting to merge, no failure: a new delivery is still refused.
  await expect(f.deliver("code", "c".repeat(40))).rejects.toThrow(
    "Card is closed or awaiting merge",
  );
  f.commit(
    recordMergeResult(
      f.state,
      system,
      {
        card_id: f.card.id,
        completion_id: completion.id,
        result: { kind: "failed", reason },
      },
      f.io,
    ),
  );
  const next = await f.deliver("code", "c".repeat(40));
  // Out of the merge gate: derived from the work items like any redelivery.
  expect(f.state.cards[0]?.status).toBe("review");
  expect(f.state.deliveries.find((v) => v.id === completion.id)?.status).toBe(
    "superseded",
  );
  expect(
    f.state.events
      .filter((e) => e.type === "merge_failure_redelivered")
      .map((e) => e.payload),
  ).toEqual([
    expect.objectContaining({
      completion_id: completion.id,
      work_item_id: f.coder.work_item_id,
    }),
  ]);
  // The new version is reviewed and completed again before it can merge.
  expect(f.state.deliveries.find((v) => v.id === next.id)?.status).toBe(
    "submitted",
  );
  f.review(next);
  const request = await f.deliver("card_completion", next.subject.value);
  f.review(request);
  expect(f.state.cards[0]?.status).toBe("awaiting_merge");
  f.commit(
    recordMergeResult(
      f.state,
      system,
      {
        card_id: f.card.id,
        completion_id: request.id,
        result: {
          kind: "merged",
          merge_sha: "d".repeat(40),
          previous_sha: "e".repeat(40),
        },
      },
      f.io,
    ),
  );
  expect(f.state.cards[0]?.status).toBe("done");
});

test("C-854: a requeued failure no longer opens the merge gate for a redelivery", async () => {
  const { f } = await failedMerge();
  f.commit(recheckMerge(f.state, human, { card_id: f.card.id }, f.io));
  await expect(f.deliver("code", "c".repeat(40))).rejects.toThrow(
    "Card is closed or awaiting merge",
  );
});

test("C-854: merge attention names failed executions and ready merges that stopped advancing, with the next entry", async () => {
  const f = mergeFixture("auto");
  const { completion } = await f.accept();
  // A ready merge is fine for a while, then listed as not progressing.
  expect(mergeAttention(f.state, later(5))).toEqual([]);
  expect(mergeAttention(f.state, later(31))).toEqual([
    expect.objectContaining({
      card_id: f.card.id,
      completion_id: completion.id,
      kind: "not_progressing",
      since: now,
      waited_ms: 31 * 60_000,
      next_step: expect.stringContaining("host_ops_recheck_merge"),
    }),
  ]);
  f.commit(
    recordMergeResult(
      f.state,
      system,
      {
        card_id: f.card.id,
        completion_id: completion.id,
        result: { kind: "failed", reason },
      },
      f.io,
    ),
  );
  // A failure is listed at once, with its reason and both entries.
  expect(mergeAttention(f.state, later(1))).toEqual([
    {
      card_id: f.card.id,
      completion_id: completion.id,
      kind: "merge_failed",
      since: now,
      waited_ms: 60_000,
      reason,
      next_step: expect.stringMatching(
        /host_ops_recheck_merge.*submit_delivery/u,
      ),
    },
  ]);
  f.commit(recheckMerge(f.state, human, { card_id: f.card.id }, f.io));
  expect(mergeAttention(f.state, later(1))).toEqual([]);
  // A done card is never listed.
  f.commit(
    recordMergeResult(
      f.state,
      system,
      {
        card_id: f.card.id,
        completion_id: completion.id,
        result: {
          kind: "merged",
          merge_sha: "d".repeat(40),
          previous_sha: "e".repeat(40),
        },
      },
      f.io,
    ),
  );
  expect(mergeAttention(f.state, later(60))).toEqual([]);
});

test("C-854: a merge waiting for its confirmation is not listed as stopped", async () => {
  const f = mergeFixture("confirm");
  await f.accept();
  expect(mergeAttention(f.state, later(120))).toEqual([]);
});
