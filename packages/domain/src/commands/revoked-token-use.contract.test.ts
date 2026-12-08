import { expect, test } from "vitest";
import type { Assignment, Run, RuntimeRef } from "../entities.js";
import { hostOpsPending } from "../host-ops.js";
import type { CommandState } from "./core.js";
import {
  openRevokedTokenUses,
  planRevokedTokenUse,
  REVOKED_TOKEN_USE_EVENTS,
  REVOKED_TOKEN_USE_EXPIRY_MS,
  type RevokedTokenUse,
  recordRevokedTokenUse,
  settleRevokedTokenUse,
} from "./revoked-token-use.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  ports,
  value,
} from "./test-fixtures.js";

// C-923: a standing session's revoked Token keeps calling Card MCP. The
// system records it once per Token, then ends the old terminal it can name
// or restarts the standing PM whose own session is the one being refused.

const system = { kind: "system", project_id: human.project_id } as const;
const snapshot = { model: "fixture", agent_cli_version: "fixture" };
const t0 = Date.parse("2026-12-08T09:20:00.000Z");
const at = (ms: number) => new Date(t0 + ms).toISOString();
const MIN = 60_000;
const ref = (terminal_ref: string): RuntimeRef => ({
  machine_id: "local",
  runtime_machine: "local",
  terminal_ref,
  agent_name: "pm",
});

function setup(over: Partial<Assignment> = {}) {
  let time = 0;
  const io = { ...ports(), clock: { now: () => at(time) } };
  const s = fixture();
  const pm = s.assignments.find((a) => a.scope === "standing") as Assignment;
  const owner = {
    ...pm,
    standing_mode: "ops",
    runtime_state: "idle",
    runtime_ref: ref("pm-ops-new"),
    mcp_session_token_id: "tok_new",
    ...over,
  } as Assignment;
  const ended: Run = {
    id: id("run", 50),
    assignment_id: owner.id,
    trigger_event_id: (s.runs[0] as Run).trigger_event_id,
    kind: "followup",
    status: "completed",
    role_version: 1,
    model: "fixture",
    agent_cli_version: "fixture",
    outcome: "completed",
    summary: "done",
    started_at: at(-30 * MIN),
    finished_at: at(-20 * MIN),
  };
  let state: CommandState = {
    ...s,
    assignments: s.assignments.map((a) => (a.id === owner.id ? owner : a)),
    runs: [...s.runs, ended],
  };
  const use: RevokedTokenUse = {
    assignment_id: owner.id,
    token_id: "tok_old",
    revoked_at: at(-10 * MIN),
    requests: 3,
    first_at: at(-5 * MIN),
    last_at: at(-MIN),
  };
  return {
    io,
    owner,
    ended,
    use,
    get state() {
      return state;
    },
    set state(v) {
      state = v;
    },
    set time(v: number) {
      time = v;
    },
    record(u: RevokedTokenUse = use) {
      const effect = value(recordRevokedTokenUse(state, system, u, io));
      state = apply(state, effect);
      return effect.data;
    },
    plan() {
      const open = openRevokedTokenUses(state);
      expect(open).toHaveLength(1);
      return planRevokedTokenUse(state, open[0]!, at(time));
    },
    settle(
      p: Omit<Parameters<typeof settleRevokedTokenUse>[2], "detection_id">,
    ) {
      const detection = openRevokedTokenUses(state)[0]!;
      return settleRevokedTokenUse(
        state,
        system,
        { detection_id: detection.id, ...p },
        io,
      );
    },
  };
}

test("only the system records a standing Assignment's revoked Token, once per Token", () => {
  const f = setup();
  expect(recordRevokedTokenUse(f.state, human, f.use, f.io).ok).toBe(false);
  expect(recordRevokedTokenUse(f.state, actor(4, "pm"), f.use, f.io).ok).toBe(
    false,
  );
  // A work-item Assignment is not a standing session.
  expect(
    recordRevokedTokenUse(
      f.state,
      system,
      { ...f.use, assignment_id: id("assignment", 1) },
      f.io,
    ).ok,
  ).toBe(false);
  expect(
    recordRevokedTokenUse(f.state, system, { ...f.use, requests: 0 }, f.io).ok,
  ).toBe(false);
  const event = f.record();
  expect(event).toMatchObject({
    type: REVOKED_TOKEN_USE_EVENTS.detected,
    actor: system,
    payload: {
      assignment_id: f.owner.id,
      token_id: "tok_old",
      revoked_at: f.use.revoked_at,
      requests: 3,
    },
  });
  expect(event.card_id).toBeUndefined();
  expect((event.payload as { notice: string }).notice).toContain("tok_old");
  // The same Token is never recorded (or handled) twice.
  const again = recordRevokedTokenUse(
    f.state,
    system,
    { ...f.use, requests: 9 },
    f.io,
  );
  expect(again.ok).toBe(false);
  if (!again.ok) expect(again.error.code).toBe("stale_target");
});

