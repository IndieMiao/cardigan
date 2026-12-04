import type { CommandState } from "./commands/core.js";
import type { Assignment, Run } from "./entities.js";
import { eventsOfTypes } from "./event-index.js";
import {
  associatedHarnessActivity,
  type HarnessActivity,
} from "./harness-activity.js";
import { lastRunActivity } from "./run-activity.js";
import { runsOf } from "./run-index.js";

/**
 * C-887: a host operator may restart or cancel the Run of a live session the
 * runtime observation cannot classify (the diagnosis stays `unknown`) once
 * the Run has been silent at least this long. Bounded; a host setting may
 * choose another value within the bounds.
 */
export const DEFAULT_SILENT_RELEASE_AFTER_MS = 30 * 60_000;
export const SILENT_RELEASE_MIN_MS = 10 * 60_000;
export const SILENT_RELEASE_MAX_MS = 24 * 60 * 60_000;
const silentRunStatuses = ["dispatched", "acked", "running", "unknown"];

/**
 * C-887: when the current Run of this session last showed any sign of life:
 * its start, heartbeat, the Assignment's MCP calls and, from the host, any
 * record of this Run's own harness transcript (progress or error, and the
 * file's last write). Unattributable samples are ignored; they never delay
 * or advance anything else.
 */
export function silentRunSince(
  state: CommandState,
  a: Assignment,
  run: Run,
  now: string,
  samples: readonly (HarnessActivity | undefined)[] = [],
) {
  return Math.max(
    lastRunActivity(run, a),
    ...samples.flatMap((sample) => {
      const own =
        sample?.run_id === run.id &&
        associatedHarnessActivity(state, a, now, sample);
      return own
        ? [own.updated_at, own.written_at].flatMap((at) =>
            at && Number.isFinite(Date.parse(at)) ? [Date.parse(at)] : [],
          )
        : [];
    }),
  );
}

/**
 * C-887: the unfinished Run of this live managed session the watchdog
 * already reported inactive (`run_inactive` or `run_dispatch_stalled`) and
 * that stayed silent for `afterMs`. Undefined when any of that is missing or
 * the bound is invalid. This is never an exit proof: whoever releases the
 * session still has to close it and prove it exited before settling.
 */
export function silentRun(
  state: CommandState,
  a: Assignment,
  now: string,
  afterMs: number,
  samples: readonly (HarnessActivity | undefined)[] = [],
): { readonly run: Run; readonly silent_ms: number } | undefined {
  if (
    !Number.isSafeInteger(afterMs) ||
    afterMs < SILENT_RELEASE_MIN_MS ||
    afterMs > SILENT_RELEASE_MAX_MS ||
    a.scope !== "work_item" ||
    a.external ||
    a.status !== "active" ||
    !a.runtime_ref
  )
    return;
  const run = runsOf(state.runs, a.id).at(-1);
  if (
    !run ||
    !silentRunStatuses.includes(run.status) ||
    run.dispatch_stop ||
    run.inactivity_stop ||
    !eventsOfTypes(state.events, ["run_inactive", "run_dispatch_stalled"]).some(
      (e) => (e.payload as { run_id?: unknown }).run_id === run.id,
    )
  )
    return;
  const silent = Date.parse(now) - silentRunSince(state, a, run, now, samples);
  return Number.isFinite(silent) && silent >= afterMs
    ? { run, silent_ms: silent }
    : undefined;
}
