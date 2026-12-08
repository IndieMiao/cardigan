import { expect, test } from "vitest";
import type { Assignment, Run, RuntimeRef } from "../entities.js";
import type { CommandState } from "./core.js";
import {
  releaseUnresponsiveSession,
  type UnresponsiveRelease,
  unresponsiveReleaseBlocker,
} from "./idle-session-retirement.js";
import { fixture, human, ports, value } from "./test-fixtures.js";

// C-910 (sensen SEN-C-519, SEN-C-467#15): an idle session holding godot kept
// a queued Run waiting 6–7 minutes until host operations stopped it by hand.
// The patrol now releases such a session as soon as a Run queues for that
// scarce resource, and records which Run and which resource.

const system = { kind: "system" as const, project_id: human.project_id };

function setup() {
  const s = fixture();
  const [first] = s.runs;
  const [owner] = s.assignments;
  if (!first || !owner) throw new Error("fixture");
  const ref: RuntimeRef = {
    machine_id: "local",
    runtime_machine: "fixture",
    terminal_ref: "t1",
    agent_name: "fixture",
    launch_generation: { run_id: first.id, generation: "g1" },
  };
  const ended = {
    ...first,
    status: "completed",
    outcome: "completed",
    started_at: "2030-01-01T00:00:00Z",
    finished_at: "2030-01-01T00:10:00Z",
  } as Run;
  const queued = {
    ...first,
    id: "R-9" as Run["id"],
    status: "queued",
    outcome: null,
    started_at: undefined,
    finished_at: undefined,
    queue_entered_at: "2030-01-01T00:10:20Z",
  } as unknown as Run;
  const other = {
    ...owner,
    id: "A-77" as Assignment["id"],
    runtime_ref: null,
  } as Assignment;
  const waiting = {
    ...queued,
    id: "R-12" as Run["id"],
    assignment_id: other.id,
  } as Run;
  const state: CommandState = {
    ...s,
    assignments: [{ ...owner, runtime_ref: ref }, other],
    runs: [ended, queued, waiting],
  };
  return {
    state,
    ref,
    ended,
    queued,
    waiting,
    other,
    owner: state.assignments[0]!,
  };
}

test("scarce_wait for the Assignment's own queued Run releases at once, names the Run and the resource, and keeps the Run", () => {
  const { state, ref, queued, owner } = setup();
  const request: UnresponsiveRelease = {
    trigger: "scarce_wait",
    waiting_run_id: queued.id,
    waiting_assignment_id: owner.id,
    resource: "godot",
    waited_ms: 20_000,
    workspace: "clean",
    idle_basis: "bound_idle_prompt",
  };
  const settled = value(
    releaseUnresponsiveSession(state, system, owner.id, ref, request, ports()),
  );
  expect(settled.data).toMatchObject({ runtime_ref: null, status: "active" });
  // The queued Run stays for the new session; nothing is cancelled.
  expect(settled.changes.filter((c) => c.collection === "runs")).toEqual([]);
  expect(settled.events.at(-1)).toMatchObject({
    type: "session_replaced",
    payload: {
      assignment_id: owner.id,
      reason: "idle_session_stopped",
      trigger: "scarce_wait",
      waiting_run_id: queued.id,
      waiting_assignment_id: owner.id,
      resource: "godot",
      waited_ms: 20_000,
      workspace: "clean",
      idle_basis: "bound_idle_prompt",
      cancelled_run_ids: [],
    },
  });
  expect(settled.events.at(-1)?.payload).not.toHaveProperty(
    "waiting_project_id",
  );
  const body = settled.timeline[0]?.body ?? "";
  expect(body).toContain("占着稀缺资源 godot");
  expect(body).toContain(`本指派排队的 ${queued.id}在等 godot`);
  expect(body).toContain("已立即受管释放旧会话并确认退出");
});

test("scarce_wait for another Assignment's Run names that Assignment (and its project when it is another one)", () => {
  const { state, ref, waiting, other, owner } = setup();
  const request: UnresponsiveRelease = {
    trigger: "scarce_wait",
    waiting_run_id: waiting.id,
    waiting_assignment_id: other.id,
    resource: "godot",
    waited_ms: 45_000,
    workspace: "no_worktree",
  };
  const same = value(
    releaseUnresponsiveSession(state, system, owner.id, ref, request, ports()),
  );
  expect(same.events.at(-1)).toMatchObject({
    payload: {
      trigger: "scarce_wait",
      waiting_run_id: waiting.id,
      waiting_assignment_id: other.id,
      resource: "godot",
      idle_basis: "terminal_status",
    },
  });
  expect(same.timeline[0]?.body).toContain(
    `${other.id} 排队的 ${waiting.id}在等 godot`,
  );
  // Another project's waiter is not in this state: the host re-reads it.
  const cross = value(
    releaseUnresponsiveSession(
      state,
      system,
      owner.id,
      ref,
      {
        ...request,
        waiting_project_id: "sensen",
        waiting_run_id: "R-12369" as Run["id"],
        waiting_assignment_id: "A-1528" as Assignment["id"],
      },
      ports(),
    ),
  );
  expect(cross.events.at(-1)).toMatchObject({
    payload: {
      waiting_project_id: "sensen",
      waiting_run_id: "R-12369",
      waiting_assignment_id: "A-1528",
    },
  });
  expect(cross.timeline[0]?.body).toContain(
    "项目 sensen 的A-1528 排队的 R-12369在等 godot",
  );
});

