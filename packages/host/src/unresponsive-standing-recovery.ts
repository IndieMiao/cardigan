import {
  type Assignment,
  beginUnresponsiveStandingRestart,
  type Clock,
  type CommandState,
  DEFAULT_UNRESPONSIVE_STANDING_MS,
  DEFAULT_UNRESPONSIVE_STANDING_RETRY,
  type HostOpsExecution,
  openUnresponsiveStandingRestarts,
  type ProjectId,
  planUnresponsiveStandingRestart,
  type Runtime,
  type RuntimeRef,
  recordUnresponsiveStandingFailure,
  retryUnresponsiveStandingRestart,
  stalledUnresponsiveRetries,
  UNRESPONSIVE_STANDING_EVENTS,
  type UnresponsiveStandingRetry,
  unresponsiveStandingCoverage,
  withdrawUnresponsiveStandingRestart,
} from "@cardigan/domain";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import {
  recordNotification,
  type Store,
  unfinishedBellAttempts,
} from "@cardigan/store";
import { recoveryPm } from "./automatic-context-restart.js";
import {
  boundIdlePrompt,
  idlePromptBinding,
  sessionHarness,
} from "./idle-prompt.js";
import { stallWorkspace, writableInPlace } from "./stall-evidence.js";
import {
  type StandingExitPolicy,
  standingExitPolicy,
  standingExitSteps,
} from "./standing-session-exit.js";

export interface UnresponsiveStandingPolicy {
  /** Card MCP silence of the running Run before the session is suspect. */
  readonly threshold_ms: number;
  /** The idle prompt must be seen continuously this long. */
  readonly idle_ms: number;
}
export const DEFAULT_UNRESPONSIVE_STANDING_IDLE_MS = 60_000;

/** C-1064 host policy; unset variables keep the defaults, invalid ones fail. */
export function unresponsiveStandingPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): UnresponsiveStandingPolicy {
  return {
    threshold_ms: positive(
      env,
      "CARDIGAN_UNRESPONSIVE_STANDING_MS",
      DEFAULT_UNRESPONSIVE_STANDING_MS,
    ),
    idle_ms: positive(
      env,
      "CARDIGAN_UNRESPONSIVE_STANDING_IDLE_MS",
      DEFAULT_UNRESPONSIVE_STANDING_IDLE_MS,
    ),
  };
}

function positive(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`Invalid ${name}`);
  return value;
}

/**
 * C-1081 retry policy: attempts per stuck Run (including the first), the
 * pause between them and how long after that pause the next attempt may take
 * to begin; unset variables keep the defaults, invalid ones fail.
 */
export function unresponsiveStandingRetryPolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): UnresponsiveStandingRetry {
  return {
    attempts: positive(
      env,
      "CARDIGAN_UNRESPONSIVE_STANDING_ATTEMPTS",
      DEFAULT_UNRESPONSIVE_STANDING_RETRY.attempts,
    ),
    retry_ms: positive(
      env,
      "CARDIGAN_UNRESPONSIVE_STANDING_RETRY_MS",
      DEFAULT_UNRESPONSIVE_STANDING_RETRY.retry_ms,
    ),
    next_attempt_ms: positive(
      env,
      "CARDIGAN_UNRESPONSIVE_STANDING_NEXT_ATTEMPT_MS",
      DEFAULT_UNRESPONSIVE_STANDING_RETRY.next_attempt_ms,
    ),
  };
}

/** Exit-flow reasons that prove this attempt cannot finish on its own. */
function definiteFailure(reason: string) {
  return (
    reason === "standing_exit_unconfirmed" ||
    reason.startsWith("standing_exit_withdrawn:") ||
    reason === "当前主机无法确认旧会话退出"
  );
}

const system = (project: ProjectId) =>
  ({ kind: "system", project_id: project }) as const;

