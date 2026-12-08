import { isDeepStrictEqual } from "node:util";
import {
  type Assignment,
  assignmentCardHeld,
  assignmentDependenciesAllowStart,
  type CardId,
  type Clock,
  type CommandState,
  eventsOfType,
  hasRunTarget,
  type Notification,
  type ProjectId,
  type PromptObservation,
  type Run,
  type Runtime,
  type RuntimeObservation,
  releaseUnresponsiveSession,
  retirementWithdrawals,
  runsOf,
  sessionTurnEnded,
  systemEndedTurn,
  type TurnDoneIdleBasis,
  type UnresponsiveRelease,
  unresponsiveReleaseBlocker,
  untouchedStallSuccessor,
} from "@cardigan/domain";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import {
  type ReadRepositories,
  type Store,
  unfinishedBellAttempts,
} from "@cardigan/store";
import { tryHostOpsLock } from "./host-ops-lock.js";
import { boundIdlePrompt } from "./idle-prompt.js";
import type { ScarceWaiter } from "./idle-scarce-sessions.js";
import { revokeRetiredTokens } from "./idle-session-retirement.js";
import { sessionExitProof, stallWorkspace } from "./stall-evidence.js";
import { stoppedSessionExited, stoppedSessionLive } from "./stop-run.js";

/**
 * C-739: how long work may wait on a live session the dispatcher cannot use
 * (an unconfirmed system-ended turn, or a session whose idle retirement keeps
 * withdrawing) before the stall patrol releases that session itself. `0`
 * turns the automatic release off (the PM handoff stays). Invalid values
 * fail host startup.
 */
export const DEFAULT_STALLED_SESSION_RELEASE_MS = 180_000;
export function stalledSessionReleaseMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const raw = env.CARDIGAN_STALLED_SESSION_RELEASE_MS;
  if (raw === undefined || raw === "")
    return DEFAULT_STALLED_SESSION_RELEASE_MS;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value > 3_600_000)
    throw new Error("Invalid CARDIGAN_STALLED_SESSION_RELEASE_MS");
  return value;
}

/**
 * C-759: how long a never-started queued Run may wait on a live session whose
 * previous turn ended and whose CLI reports `done` before the stall patrol
 * releases that session (clean checkout only). Resource machines need a fresh
 * session for each Run, so such a session blocks the queue until it ends
 * (sensen A-461 on cardigan-ci: 30 minutes). `0` turns it off.
 */
export const DEFAULT_DONE_SESSION_RELEASE_MS = 600_000;
export function doneSessionReleaseMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const raw = env.CARDIGAN_DONE_SESSION_RELEASE_MS;
  if (raw === undefined || raw === "") return DEFAULT_DONE_SESSION_RELEASE_MS;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value > 3_600_000)
    throw new Error("Invalid CARDIGAN_DONE_SESSION_RELEASE_MS");
  return value;
}

/**
 * C-910: how long a never-started queued Run needing a scarce resource
 * (godot, an emulator...) may wait on an idle session of the same machine
 * holding that resource before the stall patrol releases the session (clean
 * checkout only), instead of the `turn_done` threshold. The short grace lets
 * the dispatcher use or replace the session itself first. `0` turns it off.
 */
export const DEFAULT_SCARCE_SESSION_RELEASE_MS = 20_000;
export function scarceSessionReleaseMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const raw = env.CARDIGAN_SCARCE_SESSION_RELEASE_MS;
  if (raw === undefined || raw === "") return DEFAULT_SCARCE_SESSION_RELEASE_MS;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value > 3_600_000)
    throw new Error("Invalid CARDIGAN_SCARCE_SESSION_RELEASE_MS");
  return value;
}

/** C-739: retirements given up (withdrawn or handed back) before releasing. */
export const RETIREMENT_WITHDRAWAL_LIMIT = 2;

/** Event recording that the patrol did not release a stalled session, for PM. */
export const SESSION_RELEASE_HELD = "session_release_held";

