import { expect, test } from "vitest";
import type { Assignment, Run, RuntimeRef } from "../entities.js";
import { hostOpsPending, pendingHostOpsActions } from "../host-ops.js";
import type { CommandState } from "./core.js";
import { finishHostOpsAction } from "./host-ops-actions.js";
import { apply, fixture, human, id, ports, value } from "./test-fixtures.js";
import {
  beginUnresponsiveStandingRestart,
  openUnresponsiveStandingRestarts,
  planUnresponsiveStandingRestart,
  recordUnresponsiveStandingFailure,
  UNRESPONSIVE_STANDING_EVENTS,
  withdrawUnresponsiveStandingRestart,
} from "./unresponsive-standing.js";

// C-1064 (FEY-H-9): PM Ops' Run R-204 stayed "running" after its session
// went silent at the empty prompt; nothing could stop a running Run, so only
// a human `pm restart` recovered it.

const system = { kind: "system", project_id: human.project_id } as const;
const snapshot = { model: "fixture", agent_cli_version: "fixture" };
const t0 = Date.parse("2026-12-20T06:48:55.000Z");
const at = (ms: number) => new Date(t0 + ms).toISOString();
const MIN = 60_000;
const THRESHOLD = 15 * MIN;
const ref: RuntimeRef = {
  machine_id: "local",
  runtime_machine: "local",
  terminal_ref: "t678",
  agent_name: "pm",
};

function setup(over: Partial<Assignment> = {}, run: Partial<Run> = {}) {
  let time = 0;
  const io = { ...ports(), clock: { now: () => at(time) } };
  const s = fixture();
  const pm = s.assignments.find((a) => a.scope === "standing") as Assignment;
  const owner = {
    ...pm,
    standing_mode: "ops",
    runtime_state: "running",
    runtime_ref: ref,
    last_mcp_activity_at: at(0),
    ...over,
  } as Assignment;
  const stuck: Run = {
    id: id("run", 204),
    assignment_id: owner.id,
    trigger_event_id: (s.runs[0] as Run).trigger_event_id,
    kind: "followup",
    status: "running",
    role_version: 1,
    model: "fixture",
    agent_cli_version: "fixture",
    outcome: null,
    summary: "",
    started_at: at(-45 * MIN),
    ...run,
  };
  let state: CommandState = {
    ...s,
    assignments: s.assignments.map((a) => (a.id === owner.id ? owner : a)),
    runs: [...s.runs, stuck],
  };
  return {
    io,
    owner,
    stuck,
    get state() {
      return state;
    },
    set state(v) {
      state = v;
    },
    set time(v: number) {
      time = v;
    },
    plan() {
      return planUnresponsiveStandingRestart(
        state,
        state.assignments.find((a) => a.id === owner.id) as Assignment,
        at(time),
        THRESHOLD,
      );
    },
    begin() {
      const effect = value(
        beginUnresponsiveStandingRestart(
          state,
          system,
          {
            assignment_id: owner.id,
            run_id: stuck.id,
            threshold_ms: THRESHOLD,
            snapshot,
            observation: "alive/done",
          },
          io,
        ),
      );
      state = apply(state, effect);
      return effect.data;
    },
  };
}

test("FEY-H-9: a running PM Ops Run silent past the threshold plans one restart", () => {
  const f = setup();
  f.time = THRESHOLD - 1;
  expect(f.plan()).toBeUndefined();
  f.time = THRESHOLD;
  expect(f.plan()).toEqual({
    assignment_id: f.owner.id,
    run_id: f.stuck.id,
    quiet_since: at(0),
    quiet_ms: THRESHOLD,
    card_id: null,
  });
  const { event, action_id } = f.begin();
  expect(event).toMatchObject({
    type: UNRESPONSIVE_STANDING_EVENTS.restart,
    actor: system,
    payload: {
      assignment_id: f.owner.id,
      run_id: f.stuck.id,
      action_id,
      observation: "alive/done",
    },
  });
  expect(pendingHostOpsActions(f.state.events)).toMatchObject([
    {
      action_id,
      tool: "host_ops_restart_standing_pm",
      assignment_id: f.owner.id,
      run_id: f.stuck.id,
      runtime_ref: ref,
      standing_pm_stall: true,
    },
  ]);
  // One executor: the pending action fences any further attempt.
  expect(f.plan()).toBeUndefined();
});

test("the restart keeps the Assignment, its decisions, human actions and cursors; the stuck Run is cancelled", () => {
  const f = setup();
  f.state = {
    ...f.state,
    cursors: [
      {
        assignment_id: f.owner.id,
        card_id: id("card", 1),
        acked_seq: 7,
      } as CommandState["cursors"][number],
    ],
  };
  f.time = THRESHOLD;
  const before = f.state;
  const { action_id } = f.begin();
  // The host proved the old terminal exited; the settlement swaps the session.
  const done = value(
    finishHostOpsAction(f.state, system, action_id as never, f.io),
  );
  f.state = apply(f.state, done);
  const owner = f.state.assignments.find((a) => a.id === f.owner.id);
  expect(owner).toMatchObject({
    id: f.owner.id,
    status: "active",
    runtime_ref: null,
  });
  expect(f.state.runs.find((r) => r.id === f.stuck.id)?.status).toBe(
    "cancelled",
  );
  const successor = f.state.runs.filter(
    (r) => r.assignment_id === f.owner.id && r.status === "queued",
  );
  expect(successor).toHaveLength(1);
  expect(f.state.cursors).toEqual(before.cursors);
  expect(f.state.decisions).toEqual(before.decisions);
  expect(f.state.human_actions).toEqual(before.human_actions);
  expect(openUnresponsiveStandingRestarts(f.state)).toEqual([]);
});

