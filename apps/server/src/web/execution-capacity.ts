import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_MAX_RUN_LIMIT,
  DEFAULT_RUN_LIMIT,
  latestMergeCheck,
  prechecks,
  prepareMergePlan,
  type RunId,
} from "@cardigan/domain";
import {
  EMULATOR_RESOURCE,
  emulatorInstances,
  GithubDispatchJournal,
  listUnregisteredEmulators,
  type MergeGateExecutor,
  machineRunCapacity,
  type ProjectMergeGate,
  RESERVATION_SOURCE_LABELS,
  type ReadResourceLimits,
  reservationOf,
  runCapacityMachines,
  runCapacitySnapshot,
  runningMergeChecks,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import type { ReadRepositories, Store } from "@cardigan/store";

/** Only an opaque revision crosses SSE; never project/card bodies or credentials. */
export function executionCapacityRevision(
  ...args: Parameters<typeof executionCapacity>
) {
  return capacityRevisionOf(executionCapacity(...args));
}

function capacityRevisionOf(view: ExecutionCapacityView): string {
  return createHash("sha256")
    .update(JSON.stringify(view))
    .digest("hex")
    .slice(0, 16);
}

export type ExecutionCapacityView = ReturnType<typeof executionCapacity>;

/**
 * C-634: the stored inputs of the capacity view, as counters and small rows
 * instead of the view itself. `command_versions` advances with every write to
 * cards, work items, Assignments, Runs, deliveries, events (merge checks,
 * prechecks, GitHub dispatch intents, host ops) and BellAttempts; the tables
 * without those triggers are read whole, and leases only while active at
 * `now`. Read it before the view, so a write landing in between only costs one
 * extra rebuild, never a stale view.
 */
export function executionCapacityInputs(store: Store, now: string): string {
  const db = store.database;
  return store.uow.read(() =>
    JSON.stringify([
      db
        .prepare(
          "SELECT project_id, collection, version FROM command_versions ORDER BY project_id, collection",
        )
        .all()
        .map((row) => [row.project_id, row.collection, row.version]),
      db
        .prepare(
          "SELECT machine, resource, project, starts_at, ends_at, binding, verified_at, run_id FROM machine_resource_leases WHERE ends_at>? OR (binding IS NOT NULL AND verified_at IS NULL) ORDER BY machine, resource, starts_at, generation",
        )
        .all(now)
        .map((row) => Object.values(row)),
      db
        .prepare(
          "SELECT machine, project, run_id, reason, kind, reservation FROM machine_resource_waits ORDER BY machine, project, run_id",
        )
        .all()
        .map((row) => Object.values(row)),
      db
        .prepare(
          "SELECT machine_id, doc FROM run_capacity_limits ORDER BY machine_id",
        )
        .all()
        .map((row) => [row.machine_id, row.doc]),
      // C-844: emulator processes the adb sweep found outside any Run's slot.
      db
        .prepare(
          "SELECT machine, project, pid, started, stop_reason, stop_failed_at FROM machine_unregistered_emulators ORDER BY machine, project, pid, started",
        )
        .all()
        .map((row) => Object.values(row)),
      // Includes owner liveness: a dead check process releases its slot.
      [...runningMergeChecks(store)].sort(([a], [b]) => a.localeCompare(b)),
      store.listProjects().map((project) => project.id),
    ]),
  );
}

/** Rebuild at least this often when no counted input moved (clock and process inputs). */
export const CAPACITY_REFRESH_MS = 10_000;

/** C-1004: one finished capacity view, serialized where it was built. */
export interface CapacitySnapshot {
  /** The view as JSON, sent to clients as it is. */
  readonly body: string;
  /** Opaque hash of `body`; the only part SSE carries. */
  readonly revision: string;
}

export function capacitySnapshotOf(body: string): CapacitySnapshot {
  return {
    body,
    revision: createHash("sha256").update(body).digest("hex").slice(0, 16),
  };
}

/**
 * C-634 / C-1004: one capacity snapshot per project (and visible set) shared
 * by every SSE connection and the GET endpoint. The view is built by
 * `compute`, which in production runs in a Workbench read worker, so the Web
 * thread only checks the small counted inputs (`executionCapacityInputs`)
 * and hands out finished snapshots; it never builds command state for them.
 *
 * - `read` (GET) answers the snapshot for the current counted inputs. It waits
 *   (asynchronously) only when there is no snapshot yet or a counted input
 *   moved; a clock-only refresh answers the current snapshot at once and
 *   rebuilds in the background.
 * - `revision` (SSE) never waits: it answers the newest finished snapshot's
 *   revision, `undefined` before the first one, and starts a rebuild when an
 *   input moved or the refresh interval passed. A finished build with a new
 *   revision is pushed at once (`onRevision`), not on the next poll.
 *
 * Builds of one key run one at a time; callers with the same inputs share a
 * build. The snapshot is display only: dispatch and admission read
 * `runCapacitySnapshot` in their own transactions and never consult it.
 */
export class ExecutionCapacitySnapshots {
  readonly #entries = new Map<
    string,
    { inputs: string; builtAt: number; snapshot: CapacitySnapshot }
  >();
  readonly #building = new Map<
    string,
    { inputs: string; promise: Promise<CapacitySnapshot> }
  >();
  /** Background rebuilds of a key that just failed wait one interval. */
  readonly #failedAt = new Map<string, number>();
  constructor(
    private readonly options: {
      readonly inputs: (now: string) => string;
      /** The view's JSON for this project, time and visible set. */
      readonly compute: (
        project: string | undefined,
        now: string,
        visible?: ReadonlySet<string>,
      ) => Promise<string>;
      readonly now: () => string;
      readonly refreshMs?: number;
      readonly monotonicMs?: () => number;
      /** A background rebuild failed; the previous snapshot stays. */
      readonly onError?: (error: unknown) => void;
      /**
       * The SSE snapshot (every project visible) of `project` got a new
       * revision, so open streams need not wait for their next poll.
       */
      readonly onRevision?: (project: string | undefined) => void;
    },
  ) {}

  /**
   * C-988 (ADR 0013 §6.1): `visible` is the viewer's granted projects
   * (undefined: all); a holder outside it reads "其它项目". One entry per
   * project and visible set.
   */
  async read(
    project: string | undefined,
    visible?: ReadonlySet<string>,
  ): Promise<CapacitySnapshot> {
    const probe = this.#probe(project, visible);
    const entry = this.#entries.get(probe.key);
    if (entry && entry.inputs === probe.inputs) {
      if (this.#stale(entry.builtAt, probe.at)) this.#background(probe);
      return entry.snapshot;
    }
    return this.#build(probe);
  }

  revision(project: string | undefined): string | undefined {
    const probe = this.#probe(project, undefined);
    const entry = this.#entries.get(probe.key);
    if (
      !entry ||
      entry.inputs !== probe.inputs ||
      this.#stale(entry.builtAt, probe.at)
    )
      this.#background(probe);
    return entry?.snapshot.revision;
  }

  /** The newest finished snapshot, without checking inputs (tests, diagnostics). */
  peek(
    project: string | undefined,
    visible?: ReadonlySet<string>,
  ): CapacitySnapshot | undefined {
    return this.#entries.get(capacityKey(project, visible))?.snapshot;
  }

  #probe(
    project: string | undefined,
    visible: ReadonlySet<string> | undefined,
  ) {
    const now = this.options.now();
    return {
      key: capacityKey(project, visible),
      project,
      visible,
      now,
      at: this.#monotonic(),
      inputs: this.options.inputs(now),
    };
  }

  #monotonic(): number {
    return this.options.monotonicMs?.() ?? performance.now();
  }

  #stale(builtAt: number, at: number): boolean {
    return at - builtAt >= (this.options.refreshMs ?? CAPACITY_REFRESH_MS);
  }

  #background(probe: CapacityProbe): void {
    const failed = this.#failedAt.get(probe.key);
    if (failed !== undefined && !this.#stale(failed, probe.at)) return;
    this.#build(probe).catch((error: unknown) => {
      this.#failedAt.set(probe.key, this.#monotonic());
      this.options.onError?.(error);
    });
  }

  #build(probe: CapacityProbe): Promise<CapacitySnapshot> {
    const running = this.#building.get(probe.key);
    if (running?.inputs === probe.inputs) return running.promise;
    // One build per key at a time: a newer build waits for the older one, so
    // the stored snapshot only ever moves forward.
    const build = async () => {
      const startedAt = this.#monotonic();
      const snapshot = capacitySnapshotOf(
        await this.options.compute(probe.project, probe.now, probe.visible),
      );
      const previous = this.#entries.get(probe.key)?.snapshot.revision;
      this.#entries.set(probe.key, {
        inputs: probe.inputs,
        builtAt: startedAt,
        snapshot,
      });
      this.#failedAt.delete(probe.key);
      if (probe.visible === undefined && previous !== snapshot.revision)
        this.options.onRevision?.(probe.project);
      return snapshot;
    };
    const promise = running
      ? running.promise.then(build, build)
      : // Started at once, so a caller sees its build begin.
        build();
    const record = { inputs: probe.inputs, promise };
    this.#building.set(probe.key, record);
    const done = () => {
      if (this.#building.get(probe.key) === record)
        this.#building.delete(probe.key);
    };
    promise.then(done, done);
    return promise;
  }
}

