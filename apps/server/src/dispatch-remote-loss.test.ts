import { setImmediate } from "node:timers/promises";
import {
  type Actor,
  assign,
  completeHumanAction,
  finishRun,
  hostOpsPending,
  issueInstruction,
  queueRun,
  releaseAssignment,
} from "@cardigan/domain";
import { issueTokenInTransaction } from "@cardigan/host";
import { getRoleVersion, writeRole } from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { runtimeEvents } from "../test-support/runtime-events.js";
import { startControlPlane } from "./assembly.js";
import { RuntimeMonitor } from "./dispatch-monitor.js";

import { readNeedsState } from "./web/needs-state.js";
import { needsYou } from "./web/read.js";

let f: ReturnType<typeof dispatchFixture>;
let target: ReturnType<typeof f.create>;
let events: ReturnType<typeof runtimeEvents>;
let monitor: RuntimeMonitor;
let token: ReturnType<typeof issueTokenInTransaction>;
const backup = {
  sha: "b".repeat(40),
  at: "2029-12-31T23:59:00.000Z",
  branch: "agent/C-1/W-1",
};
const owner = () =>
  f.state().assignments.find((a) => a.id === target.assignment.id);
const currentRun = () =>
  f.state().runs.find((r) => r.assignment_id === target.assignment.id);
let evidence:
  | "alive"
  | "exited"
  | "unknown"
  | "unreachable"
  | { process: "exited"; current_boot: string } = "unreachable";
const probeRemoteProcess = vi.fn(async () => evidence);
const startMonitor = () =>
  new RuntimeMonitor({
    store: f.store,
    runtime: { ...events.source, probeRemoteProcess },
    clock: f.clock,
  });
beforeEach(() => {
  evidence = "unreachable";
  probeRemoteProcess.mockClear();
  f = dispatchFixture();
  f.store.uow.run((tx) =>
    tx.machines.put(f.project, {
      id: "worker-a",
      label: "Worker",
      herdr_machine: "worker-a",
      os: "linux",
      arch: "x64",
      tags: [],
      max_assignments: 1,
      status: "online",
      last_seen: f.clock.now(),
    }),
  );
  target = f.create("worker-a");
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, {
      ...target.assignment,
      branch: backup.branch,
    }),
  );
  f.session(target.assignment, false);
  token = f.store.uow.run((tx) =>
    issueTokenInTransaction(tx, f.project, target.assignment.id, {
      role_version: 1,
      allowed_tools: ["finish_run"],
    }),
  );
  f.store.uow.run((tx) =>
    tx.events.append(f.project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(f.project, undefined),
      type: "assignment_branch_backed_up",
      actor: { kind: "system", project_id: f.project },
      payload: {
        assignment_id: target.assignment.id,
        machine_id: "worker-a",
        branch: backup.branch,
        sha: backup.sha,
        ref: `refs/cardigan/backups/worker-a/${backup.branch}`,
      },
      created_at: backup.at,
    }),
  );
  events = runtimeEvents();
  monitor = startMonitor();
  monitor.reconcile();
});
afterEach(async () => {
  await monitor.stop();
  f.close();
});
async function lose() {
  events.send({
    seq: 1,
    type: "lost",
    terminal_ref: f.refFor(target.assignment).terminal_ref,
  });
  await expect.poll(() => owner()?.runtime_state).toBe("unknown");
  f.advance(300000);
  monitor.reconcile();
  await expect.poll(() => owner()?.runtime_state).toBe("lost");
}
function alive(seq: number) {
  events.send({
    seq,
    type: "snapshot",
    observations: [
      {
        terminal_ref: f.refFor(target.assignment).terminal_ref,
        status: { process: "alive", agent: "idle", observed_seq: seq },
      },
    ],
  });
}

