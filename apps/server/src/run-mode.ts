import {
  type Clock,
  type EffectiveRunMode,
  effectiveRunMode,
  expireRunMode,
  hostOpsPatrolIntervalMs,
  runModeExpired,
} from "@cardigan/domain";
import { persistRunModeEffect, readRunMode, type Store } from "@cardigan/store";

/**
 * C-896: the run mode this tick acts on. A due `until` is restored to normal
 * (with its event) in a write transaction that re-reads the row; otherwise
 * this only reads.
 */
export function refreshRunMode(store: Store, clock: Clock): EffectiveRunMode {
  const current = store.uow.read(() => readRunMode(store.database));
  if (!runModeExpired(current, clock.now()))
    return effectiveRunMode(current, clock.now());
  return store.uow.run((tx) => {
    const latest = readRunMode(store.database);
    const effect = expireRunMode(latest, { clock, ids: tx.global_ids });
    if (effect) persistRunModeEffect(store.database, tx, effect);
    return effectiveRunMode(effect?.setting ?? latest, clock.now());
  });
}

/** C-896: the read-only view for Workbench and scripts (`GET /api/run-mode`). */
export function runModeView(
  store: Store,
  now: string,
  normalPatrolMs: number,
): {
  readonly mode: EffectiveRunMode["mode"];
  readonly until: string | null;
  /** null while rest pauses the host-ops patrol. */
  readonly patrol_interval_minutes: number | null;
  readonly updated_at: string | null;
  readonly updated_by: string | null;
} {
  const setting = store.uow.read(() => readRunMode(store.database));
  const mode = effectiveRunMode(setting, now);
  const patrol = hostOpsPatrolIntervalMs(mode, normalPatrolMs);
  return {
    mode: mode.mode,
    until: mode.until,
    patrol_interval_minutes: patrol === null ? null : patrol / 60_000,
    updated_at: setting?.updated_at ?? null,
    updated_by: setting?.updated_by ?? null,
  };
}