/** The managed release a PM (or the human) can run: `assignment stop` without `--hold`. */
export function managedReleaseCommand(id: Assignment["id"]) {
  return `cardigan assignment stop ${id}`;
}

/**
 * C-910: what the patrol knows about scarce resources: the threshold, the
 * scarce resources each idle session of this project holds, and the queued
 * Runs of every project waiting for one (see `scarceWaiters`).
 */
export interface ScarceRelease {
  readonly ms: number;
  readonly held: ReadonlyMap<Assignment["id"], readonly string[]>;
  readonly waiters: readonly ScarceWaiter[];
}

export interface StalledSession {
  readonly trigger:
    | "system_turn"
    | "retirement_withdrawn"
    | "turn_done"
    | "scarce_wait";
  readonly assignment: Assignment;
  readonly card_id: CardId | null;
  /** One key per incident: handoff dedupe and patrol backoff. */
  readonly incident: string;
  /** The Run the system finished (system_turn). */
  readonly turn?: Run;
  /** Retirements given up since the session's last sign of life. */
  readonly withdrawals?: number;
  /** Since the work started waiting. */
  readonly since: string;
  readonly waited_ms: number;
  readonly queued_run_id?: Run["id"];
  /** C-910 `scarce_wait`: the Run waiting for `resource`. */
  readonly waiter?: {
    readonly project_id: string;
    readonly run_id: Run["id"];
    readonly assignment_id: Assignment["id"];
    readonly resource: string;
  };
  readonly notification_ids: readonly string[];
}

const LIVE = new Set([
  "pending",
  "belled",
  "delivery_failed",
  "needs_attention",
]);
const ACTIONABLE = new Set([
  "todo",
  "ready",
  "in_progress",
  "changes_requested",
]);
const unfinished = (r: Run) =>
  !["completed", "failed", "cancelled"].includes(r.status);

/**
 * C-739: live work-item sessions the dispatcher has not been able to use
 * for at least `ms` while work waits for them:
 * - `system_turn`: the system finished the Run, and a never-started queued
 *   Run or a deferred notification is still undelivered since the
 *   dispatcher first deferred it, before the dispatcher's own turn recovery
 *   deadline (from then on that recovery owns the incident); C-910: after
 *   only `scarce.ms` when that queued Run needs a scarce resource the session
 *   holds (`waiter` names it);
 * - `retirement_withdrawn`: no Run is running, a notification for the
 *   Assignment or a never-started queued Run has waited since `since`, and
 *   idle retirement of this session was given up at least twice since its
 *   last sign of life (C-690 hands the session back for business work, the
 *   session is reclaimed, and nothing ever wakes it).
 * - C-759 `turn_done` (threshold `doneMs`, `0` off): the session's previous
 *   turn ended (no Run on it is unfinished except untouched queued ones it
 *   was not launched for), and a never-started queued Run has waited since
 *   both its queueing and the session's last sign of life. The patrol also
 *   requires the CLI to report `done`, or (C-838) to report nothing while
 *   showing its bound empty editor, before releasing.
 * - C-910 `scarce_wait` (`scarce.ms`, `0` off): the session's previous turn
 *   ended and it holds a scarce resource that a never-started queued Run on
 *   the same machine needs, waiting at least `scarce.ms` since both its
 *   queueing and the session's last sign of life: the Assignment's own Run
 *   (its work ready to start, as for `turn_done`), or another Assignment's
 *   (any project) while the machine has a counted slot of that resource
 *   free, so the slots are not what keeps it waiting. Each waiter takes the
 *   longest idle such session only. The session is released like
 *   `turn_done`; with no waiter nothing changes.
 * `ms` of `0` turns the first two triggers off.
 */