test.each([
  "unknown",
  "lost",
  "terminal.lost",
  "removed",
  "snapshot",
  "missed",
  "runtime_not_found",
] as const)(
  "%s after release keeps observing the old worker and fences its replacement when alive returns",
  async (observation) => {
    await lose();
    const action = f.state().human_actions[0];
    if (!action) throw new Error("Missing exit request");
    f.apply((s, a, p) =>
      completeHumanAction(
        s,
        a,
        {
          human_action_id: action.id,
          conclusion: "exited",
          text: "Old process stopped",
        },
        p,
      ),
    );
    monitor.reconcile();
    expect(owner()?.status).toBe("released");
    const replacement = f.apply((s, a, p) =>
      assign(
        s,
        a,
        {
          work_item_id: target.item.id,
          role_id: "coder",
          machine_id: "local",
          recovery_source: "main",
        },
        p,
      ),
    );
    if (observation === "runtime_not_found") {
      const session = events.sessions.at(-1);
      if (!session) throw new Error("Missing old worker subscription");
      session.push({
        ok: false,
        error: { code: "runtime_not_found", message: "Terminal not found" },
      });
    } else {
      events.send({
        seq: 2,
        type: observation === "unknown" ? "snapshot" : observation,
        terminal_ref: f.refFor(target.assignment).terminal_ref,
        observations:
          observation === "unknown"
            ? [
                {
                  terminal_ref: f.refFor(target.assignment).terminal_ref,
                  status: {
                    process: "unknown",
                    agent: "unknown",
                    observed_seq: 2,
                  },
                },
              ]
            : [],
      });
    }
    await setImmediate();
    expect
      .soft(
        f.state().events.some((e) => e.type === "remote_worker_exit_observed"),
      )
      .toBe(false);
    monitor.reconcile();
    expect.soft(events.sessions.at(-1)?.signal?.aborted).toBe(false);
    evidence = "alive";
    alive(3);
    await setImmediate();
    expect(
      f.state().human_actions.filter((h) => h.status === "open"),
    ).toHaveLength(0);
    expect(hostOpsPending(f.state().events, replacement.id)).toBe(true);
    expect(() =>
      f.apply((s, a, p) =>
        queueRun(
          s,
          a,
          {
            assignment_id: replacement.id,
            model: "fixture",
            agent_cli_version: "fixture",
          },
          p,
        ),
      ),
    ).toThrow();
  },
);

test.each(["exited", "finished", "terminal.finished"] as const)(
  "%s after release records a definite exit and stops observing",
  async (observation) => {
    await lose();
    const action = f.state().human_actions[0];
    if (!action) throw new Error("Missing exit request");
    f.apply((s, a, p) =>
      completeHumanAction(
        s,
        a,
        { human_action_id: action.id, conclusion: "exited", text: "Stopped" },
        p,
      ),
    );
    monitor.reconcile();
    await setImmediate(); // discard the sample taken before release
    evidence = "exited";
    events.send({
      seq: 2,
      type: observation === "exited" ? "snapshot" : observation,
      terminal_ref: f.refFor(target.assignment).terminal_ref,
      observations:
        observation === "exited"
          ? [
              {
                terminal_ref: f.refFor(target.assignment).terminal_ref,
                status: { process: "exited", agent: "done", observed_seq: 2 },
              },
            ]
          : [],
    });
    await setImmediate();
    expect(
      f.state().events.filter((e) => e.type === "remote_worker_exit_observed"),
    ).toHaveLength(1);
    monitor.reconcile();
    expect(events.sessions.at(-1)?.signal?.aborted).toBe(true);
  },
);

