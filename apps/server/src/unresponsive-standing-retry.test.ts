import {
  type Assignment,
  type Runtime,
  UNRESPONSIVE_STANDING_EVENTS,
} from "@cardigan/domain";
import {
  CLIENT_EXECUTION_UNCONFIRMED_REASON,
  HostOpsService,
  UpstreamHealthMonitor,
  unresponsiveStandingRetryPolicy,
} from "@cardigan/host";
import { parseLaunchConfig } from "@cardigan/roles";
import { afterEach, expect, test, vi } from "vitest";
import { setup } from "../test-support/dispatch-stalls.js";

const MIN = 60_000;
// Closed before the fixture's own cleanup closes the database.
const services: HostOpsService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
});
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture");
  return value;
}

/**
 * C-1081 replay of KES-H-20/H-21 (kestrel PM Ops A-190, R-1262): Card MCP
 * dropped at 16:52. Each bell the session answered with "cannot reach the
 * card service" and went back to the empty prompt, so the upstream check saw
 * the harness working (agent_busy). The automatic restart begun at 17:08 was
 * held by agent_busy until 17:13:45, failed as standing_exit_overdue:
 * agent_busy and went to a human (H-20); at 18:16 the stall alert for the
 * same running Run made PM open H-21. Only `pm restart --ops` recovered it.
 */