export function stalledSessions(
  state: CommandState,
  notes: readonly Notification[],
  now: string,
  ms: number,
  doneMs = 0,
  scarce?: ScarceRelease,
): StalledSession[] {
  const live = notes.filter((n) => LIVE.has(n.status));
  const liveIds = new Set(live.map((n) => n.id));
  const deferrals = eventsOfType(state.events, "bell_wake_deferred").filter(
    (e) =>
      e.actor.kind === "system" &&
      (e.payload as { reason?: string }).reason === "system_finished_turn",
  );
  const due = new Set(
    eventsOfType(state.events, "bell_turn_recovery_due").map((e) => {
      const p = e.payload as { assignment_id?: string; run_id?: string };
      return `${p.assignment_id}/${p.run_id}`;
    }),
  );
  const found: StalledSession[] = [];
  const scarceFound: (StalledSession & { idle_since: number })[] = [];
  for (const a of state.assignments) {
    if (
      a.scope !== "work_item" ||
      a.status !== "active" ||
      a.external ||
      !a.runtime_ref
    )
      continue;
    const card_id =
      state.work_items.find((w) => w.id === a.work_item_id)?.card_id ?? null;
    const runs = runsOf(state.runs, a.id);
    const queued = runs.find((r) => untouchedStallSuccessor(state, a, r));
    const turn = systemEndedTurn(state, a);
    if (turn) {
      // C-910: a queued successor needing a scarce resource this session
      // holds (a resource machine needs a fresh session for it) waits only
      // the short scarce threshold, not the 3-minute one.
      const scarceWaiter =
        queued && scarce && scarce.ms > 0
          ? scarce.waiters.find(
              (w) =>
                w.project_id === state.project_id &&
                w.run_id === queued.id &&
                w.machine_id === a.machine_id,
            )
          : undefined;
      const resource = scarceWaiter?.resources.find((k) =>
        (scarce?.held.get(a.id) ?? []).includes(k),
      );
      const threshold = resource && scarce ? scarce.ms : ms;
      if (!(threshold > 0)) continue;
      if (due.has(`${a.id}/${turn.id}`)) continue;
      const own = deferrals.filter((e) => {
        const p = e.payload as { assignment_id?: string; run_id?: string };
        return p.assignment_id === a.id && p.run_id === turn.id;
      });
      const since = earliest(own.map((e) => e.created_at));
      if (!since) continue;
      const waited_ms = Date.parse(now) - Date.parse(since);
      if (!(waited_ms >= threshold)) continue;
      const notification_ids = [
        ...new Set(
          own.flatMap(
            (e) =>
              (e.payload as { notification_ids?: string[] }).notification_ids ??
              [],
          ),
        ),
      ].filter((id) => liveIds.has(id));
      if (!queued && !notification_ids.length) continue;
      found.push({
        trigger: "system_turn",
        assignment: a,
        card_id,
        incident: turn.id,
        turn,
        since,
        waited_ms,
        ...(queued ? { queued_run_id: queued.id } : {}),
        ...(queued && resource
          ? {
              waiter: {
                project_id: state.project_id,
                run_id: queued.id,
                assignment_id: a.id,
                resource,
              },
            }
          : {}),
        notification_ids,
      });
      continue;
    }
    if (a.idle_retirement && a.idle_retirement.phase !== "waiting") continue;
    // Only work the dispatcher would start now; a held card, an unmet
    // dependency or a waiting work item is not a stalled session.
    const item = state.work_items.find((w) => w.id === a.work_item_id);
    const ready =
      !!item &&
      ACTIONABLE.has(item.status) &&
      !assignmentCardHeld(a, state) &&
      assignmentDependenciesAllowStart(state, a) &&
      hasRunTarget(a, state);
    const wait =
      scarce && scarce.ms > 0
        ? scarceWait(state, a, scarce, ready, now)
        : undefined;
    if (wait && wait.waited_ms >= scarce!.ms)
      scarceFound.push({
        trigger: "scarce_wait",
        assignment: a,
        card_id,
        incident: `${a.runtime_ref.terminal_ref}@${wait.waiter.project_id}/${wait.waiter.run_id}`,
        since: wait.since,
        waited_ms: wait.waited_ms,
        waiter: wait.waiter,
        notification_ids: [],
        idle_since: wait.idle_since,
      });
    if (runs.some((r) => unfinished(r) && r !== queued)) continue;
    if (!ready) continue;
    const withdrawals = retirementWithdrawals(state, a);
    if (!(ms > 0) || withdrawals < RETIREMENT_WITHDRAWAL_LIMIT) {
      const done = doneMs > 0 && queued && turnDone(state, a, queued, now);
      if (done && done.waited_ms >= doneMs)
        found.push({
          trigger: "turn_done",
          assignment: a,
          card_id,
          incident: `${a.runtime_ref.terminal_ref}@${queued.id}`,
          since: done.since,
          waited_ms: done.waited_ms,
          queued_run_id: queued.id,
          notification_ids: [],
        });
      continue;
    }
    const waiting = live.filter(
      (n) =>
        n.recipient.kind === "assignment" &&
        n.recipient.assignment_id === a.id &&
        n.status !== "belled",
    );
    const since = earliest([
      ...waiting.map((n) => n.created_at),
      ...(queued?.queue_entered_at ? [queued.queue_entered_at] : []),
    ]);
    if (!since) continue;
    const waited_ms = Date.parse(now) - Date.parse(since);
    if (!(waited_ms >= ms)) continue;
    found.push({
      trigger: "retirement_withdrawn",
      assignment: a,
      card_id,
      incident: `${a.runtime_ref.terminal_ref}@${since}`,
      withdrawals,
      since,
      waited_ms,
      ...(queued ? { queued_run_id: queued.id } : {}),
      notification_ids: waiting.map((n) => n.id),
    });
  }
  // C-910: one idle session per waiter, the longest idle one; the
  // Assignment's own waiter is only ever its own session's.
  const taken = new Set<string>();
  for (const s of scarceFound.sort((x, y) => x.idle_since - y.idle_since)) {
    const w = s.waiter!;
    const key = `${w.project_id}/${w.run_id}`;
    if (taken.has(key)) continue;
    taken.add(key);
    const { idle_since: _idle, ...row } = s;
    found.push(row);
  }
  return found;
}

