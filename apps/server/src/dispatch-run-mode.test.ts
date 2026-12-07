import {
  acknowledgeRun,
  createHostOpsAssignment,
  finishRun,
  HOST_OPS_ROLE_TOOLS,
  type MemberId,
  type RunModeSetting,
  setRunMode,
} from "@cardigan/domain";
import { persistRunModeEffect } from "@cardigan/store";
import { expect, onTestFinished, test, vi } from "vitest";
import { recoveryFixture } from "../test-support/recovery.js";
import { Dispatcher } from "./dispatch.js";
import { runModeView } from "./run-mode.js";

function fixture() {
  const f = recoveryFixture();
  onTestFinished(f.close);
  const mode = (input: Parameters<typeof setRunMode>[1]): RunModeSetting =>
    f.store.uow.run((tx) => {
      const effect = setRunMode({ kind: "human" }, input, {
        current: undefined,
        member_id: "M-1" as MemberId,
        clock: f.clock,
        ids: tx.global_ids,
      });
      if (!effect.ok) throw new Error(effect.error.message);
      persistRunModeEffect(f.store.database, tx, effect.value);
      return effect.value.setting;
    });
  const modeEvents = () =>
    f.store.uow
      .read((tx) => tx.global_events.listAfter(0))
      .filter((e) => e.type === "run_mode_changed");
  return { f, mode, modeEvents };
}

// C-896: rest delivers no bell and starts no Run; queued work goes out once
// the mode returns to normal, and nothing is lost.
test("rest holds new deliveries until normal, then sends them in order", async () => {
  const { f, mode } = fixture();
  mode({ mode: "rest" });
  f.comment();
  const dispatcher = new Dispatcher(f.options);
  await dispatcher.tick();
  await dispatcher.tick();
  expect(f.runtime.wake).not.toHaveBeenCalled();
  expect(f.options.startRun).not.toHaveBeenCalled();
  const pending = f.store.listNotifications({
    project_id: f.project,
    status: "pending",
  });
  expect(pending.length).toBeGreaterThan(0);
  mode({ mode: "slow" });
  await dispatcher.tick();
  expect(
    vi.mocked(f.options.startRun).mock.calls.length +
      vi.mocked(f.runtime.wake).mock.calls.length,
  ).toBe(1);
});

test("switching to rest does not cancel a running Run and no new one follows it", async () => {
  const { f, mode } = fixture();
  f.comment();
  const dispatcher = new Dispatcher(f.options);
  await dispatcher.tick();
  const running = f.latest();
  f.apply(
    (s, a, p) => acknowledgeRun(s, a, { run_id: running.id }, p),
    f.actorFor(f.target.assignment),
  );
  expect(f.latest().status).toBe("running");
  mode({ mode: "rest" });
  f.advance(60_000);
  await dispatcher.tick();
  await dispatcher.tick();
  expect(f.latest()).toMatchObject({ id: running.id, status: "running" });
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.runtime.interrupt).not.toHaveBeenCalled();
  f.apply(
    (s, a, p) =>
      finishRun(
        s,
        a,
        { run_id: running.id, outcome: "completed", summary: "round done" },
        p,
      ),
    f.actorFor(f.target.assignment),
  );
  f.comment();
  const delivered =
    vi.mocked(f.options.startRun).mock.calls.length +
    vi.mocked(f.runtime.wake).mock.calls.length;
  await dispatcher.tick();
  await dispatcher.tick();
  expect(
    vi.mocked(f.options.startRun).mock.calls.length +
      vi.mocked(f.runtime.wake).mock.calls.length,
  ).toBe(delivered);
  expect(f.latest().id).toBe(running.id);
});

test("a due restore time returns to normal once, with a system event", async () => {
  const { f, mode, modeEvents } = fixture();
  mode({
    mode: "rest",
    until: new Date(Date.parse(f.clock.now()) + 60_000).toISOString(),
  });
  f.comment();
  const dispatcher = new Dispatcher(f.options);
  await dispatcher.tick();
  expect(f.options.startRun).not.toHaveBeenCalled();
  f.advance(60_000);
  await dispatcher.tick();
  await dispatcher.tick();
  expect(
    vi.mocked(f.options.startRun).mock.calls.length +
      vi.mocked(f.runtime.wake).mock.calls.length,
  ).toBe(1);
  expect(modeEvents().map((e) => [e.actor.kind, e.payload])).toEqual([
    [
      "human",
      expect.objectContaining({ from: "normal", to: "rest", reason: "manual" }),
    ],
    [
      "system",
      {
        member_id: null,
        from: "rest",
        to: "normal",
        until: expect.any(String),
        patrol_interval_minutes: null,
        reason: "expired",
      },
    ],
  ]);
  expect(runModeView(f.store, f.clock.now(), 30 * 60_000)).toMatchObject({
    mode: "normal",
    until: null,
    patrol_interval_minutes: 30,
    updated_by: null,
  });
});

function withHostOps() {
  const fx = fixture();
  const { f } = fx;
  f.store.uow.run((tx) =>
    tx.roles.put(f.project, {
      role_id: "host_ops",
      role_version: 1,
      allowed_tools: HOST_OPS_ROLE_TOOLS,
      capabilities: [],
    }),
  );
  const ops = f.apply((s, a, p) =>
    createHostOpsAssignment(s, a, {}, p),
  ).assignment;
  const patrols = () =>
    f
      .state()
      .events.filter(
        (e) =>
          e.type === "host_ops_patrol_due" &&
          (e.payload as { assignment_id?: string }).assignment_id === ops.id,
      ).length;
  return { ...fx, patrols };
}

test("slow stretches the host-ops patrol to its configured interval", async () => {
  const { f, mode, patrols } = withHostOps();
  mode({ mode: "slow", patrol_interval_minutes: 60 });
  const dispatcher = new Dispatcher(f.options);
  f.advance(31 * 60_000);
  await dispatcher.tick();
  expect(patrols()).toBe(0);
  expect(runModeView(f.store, f.clock.now(), 30 * 60_000)).toMatchObject({
    mode: "slow",
    patrol_interval_minutes: 60,
  });
  f.advance(29 * 60_000);
  await dispatcher.tick();
  expect(patrols()).toBe(1);
});

test("rest pauses the host-ops patrol; normal resumes it", async () => {
  const { f, mode, patrols } = withHostOps();
  mode({ mode: "rest" });
  const dispatcher = new Dispatcher(f.options);
  f.advance(5 * 60 * 60_000);
  await dispatcher.tick();
  expect(patrols()).toBe(0);
  expect(runModeView(f.store, f.clock.now(), 30 * 60_000)).toMatchObject({
    mode: "rest",
    patrol_interval_minutes: null,
  });
  mode({ mode: "normal" });
  await dispatcher.tick();
  expect(patrols()).toBe(1);
});
