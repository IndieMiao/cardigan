import {
  type Assignment,
  type Runtime,
  UNRESPONSIVE_STANDING_EVENTS,
} from "@cardigan/domain";
import { unresponsiveStandingPolicy } from "@cardigan/host";
import { expect, test, vi } from "vitest";
import { setup } from "../test-support/dispatch-stalls.js";

const MIN = 60_000;
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture");
  return value;
}

/**
 * C-1064 replay of FEY-H-9: PM Ops' Run R-204 is still "running", the claude
 * process and its terminal are alive at the empty prompt (activity=done) and
 * no Card MCP request has reached the server since. Before C-1064 the stall
 * row said restart_blocked=client_execution_unconfirmed and only a human
 * `pm restart --ops` recovered it.
 */
function stuckPmOps(agent: "done" | "working" = "done") {
  const f = setup();
  const created = f.pm();
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, { ...created, standing_mode: "ops" }),
  );
  const pm = required(f.state().assignments.find((a) => a.id === created.id));
  const stuck = f.session(pm, false);
  const ref = f.refFor(pm);
  const state = { agent: agent as string, exits: true };
  const exited = new Set<string>();
  vi.mocked(f.runtime.status).mockImplementation(async (r) => ({
    ok: true,
    value: exited.has(r.terminal_ref)
      ? { process: "exited", agent: "unknown", observed_seq: 2 }
      : r.terminal_ref === ref.terminal_ref
        ? {
            process: "alive",
            agent: state.agent as "done",
            observed_seq: 1,
          }
        : { process: "alive", agent: "idle", observed_seq: 1 },
  }));
  const signal = vi.fn();
  f.runtime.retire_idle = vi.fn<NonNullable<Runtime["retire_idle"]>>(
    async (r, options) => {
      if (!options.before_signal())
        return {
          ok: true,
          value: {
            outcome: "withdrawn",
            evidence: { stage: "TERM", reason: "guard_changed" },
          },
        };
      signal();
      if (!state.exits)
        return {
          ok: true,
          value: {
            outcome: "timeout",
            evidence: { stage: "TERM", reason: "still_live" },
          },
        };
      exited.add(r.terminal_ref);
      return { ok: true, value: { outcome: "exited" } };
    },
  );
  // The last Card MCP request (FEY-H-9: finish_run at 06:48:55).
  const touch = () =>
    f.store.uow.run((tx) => {
      const a = required(tx.assignments.get(f.project, pm.id));
      tx.assignments.put(f.project, {
        ...a,
        last_mcp_activity_at: f.clock.now(),
      });
    });
  touch();
  // The PM's inbox notice the stuck Run never picked up, and the system's
  // stall report on that running Run: the row FEY-H-9 showed to Ops.
  const notice = f.event("delivery_submitted", { fixture: true }, pm);
  const note = required(
    f.store
      .listNotifications({ project_id: f.project, assignment_id: pm.id })
      .find((n) => n.event_id === notice.id),
  );
  f.store.uow.run((tx) =>
    tx.events.append(f.project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(f.project),
      type: "run_inbox_stalled",
      actor: { kind: "system", project_id: f.project },
      created_at: f.clock.now(),
      payload: {
        assignment_id: pm.id,
        run_id: stuck.id,
        notification_ids: [note.id],
      },
    }),
  );
  f.skipEvents();
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  // The service starts its stall patrol in the background; wait it out.
  const poll = () =>
    (f.service as unknown as { stallPoll?: Promise<void> }).stallPoll;
  const patrol = async () => {
    f.advance(30_000);
    await f.service.tick();
    await poll();
  };
  const owner = () =>
    required(f.state().assignments.find((a) => a.id === pm.id)) as Assignment;
  return { f, pm, stuck, ref, state, signal, events, patrol, touch, owner };
}

test("defaults: 15 minutes of Card MCP silence, idle prompt seen for a minute; invalid values fail", () => {
  expect(unresponsiveStandingPolicy({})).toEqual({
    threshold_ms: 15 * MIN,
    idle_ms: MIN,
  });
  expect(
    unresponsiveStandingPolicy({ CARDIGAN_UNRESPONSIVE_STANDING_MS: "60000" })
      .threshold_ms,
  ).toBe(MIN);
  expect(() =>
    unresponsiveStandingPolicy({ CARDIGAN_UNRESPONSIVE_STANDING_IDLE_MS: "0" }),
  ).toThrow("CARDIGAN_UNRESPONSIVE_STANDING_IDLE_MS");
});

