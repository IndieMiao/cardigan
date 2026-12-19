import type { Delivery, Run } from "../entities.js";
import { eventById, eventsOfType } from "../event-index.js";
import type { CardId } from "../ids.js";
import { prechecks } from "../precheck.js";
import { originalRunTrigger } from "../run-trigger.js";
import type { CommandState } from "./core.js";

type FixState = Pick<
  CommandState,
  "project_id" | "assignments" | "runs" | "deliveries" | "events"
>;

const ACTIVE_RUN: ReadonlySet<Run["status"]> = new Set([
  "queued",
  "dispatched",
  "acked",
  "running",
]);

/** The first event of each payload ID of one type on the card. */
function firstSeq(
  events: CommandState["events"],
  type: string,
  card_id: CardId,
  key: string,
): Map<string, number> {
  const seqs = new Map<string, number>();
  for (const e of eventsOfType(events, type)) {
    const id = (e.payload as Record<string, unknown> | null)?.[key];
    if (e.card_id === card_id && typeof id === "string" && !seqs.has(id))
      seqs.set(id, e.seq);
  }
  return seqs;
}

/** Sequence number of the event that recorded this delivery. */
export function deliverySeq(
  events: CommandState["events"],
  card_id: CardId,
  delivery: Pick<Delivery, "id">,
): number | undefined {
  return firstSeq(events, "delivery_submitted", card_id, "delivery_id").get(
    delivery.id,
  );
}

/**
 * C-1051: a producer Run woken after its delivery (a PM's "fix it on this
 * card", a rework or merge return, a precheck result) that has not delivered
 * yet. The Run that submitted a delivery, a Run started by hand without a
 * waking event and one whose trigger cannot be read never count.
 */
export function isPostDeliveryRun(
  state: FixState,
  run: Run,
  since: number,
): boolean {
  if (
    !ACTIVE_RUN.has(run.status) ||
    state.deliveries.some((d) => d.run_id === run.id)
  )
    return false;
  const trigger =
    originalRunTrigger(state, run) ??
    eventById(state.events, run.trigger_event_id);
  return (
    trigger !== undefined &&
    trigger.type !== "run_queued" &&
    trigger.seq > since
  );
}

/**
 * C-1051: work the producer started after the delivery about to be merged:
 * a post-delivery Run, or an author precheck of a newer commit still queued
 * or running. The automatic merge waits for it to finish or for the new
 * delivery, which goes through review again.
 */
export function fixInProgressBlockers(
  state: FixState,
  card_id: CardId,
  current: ReadonlyMap<string, Delivery>,
): string[] {
  if (!current.size) return [];
  const delivered = firstSeq(
    state.events,
    "delivery_submitted",
    card_id,
    "delivery_id",
  );
  const queued = firstSeq(
    state.events,
    "precheck_queued",
    card_id,
    "attempt_id",
  );
  const checks = prechecks(state.events, card_id);
  const blockers: string[] = [];
  for (const [item, v] of current) {
    const since = delivered.get(v.id);
    if (since === undefined) continue;
    const owners = new Set(
      state.assignments
        .filter((a) => a.scope === "work_item" && a.work_item_id === item)
        .map((a) => a.id),
    );
    for (const run of state.runs)
      if (owners.has(run.assignment_id) && isPostDeliveryRun(state, run, since))
        blockers.push(
          `产出项 ${item} 在交付 ${v.id} 之后又有 Run ${run.id} 未结束，等它结束或重新交付后再合并`,
        );
    for (const check of checks)
      if (
        check.work_item_id === item &&
        (check.status === "queued" || check.status === "running") &&
        check.head_sha !== v.subject.value &&
        (queued.get(check.attempt_id) ?? 0) > since
      )
        blockers.push(
          `产出项 ${item} 在交付 ${v.id} 之后又有新提交的预检 ${check.attempt_id} 未结束`,
        );
  }
  return blockers;
}