test("an old terminal named by its launch record is ended, never the current one", () => {
  const f = setup();
  const old = ref("pm-ops-old");
  f.state = {
    ...f.state,
    runs: f.state.runs.map((r) =>
      r.id === f.ended.id
        ? ({
            ...r,
            launch_publication: {
              phase: "exited",
              token_id: "tok_old",
              runtime_ref: old,
            },
          } as unknown as Run)
        : r,
    ),
  };
  f.record();
  expect(f.plan()).toEqual({
    action: "release_old_terminal",
    run_id: f.ended.id,
    runtime_ref: old,
  });
  // The host must report the release outcome.
  expect(f.settle({}).ok).toBe(false);
  const handled = value(f.settle({ released: true }));
  f.state = apply(f.state, handled);
  expect(handled.data).toMatchObject({
    type: REVOKED_TOKEN_USE_EVENTS.handled,
    payload: {
      action: "release_old_terminal",
      run_id: f.ended.id,
      released: true,
      token_id: "tok_old",
    },
  });
  expect(openRevokedTokenUses(f.state)).toEqual([]);
  expect(hostOpsPending(f.state.events, f.owner.id)).toBe(false);
});

test("a terminal another live Assignment is bound to is never released", () => {
  const f = setup();
  const shared = ref("pm-ops-shared");
  f.state = {
    ...f.state,
    assignments: f.state.assignments.map((a) =>
      a.id === id("assignment", 1) ? { ...a, runtime_ref: shared } : a,
    ),
    runs: f.state.runs.map((r) =>
      r.id === f.ended.id
        ? ({
            ...r,
            launch_publication: {
              phase: "exited",
              token_id: "tok_old",
              runtime_ref: shared,
            },
          } as unknown as Run)
        : r,
    ),
  };
  f.record();
  // The current session made no Card call since the refusals began.
  expect(f.plan()).toEqual({ action: "restart_session" });
});

test("the current session being refused is restarted like pm restart", () => {
  const f = setup({ last_mcp_activity_at: at(-15 * MIN) });
  f.record();
  expect(f.plan()).toEqual({ action: "restart_session" });
  expect(f.settle({}).ok).toBe(false);
  const effect = value(f.settle({ snapshot }));
  f.state = apply(f.state, effect);
  expect(hostOpsPending(f.state.events, f.owner.id)).toBe(true);
  const taken = f.state.events.find((e) => e.type === "host_ops_action_taken");
  expect(taken?.payload).toMatchObject({
    tool: "host_ops_restart_standing_pm",
    assignment_id: f.owner.id,
    standing_pm_stall: true,
  });
  expect(effect.data.payload).toMatchObject({
    action: "restart_session",
    action_id: taken?.id,
  });
  // Settled once: a second settlement of the same detection is refused.
  expect(
    settleRevokedTokenUse(
      f.state,
      system,
      {
        detection_id: (effect.data.payload as { detection_id: string })
          .detection_id as never,
        snapshot,
      },
      f.io,
    ).ok,
  ).toBe(false);
});

test("a session working on its own Token is left alone; the sender is reported", () => {
  const f = setup({ last_mcp_activity_at: at(-2 * MIN) });
  f.record();
  expect(f.plan()).toEqual({ action: "none", reason: "process_unknown" });
  const effect = value(f.settle({}));
  expect(effect.data.payload).toMatchObject({
    action: "none",
    reason: "process_unknown",
  });
  expect(f.state.events.some((e) => e.type === "host_ops_action_taken")).toBe(
    false,
  );
});

test("a stuck session the host cannot restart is reported, not restarted", () => {
  const f = setup({ machine_id: "mac-mini" } as Partial<Assignment>);
  f.record();
  expect(f.plan()).toEqual({ action: "none", reason: "restart_unsupported" });
});

test("busy sessions wait; an Assignment that left is settled as inactive", () => {
  const f = setup();
  f.record();
  f.state = {
    ...f.state,
    runs: [
      ...f.state.runs,
      { ...f.ended, id: id("run", 51), status: "dispatched" } as Run,
    ],
  };
  expect(f.plan()).toBeUndefined();
  expect(f.settle({ snapshot }).ok).toBe(false);
  f.time = REVOKED_TOKEN_USE_EXPIRY_MS;
  expect(f.plan()).toEqual({ action: "none", reason: "expired" });

  const g = setup();
  g.record();
  g.state = {
    ...g.state,
    assignments: g.state.assignments.map((a) =>
      a.id === g.owner.id ? { ...a, status: "released" } : a,
    ),
  };
  expect(g.plan()).toEqual({ action: "none", reason: "assignment_inactive" });
});
