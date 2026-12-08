import type { Actor, Assignment, Event, Run, RuntimeRef } from "../entities.js";
import { eventsOfType } from "../event-index.js";
import { hostOpsPending } from "../host-ops.js";
import type { AssignmentId } from "../ids.js";
import { runsOf } from "../run-index.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  text,
} from "./core.js";
import { beginHostOpsActionInDraft } from "./host-ops-actions.js";
import { stoppedByHuman } from "./stop-state.js";

/**
 * C-923: a standing session's revoked Token keeps calling Card MCP after a
 * restart or rotation. The endpoint records the use once per Token; the host
 * then ends the old terminal it can name, or restarts a standing PM whose
 * own session shows no progress since (it is the one being refused).
 */
export const REVOKED_TOKEN_USE_EVENTS = {
  detected: "revoked_token_use_detected",
  handled: "revoked_token_use_handled",
} as const;

/** What the endpoint saw; no Token value, only its row. */
export interface RevokedTokenUse {
  readonly assignment_id: AssignmentId;
  readonly token_id: string;
  readonly revoked_at: string;
  /** Refused requests counted after the grace that follows revocation. */
  readonly requests: number;
  readonly first_at: string;
  readonly last_at: string;
}

/** An open detection expires unhandled after this long (e.g. a launch never settled). */
export const REVOKED_TOKEN_USE_EXPIRY_MS = 60 * 60_000;

export type RevokedTokenUsePlan =
  | { readonly action: "restart_session" }
  | {
      readonly action: "release_old_terminal";
      readonly run_id: Run["id"];
      readonly runtime_ref: RuntimeRef;
    }
  | {
      readonly action: "none";
      readonly reason:
        | "assignment_inactive"
        | "process_unknown"
        | "restart_unsupported"
        | "expired";
    };

const payloadOf = (e: Event) => e.payload as unknown as RevokedTokenUse;
const terminal = (r: RuntimeRef) =>
  JSON.stringify([r.machine_id, r.runtime_machine, r.terminal_ref]);

/** Detections no handled event settled yet, oldest first. */
export function openRevokedTokenUses(state: CommandState): Event[] {
  const handled = new Set(
    eventsOfType(state.events, REVOKED_TOKEN_USE_EVENTS.handled).map(
      (e) => (e.payload as { detection_id?: string }).detection_id,
    ),
  );
  return eventsOfType(state.events, REVOKED_TOKEN_USE_EVENTS.detected).filter(
    (e) => e.actor.kind === "system" && !handled.has(e.id),
  );
}

/**
 * Pure planner for one open detection. `undefined` means wait: a launch,
 * Run start or host operation of the Assignment is in flight, so neither
 * terminal is settled enough to touch (one executor at a time).
 */
export function planRevokedTokenUse(
  state: CommandState,
  detection: Event,
  now: string,
): RevokedTokenUsePlan | undefined {
  const use = payloadOf(detection);
  const a = state.assignments.find((v) => v.id === use.assignment_id);
  if (!a || a.status !== "active" || a.scope !== "standing")
    return { action: "none", reason: "assignment_inactive" };
  const runs = runsOf(state.runs, a.id);
  const busy =
    hostOpsPending(state.events, a.id) ||
    runs.some(
      (r) =>
        ["queued", "dispatched", "acked"].includes(r.status) &&
        !(r.status === "queued" && !r.launch_publication),
    ) ||
    runs.some(
      (r) =>
        !!r.launch_publication &&
        !["started", "exited"].includes(r.launch_publication.phase),
    ) ||
    !!a.role_upgrade ||
    !!a.idle_retirement;
  if (busy)
    return Date.parse(now) - Date.parse(detection.created_at) >=
      REVOKED_TOKEN_USE_EXPIRY_MS
      ? { action: "none", reason: "expired" }
      : undefined;
  // The launch that received this Token, when the host recorded one.
  const launched = runs.find(
    (r) => r.launch_publication?.token_id === use.token_id,
  );
  const old = launched?.launch_publication?.runtime_ref ?? null;
  const current = a.runtime_ref;
  if (old && launched && (!current || terminal(old) !== terminal(current))) {
    // Never a terminal another live Assignment is bound to.
    const owned = state.assignments.some(
      (v) =>
        v.status !== "released" &&
        v.runtime_ref &&
        terminal(v.runtime_ref) === terminal(old),
    );
    if (!owned)
      return {
        action: "release_old_terminal",
        run_id: launched.id,
        runtime_ref: old,
      };
  }
  // The session bound now is the one sending the revoked Token, or it has
  // made no Card call on its own Token since the refusals began: it is the
  // session being refused, so it is restarted like `pm restart`.
  const stuck =
    (!!old && !!current && terminal(old) === terminal(current)) ||
    !(a.last_mcp_activity_at && a.last_mcp_activity_at > use.first_at);
  if (!stuck) return { action: "none", reason: "process_unknown" };
  return restartable(state, a)
    ? { action: "restart_session" }
    : { action: "none", reason: "restart_unsupported" };
}

function restartable(state: CommandState, a: Assignment) {
  return (
    a.scope === "standing" &&
    a.role_id === "pm" &&
    !a.external &&
    a.machine_id === "local" &&
    a.runtime_state !== "released" &&
    !stoppedByHuman(state.events, a.id)
  );
}

function who(state: CommandState, a: Assignment) {
  const name = state.employees?.find((e) => e.id === a.employee_id)?.name;
  return `常驻会话 ${name ? `${name}（${a.id}）` : a.id}`;
}