test("remote lost persists one confirmation, fences dispatch and atomically revokes every token on human settlement", async () => {
  await lose();
  const action = f.state().human_actions[0];
  if (!action) throw new Error("Missing exit request");
  expect(action.instructions).toContain(backup.sha);
  expect(action.instructions).toContain(backup.at);
  expect(f.store.verifyToken(token.token)).toBeDefined();
  const run = currentRun();
  if (!run) throw new Error("Missing Run");
  expect(() =>
    f.apply((s, a, p) =>
      queueRun(
        s,
        a,
        {
          assignment_id: target.assignment.id,
          model: "fixture",
          agent_cli_version: "fixture",
        },
        p,
      ),
    ),
  ).toThrow();
  expect(() =>
    f.apply((s, a, p) =>
      assign(
        s,
        a,
        {
          work_item_id: target.item.id,
          role_id: "coder",
          machine_id: "local",
          recovery_source: "main",
        },
        p,
      ),
    ),
  ).toThrow();
  // Restart the monitor: the durable request and fence survive, no duplicate task.
  await monitor.stop();
  events = runtimeEvents();
  monitor = startMonitor();
  monitor.reconcile();
  expect(f.state().human_actions).toHaveLength(1);
  f.apply((s, a, p) =>
    completeHumanAction(
      s,
      a,
      {
        human_action_id: action.id,
        conclusion: "exited",
        text: "Machine powered off",
      },
      p,
    ),
  );
  monitor.reconcile();
  expect(owner()).toMatchObject({
    status: "released",
    runtime_state: "released",
    runtime_ref: null,
  });
  expect(f.store.verifyToken(token.token)).toBeUndefined();
  expect(currentRun()).toMatchObject({
    status: "cancelled",
    outcome: "failed",
  });
  expect(currentRun()?.pending_finish).toBeUndefined();
  expect(() =>
    f.apply(
      (s, a, p) =>
        finishRun(
          s,
          a,
          { run_id: run.id, outcome: "completed", summary: "late" },
          p,
        ),
      f.actorFor(target.assignment),
    ),
  ).toThrow();
  const next = f.apply((s, a, p) =>
    assign(
      s,
      a,
      {
        work_item_id: target.item.id,
        role_id: "coder",
        machine_id: "local",
        recovery_source: "backup",
      },
      p,
    ),
  );
  expect(next.recovery?.backup).toEqual(backup);
  expect(next.machine_id).toBe("local");
  expect(f.state().runs).toHaveLength(1);
});

test("Needs You rereads the last inconclusive observation without closing the exit request", async () => {
  await lose();
  const action = f.state().human_actions[0];
  if (!action) throw new Error("Missing exit request");
  const read = () =>
    needsYou(
      readNeedsState(f.store, f.project),
      f.clock.now(),
    ).human_actions.find((h) => h.id === action.id);
  expect(read()).toMatchObject({ requires_loss_conclusion: true });
  expect(read()).not.toHaveProperty("last_loss_observation");
  const observe = () =>
    f.apply((s, a, p) =>
      completeHumanAction(
        s,
        a,
        {
          human_action_id: action.id,
          conclusion: "unconfirmed",
          text: "No new evidence",
        },
        p,
      ),
    );
  const at = f.clock.now();
  observe();
  f.advance(60_000);
  observe();
  expect(read()?.last_loss_observation).toEqual({
    conclusion: "unconfirmed",
    at,
  });
  expect(
    f.state().events.filter((e) => e.type === "remote_worker_exit_unconfirmed"),
  ).toHaveLength(1);
});

test("same identity reappearing after an unavailable probe withdraws the H and keeps the token", async () => {
  await lose();
  evidence = "alive";
  monitor.reconcile();
  await expect.poll(() => f.state().human_actions[0]?.status).toBe("cancelled");
  expect(owner()?.status).toBe("active");
  expect(currentRun()?.status).toBe("running");
  expect(f.store.verifyToken(token.token)).toBeDefined();
});