test("FEY-H-9 replay: the silent PM Ops session is stopped, its exit proved and a new session queued; nothing goes to a human", async () => {
  const { f, pm, stuck, ref, signal, events, patrol, owner } = stuckPmOps();
  expect(owner().runtime_state).toBe("running");
  f.advance(10 * MIN);
  // Ops sees the running Run blocked from any restart, as in FEY-H-9.
  expect(
    (await f.view()).dispatch_stalls.filter((s) => s.assignment_id === pm.id),
  ).toMatchObject([
    {
      kind: "running_wait",
      restart_blocked: "client_execution_unconfirmed",
      can_restart: false,
    },
  ]);
  const cursors = f.state().cursors.filter((c) => c.assignment_id === pm.id);
  const decisions = f.state().decisions;
  f.advance(4 * MIN);
  await patrol();
  expect(events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(0);
  // Past the threshold the empty prompt must hold for a minute.
  f.advance(MIN);
  await patrol();
  expect(events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(0);
  f.advance(30_000);
  await patrol();
  const [request] = events(UNRESPONSIVE_STANDING_EVENTS.restart);
  expect(request?.payload).toMatchObject({
    assignment_id: pm.id,
    run_id: stuck.id,
    observation: "alive/done",
  });
  const [taken] = events("host_ops_action_taken");
  expect(taken?.payload).toMatchObject({
    tool: "host_ops_restart_standing_pm",
    assignment_id: pm.id,
    run_id: stuck.id,
    runtime_ref: ref,
    standing_pm_stall: true,
  });
  await vi.waitFor(async () => {
    await f.service.tick();
    expect(events("host_ops_action_finished")).toHaveLength(1);
  });
  expect(signal).toHaveBeenCalledTimes(1);
  const [finished] = events("host_ops_action_finished");
  const successor = (required(finished).payload as { run_id?: string }).run_id;
  expect(successor).toBeTruthy();
  expect(events("standing_session_restarted")).toMatchObject([
    { payload: { assignment_id: pm.id, cancelled_run_ids: [] } },
  ]);
  // Same Assignment, the stuck Run cancelled, one queued successor only.
  expect(owner()).toMatchObject({ id: pm.id, status: "active" });
  const runs = f.state().runs.filter((r) => r.assignment_id === pm.id);
  expect(runs.find((r) => r.id === stuck.id)?.status).toBe("cancelled");
  expect(
    runs.filter(
      (r) => !["completed", "failed", "cancelled"].includes(r.status),
    ),
  ).toMatchObject([{ id: successor, status: "queued" }]);
  expect(f.state().cursors.filter((c) => c.assignment_id === pm.id)).toEqual(
    cursors,
  );
  expect(f.state().decisions).toEqual(decisions);
  expect(f.state().human_actions).toEqual([]);
  expect(events(UNRESPONSIVE_STANDING_EVENTS.settled)).toHaveLength(0);
  // One attempt per Run: later patrols do nothing more.
  for (let i = 0; i < 4; i++) await patrol();
  expect(events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(1);
  expect(f.runtime.wake).not.toHaveBeenCalled();
});

test("a working terminal or a session still calling Card MCP is never restarted", async () => {
  const busy = stuckPmOps("working");
  busy.f.advance(20 * MIN);
  for (let i = 0; i < 4; i++) await busy.patrol();
  expect(busy.events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(0);
  expect(busy.events("host_ops_action_taken")).toHaveLength(0);
  expect(busy.signal).not.toHaveBeenCalled();
});

test("Card MCP activity inside the threshold keeps the session", async () => {
  const live = stuckPmOps();
  for (let i = 0; i < 40; i++) {
    live.f.advance(30_000);
    if (i % 10 === 0) live.touch();
    await live.patrol();
  }
  expect(live.events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(0);
  expect(live.signal).not.toHaveBeenCalled();
});

test("a failed exit opens a human action at once with the reason; no 15-minute handoff wait", async () => {
  const { f, pm, state, events, patrol } = stuckPmOps();
  state.exits = false;
  f.advance(15 * MIN);
  await patrol();
  f.advance(30_000);
  await patrol();
  expect(events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(1);
  await vi.waitFor(async () => {
    await patrol();
    expect(events(UNRESPONSIVE_STANDING_EVENTS.settled)).toHaveLength(1);
  });
  const [settled] = events(UNRESPONSIVE_STANDING_EVENTS.settled);
  expect(settled?.payload).toMatchObject({
    assignment_id: pm.id,
    result: "failed",
    reason: "standing_exit_unconfirmed",
  });
  const open = f.state().human_actions.filter((h) => h.status === "open");
  expect(open).toMatchObject([
    {
      id: (required(settled).payload as { human_action_id?: string })
        .human_action_id,
      triage: "human",
    },
  ]);
  expect(open[0]?.instructions).toContain("standing_exit_unconfirmed");
  expect(open[0]?.instructions).toContain("cardigan pm restart --ops");
  // The intent is closed, so the human's restart is not fenced by it.
  expect(
    events("host_ops_action_finished").map(
      (e) => (e.payload as { result?: string }).result,
    ),
  ).toContain("withdrawn_restart_failed");
  expect(events("dispatch_stall_handoff_overdue")).toHaveLength(0);
  // The other PM context hears about it too.
  expect(
    f.store
      .listNotifications({ project_id: f.project })
      .filter((n) => n.event_id === settled?.id)
      .map((n) => n.recipient),
  ).toEqual([{ kind: "pm_office" }]);
  for (let i = 0; i < 4; i++) await patrol();
  expect(events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(1);
  expect(
    f.state().human_actions.filter((h) => h.status === "open"),
  ).toHaveLength(1);
});
