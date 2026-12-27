import type { Assignment } from "@cardigan/domain";
import { stopWorkItemAssignment } from "@cardigan/domain";
import { expect, test, vi } from "vitest";
import { setup as stalls } from "../test-support/dispatch-stalls.js";
import { Dispatcher } from "./dispatch.js";

// C-1092 (FEY-H-27, friends-eye A-244 on cardigan-ci): the inactivity stop
// reclaimed a remote session, its runtime stayed `unknown`, every dispatch
// failed and Host Ops restart was refused with "Target must be a local
// managed Assignment". Only releasing the Assignment and reassigning helped.

function remote(
  options: { agentAlive?: boolean; sessionGone?: () => boolean } = {},
) {
  const f = stalls("worker", {
    // The substituted worker evidence (see unresponsive-proof.test.ts).
    unresponsiveProof: {
      agent: async () => (options.agentAlive ? "alive" : "unknown"),
      sessionGone: async (rt, _state, _a, ref) => {
        const seen = await rt.status(ref);
        return (
          seen.ok &&
          seen.value.process === "exited" &&
          (options.sessionGone?.() ?? true)
        );
      },
    },
  });
  f.runtime.observe_retirement = vi.fn(async () => ({
    ok: true as const,
    value: options.agentAlive ? ("alive" as const) : ("unknown" as const),
  }));
  const owner = () =>
    f.state().assignments.find((a) => a.id === f.target.assignment.id)!;
  const patch = (value: Partial<Assignment>) => {
    const current = owner();
    f.store.uow.run((tx) =>
      tx.assignments.put(f.project, { ...current, ...value } as Assignment),
    );
  };
  const execute = (target_id = owner().id, reason = "运行时停在 unknown") =>
    f.service.tools.execute(f.context, "host_ops_restart_assignment", {
      target_id,
      reason,
      idempotency_key: `restart:${target_id}:${reason}`,
    });
  const events = (type: string) =>
    f
      .state()
      .events.filter((e) => e.type === type)
      .map((e) => e.payload);
  return { ...f, owner, patch, execute, events };
}

test("a remote runtime left unknown without a terminal is settled and a new session starts", async () => {
  const f = remote();
  f.patch({ runtime_state: "unknown", runtime_ref: null });
  const result = await f.execute();
  expect(result).toMatchObject({
    assignment_id: f.owner().id,
    result: "runtime_settled",
  });
  expect(f.owner()).toMatchObject({ runtime_state: "idle", runtime_ref: null });
  expect(f.events("session_replaced")).toMatchObject([
    {
      reason: "runtime_unknown_settled",
      trigger: "host_ops",
      requested_by: f.ops.id,
      basis: "no_session",
    },
  ]);
  // Idempotent replay; nothing more is written.
  expect(await f.execute()).toEqual(result);
  expect(f.events("session_replaced")).toHaveLength(1);
  // Nothing was released: there was no terminal.
  expect(f.runtime.release).not.toHaveBeenCalled();
  // The restart woke the in-progress owner; no other bell is needed.
  expect(f.events("work_item_resume_requested")).toMatchObject([
    { assignment_id: f.owner().id, host_ops_restart: true },
  ]);
  await new Dispatcher(f.options).tick([f.project]);
  expect(f.options.startRun).toHaveBeenCalledOnce();
  expect(f.owner().runtime_state).toBe("running");
});

test("an unknown remote runtime whose terminal exited is settled on the worker's exit proof", async () => {
  const f = remote();
  const ref = f.owner().runtime_ref!;
  // The terminal finished (hc reports it exited).
  await f.runtime.release(ref, { force: true });
  vi.mocked(f.runtime.release).mockClear();
  f.patch({ runtime_state: "unknown" });
  expect(await f.execute()).toMatchObject({ result: "runtime_settled" });
  expect(f.owner()).toMatchObject({ runtime_state: "idle", runtime_ref: null });
  expect(f.events("session_replaced")).toMatchObject([
    { basis: "exit_proven", old_runtime_ref: ref },
  ]);
  expect(f.runtime.release).not.toHaveBeenCalled();
});

test("without the worker's exit proof the unknown runtime is kept and the refusal names the next step", async () => {
  const f = remote({ sessionGone: () => false });
  const ref = f.owner().runtime_ref!;
  await f.runtime.release(ref, { force: true });
  f.patch({ runtime_state: "unknown" });
  await expect(f.execute()).rejects.toMatchObject({
    code: "illegal_transition",
    details: { reason: "exit_unconfirmed" },
    message: expect.stringMatching(
      /worker 未能确认.*重试本工具.*cardigan assignment stop A-\d+ 再 cardigan assignment start/su,
    ),
  });
  expect(f.owner()).toMatchObject({
    runtime_state: "unknown",
    runtime_ref: ref,
  });
  expect(f.events("session_replaced")).toEqual([]);
});

test("a live remote session is never settled: no second executor", async () => {
  const f = remote({ agentAlive: true });
  const ref = f.owner().runtime_ref!;
  f.patch({ runtime_state: "unknown" });
  await expect(f.execute()).rejects.toMatchObject({
    message: expect.stringContaining("worker 显示 Agent 进程仍在运行"),
  });
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.owner()).toMatchObject({
    runtime_state: "unknown",
    runtime_ref: ref,
  });
  // A started Run without a terminal reference may still be executing.
  const g = remote();
  g.session(g.owner(), false);
  g.patch({ runtime_state: "unknown", runtime_ref: null });
  await expect(g.execute()).rejects.toMatchObject({
    details: { reason: "run_busy" },
    message: expect.stringContaining("已开始或正在启动的 Run"),
  });
  expect(g.owner().runtime_state).toBe("unknown");
});

test("a human stop is left to the human, with the commands to run", async () => {
  const f = remote();
  const id = f.owner().id;
  f.patch({ runtime_state: "unknown", runtime_ref: null });
  f.apply((s, a, p) =>
    stopWorkItemAssignment(
      {
        ...s,
        // Record the pause without settling, as a stop before C-1092 did.
        runs: s.runs.map((r) => ({ ...r, status: "running" as const })),
      },
      a,
      { assignment_id: id, reason: "paused", hold: true },
      p,
    ),
  );
  f.patch({ runtime_state: "unknown", runtime_ref: null });
  await expect(f.execute()).rejects.toMatchObject({
    details: { reason: "stopped_by_human" },
    message: expect.stringMatching(
      /cardigan assignment stop A-\d+.*再 cardigan assignment start A-\d+/su,
    ),
  });
  expect(f.owner().runtime_state).toBe("unknown");
});