type CapacityProbe = {
  readonly key: string;
  readonly project: string | undefined;
  readonly visible: ReadonlySet<string> | undefined;
  readonly now: string;
  readonly at: number;
  readonly inputs: string;
};

function capacityKey(
  project: string | undefined,
  visible: ReadonlySet<string> | undefined,
): string {
  return JSON.stringify([
    project ?? "",
    visible === undefined ? null : [...visible].sort(),
  ]);
}

/**
 * C-1004: the trusted host configuration one machine's capacity row reads,
 * as plain data a read worker can receive. Resolved on the Web thread from
 * the same functions dispatch uses (`run-capacity.yaml` plus live overrides).
 */
export interface CapacityMachineConfig {
  /** `runLimit(machine)`: the YAML default before a human limit. */
  readonly limit: number;
  /** `runLimitMaximum(machine)`. */
  readonly maximum: number;
  /** `machineDisplayName(machine)`, for machines without a registration. */
  readonly label?: string | undefined;
  /** `resourceLimits(machine)`, as entries. */
  readonly resources: readonly (readonly [string, number])[];
}

/** The merge gate fields the capacity view reads; never executor credentials. */
export interface CapacityMergeGate {
  readonly status: ProjectMergeGate["status"];
  readonly executor?:
    | {
        readonly name: string;
        readonly type?: MergeGateExecutor["type"];
        readonly maxConcurrent: number;
      }
    | undefined;
}

