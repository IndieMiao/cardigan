import { randomUUID } from "node:crypto";
import type { Assignment } from "@cardigan/domain";
import type { Store, StoreTransactionContext } from "@cardigan/store";
import type {
  OrphanProbe,
  OrphanProbeContext,
  OrphanProcess,
} from "./orphan-process-probe.js";

/**
 * C-927: why the system stops a process on its own. `session_exited`: the
 * session CLI named in its environment is gone (Linux), like the C-656 local
 * scope teardown. `released`: every Assignment it belongs to is released and
 * it started before that release, while its session may not be proven alive.
 */
export type OrphanStopReason = "session_exited" | "released";
/** C-927: a process left by an Agent session, as host diagnostics show it. */
export interface OrphanProcessRecord {
  readonly project: string;
  readonly machine: string;
  readonly pid: number;
  readonly started: string;
  readonly name: string;
  /** The Assignments its cwd, arguments, environment or ancestor name. */
  readonly assignment_ids: readonly string[];
  /** What attributes it: `cwd`, `argv`, `env` or `parent`. */
  readonly basis: readonly string[];
  readonly session?: "alive" | "exited";
  readonly running_seconds: number;
  readonly cpu_seconds: number;
  /** Average CPU over its lifetime; 100 is one core. */
  readonly cpu_percent: number;
  readonly first_seen_at: string;
  readonly last_seen_at: string;
  /** Why the system tried to stop it (it is still running: the stop failed). */
  readonly stop_reason?: OrphanStopReason;
  readonly stop_failed_at?: string;
}

export interface OrphanProcessOptions {
  /** How often each machine is inspected (default 60 s). */
  readonly sweepMs?: number;
  /** Listed in diagnostics once running this long (default 10 min). */
  readonly listAfterMs?: number;
}
const DEFAULT_SWEEP_MS = 60_000;
const DEFAULT_LIST_AFTER_MS = 10 * 60_000;
/** A process must have started this long before the release to be stopped on it. */
const RELEASE_MARGIN_MS = 5_000;

const percent = (p: OrphanProcess) =>
  p.age_seconds > 0 ? Math.round((p.cpu_seconds / p.age_seconds) * 100) : 0;
const key = (p: { pid: number; started: string }) => `${p.pid}:${p.started}`;

type Snapshot = {
  live: OrphanProbeContext["live"];
  released: Map<string, string | undefined>;
};