test.each<[string, Partial<Assignment>, Partial<Run>]>([
  ["recent Card MCP request", { last_mcp_activity_at: at(10 * MIN) }, {}],
  ["Run started recently", {}, { started_at: at(10 * MIN) }],
  ["external session", { external: true }, {}],
  ["remote machine", { machine_id: "mac-mini" } as Partial<Assignment>, {}],
  ["runtime unknown", { runtime_state: "unknown" }, {}],
  ["no terminal", { runtime_ref: null }, {}],
  ["Run not running", {}, { status: "acked" }],
  [
    "stop fence",
    {},
    {
      inactivity_stop: {
        attempt_id: "x",
        runtime_ref: ref,
        stopping: false,
        lease_until: at(0),
      },
    } as Partial<Run>,
  ],
])("no restart: %s", (_label, over, run) => {
  const f = setup(over, run);
  f.time = THRESHOLD + 5 * MIN;
  expect(f.plan()).toBeUndefined();
});

test("work-item Assignments and a second executing Run are never planned", () => {
  const f = setup();
  f.time = THRESHOLD;
  const coder = f.state.assignments.find((a) => a.scope === "work_item");
  expect(
    planUnresponsiveStandingRestart(
      f.state,
      coder as Assignment,
      at(THRESHOLD),
      THRESHOLD,
    ),
  ).toBeUndefined();
  f.state = {
    ...f.state,
    runs: [
      ...f.state.runs,
      { ...f.stuck, id: id("run", 205), status: "dispatched" },
    ],
  };
  expect(f.plan()).toBeUndefined();
});

test("only the system begins it, and only for the planned Run", () => {
  const f = setup();
  f.time = THRESHOLD;
  const params = {
    assignment_id: f.owner.id,
    run_id: f.stuck.id,
    threshold_ms: THRESHOLD,
    snapshot,
    observation: "alive/done",
  };
  expect(
    beginUnresponsiveStandingRestart(f.state, human, params, f.io),
  ).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
  expect(
    beginUnresponsiveStandingRestart(
      f.state,
      system,
      { ...params, run_id: id("run", 999) },
      f.io,
    ),
  ).toMatchObject({ ok: false, error: { code: "stale_target" } });
});

test("a failure closes the pending intent and opens one human action with the reason", () => {
  const f = setup();
  f.time = THRESHOLD;
  const { event, action_id } = f.begin();
  const failed = value(
    recordUnresponsiveStandingFailure(
      f.state,
      system,
      { request_id: event.id, reason: "standing_exit_unconfirmed" },
      f.io,
    ),
  );
  f.state = apply(f.state, failed);
  expect(pendingHostOpsActions(f.state.events)).toEqual([]);
  expect(hostOpsPending(f.state.events, f.owner.id)).toBe(false);
  const [item] = f.state.human_actions;
  expect(f.state.human_actions).toHaveLength(1);
  expect(item).toMatchObject({
    status: "open",
    triage: "human",
    requested_by: "system",
  });
  expect(item?.instructions).toContain("standing_exit_unconfirmed");
  expect(item?.instructions).toContain("cardigan pm restart --ops");
  expect(failed.data).toMatchObject({
    type: UNRESPONSIVE_STANDING_EVENTS.settled,
    payload: {
      request_id: event.id,
      action_id,
      result: "failed",
      reason: "standing_exit_unconfirmed",
      human_action_id: item?.id,
    },
  });
  expect(openUnresponsiveStandingRestarts(f.state)).toEqual([]);
  // Settled once; and the same Run is never restarted automatically again.
  expect(
    recordUnresponsiveStandingFailure(
      f.state,
      system,
      { request_id: event.id, reason: "again" },
      f.io,
    ).ok,
  ).toBe(false);
  expect(f.plan()).toBeUndefined();
});

test("a session that calls Card MCP again has its pending restart withdrawn, nothing for the human", () => {
  const f = setup();
  f.time = THRESHOLD;
  const { event } = f.begin();
  const withdrawn = value(
    withdrawUnresponsiveStandingRestart(
      f.state,
      system,
      { request_id: event.id },
      f.io,
    ),
  );
  f.state = apply(f.state, withdrawn);
  expect(withdrawn.data.payload).toMatchObject({
    result: "withdrawn",
    reason: "session_active",
  });
  expect(hostOpsPending(f.state.events, f.owner.id)).toBe(false);
  expect(f.state.human_actions).toEqual([]);
  expect(f.state.runs.find((r) => r.id === f.stuck.id)?.status).toBe("running");
});
