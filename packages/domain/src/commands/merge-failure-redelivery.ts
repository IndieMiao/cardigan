import type { Card, Event, Run, WorkItem } from "../entities.js";
import { activeMergeFamilies } from "../merge-batch.js";
import { transition } from "../transitions.js";
import { attempt, type CommandDraft, unwrap } from "./core.js";
import { mergeContext } from "./merge.js";
import { latestMergeCheck } from "./merge-check-view.js";
import { deliverySeq, isPostDeliveryRun } from "./merge-fix-in-progress.js";
import { currentMergeExecutionFailure } from "./merge-noop.js";
import { supersedeCompletion } from "./merge-rework.js";

/**
 * C-854: the failed merge execution a producer of this card may redeliver
 * over without a return for rework, or nothing. Only an awaiting-merge card
 * whose current completion's last merge attempt failed (nothing followed it),
 * whose latest check is not queued or running and that no active batch
 * family holds.
 */
export function failedMergeRedelivery(
  d: CommandDraft,
  card: Card,
  item: WorkItem,
  completion: boolean,
): Event | undefined {
  const target = redeliverableMerge(d, card, item, completion);
  return target
    ? currentMergeExecutionFailure(d.state.events, card.id, target.id)
    : undefined;
}

/**
 * C-1051: the post-delivery Run (for example a PM's "fix it on this card")
 * a producer redelivers from while the card awaits merge, under the same
 * conditions as C-854; otherwise nothing.
 */
export function fixRedelivery(
  d: CommandDraft,
  card: Card,
  item: WorkItem,
  completion: boolean,
): Run | undefined {
  if (!redeliverableMerge(d, card, item, completion)) return undefined;
  const current = d.state.deliveries
    .filter(
      (v) =>
        v.work_item_id === item.id &&
        v.kind !== "card_completion" &&
        v.status !== "superseded",
    )
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
  const since = current && deliverySeq(d.state.events, card.id, current);
  const run = attempt(() => d.currentRun());
  return since !== undefined &&
    run.ok &&
    isPostDeliveryRun(d.state, run.value, since)
    ? run.value
    : undefined;
}

/** The current completion of an awaiting-merge card a producer may leave. */
function redeliverableMerge(
  d: CommandDraft,
  card: Card,
  item: WorkItem,
  completion: boolean,
) {
  if (
    completion ||
    d.tool !== "submit_delivery" ||
    card.status !== "awaiting_merge" ||
    item.kind !== "produce" ||
    item.card_id !== card.id
  )
    return undefined;
  const context = attempt(() => mergeContext(d.state, card.id));
  if (!context.ok) return undefined;
  const target = context.value.target;
  const check = latestMergeCheck(d.state.events, card.id, target.id);
  if (
    (check && ["queued", "running"].includes(check.status)) ||
    activeMergeFamilies(d.state.events).some((b) =>
      b.members.some((m) => m.card_id === card.id),
    )
  )
    return undefined;
  return target;
}

/**
 * Leave the merge gate for the redelivery: the failed completion is
 * superseded (its acceptance resets, as on a conflict) and the card returns
 * to `in_progress`; the new delivery then goes through review, completion and
 * the merge check again. Returns the reopened card.
 */
export function reopenFailedMerge(
  d: CommandDraft,
  card: Card,
  item: WorkItem,
  failure: Event,
): Card {
  const { target } = mergeContext(d.state, card.id);
  supersedeCompletion(d, card, target);
  const next: Card = {
    ...card,
    status: unwrap(
      transition("card", card.status, "merge_failure_redelivered"),
    ),
  };
  d.put("cards", next);
  d.emit(
    "merge_failure_redelivered",
    card.id,
    {
      completion_id: target.id,
      failure_event_id: failure.id,
      work_item_id: item.id,
    },
    {
      type: "status_change",
      work_item_id: item.id,
      body: `合并执行失败后作者重新交付：完成申请 ${target.id} 作废，新交付重新审核并通过合并检查后才能合并`,
    },
  );
  return next;
}

/**
 * C-1051: the same exit for a fix delivered while the card awaited merge.
 * The old completion is superseded and the new delivery is reviewed,
 * completed and checked again before anything merges.
 */
export function reopenFixedMerge(
  d: CommandDraft,
  card: Card,
  item: WorkItem,
  run: Run,
): Card {
  const { target } = mergeContext(d.state, card.id);
  supersedeCompletion(d, card, target);
  const next: Card = {
    ...card,
    status: unwrap(transition("card", card.status, "fix_redelivered")),
  };
  d.put("cards", next);
  d.emit(
    "merge_fix_redelivered",
    card.id,
    { completion_id: target.id, run_id: run.id, work_item_id: item.id },
    {
      type: "status_change",
      work_item_id: item.id,
      body: `待合并期间作者交付修复：完成申请 ${target.id} 作废，新交付重新审核并通过合并检查后才能合并`,
    },
  );
  return next;
}
