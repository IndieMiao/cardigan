import {
  type Assignment,
  type CommandState,
  type Run,
  runsOf,
  sessionTurnEnded,
  untouchedQueuedRun,
  withAllAlternatives,
} from "@cardigan/domain";
import type { ReadRepositories, Store } from "@cardigan/store";
import {
  type ReadResourceLimits,
  runCapacitySnapshot,
} from "./run-capacity.js";
import { assignmentResourceKeys } from "./run-resources.js";

/**
 * C-759: one idle work-item session holding a scarce resource, for host
 * operations' patrol. The session's previous turn ended (no Run on it is
 * unfinished except untouched queued ones), so its live terminal or its
 * queued Run is what keeps the resource (for example the only emulator slot
 * of a machine) from other work.
 */
export interface IdleScarceSession {
  readonly assignment_id: Assignment["id"];
  readonly machine_id: string;
  readonly card_id: string | null;
  /** Scarce resource keys the Assignment's work or its queued Runs hold. */
  readonly resources: readonly string[];
  /** The Run the live session was launched for (null: legacy launch). */
  readonly session_launch_run_id: Run["id"] | null;
  /** Untouched queued Runs: `host_ops_cancel_run` cancels them directly. */
  readonly queued_run_ids: readonly Run["id"][];
  readonly last_activity_at: string | null;
  readonly idle_ms: number | null;
  /** The tools that release it without a human. */
  readonly release: {
    readonly stop_session: "host_ops_stop_assignment";
    readonly cancel_queued: "host_ops_cancel_run" | null;
  };
}

/**
 * C-759/C-910: the scarce resources an idle work-item session holds: its
 * work item's and role's (every option of an alternative), plus what its
 * launch Run and its queued Runs claimed.
 */
export function sessionScarceResources(
  tx: ReadRepositories,
  state: CommandState,
  a: Assignment,
  scarce: readonly string[],
): string[] {
  if (!scarce.length) return [];
  const runs = runsOf(state.runs, a.id);
  const queued = runs.filter(untouchedQueuedRun);
  const launch = a.runtime_ref?.launch_generation?.run_id ?? null;
  const keys = new Set<string>();
  try {
    // C-815: an `android.any` session may take either of its options.
    for (const k of withAllAlternatives(
      assignmentResourceKeys(tx, state.project_id, a),
    ))
      keys.add(k);
  } catch {
    // An unreadable stored requirement names nothing; held keys still do.
  }
  for (const r of runs)
    if (r.id === launch || queued.includes(r))
      for (const k of r.resource_keys ?? []) keys.add(k);
  return scarce.filter((k) => keys.has(k));
}

/**
 * C-910: a never-started queued Run (any project) waiting to start on a
 * machine, needing a scarce resource.
 */
export interface ScarceWaiter {
  readonly project_id: string;
  readonly run_id: Run["id"];
  readonly assignment_id: Assignment["id"];
  readonly machine_id: string;
  /** Scarce keys its Run would claim (every option of an alternative). */
  readonly resources: readonly string[];
  /**
   * Of those, the keys the machine still has a counted slot for. Idle
   * sessions hold no counted slot (C-620): only then can another
   * Assignment's idle session be what keeps this Run waiting.
   */
  readonly free: readonly string[];
  /** When it entered the queue. */
  readonly since: string;
}

/**
 * C-910: the queued Runs of every project waiting for a scarce resource,
 * longest waiting first. `limits` (the machines' resource slots) decides
 * `free`; without it no key counts as free. C-1052: an archived project's
 * queued Runs are never dispatched, so they wait for nothing and never cost
 * another project its idle session.
 */
export function scarceWaiters(
  store: Store,
  tx: ReadRepositories,
  scarce: readonly string[],
  limits?: ReadResourceLimits,
): ScarceWaiter[] {
  if (!scarce.length) return [];
  const found: Omit<ScarceWaiter, "free">[] = [];
  for (const project of store.activeProjects()) {
    const runs = tx.runs
      .list(project.id)
      .filter(
        (r) =>
          untouchedQueuedRun(r) &&
          !!r.queue_entered_at &&
          r.queue_reason !== "provider_unavailable",
      );
    if (!runs.length) continue;
    const owners = new Map(
      tx.assignments.list(project.id).map((a) => [a.id, a]),
    );
    for (const r of runs) {
      const owner = owners.get(r.assignment_id);
      if (
        !owner ||
        owner.scope !== "work_item" ||
        owner.status !== "active" ||
        owner.external
      )
        continue;
      let keys: readonly string[];
      try {
        keys = withAllAlternatives(
          assignmentResourceKeys(tx, project.id, owner),
        );
      } catch {
        continue;
      }
      const resources = scarce.filter((k) => keys.includes(k));
      if (!resources.length) continue;
      found.push({
        project_id: project.id,
        run_id: r.id,
        assignment_id: owner.id,
        machine_id: owner.machine_id,
        resources,
        since: r.queue_entered_at!,
      });
    }
  }
  if (!found.length) return [];
  const slots = limits
    ? runCapacitySnapshot(store, tx, limits).resourcesForMachine
    : undefined;
  return found
    .map((w) => {
      const machine = slots?.(w.machine_id);
      return {
        ...w,
        free: w.resources.filter((k) => {
          const slot = machine?.get(k);
          return !!slot && slot.occupied < slot.limit;
        }),
      };
    })
    .sort(
      (x, y) =>
        x.since.localeCompare(y.since) ||
        x.project_id.localeCompare(y.project_id) ||
        x.run_id.localeCompare(y.run_id, "en", { numeric: true }),
    );
}

/** C-759: the idle sessions holding a scarce resource, oldest first. */
export function idleScarceSessions(
  tx: ReadRepositories,
  state: CommandState,
  scarce: readonly string[],
  now: string,
): IdleScarceSession[] {
  if (!scarce.length) return [];
  const rows: IdleScarceSession[] = [];
  for (const a of state.assignments) {
    if (
      a.scope !== "work_item" ||
      a.status !== "active" ||
      a.external ||
      !a.runtime_ref ||
      !sessionTurnEnded(state, a)
    )
      continue;
    const runs = runsOf(state.runs, a.id);
    const queued = runs.filter(untouchedQueuedRun);
    const launch = a.runtime_ref.launch_generation?.run_id ?? null;
    const resources = sessionScarceResources(tx, state, a, scarce);
    if (!resources.length) continue;
    const last = Math.max(
      Date.parse(a.last_mcp_activity_at ?? "") || 0,
      ...runs.flatMap((r) =>
        [r.started_at, r.finished_at].map((at) => Date.parse(at ?? "") || 0),
      ),
    );
    rows.push({
      assignment_id: a.id,
      machine_id: a.machine_id,
      card_id:
        state.work_items.find((w) => w.id === a.work_item_id)?.card_id ?? null,
      resources,
      session_launch_run_id: launch,
      queued_run_ids: queued.map((r) => r.id),
      last_activity_at: last ? new Date(last).toISOString() : null,
      idle_ms: last ? Math.max(0, Date.parse(now) - last) : null,
      release: {
        stop_session: "host_ops_stop_assignment",
        cancel_queued: queued.length ? "host_ops_cancel_run" : null,
      },
    });
  }
  return rows.sort((x, y) => (y.idle_ms ?? 0) - (x.idle_ms ?? 0));
}