test("scarce_wait is refused while the session is busy, or once the waiting Run is no longer an untouched queued Run", () => {
  const { state, ref, ended, queued, waiting, other, owner } = setup();
  const request: UnresponsiveRelease = {
    trigger: "scarce_wait",
    waiting_run_id: waiting.id,
    waiting_assignment_id: other.id,
    resource: "godot",
    waited_ms: 30_000,
    workspace: "clean",
  };
  const blocker = (runs: Run[]) =>
    unresponsiveReleaseBlocker({ ...state, runs }, owner, request);
  expect(blocker([ended, queued, waiting])).toBeUndefined();
  // A Run in flight on the idle session: it is working, never released.
  const running = {
    ...queued,
    status: "running",
    started_at: "2030-01-01T00:11:00Z",
  } as Run;
  expect(blocker([ended, running, waiting])).toBe("run_busy");
  // The session was launched for its queued Run (that launch may be starting).
  const launching = {
    ...owner,
    runtime_ref: {
      ...ref,
      launch_generation: { run_id: queued.id, generation: "g2" },
    },
  };
  expect(
    unresponsiveReleaseBlocker(
      { ...state, assignments: [launching, other] },
      launching,
      request,
    ),
  ).toBe("run_busy");
  // The waiter started meanwhile, or was cancelled: nothing waits any more.
  expect(
    blocker([
      ended,
      queued,
      { ...waiting, status: "running", started_at: "2030-01-01T00:11:00Z" },
    ]),
  ).toBe("no_longer_waiting");
  expect(
    blocker([ended, queued, { ...waiting, status: "cancelled" } as Run]),
  ).toBe("no_longer_waiting");
  expect(
    releaseUnresponsiveSession(
      { ...state, runs: [ended, queued] },
      system,
      owner.id,
      ref,
      request,
      ports(),
    ).ok,
  ).toBe(false);
  // An idle retirement in progress owns the session.
  expect(
    unresponsiveReleaseBlocker(
      state,
      {
        ...owner,
        idle_retirement: {
          ...(owner.idle_retirement ?? {}),
          phase: "stopping",
        } as never,
      },
      request,
    ),
  ).toBe("session_maintenance");
});

test("scarce_wait requests are validated", () => {
  const { state, ref, queued, owner } = setup();
  const ok: UnresponsiveRelease = {
    trigger: "scarce_wait",
    waiting_run_id: queued.id,
    waiting_assignment_id: owner.id,
    resource: "godot",
    waited_ms: 1,
    workspace: "clean",
  };
  const release = (p: UnresponsiveRelease) =>
    releaseUnresponsiveSession(state, system, owner.id, ref, p, ports()).ok;
  expect(release(ok)).toBe(true);
  for (const bad of [
    { resource: "" },
    { resource: "GodOt" },
    { waiting_run_id: "X-1" },
    { waiting_assignment_id: "R-1" },
    { waiting_project_id: "" },
    { waiting_project_id: "a b" },
    { waited_ms: -1 },
    { workspace: "dirty" },
    { idle_basis: "screen_guess" },
  ])
    expect(release({ ...ok, ...bad } as never)).toBe(false);
  // Only the system releases.
  expect(
    releaseUnresponsiveSession(state, human, owner.id, ref, ok, ports()).ok,
  ).toBe(false);
});

test("system_turn released early for a queued successor names that Run and the scarce resource; both or neither", () => {
  const { state, ref, ended, queued, owner } = setup();
  const blocked = { ...ended, outcome: "blocked" } as Run;
  const finished = {
    id: "E-ended",
    seq: 99,
    type: "run_finished",
    actor: system,
    created_at: "2030-01-01T00:10:00Z",
    payload: { run_id: blocked.id, finished_by: "system" },
  };
  const turnState = {
    ...state,
    runs: [blocked, queued],
    events: [...state.events, finished],
  } as CommandState;
  const request: UnresponsiveRelease = {
    trigger: "system_turn",
    system_finished_run_id: blocked.id,
    waited_ms: 25_000,
    workspace: "clean",
    queued_run_id: queued.id,
    resource: "godot",
  };
  const settled = value(
    releaseUnresponsiveSession(
      turnState,
      system,
      owner.id,
      ref,
      request,
      ports(),
    ),
  );
  expect(settled.events.at(-1)).toMatchObject({
    type: "session_replaced",
    payload: {
      reason: "system_turn_unconfirmed",
      trigger: "system_turn",
      system_finished_run_id: blocked.id,
      queued_run_id: queued.id,
      resource: "godot",
      waited_ms: 25_000,
    },
  });
  expect(settled.timeline[0]?.body).toContain(
    `本指派排队的 ${queued.id}在等 godot`,
  );
  expect(settled.timeline[0]?.body).toContain("不等 3 分钟阈值");
  // Without the scarce fields the record is unchanged.
  const plain = value(
    releaseUnresponsiveSession(
      turnState,
      system,
      owner.id,
      ref,
      {
        trigger: "system_turn",
        system_finished_run_id: blocked.id,
        waited_ms: 200_000,
        workspace: "clean",
      },
      ports(),
    ),
  );
  expect(plain.events.at(-1)?.payload).not.toHaveProperty("resource");
  expect(plain.events.at(-1)?.payload).not.toHaveProperty("queued_run_id");
  for (const bad of [
    { resource: undefined },
    { queued_run_id: undefined },
    { resource: "God ot" },
    { queued_run_id: "X-1" },
  ])
    expect(
      releaseUnresponsiveSession(
        turnState,
        system,
        owner.id,
        ref,
        { ...request, ...bad } as never,
        ports(),
      ).ok,
    ).toBe(false);
});