test("a live observation in the grace period does not start an unacknowledged dispatch", async () => {
  const original = currentRun();
  if (!original) throw new Error("Missing Run");
  const { started_at: _, ...run } = original;
  f.store.uow.run((tx) =>
    tx.runs.put(f.project, { ...run, status: "dispatched" }),
  );
  events.send({
    seq: 1,
    type: "lost",
    terminal_ref: f.refFor(target.assignment).terminal_ref,
  });
  await expect.poll(() => currentRun()?.status).toBe("unknown");
  evidence = "alive";
  alive(2);
  await expect.poll(() => currentRun()?.status).toBe("dispatched");
  expect(currentRun()?.started_at).toBeUndefined();
  expect(f.state().human_actions).toHaveLength(0);
});

test.each(["alive", "exited", "unreachable", "unknown"] as const)(
  "grace expiry checks remote process: %s",
  async (result) => {
    events.send({
      seq: 1,
      type: "lost",
      terminal_ref: f.refFor(target.assignment).terminal_ref,
    });
    await expect.poll(() => owner()?.runtime_state).toBe("unknown");
    evidence = result;
    f.advance(300000);
    monitor.reconcile();
    await setImmediate();
    expect(probeRemoteProcess).toHaveBeenCalled();
    expect(f.state().human_actions).toHaveLength(
      result === "alive" || result === "unknown" ? 0 : 1,
    );
    expect(currentRun()?.status).toBe(
      result === "alive" ? "running" : "unknown",
    );
    if (result !== "alive")
      expect(
        f
          .state()
          .events.findLast((e) => e.type === "remote_worker_process_checked")
          ?.payload,
      ).toMatchObject({ process: result });
  },
);

const runtimeStub = () => ({
  ...events.source,
  status: vi.fn(),
  wake: vi.fn(),
  provision: vi.fn(),
  release: vi.fn(),
  interrupt: vi.fn(),
  resume_or_replace: vi.fn(),
  human_entry: vi.fn(),
});

test("the production control plane reads RW-1 backup records when it finds a persisted lost worker", async () => {
  await monitor.stop();
  const old = owner();
  const run = currentRun();
  if (!old || !run) throw new Error("Missing remote worker");
  f.store.uow.run((tx) => {
    tx.assignments.put(f.project, { ...old, runtime_state: "lost" });
    tx.runs.put(f.project, { ...run, status: "unknown" });
  });
  const runtime = runtimeStub();
  const startRun = vi.fn(),
    onError = vi.fn();
  const plane = startControlPlane({
    store: f.store,
    runtime,
    startRun,
    onError,
    clock: f.clock,
    intervalMs: 5,
    snapshot: async () => ({ model: "fixture", agent_cli_version: "fixture" }),
  });
  try {
    await expect.poll(() => f.state().human_actions.length).toBe(1);
    const instructions = f.state().human_actions[0]?.instructions;
    expect(instructions).toContain(backup.sha);
    expect(instructions).toContain(backup.at);
    expect(instructions).toContain(target.assignment.id);
    expect(instructions).toContain("worker-a");
    await expect
      .poll(() =>
        f.store
          .listNotifications({ project_id: f.project })
          .some((n) => n.kind === "needs_you"),
      )
      .toBe(true);
    expect(startRun).not.toHaveBeenCalled();
    expect(runtime.release).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await plane.stop();
  }
});

