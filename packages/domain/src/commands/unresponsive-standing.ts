import { humanRestartCommand } from "../context-restart-retry.js";
import type { Actor, Assignment, Event, Run } from "../entities.js";
import { eventById, eventsOfType } from "../event-index.js";
import {
  type HostOpsExecution,
  hostOpsPending,
  pendingHostOpsActions,
} from "../host-ops.js";
import type { CardId, HumanActionId } from "../ids.js";
import { runsOf } from "../run-index.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  text,
} from "./core.js";
import { beginHostOpsActionInDraft } from "./host-ops-actions.js";
import { stoppedByHuman } from "./stop-state.js";

/**
 * C-1064 (FEY-H-9): a managed standing PM whose Run still counts as running,
 * while its session sits at an empty prompt and no Card MCP request has
 * reached the server for a whole threshold, is restarted by the system the
 * way `cardigan pm restart` does it: the old terminal is stopped and proved
 * exited before a fresh session starts on the same Assignment. Decisions,
 * human actions and ACK cursors stay as they are. A failed attempt goes to
 * the human at once as a Needs You item with the reason.
 */
export const UNRESPONSIVE_STANDING_EVENTS = {
  restart: "unresponsive_standing_restart_requested",
  /** Closed without a successor: `result` is `failed` or `withdrawn`. */
  settled: "unresponsive_standing_restart_settled",
} as const;
/** Default Card MCP silence before the session counts as unresponsive. */
export const DEFAULT_UNRESPONSIVE_STANDING_MS = 15 * 60_000;

export interface UnresponsiveStandingPlan {
  readonly assignment_id: Assignment["id"];
  readonly run_id: Run["id"];
  /** Latest Card MCP request (or the Run's start, when later). */
  readonly quiet_since: string;
  readonly quiet_ms: number;
  /** Card stream of the Run's trigger, for the timeline notice. */
  readonly card_id: CardId | null;
}

const closed = (r: Run) =>
  ["completed", "failed", "cancelled"].includes(r.status);
/** A queued bell nobody started yet is not a second executor. */
const untouchedQueue = (r: Run) =>
  r.status === "queued" && !r.launch_publication;

/** ISO timestamps compare as strings. */
function later(a: string | undefined, b: string | undefined) {
  if (!a) return b;
  if (!b) return a;
  return a < b ? b : a;
}

/**
 * Pure planner. The host adds what state cannot show: the bound terminal is
 * local, alive and idle at its empty prompt, and its workspace is safe.
 */
export function planUnresponsiveStandingRestart(
  state: CommandState,
  a: Assignment,
  now: string,
  threshold_ms = DEFAULT_UNRESPONSIVE_STANDING_MS,
): UnresponsiveStandingPlan | undefined {
  if (
    a.scope !== "standing" ||
    a.role_id !== "pm" ||
    a.status !== "active" ||
    a.external ||
    a.machine_id !== "local" ||
    !a.runtime_ref ||
    a.runtime_state !== "running" ||
    a.role_upgrade ||
    a.idle_retirement ||
    stoppedByHuman(state.events, a.id) ||
    hostOpsPending(state.events, a.id)
  )
    return;
  const live = runsOf(state.runs, a.id).filter(
    (r) => !closed(r) && !untouchedQueue(r),
  );
  const run = live[0];
  if (
    live.length !== 1 ||
    !run ||
    run.status !== "running" ||
    !run.started_at ||
    run.dispatch_stop ||
    run.inactivity_stop ||
    (run.launch_publication &&
      !["started", "exited"].includes(run.launch_publication.phase))
  )
    return;
  const quiet_since = later(a.last_mcp_activity_at, run.started_at);
  if (!quiet_since) return;
  const quiet_ms = Date.parse(now) - Date.parse(quiet_since);
  if (!(quiet_ms >= threshold_ms)) return;
  // One automatic attempt per Run; a failure is the human's.
  if (
    eventsOfType(state.events, UNRESPONSIVE_STANDING_EVENTS.restart).some(
      (e) =>
        e.actor.kind === "system" &&
        (e.payload as { run_id?: string }).run_id === run.id,
    )
  )
    return;
  return {
    assignment_id: a.id,
    run_id: run.id,
    quiet_since,
    quiet_ms,
    card_id: eventById(state.events, run.trigger_event_id)?.card_id ?? null,
  };
}

