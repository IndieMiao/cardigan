import { expect, test, vi } from "vitest";
import type { AssignmentId, EventId, MemberId } from "../ids.js";
import {
  DEFAULT_SLOW_PATROL_INTERVAL_MINUTES,
  effectiveRunMode,
  expireRunMode,
  hostOpsPatrolIntervalMs,
  type RunModeSetting,
  runModeExpired,
  setRunMode,
} from "./run-mode.js";

const NOW = "2026-12-07T00:00:00.000Z";
const context = (current?: RunModeSetting, now = NOW) => ({
  current,
  member_id: "M-1" as MemberId,
  clock: { now: () => now },
  ids: {
    nextEventId: vi.fn(() => "event-1" as EventId),
    nextEventSequence: vi.fn(() => 9),
  },
});
const human = { kind: "human" } as const;
const rest: RunModeSetting = {
  mode: "rest",
  until: "2026-12-07T08:00:00.000Z",
  patrol_interval_minutes: null,
  updated_at: NOW,
  updated_by: "M-1" as MemberId,
};

test("only a person switches the run mode; rejections write no audit", () => {
  for (const actor of [
    { kind: "system", project_id: "cardigan" },
    {
      kind: "assignment",
      project_id: "cardigan",
      assignment_id: "A-1" as AssignmentId,
      role_id: "pm",
      role_version: 1,
      allowed_tools: [],
      capabilities: [],
    },
  ] as const) {
    const ports = context();
    expect(setRunMode(actor, { mode: "rest" }, ports)).toMatchObject({
      ok: false,
      error: { code: "forbidden_tool" },
    });
    expect(ports.ids.nextEventId).not.toHaveBeenCalled();
  }
});

test.each([
  { mode: "sleep" },
  { mode: "normal", until: "2026-12-07T08:00:00.000Z" },
  { mode: "rest", until: NOW },
  { mode: "rest", until: "2026-12-06T23:59:59.000Z" },
  { mode: "rest", until: "tomorrow" },
  { mode: "rest", until: "2026-12-07T16:00:00+08:00" },
  { mode: "rest", patrol_interval_minutes: 60 },
  { mode: "normal", patrol_interval_minutes: 60 },
  { mode: "slow", patrol_interval_minutes: 29 },
  { mode: "slow", patrol_interval_minutes: 24 * 60 + 1 },
  { mode: "slow", patrol_interval_minutes: 90.5 },
  { mode: "slow", patrol_interval_minutes: Number.NaN },
])("invalid input %j is refused without audit", (input) => {
  const ports = context();
  expect(setRunMode(human, input, ports)).toMatchObject({
    ok: false,
    error: { code: "validation_failed" },
  });
  expect(ports.ids.nextEventId).not.toHaveBeenCalled();
});

test("slow defaults to a 3-hour patrol and accepts 30 minutes to 24 hours", () => {
  const slow = setRunMode(human, { mode: "slow" }, context());
  expect(slow).toMatchObject({
    ok: true,
    value: {
      setting: { mode: "slow", until: null, patrol_interval_minutes: 180 },
    },
  });
  expect(DEFAULT_SLOW_PATROL_INTERVAL_MINUTES).toBe(180);
  for (const minutes of [30, 24 * 60])
    expect(
      setRunMode(
        human,
        { mode: "slow", patrol_interval_minutes: minutes },
        context(),
      ),
    ).toMatchObject({
      ok: true,
      value: { setting: { patrol_interval_minutes: minutes } },
    });
});

test("each switch records who, from, to, restore time and patrol interval", () => {
  const result = setRunMode(
    human,
    {
      mode: "slow",
      until: "2026-12-07T08:00:00.000Z",
      patrol_interval_minutes: 60,
    },
    context(rest),
  );
  expect(result).toEqual({
    ok: true,
    value: {
      setting: {
        mode: "slow",
        until: "2026-12-07T08:00:00.000Z",
        patrol_interval_minutes: 60,
        updated_at: NOW,
        updated_by: "M-1",
      },
      event: {
        id: "event-1",
        seq: 9,
        type: "run_mode_changed",
        actor: { kind: "human", member_id: "M-1" },
        created_at: NOW,
        payload: {
          member_id: "M-1",
          from: "rest",
          to: "slow",
          until: "2026-12-07T08:00:00.000Z",
          patrol_interval_minutes: 60,
          reason: "manual",
        },
      },
    },
  });
});

test("an expired mode reads as normal and is restored once with a system event", () => {
  expect(effectiveRunMode(undefined, NOW).mode).toBe("normal");
  expect(effectiveRunMode(rest, "2026-12-07T07:59:59.999Z")).toEqual({
    mode: "rest",
    until: rest.until,
    patrol_interval_minutes: null,
  });
  expect(effectiveRunMode(rest, rest.until as string).mode).toBe("normal");
  expect(runModeExpired(rest, "2026-12-07T07:59:59.999Z")).toBe(false);
  expect(runModeExpired(rest, rest.until as string)).toBe(true);
  expect(
    runModeExpired({ ...rest, until: null }, "2030-01-01T00:00:00.000Z"),
  ).toBe(false);
  // Switching after expiry records the effective mode as the origin.
  expect(
    setRunMode(
      human,
      { mode: "slow" },
      context(rest, "2026-12-07T09:00:00.000Z"),
    ),
  ).toMatchObject({
    ok: true,
    value: { event: { payload: { from: "normal" } } },
  });

  expect(
    expireRunMode(rest, context(rest, "2026-12-07T07:59:59.999Z")),
  ).toBeUndefined();
  expect(expireRunMode(undefined, context())).toBeUndefined();
  expect(
    expireRunMode(
      { ...rest, until: null },
      context(rest, "2027-01-01T00:00:00.000Z"),
    ),
  ).toBeUndefined();
  const effect = expireRunMode(rest, context(rest, "2026-12-07T08:00:01.000Z"));
  expect(effect).toEqual({
    setting: {
      mode: "normal",
      until: null,
      patrol_interval_minutes: null,
      updated_at: "2026-12-07T08:00:01.000Z",
      updated_by: null,
    },
    event: {
      id: "event-1",
      seq: 9,
      type: "run_mode_changed",
      actor: { kind: "system" },
      created_at: "2026-12-07T08:00:01.000Z",
      payload: {
        member_id: null,
        from: "rest",
        to: "normal",
        until: rest.until,
        patrol_interval_minutes: null,
        reason: "expired",
      },
    },
  });
  // Restored settings are never due again.
  expect(
    expireRunMode(
      effect?.setting,
      context(undefined, "2027-01-01T00:00:00.000Z"),
    ),
  ).toBeUndefined();
});

test("patrol interval follows the mode: normal keeps the host value, rest pauses", () => {
  const normalMs = 30 * 60_000;
  expect(
    hostOpsPatrolIntervalMs(effectiveRunMode(undefined, NOW), normalMs),
  ).toBe(normalMs);
  expect(
    hostOpsPatrolIntervalMs(
      { mode: "slow", until: null, patrol_interval_minutes: 45 },
      normalMs,
    ),
  ).toBe(45 * 60_000);
  expect(
    hostOpsPatrolIntervalMs(
      { mode: "slow", until: null, patrol_interval_minutes: null },
      normalMs,
    ),
  ).toBe(180 * 60_000);
  expect(
    hostOpsPatrolIntervalMs(effectiveRunMode(rest, NOW), normalMs),
  ).toBeNull();
});
