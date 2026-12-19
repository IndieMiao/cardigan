import {
  issueInstruction,
  type ProjectId,
  queueRun,
  type Run,
} from "@cardigan/domain";
import {
  DEFAULT_DONE_SESSION_RELEASE_MS,
  DEFAULT_SCARCE_SESSION_RELEASE_MS,
  scarceSessionReleaseMs,
  scarceWaiters,
  tryHostOpsLock,
} from "@cardigan/host";

import { expect, test, vi } from "vitest";
import { setup } from "../test-support/dispatch-stalls.js";
import { Dispatcher } from "./dispatch.js";

// C-910 (sensen SEN-C-519; SEN-C-467#15: A-1528 ended its Run for the
// decision Q-755, the decision was approved within 20 seconds, and its new
// R-12369 then waited about 6 minutes on A-1528's idle session holding godot
// until host operations stopped that session by hand). The stall patrol now
// releases such a session as soon as a Run queues for the scarce resource
// it holds, instead of after the 10-minute `turn_done` threshold.

type Fixture = ReturnType<typeof setup>;

function scarce(
  options: { godot?: boolean; limits?: Record<string, number> } = {},
) {
  const limits = options.limits ?? { godot: 1 };
  const f = setup("local", {
    scarceResources: ["godot"],
    resourceLimits: () => new Map(Object.entries(limits)),
  });
  f.ownTerminals();
  const original = vi.mocked(f.runtime.status).getMockImplementation()!;
  vi.mocked(f.runtime.status).mockImplementation(async (ref) => {
    const seen = await original(ref);
    return seen.ok &&
      seen.value.process === "alive" &&
      !f.working.has(ref.terminal_ref)
      ? { ok: true, value: { ...seen.value, agent: "done" } }
      : seen;
  });
  if (options.godot !== false) requireGodot(f, f.target.item.id);
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  const owner = () =>
    f.state().assignments.find((a) => a.id === f.target.assignment.id)!;
  /** One stall-patrol pass (the poll runs in the background). */
  const pass = async () => {
    await f.service.tick();
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  return { ...f, events, owner, pass };
}

function requireGodot(f: Fixture, item: string) {
  f.store.uow.run((tx) => {
    const w = tx.work_items.get(f.project, item as never)!;
    tx.work_items.put(f.project, {
      ...w,
      requirements: { capabilities: ["godot"] },
    });
  });
}

function queue(
  f: Fixture,
  assignment = f.target.assignment.id,
  trigger_event_id?: string,
) {
  return f.apply((s, a, p) =>
    queueRun(
      s,
      a,
      {
        assignment_id: assignment,
        model: "fixture",
        agent_cli_version: "fixture",
        ...(trigger_event_id ? { trigger_event_id } : {}),
      },
      p,
    ),
  ) as Run;
}

test("C-910: defaults and configuration of the scarce release grace", () => {
  expect(DEFAULT_SCARCE_SESSION_RELEASE_MS).toBe(20_000);
  expect(scarceSessionReleaseMs({})).toBe(20_000);
  expect(
    scarceSessionReleaseMs({ CARDIGAN_SCARCE_SESSION_RELEASE_MS: "0" }),
  ).toBe(0);
  expect(
    scarceSessionReleaseMs({ CARDIGAN_SCARCE_SESSION_RELEASE_MS: "45000" }),
  ).toBe(45_000);
  for (const bad of ["-1", "1.5", "x", "3600001"])
    expect(() =>
      scarceSessionReleaseMs({ CARDIGAN_SCARCE_SESSION_RELEASE_MS: bad }),
    ).toThrow();
});

test("C-910 (SEN-C-467#15): the Assignment's own Run queued for godot after a decision starts in a new session within a minute", async () => {
  const f = scarce();
  // The previous turn ended (finish_run for the decision) a while ago.
  f.advance(5 * 60_000);
  const ref = f.owner().runtime_ref;
  // The approved decision wakes the Assignment; its new Run is queued but
  // cannot use the idle session (a resource machine needs a fresh session).
  f.apply((s, a, p) =>
    issueInstruction(
      s,
      a,
      {
        card_id: f.target.card.id,
        work_item_id: f.target.item.id,
        body: "Decision approved: upload the unsigned build",
      },
      p,
    ),
  );
  const wake = f.events("instruction_issued").at(-1)!;
  const queuedAt = Date.parse(f.clock.now());
  const queued = queue(f, f.target.assignment.id, wake.id);
  // Inside the grace the dispatcher may still use the session: untouched.
  f.advance(DEFAULT_SCARCE_SESSION_RELEASE_MS - 5_000);
  await f.pass();
  expect(f.runtime.release).not.toHaveBeenCalled();
  // The next patrol pass (every 30 seconds) releases it.
  f.advance(30_000);
  await f.service.tick();
  await vi.waitFor(() =>
    expect(f.events("session_replaced")).toMatchObject([
      {
        payload: {
          assignment_id: f.owner().id,
          reason: "idle_session_stopped",
          trigger: "scarce_wait",
          waiting_run_id: queued.id,
          waiting_assignment_id: f.owner().id,
          waiting_project_id: f.project,
          resource: "godot",
          workspace: "no_worktree",
          idle_basis: "terminal_status",
          cancelled_run_ids: [],
          old_runtime_ref: ref,
        },
      },
    ]),
  );
  const replaced = f.events("session_replaced")[0]!;
  expect((replaced.payload as { waited_ms: number }).waited_ms).toBeLessThan(
    60_000,
  );
  expect(
    f.state().timeline.find((t) => t.body.includes("占着稀缺资源 godot"))?.body,
  ).toContain(`本指派排队的 ${queued.id}在等 godot`);
  expect(f.runtime.release).toHaveBeenCalledExactlyOnceWith(ref, {
    force: true,
  });
  expect(f.owner()).toMatchObject({ runtime_ref: null, status: "active" });
  const dispatcher = new Dispatcher({
    ...f.options,
    resourceLimits: () => new Map([["godot", 1]]),
  });
  try {
    await dispatcher.tick();
    await dispatcher.tick();
    console.log(
      "DEBUG",
      JSON.stringify(
        f.state().runs.filter((r) => r.assignment_id === f.owner().id),
      ),
      JSON.stringify(
        f
          .state()
          .events.slice(-6)
          .map((e) => [e.type, e.payload]),
      ),
    );
    expect(f.options.startRun).toHaveBeenCalledWith(
      expect.objectContaining({
        run: expect.objectContaining({ id: queued.id }),
      }),
    );
  } finally {
    await dispatcher.close();
  }
  const started = f.state().runs.find((r) => r.id === queued.id)!;
  expect(started.status).not.toBe("queued");
  // Queued to dispatched within one minute (vs 6–7 minutes before).
  expect(Date.parse(f.clock.now()) - queuedAt).toBeLessThan(60_000);
});

test("C-910: with nobody queued, or no scarce resource, idle sessions are kept as before", async () => {
  // Nobody queued: the idle session holding godot stays.
  const idle = scarce();
  idle.advance(DEFAULT_DONE_SESSION_RELEASE_MS + 60_000);
  await idle.pass();
  expect(idle.runtime.release).not.toHaveBeenCalled();
  expect(idle.owner().runtime_ref).not.toBeNull();
  // A queued Run without a scarce resource keeps the `turn_done` threshold.
  const plain = scarce({ godot: false });
  queue(plain);
  plain.advance(5 * 60_000);
  await plain.pass();
  expect(plain.runtime.release).not.toHaveBeenCalled();
  plain.advance(DEFAULT_DONE_SESSION_RELEASE_MS);
  await plain.service.tick();
  await vi.waitFor(() =>
    expect(plain.events("session_replaced")).toMatchObject([
      { payload: { trigger: "turn_done" } },
    ]),
  );
});

test("C-910: the fast path is off at 0; the ordinary threshold still applies", async () => {
  vi.stubEnv("CARDIGAN_SCARCE_SESSION_RELEASE_MS", "0");
  const f = scarce();
  queue(f);
  f.advance(5 * 60_000);
  await f.pass();
  expect(f.runtime.release).not.toHaveBeenCalled();
});

test("C-910: a working CLI, a Run in flight or an attached human keep the session", async () => {
  const f = scarce();
  const queued = queue(f);
  const ref = f.owner().runtime_ref!;
  // The CLI reports work.
  f.working.add(ref.terminal_ref);
  f.advance(60_000);
  await f.pass();
  expect(f.runtime.release).not.toHaveBeenCalled();
  f.working.clear();
  // A human is attached (holds the host-ops lock): not released, not handed off.
  const unlock = await tryHostOpsLock(f.store, f.project, f.owner().id);
  expect(unlock).toBeTruthy();
  f.advance(60_000);
  await f.pass();
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.events("session_release_held")).toEqual([]);
  await unlock!();
  // A Run on the session started meanwhile.
  f.store.uow.run((tx) =>
    tx.runs.put(f.project, {
      ...queued,
      status: "running",
      started_at: f.clock.now(),
    }),
  );
  f.advance(120_000);
  await f.pass();
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.owner().runtime_ref).not.toBeNull();
});