/**
 * C-1064 (FEY-H-9): the standing PM's Run still counts as running, its local
 * terminal sits at the empty prompt and no Card MCP request reached the
 * server for a whole threshold. The stall rows keep `client_execution_
 * unconfirmed` (nothing else may stop a running Run); this recovery proves
 * the stronger facts itself and starts the same host_ops standing restart as
 * `pm restart`, which stops the old terminal and proves its exit before the
 * successor is queued. One attempt per Run; a failure goes to the human.
 */
export class UnresponsiveStandingRecovery {
  /** First continuous idle observation per (project, Assignment, Run). */
  private readonly idleSince = new Map<string, number>();
  constructor(
    private store: Store,
    private clock: Clock,
    private runtime: Runtime,
    private signal: AbortSignal,
    private execution: (
      project: ProjectId,
      machine: Assignment["machine_id"],
    ) => ExecutionConfig | undefined,
    /** False only when this host cannot stop the bound terminal (C-152). */
    private owns: (ref: RuntimeRef) => boolean = () => true,
    private policy: UnresponsiveStandingPolicy = unresponsiveStandingPolicy(),
    private exit: StandingExitPolicy = standingExitPolicy(),
    private retry: UnresponsiveStandingRetry = unresponsiveStandingRetryPolicy(),
  ) {}

  /** C-1081: whether this recovery still covers the Assignment's silent Run. */
  covers(state: CommandState, assignment_id: Assignment["id"]) {
    return !!unresponsiveStandingCoverage(
      state,
      assignment_id,
      this.clock.now(),
      this.retry,
    );
  }

  /**
   * Synchronous pass: settles open attempts and reports whether any standing
   * PM is a candidate. The patrol awaits `tick` only then, so an idle pass
   * adds no await (other recoveries' timing stays as it was).
   */
  due(project: ProjectId) {
    const state = this.store.uow.read((tx) => loadCommandState(tx, project));
    this.settle(project, state);
    const now = this.clock.now();
    const candidates = state.assignments.filter((a) =>
      planUnresponsiveStandingRestart(
        state,
        a,
        now,
        this.policy.threshold_ms,
        this.retry,
      ),
    );
    if (!candidates.length)
      for (const key of this.idleSince.keys())
        if (key.startsWith(`[${JSON.stringify(project)},`))
          this.idleSince.delete(key);
    return candidates.length > 0;
  }

  async tick(
    project: ProjectId,
    snapshot: (
      a: Assignment,
      p: ProjectId,
    ) => Promise<NonNullable<HostOpsExecution["snapshot"]>>,
  ) {
    const state = this.store.uow.read((tx) => loadCommandState(tx, project));
    const now = this.clock.now();
    const due = new Set<string>();
    for (const a of state.assignments) {
      if (this.signal.aborted) return;
      const plan = planUnresponsiveStandingRestart(
        state,
        a,
        now,
        this.policy.threshold_ms,
        this.retry,
      );
      const ref = a.runtime_ref;
      if (!plan || !ref || !this.owns(ref)) continue;
      if (unfinishedBellAttempts(this.store.database, project, a.id).length)
        continue;
      const key = JSON.stringify([project, a.id, plan.run_id]);
      due.add(key);
      const observation = await this.idle(state, a, ref);
      if (this.signal.aborted) return;
      if (!observation) {
        this.idleSince.delete(key);
        continue;
      }
      const at = Date.parse(now);
      const since = this.idleSince.get(key) ?? at;
      this.idleSince.set(key, since);
      if (at - since < this.policy.idle_ms) continue;
      const workspace = await stallWorkspace(
        state,
        a,
        this.execution(project, a.machine_id),
        this.signal,
      );
      if (!(writableInPlace(workspace) || workspace === "no_worktree"))
        continue;
      let launch: NonNullable<HostOpsExecution["snapshot"]>;
      try {
        launch = await snapshot(a, project);
      } catch {
        continue; // Retried on the next patrol while the plan still holds.
      }
      if (this.signal.aborted) return;
      this.begin(project, a, plan.run_id, launch, observation);
      this.idleSince.delete(key);
    }
    for (const key of this.idleSince.keys())
      if (key.startsWith(`[${JSON.stringify(project)},`) && !due.has(key))
        this.idleSince.delete(key);
  }

