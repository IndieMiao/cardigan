import { expect, test } from "vitest";
import type {
  Assignment,
  Run,
  RuntimeRef,
  TimelineEntry,
} from "../entities.js";
import type { TimelineEntryId } from "../ids.js";
import { pmStopDecisionBlocker } from "../pm-stop-decision.js";
import type { CommandState } from "./core.js";
import {
  releaseUnresponsiveSession,
  type UnresponsiveRelease,
  unresponsiveReleaseBlocker,
} from "./idle-session-retirement.js";
import { fixture, human, id, ports, value } from "./test-fixtures.js";

// C-1063 (FEY-H-10): A-45 on cardigan-ci kept its Claude process alive with
// R-213 started and silent for 37 minutes. PM decided to stop it (C-28#15),
// but Host Ops' cancel was refused as agent_alive and its stop as run_busy.
// A PM's stop decision on the card now lets Host Ops stop such a session;
// without it the guards stay exactly as before.

const system = { kind: "system" as const, project_id: human.project_id };
const launched = "2030-01-01T00:00:00.000Z";
const minutes = (n: number) =>
  new Date(Date.parse(launched) + n * 60_000).toISOString();

function setup() {
  const s = fixture();
  const owner = s.assignments[0]!;
  const ref: RuntimeRef = {
    machine_id: "cardigan-ci",
    runtime_machine: "friends-eye-cardigan-ci",
    terminal_ref: "friends-eye-cardigan-ci/t2",
    agent_name: "fixture",
    launch_generation: { run_id: id("run", 1), generation: "g1" },
  };
  const started = {
    ...s.runs[0]!,
    status: "running",
    started_at: launched,
  } as Run;
  const queued = {
    ...s.runs[0]!,
    id: id("run", 9),
    status: "queued",
    kind: "followup",
  } as Run;
  const a: Assignment = {
    ...owner,
    machine_id: "cardigan-ci",
    runtime_state: "running",
    runtime_ref: ref,
    worktree_path: "/work/A-1",
    branch: "agent/C-1/W-1",
    last_mcp_activity_at: launched,
  };
  const decision = (patch: Partial<TimelineEntry> = {}): TimelineEntry => ({
    id: "C-1#15" as TimelineEntryId,
    short_id: "C-1#15" as TimelineEntryId,
    card_id: id("card", 1),
    event_seq: 15,
    type: "comment",
    // The standing PM Ops of the fixture.
    author: `assignment:${id("assignment", 4)}`,
    refs: [{ kind: "assignment", id: a.id }],
    retracted: false,
    body: `A-1 失活，按 FEY-H-10 停止 ${a.id}`,
    mentions: [],
    created_at: minutes(37),
    ...patch,
  });
  const state = (entry: TimelineEntry = decision()): CommandState => ({
    ...s,
    assignments: [a, ...s.assignments.slice(1)],
    runs: [started, queued, ...s.runs.slice(1)],
    timeline: [entry],
  });
  const io = { ...ports(), clock: { now: () => minutes(38) } };
  const stop: UnresponsiveRelease = {
    trigger: "host_ops",
    requested_by: id("assignment", 11),
    tool: "host_ops_stop_assignment",
    reason: "PM 按 C-1#15 决定停止",
    pm_decision_entry_id: "C-1#15" as TimelineEntryId,
  };
  return { a, ref, started, queued, decision, state, io, stop };
}