test("a released backup takeover can continue in-progress work after dispatcher snapshot failure", async () => {
  await lose();
  const action = f.state().human_actions[0];
  if (!action) throw new Error("Missing confirmation");
  f.apply((s, a, p) =>
    completeHumanAction(
      s,
      a,
      {
        human_action_id: action.id,
        conclusion: "exited",
        text: "Confirmed stopped",
      },
      p,
    ),
  );
  monitor.reconcile();
  await monitor.stop();
  expect(owner()?.status).toBe("released");
  f.store.uow.run((tx) => {
    const old = tx.machines.get(f.project, "worker-a");
    if (!old) throw new Error("Missing machine");
    tx.machines.put(f.project, {
      ...old,
      label: "Worker B",
      id: "worker-b",
      herdr_machine: "worker-b",
    });
  });
  const params = { work_item_id: target.item.id, role_id: "coder" };
  const takeover = f.apply((s, a, p) =>
    assign(
      s,
      a,
      { ...params, machine_id: "worker-b", recovery_source: "backup" },
      p,
    ),
  );
  const instruct = () =>
    f.apply((s, a, p) =>
      issueInstruction(
        s,
        a,
        {
          card_id: target.card.id,
          work_item_id: target.item.id,
          body: "Continue from the confirmed backup",
        },
        p,
      ),
    );
  const startRun = vi.fn();
  const plane = startControlPlane({
    store: f.store,
    runtime: runtimeStub(),
    startRun,
    clock: f.clock,
    intervalMs: 5,
    snapshot: async (assignment) => {
      if (assignment.id === takeover.id)
        throw new Error("No launch snapshot on worker-b");
      return { model: "fixture", agent_cli_version: "fixture" };
    },
  });
  try {
    instruct();
    await expect
      .poll(() => f.state().events)
      .toContainEqual(
        expect.objectContaining({
          type: "bell_delivery_failed",
          actor: { kind: "system", project_id: f.project },
          payload: expect.objectContaining({
            assignment_id: takeover.id,
            reason: "snapshot_unavailable",
          }),
        }),
      );
    expect(f.state().runs.some((r) => r.assignment_id === takeover.id)).toBe(
      false,
    );
    f.apply((s, a, p) =>
      releaseAssignment(s, a, { assignment_id: takeover.id }, p),
    );
    const next = f.apply((s, a, p) => assign(s, a, params, p));
    expect(next).toMatchObject({
      machine_id: "local",
      recovery: {
        previous_assignment_id: takeover.id,
        source: "backup",
        backup,
      },
    });
    expect(
      f.state().work_items.find((w) => w.id === target.item.id),
    ).toMatchObject({ assignment_id: next.id, status: "in_progress" });
    instruct();
    await expect.poll(() => startRun.mock.calls.length).toBe(1);
    expect(startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        assignment: expect.objectContaining({
          id: next.id,
          recovery: next.recovery,
        }),
        run: expect.objectContaining({ assignment_id: next.id }),
      }),
    );
  } finally {
    await plane.stop();
  }
});

/** A standing PM Ops that may assign, as `assign` over MCP. */
function pmOps(): Actor {
  return f.store.uow.run((tx) => {
    const role = getRoleVersion(tx, f.project, "pm");
    if (!role) throw new Error("Missing pm role");
    const next = writeRole(
      tx,
      f.project,
      { ...role, allowed_tools: [...role.allowed_tools, "assign"] },
      { mode: "update" },
    ).role;
    const id = tx.ids.next(f.project, "assignment");
    tx.assignments.put(f.project, {
      id,
      scope: "standing",
      role_id: "pm",
      role_version: next.version,
      standing_mode: "ops",
      status: "active",
      runtime_state: "not_provisioned",
      runtime_ref: null,
      machine_id: "local",
      mcp_token_id: "reserved",
      created_at: f.clock.now(),
    });
    return {
      kind: "assignment",
      project_id: f.project,
      assignment_id: id,
      role_id: "pm",
      role_version: next.version,
      allowed_tools: next.allowed_tools,
      capabilities: next.capabilities,
    };
  });
}

/** Lose worker-a, settle the exit and offer worker-b for the successor. */
async function releasedOnWorkerA() {
  await lose();
  const action = f.state().human_actions[0];
  if (!action) throw new Error("Missing confirmation");
  f.apply((s, a, p) =>
    completeHumanAction(
      s,
      a,
      { human_action_id: action.id, conclusion: "exited", text: "Stopped" },
      p,
    ),
  );
  monitor.reconcile();
  await monitor.stop();
  expect(owner()?.status).toBe("released");
  f.store.uow.run((tx) => {
    const old = tx.machines.get(f.project, "worker-a");
    if (!old) throw new Error("Missing machine");
    tx.machines.put(f.project, {
      ...old,
      label: "Worker B",
      id: "worker-b",
      herdr_machine: "worker-b",
    });
  });
}