/** System-only: the endpoint saw a standing Assignment's revoked Token in use. */
export function recordRevokedTokenUse(
  state: CommandState,
  actor: Actor,
  use: RevokedTokenUse,
  ports: CommandPorts,
) {
  return command(state, actor, "recover_standing_pm", ports, (d) => {
    ensure(
      d.actor.kind === "system",
      "unauthorized",
      "Only the system records a revoked Token in use",
    );
    text(use.token_id, "token_id");
    ensure(
      Number.isSafeInteger(use.requests) &&
        use.requests > 0 &&
        [use.revoked_at, use.first_at, use.last_at].every(
          (t) => typeof t === "string" && !Number.isNaN(Date.parse(t)),
        ),
      "validation_failed",
      "Invalid revoked Token observation",
    );
    const a = d.get("assignments", use.assignment_id);
    ensure(
      a.status === "active" && a.scope === "standing",
      "stale_target",
      "Only an active standing Assignment is recovered",
    );
    // One detection per Token: a recurring sender is not handled twice.
    ensure(
      !eventsOfType(d.state.events, REVOKED_TOKEN_USE_EVENTS.detected).some(
        (e) => payloadOf(e).token_id === use.token_id,
      ),
      "stale_target",
      "This revoked Token was already recorded",
    );
    const body = `${who(d.state, a)}的令牌 ${use.token_id} 已于 ${use.revoked_at} 作废，仍有进程拿它请求 Card MCP（${use.requests} 次，${use.first_at} 至 ${use.last_at}）；系统将结束旧进程或重开会话。`;
    return d.emit(
      REVOKED_TOKEN_USE_EVENTS.detected,
      undefined,
      {
        assignment_id: a.id,
        token_id: use.token_id,
        revoked_at: use.revoked_at,
        requests: use.requests,
        first_at: use.first_at,
        last_at: use.last_at,
        notice: body,
      },
      { type: "system", author: "system", body },
    );
  });
}

export interface RevokedTokenUseSettlement {
  readonly detection_id: Event["id"];
  /** For `release_old_terminal`: whether the runtime confirmed the release. */
  readonly released?: boolean;
  /** Required for `restart_session`: the launch snapshot of the successor. */
  readonly snapshot?: Parameters<
    typeof beginHostOpsActionInDraft
  >[1]["snapshot"];
  /** Host observation for the audit only. */
  readonly observation?: string;
}

const NONE_TEXT = {
  assignment_inactive: "指派已不在岗，不再处理",
  process_unknown:
    "当前会话仍在正常调用，发请求的旧进程无法从启动记录定位，请主机运维按令牌编号核查",
  restart_unsupported:
    "当前会话没有进展，但它不是本机托管的常驻 PM，系统不能自动重开，请主机运维核查",
  expired: "会话一直在启动或维护中，检测已过期",
} as const;

/**
 * System-only settlement, re-planned inside the write: the host acts on the
 * plan first (releases the old terminal) or asks for the restart here.
 */
export function settleRevokedTokenUse(
  state: CommandState,
  actor: Actor,
  p: RevokedTokenUseSettlement,
  ports: CommandPorts,
) {
  return command(state, actor, "recover_standing_pm", ports, (d) => {
    ensure(
      d.actor.kind === "system",
      "unauthorized",
      "Only the system settles a revoked Token detection",
    );
    const detection = openRevokedTokenUses(d.state).find(
      (e) => e.id === p.detection_id,
    );
    ensure(detection, "stale_target", "Detection is already settled");
    const plan = planRevokedTokenUse(d.state, detection, d.now);
    ensure(plan, "stale_target", "The session is busy; retry later");
    if (p.observation !== undefined) text(p.observation, "observation");
    const use = payloadOf(detection);
    const a = d.state.assignments.find((v) => v.id === use.assignment_id);
    let action_id: string | undefined;
    let result: string;
    if (plan.action === "restart_session") {
      ensure(p.snapshot, "validation_failed", "Launch snapshot is required");
      const owner = d.get("assignments", use.assignment_id);
      const action = beginHostOpsActionInDraft(d, {
        tool: "host_ops_restart_standing_pm",
        target_id: owner.id,
        reason:
          "常驻会话一直被拒：作废的令牌仍在请求且会话没有进展，系统重开会话。",
        snapshot: p.snapshot,
        standing_pm_stall: true,
      });
      action_id = action.action_id;
      result = "已安排重开会话（等同 pm restart），待处理事项保留";
    } else if (plan.action === "release_old_terminal") {
      ensure(
        p.released !== undefined,
        "validation_failed",
        "Release outcome is required",
      );
      result = p.released
        ? `已结束旧终端（${plan.run_id} 启动）`
        : `结束旧终端（${plan.run_id} 启动）未成功，请主机运维核查`;
    } else result = NONE_TEXT[plan.reason];
    const body = `${a ? who(d.state, a) : `常驻会话 ${use.assignment_id}`}作废令牌 ${use.token_id} 仍在请求：${result}。`;
    return d.emit(
      REVOKED_TOKEN_USE_EVENTS.handled,
      undefined,
      {
        detection_id: detection.id,
        assignment_id: use.assignment_id,
        token_id: use.token_id,
        action: plan.action,
        ...(plan.action === "none" ? { reason: plan.reason } : {}),
        ...(plan.action === "release_old_terminal"
          ? { run_id: plan.run_id, released: p.released === true }
          : {}),
        ...(action_id ? { action_id } : {}),
        ...(p.observation ? { observation: p.observation } : {}),
        notice: body,
      },
      { type: "system", author: "system", body },
    );
  });
}