  /** Terminal evidence: alive and idle by its own report, or at the bound
   * CLI's empty editor (Claude Code / Codex report no activity to hc). */
  private async idle(state: CommandState, a: Assignment, ref: RuntimeRef) {
    const seen = await this.runtime.status(ref).catch(() => undefined);
    if (!seen?.ok || seen.value.process !== "alive") return;
    const { agent } = seen.value;
    if (agent === "idle" || agent === "done") return `alive/${agent}`;
    if (agent !== "unknown") return;
    const binding = idlePromptBinding(
      state.project_id,
      a,
      sessionHarness(state, a),
    );
    return binding && (await boundIdlePrompt(this.runtime, ref, binding))
      ? "alive/unknown; bound_idle_prompt"
      : undefined;
  }

  private begin(
    project: ProjectId,
    a: Assignment,
    run_id: string,
    snapshot: NonNullable<HostOpsExecution["snapshot"]>,
    observation: string,
  ) {
    this.store.uow.run((tx) => {
      const fresh = loadCommandState(tx, project);
      const owner = fresh.assignments.find((v) => v.id === a.id);
      const same = (v: Assignment) =>
        JSON.stringify([
          v.status,
          v.role_version,
          v.session_ref,
          v.runtime_ref,
          v.last_mcp_activity_at,
        ]);
      if (
        !owner ||
        same(owner) !== same(a) ||
        unfinishedBellAttempts(this.store.database, project, a.id).length
      )
        return;
      const effect = beginUnresponsiveStandingRestart(
        fresh,
        system(project),
        {
          assignment_id: a.id,
          run_id: run_id as Parameters<
            typeof beginUnresponsiveStandingRestart
          >[2]["run_id"],
          threshold_ms: this.policy.threshold_ms,
          retry: this.retry,
          snapshot,
          observation,
        },
        { clock: this.clock, ids: tx.ids },
      );
      if (effect.ok) persistEffect(tx, project, effect.value);
    });
  }

