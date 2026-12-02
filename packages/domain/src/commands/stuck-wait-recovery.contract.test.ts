import { beforeEach, expect, test } from "vitest";
import type { Actor, Assignment, Event, Run, WorkItem } from "../entities.js";
import { HOST_OPS_ROLE_TOOLS } from "../host-ops.js";
import type { ResumeCondition } from "../work-wait.js";
import { reportBlocker } from "./coordination.js";
import type { CommandPorts, CommandState } from "./core.js";
import { prepareHostOpsAction } from "./host-ops-actions.js";
import {
  releaseUnresponsiveSession,
  type UnresponsiveRelease,
  unresponsiveReleaseBlocker,
} from "./idle-session-retirement.js";
import { finishRun } from "./runtime.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  human,
  id,
  now,
  ports,
  role,
  value,
} from "./test-fixtures.js";
import { DEFAULT_WAIT_REMINDER_MS, resumeWorkWaits } from "./work-waits.js";

/**
 * C-874 contract (sensen C-301, 4 hours stuck):
 * 1. A session whose terminal is gone and whose process is proven gone can be
 *    settled by a host-ops stop (the host proves the exit, the domain settles
 *    it even with a Run left on the dead session), which also clears a
 *    handed-off idle retirement so the next wake starts a new session. A live
 *    session keeps the existing refusals.
 * 2. A Run wait is picked up from a Run that ended `blocked`, also when a
 *    later Run was cancelled; a wait that will not resume by itself
 *    (`auto_resume_disabled`) tells PM Ops once its condition is met and
 *    again once it has waited past the reminder, never silently.
 */
const system: Actor = { kind: "system", project_id: human.project_id };
const work = id("work_item", 1);
const owner = id("assignment", 1);
const runId = id("run", 1);
const base = "a".repeat(40);
const next = "b".repeat(40);
let io = ports();
let state = fixture();

function setItem(patch: Partial<WorkItem>) {
  state = {
    ...state,
    work_items: state.work_items.map((w) =>
      w.id === work ? ({ ...w, ...patch } as WorkItem) : w,
    ),
  };
}
beforeEach(() => {
  io = ports();
  state = fixture();
  state = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === owner ? { ...a, base_sha: base } : a,
    ),
  };
});
const item = () => state.work_items.find((w) => w.id === work) as WorkItem;
const runOf = (rid: Run["id"]) => state.runs.find((r) => r.id === rid);
const at = (ms: number): CommandPorts => ({
  ...io,
  clock: { now: () => new Date(Date.parse(now) + ms).toISOString() },
});
function finish(
  outcome: "completed" | "blocked",
  wait_for?: Parameters<typeof finishRun>[2]["wait_for"],
) {
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        {
          run_id: runId,
          outcome,
          summary: "waiting on the baseline",
          ...(wait_for ? { wait_for } : {}),
        },
        io,
      ),
    ),
  );
}
function report(resume_when?: ResumeCondition) {
  state = apply(
    state,
    value(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          reason: "Needs the next baseline",
          needs: "role",
          ...(resume_when ? { resume_when } : {}),
        },
        io,
      ),
    ),
  );
}
function scan(baseline?: string, p: CommandPorts = io) {
  const effect = value(
    resumeWorkWaits(
      state,
      system,
      baseline ? { baseline: { branch: "main", sha: baseline } } : {},
      p,
    ),
  );
  state = apply(state, effect);
  return effect;
}
const types = (e: { events: readonly { type: string }[] }) =>
  e.events.map((x) => x.type);
/** A later Run of the owner, e.g. queued by a bell and cancelled by a stop. */
function laterRun(status: Run["status"], outcome: Run["outcome"]) {
  const later = {
    ...runOf(runId)!,
    id: id("run", 50),
    status,
    outcome,
    wait_for: undefined,
    finished_at: status === "running" ? undefined : now,
  } as unknown as Run;
  state = { ...state, runs: [...state.runs, later] };
  return later;
}

