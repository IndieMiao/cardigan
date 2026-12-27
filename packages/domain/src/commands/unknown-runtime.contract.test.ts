import { beforeEach, expect, test } from "vitest";
import type { Assignment, Event, Run, RuntimeRef } from "../entities.js";
import type { HarnessActivity } from "../harness-activity.js";
import { transition } from "../transitions.js";
import { unwrap } from "./core.js";
import {
  claimInactiveRunStop,
  DEFAULT_INACTIVE_CANCEL_AFTER_MS,
  finishInactiveRunStop,
  startInactiveRunStop,
} from "./inactive-run.js";
import {
  actor,
  commit,
  f,
  item,
  queue,
  setup,
  system,
} from "./launch/test-fixtures.js";
import { acknowledgeRun, dispatchRun } from "./launch.js";
import {
  SESSION_ROTATION_REQUESTED,
  SESSION_ROTATION_SKIPPED,
} from "./session-rotation.js";
import {
  pausedByHuman,
  staleUnknownRuntime,
  stoppedByHuman,
  stopWorkItemAssignment,
} from "./stop.js";
import { human, machine, ownerActor, subject } from "./test-fixtures.js";
import {
  settleUnknownRuntime,
  unknownRuntimeSettleBlocker,
} from "./unknown-runtime.js";

/**
 * C-1092 contract (§4.4 runtime machine, §4.5 single executor), replaying
 * FEY-H-27 (friends-eye A-244 on cardigan-ci): an inactive remote session was
 * reclaimed while its disconnect was observed, the runtime stayed `unknown`
 * with no active Run, every later dispatch failed with `run_started` on
 * `runtime:unknown`, `assignment stop` found nothing to stop and Host Ops
 * restart only accepted local Assignments.
 */
const WORKER = "cardigan-ci";
let now = 0;
const remoteRef = (terminal: string): RuntimeRef => ({
  machine_id: WORKER as never,
  runtime_machine: WORKER,
  terminal_ref: terminal,
  agent_name: "coder",
  worktree_path: "/fixture/worktree",
  branch: "agent/example",
  agent_session_id: `session-${terminal}`,
});
beforeEach(() => {
  setup();
  now = Date.parse(f.io.clock.now());
  f.io = { ...f.io, clock: { now: () => new Date(now).toISOString() } };
  // The work item's owner runs on a remote worker.
  f.coder = { ...f.coder, machine_id: WORKER as never } as Assignment;
  f.state = {
    ...f.state,
    machines: [
      ...(f.state.machines ?? []),
      {
        ...machine(),
        id: WORKER as never,
        label: WORKER,
        herdr_machine: WORKER,
      },
    ],
    assignments: f.state.assignments.map((a) =>
      a.id === f.coder.id ? f.coder : a,
    ),
  };
});

const owner = () => {
  const a = f.state.assignments.find((v) => v.id === f.coder.id);
  if (!a) throw new Error("Missing owner");
  return a;
};
const runOf = (id: Run["id"]) => {
  const r = f.state.runs.find((v) => v.id === id);
  if (!r) throw new Error("Missing Run");
  return r;
};
const dispatch = (r: Run, ref: RuntimeRef) =>
  dispatchRun(
    f.state,
    system,
    { run_id: r.id, runtime_ref: ref, base_sha: subject.value },
    f.io,
  );