export class OrphanProcesses {
  private readonly swept = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<void>>();
  constructor(
    private readonly store: Store,
    private readonly probe: OrphanProbe | undefined,
    private readonly options: OrphanProcessOptions = {},
  ) {}
  /** Start `reconcile` in the background; one pass per project at a time. */
  kick(project: string, clock: () => string) {
    if (!this.probe || this.inflight.has(project)) return;
    const work = this.reconcile(project, clock)
      .catch(() => {
        // Retried on the next due sweep.
      })
      .finally(() => this.inflight.delete(project));
    this.inflight.set(project, work);
  }
  /** Settle background passes (tests and shutdown). */
  async idle() {
    await Promise.all(this.inflight.values());
  }
  /** Inspect every due machine of the project once. */
  async reconcile(project: string, clock: () => string) {
    if (!this.probe) return;
    const every = this.options.sweepMs ?? DEFAULT_SWEEP_MS;
    const machines = this.store.uow.read((tx) =>
      tx.machines
        .list(project)
        .map((m) => m.id)
        .filter((id) => {
          const last = this.swept.get(`${project}\0${id}`);
          return last === undefined || Date.parse(clock()) - last >= every;
        }),
    );
    for (const machine of machines) {
      // An unreachable machine is tried again at the next interval, not
      // on every tick.
      this.swept.set(`${project}\0${machine}`, Date.parse(clock()));
      await this.sweepMachine(project, machine, clock);
    }
  }
  private snapshot(project: string): Snapshot {
    return this.store.uow.read((tx) => {
      const all = tx.assignments.list(project) as Assignment[];
      return {
        live: all
          .filter((a) => a.status !== "released" || a.external)
          .map((a) => ({
            id: a.id,
            ...(a.worktree_path ? { worktree: a.worktree_path } : {}),
          })),
        released: new Map(
          all
            .filter((a) => a.status === "released" && !a.external)
            .map((a) => [a.id, a.released_at]),
        ),
      };
    });
  }
  /** Why the sweep stops this process on its own, if it does. */
  private autoStop(
    p: OrphanProcess,
    released: Snapshot["released"],
    now: number,
  ): OrphanStopReason | undefined {
    if (p.session === "exited") return "session_exited";
    if (p.session === "alive") return undefined;
    if (!p.owners.every((id) => released.has(id))) return undefined;
    const started = now - p.age_seconds * 1000;
    return p.owners.some((id) => {
      const at = released.get(id);
      return !!at && started <= Date.parse(at) - RELEASE_MARGIN_MS;
    })
      ? "released"
      : undefined;
  }
  private async sweepMachine(
    project: string,
    machine: string,
    clock: () => string,
  ) {
    const probe = this.probe;
    if (!probe) return;
    const before = this.snapshot(project);
    const listed = await probe({
      action: "list",
      project,
      machine,
      generation: randomUUID(),
      live: before.live,
    });
    if (!listed?.processes) return;
    const now = Date.parse(clock());
    // Read again: an Assignment released meanwhile is judged by its release.
    const fresh = this.snapshot(project);
    const reasons = new Map<string, OrphanStopReason>();
    for (const p of listed.processes) {
      const why = this.autoStop(p, fresh.released, now);
      if (why) reasons.set(key(p), why);
    }
    const chosen = listed.processes.filter((p) => reasons.has(key(p)));
    const stopped = chosen.length
      ? await probe(
          {
            action: "stop",
            project,
            machine,
            generation: randomUUID(),
            live: fresh.live,
            pids: chosen.map((p) => [p.pid, p.started] as const),
          },
          listed.target,
        )
      : undefined;
    const gone = new Set(stopped?.stopped ?? []);
    const listAfter =
      (this.options.listAfterMs ?? DEFAULT_LIST_AFTER_MS) / 1000;
    this.store.uow.run((tx) => {
      const at = clock();
      const failed = chosen.filter((p) => !gone.has(p.pid));
      const kept = listed.processes?.filter(
        (p) =>
          !gone.has(p.pid) &&
          (p.age_seconds >= listAfter || reasons.has(key(p))),
      );
      const known = this.record(project, machine, kept ?? [], at, (p) => {
        const why = reasons.get(key(p));
        return why ? { reason: why, failed: true } : undefined;
      });
      const done = chosen.filter((p) => gone.has(p.pid));
      if (done.length)
        this.event(tx, project, at, {
          machine,
          action: "stopped",
          trigger: "sweep",
          ...summary(done),
          reasons: [...new Set(done.map((p) => reasons.get(key(p))))].join(","),
        });
      const newlyFailed = failed.filter((p) => !known.get(key(p))?.failed);
      if (newlyFailed.length)
        this.event(tx, project, at, {
          machine,
          action: "stop_failed",
          trigger: "sweep",
          ...summary(newlyFailed),
        });
      const observed = (kept ?? []).filter(
        (p) => !reasons.has(key(p)) && !known.has(key(p)),
      );
      if (observed.length)
        this.event(tx, project, at, {
          machine,
          action: "observed",
          ...summary(observed),
        });
    });
  }
  /**
   * C-927: the managed entry for host operations. Stops, after a fresh
   * inspection, the processes of a released Assignment (or of an exited
   * session of a live one) on its machine. Undefined when the machine gave
   * no answer.
   */
  async stopAssignment(
    project: string,
    assignment: Assignment,
    clock: () => string,
    requestedBy: string,
  ) {
    const probe = this.probe;
    if (!probe) return undefined;
    const machine = assignment.machine_id;
    const before = this.snapshot(project);
    const listed = await probe({
      action: "list",
      project,
      machine,
      generation: randomUUID(),
      live: before.live,
    });
    if (!listed?.processes) return undefined;
    const fresh = this.snapshot(project);
    const released = fresh.released.has(assignment.id);
    const chosen = listed.processes.filter(
      (p) =>
        p.owners.includes(assignment.id) &&
        (p.session === "exited" ||
          (released && p.owners.every((id) => fresh.released.has(id)))),
    );
    const stopped = chosen.length
      ? await probe(
          {
            action: "stop",
            project,
            machine,
            generation: randomUUID(),
            live: fresh.live,
            pids: chosen.map((p) => [p.pid, p.started] as const),
          },
          listed.target,
        )
      : undefined;
    if (chosen.length && !stopped) return undefined;
    const gone = new Set(stopped?.stopped ?? []);
    const at = clock();
    this.store.uow.run((tx) => {
      for (const p of chosen.filter((p) => gone.has(p.pid)))
        this.store.database
          .prepare(
            "DELETE FROM machine_orphan_processes WHERE project=? AND machine=? AND pid=? AND started=?",
          )
          .run(project, machine, p.pid, p.started);
      if (chosen.length)
        this.event(tx, project, at, {
          machine,
          action: gone.size === chosen.length ? "stopped" : "stop_failed",
          trigger: "host_ops",
          requested_by: requestedBy,
          ...summary(chosen),
        });
    });
    return {
      machine_id: machine,
      released,
      found: chosen.length,
      stopped: chosen.filter((p) => gone.has(p.pid)).map((p) => view(p)),
      left: chosen.filter((p) => !gone.has(p.pid)).map((p) => view(p)),
    };
  }
  /** Replace the machine's rows; returns what was recorded before. */
  private record(
    project: string,
    machine: string,
    rows: readonly OrphanProcess[],
    at: string,
    failure: (
      p: OrphanProcess,
    ) => { reason: OrphanStopReason; failed: true } | undefined,
  ) {
    const db = this.store.database;
    const known = new Map(
      (
        db
          .prepare(
            "SELECT pid,started,first_seen_at,stop_failed_at FROM machine_orphan_processes WHERE project=? AND machine=?",
          )
          .all(project, machine) as {
          pid: number;
          started: string;
          first_seen_at: string;
          stop_failed_at: string | null;
        }[]
      ).map((r) => [
        key(r),
        { first: r.first_seen_at, failed: r.stop_failed_at },
      ]),
    );
    db.prepare(
      "DELETE FROM machine_orphan_processes WHERE project=? AND machine=?",
    ).run(project, machine);
    for (const p of rows) {
      const prior = known.get(key(p));
      const f = failure(p);
      db.prepare(
        "INSERT INTO machine_orphan_processes (project,machine,pid,started,name,assignment_ids,basis,session,running_seconds,cpu_seconds,first_seen_at,last_seen_at,stop_reason,stop_failed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        project,
        machine,
        p.pid,
        p.started,
        p.name,
        p.owners.join(","),
        p.via.join(","),
        p.session ?? null,
        p.age_seconds,
        p.cpu_seconds,
        prior?.first ?? at,
        at,
        f?.reason ?? null,
        f ? (prior?.failed ?? at) : null,
      );
    }
    return known;
  }
  private event(
    tx: StoreTransactionContext,
    project: string,
    at: string,
    payload: Record<string, string | number | boolean>,
  ) {
    tx.events.append(project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(project),
      actor: { kind: "system", project_id: project },
      type: "machine_orphan_processes",
      created_at: at,
      payload,
    });
  }
}