test("a wait_for on a Run that ended blocked is picked up once its condition is met", () => {
  finish("blocked", { kind: "baseline_updated" });
  expect(runOf(runId)).toMatchObject({
    status: "completed",
    outcome: "blocked",
    wait_for: { condition: { kind: "baseline_updated", target_id: base } },
  });
  // Nothing registered for PM: the wait is the next step.
  expect(item().status).toBe("in_progress");
  expect(scan(base).data).toEqual([]);
  const woken = scan(next);
  expect(woken.data).toEqual([work]);
  expect(woken.events[0]).toMatchObject({
    type: "work_item_resume_requested",
    payload: {
      work_item_id: work,
      automatic_wait: true,
      condition: { kind: "baseline_updated", target_id: base },
      evidence: next,
      previous_run_id: runId,
    },
  });
  expect(runOf(runId)?.wait_for?.resumed_by).toBe(woken.events[0]?.id);
  expect(scan(next).data).toEqual([]);
});

test.each([
  ["cancelled", "failed"],
  ["failed", "failed"],
] as const)(
  "a later %s Run does not hide the earlier blocked Run's wait",
  (status, outcome) => {
    finish("blocked", { kind: "baseline_updated" });
    const later = laterRun(status, outcome);
    const woken = scan(next);
    expect(woken.data).toEqual([work]);
    expect(woken.events[0]?.payload).toMatchObject({
      condition: { kind: "baseline_updated", target_id: base },
      previous_run_id: later.id,
    });
    // The wait is settled on the Run that registered it.
    expect(runOf(runId)?.wait_for?.resumed_by).toBe(woken.events[0]?.id);
    expect(runOf(later.id)?.wait_for).toBeUndefined();
  },
);

test("a later Run that ran to its end, or one still running, keeps the old wait from waking", () => {
  finish("blocked", { kind: "baseline_updated" });
  laterRun("completed", "completed");
  expect(types(scan(next))).toEqual([]);

  state = fixture();
  state = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === owner ? { ...a, base_sha: base } : a,
    ),
  };
  finish("blocked", { kind: "baseline_updated" });
  laterRun("running", null);
  expect(scan(next).data).toEqual([]);
  expect(runOf(runId)?.wait_for?.resumed_by).toBeUndefined();
});

test("a disabled standby wait tells PM Ops once its condition is met, never silently", () => {
  setItem({ status: "accepted" });
  finish("completed", { kind: "baseline_updated" });
  expect(scan(next).data).toEqual([work]);
  // The woken Run registers the same wait again: the allowance is used.
  state = {
    ...state,
    runs: state.runs.map((r) =>
      r.id === runId ? { ...r, status: "running", outcome: null } : r,
    ),
  };
  finish("blocked", { kind: "baseline_updated" });
  expect(item().standby_wait).toMatchObject({ auto_resume_disabled: true });
  const first = scan(next);
  expect(first.data).toEqual([]);
  expect(types(first)).toEqual(["work_item_resume_deferred"]);
  expect(first.events[0]).toMatchObject({
    actor: system,
    payload: {
      work_item_id: work,
      assignment_id: owner,
      standby: true,
      evidence: next,
      reason: expect.stringContaining("自动恢复已停用"),
    },
  });
  expect(first.timeline[0]?.body).toContain("等待条件已满足");
  // Once per registration and reason; the item and its record stay.
  expect(types(scan(next))).toEqual([]);
  expect(types(scan(next, at(2 * DEFAULT_WAIT_REMINDER_MS)))).toEqual([]);
  expect(item()).toMatchObject({ status: "accepted" });
  expect(item().standby_wait).toBeDefined();
});

test("a disabled standby wait whose condition is not met is reminded once after the time limit", () => {
  setItem({ status: "accepted" });
  finish("completed", { kind: "baseline_updated" });
  expect(scan(next).data).toEqual([work]);
  state = {
    ...state,
    runs: state.runs.map((r) =>
      r.id === runId ? { ...r, status: "running", outcome: null } : r,
    ),
  };
  finish("blocked", { kind: "baseline_updated" });
  expect(item().standby_wait).toMatchObject({ auto_resume_disabled: true });
  expect(types(scan(base, at(DEFAULT_WAIT_REMINDER_MS - 1)))).toEqual([]);
  const reminded = scan(base, at(DEFAULT_WAIT_REMINDER_MS));
  expect(types(reminded)).toEqual(["work_item_resume_deferred"]);
  expect(reminded.events[0]?.payload).toMatchObject({
    standby: true,
    reason: expect.stringContaining("已超过 60 分钟"),
  });
  expect(reminded.events[0]?.payload).not.toHaveProperty("evidence");
  expect(types(scan(base, at(3 * DEFAULT_WAIT_REMINDER_MS)))).toEqual([]);
});

