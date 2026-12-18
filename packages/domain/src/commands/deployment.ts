import type { Actor, Event, HumanAction } from "../entities.js";
import { eventsOfType } from "../event-index.js";
import { adminEventActor, isAdminActor } from "../human-identity.js";
import type { AssignmentId, CardId, HumanActionId, RunId } from "../ids.js";
import { transition } from "../transitions.js";
import {
  matchesOpenHelperAction,
  workerHelperAction,
} from "../worker-helper-action.js";
import type { CommandDraft, CommandPorts, CommandState } from "./core.js";
import { command, ensure, unwrap } from "./core.js";
import {
  completeActionDraft,
  humanOnlyAction,
} from "./human-action-completion.js";
import { emitOperatorActionRequested } from "./human-action-executor.js";

export type DeploymentControl =
  | {
      readonly action: "adopt";
      readonly from: string;
      readonly to: string;
      readonly tree: string;
      readonly reason: string;
    }
  | {
      readonly action: "pin";
      readonly sha: string;
      readonly tree: string;
      readonly reason: string;
    }
  | { readonly action: "unpin"; readonly reason: string };

/** Host CLI verifies immutable Git objects before this human-only audit command. */
export function controlDeployment(
  state: CommandState,
  actor: Actor,
  input: DeploymentControl,
  ports: CommandPorts,
) {
  return command(state, actor, "control_deployment", ports, (d) => {
    ensure(
      ["adopt", "pin", "unpin"].includes(input.action),
      "validation_failed",
      "部署操作无效",
    );
    ensure(
      typeof input.reason === "string" &&
        input.reason.trim().length > 0 &&
        input.reason.length <= 1000,
      "validation_failed",
      "需要简短的人工核对说明",
    );
    const shas =
      input.action === "adopt"
        ? [input.from, input.to, input.tree]
        : input.action === "pin"
          ? [input.sha, input.tree]
          : [];
    ensure(
      shas.every(
        (sha) => typeof sha === "string" && /^[a-f0-9]{40}$/u.test(sha),
      ),
      "validation_failed",
      "部署操作需要完整提交和树 SHA",
    );
    ensure(
      input.action !== "adopt" || input.from !== input.to,
      "validation_failed",
      "认领区间不能为空",
    );
    const previous = currentDeploymentPin(state.events);
    if (input.action === "unpin" && !previous) return null;
    d.emit("host_deployment_controlled", undefined, { ...input });
    return input;
  });
}

/** Only same-project human audit events supplied by the Store authorize a pin. */
export function currentDeploymentPin(events: readonly Event[]) {
  const event = events.findLast(
    (e) =>
      e.type === "host_deployment_controlled" &&
      adminEventActor(e.actor) &&
      ["pin", "unpin"].includes((e.payload as DeploymentControl).action),
  );
  const input = event?.payload as DeploymentControl | undefined;
  return event && input?.action === "pin"
    ? { ...input, event_id: event.id }
    : undefined;
}

/**
 * C-609: a host-registered managed long operation. Host-internal only: it
 * names another project's card, so it never enters the deployment project's
 * record; the record carries `DeploymentOperationCount` instead and the
 * detail goes to the source card's own timeline.
 */
export type DeploymentOperation = {
  readonly id: string;
  readonly kind: string;
  readonly project_id: string;
  readonly card_id: string | null;
  readonly label: string;
  readonly started_at: string;
};

/** C-609: how many operations of one kind; carries no project or card. */
export type DeploymentOperationCount = {
  readonly kind: string;
  readonly count: number;
};

/** Distinct kinds per record; the host registers a handful of fixed kinds. */
export const MAX_DEPLOYMENT_OPERATION_KINDS = 20;

/** Group by kind; counts are exact, never truncated. */
export function countDeploymentOperations(
  ops: readonly Pick<DeploymentOperation, "kind">[],
): DeploymentOperationCount[] {
  const counts = new Map<string, number>();
  for (const op of ops) counts.set(op.kind, (counts.get(op.kind) ?? 0) + 1);
  return [...counts]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([kind, count]) => ({ kind, count }));
}

function validOperationCounts(list: unknown): boolean {
  return (
    Array.isArray(list) &&
    list.length <= MAX_DEPLOYMENT_OPERATION_KINDS &&
    new Set(list.map((c) => c?.kind)).size === list.length &&
    list.every(
      (c) =>
        !!c &&
        typeof c === "object" &&
        Object.keys(c).length === 2 &&
        typeof c.kind === "string" &&
        /^[a-z][a-z0-9_]{0,63}$/u.test(c.kind) &&
        Number.isSafeInteger(c.count) &&
        c.count > 0,
    )
  );
}

const copyCounts = (list: readonly DeploymentOperationCount[]) =>
  list.map(({ kind, count }) => ({ kind, count }));

/** C-650: upper bound of configurable automatic retries of one target. */
export const MAX_DEPLOYMENT_READY_RETRIES = 20;

export type DeploymentReadyRetry = {
  readonly failures: number;
  readonly max: number;
  readonly next_at?: string;
};