/** Events name the machine and Assignments, never PIDs (those stay in diagnostics). */
function summary(rows: readonly OrphanProcess[]) {
  return {
    processes: rows.length,
    assignment_ids: [...new Set(rows.flatMap((p) => p.owners))]
      .sort()
      .join(","),
    longest_running_seconds: Math.max(...rows.map((p) => p.age_seconds)),
    max_cpu_percent: Math.max(...rows.map(percent)),
  };
}
function view(p: OrphanProcess) {
  return {
    pid: p.pid,
    name: p.name,
    assignment_ids: p.owners,
    basis: p.via,
    running_seconds: p.age_seconds,
    cpu_percent: percent(p),
  };
}

/** C-927: the latest long-running orphan processes the sweep saw. */
export function listOrphanProcesses(
  db: Store["database"],
  filter: { readonly project?: string; readonly machine?: string } = {},
): OrphanProcessRecord[] {
  const where: string[] = [],
    args: string[] = [];
  if (filter.project !== undefined) {
    where.push("project=?");
    args.push(filter.project);
  }
  if (filter.machine !== undefined) {
    where.push("machine=?");
    args.push(filter.machine);
  }
  return (
    db
      .prepare(
        `SELECT * FROM machine_orphan_processes${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY machine,project,cpu_seconds DESC,pid`,
      )
      .all(...args) as Record<string, unknown>[]
  ).map((r) => {
    const running = Number(r.running_seconds),
      cpu = Number(r.cpu_seconds);
    return {
      project: String(r.project),
      machine: String(r.machine),
      pid: Number(r.pid),
      started: String(r.started),
      name: String(r.name),
      assignment_ids: String(r.assignment_ids).split(",").filter(Boolean),
      basis: String(r.basis).split(",").filter(Boolean),
      ...(r.session === "alive" || r.session === "exited"
        ? { session: r.session }
        : {}),
      running_seconds: running,
      cpu_seconds: cpu,
      cpu_percent: running > 0 ? Math.round((cpu / running) * 100) : 0,
      first_seen_at: String(r.first_seen_at),
      last_seen_at: String(r.last_seen_at),
      ...(r.stop_reason === "session_exited" || r.stop_reason === "released"
        ? { stop_reason: r.stop_reason }
        : {}),
      ...(r.stop_failed_at === null || r.stop_failed_at === undefined
        ? {}
        : { stop_failed_at: String(r.stop_failed_at) }),
    };
  });
}
