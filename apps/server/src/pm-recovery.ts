import {
  type Assignment,
  type Clock,
  type CommandState,
  heldStandingRun,
  type ProjectId,
  pmRecoveryEligible,
  type Runtime,
  recoverStandingPm,
  standingRecoveryNeedsExitProof,
} from "@cardigan/domain";
import { revokeStoppedRunTokens, tryHostOpsLock } from "@cardigan/host";
import { loadCommandState, persistEffect, unwrap } from "@cardigan/mcp-server";
import { type Store, unfinishedBellAttempts } from "@cardigan/store";
import type { StateLoader } from "./dispatch-state.js";

/** C-1115: a gone terminal must still be gone this long after it was first seen. */
export const DEFAULT_STANDING_EXIT_CONFIRM_MS = 15_000;
/** C-1115: a session that called Card MCP this recently is not probed. */
export const DEFAULT_STANDING_EXIT_QUIET_MS = 60_000;

/**
 * C-1115: first sighting of a gone terminal per standing Assignment, kept by
 * the caller across passes. Only the same terminal under the same executing
 * Runs confirms it; anything else starts over.
 */
export type StandingExitSightings = Map<string, { key: string; at: number }>;

export interface StandingRecoveryOptions {
  readonly sightings?: StandingExitSightings;
  readonly confirmMs?: number;
  readonly quietMs?: number;
}

const executingRuns = (state: CommandState, a: Assignment) =>
  state.runs
    .filter(
      (r) =>
        r.assignment_id === a.id && ["running", "unknown"].includes(r.status),
    )
    .map((r) => r.id);

/** Uses the existing launch mutex and independent runtime observation; no forced stop. */
export async function recoverPmSession(
  store: Store,
  project: ProjectId,
  runtime: Runtime,
  clock: Clock,
  mayRecover: (state: CommandState, assignment: Assignment) => boolean = () =>
    true,
  loadState: StateLoader = loadCommandState,
  options: StandingRecoveryOptions = {},
) {
  const sightings = options.sightings ?? new Map();
  const confirmMs = options.confirmMs ?? DEFAULT_STANDING_EXIT_CONFIRM_MS;
  const quietMs = options.quietMs ?? DEFAULT_STANDING_EXIT_QUIET_MS;
  const read = () => store.uow.read((tx) => loadState(tx, project));
  const initial = read();
  const now = () => Date.parse(clock.now());
  // C-1115: a session that just called Card MCP is alive; do not probe it.
  const quiet = (state: CommandState, a: Assignment) => {
    if (!standingRecoveryNeedsExitProof(state, a)) return true;
    const last = Math.max(
      ...[
        a.last_mcp_activity_at,
        ...state.runs
          .filter((r) => r.assignment_id === a.id)
          .map((r) => r.started_at),
      ]
        .map((t) => (t ? Date.parse(t) : Number.NaN))
        .filter(Number.isFinite),
    );
    return !Number.isFinite(last) || now() - last >= quietMs;
  };
  const candidates = initial.assignments.filter(
    (a) =>
      pmRecoveryEligible(initial, a, true) &&
      mayRecover(initial, a) &&
      quiet(initial, a),
  );
  for (const v of [...sightings.keys()])
    if (
      v.startsWith(`${project}/`) &&
      !candidates.some((a) => `${project}/${a.id}` === v)
    )
      sightings.delete(v);
  for (const candidate of candidates)
    await recoverOne(candidate.id, {
      store,
      project,
      runtime,
      clock,
      mayRecover,
      loadState,
      read,
      sightings,
      confirmMs,
      now,
    });
}

async function recoverOne(
  id: Assignment["id"],
  c: {
    store: Store;
    project: ProjectId;
    runtime: Runtime;
    clock: Clock;
    mayRecover: (state: CommandState, assignment: Assignment) => boolean;
    loadState: StateLoader;
    read: () => CommandState;
    sightings: StandingExitSightings;
    confirmMs: number;
    now: () => number;
  },
) {
  const { store, project, runtime, clock, mayRecover, loadState } = c;
  const unlock = await tryHostOpsLock(store, project, id, "launch");
  if (!unlock) return;
  try {
    const state = c.read();
    const a = state.assignments.find((v) => v.id === id);
    if (
      !a ||
      !pmRecoveryEligible(state, a, true) ||
      !mayRecover(state, a) ||
      unfinishedBellAttempts(store.database, project).some(
        (t) => t.assignment_id === a.id,
      )
    )
      return;
    const proof = standingRecoveryNeedsExitProof(state, a);
    const observed = a.runtime_ref
      ? await runtime.status(a.runtime_ref).catch(() => undefined)
      : undefined;
    const exited =
      !a.runtime_ref ||
      (observed?.ok
        ? observed.value.process === "exited"
        : observed?.error.code === "runtime_not_found");
    const slot = `${project}/${a.id}`;
    if (!exited) {
      c.sightings.delete(slot);
      return;
    }
    if (proof) {
      // C-1115: hc must show this exact terminal gone twice, apart, while
      // the same Runs still count as executing; one look is not enough.
      const key = JSON.stringify([a.runtime_ref, executingRuns(state, a)]);
      const seen = c.sightings.get(slot);
      if (seen?.key !== key) {
        c.sightings.set(slot, { key, at: c.now() });
        return;
      }
      if (c.now() - seen.at < c.confirmMs) return;
    }
    c.sightings.delete(slot);
    store.uow.run((tx) => {
      if (
        unfinishedBellAttempts(store.database, project).some(
          (t) => t.assignment_id === a.id,
        )
      )
        return;
      const current = loadState(tx, project);
      const owner = current.assignments.find((v) => v.id === a.id);
      if (!owner || !mayRecover(current, owner)) return;
      const effect = unwrap(
        recoverStandingPm(
          current,
          { kind: "system", project_id: project },
          {
            assignment: a,
            runs: state.runs.filter((r) => r.assignment_id === a.id),
            held_run_ids: state.runs
              .filter((r) => heldStandingRun(a, r, state))
              .map((r) => r.id),
            exited: true,
            ...(proof ? { terminal_gone: true } : {}),
          },
          { clock, ids: tx.ids },
        ),
      );
      persistEffect(tx, project, effect);
      if (effect.data) revokeStoppedRunTokens(tx, project, a.id);
    });
  } finally {
    await unlock();
  }
}