function who(state: CommandState, a: Assignment) {
  const name = state.employees?.find((e) => e.id === a.employee_id)?.name;
  const label = a.standing_mode === "office" ? "PM Office" : "PM Ops";
  return `常驻 ${label} ${name ? `${name}（${a.id}）` : a.id}`;
}

function notice(
  d: CommandDraft,
  type: string,
  card: CardId | null,
  payload: Record<string, unknown>,
  body: string,
) {
  // The stream of the stuck Run's trigger carries the timeline entry; a card
  // closed meanwhile keeps the event on the project stream only.
  const open =
    card &&
    d.state.cards.some(
      (c) => c.id === card && !["done", "cancelled"].includes(c.status),
    )
      ? card
      : undefined;
  return d.emit(type, open, { ...payload, notice: body } as Event["payload"], {
    type: "system",
    author: "system",
    body,
  });
}

/** System-only: begin the host's standing-session restart for this plan. */
export function beginUnresponsiveStandingRestart(
  state: CommandState,
  actor: Actor,
  p: {
    readonly assignment_id: Assignment["id"];
    readonly run_id: Run["id"];
    readonly threshold_ms: number;
    readonly snapshot: NonNullable<HostOpsExecution["snapshot"]>;
    /** Host observation of the bound terminal, for the audit only. */
    readonly observation: string;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "recover_standing_pm", ports, (d) => {
    ensure(
      d.actor.kind === "system",
      "unauthorized",
      "Only the system restarts an unresponsive standing session",
    );
    text(p.observation, "observation");
    const a = d.get("assignments", p.assignment_id);
    const plan = planUnresponsiveStandingRestart(
      d.state,
      a,
      d.now,
      p.threshold_ms,
    );
    ensure(
      plan?.run_id === p.run_id,
      "stale_target",
      "常驻 PM 会话已有新的动静，本次恢复不再执行",
    );
    const minutes = Math.floor(plan.quiet_ms / 60_000);
    const action = beginHostOpsActionInDraft(d, {
      tool: "host_ops_restart_standing_pm",
      target_id: a.id,
      reason: `常驻 PM 的 ${plan.run_id} 已 ${minutes} 分钟没有 Card MCP 请求，会话停在空输入框，系统重开会话。`,
      snapshot: p.snapshot,
      standing_pm_stall: true,
    });
    const body = `${who(d.state, a)}的 ${plan.run_id} 已 ${minutes} 分钟没有任何 Card MCP 请求，终端停在空输入框；系统按 pm restart 的方式换新会话：先停旧终端并确认退出，再在原 Assignment 上启动新会话，待办、拍板和已读游标不变。`;
    const event = notice(
      d,
      UNRESPONSIVE_STANDING_EVENTS.restart,
      plan.card_id,
      {
        assignment_id: a.id,
        ...(a.standing_mode ? { standing_mode: a.standing_mode } : {}),
        run_id: plan.run_id,
        quiet_since: plan.quiet_since,
        quiet_ms: plan.quiet_ms,
        threshold_ms: p.threshold_ms,
        action_id: action.action_id,
        observation: p.observation,
        ...(plan.card_id ? { card_id: plan.card_id } : {}),
      },
      body,
    );
    return { event, action_id: action.action_id };
  });
}

/** Open restart requests: neither settled by a successor nor failed. */
export function openUnresponsiveStandingRestarts(state: CommandState) {
  const settled = new Set(
    eventsOfType(state.events, UNRESPONSIVE_STANDING_EVENTS.settled).map(
      (e) => (e.payload as { request_id?: string }).request_id,
    ),
  );
  return eventsOfType(state.events, UNRESPONSIVE_STANDING_EVENTS.restart)
    .filter((e) => e.actor.kind === "system" && !settled.has(e.id))
    .flatMap((request) => {
      const action_id = (request.payload as { action_id?: string }).action_id;
      const finished = eventsOfType(
        state.events,
        "host_ops_action_finished",
      ).find(
        (e) => (e.payload as { action_id?: string }).action_id === action_id,
      );
      if (finished && (finished.payload as { run_id?: string }).run_id)
        return [];
      return [
        {
          request,
          action_id: action_id as Event["id"],
          pending: pendingHostOpsActions(state.events).some(
            (x) => x.action_id === action_id,
          ),
          ...(finished
            ? {
                finished_reason:
                  (finished.payload as { reason?: string; result?: string })
                    .reason ??
                  (finished.payload as { result?: string }).result ??
                  "restart_withdrawn",
              }
            : {}),
        },
      ];
    });
}