function validReadyRetry(retry: unknown): boolean {
  if (!retry || typeof retry !== "object" || Array.isArray(retry)) return false;
  const r = retry as Record<string, unknown>;
  return (
    Object.keys(r).every((k) => ["failures", "max", "next_at"].includes(k)) &&
    Number.isSafeInteger(r.failures) &&
    Number(r.failures) >= 1 &&
    Number.isSafeInteger(r.max) &&
    Number(r.max) >= 0 &&
    Number(r.max) <= MAX_DEPLOYMENT_READY_RETRIES &&
    (r.next_at === undefined ||
      (typeof r.next_at === "string" &&
        Number(r.failures) <= Number(r.max) &&
        Number.isFinite(Date.parse(r.next_at))))
  );
}

/** C-801: the step of the post-deployment role refresh that failed. */
export type PostDeployStep = "previous" | "snapshot" | "sync" | "unknown";
export const POST_DEPLOY_STEPS: readonly PostDeployStep[] = [
  "previous",
  "snapshot",
  "sync",
  "unknown",
];
/** C-801: bounds of the host-written, already redacted post-deploy evidence. */
export const POST_DEPLOY_ERROR_MAX = 500;
export const POST_DEPLOY_OUTPUT_MAX = 2000;
/** C-845: bounds of the in-sync lock wait evidence. */
export const POST_DEPLOY_LOCK_HOLDERS_MAX = 10;
export const POST_DEPLOY_LOCK_RETRIES_MAX = 100;

/**
 * C-845: the role sync kept finding the database locked. `retries` is how
 * often it backed off and ran again inside this one attempt, `waited_ms` the
 * time from its first run to giving up, and `holders` host-fixed labels (with
 * PIDs) of the other processes that had the database open at that moment.
 */
export type PostDeployLockWait = {
  readonly retries: number;
  readonly waited_ms: number;
  readonly holders: readonly string[];
};

/**
 * C-801: why the role refresh after a deployment did not finish, per attempt
 * (the first try and its single automatic retry). Host-written fixed texts
 * and a redacted command output tail only.
 */
export type DeploymentPostDeployFailure = {
  readonly attempts: readonly {
    readonly step: PostDeployStep;
    readonly error: string;
    readonly output_tail?: string;
    readonly lock_wait?: PostDeployLockWait;
  }[];
  /** Default roles whose pack changed, when the snapshots got that far. */
  readonly changed_roles?: readonly string[];
  /** The retry finished the refresh; nothing is left to do. */
  readonly recovered?: true;
  /** No role changed and the standing PMs are on duty: a notice, no action. */
  readonly notice_only?: true;
};

function validLockWait(
  value: unknown,
  text: (v: unknown, max: number) => boolean,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const w = value as Record<string, unknown>;
  return (
    Object.keys(w).every((k) =>
      ["retries", "waited_ms", "holders"].includes(k),
    ) &&
    Number.isSafeInteger(w.retries) &&
    Number(w.retries) >= 0 &&
    Number(w.retries) <= POST_DEPLOY_LOCK_RETRIES_MAX &&
    Number.isSafeInteger(w.waited_ms) &&
    Number(w.waited_ms) >= 0 &&
    Array.isArray(w.holders) &&
    w.holders.length <= POST_DEPLOY_LOCK_HOLDERS_MAX &&
    w.holders.every((h) => text(h, 100))
  );
}

function validPostDeployFailure(
  value: unknown,
  failed: boolean | undefined,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const f = value as Record<string, unknown>;
  const attempts = f.attempts;
  const text = (v: unknown, max: number) =>
    typeof v === "string" && v.trim().length > 0 && v.length <= max;
  return (
    Object.keys(f).every((k) =>
      ["attempts", "changed_roles", "recovered", "notice_only"].includes(k),
    ) &&
    Array.isArray(attempts) &&
    attempts.length >= 1 &&
    attempts.length <= 2 &&
    attempts.every((a: unknown) => {
      if (!a || typeof a !== "object" || Array.isArray(a)) return false;
      const r = a as Record<string, unknown>;
      return (
        Object.keys(r).every((k) =>
          ["step", "error", "output_tail", "lock_wait"].includes(k),
        ) &&
        POST_DEPLOY_STEPS.includes(r.step as PostDeployStep) &&
        text(r.error, POST_DEPLOY_ERROR_MAX) &&
        (r.output_tail === undefined ||
          text(r.output_tail, POST_DEPLOY_OUTPUT_MAX)) &&
        (r.lock_wait === undefined ||
          (r.step === "sync" && validLockWait(r.lock_wait, text)))
      );
    }) &&
    (f.changed_roles === undefined ||
      (Array.isArray(f.changed_roles) &&
        f.changed_roles.length <= 100 &&
        f.changed_roles.every((id) => text(id, 100)))) &&
    (f.recovered === undefined || f.recovered === true) &&
    (f.notice_only === undefined || f.notice_only === true) &&
    // A recovered refresh is no failure; a notice is one that needs nobody.
    (f.recovered === true
      ? !failed && f.notice_only === undefined && attempts.length === 1
      : failed === true)
  );
}

