import { expect, test } from "vitest";
import type { Assignment, Run, RuntimeRef } from "../entities.js";
import { hostOpsPending, pendingHostOpsActions } from "../host-ops.js";
import type { CommandState } from "./core.js";
import { apply, fixture, human, id, ports, value } from "./test-fixtures.js";
import {
  beginUnresponsiveStandingRestart,
  DEFAULT_UNRESPONSIVE_STANDING_RETRY,
  openUnresponsiveStandingHumanAction,
  openUnresponsiveStandingRestarts,
  planUnresponsiveStandingRestart,
  recordUnresponsiveStandingFailure,
  retryUnresponsiveStandingRestart,
  stalledUnresponsiveRetries,
  UNRESPONSIVE_STANDING_EVENTS,
  unresponsiveStandingAction,
  unresponsiveStandingCoverage,
} from "./unresponsive-standing.js";

// C-1081 (KES-H-20/H-21): kestrel PM Ops A-190 lost Card MCP; the one
// automatic restart was held by agent_busy (the session kept answering
// bells), failed at the exit deadline and went to a human; a later stall
// alert on the same Run made PM open a second item for it.

const system = { kind: "system", project_id: human.project_id } as const;
const snapshot = { model: "fixture", agent_cli_version: "fixture" };
const t0 = Date.parse("2026-12-22T16:52:00.000Z");
const at = (ms: number) => new Date(t0 + ms).toISOString();
const MIN = 60_000;
const THRESHOLD = 15 * MIN;
const RETRY = DEFAULT_UNRESPONSIVE_STANDING_RETRY;
const ref: RuntimeRef = {
  machine_id: "local",
  runtime_machine: "local",
  terminal_ref: "t6k2",
  agent_name: "pm",
};

function setup() {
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
  } as Assignment;
  const stuck: Run = {
    id: id("run", 1262),
    assignment_id: owner.id,
    trigger_event_id: (s.runs[0] as Run).trigger_event_id,
    kind: "followup",
    status: "running",
    role_version: 1,
    model: "fixture",
    agent_cli_version: "fixture",
    outcome: null,
    summary: "",
    started_at: at(-30 * MIN),
  };
  let state: CommandState = {
    ...s,
    assignments: s.assignments.map((a) => (a.id === owner.id ? owner : a)),
    runs: [...s.runs, stuck],
  };
  const f = {
    io,
    owner,
    stuck,
    get state() {
      return state;
    },
    set state(v) {
      state = v;
    },
    get time() {
      return time;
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
        RETRY,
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
            retry: RETRY,
            snapshot,
            observation: "alive/unknown; bound_idle_prompt",
          },
          io,
        ),
      );
      state = apply(state, effect);
      return effect.data;
    },
    retry(request_id: string, reason = "standing_exit_overdue:agent_busy") {
      const effect = value(
        retryUnresponsiveStandingRestart(
          state,
          system,
          { request_id: request_id as never, reason },
          io,
        ),
      );
      state = apply(state, effect);
      return effect.data;
    },
    fail(request_id: string, reason = "standing_exit_overdue:agent_busy") {
      const effect = value(
        recordUnresponsiveStandingFailure(
          state,
          system,
          { request_id: request_id as never, reason },
          io,
        ),
      );
      state = apply(state, effect);
      return effect.data;
    },
  };
  return f;
}