/** The session's last sign of life: MCP activity, a Run start or finish. */
function lastActivity(state: CommandState, a: Assignment) {
  return Math.max(
    Date.parse(a.last_mcp_activity_at ?? "") || 0,
    ...runsOf(state.runs, a.id).flatMap((r) =>
      [r.started_at, r.finished_at].map((at) => Date.parse(at ?? "") || 0),
    ),
  );
}

/**
 * C-910: the waiter this idle session holds a scarce resource from, if any:
 * its own queued Run first (when its work is ready), else the longest
 * waiting Run of another Assignment on the same machine needing a resource
 * the session holds while the machine has a counted slot of it free.
 */
function scarceWait(
  state: CommandState,
  a: Assignment,
  scarce: ScarceRelease,
  ready: boolean,
  now: string,
) {
  if (!sessionTurnEnded(state, a)) return;
  const held = scarce.held.get(a.id) ?? [];
  if (!held.length) return;
  const own = (w: ScarceWaiter) =>
    w.project_id === state.project_id && w.assignment_id === a.id;
  const pick = (w: ScarceWaiter) =>
    w.machine_id === a.machine_id &&
    (own(w)
      ? ready && w.resources.find((k) => held.includes(k))
      : w.free.find((k) => held.includes(k)));
  const mine = scarce.waiters.filter(own);
  const waiter =
    mine.find((w) => pick(w)) ?? scarce.waiters.find((w) => !own(w) && pick(w));
  if (!waiter) return;
  const resource = pick(waiter) as string;
  const idle_since = lastActivity(state, a);
  const since = Math.max(Date.parse(waiter.since) || 0, idle_since);
  if (!since) return;
  return {
    waiter: {
      project_id: waiter.project_id,
      run_id: waiter.run_id,
      assignment_id: waiter.assignment_id,
      resource,
    },
    since: new Date(since).toISOString(),
    waited_ms: Date.parse(now) - since,
    idle_since,
  };
}
/** C-759: since when `queued` waits on this ended turn's idle session. */
function turnDone(
  state: CommandState,
  a: Assignment,
  queued: Run,
  now: string,
) {
  if (!sessionTurnEnded(state, a)) return;
  const since = Math.max(
    Date.parse(queued.queue_entered_at ?? "") || 0,
    Date.parse(a.last_mcp_activity_at ?? "") || 0,
    ...runsOf(state.runs, a.id).flatMap((r) =>
      [r.started_at, r.finished_at].map((at) => Date.parse(at ?? "") || 0),
    ),
  );
  if (!since) return;
  return {
    since: new Date(since).toISOString(),
    waited_ms: Date.parse(now) - since,
  };
}
function earliest(times: readonly string[]) {
  let min: string | undefined;
  for (const t of times) if (min === undefined || t < min) min = t;
  return min;
}

