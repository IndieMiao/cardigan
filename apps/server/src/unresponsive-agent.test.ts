import type { Assignment, Run, Runtime } from "@cardigan/domain";
import {
  acknowledgeRun,
  dispatchRun,
  hostOpsPending,
  postComment,
  queueRun,
} from "@cardigan/domain";
import * as host from "@cardigan/host";
import { PROJECT_EVENT_STREAM } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { setup as stalls } from "../test-support/dispatch-stalls.js";
import { Dispatcher, type DispatcherOptions } from "./dispatch.js";

// C-730 (sensen A-210/A-234/A-289, mac-mini): the Agent CLI exited, its
// terminal stayed live with only the wrapper left. Every idle retirement was
// withdrawn with probe_invalid (the idle owner no longer serves its CLI), the
// C-672 proof never fired, and new work waited in awaiting_dispatch until a
// human ran `cardigan assignment stop`. Host Ops could not help: its restart
// and cancel only accepted local Assignments.

const fixtures: ReturnType<typeof dispatchFixture>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of fixtures.splice(0)) f.close();
});

function setup(machine: "worker" | "local") {
  const f =
    machine === "local"
      ? dispatchFixture()
      : dispatchFixture("worker", "none", "darwin");
  fixtures.push(f);
  const target = f.create();
  f.session(target.assignment);
  const owner = () =>
    f.state().assignments.find((a) => a.id === target.assignment.id)!;
  const patch = (value: Partial<Assignment>) => {
    const current = owner();
    f.store.uow.run((tx) =>
      tx.assignments.put(f.project, { ...current, ...value } as Assignment),
    );
  };
  // The last sign of life of the Agent: its finished Run and MCP call.
  patch({
    last_mcp_activity_at: f.clock.now(),
    ...(machine === "local"
      ? {
          runtime_ref: {
            ...owner().runtime_ref!,
            local_process_receipt: "fixture-receipt",
          },
        }
      : {}),
  });
  const skip = () => {
    for (const card of [undefined, ...f.state().cards.map((c) => c.id)])
      f.store.advanceRouterCursor(
        f.project,
        card ?? PROJECT_EVENT_STREAM,
        f.store.getUpdates({
          project_id: f.project,
          ...(card ? { card_id: card } : {}),
        }).latest_seq,
      );
  };
  skip();
  let agentAlive = false;
  let closed = false;
  // The worker launch journal: the registered CLI's birth identity is gone,
  // still there, or the read failed (timeout, ssh error, mismatch).
  let journal: "exited" | "alive" | "unreadable" = "exited";
  const result = <T>(value: T) => ({ ok: true as const, value });
  const runtime: DispatcherOptions["runtime"] = {
    // The terminal stays live: hc only sees the wrapper program.
    status: vi.fn(async () =>
      closed
        ? {
            ok: false as const,
            error: { code: "runtime_not_found" as const, message: "gone" },
          }
        : result({
            process: "alive" as const,
            agent: "unknown" as const,
            observed_seq: 1,
          }),
    ),
    // The strict C-672 proof is not available on this worker.
    observe_agent_exit: vi.fn(async () => result(false)),
    observe_retirement: vi.fn(async () =>
      result(agentAlive && !closed ? ("alive" as const) : ("unknown" as const)),
    ),
    confirm_local_group_exit: vi.fn(async () => result(!agentAlive || closed)),
    confirm_local_exit: vi.fn(async () => result(closed)),
    retire_idle: vi.fn<NonNullable<Runtime["retire_idle"]>>(async () =>
      result({
        outcome: "withdrawn" as const,
        evidence: { stage: "probe" as const, reason: "probe_invalid" as const },
      }),
    ),
    release: vi.fn(async () => {
      closed = true;
      return result(undefined);
    }),
    wake: vi.fn(async () => result({ sent: true })),
    provision: vi.fn(),
    interrupt: vi.fn(),
    resume_or_replace: vi.fn(),
    human_entry: vi.fn(),
  };
  const startRun = vi.fn(
    async ({
      run,
      assignment,
    }: Parameters<NonNullable<DispatcherOptions["startRun"]>>[0]) => {
      closed = false;
      f.apply((s, a, p) =>
        dispatchRun(
          s,
          a,
          { run_id: run.id, runtime_ref: f.refFor(assignment) },
          p,
        ),
      );
    },
  );
  const dispatcher = new Dispatcher({
    store: f.store,
    clock: f.clock,
    runtime,
    startRun,
    snapshot: vi.fn(async () => ({
      model: "fixture",
      agent_cli_version: "1",
      launch_profile_ref: "current-profile",
      harness: "claude-code" as const,
      effort: "high",
    })),
  });
  const comment = () =>
    f.apply((s, a, p) =>
      postComment(
        s,
        a,
        {
          card_id: target.card.id,
          work_item_id: target.item.id,
          body: "Read updates",
        },
        p,
      ),
    );
  // Remote: the substituted worker evidence (the real one is covered in
  // packages/host unresponsive-proof.test.ts). Local: the kernel receipt checks.
  const proof: host.UnresponsiveProof =
    machine === "local"
      ? host.workerProof
      : {
          agent: async (rt, _state, a, ref) => {
            const seen = await rt.observe_retirement!(ref, {
              project_id: f.project,
              assignment_id: a.id,
            });
            if (!seen.ok) return "unknown";
            if (seen.value === "alive" || journal === "alive") return "alive";
            return journal === "exited" ? "gone" : "unknown";
          },
          sessionGone: async () => closed && journal === "exited",
        };
  const replaced = () =>
    f
      .state()
      .events.filter((e) => e.type === "session_replaced")
      .map((e) => e.payload);
  /** One maintenance pass a minute; returns the minutes until a release. */
  const maintain = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      await host.upgradeIdleAssignmentRoles(
        f.store,
        f.project,
        runtime,
        f.clock,
        proof,
      );
      if (replaced().length) return i;
      f.advance(60_000);
    }
    return undefined;
  };
  return {
    ...f,
    target,
    owner,
    runtime,
    dispatcher,
    startRun,
    comment,
    replaced,
    maintain,
    unreadable: () => {
      journal = "unreadable";
    },
    agentAlive: () => {
      journal = "alive";
      agentAlive = true;
    },
  };
}