/** Host-supplied, already redacted deployment evidence; never an execution request. */
export interface DeploymentRecord {
  readonly control_event_id?: string;
  readonly attempt: string;
  readonly from: string;
  readonly to: string;
  readonly status:
    | "started"
    | "waiting_for_evidence"
    | "waiting_for_capacity"
    /** C-609: main moved again soon after a deployment; only the latest is deployed. */
    | "waiting_for_batch"
    /** C-609: managed long operations are still running; bounded wait. */
    | "waiting_for_operations"
    | "stopping"
    | "deployed"
    | "failed"
    | "rolled_back";
  readonly build: "not_run" | "passed" | "failed";
  readonly ready: boolean;
  readonly downtime_ms: number;
  readonly summary: string;
  readonly log_tail?: string;
  readonly post_deploy_failed?: boolean;
  /** C-801: present on a deployed record whose role refresh failed at least once. */
  readonly post_deploy_failure?: DeploymentPostDeployFailure;
  readonly backup_file?: string;
  readonly waiting_since?: string;
  readonly evidence_wait_exceeded?: boolean;
  readonly capacity_wait_exceeded?: boolean;
  readonly blocking_checks?: readonly { project: string; attempt: string }[];
  /** C-609: operations this deployment waited for (bounded), by kind. */
  readonly deferred_operations?: readonly DeploymentOperationCount[];
  readonly operations_wait_exceeded?: boolean;
  /** C-609: operations still running when the server was stopped anyway, by kind. */
  readonly interrupted_operations?: readonly DeploymentOperationCount[];
  /** C-609: deployments are at least this far apart; later merges are batched. */
  readonly batch_window_ms?: number;
  readonly failure_stage?: "build" | "config" | "start" | "ready" | "host";
  /**
   * C-650: durable automatic retry of a target whose start/ready failed.
   * `failures` counts failed attempts of this target (main or one human pin),
   * `max` is the configured number of retries; `next_at` is present only while
   * a retry is still scheduled, so its absence means retries are used up.
   */
  readonly ready_retry?: DeploymentReadyRetry;
  /** Same-project runs observed immediately before requesting server shutdown. */
  readonly stop_snapshot?: {
    readonly captured_at: string;
    readonly runs: readonly {
      readonly run_id: RunId;
      readonly assignment_id: AssignmentId;
      /** Standing/project-level Runs have no owning card. */
      readonly card_id: CardId | null;
    }[];
  };
}

export function recordDeployment(
  state: CommandState,
  actor: Actor,
  record: DeploymentRecord,
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    ensure(
      /^[a-f0-9]{40}$/u.test(record.from) && /^[a-f0-9]{40}$/u.test(record.to),
      "validation_failed",
      "部署记录需要完整提交 SHA",
    );
    ensure(
      Number.isFinite(record.downtime_ms) && record.downtime_ms >= 0,
      "validation_failed",
      "停服时长无效",
    );
    ensure(
      record.backup_file === undefined ||
        /^database-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.bak$/u.test(
          record.backup_file,
        ),
      "validation_failed",
      "部署备份标识必须是主机生成的文件名",
    );
    ensure(
      [record.deferred_operations, record.interrupted_operations].every(
        (list) => list === undefined || validOperationCounts(list),
      ) &&
        (record.batch_window_ms === undefined ||
          (Number.isSafeInteger(record.batch_window_ms) &&
            record.batch_window_ms > 0)),
      "validation_failed",
      "部署等待记录无效",
    );
    ensure(
      record.ready_retry === undefined ||
        (validReadyRetry(record.ready_retry) &&
          (record.status === "failed" || record.status === "rolled_back") &&
          (record.ready_retry.next_at === undefined ||
            record.status === "rolled_back")),
      "validation_failed",
      "部署自动重试记录无效",
    );
    ensure(
      record.post_deploy_failure === undefined ||
        (record.status === "deployed" &&
          validPostDeployFailure(
            record.post_deploy_failure,
            record.post_deploy_failed,
          )),
      "validation_failed",
      "部署后角色同步记录无效",
    );
    const postDeploy = record.post_deploy_failure;
    d.emit("host_deployment_recorded", undefined, {
      ...record,
      ...(postDeploy
        ? {
            post_deploy_failure: {
              attempts: postDeploy.attempts.map((a) => ({
                step: a.step,
                error: a.error,
                ...(a.output_tail === undefined
                  ? {}
                  : { output_tail: a.output_tail }),
                ...(a.lock_wait
                  ? {
                      lock_wait: {
                        retries: a.lock_wait.retries,
                        waited_ms: a.lock_wait.waited_ms,
                        holders: [...a.lock_wait.holders],
                      },
                    }
                  : {}),
              })),
              ...(postDeploy.changed_roles
                ? { changed_roles: [...postDeploy.changed_roles] }
                : {}),
              ...(postDeploy.recovered ? { recovered: true as const } : {}),
              ...(postDeploy.notice_only ? { notice_only: true as const } : {}),
            },
          }
        : {}),
      ...(record.stop_snapshot
        ? {
            stop_snapshot: {
              captured_at: record.stop_snapshot.captured_at,
              runs: record.stop_snapshot.runs.map((r) => ({ ...r })),
            },
          }
        : {}),
      ...(record.deferred_operations
        ? { deferred_operations: copyCounts(record.deferred_operations) }
        : {}),
      ...(record.interrupted_operations
        ? {
            interrupted_operations: copyCounts(record.interrupted_operations),
          }
        : {}),
      ...(record.ready_retry
        ? {
            ready_retry: {
              failures: record.ready_retry.failures,
              max: record.ready_retry.max,
              ...(record.ready_retry.next_at === undefined
                ? {}
                : { next_at: record.ready_retry.next_at }),
            },
          }
        : {}),
    });
    return record;
  });
}

