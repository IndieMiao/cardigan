import { expect, test } from "vitest";
import type { Assignment, Run, RuntimeRef } from "../entities.js";
import {
  type CommandState,
  pmRecoveryEligible,
  recoverStandingPm,
  STANDING_HOST_OPS_RECOVERED,
  standingRecoveryNeedsExitProof,
} from "../index.js";
import {
  apply,
  assignment,
  fixture,
  human,
  id,
  ports,
  run,
  value,
} from "./test-fixtures.js";

/** C-1115: a standing session whose terminal is gone while its Run runs. */
const system = { kind: "system" as const, project_id: human.project_id };
const ref: RuntimeRef = {
  machine_id: "local",
  runtime_machine: "local",
  terminal_ref: "t-standing",
  agent_name: "standing",
};
function setup(
  role: "host_ops" | "office" | "ops",
  patch: Partial<Assignment> = {},
) {
  const { work_item_id: _work, ...base } = assignment(
    4,
    role === "host_ops" ? "host_ops" : "pm",
  );
  const ops: Assignment = {
    ...base,
    scope: "standing",
    role_id: "pm",
    standing_mode: "ops",
    runtime_state: "idle",
    runtime_ref: { ...ref, terminal_ref: "t-ops" },
  };
  const subject: Assignment =
    role === "ops"
      ? ({
          ...ops,
          runtime_ref: ref,
          runtime_state: "running",
          ...patch,
        } as Assignment)
      : ({
          ...base,
          id: id("assignment", 5),
          scope: "standing",
          role_id: role === "host_ops" ? "host_ops" : "pm",
          ...(role === "office" ? { standing_mode: "office" } : {}),
          runtime_state: "running",
          runtime_ref: ref,
          ...patch,
        } as Assignment);
  const stuck: Run = {
    ...run(9, 4),
    assignment_id: subject.id,
    started_at: "2026-01-01T00:00:00.000Z",
  };
  const source = fixture();
  const state: CommandState = {
    ...source,
    assignments: [
      ...source.assignments.filter((a) => a.id !== ops.id),
      ...(role === "ops" ? [subject] : [ops, subject]),
    ],
    runs: [...source.runs, stuck],
  };
  const recover = (s: CommandState, terminal_gone: boolean) =>
    value(
      recoverStandingPm(
        s,
        system,
        {
          assignment: subject,
          runs: s.runs.filter((r) => r.assignment_id === subject.id),
          held_run_ids: [],
          exited: true,
          terminal_gone,
        },
        ports(),
      ),
    );
  return { state, subject, stuck, recover };
}

test.each(["host_ops", "office", "ops"] as const)(
  "a %s session whose terminal is gone is recovered only on the host's exit proof",
  (role) => {
    const f = setup(role);
    // Its runtime is `running`: nothing but the exit proof allows recovery.
    expect(pmRecoveryEligible(f.state, f.subject)).toBe(false);
    expect(pmRecoveryEligible(f.state, f.subject, true)).toBe(true);
    expect(standingRecoveryNeedsExitProof(f.state, f.subject)).toBe(true);
    expect(f.recover(f.state, false).data).toBe(false);
    const effect = f.recover(f.state, true);
    expect(effect.data).toBe(true);
    const state = apply(f.state, effect);
    expect(state.runs.find((r) => r.id === f.stuck.id)).toMatchObject({
      status: "cancelled",
    });
    expect(state.assignments.find((a) => a.id === f.subject.id)).toMatchObject({
      status: "active",
      runtime_ref: null,
      runtime_state: "idle",
    });
    const fact = effect.events.find((e) =>
      [STANDING_HOST_OPS_RECOVERED, "standing_pm_recovered"].includes(e.type),
    );
    expect(fact?.type).toBe(
      role === "host_ops"
        ? STANDING_HOST_OPS_RECOVERED
        : "standing_pm_recovered",
    );
    expect(fact?.payload).toMatchObject({
      assignment_id: f.subject.id,
      cause: "terminal_gone",
      interrupted_run_ids: [f.stuck.id],
      old_runtime_ref: ref,
    });
    // One recovery until the new session's Run starts.
    expect(pmRecoveryEligible(state, f.subject, true)).toBe(false);
  },
);

test.each([
  ["remote", { machine_id: "worker-1" }],
  [
    "retiring",
    {
      idle_retirement: {
        phase: "stopping",
        runtime_ref: ref,
        started_at: "2026-01-01T00:00:00.000Z",
        threshold_minutes: 30,
        failures: 0,
      },
    },
  ],
  ["external", { external: true }],
  ["paused", { status: "suspended" }],
] as const)(
  "a %s standing session is never recovered on exit proof",
  (_case, patch) => {
    const f = setup("host_ops", patch as Partial<Assignment>);
    expect(pmRecoveryEligible(f.state, f.subject, true)).toBe(false);
    expect(f.recover(f.state, true).data).toBe(false);
  },
);

test("a session already being replaced or started is not restarted again", () => {
  const f = setup("host_ops");
  for (const runs of [
    // The replacement is dispatched but has not started yet.
    [{ ...run(10, 4), assignment_id: f.subject.id, status: "dispatched" }],
    // The replacement launch is still being published.
    [
      {
        ...run(10, 4),
        assignment_id: f.subject.id,
        status: "queued",
        launch_publication: { phase: "launching" },
      },
    ],
  ] as Run[][]) {
    const state = { ...f.state, runs: [...f.state.runs, ...runs] };
    expect(pmRecoveryEligible(state, f.subject, true)).toBe(false);
  }
  // An idle standing session (no executing Run) is left to its next bell.
  const idle = {
    ...f.state,
    runs: f.state.runs.filter((r) => r.id !== f.stuck.id),
  };
  expect(pmRecoveryEligible(idle, f.subject, true)).toBe(false);
});

test("only the system's recovery may restart a standing host operator without a human", () => {
  const f = setup("host_ops");
  const agent = {
    kind: "assignment" as const,
    project_id: human.project_id,
    assignment_id: f.subject.id,
    role_id: "host_ops",
    role_version: 1,
    allowed_tools: [],
    capabilities: [],
  };
  const refused = recoverStandingPm(
    f.state,
    agent as never,
    {
      assignment: f.subject,
      runs: [f.stuck],
      held_run_ids: [],
      exited: true,
      terminal_gone: true,
    },
    ports(),
  );
  expect(refused.ok).toBe(false);
});