test.each(["worker", "local"] as const)(
  "%s: after three probe_invalid withdrawals the terminal is closed, the session settled and new work starts a new session",
  async (machine) => {
    const f = setup(machine);
    const old = f.owner().runtime_ref;
    f.advance(61 * 60_000);
    const minutes = await f.maintain(15);
    expect(minutes).toBeDefined();
    expect(minutes).toBeLessThanOrEqual(6);
    expect(f.runtime.retire_idle).toHaveBeenCalledTimes(3);
    expect(f.runtime.release).toHaveBeenCalledExactlyOnceWith(old, {
      force: true,
    });
    expect(f.replaced()).toMatchObject([
      {
        reason: "agent_unresponsive",
        trigger: "probe_invalid",
        probe_invalid: 3,
        old_runtime_ref: old,
      },
    ]);
    expect(f.owner()).toMatchObject({ runtime_ref: null });
    expect(f.owner().idle_retirement).toBeUndefined();
    // The card timeline says what happened.
    expect(
      f.store.uow
        .read((tx) => tx.timeline.list(f.project, f.target.card.id))
        .map((t) => t.body),
    ).toContainEqual(expect.stringContaining("连续 3 次未取得有效进程身份"));
    // New work starts a fresh session; nothing is typed into the old one.
    f.comment();
    await f.dispatcher.tick([f.project]);
    expect(f.startRun).toHaveBeenCalledOnce();
    expect(f.runtime.wake).not.toHaveBeenCalled();
  },
);

test.each(["worker", "local"] as const)(
  "%s: a live Agent CLI keeps its session however often retirement is withdrawn",
  async (machine) => {
    const f = setup(machine);
    f.agentAlive();
    const old = f.owner().runtime_ref;
    f.advance(61 * 60_000);
    expect(await f.maintain(20)).toBeUndefined();
    expect(
      (f.runtime.retire_idle as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThanOrEqual(3);
    expect(f.runtime.release).not.toHaveBeenCalled();
    expect(f.replaced()).toEqual([]);
    expect(f.owner().runtime_ref).toEqual(old);
  },
);

test("a failed or timed-out worker read is never taken as an exit, and the probes back off", async () => {
  // V-3320: e.g. Godot import load on mac-mini: ps and the worker helper
  // time out while the CLI is alive with uncommitted changes.
  const f = setup("worker");
  f.unreadable();
  const old = f.owner().runtime_ref;
  f.advance(61 * 60_000);
  expect(await f.maintain(40)).toBeUndefined();
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.replaced()).toEqual([]);
  expect(f.owner().runtime_ref).toEqual(old);
  // Refused at 3 withdrawals, then again after 5, 10 and 20 minutes.
  expect(
    (f.runtime.observe_retirement as ReturnType<typeof vi.fn>).mock.calls
      .length,
  ).toBeLessThanOrEqual(4);
});

test("an MCP call after the withdrawals is a sign of life and restarts the count", async () => {
  const f = setup("worker");
  f.advance(61 * 60_000);
  // Two withdrawals (retry after 1 and 2 minutes), then the Agent answers.
  await f.maintain(2);
  const current = f.owner();
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, {
      ...current,
      last_mcp_activity_at: f.clock.now(),
    }),
  );
  f.advance(60_000);
  await f.maintain(3);
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.replaced()).toEqual([]);
});

// Host Ops: restart and cancel on a remote managed Assignment.

function remote(cliAlive = false, journal: "exited" | "unreadable" = "exited") {
  const f = stalls("worker", {
    // The substituted worker evidence (see unresponsive-proof.test.ts).
    unresponsiveProof: {
      agent: async (rt, _state, a, ref) => {
        const seen = await rt.observe_retirement!(ref, {
          project_id: f.project,
          assignment_id: a.id,
        });
        if (!seen.ok) return "unknown";
        if (seen.value === "alive") return "alive";
        return journal === "exited" ? "gone" : "unknown";
      },
      sessionGone: async (rt, _state, _a, ref) => {
        const seen = await rt.status(ref);
        return seen.ok && seen.value.process === "exited";
      },
    },
  });
  f.runtime.observe_retirement = vi.fn(async (ref) => {
    const seen = await f.runtime.status(ref);
    return {
      ok: true as const,
      value:
        seen.ok && seen.value.process === "exited"
          ? ("exited" as const)
          : cliAlive
            ? ("alive" as const)
            : ("unknown" as const),
    };
  });
  const owner = () =>
    f.state().assignments.find((a) => a.id === f.target.assignment.id)!;
  const execute = (
    tool: "host_ops_restart_assignment" | "host_ops_cancel_run",
    target_id: string,
    reason = "Agent 进程已退出，终端残留",
  ) =>
    f.service.tools.execute(f.context, tool, {
      target_id,
      reason,
      idempotency_key: `${tool}:${target_id}:${reason}`,
    });
  return { ...f, owner, execute };
}

