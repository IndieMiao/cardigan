import { expect, test } from "vitest";
import type { Run, RuntimeRef } from "../entities.js";
import { HOST_OPS_ROLE_TOOLS, hostOpsPending } from "../host-ops.js";
import { closedCardUnstartedRun } from "./closed-card-run.js";
import type { CommandState } from "./core.js";
import {
  cancelQueuedHostOpsRun,
  directlyCancellableRun,
} from "./host-ops-queued-cancel.js";
import { acknowledgeRun, recordRunAckRefusal } from "./launch.js";
import { releaseAssignment } from "./release.js";
import { finishRun } from "./runtime.js";
import {
  actor,
  apply,
  fixture,
  id,
  ports,
  role,
  value,
  withStandingHostOps,
} from "./test-fixtures.js";

// C-1015: a Run dispatched before its card closed (CDG-C-1003, R-15103) had
// its start acknowledgement refused with "Card is closed" and stayed
// dispatched. The author could not finish it, host ops could not cancel it
// while the session lived, and PM Ops could not release the Assignment.

const ref: RuntimeRef = {
  machine_id: "local",
  runtime_machine: "local",
  terminal_ref: "t1",
  agent_name: "fixture",
};
const runId = id("run", 1);
const owner = id("assignment", 1);
const hostOps = {
  ...actor(10, "host_ops"),
  allowed_tools: HOST_OPS_ROLE_TOOLS,
};
const pmOps = {
  ...actor(4, "pm"),
  allowed_tools: role("pm").allowed_tools.filter(
    (t) => t !== "record_decision",
  ),
};
const refusal = {
  run_id: runId,
  code: "illegal_transition",
  message: "Card is closed",
};

function setup(status: "done" | "cancelled" | "in_progress"): CommandState {
  const s = withStandingHostOps(fixture(), 10);
  const [first] = s.runs;
  if (!first) throw new Error("fixture");
  return {
    ...s,
    cards: s.cards.map((c) => (c.id === id("card", 1) ? { ...c, status } : c)),
    assignments: s.assignments.map((a) =>
      a.id === owner
        ? { ...a, runtime_state: "running", runtime_ref: ref }
        : a.scope === "standing" && a.role_id === "pm"
          ? { ...a, standing_mode: "ops" }
          : a,
    ),
    runs: [{ ...first, status: "dispatched" }],
  };
}
const run = (s: CommandState) => s.runs.find((r) => r.id === runId);
const session = (s: CommandState) => s.assignments.find((a) => a.id === owner);
const release = (s: CommandState) =>
  releaseAssignment(s, pmOps, { assignment_id: owner }, ports());
const finish = (s: CommandState) =>
  finishRun(
    s,
    actor(),
    { run_id: runId, outcome: "completed", summary: "Nothing to do" },
    ports(),
  );

test.each(["done", "cancelled"] as const)(
  "C-1015: a refused acknowledgement on a %s card ends the Run at once; the session stays and PM Ops can release",
  (status) => {
    const s = setup(status);
    expect(release(s).ok).toBe(false);
    expect(
      acknowledgeRun(s, actor(), { run_id: runId }, ports()),
    ).toMatchObject({
      ok: false,
      error: { code: "illegal_transition", message: "Card is closed" },
    });
    const effect = value(recordRunAckRefusal(s, actor(), refusal, ports()));
    expect(effect.data).toMatchObject({
      status: "cancelled",
      outcome: "failed",
      finished_at: expect.any(String),
    });
    expect(effect.events.map((e) => e.type)).toEqual(["run_dispatch_aborted"]);
    expect(effect.events[0]?.payload).toMatchObject({
      run_id: runId,
      assignment_id: owner,
      card_closed: status,
      settled_by: "ack_refused",
    });
    expect(effect.timeline[0]).toMatchObject({
      type: "system",
      author: "system",
      run_id: runId,
    });
    expect(effect.timeline[0]?.body).toContain("启动确认被拒");
    expect(effect.timeline[0]?.body).toContain("Card is closed");
    const settled = apply(s, effect);
    // The live session keeps its terminal and goes back to idle.
    expect(session(settled)).toMatchObject({
      runtime_state: "idle",
      runtime_ref: ref,
    });
    // Finishing afterwards is a no-op with a notice, not an error.
    const late = value(finish(settled));
    expect(late.changes).toEqual([]);
    expect(late.data).toMatchObject({
      status: "cancelled",
      finish_notice: expect.stringContaining("已由系统结束"),
    });
    expect(value(release(settled)).data.status).toBe("released");
  },
);