function setItem(status: "in_progress") {
  f.state = {
    ...f.state,
    work_items: f.state.work_items.map((w) =>
      w.id === f.coder.work_item_id ? { ...w, status } : w,
    ),
  };
}
function humanComment() {
  const seq = Math.max(0, ...f.state.events.map((e) => e.seq)) + 1;
  const e: Event = {
    id: f.io.ids.nextEventId(),
    seq,
    card_id: item().card_id,
    type: "comment_posted",
    actor: ownerActor(f.state.project_id),
    payload: { body: "Please continue" },
    created_at: f.io.clock.now(),
  };
  f.state = { ...f.state, events: [...f.state.events, e] };
}
/** The monitor's `connection_lost` on the runtime and its active Run. */
function disconnect(run: Run) {
  f.state = {
    ...f.state,
    assignments: f.state.assignments.map((a) =>
      a.id === f.coder.id
        ? {
            ...a,
            runtime_state: unwrap(
              transition("runtime", a.runtime_state, "connection_lost"),
            ),
          }
        : a,
    ),
    runs: f.state.runs.map((r) =>
      r.id === run.id
        ? {
            ...r,
            status: unwrap(transition("run", r.status, "connection_lost")),
          }
        : r,
    ),
  };
}
/** R-1280: running, silent past the grace, its terminal exits mid-stop. */
function reclaim(
  runtime_state_at_finish: "unknown" | "lost" = "unknown",
  session_exit_proven = true,
) {
  const run = commit(queue());
  commit(dispatch(run, remoteRef("t1")));
  commit(acknowledgeRun(f.state, actor(), { run_id: run.id }, f.io));
  setItem("in_progress");
  humanComment();
  // A remote stop needs the session's own last progress (session metadata).
  const ref = owner().runtime_ref;
  const harness_activity: HarnessActivity = {
    assignment_id: f.coder.id,
    run_id: run.id,
    runtime_key: JSON.stringify(ref),
    session_id: ref?.agent_session_id ?? "",
    source: `${runOf(run.id).harness}:session_metadata`,
    updated_at: f.io.clock.now(),
    stale_after_ms: 600_000,
  };
  now += DEFAULT_INACTIVE_CANCEL_AFTER_MS;
  const after_ms = DEFAULT_INACTIVE_CANCEL_AFTER_MS;
  const claimed = commit(
    claimInactiveRunStop(
      f.state,
      system,
      { run_id: run.id, after_ms, harness_activity },
      f.io,
    ),
  );
  const stop = claimed?.inactivity_stop;
  if (!stop) throw new Error("Missing stop intent");
  commit(
    startInactiveRunStop(
      f.state,
      system,
      {
        run_id: run.id,
        attempt_id: stop.attempt_id,
        after_ms,
        harness_activity,
      },
      f.io,
    ),
  );
  // 04:20:49 runtime_disconnected, one second before the stop settles.
  disconnect(run);
  if (runtime_state_at_finish === "lost")
    f.state = {
      ...f.state,
      assignments: f.state.assignments.map((a) =>
        a.id === f.coder.id
          ? {
              ...a,
              runtime_state: unwrap(
                transition("runtime", a.runtime_state, "declared_lost"),
              ),
            }
          : a,
      ),
    };
  const before = f.state.events.length;
  commit(
    finishInactiveRunStop(
      f.state,
      system,
      {
        run_id: run.id,
        attempt_id: stop.attempt_id,
        runtime_ref: stop.runtime_ref,
        exited: true,
        ...(session_exit_proven ? { session_exit_proven } : {}),
      },
      f.io,
    ),
  );
  return { run, events: f.state.events.slice(before) };
}

test("A-244 replay: a confirmed inactivity stop settles an unknown runtime and the rerun starts a new session", () => {
  const { run, events } = reclaim();
  expect(runOf(run.id).status).toBe("cancelled");
  // Not left unknown with the old reference.
  expect(owner()).toMatchObject({ runtime_state: "idle", runtime_ref: null });
  // The one managed rotation is no longer skipped as `session_bound`.
  const types = events.map((e) => e.type);
  expect(types).not.toContain(SESSION_ROTATION_SKIPPED);
  expect(types).toEqual(
    expect.arrayContaining([
      "run_inactivity_stop_finished",
      SESSION_ROTATION_REQUESTED,
      "work_item_resume_requested",
    ]),
  );
  // R-1292/R-1294: the next queued Run dispatches into a fresh session.
  const next = commit(queue());
  const fresh = remoteRef("t2");
  commit(dispatch(next, fresh));
  expect(runOf(next.id).status).toBe("dispatched");
  expect(owner()).toMatchObject({
    runtime_state: "running",
    runtime_ref: fresh,
  });
});

test("a lost runtime keeps its reference for the remote loss workflow", () => {
  const { run } = reclaim("lost");
  expect(runOf(run.id).status).toBe("cancelled");
  expect(owner()).toMatchObject({
    runtime_state: "lost",
    runtime_ref: remoteRef("t1"),
  });
});

test("without proof that the session's processes are gone an unknown runtime keeps its reference", () => {
  // A lost terminal listing alone may hide a live Agent: never two executors.
  const { run } = reclaim("unknown", false);
  expect(runOf(run.id).status).toBe("cancelled");
  expect(owner()).toMatchObject({
    runtime_state: "unknown",
    runtime_ref: remoteRef("t1"),
  });
});

