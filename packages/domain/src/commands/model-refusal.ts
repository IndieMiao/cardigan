import type { Actor, Assignment, Run, RuntimeRef } from "../entities.js";
import { hostOpsPending } from "../host-ops.js";
import type { RunId } from "../ids.js";
import {
  MODEL_REFUSAL_DETECTED,
  MODEL_REFUSAL_RERUN_SKIPPED,
  MODEL_REFUSAL_STOP_FINISHED,
  MODEL_REFUSAL_STOP_REQUESTED,
  MODEL_REFUSAL_STOP_STARTED,
  MODEL_REFUSAL_STOP_WITHDRAWN,
  type ModelRefusal,
  type ModelRefusalAction,
  modelRefusalOfRun,
  modelRefusalRerunUsed,
} from "../model-refusal.js";
import { lastRunActivity } from "../run-activity.js";
import { transition } from "../transitions.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  unwrap,
} from "./core.js";
import { INACTIVE_STOP_LEASE_MS } from "./inactive-run.js";
import { cancelRunDispatch } from "./launch.js";
import { stoppedByHuman } from "./stop-state.js";

/** One or more bracketed category tokens, as `modelRefusalCategory` returns them. */
const CATEGORY =
  /^[a-z0-9][a-z0-9_.-]{0,63}(?:,[a-z0-9][a-z0-9_.-]{0,63}){0,4}$/u;
const ended = (run: Run) =>
  ["completed", "failed", "cancelled"].includes(run.status);
const sameRef = (a: RuntimeRef | null, b: RuntimeRef) =>
  JSON.stringify(a) === JSON.stringify(b);
const cardOf = (d: CommandDraft, a: Assignment) =>
  a.scope === "work_item"
    ? d.get("work_items", a.work_item_id).card_id
    : undefined;
const ADVICE =
  "建议：给该员工换启动配置（换模型或接入点），或检查角色提示、卡片内容和附件里有没有触发拦截的内容；处理后再重启会话或改派。";

/** Why the refused work cannot be rerun in a fresh session; undefined when it can. */
export type ModelRefusalRerunSkip =
  | "not_work_item"
  | "assignment_inactive"
  | "session_bound"
  | "card_closed"
  | "card_held"
  | "not_in_progress"
  | "blocked"
  | "human_stopped"
  | "host_ops_pending"
  | "run_unfinished";

const SKIP_TEXT: Readonly<Record<ModelRefusalRerunSkip, string>> = {
  not_work_item: "不是工作项指派",
  assignment_inactive: "指派已不在岗",
  session_bound: "已绑定了别的会话",
  card_closed: "卡片已结束",
  card_held: "卡片已暂停",
  not_in_progress: "工作项不在进行中",
  blocked: "工作项已报阻塞",
  human_stopped: "人已停止该指派",
  host_ops_pending: "有未结的主机操作",
  run_unfinished: "还有未结束的 Run",
};

function rerunSkip(
  d: CommandDraft,
  a: Assignment,
): ModelRefusalRerunSkip | undefined {
  if (a.scope !== "work_item") return "not_work_item";
  if (a.status !== "active" || a.external) return "assignment_inactive";
  if (a.runtime_ref !== null) return "session_bound";
  const item = d.work(a.work_item_id);
  const card = d.card(item.card_id);
  if (["done", "cancelled"].includes(card.status)) return "card_closed";
  if (card.hold) return "card_held";
  if (
    !["ready", "in_progress"].includes(item.status) ||
    item.assignment_id !== a.id
  )
    return "not_in_progress";
  if (item.reported_blocker) return "blocked";
  if (stoppedByHuman(d.state.events, a.id)) return "human_stopped";
  if (hostOpsPending(d.state.events, a.id)) return "host_ops_pending";
  if (
    d
      .list("runs")
      .some(
        (r) =>
          r.assignment_id === a.id &&
          (!ended(r) || r.dispatch_stop || r.inactivity_stop),
      )
  )
    return "run_unfinished";
}

/**
 * C-924: the bound CLI of this running Run sits at its empty editor under a
 * model safeguards refusal (host screen check; only the category is kept).
 * Recorded once per Run. The first refusal of a work-item Assignment is
 * rerun in a fresh session; any later one, or one of a standing session,
 * goes to PM with the category and what to check.
 */
