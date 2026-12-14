import type { Run } from "../entities.js";
import { hostOpsPending } from "../host-ops.js";
import { transition } from "../transitions.js";
import { type CommandDraft, type CommandState, unwrap } from "./core.js";

/**
 * C-1015: a work-item Run dispatched before its card was done or cancelled
 * that has not started. It never can: every start acknowledgement is refused
 * because the card is closed, so it would stay dispatched, keep the
 * Assignment busy and block its release. A launch still being brought up, a
 * stop in flight or a pending host operation keeps its own path.
 */
export function closedCardUnstartedRun(state: CommandState, run: Run): boolean {
  if (
    !["dispatched", "acked"].includes(run.status) ||
    run.started_at ||
    run.finished_at ||
    run.pending_finish ||
    run.dispatch_stop ||
    run.inactivity_stop ||
    (run.launch_publication &&
      !["started", "exited"].includes(run.launch_publication.phase)) ||
    hostOpsPending(state.events, run.assignment_id)
  )
    return false;
  return runCardClosed(state, run);
}

/** C-1015: a Run of a closed card that was cancelled before it started. */
export function closedCardRunSettled(state: CommandState, run: Run): boolean {
  return (
    run.status === "cancelled" && !run.started_at && runCardClosed(state, run)
  );
}

function runCardClosed(state: CommandState, run: Run) {
  const a = state.assignments.find((v) => v.id === run.assignment_id);
  if (a?.scope !== "work_item") return false;
  const item = state.work_items.find((w) => w.id === a.work_item_id);
  const card = item && state.cards.find((c) => c.id === item.card_id);
  return !!card && ["done", "cancelled"].includes(card.status);
}

/** Who ended the Run and why, for its summary and the card timeline. */
export type ClosedCardRunSettlement =
  | {
      readonly by: "ack_refused";
      readonly code: string;
      readonly message: string;
    }
  | { readonly by: "author"; readonly summary: string }
  | {
      readonly by: "host_ops";
      readonly operator: string;
      readonly reason: string;
    };

/**
 * C-1015: end a `closedCardUnstartedRun` without touching its session. The
 * session keeps its terminal and goes back to idle; closed-card cleanup then
 * releases the Assignment and its terminal as for any other finished turn.
 */
export function settleClosedCardRun(
  d: CommandDraft,
  run: Run,
  settlement: ClosedCardRunSettlement,
): Run {
  const assignment = d.get("assignments", run.assignment_id);
  if (assignment.scope !== "work_item") return run;
  const card = d.get(
    "cards",
    d.get("work_items", assignment.work_item_id).card_id,
  );
  const closed = card.status === "done" ? "已完成" : "已取消";
  const why =
    settlement.by === "ack_refused"
      ? `会话已连上 Card 工具，启动确认被拒（${settlement.code}）：${settlement.message}；系统已结束这条 Run`
      : settlement.by === "author"
        ? `作者结束了这条 Run：${settlement.summary}`
        : `主机运维 ${settlement.operator} 结束了这条 Run：${settlement.reason}`;
  const summary = `卡片${closed}，派发后未开始的 Run 无法再启动；${why}`;
  const next: Run = {
    ...run,
    status: unwrap(transition("run", run.status, "cancel")),
    outcome: "failed",
    summary,
    finished_at: d.now,
  };
  d.put("runs", next);
  if (assignment.runtime_state === "running")
    d.put("assignments", {
      ...assignment,
      runtime_state: unwrap(transition("runtime", "running", "run_finished")),
    });
  const body = `${card.id} ${closed}，${assignment.id} 的 ${run.id} 派发后一直没有开始。${why}。未关闭终端；PM Ops 可以直接释放该指派。`;
  d.emit(
    "run_dispatch_aborted",
    card.id,
    {
      run_id: run.id,
      assignment_id: assignment.id,
      reason: summary,
      card_closed: card.status,
      settled_by: settlement.by,
    },
    {
      type: "system",
      body,
      run_id: run.id,
      ...(settlement.by === "ack_refused" ? { author: "system" as const } : {}),
    },
  );
  return next;
}