/** The FEY-H-27 end state: unknown, no reference, no unfinished Run. */
function strand() {
  const run = commit(queue());
  commit(dispatch(run, remoteRef("t1")));
  commit(acknowledgeRun(f.state, actor(), { run_id: run.id }, f.io));
  setItem("in_progress");
  disconnect(run);
  f.state = {
    ...f.state,
    assignments: f.state.assignments.map((a) =>
      a.id === f.coder.id ? { ...a, runtime_ref: null } : a,
    ),
    runs: f.state.runs.map((r) =>
      r.id === run.id
        ? {
            ...r,
            status: unwrap(transition("run", r.status, "cancel")),
            outcome: "failed",
            finished_at: f.io.clock.now(),
          }
        : r,
    ),
  };
  expect(owner()).toMatchObject({
    runtime_state: "unknown",
    runtime_ref: null,
  });
  return run;
}
const stop = (hold: boolean) =>
  stopWorkItemAssignment(
    f.state,
    human,
    { assignment_id: f.coder.id, reason: "stopped by host", hold },
    f.io,
  );

test("before the fix every dispatch fails on the stranded runtime", () => {
  strand();
  const next = commit(queue());
  const failed = dispatch(next, remoteRef("t2"));
  expect(failed).toMatchObject({
    ok: false,
    error: { code: "illegal_transition" },
  });
});

test.each([false, true])(
  "assignment stop (hold=%s) clears a stranded unknown runtime and start then dispatches",
  (hold) => {
    strand();
    expect(staleUnknownRuntime(owner(), f.state.runs)).toBe(true);
    const stopped = commit(stop(hold));
    expect(stopped).toMatchObject({ runtime_settled: true, cancelled: 0 });
    expect(owner()).toMatchObject({ runtime_state: "idle", runtime_ref: null });
    expect(pausedByHuman(f.state.events, f.coder.id)).toBe(hold);
    // A managed stop has nothing left to release: new work may start at once.
    expect(stoppedByHuman(f.state.events, f.coder.id)).toBe(hold);
    expect(f.state.events.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        "assignment_stopped",
        "assignment_stop_released",
      ]),
    );
    // `cardigan assignment start`: the human's Run dispatches a new session.
    const started = commit(queue());
    commit(dispatch(started, remoteRef("t2")));
    expect(runOf(started.id).status).toBe("dispatched");
    expect(owner()).toMatchObject({ runtime_state: "running" });
    expect(stoppedByHuman(f.state.events, f.coder.id)).toBe(false);
  },
);

test("a managed stop of a stranded runtime keeps never-started queued work", () => {
  strand();
  const waiting = commit(queue());
  expect(commit(stop(false))).toMatchObject({
    runtime_settled: true,
    cancelled: 0,
  });
  expect(runOf(waiting.id).status).toBe("queued");
  expect(owner().runtime_state).toBe("idle");
  commit(dispatch(waiting, remoteRef("t2")));
  expect(runOf(waiting.id).status).toBe("dispatched");
});

test("a stop never settles an unknown runtime with a started Run or a terminal reference", () => {
  const run = commit(queue());
  commit(dispatch(run, remoteRef("t1")));
  commit(acknowledgeRun(f.state, actor(), { run_id: run.id }, f.io));
  disconnect(run);
  // The terminal reference is still held: step 2's release settles it.
  expect(staleUnknownRuntime(owner(), f.state.runs)).toBe(false);
  // A started Run without a reference may still be executing somewhere.
  f.state = {
    ...f.state,
    assignments: f.state.assignments.map((a) =>
      a.id === f.coder.id ? { ...a, runtime_ref: null } : a,
    ),
  };
  expect(staleUnknownRuntime(owner(), f.state.runs)).toBe(false);
  const stopped = commit(stop(false));
  expect(stopped.runtime_settled).toBeUndefined();
  expect(owner().runtime_state).toBe("unknown");
});

const settle = (
  runtime_ref: RuntimeRef | null,
  basis: "no_session" | "exit_proven" = runtime_ref
    ? "exit_proven"
    : "no_session",
  by = system,
) =>
  settleUnknownRuntime(
    f.state,
    by,
    {
      assignment_id: f.coder.id,
      runtime_ref,
      basis,
      requested_by: "A-99" as never,
      reason: "运行时停在 unknown",
    },
    f.io,
  );

