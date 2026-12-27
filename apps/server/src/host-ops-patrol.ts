import {
  type Assignment,
  type AssignmentId,
  type Clock,
  type CommandState,
  eventsOfType,
  hostOpsPending,
  type ProjectId,
} from "@cardigan/domain";
import {
  changedPatrolFindings,
  type PatrolFinding,
  type PatrolSeen,
  patrolSeen,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import { recordNotification, type Store } from "@cardigan/store";
import type { StateLoader } from "./dispatch-state.js";

export const DEFAULT_HOST_OPS_PATROL_INTERVAL_MS = 30 * 60_000;
/** C-1093: the unconditional wake, whatever the diagnostics say. */
export const DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS = 6 * 60 * 60_000;

/** Wakes host ops; its inbox notification is the bell. */
export const HOST_OPS_PATROL_DUE = "host_ops_patrol_due";
/** C-1093: a check whose diagnostics were empty; no notification, no Run. */
export const HOST_OPS_PATROL_QUIET = "host_ops_patrol_quiet";

export type HostOpsPatrolReason =
  | "findings"
  | "backstop"
  | "diagnostics_failed";

export interface HostOpsPatrolDiagnosis {
  /** The unconditional wake interval; DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS. */
  readonly backstopMs?: number;
  /**
   * The entries of the host ops diagnostics read that need handling
   * (`HostOpsService.patrolFindings`). Empty: the check is recorded quietly.
   */
  readonly diagnose: (
    project: ProjectId,
    assignment: AssignmentId,
  ) => Promise<readonly PatrolFinding[]>;
}

type Outcome =
  | {
      readonly wake: false;
      /** C-1095: entries unchanged since the previous check. */
      readonly seen?: readonly PatrolSeen[];
    }
  | {
      readonly wake: true;
      readonly reason?: HostOpsPatrolReason;
      readonly findings?: readonly PatrolFinding[];
      readonly changed?: readonly string[];
      readonly seen?: readonly PatrolSeen[];
    };

/**
 * C-1095: what the previous diagnostics check of this host ops saw: its
 * latest quiet event (nothing, or unchanged entries) or findings wake. A
 * backstop or failed-read wake read nothing, so the check before it counts.
 * A C-1093 findings wake kept no entries: unknown, so the next one wakes.
 */
function previousSeen(
  state: CommandState,
  a: Assignment,
): readonly PatrolSeen[] | undefined {
  type Payload = {
    assignment_id?: string;
    reason?: string;
    seen?: readonly PatrolSeen[];
  };
  const checks = [HOST_OPS_PATROL_QUIET, HOST_OPS_PATROL_DUE]
    .flatMap((type) =>
      eventsOfType(state.events, type).filter((e) => {
        const p = e.payload as Payload;
        return (
          p.assignment_id === a.id &&
          (type === HOST_OPS_PATROL_QUIET || p.reason === "findings")
        );
      }),
    )
    .sort((x, y) =>
      x.created_at === y.created_at
        ? x.seq - y.seq
        : x.created_at < y.created_at
          ? -1
          : 1,
    );
  const last = checks.at(-1);
  if (!last) return undefined;
  const p = last.payload as Payload;
  return last.type === HOST_OPS_PATROL_QUIET ? (p.seen ?? []) : p.seen;
}

/** The bell keeps the readable part; the entry hashes go to `seen`. */
const bellFindings = (findings: readonly PatrolFinding[]) =>
  findings.map(({ entries: _entries, ...finding }) => finding);

function interval(ms: number, name: string) {
  if (!Number.isSafeInteger(ms) || ms <= 0)
    throw new Error(`Invalid host ops patrol ${name}`);
  return ms;
}

const lastAt = (
  state: CommandState,
  a: Assignment,
  types: readonly string[],
): string =>
  types
    .flatMap(
      (type) =>
        eventsOfType(state.events, type).findLast(
          (e) =>
            (e.payload as { assignment_id?: string }).assignment_id === a.id,
        )?.created_at ?? [],
    )
    .reduce((latest, at) => (at > latest ? at : latest), a.created_at);

/**
 * Uses the dispatcher clock and inbox; no extra timer and no run-finished self
 * wake. Without `diagnosis` every due check wakes host ops (the pre-C-1093
 * behaviour). With it (C-1093), a due check first reads the diagnostics: an
 * empty read records only `host_ops_patrol_quiet`; entries wake host ops with
 * them on the bell, but (C-1095) only when some are new since the previous
 * check, else the check is quiet too (`reason: "unchanged"`, with what it
 * saw); at `backstopMs` since the last wake it wakes regardless.
 * A failed read wakes, so the patrol never goes silent on an error. Returns
 * the pending diagnostics read, if one was started.
 */
export function patrolHostOps(
  store: Store,
  project: ProjectId,
  clock: Clock,
  intervalMs = DEFAULT_HOST_OPS_PATROL_INTERVAL_MS,
  loadState: StateLoader = loadCommandState,
  diagnosis?: HostOpsPatrolDiagnosis,
): Promise<void> | undefined {
  interval(intervalMs, "interval");
  const backstopMs = interval(
    diagnosis?.backstopMs ?? DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS,
    "backstop",
  );
  const now = () => Date.parse(clock.now());
  const due = (state: CommandState) => {
    const a = state.assignments.find(
      (a) =>
        a.scope === "standing" &&
        a.role_id === "host_ops" &&
        a.status === "active",
    );
    if (!a || hostOpsPending(state.events, a.id)) return;
    const last = lastAt(
      state,
      a,
      diagnosis
        ? [HOST_OPS_PATROL_DUE, HOST_OPS_PATROL_QUIET]
        : [HOST_OPS_PATROL_DUE],
    );
    if (
      now() - Date.parse(last) < intervalMs ||
      state.runs.some(
        (r) =>
          r.assignment_id === a.id &&
          !["completed", "failed", "cancelled"].includes(r.status),
      )
    )
      return;
    if (
      store.listNotifications({
        project_id: project,
        recipient_kind: "assignment",
        assignment_id: a.id,
        statuses: ["pending", "belled", "delivery_failed"],
      }).length
    )
      return;
    return {
      a,
      backstop:
        !diagnosis ||
        now() - Date.parse(lastAt(state, a, [HOST_OPS_PATROL_DUE])) >=
          backstopMs,
    };
  };
  const record = (checked: Outcome, expect?: AssignmentId) =>
    store.uow.run((tx) => {
      const state = loadState(tx, project);
      const check = due(state);
      // C-907: re-checked under the writer lock; host ops may have been woken
      // by something else while the diagnostics were read.
      if (!check || (expect && check.a.id !== expect)) return;
      // C-1095: entries already seen by the previous check do not wake.
      const compared: Outcome =
        checked.wake && checked.reason === "findings" && checked.findings
          ? (() => {
              const seen = patrolSeen(checked.findings);
              const changed = changedPatrolFindings(
                previousSeen(state, check.a),
                checked.findings,
              );
              return changed.length
                ? {
                    ...checked,
                    findings: bellFindings(checked.findings),
                    changed: changed.map((f) => f.key),
                    seen,
                  }
                : { wake: false, seen };
            })()
          : checked;
      // A quiet read that ends past the backstop still wakes.
      const outcome: Outcome =
        !compared.wake && check.backstop
          ? { wake: true, reason: "backstop" }
          : compared;
      const event = {
        id: tx.ids.nextEventId(),
        seq: tx.ids.nextEventSequence(project),
        type: outcome.wake ? HOST_OPS_PATROL_DUE : HOST_OPS_PATROL_QUIET,
        actor: { kind: "system" as const, project_id: project },
        payload: {
          assignment_id: check.a.id,
          ...(outcome.wake && outcome.reason ? { reason: outcome.reason } : {}),
          ...(outcome.wake && outcome.findings
            ? { findings: outcome.findings }
            : {}),
          ...(outcome.wake && outcome.changed
            ? { changed: outcome.changed }
            : {}),
          ...(!outcome.wake && outcome.seen ? { reason: "unchanged" } : {}),
          ...(outcome.seen ? { seen: outcome.seen } : {}),
        },
        created_at: clock.now(),
      };
      tx.events.append(project, event);
      if (!outcome.wake) return;
      recordNotification(store.database, {
        project_id: project,
        event_id: event.id,
        seq: event.seq,
        kind: "assignment",
        at: event.created_at,
        recipient: { kind: "assignment", assignment_id: check.a.id },
      });
    });
  // C-907: decide in a read snapshot; the writer lock only when the patrol is due.
  const check = store.uow.read((tx) => due(loadState(tx, project)));
  if (!check) return;
  if (!diagnosis) {
    record({ wake: true });
    return;
  }
  if (check.backstop) {
    record({ wake: true, reason: "backstop" });
    return;
  }
  const assignment = check.a.id;
  return diagnosis.diagnose(project, assignment).then(
    (findings) =>
      record(
        findings.length
          ? { wake: true, reason: "findings", findings }
          : { wake: false },
        assignment,
      ),
    () => record({ wake: true, reason: "diagnostics_failed" }, assignment),
  );
}