export function recordModelRefusal(
  state: CommandState,
  actor: Actor,
  p: { run_id: RunId; category: string },
  ports: CommandPorts,
) {
  return command(state, actor, "manage_inactive_run_stop", ports, (d) => {
    ensure(
      CATEGORY.test(p.category),
      "validation_failed",
      "Invalid refusal category",
    );
    const run = d.get("runs", p.run_id),
      a = d.get("assignments", run.assignment_id);
    ensure(
      a.status === "active" &&
        !a.external &&
        run.status === "running" &&
        !!a.runtime_ref,
      "illegal_transition",
      "Only a running Run of an active, bound Assignment can be refused",
    );
    if (modelRefusalOfRun(state, run.id))
      return { action: undefined as ModelRefusalAction | undefined };
    const action: ModelRefusalAction =
      a.scope === "work_item" && !modelRefusalRerunUsed(state, a.id)
        ? "rerun"
        : "handoff";
    const card = cardOf(d, a);
    const body =
      action === "rerun"
        ? `${a.id} 的会话被模型安全拦截（类别 ${p.category}），停在空输入框上，原会话里接着发多半还会被拦。系统结束 ${run.id}，确认终端退出后在新会话里重跑这一轮；工作区和分支保留。`
        : a.scope === "work_item"
          ? `${a.id} 的会话再次被模型安全拦截（类别 ${p.category}）。同一指派已在新会话重跑过一次，不再自动重试，交 PM 处理。${ADVICE}`
          : `${a.id}（常驻会话）被模型安全拦截（类别 ${p.category}），常驻会话不自动重跑，交 PM 处理。${ADVICE}`;
    d.emit(
      MODEL_REFUSAL_DETECTED,
      card,
      {
        assignment_id: a.id,
        run_id: run.id,
        category: p.category,
        action,
        ...(a.scope === "work_item" ? { work_item_id: a.work_item_id } : {}),
        body,
      },
      card ? { type: "system", author: "system", body } : undefined,
    );
    return { action };
  });
}

function clear(d: CommandDraft, run: Run, reason: string) {
  const { inactivity_stop: _stop, ...next } = run;
  d.put("runs", next);
  d.emit(
    MODEL_REFUSAL_STOP_WITHDRAWN,
    cardOf(d, d.get("assignments", run.assignment_id)),
    { run_id: run.id, reason },
  );
  return undefined;
}

/** The rerun refusal of this Run, and whether the session moved on since. */
function refusalFor(state: CommandState, run: Run, a: Assignment) {
  const refusal = modelRefusalOfRun(state, run.id);
  if (refusal?.action !== "rerun") return;
  return {
    refusal,
    resumed: lastRunActivity(run, a) > Date.parse(refusal.at),
  };
}

/**
 * C-924: claim (or renew) the stop fence of a Run whose refusal is to be
 * rerun. Shares the inactivity stop fence, so every launch, capacity and
 * agent check treats it as a stop in progress; `cause` keeps the inactivity
 * reaper off it.
 */
export function claimModelRefusalStop(
  state: CommandState,
  actor: Actor,
  p: { run_id: RunId },
  ports: CommandPorts,
) {
  return command(state, actor, "manage_inactive_run_stop", ports, (d) => {
    const run = d.get("runs", p.run_id),
      a = d.get("assignments", run.assignment_id),
      old = run.inactivity_stop;
    if (old && old.cause !== "model_refusal") return undefined;
    if (hostOpsPending(state.events, a.id) || run.dispatch_stop) return;
    if (old && old.lease_until > d.now) return undefined;
    if (old && !sameRef(a.runtime_ref, old.runtime_ref))
      return clear(d, run, "runtime_changed");
    const found = refusalFor(state, run, a);
    if (!old?.stopping) {
      if (!found || ended(run) || a.status !== "active" || a.external)
        return old ? clear(d, run, "refusal_target_changed") : undefined;
      if (found.resumed)
        return old ? clear(d, run, "activity_resumed") : undefined;
    }
    const ref = old?.runtime_ref ?? a.runtime_ref;
    if (!ref || !found) return undefined;
    const event = d.emit(MODEL_REFUSAL_STOP_REQUESTED, cardOf(d, a), {
      run_id: run.id,
      assignment_id: a.id,
      refusal_id: found.refusal.id,
      category: found.refusal.category,
      retry: !!old,
    });
    const next: Run = {
      ...run,
      inactivity_stop: {
        attempt_id: event.id,
        runtime_ref: ref,
        stopping: old?.stopping ?? false,
        lease_until: new Date(
          Date.parse(d.now) + INACTIVE_STOP_LEASE_MS,
        ).toISOString(),
        cause: "model_refusal",
      },
    };
    d.put("runs", next);
    return next;
  });
}

/** Recheck immediately before the host releases the terminal. */
export function startModelRefusalStop(
  state: CommandState,
  actor: Actor,
  p: {
    run_id: RunId;
    attempt_id: string;
    /** The host read the refusal at the empty editor again just now. */
    screen_refused: boolean;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "manage_inactive_run_stop", ports, (d) => {
    const run = d.get("runs", p.run_id),
      a = d.get("assignments", run.assignment_id),
      stop = run.inactivity_stop;
    if (
      !stop ||
      stop.cause !== "model_refusal" ||
      stop.attempt_id !== p.attempt_id ||
      stop.lease_until <= d.now
    )
      return undefined;
    if (!sameRef(a.runtime_ref, stop.runtime_ref))
      return clear(d, run, "runtime_changed");
    if (stop.stopping) return run;
    const found = refusalFor(state, run, a);
    if (!found || ended(run) || a.status !== "active")
      return clear(d, run, "refusal_target_changed");
    // The session moved on (a human answered it): never stop it.
    if (found.resumed) return clear(d, run, "activity_resumed");
    if (!p.screen_refused) return clear(d, run, "screen_changed");
    const next: Run = { ...run, inactivity_stop: { ...stop, stopping: true } };
    d.put("runs", next);
    d.emit(MODEL_REFUSAL_STOP_STARTED, cardOf(d, a), {
      run_id: run.id,
      attempt_id: stop.attempt_id,
    });
    return next;
  });
}