test("a system-registered standby record for PM is reminded once it waited too long, after its Run ended", () => {
  setItem({ status: "accepted" });
  finish("blocked");
  expect(item().standby_wait).toMatchObject({ auto_registered: true });
  expect(item().standby_wait?.condition).toBeUndefined();
  expect(types(scan(next))).toEqual([]);
  // A Run of the owner still going: no reminder yet.
  laterRun("running", null);
  expect(types(scan(next, at(DEFAULT_WAIT_REMINDER_MS)))).toEqual([]);
  state = {
    ...state,
    runs: state.runs.map((r) =>
      r.id === id("run", 50)
        ? { ...r, status: "cancelled", outcome: "failed" }
        : r,
    ),
  };
  const reminded = scan(next, at(DEFAULT_WAIT_REMINDER_MS));
  expect(types(reminded)).toEqual(["work_item_resume_deferred"]);
  expect(reminded.events[0]?.payload).toMatchObject({
    standby: true,
    reason: expect.stringContaining("等待交 PM 处理"),
  });
  expect(types(scan(next, at(2 * DEFAULT_WAIT_REMINDER_MS)))).toEqual([]);
  expect(item().status).toBe("accepted");
});

test("a blocker whose automatic resume is disabled tells PM Ops when its condition is met or it waited too long", () => {
  report({ kind: "baseline_updated", target_id: base });
  setItem({
    reported_blocker: {
      ...item().reported_blocker!,
      auto_resume_disabled: true,
    },
  });
  finish("blocked");
  expect(item().status).toBe("blocked");
  // Not met, not overdue: nothing.
  expect(types(scan(base))).toEqual([]);
  const overdue = scan(base, at(DEFAULT_WAIT_REMINDER_MS));
  expect(types(overdue)).toEqual(["work_item_resume_deferred"]);
  expect(overdue.events[0]?.payload).toMatchObject({
    work_item_id: work,
    reason: expect.stringContaining("已超过 60 分钟"),
  });
  expect(types(scan(base, at(2 * DEFAULT_WAIT_REMINDER_MS)))).toEqual([]);
  // The condition met is a new fact for PM, told once.
  const met = scan(next, at(2 * DEFAULT_WAIT_REMINDER_MS));
  expect(types(met)).toEqual(["work_item_resume_deferred"]);
  expect(met.events[0]?.payload).toMatchObject({
    evidence: next,
    reason: expect.stringContaining("已满足"),
  });
  expect(types(scan(next))).toEqual([]);
  // Never resumed automatically.
  expect(item().status).toBe("blocked");
  expect(resumeWorkWaits(state, system, { wait_reminder_ms: 0 }, io).ok).toBe(
    false,
  );
});

// --- 1. A gone session is settled with the host's exit proof ---------------

const { work_item_id: _work, ...opsFields } = assignment(10, "host_ops");
const ops: Assignment = { ...opsFields, scope: "standing" };
const opsActor = {
  ...actor(10, "host_ops"),
  allowed_tools: HOST_OPS_ROLE_TOOLS,
} as Extract<Actor, { kind: "assignment" }>;
const stop: UnresponsiveRelease = {
  trigger: "host_ops",
  requested_by: ops.id,
  tool: "host_ops_stop_assignment",
  reason: "terminal not found, no process on the worker",
};
const gone: UnresponsiveRelease = { ...stop, exit_basis: "terminal_gone" };

/** sensen A-1132: a handed-off retirement on a session whose Run never ended. */
function goneSession() {
  const s = fixture();
  const ref = {
    machine_id: "local",
    runtime_machine: "fixture",
    terminal_ref: "t1m8",
    agent_name: "fixture",
    launch_generation: { run_id: runId, generation: "g1" },
  } as NonNullable<Assignment["runtime_ref"]>;
  const a = {
    ...s.assignments[0]!,
    runtime_ref: ref,
    runtime_state: "running",
    idle_retirement: {
      phase: "stopping",
      handoff: true,
      runtime_ref: ref,
      started_at: now,
      threshold_minutes: 30,
      failures: 1,
    },
  } as Assignment;
  const running = {
    ...s.runs[0]!,
    status: "running",
    started_at: now,
  } as Run;
  const result: CommandState = {
    ...s,
    roles: [
      ...s.roles,
      { ...role("host_ops"), allowed_tools: HOST_OPS_ROLE_TOOLS },
    ],
    assignments: [a, ...s.assignments.slice(1), ops],
    runs: [running, ...s.runs.slice(1)],
  };
  return { state: result, a, ref };
}