test("Host Ops restart of a remote Assignment whose Agent is gone closes the terminal and new work resumes", async () => {
  const f = remote();
  const old = f.owner().runtime_ref;
  const result = await f.execute("host_ops_restart_assignment", f.owner().id);
  expect(result).toMatchObject({
    assignment_id: f.owner().id,
    result: "session_released",
  });
  expect(f.runtime.release).toHaveBeenCalledExactlyOnceWith(old, {
    force: true,
  });
  expect(f.owner()).toMatchObject({ runtime_ref: null });
  expect(
    f
      .state()
      .events.filter((e) => e.type === "session_replaced")
      .map((e) => e.payload),
  ).toMatchObject([
    {
      reason: "agent_unresponsive",
      trigger: "host_ops",
      requested_by: f.ops.id,
      tool: "host_ops_restart_assignment",
      old_runtime_ref: old,
    },
  ]);
  // Idempotent: the same request returns the same result, nothing more.
  expect(await f.execute("host_ops_restart_assignment", f.owner().id)).toEqual(
    result,
  );
  expect(f.runtime.release).toHaveBeenCalledOnce();
  f.comment();
  await new Dispatcher(f.options).tick([f.project]);
  expect(f.options.startRun).toHaveBeenCalledOnce();
});

function queue(f: ReturnType<typeof remote>) {
  const id = f.owner().id;
  return f.apply((s, a, p) =>
    queueRun(
      s,
      a,
      {
        assignment_id: id,
        model: "fixture",
        agent_cli_version: "fixture",
      },
      p,
    ),
  ) as Run;
}

test("Host Ops cancel of a dispatched remote Run releases the stale session and cancels that Run", async () => {
  const f = remote();
  const run = queue(f);
  const ref = f.owner().runtime_ref!;
  f.apply((s, a, p) =>
    dispatchRun(s, a, { run_id: run.id, runtime_ref: ref }, p),
  );
  const result = await f.execute("host_ops_cancel_run", run.id);
  expect(result).toMatchObject({
    assignment_id: f.owner().id,
    run_id: run.id,
    result: "session_released",
  });
  expect(f.state().runs.find((r) => r.id === run.id)).toMatchObject({
    status: "cancelled",
  });
  expect(f.owner()).toMatchObject({ runtime_ref: null });
});

test("C-759: Host Ops cancels a queued, never-started Run directly and leaves the live session alone", async () => {
  // The previous turn's session is still live (its Agent even answers alive).
  const f = remote(true);
  const old = f.owner().runtime_ref;
  const run = queue(f);
  const result = await f.execute("host_ops_cancel_run", run.id);
  expect(result).toMatchObject({
    assignment_id: f.owner().id,
    run_id: run.id,
    result: "queued_run_cancelled",
  });
  expect(f.state().runs.find((r) => r.id === run.id)).toMatchObject({
    status: "cancelled",
  });
  // No terminal was touched; the session and its credentials stay.
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.owner().runtime_ref).toEqual(old);
  const audit = f
    .state()
    .events.filter((e) => e.type === "host_ops_action_taken");
  expect(audit.map((e) => e.payload)).toMatchObject([
    {
      tool: "host_ops_cancel_run",
      target_id: run.id,
      result: "queued_run_cancelled",
    },
  ]);
  // An audit record, never a pending execution that would fence the session.
  expect(hostOpsPending(f.state().events, f.owner().id)).toBe(false);
  // Idempotent replay.
  expect(await f.execute("host_ops_cancel_run", run.id)).toEqual(result);
});

test("C-759: a dispatched remote Run whose Agent is alive stays protected (agent_alive)", async () => {
  const f = remote(true);
  const old = f.owner().runtime_ref!;
  const run = queue(f);
  f.apply((s, a, p) =>
    dispatchRun(s, a, { run_id: run.id, runtime_ref: old }, p),
  );
  await expect(f.execute("host_ops_cancel_run", run.id)).rejects.toMatchObject({
    code: "illegal_transition",
    message: expect.stringContaining("worker 显示 Agent 进程仍在运行"),
  });
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.owner().runtime_ref).toEqual(old);
  expect(f.state().runs.find((r) => r.id === run.id)?.status).toBe(
    "dispatched",
  );
});

test("Host Ops never closes the terminal of a remote Agent that is still running", async () => {
  const f = remote(true);
  const old = f.owner().runtime_ref;
  await expect(
    f.execute("host_ops_restart_assignment", f.owner().id),
  ).rejects.toMatchObject({
    message: expect.stringContaining("worker 显示 Agent 进程仍在运行"),
  });
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.owner().runtime_ref).toEqual(old);
});

