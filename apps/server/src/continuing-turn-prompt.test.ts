import type { Run, Runtime, RuntimeObservation } from "@cardigan/domain";
import { postComment } from "@cardigan/domain";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { Dispatcher, type DispatcherOptions } from "./dispatch.js";

// C-922 (C-921 A-2738, R-14332, mac-mini, Claude Code): the author requested
// a precheck at 07:22:24 and ended its turn on the empty editor, Run still
// running, to wait for the bell. The precheck passed at 07:41:50; the bell was
// deferred as continuing_turn with alive/unknown (hc never gets activity from
// Claude Code), escalated to host ops at 07:51:55, and only a PM-authorized
// restart at 07:57 delivered it.

let f: ReturnType<typeof dispatchFixture>,
  target: ReturnType<typeof f.create>,
  runtime: Runtime,
  options: DispatcherOptions,
  agent: RuntimeObservation["agent"],
  kept: boolean,
  editor: boolean,
  turn: Run,
  dispatcher: Dispatcher;
beforeEach(() => {
  f = dispatchFixture();
  target = f.create();
  agent = "unknown";
  kept = false;
  editor = true;
  turn = f.session(target.assignment, false);
  harness("claude-code");
  runtime = {
    status: vi.fn(async () => ({
      ok: true as const,
      value: {
        process: "alive" as const,
        agent,
        observed_seq: 1,
        ...(kept ? { kept: true as const } : {}),
      },
    })),
    observe_prompt: vi.fn(async () => ({ ok: true as const, value: editor })),
    wake: vi.fn(async () => ({ ok: true as const, value: { sent: true } })),
    provision: async () => {
      throw new Error("use host callback");
    },
    release: vi.fn(async () => ({ ok: true as const, value: undefined })),
    interrupt: async () => ({ ok: true as const, value: undefined }),
    resume_or_replace: async () => {
      throw new Error("unused");
    },
    human_entry: async () => ({ ok: true as const, value: "fixture" }),
  };
  options = {
    store: f.store,
    runtime,
    clock: f.clock,
    deliveryLeaseMs: 1000,
    snapshot: vi.fn(async () => ({ model: "m", agent_cli_version: "v" })),
    startRun: vi.fn(async () => {
      throw new Error("a continuing turn never starts a session");
    }),
  };
  dispatcher = new Dispatcher(options);
});
afterEach(async () => {
  await dispatcher.close();
  f.close();
});

function harness(value: Run["harness"]) {
  f.store.uow.run((tx) => {
    const run = tx.runs.get(f.project, turn.id);
    if (!run) throw new Error("missing turn");
    tx.runs.put(f.project, {
      ...run,
      started_at: run.started_at ?? f.clock.now(),
      ...(value ? { harness: value } : {}),
    });
  });
}
const precheckPassed = () =>
  f.apply((s, a, p) =>
    postComment(
      s,
      a,
      {
        card_id: target.card.id,
        work_item_id: target.item.id,
        body: "作者预检查结束：passed",
      },
      p,
    ),
  );
const bell = () =>
  f.store
    .listNotifications({
      project_id: f.project,
      assignment_id: target.assignment.id,
    })
    .find((n) => n.kind === "comment");
const events = (type: string) =>
  f.state().events.filter((e) => e.type === type);
const tick = () => dispatcher.tick();