test.each(["main", "backup"] as const)(
  "C-1058: PM's %s recovery on another machine starts the successor's first Run without another bell",
  async (source) => {
    await releasedOnWorkerA();
    const pm = pmOps();
    const successor = f.apply(
      (s, a, p) =>
        assign(
          s,
          a,
          {
            work_item_id: target.item.id,
            role_id: "coder",
            machine_id: "worker-b",
            recovery_source: source,
          },
          p,
        ),
      pm,
    );
    expect(
      f.state().work_items.find((w) => w.id === target.item.id),
    ).toMatchObject({ assignment_id: successor.id, status: "in_progress" });
    const startRun = vi.fn();
    const plane = startControlPlane({
      store: f.store,
      runtime: runtimeStub(),
      startRun,
      clock: f.clock,
      intervalMs: 5,
      snapshot: async () => ({
        model: "fixture",
        agent_cli_version: "fixture",
      }),
    });
    try {
      // The stub never dispatches, so the same queued Run may be retried.
      const launches = () =>
        startRun.mock.calls.filter(
          ([call]) => call.assignment.id === successor.id,
        );
      await expect
        .poll(() => launches().length, { timeout: 10_000 })
        .toBeGreaterThan(0);
      expect(new Set(launches().map(([call]) => call.run.id)).size).toBe(1);
      expect(startRun).toHaveBeenCalledWith(
        expect.objectContaining({
          assignment: expect.objectContaining({
            id: successor.id,
            machine_id: "worker-b",
            recovery: expect.objectContaining({
              previous_assignment_id: target.assignment.id,
              source,
            }),
          }),
          run: expect.objectContaining({
            assignment_id: successor.id,
            kind: "initial",
          }),
        }),
      );
      // Nobody issued an instruction or a comment to wake it.
      expect(
        f
          .state()
          .events.filter((e) =>
            ["instruction_issued", "comment_posted"].includes(e.type),
          ),
      ).toEqual([]);
    } finally {
      await plane.stop();
    }
    expect(
      f.state().runs.filter((r) => r.assignment_id === successor.id),
    ).toHaveLength(1);
  },
);