/** Snapshot and audit in the host's write transaction, before any stop signal. */
export function recordDeploymentStop(
  state: CommandState,
  actor: Actor,
  record: DeploymentRecord,
  ports: CommandPorts,
) {
  const assignments = new Map(state.assignments.map((a) => [a.id, a]));
  const workItems = new Map(state.work_items.map((w) => [w.id, w]));
  return recordDeployment(
    state,
    actor,
    {
      ...record,
      status: "stopping",
      summary: "构建已完成，准备停止旧 server",
      stop_snapshot: {
        captured_at: ports.clock.now(),
        runs: state.runs
          .filter((r) => r.status === "running")
          .map((r) => {
            const a = assignments.get(r.assignment_id);
            return {
              run_id: r.id,
              assignment_id: r.assignment_id,
              card_id:
                a?.scope === "work_item"
                  ? (workItems.get(a.work_item_id)?.card_id ?? null)
                  : null,
            };
          }),
      },
    },
    ports,
  );
}

export function recordHelperUpgradeChecks(
  state: CommandState,
  actor: Actor,
  p: {
    human_action_id: HumanActionId;
    text?: string;
    /** C-890: shares the completion rules; helper actions offer no options. */
    option?: string;
    attachments?: readonly string[];
    machine_id: string | null;
    binding: string | null;
    checks: Omit<NonNullable<HumanAction["helper_checks"]>, "at">;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "request_human_action", ports, (d) => {
    const action = d.get("human_actions", p.human_action_id);
    const upgrade = workerHelperAction(state, action);
    ensure(
      isAdminActor(actor) &&
        action.requested_by === "system" &&
        !!upgrade &&
        upgrade.machine_id === p.machine_id &&
        (!action.helper_upgrade ||
          action.helper_upgrade.binding === p.binding) &&
        action.status === "open",
      "illegal_transition",
      "待办或检查目标已变化",
    );
    ensure(
      (!!p.binding &&
        !!p.machine_id &&
        d
          .list("machines")
          .some((m) => m.id === p.machine_id && m.herdr_machine === m.id)) ||
        (p.checks.worker.status === "failed" &&
          p.checks.machine.status === "failed"),
      "validation_failed",
      "机器未绑定，不能记录核验通过",
    );
    const helper_checks = { ...p.checks, at: d.now };
    const updated = { ...action, helper_checks };
    d.put("human_actions", updated);
    d.emit("worker_helper_upgrade_checked", undefined, {
      human_action_id: action.id,
      worker: helper_checks.worker.status,
      machine: helper_checks.machine.status,
    });
    return [p.checks.worker, p.checks.machine].every(
      (r) => r.status === "passed" && !r.failed_steps.length,
    )
      ? completeActionDraft(d, p, true)
      : updated;
  });
}

/** Internal patrol only: the host owns both fresh, binding-scoped checks. */
export function completeVerifiedHelperAction(
  state: CommandState,
  actor: Actor,
  target: {
    human_action_id: HumanActionId;
    machine_id: string;
    binding: string;
    key: string;
    checks: Omit<NonNullable<HumanAction["helper_checks"]>, "at">;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    const action = d.get("human_actions", target.human_action_id);
    if (
      ![target.checks.worker, target.checks.machine].every(
        (r) => r.status === "passed" && !r.failed_steps.length,
      ) ||
      !matchesOpenHelperAction(state, action, target) ||
      !d
        .list("machines")
        .some((m) => m.id === target.machine_id && m.herdr_machine === m.id)
    )
      return;
    d.put("human_actions", {
      ...action,
      helper_checks: { at: d.now, ...target.checks },
    });
    d.emit("worker_helper_upgrade_checked", undefined, {
      human_action_id: action.id,
      machine_id: target.machine_id,
      release_key: target.key,
      sha256_match: true,
      worker: target.checks.worker.status,
      machine: target.checks.machine.status,
    });
    completeActionDraft(
      d,
      {
        human_action_id: action.id,
        text: `${d.now} 系统核验机器 ${target.machine_id}：三个 helper 文件的 SHA-256 均与当前部署一致；worker check 和 machine check 均通过。`,
      },
      true,
    );
  });
}
interface DeploymentActionInput {
  readonly terminal?: HumanAction["terminal"];
  readonly helper_upgrade?: HumanAction["helper_upgrade"];
  readonly key: string;
  readonly instructions: string;
  readonly reason?: "evidence_wait" | "worker_maintenance";
  /**
   * C-801: the host operator performs it (never pushed to the owner). Only
   * for host-observed deployment failures the operator can check on the host.
   */
  readonly executor?: "operator";
}