test("Host Ops restart settles a stranded remote runtime and wakes the in-progress owner", () => {
  strand();
  const before = f.state.events.length;
  commit(settle(null));
  expect(owner()).toMatchObject({ runtime_state: "idle", runtime_ref: null });
  const events = f.state.events.slice(before);
  expect(events.map((e) => e.payload)).toMatchObject([
    {
      assignment_id: f.coder.id,
      reason: "runtime_unknown_settled",
      trigger: "host_ops",
      requested_by: "A-99",
      basis: "no_session",
      old_runtime_ref: null,
    },
    {
      work_item_id: f.coder.work_item_id,
      assignment_id: f.coder.id,
      host_ops_restart: true,
    },
  ]);
  expect(events.map((e) => e.type)).toEqual([
    "session_replaced",
    "work_item_resume_requested",
  ]);
  const next = commit(queue());
  commit(dispatch(next, remoteRef("t2")));
  expect(runOf(next.id).status).toBe("dispatched");
});

test("Host Ops restart of blocked work settles the runtime without waking the owner", () => {
  strand();
  f.state = {
    ...f.state,
    work_items: f.state.work_items.map((w) =>
      w.id === f.coder.work_item_id
        ? ({ ...w, reported_blocker: { reason: "waiting" } } as never)
        : w,
    ),
  };
  const before = f.state.events.length;
  commit(settle(null));
  expect(owner().runtime_state).toBe("idle");
  expect(f.state.events.slice(before).map((e) => e.type)).toEqual([
    "session_replaced",
  ]);
});

test("Host Ops settles an unknown runtime with a reference only on proven exit", () => {
  const run = commit(queue());
  commit(dispatch(run, remoteRef("t1")));
  commit(acknowledgeRun(f.state, actor(), { run_id: run.id }, f.io));
  disconnect(run);
  // A live (or unconfirmed) Run keeps the session: never two executors.
  expect(unknownRuntimeSettleBlocker(f.state, owner(), remoteRef("t1"))).toBe(
    "run_busy",
  );
  expect(settle(remoteRef("t1"))).toMatchObject({
    ok: false,
    error: { code: "illegal_transition" },
  });
  f.state = {
    ...f.state,
    runs: f.state.runs.map((r) =>
      r.id === run.id
        ? { ...r, status: unwrap(transition("run", r.status, "cancel")) }
        : r,
    ),
  };
  // The basis must match: a reference needs the worker's exit proof.
  expect(settle(remoteRef("t1"), "no_session")).toMatchObject({
    ok: false,
    error: { code: "validation_failed" },
  });
  // A different session than the one the host checked.
  expect(settle(remoteRef("t9"))).toMatchObject({
    ok: false,
    error: { code: "illegal_transition" },
  });
  commit(settle(remoteRef("t1")));
  expect(owner()).toMatchObject({ runtime_state: "idle", runtime_ref: null });
});

test("Host Ops cannot settle a human stop, a local Assignment or as an Agent", () => {
  strand();
  // Only the system applies the host's proven result.
  expect(settle(null, "no_session", actor())).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
  // A human pause (recorded before C-1092 settled it) is only lifted by the
  // human.
  const events = f.state.events;
  f.state = {
    ...f.state,
    events: [
      ...events,
      {
        id: f.io.ids.nextEventId(),
        seq: Math.max(0, ...events.map((e) => e.seq)) + 1,
        card_id: item().card_id,
        type: "assignment_stopped",
        actor: human,
        payload: { assignment_id: f.coder.id, hold: true },
        created_at: f.io.clock.now(),
      },
    ],
  };
  expect(unknownRuntimeSettleBlocker(f.state, owner(), null)).toBe(
    "stopped_by_human",
  );
  // A local Assignment keeps the existing local restart path.
  f.state = {
    ...f.state,
    events,
    assignments: f.state.assignments.map((a) =>
      a.id === f.coder.id ? { ...a, machine_id: "local" as never } : a,
    ),
  };
  expect(unknownRuntimeSettleBlocker(f.state, owner(), null)).toBe(
    "not_managed",
  );
});