export interface CapacityMergeGates {
  forProject(project: string): CapacityMergeGate | undefined;
}

/** Display configuration sources, as the Web server holds them. */
export interface CapacityConfigSources {
  readonly runLimit?: ((machine: string) => number) | undefined;
  readonly runLimitMaximum?: ((machine: string) => number) | undefined;
  readonly machineDisplayName?:
    | ((machine: string) => string | undefined)
    | undefined;
  readonly resourceLimits?: ReadResourceLimits | undefined;
}

/** C-1004 (Web thread): the named machines' configuration, function calls only. */
export function capacityMachineConfigs(
  sources: CapacityConfigSources,
  machines: readonly string[],
): Record<string, CapacityMachineConfig> {
  const configs: Record<string, CapacityMachineConfig> = {};
  for (const machine of machines) {
    const label = sources.machineDisplayName?.(machine);
    configs[machine] = {
      limit: (sources.runLimit ?? (() => DEFAULT_RUN_LIMIT))(machine),
      maximum: (sources.runLimitMaximum ?? (() => DEFAULT_MAX_RUN_LIMIT))(
        machine,
      ),
      ...(label === undefined ? {} : { label }),
      resources: [...(sources.resourceLimits?.(machine) ?? [])],
    };
  }
  return configs;
}

/** C-1004 (Web thread): each project's merge gate, reduced to what capacity reads. */
export function capacityMergeGates(
  mergeGate: CapacityMergeGates | undefined,
  projects: readonly string[],
): Record<string, CapacityMergeGate> {
  const gates: Record<string, CapacityMergeGate> = {};
  if (!mergeGate) return gates;
  for (const project of projects) {
    const gate = mergeGate.forProject(project);
    if (!gate) continue;
    gates[project] = {
      status: gate.status,
      ...(gate.status === "enabled" && gate.executor
        ? {
            executor: {
              name: gate.executor.name,
              ...(gate.executor.type === undefined
                ? {}
                : { type: gate.executor.type }),
              maxConcurrent: gate.executor.maxConcurrent,
            },
          }
        : {}),
    };
  }
  return gates;
}

