import type { Card, Delivery, Event, Run, WorkItem } from "../entities.js";
import { activeMergeFamilies } from "../merge-batch.js";
import { transition } from "../transitions.js";
import { attempt, type CommandDraft, ensure, unwrap } from "./core.js";
import { mergeContext } from "./merge.js";
import { latestMergeCheck } from "./merge-check-view.js";
import { deliverySeq, isPostDeliveryRun } from "./merge-fix-in-progress.js";
import { currentMergeExecutionFailure } from "./merge-noop.js";
import { supersedeCompletion } from "./merge-rework.js";
import {
  effectivePreMergeChecks,
  REVIEW_ISSUE_CHECK_LABEL,
} from "./pre-merge-check-view.js";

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
  const target = awaitingMergeTarget(d, card, item, completion);
  return target && !mergeInFlight(d, card, target)
    ? currentMergeExecutionFailure(d.state.events, card.id, target.id)
    : undefined;
}

export interface FixRedelivery {
  readonly run: Run;
  /** A Run woken after the current delivery, or PM's open 审核问题确认. */
  readonly reason: "post_delivery_run" | "review_issue_check";
}

/**
 * C-1051: a producer may deliver the fix while the card awaits merge, from a
 * Run woken after the current delivery (for example a PM's "fix it on this
 * card") or while PM holds 审核问题确认 on the current deliveries; otherwise
 * nothing. A merge check or batch in flight refuses it, as in C-854, with
 * its own reason so the author retries afterwards.
 */
export function fixRedelivery(
  d: CommandDraft,
  card: Card,
  item: WorkItem,
  completion: boolean,
): FixRedelivery | undefined {
  const target = awaitingMergeTarget(d, card, item, completion);
  if (!target) return undefined;
  const run = attempt(() => d.currentRun());
  if (!run.ok) return undefined;
  const current = d.state.deliveries
    .filter(
      (v) =>
        v.work_item_id === item.id &&
        v.kind !== "card_completion" &&
        v.status !== "superseded",
    )
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
  const since = current && deliverySeq(d.state.events, card.id, current);
  const reason =
    since !== undefined && isPostDeliveryRun(d.state, run.value, since)
      ? "post_delivery_run"
      : effectivePreMergeChecks(
            card,
            d.list("work_items"),
            d.list("deliveries"),
          ).some(
            (c) =>
              c.label === REVIEW_ISSUE_CHECK_LABEL && c.status !== "passed",
          )
        ? "review_issue_check"
        : undefined;
  if (!reason) return undefined;
  ensure(
    !mergeInFlight(d, card, target),
    "illegal_transition",
    "合并检查或合并批次正在进行，等它结束后再提交修复交付",
  );
  return { run: run.value, reason };
}

/** The current completion of an awaiting-merge card a producer may leave. */
function awaitingMergeTarget(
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
  return context.ok ? context.value.target : undefined;
}

/** A merge check queued or running, or an active batch holding the card. */
function mergeInFlight(
  d: CommandDraft,
  card: Card,
  target: Pick<Delivery, "id">,
): boolean {
  const check = latestMergeCheck(d.state.events, card.id, target.id);
  return (
    (check !== undefined && ["queued", "running"].includes(check.status)) ||
    activeMergeFamilies(d.state.events).some((b) =>
      b.members.some((m) => m.card_id === card.id),
    )
  );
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
  fix: FixRedelivery,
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
    {
      completion_id: target.id,
      run_id: fix.run.id,
      work_item_id: item.id,
      reason: fix.reason,
    },
    {
      type: "status_change",
      work_item_id: item.id,
      body: `待合并期间作者交付修复：完成申请 ${target.id} 作废，新交付重新审核并通过合并检查后才能合并`,
    },
  );
  return next;
}
