import type {
  Assignment,
  Clock,
  CommandState,
  ProjectId,
  Run,
  Runtime,
  RuntimeRef,
} from "@cardigan/domain";
import {
  claimInactiveRunStop,
  finishInactiveRunStop,
  type HarnessActivity,
  inactiveRunDue,
  lastInactiveStopActivity,
  startInactiveRunStop,
} from "@cardigan/domain";
import {
  type HarnessActivityInspection,
  tryHostOpsLock,
  type UnresponsiveProof,
  workerProof,
} from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import type { Store, StoreTransactionContext } from "@cardigan/store";
import type { StateLoader } from "./dispatch-state.js";
import { runStopWorkflow } from "./dispatch-stop.js";

/** C-752: a shorter grace for Runs holding any of these resources. */
export interface ScarceInactiveCancel {
  readonly afterMs: number;
  readonly resources: readonly string[];
}

/** The configured grace for this Run; the scarce one only when enabled and held. */
export function inactiveGraceFor(
  run: Run,
  afterMs: number,
  scarce: ScarceInactiveCancel | undefined,
) {
  return scarce &&
    scarce.afterMs < afterMs &&
    run.resource_keys?.some((key) => scarce.resources.includes(key))
    ? scarce.afterMs
    : afterMs;
}

interface ReaperOptions {
  loadState?: StateLoader;
  store: Store;
  runtime: Runtime;
  clock: Clock;
  afterMs: number | null;
  inspectionPending?: (project: ProjectId, run: Run["id"]) => boolean;
  /** C-821: a Run waiting for its upstream outage's resume is not stopped. */
  held?: (state: CommandState, run: Run, at: string) => boolean;
  inspectHarnessActivity?: (
    project: ProjectId,
    assignment: Assignment["id"],
  ) => Promise<ReadonlyMap<Assignment["id"], HarnessActivityInspection>>;
  onError?: (error: unknown) => void;
  harnessActivity?: (
    project: ProjectId,
    assignment: Assignment["id"],
  ) => HarnessActivity | undefined;
  harnessFileActivity?: (
    project: ProjectId,
    assignment: Assignment["id"],
  ) => HarnessActivity | undefined;
  scarce?: ScarceInactiveCancel;
  /**
   * C-1092: proof that a session's processes are gone, not only its
   * terminal row (default: the worker and kernel checks of `assignment stop`).
   */
  sessionGone?: UnresponsiveProof["sessionGone"];
  alert(
    tx: StoreTransactionContext,
    state: CommandState,
    assignment: Assignment,
    run: Run,
    reason: string,
  ): void;
}