test("C-922: a running turn that ended on the bound empty editor with unknown activity takes the bell at once, in the same session", async () => {
  precheckPassed();
  await tick();
  expect(runtime.observe_prompt).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      terminal_ref: `t${target.assignment.id.slice(2)}`,
    }),
    {
      project_id: f.project,
      assignment_id: target.assignment.id,
      harness: "claude-code",
    },
  );
  expect(runtime.wake).toHaveBeenCalledOnce();
  const [, text, guard] = vi.mocked(runtime.wake).mock.calls[0] ?? [];
  expect(text).toContain(`run=${turn.id}`);
  // The adapter repeats the bound-prompt proof inside its send slot.
  expect(guard).toMatchObject({
    prompt_binding: {
      project_id: f.project,
      assignment_id: target.assignment.id,
      harness: "claude-code",
    },
  });
  expect(guard).not.toHaveProperty("if_idle");
  expect(guard).not.toHaveProperty("observed_guard");
  expect(bell()).toMatchObject({
    status: "belled",
    run_id: turn.id,
    attempts: 1,
  });
  expect(events("continuing_turn_bell_sent")).toMatchObject([
    {
      card_id: target.card.id,
      payload: {
        assignment_id: target.assignment.id,
        run_id: turn.id,
        reason: "continuing_turn",
        activity_source: "bound_idle_prompt",
        notification_ids: [bell()?.id],
      },
    },
  ]);
  expect(events("bell_wake_deferred")).toEqual([]);
  expect(runtime.release).not.toHaveBeenCalled();
  expect(options.startRun).not.toHaveBeenCalled();
  expect(f.state().runs.find((r) => r.id === turn.id)?.status).toBe("running");
});

test("C-922: a turn still working keeps the bell deferred; reads are spaced and the bell goes in within two minutes of the turn ending", async () => {
  editor = false; // "esc to interrupt", a draft or a confirmation
  precheckPassed();
  await tick();
  await tick();
  expect(runtime.observe_prompt).toHaveBeenCalledOnce();
  expect(runtime.wake).not.toHaveBeenCalled();
  expect(bell()?.status).toBe("pending");
  expect(events("bell_wake_deferred")).toMatchObject([
    {
      payload: {
        reason: "continuing_turn",
        run_id: turn.id,
        activity_source: "alive/unknown",
        notification_ids: [bell()?.id],
      },
    },
  ]);
  f.advance(29_999);
  await tick();
  expect(runtime.observe_prompt).toHaveBeenCalledOnce();
  editor = true; // the turn ends here
  f.advance(1);
  await tick();
  expect(runtime.observe_prompt).toHaveBeenCalledTimes(2);
  expect(runtime.wake).toHaveBeenCalledOnce();
  expect(bell()?.status).toBe("belled");
  expect(events("bell_wake_escalated")).toEqual([]);
  expect(events("continuing_turn_bell_sent")).toHaveLength(1);
});

test.each(["working", "blocked", "error"] as const)(
  "C-922: hc reporting %s is never overridden by an empty editor",
  async (state) => {
    agent = state;
    precheckPassed();
    await tick();
    expect(runtime.observe_prompt).not.toHaveBeenCalled();
    expect(runtime.wake).not.toHaveBeenCalled();
    expect(bell()?.status).toBe("pending");
  },
);

test("C-922: a kept terminal or a harness that reports its own activity is not read", async () => {
  kept = true;
  precheckPassed();
  await tick();
  expect(runtime.observe_prompt).not.toHaveBeenCalled();
  kept = false;
  harness("pi");
  f.advance(60_000);
  await tick();
  expect(runtime.observe_prompt).not.toHaveBeenCalled();
  expect(runtime.wake).not.toHaveBeenCalled();
  expect(bell()?.status).toBe("pending");
});

test("C-922: when the adapter's send-slot proof fails the bell stays pending under the same deadline", async () => {
  vi.mocked(runtime.wake).mockResolvedValue({
    ok: true,
    value: { sent: false, withdrawn: true },
  });
  precheckPassed();
  await tick();
  expect(runtime.wake).toHaveBeenCalledOnce();
  expect(bell()?.status).toBe("pending");
  expect(events("continuing_turn_bell_sent")).toEqual([]);
  expect(events("bell_wake_deferred")).toMatchObject([
    {
      payload: {
        reason: "continuing_turn",
        run_id: turn.id,
        notification_ids: [bell()?.id],
      },
    },
  ]);
  expect(runtime.release).not.toHaveBeenCalled();
});