function supersedeHelperAction(
  d: CommandDraft,
  action: HumanAction,
  reason: string,
) {
  const source = "worker_helper_superseded";
  d.put("human_actions", {
    ...action,
    status: unwrap(transition("human_action", action.status, "cancel")),
    cancellation: { reason, by: d.author, at: d.now, source },
  });
  d.emit("human_action_cancelled", undefined, {
    human_action_id: action.id,
    reason,
    source,
  });
}

/** Internal system handoff, not a claim that an administrator performed the install. */
export function retireVerifiedHelperAction(
  state: CommandState,
  actor: Actor,
  target: { machine_id: string; binding: string; key: string },
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    for (const action of d.list("human_actions")) {
      if (
        action.status !== "open" ||
        action.helper_upgrade?.binding !== target.binding
      )
        continue;
      const origin = workerHelperAction(state, action);
      if (origin?.machine_id === target.machine_id && origin.key === target.key)
        supersedeHelperAction(
          d,
          action,
          "该绑定和版本已通过自动升级核验，不再需要人工安装",
        );
    }
  });
}

/** C-599: one namespace of host-refreshed worker notices per machine. */
const REFRESHABLE_PREFIX = /^worker-agent-tools:[a-zA-Z0-9][a-zA-Z0-9._-]*:$/u;

/**
 * Internal system handoff: cancel the open worker maintenance notices of one
 * refreshable namespace whose command no longer matches the current binding
 * and release (`keep` is the current key, if any). Never reports them done.
 */
export function retireWorkerMaintenanceActions(
  state: CommandState,
  actor: Actor,
  target: { prefix: string; keep?: string; reason: string },
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    ensure(
      REFRESHABLE_PREFIX.test(target.prefix) &&
        (target.keep === undefined || target.keep.startsWith(target.prefix)) &&
        target.reason.trim().length > 0,
      "validation_failed",
      "只能淘汰同一台机器的可刷新维护待办",
    );
    const actions = new Map(d.list("human_actions").map((h) => [h.id, h]));
    for (const e of eventsOfType(
      state.events,
      "host_deployment_action_requested",
    )) {
      const p = e.payload as {
        key?: unknown;
        reason?: unknown;
        human_action_id?: unknown;
      };
      if (
        e.actor.kind !== "system" ||
        e.actor.project_id !== state.project_id ||
        e.card_id ||
        p.reason !== "worker_maintenance" ||
        typeof p.key !== "string" ||
        !p.key.startsWith(target.prefix) ||
        p.key === target.keep
      )
        continue;
      const action = actions.get(p.human_action_id as HumanActionId);
      if (
        action?.status !== "open" ||
        action.requested_by !== "system" ||
        action.card_id ||
        action.blocked_work_items.length
      )
        continue;
      supersedeHelperAction(d, action, target.reason);
      actions.delete(action.id);
    }
  });
}

/** C-1028: one readiness item of one machine; never helper drift or attachment tools. */
const READINESS_KEY =
  /^worker-readiness:[a-zA-Z0-9][a-zA-Z0-9._-]*:(?!helper$|agent_tools$)[a-z][a-z0-9_]*$/u;

/**
 * C-1028 internal system handoff: the readiness item of this key is ok again,
 * so its open maintenance notices are done. Only open notices the project's
 * system raised for this exact key are closed; one a person or PM already
 * completed or cancelled stays as it is.
 */
export function resolveWorkerMaintenanceAction(
  state: CommandState,
  actor: Actor,
  target: { key: string; text: string },
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    ensure(
      READINESS_KEY.test(target.key) && target.text.trim().length > 0,
      "validation_failed",
      "只能按恢复的就绪巡检项结掉对应的维护待办",
    );
    const actions = new Map(d.list("human_actions").map((h) => [h.id, h]));
    const closed: HumanActionId[] = [];
    for (const e of eventsOfType(
      state.events,
      "host_deployment_action_requested",
    )) {
      const p = e.payload as {
        key?: unknown;
        reason?: unknown;
        human_action_id?: unknown;
      };
      if (
        e.actor.kind !== "system" ||
        e.actor.project_id !== state.project_id ||
        e.card_id ||
        p.reason !== "worker_maintenance" ||
        p.key !== target.key
      )
        continue;
      const action = actions.get(p.human_action_id as HumanActionId);
      if (
        action?.status !== "open" ||
        action.requested_by !== "system" ||
        action.card_id ||
        action.blocked_work_items.length
      )
        continue;
      d.put("human_actions", {
        ...action,
        status: unwrap(transition("human_action", action.status, "complete")),
        result: { text: target.text, attachments: [], at: d.now },
      });
      // No `result` in the payload: a recovered check is not an owner notice.
      d.emit(
        "human_action_completed",
        undefined,
        {
          human_action_id: action.id,
          basis: "readiness_recovered",
          resume_work_items: [],
        },
        { type: "human_action", human_action_id: action.id, body: target.text },
      );
      actions.delete(action.id);
      closed.push(action.id);
    }
    return closed;
  });
}