/** Q-86: supply inactivity eligibility and settlement to the shared stop workflow. */
export class InactiveRunReaper {
  private readonly remoteStops = new Map<string, Promise<void>>();
  private closed = false;
  constructor(private readonly options: ReaperOptions) {}
  async close() {
    this.closed = true;
    await Promise.all(this.remoteStops.values());
  }
  async tick(projects: readonly ProjectId[]) {
    const configured = this.options.afterMs;
    if (configured === null) return;
    for (const project of projects) {
      const state = this.options.store.uow.read((tx) =>
        (this.options.loadState ?? loadCommandState)(tx, project),
      );
      const owners = new Map(state.assignments.map((a) => [a.id, a]));
      for (const run of state.runs) {
        if (this.closed) return;
        // Terminal history cannot become inactive; unfinished stop fences still settle.
        if (!run.inactivity_stop && run.status !== "running") continue;
        // C-924: the model refusal recovery settles its own fence.
        if (run.inactivity_stop?.cause === "model_refusal") continue;
        if (
          !run.inactivity_stop &&
          this.options.inspectionPending?.(project, run.id)
        )
          continue;
        if (
          !run.inactivity_stop &&
          this.options.held?.(state, run, this.options.clock.now())
        )
          continue;
        const a = owners.get(run.assignment_id);
        const afterMs = inactiveGraceFor(run, configured, this.options.scarce);
        const cached = () =>
          this.options.harnessActivity?.(project, run.assignment_id);
        const cachedFile = () =>
          this.options.harnessFileActivity?.(project, run.assignment_id);
        const now = this.options.clock.now();
        if (
          !a ||
          a.external ||
          (!run.inactivity_stop &&
            !inactiveRunDue(
              run,
              a,
              now,
              afterMs,
              lastInactiveStopActivity(
                state,
                run,
                a,
                now,
                cached(),
                cachedFile(),
              ),
            ))
        )
          continue;
        if (a.machine_id === "local") {
          await this.reap(project, a, run, afterMs, cached, cachedFile);
          continue;
        }
        // Neither stop-time read (nor a slow runtime status) owns the global tick.
        const key = `${project}/${run.id}`;
        if (this.remoteStops.has(key)) continue;
        const pending = this.reap(project, a, run, afterMs, cached, cachedFile)
          .catch((error) => this.options.onError?.(error))
          .finally(() => this.remoteStops.delete(key));
        this.remoteStops.set(key, pending);
      }
    }
  }
  private async reap(
    project: ProjectId,
    a: Assignment,
    run: Run,
    afterMs: number,
    cached: () => HarnessActivity | undefined,
    cachedFile: () => HarnessActivity | undefined,
  ) {
    // An attached human (or another host operation) holds this lock; never
    // end a session under them. Hold it from the claim through settlement.
    const unlock = await tryHostOpsLock(this.options.store, project, a.id);
    if (!unlock) return;
    try {
      await this.reapLocked(project, a, run, afterMs, cached, cachedFile);
    } finally {
      await unlock();
    }
  }
  private async reapLocked(
    project: ProjectId,
    a: Assignment,
    run: Run,
    afterMs: number,
    cached: () => HarnessActivity | undefined,
    cachedFile: () => HarnessActivity | undefined,
  ) {
    let inspected: HarnessActivity | undefined;
    let inspectedFile: HarnessActivity | undefined;
    const refresh = async () => {
      inspected = undefined;
      inspectedFile = undefined;
      if (this.closed) return;
      let row: HarnessActivityInspection | undefined;
      try {
        row = (await this.options.inspectHarnessActivity?.(project, a.id))?.get(
          a.id,
        );
      } catch {
        row = { status: "read_failed" };
      }
      if (this.closed) return;
      if (row?.status === "stale" || row?.status === "fresh")
        inspected = row.activity;
      // C-752: the same read's transcript write evidence, never after a failure.
      if (row && row.status !== "read_failed") inspectedFile = row.fileActivity;
    };
    const needsInspection =
      run.harness === "claude-code" || a.machine_id !== "local";
    if (needsInspection) await refresh();
    if (this.closed) return;
    const sample = () =>
      this.closed ? undefined : needsInspection ? inspected : cached();
    const file = () =>
      this.closed ? undefined : needsInspection ? inspectedFile : cachedFile();
    const actor = { kind: "system" as const, project_id: project };
    // C-1092: an unknown runtime is settled only on proof its processes are
    // gone; otherwise it keeps its reference as before.
    let sessionExitProven = false;
    const proveSessionExit = async (stop: {
      runtime_ref: RuntimeRef | null;
    }) => {
      sessionExitProven = false;
      if (this.closed) return;
      const state = this.options.store.uow.read((tx) =>
        (this.options.loadState ?? loadCommandState)(tx, project),
      );
      const owner = state.assignments.find((v) => v.id === a.id);
      if (
        !owner ||
        owner.runtime_state !== "unknown" ||
        !stop.runtime_ref ||
        JSON.stringify(owner.runtime_ref) !== JSON.stringify(stop.runtime_ref)
      )
        return;
      sessionExitProven = await (
        this.options.sessionGone ?? workerProof.sessionGone
      )(this.options.runtime, state, owner, stop.runtime_ref).catch(
        () => false,
      );
    };
    await runStopWorkflow(this.options, project, {
      claim: (s, p) =>
        claimInactiveRunStop(
          s,
          actor,
          {
            run_id: run.id,
            after_ms: afterMs,
            harness_activity: sample(),
            file_activity: file(),
          },
          p,
        ),
      ...(needsInspection ? { beforeStart: refresh } : {}),
      fence: (r) => r.inactivity_stop,
      start: (s, p, r, stop) =>
        startInactiveRunStop(
          s,
          actor,
          {
            run_id: r.id,
            attempt_id: stop.attempt_id,
            after_ms: afterMs,
            harness_activity: sample(),
            file_activity: file(),
          },
          p,
        ),
      beforeFinish: (_r, stop) => proveSessionExit(stop),
      finish: (s, p, r, stop, exited) =>
        exited
          ? finishInactiveRunStop(
              s,
              actor,
              {
                run_id: r.id,
                attempt_id: stop.attempt_id,
                runtime_ref: stop.runtime_ref,
                exited,
                ...(sessionExitProven ? { session_exit_proven: true } : {}),
              },
              p,
            )
          : undefined,
      afterSettle: (tx, s, current, _stop, effect) => {
        const a = s.assignments.find((a) => a.id === current.assignment_id);
        if (!a || (effect && !effect.data)) return;
        this.options.alert(
          tx,
          s,
          a,
          current,
          effect ? "inactive_stop_confirmed" : "inactive_stop_unconfirmed",
        );
      },
    });
  }
}