test("without a PM decision the guards still keep a busy session", () => {
  const f = setup();
  const { pm_decision_entry_id: _decision, ...plain } = f.stop as Extract<
    UnresponsiveRelease,
    { trigger: "host_ops" }
  >;
  expect(unresponsiveReleaseBlocker(f.state(), f.a, plain)).toBe("run_busy");
  expect(
    releaseUnresponsiveSession(f.state(), system, f.a.id, f.ref, plain, f.io),
  ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
});

test("FEY-H-10: a PM's stop decision stops the live session, cancels its started Run and keeps the worktree", () => {
  const f = setup();
  expect(unresponsiveReleaseBlocker(f.state(), f.a, f.stop)).toBeUndefined();
  const settled = value(
    releaseUnresponsiveSession(f.state(), system, f.a.id, f.ref, f.stop, f.io),
  );
  expect(settled.data).toMatchObject({
    runtime_ref: null,
    runtime_state: "idle",
    worktree_path: "/work/A-1",
    branch: "agent/C-1/W-1",
    status: "active",
  });
  // The started Run is cancelled; never-started queued work stays.
  expect(
    settled.changes
      .filter((c) => c.collection === "runs")
      .map((c) => [c.entity.id, (c.entity as Run).status]),
  ).toEqual([[f.started.id, "cancelled"]]);
  expect(settled.events.at(-1)).toMatchObject({
    type: "session_replaced",
    payload: {
      reason: "pm_decided_stop",
      trigger: "host_ops",
      tool: "host_ops_stop_assignment",
      pm_decision_entry_id: "C-1#15",
      cancelled_run_ids: [f.started.id],
      old_runtime_ref: f.ref,
    },
  });
  expect(settled.timeline[0]?.body).toContain("按 PM 的决定（C-1#15）");
  // A cancel names the Run and stops the session with it.
  const cancel = {
    ...f.stop,
    tool: "host_ops_cancel_run",
    run_id: f.started.id,
  } as UnresponsiveRelease;
  expect(unresponsiveReleaseBlocker(f.state(), f.a, cancel)).toBeUndefined();
  const cancelled = value(
    releaseUnresponsiveSession(f.state(), system, f.a.id, f.ref, cancel, f.io),
  );
  expect(cancelled.events.at(-1)?.payload).toMatchObject({
    tool: "host_ops_cancel_run",
    run_id: f.started.id,
    pm_decision_entry_id: "C-1#15",
  });
  // The administrator's own decision counts as well.
  expect(
    unresponsiveReleaseBlocker(
      f.state(f.decision({ author: "human" })),
      f.a,
      f.stop,
    ),
  ).toBeUndefined();
  expect(
    pmStopDecisionBlocker(f.state(), f.a, "C-1#15" as TimelineEntryId),
  ).toBeUndefined();
});

test("only a current, retained PM entry naming this Assignment is a stop decision", () => {
  const f = setup();
  const blocker = (entry: TimelineEntry) =>
    unresponsiveReleaseBlocker(f.state(entry), f.a, f.stop);
  // Written by the reviewer, the coder itself or the system.
  for (const author of [
    `assignment:${id("assignment", 2)}`,
    `assignment:${f.a.id}`,
    "system",
  ] as const)
    expect(blocker(f.decision({ author }))).toBe("pm_decision_not_pm");
  // About another Assignment.
  expect(
    blocker(
      f.decision({ refs: [{ kind: "assignment", id: id("assignment", 2) }] }),
    ),
  ).toBe("pm_decision_unrelated");
  // Written before this session was launched: about an earlier session.
  expect(blocker(f.decision({ created_at: minutes(-1) }))).toBe(
    "pm_decision_stale",
  );
  // Retracted, not a comment or instruction, or another entry.
  expect(blocker(f.decision({ retracted: true }))).toBe("pm_decision_missing");
  expect(blocker(f.decision({ type: "system" }))).toBe("pm_decision_missing");
  expect(
    blocker(
      f.decision({
        id: "C-1#16" as TimelineEntryId,
        short_id: "C-1#16" as TimelineEntryId,
      }),
    ),
  ).toBe("pm_decision_missing");
  // An instruction by the PM works like a comment.
  expect(blocker(f.decision({ type: "instruction" }))).toBeUndefined();
  // And settling re-checks it.
  expect(
    releaseUnresponsiveSession(
      f.state(f.decision({ retracted: true })),
      system,
      f.a.id,
      f.ref,
      f.stop,
      f.io,
    ),
  ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
});

test("a PM decision never overrides a human stop, a pending operation or a role upgrade, and is only for stop or cancel", () => {
  const f = setup();
  const state = f.state();
  const stoppedByHuman: CommandState = {
    ...state,
    events: [
      {
        id: f.io.ids.nextEventId(),
        seq: 1,
        card_id: id("card", 1),
        type: "assignment_stopped",
        actor: human,
        payload: { assignment_id: f.a.id, hold: true },
        created_at: minutes(10),
      },
    ],
  };
  expect(unresponsiveReleaseBlocker(stoppedByHuman, f.a, f.stop)).toBe(
    "stopped_by_human",
  );
  expect(
    unresponsiveReleaseBlocker(
      { ...state, runs: [{ ...f.started, dispatch_stop: {} } as Run] },
      f.a,
      f.stop,
    ),
  ).toBe("operation_pending");
  expect(
    unresponsiveReleaseBlocker(
      state,
      {
        ...f.a,
        role_upgrade: { role_version: 2, previous_runtime_ref: f.ref },
      },
      f.stop,
    ),
  ).toBe("upgrade_pending");
  for (const invalid of [
    { ...f.stop, tool: "host_ops_restart_assignment" },
    {
      ...f.stop,
      tool: "host_ops_cancel_run",
      run_id: f.started.id,
      silent_ms: 30 * 60_000,
    },
    { ...f.stop, pm_decision_entry_id: "C-1" },
  ] as UnresponsiveRelease[])
    expect(
      releaseUnresponsiveSession(state, system, f.a.id, f.ref, invalid, f.io),
    ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
});
