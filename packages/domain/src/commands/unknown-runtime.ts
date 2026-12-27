import type { Actor, Assignment, RuntimeRef } from "../entities.js";
import type { Result } from "../errors.js";
import { hostOpsPending } from "../host-ops.js";
import type { AssignmentId } from "../ids.js";
import { retirementWaitReceipt } from "../retirement-session.js";
import { runsOf } from "../run-index.js";
import { sharedStallRegistration } from "../session-maintenance.js";
import { transition } from "../transitions.js";
import {
  type CommandEffect,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  text,
  unwrap,
} from "./core.js";
import { untouchedQueuedRun } from "./idle-session-retirement.js";
import { stoppedByHuman } from "./stop-state.js";

/**
 * C-1092: how Host Ops knows the unknown runtime has no session left.
 * `no_session`: it has no terminal reference. `exit_proven`: the worker shows
 * the terminal finished or gone and no process of the registered launch left.
 */
export type UnknownRuntimeBasis = "no_session" | "exit_proven";

const finished = (status: string) =>
  ["completed", "failed", "cancelled"].includes(status);

/**
 * C-1092: why a Host Ops restart may not settle this remote Assignment's
 * unknown runtime (undefined: it may). Only a managed remote work-item
 * Assignment whose runtime is still `expected`, with no Run started, starting
 * or being stopped on it, no human stop, host operation or role upgrade
 * pending and no other registration on its terminal or worktree.
 */
export function unknownRuntimeSettleBlocker(
  state: CommandState,
  a: Assignment,
  expected: RuntimeRef | null,
):
  | "not_managed"
  | "not_unknown"
  | "session_changed"
  | "stopped_by_human"
  | "upgrade_pending"
  | "operation_pending"
  | "shared_registration"
  | "run_busy"
  | undefined {
  if (
    a.scope !== "work_item" ||
    a.external ||
    a.status !== "active" ||
    a.machine_id === "local"
  )
    return "not_managed";
  if (a.runtime_state !== "unknown") return "not_unknown";
  if (JSON.stringify(a.runtime_ref) !== JSON.stringify(expected))
    return "session_changed";
  if (stoppedByHuman(state.events, a.id)) return "stopped_by_human";
  if (a.role_upgrade) return "upgrade_pending";
  const runs = runsOf(state.runs, a.id);
  if (
    hostOpsPending(state.events, a.id) ||
    runs.some((r) => r.dispatch_stop || r.inactivity_stop)
  )
    return "operation_pending";
  if (sharedStallRegistration(state, a)) return "shared_registration";
  if (runs.some((r) => !finished(r.status) && !untouchedQueuedRun(r)))
    return "run_busy";
  return undefined;
}

/**
 * C-1092: a Host Ops restart of a remote managed Assignment whose runtime
 * stayed unknown with nothing left to recover (FEY-H-27: the monitor never
 * moves an unknown runtime without an active Run, and every dispatch fails
 * on it). The host proved there is no session (`basis`); settle the runtime
 * to idle without a reference, keep identity, worktree, branch and queued
 * work, and wake the owner of in-progress work so the next dispatch starts a
 * fresh session through the managed launch.
 */
export function settleUnknownRuntime(
  state: CommandState,
  actor: Actor,
  p: {
    readonly assignment_id: AssignmentId;
    readonly runtime_ref: RuntimeRef | null;
    readonly basis: UnknownRuntimeBasis;
    readonly requested_by: AssignmentId;
    readonly reason: string;
  },
  ports: CommandPorts,
): Result<CommandEffect<Assignment>> {
  return command(state, actor, "settle_unknown_runtime", ports, (d) => {
    text(p.reason, "reason");
    ensure(
      p.basis === (p.runtime_ref === null ? "no_session" : "exit_proven"),
      "validation_failed",
      "Invalid unknown runtime basis",
    );
    const a = d.get("assignments", p.assignment_id);
    const blocker = unknownRuntimeSettleBlocker(state, a, p.runtime_ref);
    ensure(
      !blocker,
      "illegal_transition",
      `Unknown runtime cannot be settled: ${blocker}`,
    );
    if (a.scope !== "work_item") return a;
    const item = d.work(a.work_item_id);
    const { idle_retirement: _retirement, session_ref: _session, ...rest } = a;
    const next: Assignment = {
      ...rest,
      runtime_state: unwrap(
        transition("runtime", a.runtime_state, "session_replaced"),
      ),
      runtime_ref: null,
    };
    d.put("assignments", next);
    const handoff = `主机运维 ${p.requested_by} 请求重启：${a.id}（${a.machine_id}）的运行时停在 unknown，${
      p.basis === "no_session"
        ? "已没有终端引用，也没有已开始的 Run"
        : "worker 显示终端已结束、该指派登记的进程也已不在"
    }；已结算为空闲，保留身份、工作区和分支，有待办时按受管入口新起会话。`;
    d.emit(
      "session_replaced",
      item.card_id,
      {
        assignment_id: a.id,
        reason: "runtime_unknown_settled",
        trigger: "host_ops",
        requested_by: p.requested_by,
        tool: "host_ops_restart_assignment",
        basis: p.basis,
        cancelled_run_ids: [],
        old_runtime_ref: a.runtime_ref ? { ...a.runtime_ref } : null,
        ...retirementWaitReceipt(a),
        handoff,
      },
      { type: "handoff", body: handoff },
    );
    // A restart starts the owner of work still in progress; blocked or held
    // work, and anything else, waits for its next bell like any idle session.
    if (
      ["ready", "in_progress"].includes(item.status) &&
      !item.reported_blocker &&
      !d.card(item.card_id).hold
    ) {
      const body = `${item.id} 的运行时已由主机运维重启结算，使用当前角色与启动配置在新会话中继续；新会话先读卡片和 get_updates。`;
      d.emit(
        "work_item_resume_requested",
        item.card_id,
        {
          work_item_id: item.id,
          assignment_id: a.id,
          role_version: a.role_version,
          host_ops_restart: true,
          reported_blocker_cleared: false,
          body,
        },
        { type: "system", author: "system", body, work_item_id: item.id },
      );
    }
    return next;
  });
}
