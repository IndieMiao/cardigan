import type { Card, Event, WorkItem } from "../entities.js";
import { activeMergeFamilies } from "../merge-batch.js";
import { transition } from "../transitions.js";
import { attempt, type CommandDraft, unwrap } from "./core.js";
import { mergeContext } from "./merge.js";
import { latestMergeCheck } from "./merge-check-view.js";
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
  return currentMergeExecutionFailure(d.state.events, card.id, target.id);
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