/** Asks the Web thread for the named machines' configuration. */
export type CapacityConfigReader = (
  machines: readonly string[],
) => Promise<Readonly<Record<string, CapacityMachineConfig>>>;

/** A build may meet a machine registered after it asked; it asks again this often. */
const CAPACITY_CONFIG_ATTEMPTS = 3;

/**
 * C-1004 (read worker): build the capacity view's JSON from this store with
 * the configuration the Web thread resolved. Machines are listed first, their
 * configuration asked for, then the view built in its own read; a machine that
 * appeared in between asks again. After the last attempt such a machine shows
 * the built-in defaults until the next rebuild.
 */
export async function buildCapacityView(
  store: Store,
  input: {
    readonly project?: string | undefined;
    readonly now: string;
    readonly visible?: readonly string[] | undefined;
    readonly mergeGates: Readonly<Record<string, CapacityMergeGate>>;
  },
  config: CapacityConfigReader | undefined,
): Promise<string> {
  const visible =
    input.visible === undefined ? undefined : new Set(input.visible);
  const mergeGate: CapacityMergeGates = {
    forProject: (project) =>
      Object.hasOwn(input.mergeGates, project)
        ? input.mergeGates[project]
        : undefined,
  };
  let known: Readonly<Record<string, CapacityMachineConfig>> = {};
  for (let attempt = 1; ; attempt++) {
    const machines = store.uow
      .read((tx) => runCapacityMachines(store, tx))
      .map((machine) => machine.id)
      .filter((machine) => !Object.hasOwn(known, machine));
    if (machines.length && config)
      known = { ...known, ...(await config(machines)) };
    const missing = new Set<string>();
    const of = (machine: string) => {
      const found = Object.hasOwn(known, machine) ? known[machine] : undefined;
      if (!found) missing.add(machine);
      return found;
    };
    const view = executionCapacity(
      store,
      (machine) => of(machine)?.limit ?? DEFAULT_RUN_LIMIT,
      mergeGate,
      (machine) => of(machine)?.maximum ?? DEFAULT_MAX_RUN_LIMIT,
      (machine) => of(machine)?.label,
      (machine) => new Map(of(machine)?.resources ?? []),
      input.project,
      input.now,
      visible,
    );
    if (!missing.size || !config || attempt >= CAPACITY_CONFIG_ATTEMPTS)
      return JSON.stringify(view);
  }
}

