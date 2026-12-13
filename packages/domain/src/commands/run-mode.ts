import type { Clock } from "../clock.js";
import type { Result } from "../errors.js";
import {
  type GlobalActor,
  type GlobalEvent,
  type GlobalIdAllocator,
  globalAdminError,
} from "../global.js";
import type { MemberId } from "../ids.js";
import { attempt, ensure } from "./core.js";

/**
 * C-896: the global run mode. `slow` stretches the host-ops patrol, `rest`
 * starts no new Run and pauses the patrol. Merge checks, auto merge, auto
 * deploy, event recording and external escalation notices are unaffected.
 */
export const RUN_MODES = ["normal", "slow", "rest"] as const;
export type RunMode = (typeof RUN_MODES)[number];

export const DEFAULT_SLOW_PATROL_INTERVAL_MINUTES = 180;
export const MIN_SLOW_PATROL_INTERVAL_MINUTES = 30;
export const MAX_SLOW_PATROL_INTERVAL_MINUTES = 24 * 60;
export const RUN_MODE_CHANGED_EVENT = "run_mode_changed";

export interface RunModeSetting {
  readonly mode: RunMode;
  /** When set, the mode returns to `normal` at this instant. */
  readonly until: string | null;
  /** The slow-mode host-ops patrol interval; null outside `slow`. */
  readonly patrol_interval_minutes: number | null;
  readonly updated_at: string;
  /** null when the system restored `normal` at `until`. */
  readonly updated_by: MemberId | null;
}

export interface RunModeEffect {
  readonly setting: RunModeSetting;
  readonly event: GlobalEvent;
}

/** What callers act on: an expired `until` already reads as `normal`. */
export interface EffectiveRunMode {
  readonly mode: RunMode;
  readonly until: string | null;
  readonly patrol_interval_minutes: number | null;
}

export const NORMAL_RUN_MODE: EffectiveRunMode = {
  mode: "normal",
  until: null,
  patrol_interval_minutes: null,
};

export function isRunMode(value: unknown): value is RunMode {
  return (RUN_MODES as readonly unknown[]).includes(value);
}

function due(until: string | null, now: string): boolean {
  return until !== null && Date.parse(until) <= Date.parse(now);
}

/** True when `expireRunMode` would restore normal at `now`. */
export function runModeExpired(
  setting: RunModeSetting | undefined,
  now: string,
): boolean {
  return !!setting && setting.mode !== "normal" && due(setting.until, now);
}

export function effectiveRunMode(
  setting: RunModeSetting | undefined,
  now: string,
): EffectiveRunMode {
  if (!setting || setting.mode === "normal" || due(setting.until, now))
    return NORMAL_RUN_MODE;
  return {
    mode: setting.mode,
    until: setting.until,
    patrol_interval_minutes: setting.patrol_interval_minutes,
  };
}

/**
 * The host-ops patrol interval under `mode`: `normalMs` in normal mode, the
 * configured interval in slow mode, null (paused) in rest mode.
 */
export function hostOpsPatrolIntervalMs(
  mode: EffectiveRunMode,
  normalMs: number,
): number | null {
  if (mode.mode === "rest") return null;
  if (mode.mode === "slow")
    return (
      (mode.patrol_interval_minutes ?? DEFAULT_SLOW_PATROL_INTERVAL_MINUTES) *
      60_000
    );
  return normalMs;
}

function changed(
  ids: Pick<GlobalIdAllocator, "nextEventId" | "nextEventSequence">,
  actor: "human" | "system",
  from: RunMode,
  setting: RunModeSetting,
  reason: "manual" | "expired",
  until: string | null,
): GlobalEvent {
  return {
    id: ids.nextEventId(),
    seq: ids.nextEventSequence(),
    type: RUN_MODE_CHANGED_EVENT,
    // C-987: a person's switch names the member (the setting's updated_by).
    actor:
      actor === "human" && setting.updated_by
        ? { kind: "human", member_id: setting.updated_by as MemberId }
        : { kind: actor },
    created_at: setting.updated_at,
    payload: {
      member_id: setting.updated_by,
      from,
      to: setting.mode,
      until,
      patrol_interval_minutes: setting.patrol_interval_minutes,
      reason,
    },
  };
}

/** Global host setting: no assignment role or tool grant can delegate this authority. */
export function setRunMode(
  actor: GlobalActor,
  input: {
    readonly mode: string;
    readonly until?: string | null | undefined;
    readonly patrol_interval_minutes?: number | undefined;
  },
  context: {
    readonly current: RunModeSetting | undefined;
    readonly member_id: MemberId;
    readonly clock: Clock;
    readonly ids: Pick<GlobalIdAllocator, "nextEventId" | "nextEventSequence">;
  },
): Result<RunModeEffect> {
  return attempt(() => {
    ensure(actor.kind === "human", "forbidden_tool", "只有人可以切换运行模式");
    // C-987: only the administrator switches the run mode.
    ensure(
      globalAdminError(actor) === undefined,
      "forbidden_tool",
      "只有管理员可以切换运行模式",
    );
    const mode = input.mode;
    ensure(
      isRunMode(mode),
      "validation_failed",
      "运行模式只能是 normal、slow 或 rest",
    );
    const now = context.clock.now();
    const until = input.until ?? null;
    if (until !== null) {
      ensure(
        mode !== "normal",
        "validation_failed",
        "normal 模式不能设恢复时间",
      );
      const at = Date.parse(until);
      ensure(
        Number.isFinite(at) && new Date(at).toISOString() === until,
        "validation_failed",
        "恢复时间必须是 ISO 8601 UTC 时间",
      );
      ensure(
        at > Date.parse(now),
        "validation_failed",
        "恢复时间必须晚于当前时间",
      );
    }
    const interval = input.patrol_interval_minutes;
    if (interval !== undefined) {
      ensure(
        mode === "slow",
        "validation_failed",
        "只有 slow 模式可以设巡检间隔",
      );
      ensure(
        Number.isSafeInteger(interval) &&
          interval >= MIN_SLOW_PATROL_INTERVAL_MINUTES &&
          interval <= MAX_SLOW_PATROL_INTERVAL_MINUTES,
        "validation_failed",
        `巡检间隔必须是 ${MIN_SLOW_PATROL_INTERVAL_MINUTES} 到 ${MAX_SLOW_PATROL_INTERVAL_MINUTES} 分钟之间的整数`,
      );
    }
    const setting: RunModeSetting = {
      mode,
      until,
      patrol_interval_minutes:
        mode === "slow"
          ? (interval ?? DEFAULT_SLOW_PATROL_INTERVAL_MINUTES)
          : null,
      updated_at: now,
      updated_by: context.member_id,
    };
    const from = effectiveRunMode(context.current, now).mode;
    return {
      setting,
      event: changed(context.ids, "human", from, setting, "manual", until),
    };
  });
}

/**
 * System restore at the recorded `until`; undefined when nothing is due.
 * The caller persists it in the same write transaction it read `current` in.
 */
export function expireRunMode(
  current: RunModeSetting | undefined,
  context: {
    readonly clock: Clock;
    readonly ids: Pick<GlobalIdAllocator, "nextEventId" | "nextEventSequence">;
  },
): RunModeEffect | undefined {
  const now = context.clock.now();
  if (!current || !runModeExpired(current, now)) return undefined;
  const setting: RunModeSetting = {
    mode: "normal",
    until: null,
    patrol_interval_minutes: null,
    updated_at: now,
    updated_by: null,
  };
  return {
    setting,
    event: changed(
      context.ids,
      "system",
      current.mode,
      setting,
      "expired",
      current.until,
    ),
  };
}
