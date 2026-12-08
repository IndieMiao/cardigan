import type { Assignment, Run, Runtime } from "@cardigan/domain";
import { afterEach, expect, test, vi } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { Dispatcher } from "./dispatch.js";
import type { ModelRefusalRecovery } from "./dispatch-model-refusal.js";

const fixtures: ReturnType<typeof dispatchFixture>[] = [];
const dispatchers: Dispatcher[] = [];
afterEach(async () => {
  for (const d of dispatchers.splice(0)) await d.close();
  for (const f of fixtures.splice(0)) f.close();
  vi.restoreAllMocks();
});
const settle = async () => {
  for (let i = 0; i < 30; i++)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

/**
 * C-924 field case (SEN-C-547 A-1700): Claude Code shows "API Error: Opus
 * 5.5's safeguards flagged this message … Details: [reasoning_extraction]"
 * at its empty editor and the Run stays running.
 */
function refused() {
  const f = dispatchFixture();
  fixtures.push(f);
  const { assignment, item } = f.create();
  const run = f.session(assignment, false);
  f.store.uow.run((tx) =>
    tx.runs.put(f.project, {
      ...tx.runs.get(f.project, run.id)!,
      harness: "claude-code",
    }),
  );
  const a = f.state().assignments.find((x) => x.id === assignment.id)!;
  const live = new Set([a.runtime_ref!.terminal_ref]);
  const refusing = new Set([a.runtime_ref!.terminal_ref]);
  const reads = vi.fn<NonNullable<Runtime["observe_model_refusal"]>>(
    async (ref) => ({
      ok: true,
      value: refusing.has(ref.terminal_ref) ? "reasoning_extraction" : null,
    }),
  );
  const runtime = {
    status: vi.fn<Runtime["status"]>(async (ref) => ({
      ok: true,
      value: {
        process: live.has(ref.terminal_ref) ? "alive" : "exited",
        agent: "idle",
        observed_seq: 1,
      },
    })),
    observe_prompt: vi.fn(async () => ({ ok: true as const, value: false })),
    observe_model_refusal: reads,
    wake: vi.fn(async () => ({ ok: true, value: { sent: false } })),
    release: vi.fn<Runtime["release"]>(async (ref) => {
      live.delete(ref.terminal_ref);
      refusing.delete(ref.terminal_ref);
      return { ok: true, value: undefined };
    }),
  } as unknown as Runtime;
  const d = new Dispatcher({
    store: f.store,
    runtime,
    clock: f.clock,
    snapshot: async () => ({ model: "fixture", agent_cli_version: "fixture" }),
    inactiveCancelAfterMs: 60 * 60_000,
  });
  dispatchers.push(d);
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  const tick = async () => {
    await d.tick();
    await settle();
    await (
      d as unknown as { modelRefusal: ModelRefusalRecovery }
    ).modelRefusal.drain();
    await settle();
  };
  const current = () =>
    f.state().runs.find((r) => r.id === run.id) as Run | undefined;
  const owner = () =>
    f.state().assignments.find((x) => x.id === a.id) as Assignment;
  return {
    f,
    a,
    run,
    item,
    runtime,
    reads,
    refusing,
    tick,
    events,
    current,
    owner,
  };
}

test("C-924: a refused session is ended and rerun in a fresh session within minutes, not after the inactivity grace", async () => {
  const t = refused();
  // Not yet quiet long enough: the screen is not read.
  t.f.advance(60_000);
  await t.tick();
  expect(t.reads).not.toHaveBeenCalled();
  t.f.advance(70_000);
  await t.tick();
  // Detection, then the recheck right before the release.
  expect(t.reads).toHaveBeenCalledTimes(2);
  expect(t.events("model_refusal_detected")[0]?.payload).toMatchObject({
    run_id: t.run.id,
    category: "reasoning_extraction",
    action: "rerun",
  });
  expect(t.runtime.release).toHaveBeenCalledOnce();
  expect(t.current()).toMatchObject({ status: "cancelled" });
  expect(t.owner().runtime_ref).toBeNull();
  // Worktree and branch belong to the Assignment and stay.
  expect(t.owner().worktree_path).toBe(t.a.worktree_path);
  expect(t.events("model_refusal_stop_finished")).toHaveLength(1);
  expect(t.events("work_item_resume_requested").at(-1)?.payload).toMatchObject({
    model_refusal: true,
    category: "reasoning_extraction",
  });
  // The new Run starts a fresh session for the same work item.
  await t.tick();
  const next = t.f
    .state()
    .runs.filter((r) => r.assignment_id === t.a.id && r.id !== t.run.id);
  expect(next.length).toBeGreaterThan(0);
  // No inactivity alert for the refused Run.
  t.f.advance(20 * 60_000);
  await t.tick();
  expect(
    t
      .events("run_inactive")
      .filter((e) => (e.payload as { run_id: string }).run_id === t.run.id),
  ).toEqual([]);
});

test("C-924: a quiet session without a refusal on screen is left alone", async () => {
  const t = refused();
  t.refusing.clear();
  t.f.advance(3 * 60_000);
  await t.tick();
  t.f.advance(61_000);
  await t.tick();
  expect(t.reads).toHaveBeenCalledTimes(2);
  expect(t.events("model_refusal_detected")).toEqual([]);
  expect(t.runtime.release).not.toHaveBeenCalled();
  expect(t.current()?.status).toBe("running");
});