test("Host Ops does not close a remote terminal on an unreadable worker journal or without a reason", async () => {
  const f = remote(false, "unreadable");
  const old = f.owner().runtime_ref;
  await expect(
    f.execute("host_ops_restart_assignment", f.owner().id),
  ).rejects.toMatchObject({
    message: expect.stringContaining("无法从 worker 确认 Agent 进程状态"),
  });
  const g = remote();
  await expect(
    g.execute("host_ops_restart_assignment", g.owner().id, " "),
  ).rejects.toBeDefined();
  for (const x of [f, g]) expect(x.runtime.release).not.toHaveBeenCalled();
  expect(f.owner().runtime_ref).toEqual(old);
});

// C-887 (sensen A-1371, mac-mini): the Agent stayed alive at an empty editor
// while its Run went silent and the observation stayed unknown. Restart and
// cancel were refused; only a human could end the process by PID.
function silent(agent: "unknown" | "working" = "unknown") {
  const f = remote(true);
  const ref = f.owner().runtime_ref!;
  const run = queue(f);
  f.apply((s, a, p) =>
    dispatchRun(s, a, { run_id: run.id, runtime_ref: ref }, p),
  );
  const original = vi.mocked(f.runtime.status).getMockImplementation()!;
  vi.mocked(f.runtime.status).mockImplementation(async (r) => {
    const seen = await original(r);
    return seen.ok && seen.value.process === "alive"
      ? { ok: true, value: { ...seen.value, agent } }
      : seen;
  });
  const card = f.target.card.id;
  f.event(
    "run_inactive",
    { assignment_id: f.owner().id, run_id: run.id },
    undefined,
    card,
  );
  const runOf = () => f.state().runs.find((r) => r.id === run.id)!;
  return { ...f, ref, run, runOf };
}

test("C-887: a remote Run reported inactive and silent for 30 minutes is released although its Agent is alive", async () => {
  const f = silent();
  f.advance(29 * 60_000);
  // Too early: refused with the time it becomes possible, nothing closed.
  await expect(
    f.execute("host_ops_cancel_run", f.run.id, "会话停在空输入框"),
  ).rejects.toMatchObject({
    code: "illegal_transition",
    message: expect.stringMatching(
      /worker 显示 Agent 进程仍在运行.*静默满 30 分钟.*当前已静默 29 分钟/su,
    ),
  });
  expect(f.runtime.release).not.toHaveBeenCalled();
  f.advance(60_000);
  const result = await f.execute("host_ops_cancel_run", f.run.id);
  expect(result).toMatchObject({
    run_id: f.run.id,
    result: "session_released",
    message: expect.stringContaining("静默 30 分钟"),
  });
  // Closed first, exit proven, then settled: never two sessions at once.
  expect(f.runtime.release).toHaveBeenCalledExactlyOnceWith(f.ref, {
    force: true,
  });
  expect(f.owner()).toMatchObject({ runtime_ref: null });
  expect(f.runOf().status).toBe("cancelled");
  const replaced = f
    .state()
    .events.filter((e) => e.type === "session_replaced");
  expect(replaced.map((e) => e.payload)).toMatchObject([
    {
      trigger: "host_ops",
      tool: "host_ops_cancel_run",
      run_id: f.run.id,
      silent_ms: 30 * 60_000,
      old_runtime_ref: f.ref,
    },
  ]);
});

test("C-887: an unproven exit, a working Agent or a sign of life keeps the silent session", async () => {
  // The terminal is closed but the session is not proven gone.
  const f = silent();
  f.advance(31 * 60_000);
  vi.mocked(f.runtime.release).mockImplementation(async () => ({
    ok: true,
    value: undefined,
  }));
  await expect(
    f.execute("host_ops_restart_assignment", f.owner().id),
  ).rejects.toMatchObject({
    message: expect.stringContaining("未能确认会话退出"),
  });
  expect(f.owner().runtime_ref).toEqual(f.ref);
  expect(f.runOf().status).toBe("dispatched");
  expect(f.state().events.some((e) => e.type === "session_replaced")).toBe(
    false,
  );
  // hc reports the Agent working: the terminal is never closed.
  const g = silent("working");
  g.advance(31 * 60_000);
  await expect(
    g.execute("host_ops_restart_assignment", g.owner().id),
  ).rejects.toMatchObject({
    message: expect.stringContaining("Agent 正在工作或等待输入"),
    details: { reason: "agent_active" },
  });
  expect(g.runtime.release).not.toHaveBeenCalled();
  // An MCP call restarts the silence.
  const h = silent();
  h.advance(31 * 60_000);
  const owner = h.owner();
  h.store.uow.run((tx) =>
    tx.assignments.put(h.project, {
      ...owner,
      last_mcp_activity_at: h.clock.now(),
    }),
  );
  await expect(
    h.execute("host_ops_restart_assignment", h.owner().id),
  ).rejects.toMatchObject({
    message: expect.stringContaining("当前已静默 0 分钟"),
  });
  expect(h.runtime.release).not.toHaveBeenCalled();
  expect(h.owner().runtime_ref).toEqual(h.ref);
});

// C-759: the previous turn ended, the CLI reports `done` and its session
// stays live while a queued Run waits (sensen A-461, cardigan-ci).
function idle(agent: "done" | "working" | "unknown" = "done") {
  const f = remote(true);
  const original = vi.mocked(f.runtime.status).getMockImplementation()!;
  let state: "done" | "working" | "unknown" = agent;
  vi.mocked(f.runtime.status).mockImplementation(async (ref) => {
    const seen = await original(ref);
    return seen.ok && seen.value.process === "alive"
      ? { ok: true, value: { ...seen.value, agent: state } }
      : seen;
  });
  const stop = (reason = "空闲会话挡着排队 Run") =>
    f.service.tools.execute(f.context, "host_ops_stop_assignment", {
      target_id: f.owner().id,
      reason,
      idempotency_key: `stop:${f.owner().id}:${reason}`,
    });
  return {
    ...f,
    stop,
    set agent(value: "done" | "working" | "unknown") {
      state = value;
    },
  };
}

