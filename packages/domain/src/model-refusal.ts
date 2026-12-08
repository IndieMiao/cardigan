import type { CommandState } from "./commands/core.js";
import type { Event } from "./entities.js";
import { eventsOfType } from "./event-index.js";
import type { AssignmentId, CardId, EventId, RunId } from "./ids.js";

/**
 * C-924: a session stopped on a model safeguards refusal ("API Error: Opus
 * 5.5's safeguards flagged this message … Details: [reasoning_extraction]")
 * at its empty editor. Unlike an outage or a dropped connection (C-821,
 * C-842), a resume message in the same session is likely refused again, so:
 *
 * - the first refusal of an Assignment ends that Run once the host proved
 *   its terminal exited, and reruns the work in a fresh session (same
 *   worktree and branch);
 * - a later refusal of the same Assignment is not retried: it goes to PM
 *   with the category and what to check.
 *
 * Facts live in events only: `model_refusal_detected` (one per Run, with
 * `action` "rerun" or "handoff"), the stop fence's `model_refusal_stop_*`,
 * and `model_refusal_rerun_skipped` when the rerun could not be requested.
 */
export const MODEL_REFUSAL_DETECTED = "model_refusal_detected";
export const MODEL_REFUSAL_STOP_REQUESTED = "model_refusal_stop_requested";
export const MODEL_REFUSAL_STOP_STARTED = "model_refusal_stop_started";
export const MODEL_REFUSAL_STOP_WITHDRAWN = "model_refusal_stop_withdrawn";
export const MODEL_REFUSAL_STOP_FINISHED = "model_refusal_stop_finished";
export const MODEL_REFUSAL_RERUN_SKIPPED = "model_refusal_rerun_skipped";

export interface ModelRefusalPolicy {
  /** How long a Run must be quiet (no MCP activity) before its screen is read. */
  readonly detect_after_ms: number;
  /** Between two screen reads of one quiet Run. */
  readonly read_interval_ms: number;
}
export const DEFAULT_MODEL_REFUSAL_POLICY: ModelRefusalPolicy = {
  detect_after_ms: 2 * 60_000,
  read_interval_ms: 60_000,
};

export type ModelRefusalAction = "rerun" | "handoff";

export interface ModelRefusal {
  readonly id: EventId;
  readonly assignment_id: AssignmentId;
  readonly run_id: RunId;
  readonly card_id?: CardId;
  readonly category: string;
  readonly action: ModelRefusalAction;
  readonly at: string;
}

const text = (e: Event, key: string) => {
  const v = (e.payload as Record<string, unknown> | null)?.[key];
  return typeof v === "string" ? v : undefined;
};

const cache = new WeakMap<readonly Event[], readonly ModelRefusal[]>();

/** Every recorded refusal, oldest first; only the system's own records count. */
export function modelRefusals(
  state: Pick<CommandState, "events" | "project_id">,
): readonly ModelRefusal[] {
  const cached = cache.get(state.events);
  if (cached) return cached;
  const list: ModelRefusal[] = [];
  for (const e of eventsOfType(state.events, MODEL_REFUSAL_DETECTED)) {
    const run_id = text(e, "run_id") as RunId | undefined;
    const assignment_id = text(e, "assignment_id") as AssignmentId | undefined;
    const action = text(e, "action");
    if (
      e.actor.kind !== "system" ||
      e.actor.project_id !== state.project_id ||
      !run_id ||
      !assignment_id ||
      (action !== "rerun" && action !== "handoff")
    )
      continue;
    list.push({
      id: e.id,
      assignment_id,
      run_id,
      ...(e.card_id ? { card_id: e.card_id } : {}),
      category: text(e, "category") ?? "unclassified",
      action,
      at: e.created_at,
    });
  }
  cache.set(state.events, list);
  return list;
}

/** The refusal recorded for this Run, if any (at most one per Run). */
export function modelRefusalOfRun(
  state: Pick<CommandState, "events" | "project_id">,
  run: RunId,
) {
  return modelRefusals(state).find((r) => r.run_id === run);
}

/** The Assignment already had its one automatic fresh-session rerun. */
export function modelRefusalRerunUsed(
  state: Pick<CommandState, "events" | "project_id">,
  assignment: AssignmentId,
) {
  return modelRefusals(state).some(
    (r) => r.assignment_id === assignment && r.action === "rerun",
  );
}

/**
 * Inactivity alerts leave a Run alone once its refusal is recorded: it is
 * being rerun, or PM already has it. The inactivity stop still applies to a
 * handed-off Run after its usual grace.
 */
export function runHeldByModelRefusal(
  state: Pick<CommandState, "events" | "project_id">,
  run: RunId,
) {
  return !!modelRefusalOfRun(state, run);
}
