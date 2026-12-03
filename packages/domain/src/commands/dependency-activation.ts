import {
  type CardDependencyState,
  cardDependenciesAllowStart,
} from "../card-dependencies.js";
import type { Assignment, Card, Event, Run, WorkItem } from "../entities.js";
import { eventById } from "../event-index.js";
import { hostOpsPending } from "../host-ops.js";
import type { WorkItemId } from "../ids.js";
import { workCompleted } from "./work-status.js";

/** A todo producer whose last dependency completed while its own Run is live. */
export interface DependencyActivation {
  readonly item: WorkItem;
  readonly assignment: Assignment;
  readonly run: Run;
  /** Dependencies of `item` that completed in this command. */
  readonly completed: readonly WorkItemId[];
}

/**
 * C-877: a producer woken before its dependencies finished starts its Run as
 * a discussion and stays todo (C-735). When the last dependency completes
 * while that Run is still live, nothing else moves the item: signing and
 * other in-progress-only entry points refuse, and PM cannot force the state.
 * Returns the items that should advance along their normal workflow
 * (`dependencies_met`, then `run_started`) in the same command that completed
 * the dependency. Items without a live Run are left to the dependency bell,
 * which queues a new Run that activates the item when it starts.
 *
 * Mirrors `activeWork`'s checks without throwing: every work item dependency
 * complete, card dependencies allow the start, exactly one running Run of the
 * owning Assignment that is not finishing, stopping or under host ops, and
 * not a directed pause discussion.
 */
export function dependencyReadyActivations(input: {
  readonly completed: readonly WorkItem[];
  readonly work_items: readonly WorkItem[];
  readonly runs: readonly Run[];
  /** Events visible before this command; used for host ops and run triggers. */
  readonly events: readonly Event[];
  readonly assignment: (id: Assignment["id"]) => Assignment | undefined;
  readonly card: (id: Card["id"]) => Card | undefined;
  readonly card_dependencies: () => CardDependencyState;
}): DependencyActivation[] {
  const done = new Set(input.completed.map((w) => w.id));
  if (!done.size) return [];
  const byId = new Map(input.work_items.map((w) => [w.id, w]));
  const result: DependencyActivation[] = [];
  for (const item of input.work_items) {
    if (
      item.kind !== "produce" ||
      item.status !== "todo" ||
      !item.assignment_id ||
      !item.depends_on.some((id) => done.has(id)) ||
      !item.depends_on.every((id) => {
        const dependency = byId.get(id);
        return dependency !== undefined && workCompleted(dependency);
      })
    )
      continue;
    const card = input.card(item.card_id);
    if (
      !card ||
      ["done", "cancelled"].includes(card.status) ||
      (card.depends_on_cards?.length &&
        !card.early_start &&
        !cardDependenciesAllowStart(input.card_dependencies(), card))
    )
      continue;
    const assignment = input.assignment(item.assignment_id);
    if (
      assignment?.status !== "active" ||
      assignment.scope !== "work_item" ||
      assignment.work_item_id !== item.id ||
      assignment.role_id !== item.role_id ||
      hostOpsPending(input.events, assignment.id)
    )
      continue;
    const running = input.runs.filter(
      (r) => r.assignment_id === assignment.id && r.status === "running",
    );
    const run = running[0];
    if (
      running.length !== 1 ||
      !run ||
      !run.started_at ||
      run.pending_finish ||
      run.dispatch_stop ||
      run.inactivity_stop ||
      run.launch_publication?.phase === "stopping" ||
      pauseDiscussion(input.events, run, assignment)
    )
      continue;
    result.push({
      item,
      assignment,
      run,
      completed: item.depends_on.filter((id) => done.has(id)),
    });
  }
  return result;
}

/** A directed pause discussion never starts the work (see `startRun`). */
function pauseDiscussion(
  events: readonly Event[],
  run: Run,
  assignment: Assignment,
) {
  const trigger = eventById(events, run.trigger_event_id);
  return (
    trigger?.type === "instruction_issued" &&
    (trigger.payload as { pause_recipient?: unknown } | null)
      ?.pause_recipient === assignment.id
  );
}