type Workspace = Awaited<ReturnType<typeof stallWorkspace>>;
export type StalledSessionDecision =
  | { readonly action: "skip"; readonly reason: string }
  | {
      readonly action: "release";
      readonly workspace: "clean" | "no_worktree";
      /** turn_done only: why the ended turn's session counts as idle. */
      readonly idle_basis?: TurnDoneIdleBasis;
    }
  | { readonly action: "hand_off"; readonly reason: string };

/**
 * C-739: whether the patrol releases a stalled session.
 * - The ordinary turn recovery (an owner-bound idle stop) is preferred
 *   whenever its evidence allows it.
 * - Only a live terminal whose owner check answered for this Assignment
 *   (alive or "cannot tell") and whose CLI does not report work, an error or
 *   a prompt is released; a conflicting identity, a failed observation or an
 *   exit is left to the existing paths.
 * - The checkout must be clean (ignored files only) or absent. Anything
 *   else goes to PM with the reason instead.
 * - C-759/C-838 `turn_done`: the CLI reports `done`, or hc has no activity
 *   for it (`unknown`) and the bound CLI shows its empty editor
 *   (`idle_prompt`, Claude Code and Codex never report activity to hc).
 */
export function stalledSessionDecision(input: {
  readonly trigger?: StalledSession["trigger"];
  readonly can_restart: boolean;
  readonly status: RuntimeObservation | undefined;
  readonly owner: "alive" | "unknown" | "exited" | "unobserved";
  readonly workspace: Workspace;
  /** C-838: the bound CLI shows its empty editor and idle footer. */
  readonly idle_prompt?: boolean;
}): StalledSessionDecision {
  if (input.can_restart)
    return { action: "skip", reason: "turn_recovery_available" };
  const s = input.status;
  if (!s || s.process !== "alive" || s.kept)
    return { action: "skip", reason: "terminal_not_live" };
  if (!["unknown", "idle", "done"].includes(s.agent))
    return { action: "skip", reason: `terminal_state=${s.agent}` };
  // C-759: an ended turn is released only on the CLI's own `done`, or
  // (C-838) on no reported activity while the bound CLI shows its empty
  // editor.
  const idle_basis: TurnDoneIdleBasis | undefined =
    input.trigger !== "turn_done" && input.trigger !== "scarce_wait"
      ? undefined
      : s.agent === "done"
        ? "terminal_status"
        : s.agent === "unknown" && input.idle_prompt === true
          ? "bound_idle_prompt"
          : undefined;
  if (
    (input.trigger === "turn_done" || input.trigger === "scarce_wait") &&
    !idle_basis
  )
    return { action: "skip", reason: `terminal_state=${s.agent}` };
  if (input.owner !== "alive" && input.owner !== "unknown")
    return { action: "skip", reason: `terminal_owner=${input.owner}` };
  if (input.workspace === "clean" || input.workspace === "no_worktree")
    return {
      action: "release",
      workspace: input.workspace,
      ...(idle_basis ? { idle_basis } : {}),
    };
  return { action: "hand_off", reason: `workspace=${input.workspace}` };
}