test("C-910: another Assignment's Run waiting for godot on the same machine takes the idle session's place only while a counted slot is free", async () => {
  const f = scarce();
  const ref = f.owner().runtime_ref;
  // The idle session's own work is delivered: nothing of its own waits.
  const other = f.create();
  requireGodot(f, other.item.id);
  f.advance(60_000);
  const waiting = queue(f, other.assignment.id);
  // A running Run of a third Assignment fills the only counted godot slot:
  // releasing the idle session would not help, so it stays.
  const third = f.create();
  requireGodot(f, third.item.id);
  const busy = f.session(third.assignment, false);
  f.store.uow.run((tx) =>
    tx.runs.put(f.project, {
      ...tx.runs.get(f.project, busy.id)!,
      resource_keys: ["godot"],
    }),
  );
  f.advance(60_000);
  await f.pass();
  expect(f.runtime.release).not.toHaveBeenCalled();
  // The slot frees; the Run still waits: the idle session is released for it.
  f.store.uow.run((tx) =>
    tx.runs.put(f.project, {
      ...tx.runs.get(f.project, busy.id)!,
      status: "completed",
      outcome: "completed",
      finished_at: f.clock.now(),
    }),
  );
  f.advance(31_000);
  await f.service.tick();
  await vi.waitFor(() =>
    expect(f.events("session_replaced")).toMatchObject([
      {
        payload: {
          assignment_id: f.owner().id,
          trigger: "scarce_wait",
          waiting_run_id: waiting.id,
          waiting_assignment_id: other.assignment.id,
          resource: "godot",
          old_runtime_ref: ref,
        },
      },
    ]),
  );
  expect(
    f.state().timeline.find((t) => t.body.includes("占着稀缺资源 godot"))?.body,
  ).toContain(`${other.assignment.id} 排队的 ${waiting.id}在等 godot`);
  // The third Assignment's session is idle with godot too now; the same
  // waiter (not started yet) never takes a second session.
  expect(f.runtime.release).toHaveBeenCalledOnce();
  f.advance(31_000);
  await f.pass();
  f.advance(31_000);
  await f.pass();
  expect(f.runtime.release).toHaveBeenCalledOnce();
  expect(f.events("session_replaced")).toHaveLength(1);
});