test("an attempt without a stop step closes for a retry: no human item, the intent no longer fences the Assignment", () => {
  const f = setup();
  f.time = 16 * MIN;
  const { event, action_id } = f.begin();
  expect(event.payload).toMatchObject({ attempt: 1 });
  expect(unresponsiveStandingAction(f.state, action_id)).toBe(true);
  expect(
    unresponsiveStandingCoverage(f.state, f.owner.id, at(f.time), RETRY),
  ).toEqual({
    status: "automatic",
    request_id: event.id,
  });
  f.time = 22 * MIN;
  const settled = f.retry(event.id);
  expect(settled).toMatchObject({
    type: UNRESPONSIVE_STANDING_EVENTS.settled,
    payload: {
      request_id: event.id,
      action_id,
      run_id: f.stuck.id,
      result: "retry",
      reason: "standing_exit_overdue:agent_busy",
      attempt: 1,
    },
  });
  expect(f.state.human_actions).toEqual([]);
  expect(pendingHostOpsActions(f.state.events)).toEqual([]);
  expect(hostOpsPending(f.state.events, f.owner.id)).toBe(false);
  expect(openUnresponsiveStandingRestarts(f.state)).toEqual([]);
  // Still the system's while it waits for the next attempt.
  expect(
    unresponsiveStandingCoverage(f.state, f.owner.id, at(f.time), RETRY),
  ).toEqual({
    status: "automatic",
    request_id: event.id,
  });
  // Closed once.
  expect(
    retryUnresponsiveStandingRestart(
      f.state,
      system,
      { request_id: event.id, reason: "again" },
      f.io,
    ).ok,
  ).toBe(false);
});

test("the same Run is offered again only after the retry interval, at most the configured attempts", () => {
  const f = setup();
  f.time = 16 * MIN;
  const first = f.begin().event;
  // An open attempt is never doubled.
  expect(f.plan()).toBeUndefined();
  f.time = 22 * MIN;
  f.retry(first.id);
  f.time = 22 * MIN + RETRY.retry_ms - 1;
  expect(f.plan()).toBeUndefined();
  f.time = 22 * MIN + RETRY.retry_ms;
  expect(f.plan()).toMatchObject({ run_id: f.stuck.id });
  const second = f.begin().event;
  expect(second.payload).toMatchObject({ attempt: 2 });
  f.time += 6 * MIN;
  f.retry(second.id);
  f.time += RETRY.retry_ms;
  const third = f.begin().event;
  expect(third.payload).toMatchObject({ attempt: 3 });
  f.time += 6 * MIN;
  f.retry(third.id);
  f.time += RETRY.retry_ms;
  // Attempts used up: no fourth.
  expect(f.plan()).toBeUndefined();
  expect(
    beginUnresponsiveStandingRestart(
      f.state,
      system,
      {
        assignment_id: f.owner.id,
        run_id: f.stuck.id,
        threshold_ms: THRESHOLD,
        retry: RETRY,
        snapshot,
        observation: "alive/done",
      },
      f.io,
    ).ok,
  ).toBe(false);
});

test("a failure still ends automatic attempts for the Run and hands the item to the human", () => {
  const f = setup();
  f.time = 16 * MIN;
  const first = f.begin().event;
  f.time = 22 * MIN;
  const failed = f.fail(first.id, "standing_exit_unconfirmed");
  const item = openUnresponsiveStandingHumanAction(f.state, f.owner.id);
  expect(item).toMatchObject({ status: "open", triage: "human" });
  expect(failed.payload).toMatchObject({
    result: "failed",
    human_action_id: item?.id,
  });
  expect(
    unresponsiveStandingCoverage(f.state, f.owner.id, at(f.time), RETRY),
  ).toEqual({
    status: "human",
    human_action_id: item?.id,
  });
  f.time += 60 * MIN;
  expect(f.plan()).toBeUndefined();
});