test("C-759: Host Ops stops an idle session of an ended turn like assignment stop; the queued Run starts in a new session", async () => {
  const f = idle();
  const old = f.owner().runtime_ref;
  const run = queue(f);
  const result = await f.stop();
  expect(result).toMatchObject({
    assignment_id: f.owner().id,
    result: "session_stopped",
    basis: "agent_done",
  });
  expect(f.runtime.release).toHaveBeenCalledExactlyOnceWith(old, {
    force: true,
  });
  expect(f.owner()).toMatchObject({ runtime_ref: null });
  // No Run was queued or cancelled; the waiting one is kept.
  expect(
    f
      .state()
      .runs.filter(
        (r) => r.assignment_id === f.owner().id && r.status === "queued",
      )
      .map((r) => r.id),
  ).toEqual([run.id]);
  expect(
    f
      .state()
      .events.filter((e) => e.type === "session_replaced")
      .map((e) => e.payload),
  ).toMatchObject([
    {
      reason: "idle_session_stopped",
      trigger: "host_ops",
      tool: "host_ops_stop_assignment",
      requested_by: f.ops.id,
      cancelled_run_ids: [],
      old_runtime_ref: old,
    },
  ]);
  // Idempotent replay, no second close.
  expect(await f.stop()).toEqual(result);
  expect(f.runtime.release).toHaveBeenCalledOnce();
  f.comment();
  await new Dispatcher(f.options).tick([f.project]);
  expect(f.options.startRun).toHaveBeenCalledOnce();
});

test("C-759: Host Ops stop is refused while the Agent works or a Run of the session is unfinished", async () => {
  const f = idle("working");
  const old = f.owner().runtime_ref!;
  queue(f);
  await expect(f.stop()).rejects.toMatchObject({
    code: "illegal_transition",
    message: expect.stringContaining("Agent 不是空闲状态"),
  });
  f.agent = "done";
  const g = idle();
  const run = queue(g);
  const ref = g.owner().runtime_ref!;
  g.apply((s, a, p) =>
    dispatchRun(s, a, { run_id: run.id, runtime_ref: ref }, p),
  );
  await expect(g.stop()).rejects.toMatchObject({
    message: expect.stringContaining("上一轮没有结束"),
  });
  for (const x of [f, g]) expect(x.runtime.release).not.toHaveBeenCalled();
  expect(f.owner().runtime_ref).toEqual(old);
  await expect(f.stop(" ")).rejects.toBeDefined();
});

/** C-838: a Claude Code session: hc never has its activity (`unknown`). */
function claudeIdle(editor: () => boolean) {
  const f = idle("unknown");
  const ended = queue(f);
  f.store.uow.run((tx) =>
    tx.runs.put(f.project, {
      ...ended,
      status: "completed",
      outcome: "completed",
      summary: "fixture",
      harness: "claude-code",
      started_at: f.clock.now(),
      finished_at: f.clock.now(),
    } as Run),
  );
  const observe_prompt = vi.fn<NonNullable<Runtime["observe_prompt"]>>(
    async () => ({ ok: true, value: editor() }),
  );
  f.runtime.observe_prompt = observe_prompt;
  // Keep the `agent` setter.
  return Object.assign(f, { observe_prompt });
}

test("C-838: Host Ops stops an ended Claude Code turn with no reported activity on its bound empty editor", async () => {
  const f = claudeIdle(() => true);
  const old = f.owner().runtime_ref!;
  const run = queue(f);
  expect(await f.stop()).toMatchObject({
    assignment_id: f.owner().id,
    result: "session_stopped",
    basis: "bound_idle_prompt",
  });
  // Read before deciding and again right before closing.
  expect(f.observe_prompt).toHaveBeenCalledTimes(2);
  expect(f.observe_prompt).toHaveBeenCalledWith(old, {
    project_id: f.project,
    assignment_id: f.owner().id,
    harness: "claude-code",
  });
  expect(f.runtime.release).toHaveBeenCalledExactlyOnceWith(old, {
    force: true,
  });
  expect(f.owner()).toMatchObject({ runtime_ref: null });
  expect(f.state().runs.find((r) => r.id === run.id)?.status).toBe("queued");
});

test("C-838: without the editor, Host Ops stop of an unknown session is refused with next steps, not the host CLI", async () => {
  const f = claudeIdle(() => false);
  queue(f);
  const refusal = await f.stop().then(
    () => undefined,
    (e: { code: string; message: string }) => e,
  );
  expect(refusal).toMatchObject({ code: "illegal_transition" });
  const message = refusal?.message ?? "";
  expect(message).toContain("读不到 Agent 的活动状态（unknown）");
  expect(message).toContain("下一步");
  expect(message).toContain("host_ops_read_diagnostics");
  expect(message).toContain("停滞巡检");
  expect(message).toContain("请 PM 在卡上点名该指派");
  expect(message).not.toContain("cardigan assignment stop");
  expect(f.runtime.release).not.toHaveBeenCalled();
  // Shown when deciding, gone right before closing: still refused.
  let calls = 0;
  const g = claudeIdle(() => ++calls === 1);
  queue(g);
  await expect(g.stop()).rejects.toMatchObject({
    code: "illegal_transition",
  });
  expect(calls).toBe(2);
  expect(g.runtime.release).not.toHaveBeenCalled();
  expect(g.owner().runtime_ref).not.toBeNull();
});

