import type { CommandState } from "./commands/core.js";
import type { Assignment } from "./entities.js";
import { adminAuthored } from "./human-identity.js";
import { runsOf } from "./run-index.js";

/**
 * C-1063 (FEY-H-10): why a card entry does not authorize Host Ops to stop
 * this session against its live Agent or unfinished Run (undefined: it does).
 *
 * The entry must be a comment or instruction that is not retracted, written
 * by a PM Assignment of this project (or the administrator), name the target
 * Assignment (`A-n` in its references), and be written after the session it
 * stops was launched, so a decision about an earlier session never stops a
 * newer one. It authorizes only skipping the idle and Agent-alive checks: the
 * terminal is still closed, the exit still proven and every other guard (a
 * human stop, pending host operation, role upgrade, other registration) still
 * keeps the session.
 */
export type PmStopDecisionBlocker =
  | "pm_decision_missing"
  | "pm_decision_not_pm"
  | "pm_decision_unrelated"
  | "pm_decision_stale";

export function pmStopDecisionBlocker(
  state: Pick<
    CommandState,
    "timeline" | "assignments" | "runs" | "members" | "project_id"
  >,
  a: Assignment,
  entryId: string,
): PmStopDecisionBlocker | undefined {
  const entry = state.timeline.find(
    (e) => e.id === entryId || e.short_id === entryId,
  );
  if (
    !entry ||
    entry.retracted ||
    !["comment", "instruction"].includes(entry.type)
  )
    return "pm_decision_missing";
  const author = entry.author.startsWith("assignment:")
    ? state.assignments.find(
        (x) => `assignment:${x.id}` === entry.author && x.role_id === "pm",
      )
    : undefined;
  if (!author && !adminAuthored(state, entry.author))
    return "pm_decision_not_pm";
  if (!entry.refs.some((r) => r.kind === "assignment" && r.id === a.id))
    return "pm_decision_unrelated";
  const since = sessionLaunchedAt(state, a);
  if (since !== undefined && !(Date.parse(entry.created_at) >= since))
    return "pm_decision_stale";
  return undefined;
}

/**
 * When the current session of `a` was launched: the start of the Run its
 * terminal was launched for, else its queueing. Undefined for a legacy
 * reference that names no launch Run.
 */
function sessionLaunchedAt(
  state: Pick<CommandState, "runs">,
  a: Assignment,
): number | undefined {
  const launch = a.runtime_ref?.launch_generation?.run_id;
  if (!launch) return undefined;
  const run = runsOf(state.runs, a.id).find((r) => r.id === launch);
  const at = run?.started_at ?? run?.queue_entered_at;
  const parsed = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isFinite(parsed) ? parsed : undefined;
}