function disconnectedPmOps() {
  const f = setup();
  vi.spyOn(console, "info").mockImplementation(() => {});
  const created = f.pm();
  f.store.uow.run((tx) =>
    tx.assignments.put(f.project, { ...created, standing_mode: "ops" }),
  );
  const pm = required(f.state().assignments.find((a) => a.id === created.id));
  const stuck = f.session(pm, false);
  f.store.uow.run((tx) => {
    const r = required(tx.runs.get(f.project, stuck.id));
    // A resolved provider: the upstream diagnosis classifies this session.
    tx.runs.put(f.project, {
      ...r,
      harness: "pi",
      launch_profile_ref: "fixture",
    });
  });
  const ref = f.refFor(pm);
  const terminal = { agent: "done" as "done" | "working", exits: true };
  const exited = new Set<string>();
  vi.mocked(f.runtime.status).mockImplementation(async (r) => ({
    ok: true,
    value: exited.has(r.terminal_ref)
      ? { process: "exited", agent: "unknown", observed_seq: 2 }
      : r.terminal_ref === ref.terminal_ref
        ? { process: "alive", agent: terminal.agent, observed_seq: 1 }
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
      if (!terminal.exits)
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
  const config = parseLaunchConfig({
    providers: {
      deepseek: {
        harness: "pi",
        upstream: {
          group: "deepseek",
          probe_url: "https://gateway.example.invalid",
        },
      },
    },
    profiles: { fixture: { harness: "pi", provider: "deepseek" } },
    upstream_health: {
      probe: { interval_ms: 100, timeout_ms: 20, stale_after_ms: 1_000_000 },
    },
  });
  const monitor = new UpstreamHealthMonitor(
    config,
    f.runtime,
    f.clock,
    async () => ({ status: "reachable" }),
    f.store,
  );
  // Answering bells keeps the harness "working": agent_busy, no incident.
  vi.spyOn(monitor, "observe").mockImplementation(async () => ({
    [pm.id]: "working" as const,
  }));
  const service = new HostOpsService({
    ...f.options,
    upstreamMonitor: monitor,
  });
  services.push(service);
  // The last Card MCP request before the disconnect (16:52).
  const touch = () =>
    f.store.uow.run((tx) => {
      const a = required(tx.assignments.get(f.project, pm.id));
      tx.assignments.put(f.project, {
        ...a,
        last_mcp_activity_at: f.clock.now(),
      });
    });
  touch();
  /** A new notice the stuck Run never picks up, reported as a stall. */
  const stall = () => {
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
  };
  stall();
  f.skipEvents();
  const events = (type: string) =>
    f.state().events.filter((e) => e.type === type);
  const poll = () =>
    (service as unknown as { stallPoll?: Promise<void> }).stallPoll;
  const patrol = async () => {
    f.advance(30_000);
    await service.tick();
    await poll();
  };
  /** Patrol until the n-th restart request is recorded (not yet executed). */
  const untilRequest = async (n = 1) => {
    for (let i = 0; i < 80; i++) {
      if (events(UNRESPONSIVE_STANDING_EVENTS.restart).length >= n) return;
      await patrol();
    }
    throw new Error(`no restart request ${n}`);
  };
  const owner = () =>
    required(f.state().assignments.find((a) => a.id === pm.id)) as Assignment;
  const live = () =>
    f
      .state()
      .runs.filter(
        (r) =>
          r.assignment_id === pm.id &&
          !["completed", "failed", "cancelled"].includes(r.status),
      );
  /** Stall alerts and overdue nags about the PM, after `since`. */
  const alerts = (since: string) =>
    f
      .state()
      .events.filter(
        (e) =>
          [
            "dispatch_stall_attention",
            "dispatch_stall_handoff_overdue",
          ].includes(e.type) &&
          (e.payload as { assignment_id?: string }).assignment_id === pm.id &&
          e.created_at > since,
      );
  return {
    f,
    pm,
    stuck,
    terminal,
    signal,
    events,
    patrol,
    owner,
    live,
    alerts,
    service,
    touch,
    untilRequest,
    stall,
  };
}

test("retry defaults: 3 attempts per Run, 5 minutes apart, the next one begun within 10 minutes; invalid values fail", () => {
  expect(unresponsiveStandingRetryPolicy({})).toEqual({
    attempts: 3,
    retry_ms: 5 * MIN,
    next_attempt_ms: 10 * MIN,
  });
  expect(() =>
    unresponsiveStandingRetryPolicy({
      CARDIGAN_UNRESPONSIVE_STANDING_NEXT_ATTEMPT_MS: "x",
    }),
  ).toThrow("CARDIGAN_UNRESPONSIVE_STANDING_NEXT_ATTEMPT_MS");
  expect(
    unresponsiveStandingRetryPolicy({
      CARDIGAN_UNRESPONSIVE_STANDING_ATTEMPTS: "1",
    }).attempts,
  ).toBe(1);
  expect(() =>
    unresponsiveStandingRetryPolicy({
      CARDIGAN_UNRESPONSIVE_STANDING_RETRY_MS: "-1",
    }),
  ).toThrow("CARDIGAN_UNRESPONSIVE_STANDING_RETRY_MS");
});

test("KES-H-20 replay: agent_busy from bell replies no longer holds the restart; the session is replaced in time and nothing goes to a human", async () => {
  const {
    f,
    pm,
    stuck,
    signal,
    events,
    patrol,
    owner,
    live,
    alerts,
    untilRequest,
  } = disconnectedPmOps();
  // 16:52 -> 17:08: silent past the threshold, idle prompt for a minute.
  await untilRequest();
  const [request] = events(UNRESPONSIVE_STANDING_EVENTS.restart);
  expect(request?.payload).toMatchObject({
    assignment_id: pm.id,
    run_id: stuck.id,
    attempt: 1,
  });
  const since = required(request).created_at;
  const begun = Date.parse(required(request).created_at);
  await vi.waitFor(async () => {
    await patrol();
    expect(events("standing_session_restarted")).toHaveLength(1);
  });
  // Within the exit deadline, with one signal to the confirmed-idle terminal.
  expect(Date.parse(f.clock.now()) - begun).toBeLessThan(5 * MIN);
  expect(signal).toHaveBeenCalledTimes(1);
  const [finished] = events("host_ops_action_finished").filter(
    (e) => (e.payload as { assignment_id?: string }).assignment_id === pm.id,
  );
  const successor = (required(finished).payload as { run_id?: string }).run_id;
  expect(successor).toBeTruthy();
  expect(owner()).toMatchObject({ id: pm.id, status: "active" });
  expect(f.state().runs.find((r) => r.id === stuck.id)?.status).toBe(
    "cancelled",
  );
  expect(live()).toMatchObject([{ id: successor }]);
  expect(f.state().human_actions).toEqual([]);
  expect(events(UNRESPONSIVE_STANDING_EVENTS.settled)).toEqual([]);
  // No exit-overdue reminder and no second alert for the same disconnect.
  expect(
    events("standing_session_exit_step").filter(
      (e) => (e.payload as { step?: string }).step === "overdue",
    ),
  ).toEqual([]);
  expect(alerts(since)).toEqual([]);
});

test("an attempt that sends no stop step is retried after the interval, not handed to a human", async () => {
  const {
    f,
    pm,
    stuck,
    terminal,
    signal,
    events,
    patrol,
    live,
    alerts,
    untilRequest,
    stall,
  } = disconnectedPmOps();
  await untilRequest();
  const since = f.clock.now();
  // A bell turn starts right away and outlasts the exit deadline: the busy
  // terminal is never signalled.
  terminal.agent = "working";
  for (let i = 0; i < 14; i++) await patrol();
  expect(signal).not.toHaveBeenCalled();
  const [retry] = events(UNRESPONSIVE_STANDING_EVENTS.settled);
  expect(retry?.payload).toMatchObject({
    assignment_id: pm.id,
    run_id: stuck.id,
    result: "retry",
    attempt: 1,
  });
  expect((required(retry).payload as { reason: string }).reason).toMatch(
    /^standing_exit_overdue/u,
  );
  expect(f.state().human_actions).toEqual([]);
  // The stuck Run is still the recovery's: no stall alert meanwhile, even
  // for a new notice it misses.
  stall();
  await patrol();
  await patrol();
  expect(alerts(since)).toEqual([]);
  // The turn ends; after the retry interval the second attempt succeeds.
  terminal.agent = "done";
  await vi.waitFor(async () => {
    await patrol();
    expect(events("standing_session_restarted")).toHaveLength(1);
  });
  const requests = events(UNRESPONSIVE_STANDING_EVENTS.restart);
  expect(
    requests.map((e) => (e.payload as { attempt?: number }).attempt),
  ).toEqual([1, 2]);
  expect(
    Date.parse(required(requests[1]).created_at) -
      Date.parse(required(retry).created_at),
  ).toBeGreaterThanOrEqual(5 * MIN);
  expect(signal).toHaveBeenCalledTimes(1);
  expect(f.state().runs.find((r) => r.id === stuck.id)?.status).toBe(
    "cancelled",
  );
  expect(live()).toHaveLength(1);
  expect(f.state().human_actions).toEqual([]);
});

test("a busy terminal is never stopped: attempts run out into exactly one human item, and the stall alert does not add another", async () => {
  const {
    f,
    pm,
    terminal,
    signal,
    events,
    patrol,
    alerts,
    untilRequest,
    stall,
  } = disconnectedPmOps();
  await untilRequest();
  const since = f.clock.now();
  terminal.agent = "working";
  // Each attempt waits out its deadline; the next one starts once the
  // prompt is idle again, then the turn resumes immediately.
  for (let round = 0; round < 80; round++) {
    const before = events(UNRESPONSIVE_STANDING_EVENTS.restart).length;
    terminal.agent =
      events(UNRESPONSIVE_STANDING_EVENTS.settled).length >= before
        ? "done"
        : "working";
    await patrol();
    if (events(UNRESPONSIVE_STANDING_EVENTS.restart).length > before)
      terminal.agent = "working";
    if (
      events(UNRESPONSIVE_STANDING_EVENTS.settled).some(
        (e) => (e.payload as { result?: string }).result === "failed",
      )
    )
      break;
  }
  expect(signal).not.toHaveBeenCalled();
  expect(
    events(UNRESPONSIVE_STANDING_EVENTS.settled).map(
      (e) => (e.payload as { result?: string }).result,
    ),
  ).toEqual(["retry", "retry", "failed"]);
  const open = f.state().human_actions.filter((h) => h.status === "open");
  expect(open).toHaveLength(1);
  expect(open[0]?.instructions).toContain("cardigan pm restart --ops");
  // The Run stays stuck (KES-H-21: a later stall report on it); later
  // patrols add no alert, no overdue nag and no second item.
  terminal.agent = "done";
  stall();
  for (let i = 0; i < 40; i++) await patrol();
  expect(events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(3);
  expect(alerts(since)).toEqual([]);
  expect(
    f.state().human_actions.filter((h) => h.status === "open"),
  ).toHaveLength(1);
  // The stall row explains when its block lifts.
  const view = (await f.view()).dispatch_stalls.filter(
    (s) => s.assignment_id === pm.id,
  );
  expect(view).toMatchObject([
    {
      kind: "running_wait",
      restart_blocked: "client_execution_unconfirmed",
      restart_blocked_reason: CLIENT_EXECUTION_UNCONFIRMED_REASON,
    },
  ]);
});

test("V-3954: a terminal that stays busy after the first retry goes to one human item within the window and raises no other alert", async () => {
  const { f, terminal, signal, events, patrol, alerts, untilRequest, stall } =
    disconnectedPmOps();
  await untilRequest();
  const since = f.clock.now();
  // The reviewer's probe: busy from the first attempt on, 120 minutes of
  // patrols, a new missed notice every 10 minutes.
  terminal.agent = "working";
  let human: string | undefined;
  for (let i = 0; i < 240; i++) {
    if (i % 20 === 0) stall();
    await patrol();
    if (!human && f.state().human_actions.length) human = f.clock.now();
  }
  expect(signal).not.toHaveBeenCalled();
  expect(events(UNRESPONSIVE_STANDING_EVENTS.restart)).toHaveLength(1);
  const settled = events(UNRESPONSIVE_STANDING_EVENTS.settled);
  expect(settled.map((e) => (e.payload as { result?: string }).result)).toEqual(
    ["retry", "failed"],
  );
  const [retry, failed] = settled;
  expect((required(failed).payload as { reason: string }).reason).toMatch(
    /^next_attempt_not_started:standing_exit_overdue/u,
  );
  // Handed over within retry interval + next-attempt window (+ one patrol).
  const policy = unresponsiveStandingRetryPolicy({});
  expect(
    Date.parse(required(human)) - Date.parse(required(retry).created_at),
  ).toBeLessThanOrEqual(policy.retry_ms + policy.next_attempt_ms + 30_000);
  const open = f.state().human_actions.filter((h) => h.status === "open");
  expect(open).toHaveLength(1);
  expect(open[0]?.instructions).toContain("cardigan pm restart --ops");
  // The item covers the stuck Run: no extra stall alert or overdue nag.
  expect(alerts(since)).toEqual([]);
  expect(
    f.store
      .listNotifications({ project_id: f.project })
      .filter((n) => n.event_id === failed?.id)
      .map((n) => n.recipient),
  ).toEqual([{ kind: "pm_office" }]);
});

test("a Card MCP call after the restart began holds the stop and withdraws the attempt; the session keeps running", async () => {
  const { f, signal, events, patrol, touch, live, stuck, untilRequest } =
    disconnectedPmOps();
  await untilRequest();
  // The session gets through to Card MCP (a write) before any stop step.
  f.advance(1000);
  touch();
  for (let i = 0; i < 4; i++) await patrol();
  expect(signal).not.toHaveBeenCalled();
  expect(
    events(UNRESPONSIVE_STANDING_EVENTS.settled).map(
      (e) => (e.payload as { result?: string }).result,
    ),
  ).toEqual(["withdrawn"]);
  expect(live()).toMatchObject([{ id: stuck.id, status: "running" }]);
  expect(f.state().human_actions).toEqual([]);
});