/**
 * System-only: the session became active again before any stop step. The
 * pending restart is withdrawn without a successor; nothing goes to a human.
 */
export function withdrawUnresponsiveStandingRestart(
  state: CommandState,
  actor: Actor,
  p: { readonly request_id: Event["id"] },
  ports: CommandPorts,
) {
  return command(state, actor, "manage_host_ops_action", ports, (d) => {
    ensure(d.actor.kind === "system", "unauthorized", "System only");
    const open = openUnresponsiveStandingRestarts(d.state).find(
      (o) => o.request.id === p.request_id,
    );
    ensure(open?.pending, "stale_target", "Restart is no longer pending");
    const { assignment_id } = open.request.payload as {
      assignment_id: Assignment["id"];
    };
    d.emit("host_ops_action_finished", undefined, {
      action_id: open.action_id,
      assignment_id,
      result: "withdrawn_session_active",
      reason: "session_active",
      body: "常驻 PM 会话在换会话前重新调用了 Card MCP，系统撤回这次换会话，未停旧终端。",
    });
    return notice(
      d,
      UNRESPONSIVE_STANDING_EVENTS.settled,
      (open.request.payload as { card_id?: CardId }).card_id ?? null,
      {
        request_id: open.request.id,
        action_id: open.action_id,
        assignment_id,
        result: "withdrawn",
        reason: "session_active",
      },
      `${assignment_id} 在换会话前重新调用了 Card MCP，系统撤回这次自动换会话，旧会话照常运行。`,
    );
  });
}

/**
 * System-only: the automatic restart failed. A still-pending intent is
 * closed first (the human's `pm restart` takes the same lock and proves the
 * exit itself), then one Needs You item carries the reason.
 */
export function recordUnresponsiveStandingFailure(
  state: CommandState,
  actor: Actor,
  p: { readonly request_id: Event["id"]; readonly reason: string },
  ports: CommandPorts,
) {
  return command(state, actor, "manage_host_ops_action", ports, (d) => {
    ensure(d.actor.kind === "system", "unauthorized", "System only");
    text(p.reason, "reason");
    const open = openUnresponsiveStandingRestarts(d.state).find(
      (o) => o.request.id === p.request_id,
    );
    ensure(open, "stale_target", "Restart already settled");
    const request = open.request.payload as {
      assignment_id: Assignment["id"];
      run_id: string;
      card_id?: CardId;
    };
    const a = d.get("assignments", request.assignment_id);
    if (open.pending)
      d.emit("host_ops_action_finished", undefined, {
        action_id: open.action_id,
        assignment_id: a.id,
        result: "withdrawn_restart_failed",
        reason: p.reason,
        body: `常驻 PM ${a.id} 自动换会话失败（${p.reason}），已转人工处理。`,
      });
    const id = d.ids.next(d.state.project_id, "human_action") as HumanActionId;
    const restart = humanRestartCommand(a, d.state.project_id);
    const summary = `${who(d.state, a)}的 ${request.run_id} 长时间没有 Card MCP 请求，系统自动换会话失败：${p.reason}。`;
    const instructions = `${summary}\n1. 在主机上执行：${restart}。它先确认旧终端已退出，再为 ${a.id} 启动新会话；Assignment、待办和拍板不变。\n2. 命令报告旧终端没有确认退出时，核对该终端及 Agent 进程后重试同一命令。\n3. 新会话启动后把本事项标记完成。`;
    d.put("human_actions", {
      id,
      key: id,
      requested_by: "system",
      status: "open",
      triage: "human",
      blocked_work_items: [],
      instructions,
      why_human: `系统只自动换一次会话，这次没有成功（${p.reason}），需要人在主机上重开。`,
      expected_return: `执行 ${restart} 后新会话启动，标记完成。`,
    });
    d.emit(
      "human_action_requested",
      undefined,
      {
        human_action_id: id,
        assignment_id: a.id,
        host_ops_action_id: open.action_id,
        disposition: "human",
      },
      { type: "human_action", body: instructions, human_action_id: id },
    );
    return notice(
      d,
      UNRESPONSIVE_STANDING_EVENTS.settled,
      request.card_id ?? null,
      {
        request_id: open.request.id,
        action_id: open.action_id,
        assignment_id: a.id,
        result: "failed",
        reason: p.reason,
        human_action_id: id,
      },
      `${summary}已建人工待办 ${id}。`,
    );
  });
}