test("C-1058: a recovery successor whose machine cannot launch reports why to PM Ops right away", async () => {
  await releasedOnWorkerA();
  const successor = f.apply(
    (s, a, p) =>
      assign(
        s,
        a,
        {
          work_item_id: target.item.id,
          role_id: "coder",
          machine_id: "worker-b",
          recovery_source: "main",
        },
        p,
      ),
    pmOps(),
  );
  const startRun = vi.fn();
  const plane = startControlPlane({
    store: f.store,
    runtime: runtimeStub(),
    startRun,
    clock: f.clock,
    intervalMs: 5,
    snapshot: async () => {
      throw new Error("worker-b is not ready");
    },
  });
  try {
    await expect
      .poll(() => f.state().events, { timeout: 10_000 })
      .toContainEqual(
        expect.objectContaining({
          type: "bell_delivery_failed",
          actor: { kind: "system", project_id: f.project },
          payload: expect.objectContaining({
            assignment_id: successor.id,
            reason: "snapshot_unavailable",
          }),
        }),
      );
    // Retries add later failures; any of this successor's reaches PM Ops.
    const failures = () =>
      new Set(
        f
          .state()
          .events.filter(
            (e) =>
              e.type === "bell_delivery_failed" &&
              (e.payload as { assignment_id?: string }).assignment_id ===
                successor.id,
          )
          .map((e) => e.id),
      );
    await expect
      .poll(
        () => {
          const ids = failures();
          return f.store
            .listNotifications({ project_id: f.project })
            .some((n) => ids.has(n.event_id) && n.recipient.kind === "pm_ops");
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    expect(startRun).not.toHaveBeenCalled();
  } finally {
    await plane.stop();
  }
});

// C-761: the launch receipt the host journaled before dispatch.
function journalLaunchReceipt() {
  const run = currentRun();
  const a = owner();
  if (!run || !a) throw new Error("Missing Run");
  const generation = "c".repeat(32);
  const ref = {
    ...f.refFor(target.assignment),
    launch_generation: { run_id: run.id, generation },
  };
  const target_binding = ref.target;
  if (!target_binding) throw new Error("Missing worker target");
  f.store.uow.run((tx) => {
    tx.assignments.put(f.project, { ...a, runtime_ref: ref });
    tx.runs.put(f.project, {
      ...run,
      launch_publication: {
        generation,
        target: target_binding,
        phase: "started",
        lease_until: f.clock.now(),
        agent_name: ref.agent_name,
        work_dir: "/worker/A-1",
        sha: null,
        token_id: null,
        runtime_ref: ref,
        process: {
          machine: target_binding.fingerprint,
          terminal: generation,
          boot: "old-boot",
          uid: 1000,
          pid: 42,
          start: "20",
          process_group: 42,
        },
        log_offset: 0,
        artifacts: [],
        wait: false,
        provision_attempted: true,
      },
    });
  });
  monitor.reconcile();
}

test("C-761: a changed boot after the Run started settles the exit as the system, revokes tokens and leaves PM a plain reassignment", async () => {
  journalLaunchReceipt();
  evidence = { process: "exited", current_boot: "new-boot" };
  await lose();
  const action = f.state().human_actions[0];
  if (!action) throw new Error("Missing exit request");
  monitor.reconcile();
  await expect.poll(() => owner()?.status).toBe("released");
  expect(f.state().human_actions[0]).toMatchObject({
    id: action.id,
    status: "done",
    result: { conclusion: "exited" },
  });
  const finding = f
    .state()
    .events.find((e) => e.type === "remote_worker_reboot_confirmed");
  expect(finding).toMatchObject({
    actor: { kind: "system" },
    payload: {
      human_action_id: action.id,
      previous_boot: "old-boot",
      current_boot: "new-boot",
    },
  });
  expect(
    f.state().events.find((e) => e.type === "human_action_completed")?.actor
      .kind,
  ).toBe("system");
  expect(
    f.state().events.find((e) => e.type === "remote_worker_released")?.payload,
  ).toMatchObject({ exit_basis: "reboot" });
  expect(f.store.verifyToken(token.token)).toBeUndefined();
  expect(currentRun()).toMatchObject({ status: "cancelled" });
  const next = f.apply((s, a, p) =>
    assign(
      s,
      a,
      {
        work_item_id: target.item.id,
        role_id: "coder",
        machine_id: "local",
        recovery_source: "main",
      },
      p,
    ),
  );
  expect(next.recovery?.previous_assignment_id).toBe(target.assignment.id);
});

test.each([
  ["without a journaled launch boot", false, "new-boot"],
  ["that is a plain exit (older helper or same boot)", true, "old-boot"],
] as const)(
  "C-761: a boot reading %s keeps the exit request with the human",
  async (_name, journaled, current_boot) => {
    if (journaled) journalLaunchReceipt();
    evidence =
      current_boot === "old-boot"
        ? "exited"
        : { process: "exited", current_boot };
    await lose();
    for (let i = 0; i < 3; i++) {
      monitor.reconcile();
      await setImmediate();
    }
    expect(probeRemoteProcess).toHaveBeenCalled();
    expect(f.state().human_actions[0]?.status).toBe("open");
    expect(owner()?.status).toBe("active");
    expect(f.store.verifyToken(token.token)).toBeDefined();
    expect(
      f.state().events.some((e) => e.type === "remote_worker_reboot_confirmed"),
    ).toBe(false);
  },
);