/** All projects share machine capacity; return only display fields, never executor credentials. */
export function executionCapacity(
  store: Store,
  defaults?: (machine: string) => number,
  mergeGate?: CapacityMergeGates,
  maximums: (machine: string) => number = () => DEFAULT_MAX_RUN_LIMIT,
  displayName?: (machine: string) => string | undefined,
  resourceLimits?: ReadResourceLimits,
  project?: string,
  now = new Date().toISOString(),
  /** C-988: the viewer's granted projects; undefined for every project. */
  visible?: ReadonlySet<string>,
) {
  return store.uow.read((tx) => {
    const projects = store.listProjects();
    const snapshot = runCapacitySnapshot(store, tx, resourceLimits);
    const checks = new Map<
      string,
      {
        machine_id: string;
        running: number;
        limit: number;
        queued: number;
        executor_type: "local" | "ssh" | "github";
        target_limit: number;
      }
    >();
    // C-634: counted without cloning every card's intents.
    const remote = new GithubDispatchJournal(store).unfinishedExecutorsAt(tx);
    let merge_config_invalid = false;
    for (const project of projects) {
      const config = mergeGate?.forProject(project.id);
      if (config?.status === "invalid") merge_config_invalid = true;
      if (config?.status !== "enabled") continue;
      const machine = config.executor?.name ?? "local";
      const row = checks.get(machine) ?? {
        machine_id: machine,
        running: Math.max(
          snapshot.mergeChecks.get(machine) ?? 0,
          remote.filter((executor) => executor === machine).length,
        ),
        executor_type: config.executor
          ? (config.executor.type ?? "ssh")
          : "local",
        target_limit: config.executor?.maxConcurrent ?? 1,
        limit:
          config.executor?.type === "github"
            ? config.executor.maxConcurrent
            : 1,
        queued: 0,
      };
      const state = loadCommandState(tx, project.id, {
        merge_gate_enabled: true,
      });
      for (const card of state.cards) {
        if (card.status !== "awaiting_merge") continue;
        const plan = prepareMergePlan(state, card.id);
        if (
          plan.ok &&
          latestMergeCheck(state.events, card.id, plan.value.completion_id)
            ?.status === "queued"
        )
          row.queued++;
      }
      row.queued += prechecks(state.events).filter(
        (check) => check.status === "queued",
      ).length;
      checks.set(machine, row);
    }
    return {
      // MC-5: configured resource slots only; unconfigured resources are unlimited.
      agents: machineRunCapacity(
        store,
        tx,
        { defaults, maximums, displayName },
        snapshot,
      ).map((machine) => ({
        ...machine,
        ...leaseDetails(store, tx, project, machine.machine_id, now, visible),
        resources: [...snapshot.resourcesForMachine(machine.machine_id)]
          .map(([key, slot]) => ({
            key,
            occupied: slot.occupied,
            limit: slot.limit,
          }))
          .sort((a, b) => a.key.localeCompare(b.key)),
      })),
      merge_checks: [...checks.values()].sort((a, b) =>
        a.machine_id.localeCompare(b.machine_id),
      ),
      merge_config_invalid,
    };
  });
}

function leaseDetails(
  store: Store,
  tx: ReadRepositories,
  project: string | undefined,
  machine: string,
  now: string,
  visible?: ReadonlySet<string>,
) {
  // C-988 (ADR 0013 §6.1): never name a project the viewer was not granted.
  const holderLabel = (holder: string) =>
    holder === project
      ? "本项目"
      : visible === undefined || visible.has(holder)
        ? `项目 ${holder}`
        : "其它项目";
  const rows = store.database
    .prepare(
      `SELECT generation,machine,resource,project,source,starts_at,ends_at,binding,verified_at,run_id FROM machine_resource_leases WHERE machine=? AND (ends_at>? OR (binding IS NOT NULL AND verified_at IS NULL)) ORDER BY starts_at,generation`,
    )
    .all(machine, now);
  const details = rows.map((row) => {
    const key = String(row.resource);
    // C-800: name the holder project, source and id, never its cards.
    if (row.ends_at && String(row.ends_at) > now && !row.run_id) {
      const r = reservationOf(row);
      return `${key}：${holderLabel(r.holder_project)}，${RESERVATION_SOURCE_LABELS[r.source]}，${r.starts_at} — ${r.ends_at}，预约 ${r.reservation_id}`;
    }
    return `${key}：${row.run_id && tx.runs.get(String(row.project), row.run_id as RunId)?.status === "running" ? "已占用" : "等待释放核验"}`;
  });
  // C-844: counted per holder project, never with ports, PIDs or Runs.
  const strays = new Map<string, typeof unregistered>();
  const unregistered = listUnregisteredEmulators(store.database, { machine });
  for (const e of unregistered)
    strays.set(e.project, [...(strays.get(e.project) ?? []), e]);
  for (const [holder, rows] of strays)
    details.push(
      `${EMULATOR_RESOURCE}：未登记的模拟器 ${emulatorInstances(rows)} 个（${holderLabel(holder)}${rows.some((e) => e.stop_failed_at) ? "，停止失败" : ""}）`,
    );
  if (project)
    for (const row of store.database
      .prepare(
        "SELECT run_id,reason FROM machine_resource_waits WHERE machine=? AND project=? ORDER BY run_id",
      )
      .all(machine, project)) {
      if (
        ["queued", "dispatched"].includes(
          tx.runs.get(project, row.run_id as RunId)?.status ?? "",
        )
      )
        details.push(`${row.run_id}：${row.reason}`);
    }
  return details.length ? { lease_details: [...new Set(details)] } : {};
}