/** The domain request for this incident. */
export function stalledSessionRequest(
  s: StalledSession,
  workspace: "clean" | "no_worktree",
  idle_basis?: TurnDoneIdleBasis,
): UnresponsiveRelease {
  if (s.trigger === "scarce_wait" && s.waiter)
    return {
      trigger: "scarce_wait",
      waiting_run_id: s.waiter.run_id,
      waiting_assignment_id: s.waiter.assignment_id,
      waiting_project_id: s.waiter.project_id,
      resource: s.waiter.resource,
      waited_ms: s.waited_ms,
      workspace,
      ...(idle_basis && idle_basis !== "terminal_status" ? { idle_basis } : {}),
    };
  if (s.trigger === "turn_done" && s.queued_run_id)
    return {
      trigger: "turn_done",
      queued_run_id: s.queued_run_id,
      waited_ms: s.waited_ms,
      workspace,
      ...(idle_basis && idle_basis !== "terminal_status" ? { idle_basis } : {}),
    };
  return s.trigger === "system_turn" && s.turn
    ? {
        trigger: "system_turn",
        system_finished_run_id: s.turn.id,
        waited_ms: s.waited_ms,
        workspace,
        ...(s.waiter
          ? { queued_run_id: s.waiter.run_id, resource: s.waiter.resource }
          : {}),
      }
    : {
        trigger: "retirement_withdrawn",
        withdrawals: s.withdrawals ?? 0,
        waited_ms: s.waited_ms,
        workspace,
      };
}

export type StalledSessionRelease =
  | { readonly outcome: "settled" }
  | { readonly outcome: "refused"; readonly reason: string };
/** Reasons that may change by the next patrol pass without anyone acting. */
export const TRANSIENT_RELEASE_REFUSALS = new Set([
  "locked",
  "session_changed",
  "delivery_in_progress",
  "operation_pending",
  "run_changed",
  "run_busy",
  "withdrawal_streak",
  "session_maintenance",
  "no_longer_waiting",
  "terminal_not_done",
]);

const refused = (reason: string): StalledSessionRelease => ({
  outcome: "refused",
  reason,
});

/**
 * C-739: release a stalled session like a managed `cardigan assignment
 * stop` (no hold): under both host-ops locks, with the domain guard and the
 * waiting work re-read before and after observing, a clean checkout re-read
 * right before closing, then close the terminal, prove this session exited
 * (the release ended a live session it identified, or the kernel / worker
 * shows no process of the launch left) and settle it. Queued Runs stay as
 * pending work; the dispatcher starts them and the waiting notifications in
 * a new session. Without exit proof nothing is settled.
 */
