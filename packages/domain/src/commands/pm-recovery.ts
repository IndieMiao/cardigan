import { heldStandingRun, standingRunDormant } from "../card-hold.js";
import type { Actor, Assignment, Run } from "../entities.js";
import { eventsOfType } from "../event-index.js";
import { hostOpsPending } from "../host-ops.js";
import { type CommandPorts, type CommandState, command } from "./core.js";
import { restartStandingSession } from "./standing.js";

const payload = (e: CommandState["events"][number]) =>
  e.payload as Record<string, unknown>;

/** C-1115: the recovery fact of a standing host operator session. */
export const STANDING_HOST_OPS_RECOVERED = "standing_host_ops_recovered";
const RECOVERY_EVENTS = ["standing_pm_recovered", STANDING_HOST_OPS_RECOVERED];

/** C-1115: a managed standing session the system may recover in place. */
const standingSession = (a: Assignment) =>
  a.scope === "standing" &&
  (a.role_id === "pm" || a.role_id === "host_ops") &&
  a.status === "active" &&
  !a.external;
const pmOps = (a: Assignment) =>
  a.scope === "standing" && a.role_id === "pm" && a.standing_mode === "ops";

/**
 * Whether the system may give this standing session a fresh one in place.
 *
 * PM Ops (as before): its runtime has no session, or the monitor marked the
 * session `unknown`/`lost` while a Run was executing.
 *
 * C-1115: any managed standing session (PM Ops, PM Office, host operator)
 * whose started Run still counts as executing while the host has confirmed
 * its exact local terminal is gone (`terminal_gone`: hc reports it finished
 * or absent on repeated observations). A live terminal, a session being
 * replaced or started, and a pending host operation never qualify.
 */
export function pmRecoveryEligible(
  state: CommandState,
  a: Assignment,
  terminal_gone = false,
): boolean {
  if (!standingSession(a) || hostOpsPending(state.events, a.id)) return false;
  const ops = pmOps(a);
  if (
    ops &&
    state.assignments.filter((v) => pmOps(v) && v.status === "active")
      .length !== 1
  )
    return false;
  const runs = state.runs.filter((r) => r.assignment_id === a.id);
  if (
    runs.some(
      (r) =>
        r.dispatch_stop ||
        r.inactivity_stop ||
        (r.launch_publication &&
          !["started", "exited"].includes(r.launch_publication.phase)) ||
        ["dispatched", "acked"].includes(r.status) ||
        (r.status === "queued" && !standingRunDormant(a, r)),
    )
  )
    return false;
  const executing = runs.some((r) => ["running", "unknown"].includes(r.status));
  // Pure queued work is not execution, and by itself is not a reason to restart.
  // Both the host observation entry and transactional settlement use this gate.
  if (!executing && runs.some((r) => standingRunDormant(a, r))) return false;
  // Only PM Ops is recovered without an executing Run; other idle standing
  // sessions get a fresh session from their next bell.
  if (!ops && !executing) return false;
  if (
    executing &&
    (!a.runtime_ref || !["lost", "unknown"].includes(a.runtime_state)) &&
    !(
      terminal_gone &&
      a.runtime_ref &&
      a.machine_id === "local" &&
      !a.idle_retirement &&
      !a.role_upgrade
    )
  )
    return false;
  const previous = RECOVERY_EVENTS.flatMap((type) =>
    eventsOfType(state.events, type).filter(
      (e) => e.actor.kind === "system" && payload(e).assignment_id === a.id,
    ),
  ).reduce<CommandState["events"][number] | undefined>(
    (last, e) => (last && last.seq > e.seq ? last : e),
    undefined,
  );
  // One recovery until an actual new run starts: failed launches cannot spin.
  return (
    !previous ||
    eventsOfType(state.events, "run_started").some(
      (e) =>
        payload(e).assignment_id === a.id && e.seq > previous.seq && !e.card_id,
    )
  );
}

/**
 * C-1115: eligible only on the host's proof that the terminal is gone, so
 * the host must observe the exact terminal (repeatedly) before recovering.
 */
export function standingRecoveryNeedsExitProof(
  state: CommandState,
  a: Assignment,
): boolean {
  return pmRecoveryEligible(state, a, true) && !pmRecoveryEligible(state, a);
}

/** Private host observation, never an Agent tool or a lease-based exit inference. */
export function recoverStandingPm(
  state: CommandState,
  actor: Actor,
  p: {
    assignment: Assignment;
    runs: readonly Run[];
    /** Hold state captured before observing the exact session's exit. */
    held_run_ids: readonly Run["id"][];
    exited: boolean;
    /** C-1115: the host saw this exact local terminal gone on repeated
     * observations while its started Run still counts as executing. */
    terminal_gone?: boolean;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "recover_standing_pm", ports, (d) => {
    const a = d.get("assignments", p.assignment.id);
    const runs = state.runs.filter((r) => r.assignment_id === a.id);
    if (
      !p.exited ||
      !pmRecoveryEligible(state, a, p.terminal_gone === true) ||
      JSON.stringify(a) !== JSON.stringify(p.assignment) ||
      JSON.stringify(runs) !== JSON.stringify(p.runs) ||
      JSON.stringify(
        runs.filter((r) => heldStandingRun(a, r, state)).map((r) => r.id),
      ) !== JSON.stringify(p.held_run_ids)
    )
      return false;
    const executing = runs
      .filter((r) => ["running", "unknown"].includes(r.status))
      .map((r) => r.id);
    // Confirmed exit settles actual execution, never the dormant queue that
    // must retain its identity even when its source card has resumed.
    restartStandingSession(d, a.id, p.assignment.runtime_ref, true);
    const hostOps = a.role_id === "host_ops";
    const cause = p.terminal_gone && executing.length ? "terminal_gone" : null;
    const label = hostOps ? "常驻主机运维" : "常驻 PM ";
    d.emit(
      hostOps ? STANDING_HOST_OPS_RECOVERED : "standing_pm_recovered",
      undefined,
      {
        assignment_id: a.id,
        notice: cause
          ? `${label}的终端已不在而 Run 仍在执行，系统已确认旧终端退出、结束该 Run 并安排新会话接续；待办和原授权保持，实际恢复以新执行开始为准。`
          : "常驻 PM 没有有效会话，系统已确认旧终端退出并安排自动重开；待办和原授权保持，实际恢复以新执行开始为准。",
        old_runtime_ref: a.runtime_ref ? { ...a.runtime_ref } : null,
        ...(cause
          ? {
              cause,
              role_id: a.role_id,
              ...(a.standing_mode ? { standing_mode: a.standing_mode } : {}),
              interrupted_run_ids: executing,
            }
          : {}),
      },
    );
    return true;
  });
}