export function requestDeploymentAction(
  state: CommandState,
  actor: Actor,
  input: DeploymentActionInput,
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    if (input.helper_upgrade) {
      for (const previous of d.list("human_actions")) {
        if (previous.status !== "open") continue;
        const old = workerHelperAction(state, previous);
        if (
          !old ||
          old.machine_id !== input.helper_upgrade.machine_id ||
          old.key === input.key
        )
          continue;
        const reason = "已由当前发行版的 worker 升级待办取代";
        supersedeHelperAction(d, previous, reason);
      }
    }
    const prior = state.events.findLast(
      (e) =>
        e.type === "host_deployment_action_requested" &&
        !e.card_id &&
        e.actor.kind === "system" &&
        e.actor.project_id === state.project_id &&
        (e.payload as { key?: string }).key === input.key,
    );
    const existing =
      prior &&
      d
        .list("human_actions")
        .find(
          (h) =>
            h.id ===
            (prior.payload as { human_action_id?: string }).human_action_id,
        );
    if (
      existing &&
      (input.reason !== "worker_maintenance" || existing.status === "open")
    ) {
      if (
        input.helper_upgrade &&
        (existing.terminal?.command !== input.terminal?.command ||
          existing.instructions !== input.instructions ||
          existing.helper_upgrade?.binding !== input.helper_upgrade.binding)
      ) {
        const { terminal: _old, helper_checks: _checks, ...rest } = existing;
        const updated = {
          ...rest,
          instructions: input.instructions,
          helper_upgrade: input.helper_upgrade,
          ...(input.terminal ? { terminal: input.terminal } : {}),
        };
        d.put("human_actions", updated);
        d.emit("worker_helper_upgrade_updated", undefined, {
          human_action_id: updated.id,
        });
        return updated;
      }
      return existing;
    }
    return createDeploymentAction(d, input);
  });
}

function createDeploymentAction(d: CommandDraft, input: DeploymentActionInput) {
  const id = d.ids.next(d.state.project_id, "human_action");
  // C-801: worker maintenance keeps its own internal host ops owner.
  const operator =
    input.executor === "operator" && input.reason !== "worker_maintenance";
  const action: HumanAction = {
    id,
    key: id,
    requested_by: "system",
    ...(input.terminal ? { terminal: input.terminal } : {}),
    ...(input.helper_upgrade ? { helper_upgrade: input.helper_upgrade } : {}),
    status: "open",
    ...(input.reason ? { category: "general" as const } : {}),
    ...(operator ? { executor: "operator" as const } : {}),
    triage:
      input.reason === "worker_maintenance"
        ? "host"
        : input.reason === "evidence_wait"
          ? "pm_ops"
          : "human",
    ...(input.reason === "worker_maintenance"
      ? { host_operator: "host_ops" as const }
      : {}),
    instructions: input.instructions,
    why_human:
      input.reason === "worker_maintenance"
        ? "请主机运维核对远程 worker；需要 root 安装时请管理员处理"
        : input.reason === "evidence_wait"
          ? "中心 main 持续缺少合并门禁证据，请后台分拣核对"
          : "部署或角色权限变更需要主机管理员处理，Agent 没有执行权限",
    expected_return: "记录核对及处理结果后标记完成",
    blocked_work_items: [],
  };
  d.put("human_actions", action);
  d.emit("host_deployment_action_requested", undefined, {
    key: input.key,
    ...(input.reason === "worker_maintenance" ? { reason: input.reason } : {}),
    human_action_id: id,
  });
  d.emit("human_action_requested", undefined, {
    ...(input.reason === "worker_maintenance"
      ? { disposition: "host" as const }
      : {}),
    human_action_id: id,
    blocked_work_items: [],
    ...(operator
      ? { executor: "operator" as const, executor_basis: "explicit" as const }
      : {}),
  });
  if (operator) emitOperatorActionRequested(d, action, "requested", "explicit");
  return action;
}