export async function releaseStalledSession(
  store: Store,
  project: ProjectId,
  stalled: StalledSession,
  runtime: Runtime,
  clock: Clock,
  deps: {
    readonly execution?: ExecutionConfig | undefined;
    readonly signal?: AbortSignal | undefined;
    /** Still the same incident with work waiting (fresh state). */
    readonly stillWaiting: (
      state: CommandState,
      a: Assignment,
      tx: ReadRepositories,
    ) => boolean;
    /**
     * C-838 `turn_done`: the session counted as idle on the bound empty
     * editor (hc reports no activity); it is read again right before closing.
     */
    readonly idlePrompt?: PromptObservation | undefined;
    readonly scrubCredentials?:
      | ((
          project: ProjectId,
          id: Assignment["id"],
          ref: NonNullable<Assignment["runtime_ref"]>,
        ) => Promise<void>)
      | undefined;
  },
): Promise<StalledSessionRelease> {
  const a = stalled.assignment;
  const ref = a.runtime_ref;
  if (!ref) return refused("no_session");
  const unlock = await tryHostOpsLock(store, project, a.id);
  if (!unlock) return refused("locked");
  try {
    const unlockLaunch = await tryHostOpsLock(store, project, a.id, "launch");
    if (!unlockLaunch) return refused("locked");
    try {
      const current = () =>
        store.uow.read((tx) => {
          const state = loadCommandState(tx, project);
          const owner = state.assignments.find((v) => v.id === a.id);
          if (!owner || !isDeepStrictEqual(owner.runtime_ref, ref))
            return { reason: "session_changed" } as const;
          const blocker = unresponsiveReleaseBlocker(
            state,
            owner,
            stalledSessionRequest(stalled, "clean"),
          );
          if (blocker) return { reason: blocker } as const;
          if (unfinishedBellAttempts(store.database, project, a.id).length)
            return { reason: "delivery_in_progress" } as const;
          if (!deps.stillWaiting(state, owner, tx))
            return { reason: "no_longer_waiting" } as const;
          return { state, owner } as const;
        });
      const before = current();
      if ("reason" in before) return refused(before.reason);
      const workspace = await stallWorkspace(
        before.state,
        before.owner,
        deps.execution,
        deps.signal,
        undefined,
        false,
        true,
      );
      if (workspace !== "clean" && workspace !== "no_worktree")
        return refused(`workspace=${workspace}`);
      const identity = { project_id: project, assignment_id: a.id };
      const live = await stoppedSessionLive(runtime, ref, identity);
      const checked = current();
      if ("reason" in checked) return refused(checked.reason);
      if (deps.signal?.aborted) return refused("aborted");
      if (
        stalled.trigger === "turn_done" ||
        stalled.trigger === "scarce_wait"
      ) {
        // C-759: the CLI must still report `done` right before closing;
        // C-838: or still report nothing while showing its empty editor.
        const again = await runtime.status(ref).catch(() => undefined);
        if (
          !again?.ok ||
          again.value.process !== "alive" ||
          again.value.kept ||
          !(deps.idlePrompt
            ? again.value.agent === "unknown" &&
              (await boundIdlePrompt(runtime, ref, deps.idlePrompt))
            : again.value.agent === "done")
        )
          return refused("terminal_not_done");
      }
      const closed = await runtime
        .release(ref, { force: true })
        .catch(() => undefined);
      if (!closed?.ok && closed?.error.code !== "runtime_not_found")
        return refused("release_failed");
      // As `assignment stop`: its own release proves the exit only when it
      // ended a live session of this identity; otherwise the kernel (local)
      // or the worker launch journal (remote) must show nothing left.
      const verdict =
        live && closed?.ok
          ? "exited"
          : await stoppedSessionExited(runtime, ref, identity, () =>
              sessionExitProof(
                checked.state,
                checked.owner,
                runtime,
                deps.execution,
              ),
            );
      if (verdict !== "exited") return refused(`exit_unconfirmed:${verdict}`);
      const settled = store.uow.run((tx) => {
        const effect = releaseUnresponsiveSession(
          loadCommandState(tx, project),
          { kind: "system", project_id: project },
          a.id,
          ref,
          stalledSessionRequest(
            stalled,
            workspace,
            deps.idlePrompt ? "bound_idle_prompt" : "terminal_status",
          ),
          { ids: tx.ids, clock },
        );
        // A changed owner keeps its reference; the closed terminal then
        // reads as not found and takes the ordinary replacement path.
        if (!effect.ok) return false;
        persistEffect(tx, project, effect.value);
        revokeRetiredTokens(tx, project, a.id);
        return true;
      });
      if (!settled) return refused("session_changed");
      await deps.scrubCredentials?.(project, a.id, ref).catch(() => undefined);
      return { outcome: "settled" };
    } finally {
      await unlockLaunch();
    }
  } catch {
    console.error("Stalled session could not be released");
    return refused("failed");
  } finally {
    await unlock();
  }
}

/** C-739: this ended turn's session was already released by the patrol. */
export function systemTurnReleased(
  state: CommandState,
  run: string | undefined,
) {
  return (
    !!run &&
    eventsOfType(state.events, "session_replaced").some(
      (e) =>
        (e.payload as { system_finished_run_id?: string })
          .system_finished_run_id === run,
    )
  );
}

/** C-739: the patrol already told PM why it did not release this incident. */
export function sessionReleaseHandedOff(
  state: CommandState,
  assignment: Assignment["id"],
  incident: string | undefined,
) {
  return (
    !!incident &&
    eventsOfType(state.events, SESSION_RELEASE_HELD).some((e) => {
      const p = e.payload as { assignment_id?: string; incident?: string };
      return p.assignment_id === assignment && p.incident === incident;
    })
  );
}