test("C-838: the editor never stops a session with a Run in flight or a reported turn", async () => {
  const f = claudeIdle(() => true);
  const run = queue(f);
  const ref = f.owner().runtime_ref!;
  f.apply((s, a, p) =>
    dispatchRun(s, a, { run_id: run.id, runtime_ref: ref }, p),
  );
  await expect(f.stop()).rejects.toMatchObject({
    message: expect.stringContaining("上一轮没有结束"),
  });
  const g = claudeIdle(() => true);
  queue(g);
  g.agent = "working";
  await expect(g.stop()).rejects.toMatchObject({
    message: expect.stringContaining("Agent 不是空闲状态（working）"),
  });
  expect(g.observe_prompt).not.toHaveBeenCalled();
  for (const x of [f, g]) expect(x.runtime.release).not.toHaveBeenCalled();
});

// C-874 (sensen C-301, A-1132 on mac-mini, 4 hours): a stop closed the
// terminal but could not prove the exit, so the reference stayed. Later the
// terminal was gone and no process was left, yet Host Ops stop refused it
// (terminal_unobserved) and restart refused the handed-off retirement:
// only a human `stop --hold` plus `start` got it moving again.
function goneTerminal(processGone: boolean) {
  let gone = processGone;
  const f = stalls("worker", {
    unresponsiveProof: {
      agent: async () => "unknown",
      sessionGone: async () => gone,
    },
  });
  const owner = () =>
    f.state().assignments.find((a) => a.id === f.target.assignment.id)!;
  const ref = owner().runtime_ref!;
  const ownerId = owner().id;
  const original = vi.mocked(f.runtime.status).getMockImplementation()!;
  let missing: "runtime_not_found" | "runtime_unavailable" =
    "runtime_not_found";
  vi.mocked(f.runtime.status).mockImplementation(async (r) =>
    r.terminal_ref === ref.terminal_ref
      ? { ok: false, error: { code: missing, message: "fixture" } }
      : original(r),
  );
  // A Run left unfinished on the dead session and a handed-off retirement.
  const run = f.apply((s, a, p) =>
    queueRun(
      s,
      a,
      {
        assignment_id: ownerId,
        model: "fixture",
        agent_cli_version: "fixture",
      },
      p,
    ),
  ) as Run;
  f.apply((s, a, p) =>
    dispatchRun(s, a, { run_id: run.id, runtime_ref: ref }, p),
  );
  const current = owner();
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, {
      ...current,
      idle_retirement: {
        phase: "stopping",
        handoff: true,
        runtime_ref: ref,
        started_at: f.clock.now(),
        threshold_minutes: 30,
        failures: 1,
      },
    } as Assignment),
  );
  const stop = (reason = "终端已不存在，worker 上无该指派进程") =>
    f.service.tools.execute(f.context, "host_ops_stop_assignment", {
      target_id: owner().id,
      reason,
      idempotency_key: `stop:${owner().id}:${reason}`,
    });
  const restart = () =>
    f.service.tools.execute(f.context, "host_ops_restart_assignment", {
      target_id: owner().id,
      reason: "stuck",
      idempotency_key: `restart:${owner().id}`,
    });
  return {
    ...f,
    owner,
    ref,
    run,
    stop,
    restart,
    set processGone(value: boolean) {
      gone = value;
    },
    set missing(value: "runtime_not_found" | "runtime_unavailable") {
      missing = value;
    },
  };
}

test("C-874: Host Ops stop settles a session whose terminal is not found and whose process is proven gone; new work starts a new session", async () => {
  const f = goneTerminal(true);
  // The deadlock this replaces: restart refuses the handed-off retirement.
  await expect(f.restart()).rejects.toMatchObject({
    message: expect.stringContaining("回收已移交"),
  });
  const result = await f.stop();
  expect(result).toMatchObject({
    assignment_id: f.owner().id,
    result: "session_stopped",
    basis: "session_gone",
    message: expect.stringContaining("原终端已不存在"),
  });
  // Nothing to close: the terminal was already gone.
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.owner()).toMatchObject({ runtime_ref: null });
  expect(f.owner().idle_retirement).toBeUndefined();
  expect(f.state().runs.find((r) => r.id === f.run.id)?.status).toBe(
    "cancelled",
  );
  expect(
    f
      .state()
      .events.filter((e) => e.type === "session_replaced")
      .map((e) => e.payload),
  ).toMatchObject([
    {
      trigger: "host_ops",
      tool: "host_ops_stop_assignment",
      exit_basis: "terminal_gone",
      cancelled_run_ids: [f.run.id],
      old_runtime_ref: f.ref,
    },
  ]);
  // Idempotent replay.
  expect(await f.stop()).toEqual(result);
  // No human hold/start: the next legal wake gets a new session.
  const ownerId = f.owner().id;
  f.apply((s, a, p) =>
    queueRun(
      s,
      a,
      {
        assignment_id: ownerId,
        model: "fixture",
        agent_cli_version: "fixture",
      },
      p,
    ),
  );
  await new Dispatcher(f.options).tick([f.project]);
  expect(f.options.startRun).toHaveBeenCalledOnce();
});