test("C-1052: a Run queued in an archived project waits for nothing and never takes another project's idle session", async () => {
  const f = scarce();
  const ref = f.owner().runtime_ref;
  const archived = "p-archived" as ProjectId;
  expect(f.store.createProject({ id: archived, name: "Archived" }).ok).toBe(
    true,
  );
  // Another Assignment's Run waiting for godot on the same machine, moved
  // into the other project: there it is the only waiter.
  const other = f.create();
  requireGodot(f, other.item.id);
  f.advance(60_000);
  const waiting = queue(f, other.assignment.id);
  f.store.uow.run((tx) => {
    const a = tx.assignments.get(f.project, other.assignment.id)!;
    tx.roles.put(archived, tx.roles.get(f.project, a)!);
    tx.cards.put(archived, tx.cards.get(f.project, other.card.id)!);
    tx.work_items.put(archived, tx.work_items.get(f.project, other.item.id)!);
    tx.assignments.put(archived, a);
    const run = tx.runs.get(f.project, waiting.id)!;
    tx.runs.put(archived, run);
    tx.runs.put(f.project, {
      ...run,
      status: "cancelled",
      finished_at: f.clock.now(),
    });
  });
  expect(f.store.setProjectArchived(archived, f.clock.now()).ok).toBe(true);
  const waiters = () =>
    f.store.uow.read((tx) => scarceWaiters(f.store, tx, ["godot"]));
  expect(waiters()).toEqual([]);
  f.advance(60_000);
  await f.pass();
  f.advance(31_000);
  await f.pass();
  expect(f.runtime.release).not.toHaveBeenCalled();
  expect(f.events("session_replaced")).toEqual([]);
  expect(f.owner().runtime_ref).toEqual(ref);
  // Restored, the same Run waits again and takes the idle session's place.
  expect(f.store.setProjectArchived(archived, null).ok).toBe(true);
  expect(waiters()).toMatchObject([
    { project_id: archived, run_id: waiting.id, resources: ["godot"] },
  ]);
  f.advance(31_000);
  await f.service.tick();
  await vi.waitFor(() =>
    expect(f.events("session_replaced")).toMatchObject([
      {
        payload: {
          assignment_id: f.owner().id,
          trigger: "scarce_wait",
          waiting_run_id: waiting.id,
          waiting_project_id: archived,
          old_runtime_ref: ref,
        },
      },
    ]),
  );
});