test("one disconnected session is one human item: a later failure reuses the open one", () => {
  const f = setup();
  f.time = 16 * MIN;
  const first = f.begin().event;
  f.time = 22 * MIN;
  f.fail(first.id);
  const [item] = f.state.human_actions;
  // The human has not acted yet; the old Run was cancelled some other way and
  // the new one hangs the same way.
  const next: Run = {
    ...f.stuck,
    id: id("run", 1306),
    started_at: at(23 * MIN),
  };
  f.state = {
    ...f.state,
    runs: [
      ...f.state.runs.map((r) =>
        r.id === f.stuck.id ? { ...r, status: "cancelled" as const } : r,
      ),
      next,
    ],
  };
  f.time = 40 * MIN;
  const second = value(
    beginUnresponsiveStandingRestart(
      f.state,
      system,
      {
        assignment_id: f.owner.id,
        run_id: next.id,
        threshold_ms: THRESHOLD,
        retry: RETRY,
        snapshot,
        observation: "alive/done",
      },
      f.io,
    ),
  );
  f.state = apply(f.state, second);
  f.time = 46 * MIN;
  const again = f.fail(second.data.event.id, "standing_exit_unconfirmed");
  expect(f.state.human_actions).toHaveLength(1);
  expect(again.payload).toMatchObject({
    result: "failed",
    human_action_id: item?.id,
    reused_human_action: true,
  });
  expect(hostOpsPending(f.state.events, f.owner.id)).toBe(false);
  // Once the human closes it, a new failure opens a new item.
  f.state = {
    ...f.state,
    human_actions: f.state.human_actions.map((h) => ({
      ...h,
      status: "done" as const,
    })),
  };
  expect(openUnresponsiveStandingHumanAction(f.state, f.owner.id)).toBe(
    undefined,
  );
});

test("only the system retries", () => {
  const f = setup();
  f.time = 16 * MIN;
  const { event } = f.begin();
  expect(
    retryUnresponsiveStandingRestart(
      f.state,
      human,
      { request_id: event.id, reason: "x" },
      f.io,
    ).ok,
  ).toBe(false);
});

test("V-3954: a retry whose next attempt never begins goes to the human within the window, as one item", () => {
  const f = setup();
  f.time = 16 * MIN;
  const { event } = f.begin();
  f.time = 22 * MIN;
  f.retry(event.id);
  const deadline = 22 * MIN + RETRY.retry_ms + RETRY.next_attempt_ms;
  // The terminal never returns to its idle prompt: no second attempt.
  f.time = deadline - 1;
  expect(stalledUnresponsiveRetries(f.state, at(f.time), RETRY)).toEqual([]);
  expect(
    recordUnresponsiveStandingFailure(
      f.state,
      system,
      { request_id: event.id, reason: "early", retry: RETRY },
      f.io,
    ).ok,
  ).toBe(false);
  expect(
    unresponsiveStandingCoverage(f.state, f.owner.id, at(f.time), RETRY),
  ).toMatchObject({ status: "automatic" });
  f.time = deadline;
  expect(
    stalledUnresponsiveRetries(f.state, at(f.time), RETRY).map((e) => e.id),
  ).toEqual([event.id]);
  const failed = value(
    recordUnresponsiveStandingFailure(
      f.state,
      system,
      {
        request_id: event.id,
        reason: "next_attempt_not_started:standing_exit_overdue",
        retry: RETRY,
      },
      f.io,
    ),
  );
  f.state = apply(f.state, failed);
  const item = openUnresponsiveStandingHumanAction(f.state, f.owner.id);
  expect(f.state.human_actions).toHaveLength(1);
  expect(failed.data.payload).toMatchObject({
    request_id: event.id,
    result: "failed",
    human_action_id: item?.id,
  });
  expect(
    unresponsiveStandingCoverage(f.state, f.owner.id, at(f.time), RETRY),
  ).toEqual({ status: "human", human_action_id: item?.id });
  // Closed: no more attempts, no second escalation.
  expect(stalledUnresponsiveRetries(f.state, at(f.time), RETRY)).toEqual([]);
  f.time += 60 * MIN;
  expect(f.plan()).toBeUndefined();
});

test("a session that reaches Card MCP again after a retry is neither covered nor escalated", () => {
  const f = setup();
  f.time = 16 * MIN;
  const { event } = f.begin();
  f.time = 22 * MIN;
  f.retry(event.id);
  f.state = {
    ...f.state,
    assignments: f.state.assignments.map((a) =>
      a.id === f.owner.id ? { ...a, last_mcp_activity_at: at(23 * MIN) } : a,
    ),
  };
  f.time = 60 * MIN;
  expect(stalledUnresponsiveRetries(f.state, at(f.time), RETRY)).toEqual([]);
  expect(
    unresponsiveStandingCoverage(f.state, f.owner.id, at(f.time), RETRY),
  ).toBeUndefined();
});