  /**
   * Close attempts that cannot succeed. A session that called Card MCP again
   * before any stop step simply keeps running. A definite exit failure after
   * a stop step goes to the human at once. C-1081: an attempt that sent no
   * stop step (the session was only judged busy, or nothing was proved by the
   * deadline) is tried again later while attempts remain; the deadline leaves
   * the exit flow its own overdue pass and grace first, so it never races it.
   */
  private settle(project: ProjectId, state: CommandState) {
    // C-1081 (V-3954): a retry whose next attempt never began (the terminal
    // stayed busy, so its idle prompt never came) is the human's now; the
    // failure reuses an item still open for the Assignment.
    for (const request of stalledUnresponsiveRetries(
      state,
      this.clock.now(),
      this.retry,
    )) {
      const p = request.payload as { assignment_id?: string };
      const reason = state.events.findLast(
        (e) =>
          e.type === UNRESPONSIVE_STANDING_EVENTS.settled &&
          (e.payload as { request_id?: string }).request_id === request.id,
      )?.payload as { reason?: string } | undefined;
      this.write(
        project,
        (fresh, ports) =>
          recordUnresponsiveStandingFailure(
            fresh,
            system(project),
            {
              request_id: request.id,
              reason: `next_attempt_not_started${reason?.reason ? `:${reason.reason}` : ""}`,
              retry: this.retry,
            },
            ports,
          ),
        (fresh) =>
          recoveryPm(fresh.assignments.find((v) => v.id === p.assignment_id)),
      );
    }
    const open = openUnresponsiveStandingRestarts(state);
    if (!open.length) return;
    const now = Date.parse(this.clock.now());
    for (const o of open) {
      const p = o.request.payload as {
        assignment_id?: string;
        run_id?: string;
      };
      const a = state.assignments.find((v) => v.id === p.assignment_id);
      const steps = standingExitSteps(state.events, o.action_id);
      const stopping = steps.some((s) =>
        ["exit_command", "terminate", "terminal_kill", "exited"].includes(
          s.step,
        ),
      );
      if (
        o.pending &&
        !stopping &&
        a?.last_mcp_activity_at &&
        a.last_mcp_activity_at > o.request.created_at
      ) {
        this.write(project, (fresh, ports) =>
          withdrawUnresponsiveStandingRestart(
            fresh,
            system(project),
            { request_id: o.request.id },
            ports,
          ),
        );
        continue;
      }
      const deferred = state.events
        .filter(
          (e) =>
            e.type === "host_ops_action_deferred" &&
            (e.payload as { action_id?: string }).action_id === o.action_id,
        )
        .map((e) => (e.payload as { reason?: string }).reason ?? "");
      const definite = o.pending ? deferred.find(definiteFailure) : undefined;
      // A stop step that may have reached the session; a refusal that sent
      // nothing (withdrawn) does not count.
      const sent = steps.filter(
        (s) =>
          s.step === "terminal_kill" ||
          s.step === "exited" ||
          (s.step === "exit_command" && s.payload.withdrawn !== true) ||
          (s.step === "terminate" && s.payload.outcome !== "withdrawn"),
      );
      // Measured from the first such step once one was taken.
      const since = Date.parse(sent[0]?.at ?? o.request.created_at);
      const late =
        now - since >= this.exit.overdue_ms + this.exit.grace_ms
          ? `standing_exit_overdue${deferred.length ? `:${deferred.at(-1)}` : ""}`
          : undefined;
      const reason = !o.pending
        ? (o.finished_reason ?? "restart_withdrawn")
        : (definite ?? late);
      if (!reason) continue;
      const attempts = state.events.filter(
        (e) =>
          e.type === UNRESPONSIVE_STANDING_EVENTS.restart &&
          e.actor.kind === "system" &&
          (e.payload as { run_id?: string }).run_id === p.run_id,
      ).length;
      if (!definite && !sent.length && attempts < this.retry.attempts) {
        this.write(project, (fresh, ports) =>
          retryUnresponsiveStandingRestart(
            fresh,
            system(project),
            { request_id: o.request.id, reason },
            ports,
          ),
        );
        continue;
      }
      this.write(
        project,
        (fresh, ports) =>
          recordUnresponsiveStandingFailure(
            fresh,
            system(project),
            { request_id: o.request.id, reason },
            ports,
          ),
        (fresh) => recoveryPm(fresh.assignments.find((v) => v.id === a?.id)),
      );
    }
  }

  private write(
    project: ProjectId,
    apply: (
      state: CommandState,
      ports: Parameters<typeof recordUnresponsiveStandingFailure>[3],
    ) => ReturnType<typeof recordUnresponsiveStandingFailure>,
    /** The other PM context is told about a failure as well. */
    inform?: (state: CommandState) => "pm_ops" | "pm_office",
  ) {
    this.store.uow.run((tx) => {
      const fresh = loadCommandState(tx, project);
      const effect = apply(fresh, { clock: this.clock, ids: tx.ids });
      if (!effect.ok) return;
      persistEffect(tx, project, effect.value);
      const event = effect.value.data;
      const settled = event.payload as {
        result?: string;
        reused_human_action?: boolean;
      };
      if (
        !inform ||
        event.type !== UNRESPONSIVE_STANDING_EVENTS.settled ||
        settled.result !== "failed" ||
        settled.reused_human_action
      )
        return;
      recordNotification(this.store.database, {
        project_id: project,
        event_id: event.id,
        ...(event.card_id ? { card_id: event.card_id } : {}),
        seq: event.seq,
        kind: "run_attention",
        at: event.created_at,
        recipient: { kind: inform(fresh) },
      });
    });
  }
}