/** Only the watch process supplies a verified tree comparison. A notice is never deployment authority. */
export function reconcileSupervisorNotice(
  state: CommandState,
  actor: Actor,
  input: {
    supervisor: string;
    main: string;
    affected: readonly string[];
    /**
     * C-767: the watch process upgrades itself; record the verified change
     * once, without a human action. Failures raise their own action.
     */
    automatic?: boolean;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    const { supervisor, main, affected } = input;
    const automatic = input.automatic === true;
    ensure(
      [supervisor, main].every((sha) => /^[a-f0-9]{40}$/u.test(sha)),
      "validation_failed",
      "需要完整提交 SHA",
    );
    const key = `supervisor-outdated:${supervisor}`;
    let current: HumanAction | undefined;
    for (const e of eventsOfType(
      state.events,
      "host_deployment_action_requested",
    )) {
      if (
        e.actor.kind !== "system" ||
        e.actor.project_id !== state.project_id ||
        e.card_id
      )
        continue;
      const request = e.payload as { key: string; human_action_id: string };
      if (!/^supervisor-outdated:[a-f0-9]{40}$/u.test(request.key)) continue;
      const action = d
        .list("human_actions")
        .find((h) => h.id === request.human_action_id);
      if (
        action?.requested_by !== "system" ||
        action.card_id ||
        action.blocked_work_items.length
      )
        continue;
      if (request.key === key) current = action;
      if (action.status !== "open" || (request.key === key && affected.length))
        continue;
      const reason =
        request.key === key
          ? `监督器 ${supervisor} 与中心 main ${main} 没有监督器运行差异，无需升级`
          : `该提醒所指的监督器版本已不在运行，当前为 ${supervisor}，旧提醒无需处理`;
      d.put("human_actions", {
        ...action,
        status: unwrap(transition("human_action", action.status, "cancel")),
        cancellation: {
          reason,
          by: d.author,
          at: d.now,
          source: "supervisor_rechecked",
        },
      });
      d.emit("human_action_cancelled", undefined, {
        human_action_id: action.id,
        reason,
        source: "supervisor_rechecked",
      });
    }
    // C-770: after a failed or rolled-back self-upgrade of this version, its
    // Needs You item already says to upgrade by hand. Point the reminder at
    // it instead of opening a second item for the same thing.
    const failure = automatic
      ? undefined
      : supervisorUpgradeEvents(state.events, state.project_id)
          .filter(
            (e) =>
              e.from === supervisor &&
              (e.status === "failed" || e.status === "rolled_back") &&
              e.human_action_id,
          )
          .at(-1);
    const failureAction =
      failure &&
      d.list("human_actions").find((h) => h.id === failure.human_action_id);
    // Legacy false alarms do not consume the one verified reminder per running SHA.
    // C-767: an automatic record never consumes the human reminder either.
    // C-770: a failed attempt is folded once, even after an earlier reminder.
    if (
      !affected.length ||
      eventsOfType(state.events, "host_deployment_supervisor_change").some(
        (e) => {
          const p = e.payload as {
            supervisor?: string;
            automatic?: boolean;
            upgrade_attempt?: string;
          };
          return (
            e.actor.kind === "system" &&
            e.actor.project_id === state.project_id &&
            !e.card_id &&
            p.supervisor === supervisor &&
            (automatic
              ? p.automatic === true
              : failure && failureAction
                ? p.upgrade_attempt === failure.attempt
                : !p.automatic)
          );
        },
      )
    )
      return;
    if (automatic) {
      d.emit("host_deployment_supervisor_change", undefined, {
        supervisor,
        main,
        affected: [...affected],
        automatic: true,
      });
      return;
    }
    if (failure && failureAction) {
      if (current?.status === "open") {
        const reason = `已并入监督器自动升级失败待办 ${failureAction.id}`;
        d.put("human_actions", {
          ...current,
          status: unwrap(transition("human_action", current.status, "cancel")),
          cancellation: {
            reason,
            by: d.author,
            at: d.now,
            source: "supervisor_rechecked",
          },
        });
        d.emit("human_action_cancelled", undefined, {
          human_action_id: current.id,
          reason,
          source: "supervisor_rechecked",
        });
      }
      if (failureAction.status === "open")
        d.put("human_actions", {
          ...failureAction,
          instructions: `${failureAction.instructions}\n到中心 main ${main} 的监督器差异涉及：${affected.join("、")}。`,
        });
      d.emit("host_deployment_supervisor_change", undefined, {
        supervisor,
        main,
        affected: [...affected],
        human_action_id: failureAction.id,
        upgrade_attempt: failure.attempt,
      });
      return;
    }
    if (
      current &&
      current.status !== "open" &&
      current.cancellation?.source !== "supervisor_rechecked"
    )
      return;
    const instructions = `部署监督器仍运行 ${supervisor}。到中心 main ${main} 的差异涉及：${affected.join("、")}。请按 cardigan-deploy README「升级监督器本身」在维护窗口更新；系统不会自我升级。`;
    const action =
      current?.status === "open"
        ? { ...current, instructions }
        : createDeploymentAction(d, { key, instructions });
    if (current?.status === "open") d.put("human_actions", action);
    d.emit("host_deployment_supervisor_change", undefined, {
      supervisor,
      main,
      affected: [...affected],
      human_action_id: action.id,
    });
  });
}

/** C-767: every stage of an automatic supervisor self-upgrade attempt. */
export type SupervisorUpgradeStatus =
  | "started"
  | "restarting"
  | "completed"
  | "rolled_back"
  | "failed";

const SUPERVISOR_UPGRADE_TERMINAL: readonly SupervisorUpgradeStatus[] = [
  "completed",
  "rolled_back",
  "failed",
];

export interface SupervisorUpgradeEvent {
  readonly attempt: string;
  readonly from: string;
  readonly to: string;
  readonly status: SupervisorUpgradeStatus;
  readonly summary: string;
  readonly human_action_id?: string;
}

function supervisorUpgradeEvents(events: readonly Event[], project: string) {
  return eventsOfType(events, "host_supervisor_upgrade")
    .filter(
      (e) =>
        e.actor.kind === "system" &&
        e.actor.project_id === project &&
        !e.card_id,
    )
    .map((e) => e.payload as unknown as SupervisorUpgradeEvent);
}