/**
 * The host proved this exact terminal exited: cancel the Run, unbind the
 * session and request one fresh-session rerun of the work item (worktree and
 * branch stay). When the rerun is not possible, PM gets the refusal.
 */
export function finishModelRefusalStop(
  state: CommandState,
  actor: Actor,
  p: {
    run_id: RunId;
    attempt_id: string;
    runtime_ref: RuntimeRef;
    exited: boolean;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "manage_inactive_run_stop", ports, (d) => {
    const run = d.get("runs", p.run_id),
      stop = run.inactivity_stop;
    if (
      !stop ||
      stop.cause !== "model_refusal" ||
      stop.attempt_id !== p.attempt_id
    )
      return undefined;
    ensure(
      stop.stopping,
      "illegal_transition",
      "A fresh refusal check must precede stop completion",
    );
    ensure(
      p.exited && sameRef(p.runtime_ref, stop.runtime_ref),
      "validation_failed",
      "Runtime exit must be confirmed for the stopped session",
    );
    const owner = d.get("assignments", run.assignment_id);
    if (!sameRef(owner.runtime_ref, stop.runtime_ref))
      return clear(d, run, "runtime_changed");
    const found = modelRefusalOfRun(state, run.id);
    const refusal: Pick<ModelRefusal, "category"> & { id?: string } = found ?? {
      category: "unclassified",
    };
    const cancelled = !ended(run);
    const { inactivity_stop: _stop, ...previous } = run;
    const next: Run = cancelled
      ? cancelRunDispatch(
          d,
          previous,
          `模型安全拦截（类别 ${refusal.category}）：主机确认终端退出后结束 Run，在新会话里重跑`,
        )
      : previous;
    d.put("runs", next);
    const a = d.get("assignments", owner.id);
    if (["running", "idle"].includes(a.runtime_state))
      d.put("assignments", {
        ...a,
        runtime_state:
          a.runtime_state === "running"
            ? unwrap(transition("runtime", a.runtime_state, "run_finished"))
            : a.runtime_state,
        runtime_ref: null,
      });
    const card = cardOf(d, a);
    const body = cancelled
      ? `模型安全拦截（类别 ${refusal.category}）：已确认 ${run.id} 的终端退出，结束这个 Run；工作项、工作区和分支保留。`
      : `模型安全拦截处理期间 ${run.id} 已自行结束；保留原结果，已确认旧终端退出。`;
    d.emit(
      MODEL_REFUSAL_STOP_FINISHED,
      card,
      {
        run_id: run.id,
        assignment_id: a.id,
        ...(refusal.id ? { refusal_id: refusal.id } : {}),
        category: refusal.category,
        cancelled,
        outcome: next.outcome,
      },
      card
        ? {
            type: "system",
            author: "system",
            body,
            run_id: run.id,
            ...(a.scope === "work_item"
              ? { work_item_id: a.work_item_id }
              : {}),
          }
        : undefined,
    );
    if (!cancelled) return next;
    const current = d.get("assignments", a.id);
    const skip = rerunSkip(d, current);
    const system = { kind: "system" as const, project_id: state.project_id };
    if (skip || current.scope !== "work_item") {
      const why = `${current.id} 的会话被模型安全拦截（类别 ${refusal.category}），Run 已结束，但没能在新会话重跑（${SKIP_TEXT[skip ?? "not_work_item"]}），交 PM 处理。${ADVICE}`;
      d.emit(
        MODEL_REFUSAL_RERUN_SKIPPED,
        card,
        {
          assignment_id: current.id,
          run_id: run.id,
          ...(refusal.id ? { refusal_id: refusal.id } : {}),
          category: refusal.category,
          reason: skip ?? "not_work_item",
          body: why,
        },
        card ? { type: "system", author: "system", body: why } : undefined,
        system,
      );
      return next;
    }
    const item = d.work(current.work_item_id);
    const resume = `${item.id} 上一个会话被模型安全拦截（类别 ${refusal.category}）中断，系统已结束 ${run.id} 并在新会话里重跑这一轮；工作区和分支保留。请先看卡片和工作区的当前进度再继续；再被拦截将交 PM。`;
    d.emit(
      "work_item_resume_requested",
      item.card_id,
      {
        work_item_id: item.id,
        assignment_id: current.id,
        role_version: current.role_version,
        model_refusal: true,
        ...(refusal.id ? { refusal_id: refusal.id } : {}),
        category: refusal.category,
        previous_run_id: run.id,
        reported_blocker_cleared: false,
        body: resume,
      },
      { type: "system", author: "system", body: resume, work_item_id: item.id },
      system,
    );
    return next;
  });
}