test("C-874: a missing terminal whose process is not proven gone, or an unreadable terminal, keeps the session", async () => {
  const f = goneTerminal(false);
  await expect(f.stop()).rejects.toMatchObject({
    code: "illegal_transition",
    message: expect.stringContaining("未能证实会话退出"),
  });
  expect(f.owner().runtime_ref).toEqual(f.ref);
  expect(f.owner().idle_retirement).toBeDefined();
  expect(f.state().runs.find((r) => r.id === f.run.id)?.status).toBe(
    "dispatched",
  );
  // An unreachable runtime proves nothing about the terminal.
  const g = goneTerminal(true);
  g.missing = "runtime_unavailable";
  await expect(g.stop()).rejects.toMatchObject({
    message: expect.stringContaining("读不到终端状态"),
  });
  expect(g.owner().runtime_ref).toEqual(g.ref);
  for (const x of [f, g]) expect(x.runtime.release).not.toHaveBeenCalled();
});

// C-1063 (FEY-H-10, friends-eye A-45 on cardigan-ci): the claude process
// stayed alive, R-213 had started and the session was silent for 37 minutes.
// PM decided to stop it, but Host Ops' cancel was refused as agent_alive and
// its stop as run_busy, each pointing elsewhere; the human CLI pointed back at
// Host Ops. Only killing the remote process by hand was left.
test("C-1063 FEY-H-10: after PM decides, Host Ops stops a live remote session with a started Run; without the decision both tools refuse with that next step", async () => {
  const f = remote(true);
  const worktree = {
    worktree_path: "/srv/worktrees/fixture/A-45",
    branch: "agent/C-28/W-45",
    base_sha: "b".repeat(40),
  };
  const before = f.owner();
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, { ...before, ...worktree }),
  );
  const a = f.owner();
  const ref = a.runtime_ref!;
  const run = queue(f);
  f.apply((s, actor, p) =>
    dispatchRun(s, actor, { run_id: run.id, runtime_ref: ref }, p),
  );
  f.apply(
    (s, actor, p) => acknowledgeRun(s, actor, { run_id: run.id }, p),
    f.actorFor(a),
  );
  f.advance(37 * 60_000);
  const stop = (pm_decision_entry_id?: string, reason = "PM 决定停止") =>
    f.service.tools.execute(f.context, "host_ops_stop_assignment", {
      target_id: a.id,
      reason,
      idempotency_key: `stop:${a.id}:${pm_decision_entry_id ?? "none"}`,
      ...(pm_decision_entry_id ? { pm_decision_entry_id } : {}),
    });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e: { code: string; message: string }) => e,
    );
  // Without a decision the guards hold, and each refusal names the step
  // that works instead of the other tool or the host CLI.
  const cancelled = await refusal(f.execute("host_ops_cancel_run", run.id));
  expect(cancelled).toMatchObject({ code: "illegal_transition" });
  expect(cancelled?.message).toContain("worker 显示 Agent 进程仍在运行");
  expect(cancelled?.message).toContain("当前已静默 37 分钟");
  expect(cancelled?.message).toContain("pm_decision_entry_id");
  const stopped = await refusal(stop());
  expect(stopped?.message).toContain("上一轮没有结束");
  expect(stopped?.message).toContain("pm_decision_entry_id");
  for (const message of [cancelled?.message, stopped?.message])
    expect(message).not.toContain("cardigan assignment stop");
  expect(f.runtime.release).not.toHaveBeenCalled();
  // Host Ops cannot write the decision itself.
  const own = f.apply(
    (s, actor, p) =>
      postComment(
        s,
        actor,
        { card_id: f.target.card.id, body: `停止 ${a.id}` },
        p,
      ),
    f.actorFor(f.ops),
  );
  expect(await refusal(stop(own.id))).toMatchObject({
    message: expect.stringContaining("不是 PM 或管理员写的"),
    details: { reason: "pm_decision_not_pm" },
  });
  expect(f.runtime.release).not.toHaveBeenCalled();
  // The decision is written on the card (here by the administrator).
  const decision = f.apply((s, actor, p) =>
    postComment(
      s,
      actor,
      {
        card_id: f.target.card.id,
        body: `${a.id} 的 ${run.id} 已失活，决定停止 ${a.id}`,
      },
      p,
    ),
  );
  const result = await stop(decision.id);
  expect(result).toMatchObject({
    assignment_id: a.id,
    result: "session_stopped",
    basis: "pm_decision",
  });
  // Closed first and the exit proven; the started Run is cancelled; the
  // Assignment, worktree and branch stay.
  expect(f.runtime.release).toHaveBeenCalledExactlyOnceWith(ref, {
    force: true,
  });
  expect(f.owner()).toMatchObject({
    status: "active",
    runtime_ref: null,
    ...worktree,
  });
  expect(f.state().runs.find((r) => r.id === run.id)?.status).toBe("cancelled");
  expect(
    f
      .state()
      .events.filter((e) => e.type === "session_replaced")
      .map((e) => e.payload),
  ).toMatchObject([
    {
      reason: "pm_decided_stop",
      trigger: "host_ops",
      tool: "host_ops_stop_assignment",
      requested_by: f.ops.id,
      pm_decision_entry_id: decision.id,
      cancelled_run_ids: [run.id],
      old_runtime_ref: ref,
    },
  ]);
  // Idempotent replay, no second close.
  expect(await stop(decision.id)).toEqual(result);
  expect(f.runtime.release).toHaveBeenCalledOnce();
});