/**
 * C-767: whether the running supervisor may still upgrade itself. Any failed
 * or rolled-back attempt from this SHA hands the upgrade back to a human, so a
 * broken target never turns into a restart loop. `active` is an attempt that
 * has not reached a terminal record yet.
 */
export function supervisorUpgradeState(
  events: readonly Event[],
  project: string,
  supervisor: string,
): { readonly blocked: boolean; readonly active?: SupervisorUpgradeEvent } {
  const own = supervisorUpgradeEvents(events, project).filter(
    (e) => e.from === supervisor,
  );
  const blocked = own.some(
    (e) => e.status === "failed" || e.status === "rolled_back",
  );
  const ended = new Set(
    own
      .filter((e) => SUPERVISOR_UPGRADE_TERMINAL.includes(e.status))
      .map((e) => e.attempt),
  );
  const active = own.findLast((e) => !ended.has(e.attempt));
  return active ? { blocked, active } : { blocked };
}

/**
 * C-767: host-written audit of an automatic supervisor self-upgrade. Only the
 * watch process and its restart helper call this; it is never upgrade
 * authority. A failed or rolled-back attempt opens one human action.
 */
export function recordSupervisorUpgrade(
  state: CommandState,
  actor: Actor,
  input: {
    attempt: string;
    from: string;
    to: string;
    status: SupervisorUpgradeStatus;
    summary: string;
  },
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    const { attempt, from, to, status, summary } = input;
    ensure(
      [from, to].every(
        (sha) => typeof sha === "string" && /^[a-f0-9]{40}$/u.test(sha),
      ) && from !== to,
      "validation_failed",
      "需要两个不同的完整提交 SHA",
    );
    ensure(
      typeof attempt === "string" &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(attempt),
      "validation_failed",
      "升级尝试编号无效",
    );
    ensure(
      ["started", "restarting", ...SUPERVISOR_UPGRADE_TERMINAL].includes(
        status,
      ),
      "validation_failed",
      "升级状态无效",
    );
    ensure(
      typeof summary === "string" &&
        summary.trim().length > 0 &&
        summary.length <= 2000,
      "validation_failed",
      "需要简短的升级说明",
    );
    const prior = supervisorUpgradeEvents(
      state.events,
      state.project_id,
    ).filter((e) => e.attempt === attempt);
    // A terminal record is final; repeated helper writes are idempotent.
    if (
      prior.some(
        (e) =>
          e.status === status || SUPERVISOR_UPGRADE_TERMINAL.includes(e.status),
      )
    )
      return;
    if (status === "started")
      ensure(!prior.length, "invariant_violation", "该升级尝试已经开始");
    else
      ensure(
        prior.some(
          (e) => e.status === "started" && e.from === from && e.to === to,
        ),
        "invariant_violation",
        "升级尝试尚未开始或版本不符",
      );
    let human_action_id: string | undefined;
    if (status === "failed" || status === "rolled_back") {
      const action = createDeploymentAction(d, {
        key: `supervisor-upgrade:${attempt}`,
        instructions: `部署监督器自动升级（${from} → ${to}）${status === "rolled_back" ? "健康检查未通过，已用备份回滚" : "未完成"}：${summary}。系统不再自动升级这个监督器版本，请按 cardigan-deploy README「升级监督器本身」核对并处理。`,
      });
      human_action_id = action.id;
    }
    d.emit("host_supervisor_upgrade", undefined, {
      attempt,
      from,
      to,
      status,
      summary,
      ...(human_action_id ? { human_action_id } : {}),
    });
  });
}

/** Old installations already recorded the role and action in a system request key. */
export function pendingRoleConflictActions(state: CommandState) {
  const open = new Map(
    state.human_actions
      .filter(
        (a) => a.status === "open" && !a.card_id && a.requested_by === "system",
      )
      .map((a) => [a.id, a]),
  );
  if (!open.size) return [];
  return eventsOfType(state.events, "host_deployment_action_requested").flatMap(
    (e) => {
      if (
        e.actor.kind !== "system" ||
        e.actor.project_id !== state.project_id ||
        e.card_id
      )
        return [];
      const p = e.payload as { key?: string; human_action_id?: HumanActionId };
      const role =
        /^deployment-role-manual:([^:]+):[1-9]\d*:[a-f0-9]{64}$/u.exec(
          p.key ?? "",
        )?.[1];
      const action = p.human_action_id && open.get(p.human_action_id);
      return role && action ? [{ role, action }] : [];
    },
  );
}

/** The host compares the installed role policies inside this same write transaction. */
export function resolveMatchedRoleActions(
  state: CommandState,
  actor: Actor,
  matched: ReadonlySet<string>,
  ports: CommandPorts,
) {
  return command(state, actor, "record_deployment", ports, (d) => {
    for (const { role, action } of pendingRoleConflictActions(state)) {
      if (matched.has(role) && !humanOnlyAction(d, action))
        completeActionDraft(d, {
          human_action_id: action.id,
          text: `角色 ${role} 当前规则已与默认包一致，升级冲突已解除。`,
        });
    }
  });
}