test("C-1015: the author's own finish_run ends a closed card's dispatched Run", () => {
  const effect = value(finish(setup("done")));
  expect(effect.data).toMatchObject({ status: "cancelled", outcome: "failed" });
  expect(effect.data.summary).toContain("Nothing to do");
  expect(effect.events[0]?.payload).toMatchObject({ settled_by: "author" });
  const settled = apply(setup("done"), effect);
  expect(session(settled)).toMatchObject({
    runtime_state: "idle",
    runtime_ref: ref,
  });
  expect(release(settled).ok).toBe(true);
});

test("C-1015: host ops cancel a closed card's dispatched Run without touching the live session", () => {
  const s = setup("done");
  const dispatched = run(s);
  if (!dispatched) throw new Error("fixture");
  expect(directlyCancellableRun(s, dispatched)).toBe(true);
  const effect = value(
    cancelQueuedHostOpsRun(
      s,
      hostOps,
      { run_id: runId, reason: "closed card cleanup" },
      ports(),
    ),
  );
  expect(effect.data).toMatchObject({
    assignment_id: owner,
    run_id: runId,
    result: "closed_card_run_cancelled",
  });
  expect(effect.events.map((e) => e.type)).toEqual([
    "run_dispatch_aborted",
    "host_ops_action_taken",
  ]);
  expect(effect.events[0]?.payload).toMatchObject({ settled_by: "host_ops" });
  expect(effect.timeline).toHaveLength(1);
  expect(effect.timeline[0]?.body).toContain("closed card cleanup");
  const settled = apply(s, effect);
  expect(hostOpsPending(settled.events, owner)).toBe(false);
  expect(run(settled)).toMatchObject({ status: "cancelled" });
  expect(session(settled)).toMatchObject({
    runtime_state: "idle",
    runtime_ref: ref,
  });
  expect(release(settled).ok).toBe(true);
});

test("C-1015: open cards, started Runs, launches still starting and stops in flight keep their paths", () => {
  const open = setup("in_progress");
  const dispatched = run(open);
  if (!dispatched) throw new Error("fixture");
  // An open card's refused acknowledgement is only recorded (C-735).
  expect(closedCardUnstartedRun(open, dispatched)).toBe(false);
  expect(directlyCancellableRun(open, dispatched)).toBe(false);
  expect(
    cancelQueuedHostOpsRun(
      open,
      hostOps,
      { run_id: runId, reason: "x" },
      ports(),
    ).ok,
  ).toBe(false);
  expect(
    value(recordRunAckRefusal(open, actor(), refusal, ports())).data,
  ).toMatchObject({
    status: "dispatched",
    ack_refusal: { code: refusal.code },
  });
  const closed = setup("done");
  for (const patch of [
    { status: "running", started_at: "2026-01-01T00:00:00.000Z" },
    { launch_publication: { phase: "provisioning" } },
    { dispatch_stop: { stopping: false } },
    { inactivity_stop: { phase: "requested" } },
  ]) {
    const other = { ...dispatched, ...patch } as unknown as Run;
    expect(closedCardUnstartedRun(closed, other)).toBe(false);
  }
  // A launch that already started its Agent is ended like any other.
  expect(
    closedCardUnstartedRun(closed, {
      ...dispatched,
      launch_publication: { phase: "started" },
    } as unknown as Run),
  ).toBe(true);
});
