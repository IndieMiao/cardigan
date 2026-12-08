import {
  type Assignment,
  type Clock,
  type CommandState,
  claimModelRefusalStop,
  DEFAULT_MODEL_REFUSAL_POLICY,
  finishModelRefusalStop,
  lastRunActivity,
  type ModelRefusalPolicy,
  modelRefusalOfRun,
  type ProjectId,
  type PromptObservation,
  type Run,
  type Runtime,
  recordModelRefusal,
  runHeldByModelRefusal,
  startModelRefusalStop,
} from "@cardigan/domain";
import { tryHostOpsLock } from "@cardigan/host";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import type { Store } from "@cardigan/store";
import { runStopWorkflow } from "./dispatch-stop.js";

interface Options {
  store: Store;
  runtime: Runtime;
  policy?: Partial<ModelRefusalPolicy>;
  onError?: (error: unknown) => void;
}
const harnesses = new Set(["claude-code", "codex"]);

/**
 * C-924: sessions stopped on a model safeguards refusal. A Run quiet for
 * `detect_after_ms` has its bound screen read (match only; the category is
 * the one thing kept) about once per `read_interval_ms`, well before the
 * inactivity alert. The first refusal of an Assignment ends the Run once the
 * host proved its terminal exited and reruns the work in a fresh session; a
 * later one goes to PM (domain `recordModelRefusal`).
 */
export class ModelRefusalRecovery {
  private pending = new Map<ProjectId, Promise<void>>();
  private readonly nextRead = new Map<string, number>();
  private readonly policy: ModelRefusalPolicy;
  constructor(
    private readonly options: Options,
    private readonly clock: Clock,
    private readonly closing: () => boolean,
  ) {
    this.policy = { ...DEFAULT_MODEL_REFUSAL_POLICY, ...options.policy };
    for (const v of Object.values(this.policy))
      if (!Number.isSafeInteger(v) || v < 1)
        throw new Error("Invalid model refusal policy");
  }
  /** Inactivity alerts leave a Run with a recorded refusal alone. */
  held(state: CommandState, run: Run["id"]) {
    return runHeldByModelRefusal(state, run);
  }
  schedule(state: CommandState) {
    if (this.pending.has(state.project_id) || this.closing()) return;
    const pass = this.tick(state)
      .catch((e) => this.options.onError?.(e))
      .finally(() => this.pending.delete(state.project_id));
    this.pending.set(state.project_id, pass);
  }
  async drain() {
    await Promise.all(this.pending.values());
  }
  async tick(s: CommandState) {
    if (this.closing()) return;
    await this.detect(s);
    const current = this.load(s.project_id);
    for (const run of current.runs) {
      if (this.closing()) return;
      const refusal = modelRefusalOfRun(current, run.id);
      if (
        run.inactivity_stop?.cause === "model_refusal" ||
        (refusal?.action === "rerun" &&
          run.status === "running" &&
          !run.inactivity_stop &&
          !run.dispatch_stop)
      )
        await this.stop(current, run);
    }
  }
  private load(project: ProjectId) {
    return this.options.store.uow.read((tx) => loadCommandState(tx, project));
  }
  private binding(
    project: ProjectId,
    a: Assignment,
    run: Run,
  ): PromptObservation | undefined {
    if (!run.harness || !harnesses.has(run.harness)) return;
    return {
      project_id: project,
      assignment_id: a.id,
      harness: run.harness as PromptObservation["harness"],
    };
  }
  private async observe(project: ProjectId, a: Assignment, run: Run) {
    const binding = this.binding(project, a, run);
    if (
      !binding ||
      !a.runtime_ref ||
      !this.options.runtime.observe_model_refusal
    )
      return;
    const observed = await this.options.runtime
      .observe_model_refusal(a.runtime_ref, binding)
      .catch(() => undefined);
    return observed?.ok ? (observed.value ?? undefined) : undefined;
  }
  private async detect(s: CommandState) {
    const now = Date.parse(this.clock.now());
    const running = new Set<string>();
    for (const run of s.runs) {
      if (run.status !== "running") continue;
      const key = `${s.project_id}/${run.id}`;
      running.add(key);
      const a = s.assignments.find((x) => x.id === run.assignment_id);
      if (
        !a ||
        a.status !== "active" ||
        a.external ||
        !a.runtime_ref ||
        run.inactivity_stop ||
        run.dispatch_stop ||
        !this.binding(s.project_id, a, run) ||
        modelRefusalOfRun(s, run.id) ||
        now - lastRunActivity(run, a) < this.policy.detect_after_ms ||
        (this.nextRead.get(key) ?? 0) > now
      )
        continue;
      if (this.closing()) return;
      this.nextRead.set(key, now + this.policy.read_interval_ms);
      const category = await this.observe(s.project_id, a, run);
      if (!category || this.closing()) continue;
      this.options.store.uow.run((tx) => {
        const state = loadCommandState(tx, s.project_id);
        const owner = state.assignments.find((x) => x.id === a.id);
        const current = state.runs.find((r) => r.id === run.id);
        // A late read cannot be pinned on a successor session or Run.
        if (
          !owner ||
          current?.status !== "running" ||
          JSON.stringify(owner.runtime_ref) !== JSON.stringify(a.runtime_ref)
        )
          return;
        const effect = recordModelRefusal(
          state,
          { kind: "system", project_id: s.project_id },
          { run_id: run.id, category },
          { clock: this.clock, ids: tx.ids },
        );
        if (effect.ok) persistEffect(tx, s.project_id, effect.value);
      });
    }
    for (const key of this.nextRead.keys())
      if (key.startsWith(`${s.project_id}/`) && !running.has(key))
        this.nextRead.delete(key);
  }
  /** The shared claim, stop, exit proof and settlement, under the host-ops lock. */
  private async stop(s: CommandState, run: Run) {
    const a = s.assignments.find((x) => x.id === run.assignment_id);
    if (!a || a.external) return;
    const project = s.project_id;
    // An attached human (or another host operation) holds this lock.
    const unlock = await tryHostOpsLock(this.options.store, project, a.id);
    if (!unlock) return;
    const actor = { kind: "system" as const, project_id: project };
    let stillRefused = true;
    try {
      await runStopWorkflow({ ...this.options, clock: this.clock }, project, {
        claim: (state, p) =>
          claimModelRefusalStop(state, actor, { run_id: run.id }, p),
        // Read the screen once more right before the release: a session a
        // human answered in the meantime is never stopped.
        beforeStart: async () => {
          const fresh = this.load(project);
          const owner = fresh.assignments.find((x) => x.id === a.id);
          const current = fresh.runs.find((r) => r.id === run.id);
          if (current?.inactivity_stop?.stopping) return;
          stillRefused =
            !!owner &&
            !!current &&
            !!(await this.observe(project, owner, current));
        },
        fence: (r) =>
          r.inactivity_stop?.cause === "model_refusal"
            ? r.inactivity_stop
            : undefined,
        start: (state, p, r, stop) =>
          startModelRefusalStop(
            state,
            actor,
            {
              run_id: r.id,
              attempt_id: stop.attempt_id,
              screen_refused: stillRefused,
            },
            p,
          ),
        finish: (state, p, r, stop, exited) =>
          exited
            ? finishModelRefusalStop(
                state,
                actor,
                {
                  run_id: r.id,
                  attempt_id: stop.attempt_id,
                  runtime_ref: stop.runtime_ref,
                  exited,
                },
                p,
              )
            : undefined,
      });
    } finally {
      await unlock();
    }
  }
}