test("a proven-gone session is settled: Run cancelled, retirement cleared, the next wake gets a new session", () => {
  const { state: s, a, ref } = goneSession();
  // Before: restart is locked by the handed-off retirement and an ordinary
  // stop by the unfinished Run (the C-301 deadlock).
  const restartOf = (c: CommandState) =>
    prepareHostOpsAction(c, opsActor, {
      tool: "host_ops_restart_assignment",
      target_id: a.id,
      reason: "stuck",
    });
  const restart = restartOf(s);
  expect(restart.ok).toBe(false);
  if (!restart.ok) expect(restart.error.message).toContain("回收已移交");
  expect(unresponsiveReleaseBlocker(s, a, stop)).toBe("run_busy");
  expect(unresponsiveReleaseBlocker(s, a, gone)).toBeUndefined();

  const settled = value(
    releaseUnresponsiveSession(s, system, a.id, ref, gone, ports()),
  );
  expect(settled.data).toMatchObject({ runtime_ref: null });
  expect(
    (settled.data as Assignment & { idle_retirement?: unknown })
      .idle_retirement,
  ).toBeUndefined();
  const runs = settled.changes.filter((c) => c.collection === "runs");
  expect(runs.map((c) => c.entity)).toEqual([
    expect.objectContaining({ id: runId, status: "cancelled" }),
  ]);
  const replaced = settled.events.find((e) => e.type === "session_replaced");
  expect(replaced?.payload).toMatchObject({
    reason: "idle_session_stopped",
    trigger: "host_ops",
    tool: "host_ops_stop_assignment",
    exit_basis: "terminal_gone",
    cancelled_run_ids: [runId],
    old_runtime_ref: ref,
  });
  expect(settled.timeline[0]?.body).toContain("终端在运行时中已不存在");
  // After: no retirement fence and no session left to restart.
  const after = apply(s, settled);
  const owner = after.assignments.find((v) => v.id === a.id)!;
  expect(owner.idle_retirement).toBeUndefined();
  expect(owner.runtime_ref).toBeNull();
  const again = restartOf(after);
  if (!again.ok) expect(again.error.message).not.toContain("回收已移交");
  expect(again.ok).toBe(true);
});

test("the proven-exit basis keeps every other guard and only applies to the stop tool", () => {
  const { state: s, a, ref } = goneSession();
  const stopped: Event = {
    id: "E-900" as Event["id"],
    seq: 900,
    card_id: s.cards[0]!.id,
    type: "assignment_stopped",
    actor: human,
    payload: { assignment_id: a.id },
    created_at: now,
  };
  const launching = {
    ...s,
    runs: s.runs.map((r) =>
      r.id === runId
        ? ({
            ...r,
            launch_publication: { phase: "publishing" },
          } as unknown as Run)
        : r,
    ),
  };
  const cases: [CommandState, string][] = [
    [{ ...s, events: [...s.events, stopped] }, "stopped_by_human"],
    [launching, "operation_pending"],
    [
      {
        ...s,
        assignments: s.assignments.map(
          (v) => ({ ...v, role_upgrade: {} }) as Assignment,
        ),
      },
      "upgrade_pending",
    ],
  ];
  for (const [c, reason] of cases) {
    const target = c.assignments.find((v) => v.id === a.id)!;
    expect(unresponsiveReleaseBlocker(c, target, gone)).toBe(reason);
    expect(
      releaseUnresponsiveSession(c, system, a.id, ref, gone, ports()).ok,
    ).toBe(false);
  }
  // A stale reference is never settled.
  expect(
    releaseUnresponsiveSession(
      s,
      system,
      a.id,
      { ...ref, terminal_ref: "other" },
      gone,
      ports(),
    ).ok,
  ).toBe(false);
  // Only the stop tool may claim it, and only the system may settle it.
  expect(
    releaseUnresponsiveSession(
      s,
      system,
      a.id,
      ref,
      { ...gone, tool: "host_ops_restart_assignment" },
      ports(),
    ).ok,
  ).toBe(false);
  expect(
    releaseUnresponsiveSession(
      s,
      system,
      a.id,
      ref,
      { ...gone, exit_basis: "maybe" as never },
      ports(),
    ).ok,
  ).toBe(false);
  expect(
    releaseUnresponsiveSession(s, opsActor, a.id, ref, gone, ports()).ok,
  ).toBe(false);
});