test("C-1063: on a PM decision Host Ops cancels a started remote Run with its live session, only once the terminal is closed", async () => {
  const f = remote(true);
  const a = f.owner();
  const ref = a.runtime_ref!;
  const run = queue(f);
  f.apply((s, actor, p) =>
    dispatchRun(s, actor, { run_id: run.id, runtime_ref: ref }, p),
  );
  const decision = f.apply((s, actor, p) =>
    postComment(
      s,
      actor,
      { card_id: f.target.card.id, body: `决定停止 ${a.id}` },
      p,
    ),
  );
  const cancel = (key: string) =>
    f.service.tools.execute(f.context, "host_ops_cancel_run", {
      target_id: run.id,
      reason: "PM 决定停止",
      pm_decision_entry_id: decision.id,
      idempotency_key: `cancel:${run.id}:${key}`,
    });
  // The terminal could not be closed: nothing is settled.
  const close = vi.mocked(f.runtime.release).getMockImplementation()!;
  vi.mocked(f.runtime.release).mockImplementationOnce(async () => ({
    ok: false,
    error: { code: "runtime_unavailable", message: "worker unreachable" },
  }));
  await expect(cancel("first")).rejects.toMatchObject({
    code: "illegal_transition",
    message: expect.stringContaining("关闭终端失败"),
  });
  expect(f.owner().runtime_ref).toEqual(ref);
  expect(f.state().runs.find((r) => r.id === run.id)?.status).toBe(
    "dispatched",
  );
  vi.mocked(f.runtime.release).mockImplementation(close);
  expect(await cancel("second")).toMatchObject({
    assignment_id: a.id,
    run_id: run.id,
    result: "session_stopped",
    basis: "pm_decision",
  });
  expect(f.owner().runtime_ref).toBeNull();
  expect(f.state().runs.find((r) => r.id === run.id)?.status).toBe("cancelled");
  expect(
    f
      .state()
      .events.filter((e) => e.type === "session_replaced")
      .map((e) => e.payload),
  ).toMatchObject([
    {
      reason: "pm_decided_stop",
      tool: "host_ops_cancel_run",
      run_id: run.id,
      pm_decision_entry_id: decision.id,
    },
  ]);
});

// C-1063 (FEY-H-10): the managed stop behind `cardigan assignment stop` (and
// the Workbench) on a worker session whose Agent is alive and whose Run has
// started: Run cancelled, terminal closed, exit confirmed, worktree kept.
test.each(["linux", "darwin"] as const)(
  "C-1063 FEY-H-10 (%s worker): the human's managed stop ends a live remote session with a started Run and keeps the worktree",
  async (os) => {
    const f = dispatchFixture("worker", "none", os);
    fixtures.push(f);
    const target = f.create();
    const run = f.session(target.assignment, false);
    const owner = () =>
      f.state().assignments.find((a) => a.id === target.assignment.id)!;
    const worktree = {
      worktree_path: "/srv/worktrees/fixture/A-45",
      branch: "agent/C-28/W-45",
      base_sha: "b".repeat(40),
    };
    const before = owner();
    f.store.uow.run((tx) =>
      tx.assignments.put(f.project, { ...before, ...worktree }),
    );
    const ref = owner().runtime_ref!;
    expect(ref.machine_id).toBe("worker");
    expect(f.state().runs.find((r) => r.id === run.id)?.status).not.toBe(
      "completed",
    );
    f.advance(37 * 60_000);
    let closed = false;
    const result = <T>(value: T) => ({ ok: true as const, value });
    const runtime: Runtime = {
      status: vi.fn(async () =>
        result({
          process: closed ? ("exited" as const) : ("alive" as const),
          agent: "unknown" as const,
          observed_seq: 1,
        }),
      ),
      // The worker sees this exact session's claude process alive.
      observe_retirement: vi.fn(async () =>
        result(closed ? ("exited" as const) : ("alive" as const)),
      ),
      release: vi.fn(async () => {
        closed = true;
        return result(undefined);
      }),
      wake: vi.fn(),
      provision: vi.fn(),
      interrupt: vi.fn(),
      resume_or_replace: vi.fn(),
      human_entry: vi.fn(),
    };
    const stopped = await host.stopWorkItemSession({
      store: f.store,
      project_id: f.project,
      assignment_id: target.assignment.id,
      runtime,
      reason: "stopped by human",
      apply: (reduce) => f.apply(reduce),
    });
    expect(stopped).toMatchObject({
      released: true,
      aborted: true,
      held: false,
    });
    expect(runtime.release).toHaveBeenCalledExactlyOnceWith(ref, {
      force: true,
    });
    expect(f.state().runs.find((r) => r.id === run.id)?.status).toBe(
      "cancelled",
    );
    expect(owner()).toMatchObject({
      status: "active",
      runtime_ref: null,
      ...worktree,
    });
    const types = f.state().events.map((e) => e.type);
    expect(types).toContain("assignment_stop_exit_confirmed");
    expect(types).toContain("assignment_stop_released");
  },
);
