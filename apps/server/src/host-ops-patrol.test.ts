import {
  type Assignment,
  createHostOpsAssignment,
  dispatchRun,
  HOST_OPS_ROLE_TOOLS,
  queueRun,
  type Runtime,
} from "@cardigan/domain";
import { HostOpsService, type PatrolFinding } from "@cardigan/host";
import { moveNotification, recordNotification } from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { recoveryFixture } from "../test-support/recovery.js";
import { Dispatcher } from "./dispatch.js";
import {
  DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS,
  HOST_OPS_PATROL_DUE,
  HOST_OPS_PATROL_QUIET,
  patrolHostOps,
} from "./host-ops-patrol.js";

const INTERVAL = 30 * 60_000;
let f: ReturnType<typeof dispatchFixture>;
let ops: Assignment;
let service: HostOpsService;

beforeEach(() => {
  f = dispatchFixture();
  f.store.uow.run((tx) =>
    tx.roles.put(f.project, {
      role_id: "host_ops",
      role_version: 1,
      allowed_tools: HOST_OPS_ROLE_TOOLS,
      capabilities: [],
    }),
  );
  ops = f.apply((s, a, p) => createHostOpsAssignment(s, a, {}, p)).assignment;
  service = new HostOpsService({
    store: f.store,
    runtime: {
      status: vi.fn(async () => ({
        ok: true,
        value: { process: "alive", agent: "idle", observed_seq: 1 },
      })),
    } as unknown as Runtime,
    snapshot: vi.fn(async () => ({
      model: "fixture",
      agent_cli_version: "fixture",
    })),
    clock: f.clock,
  });
});
afterEach(async () => {
  await service.close();
  f.close();
});

const events = (type: string) =>
  f.state().events.filter((e) => e.type === type);
const opsNotifications = () =>
  f.store
    .listNotifications({ project_id: f.project })
    .filter(
      (n) =>
        n.recipient.kind === "assignment" &&
        n.recipient.assignment_id === ops.id,
    );
const opsRuns = () => f.state().runs.filter((r) => r.assignment_id === ops.id);
const diagnose = (project: string, assignment: Assignment["id"]) =>
  service.patrolFindings(project, assignment);
const patrol = (
  diagnosis: Parameters<typeof patrolHostOps>[5] = { diagnose },
  interval = INTERVAL,
) => patrolHostOps(f.store, f.project, f.clock, interval, undefined, diagnosis);

/** A dispatched Run that no automatic recovery owns: a host ops patrol run. */
function dispatched() {
  const { assignment } = f.create();
  const run = f.apply((s, a, p) =>
    queueRun(
      s,
      a,
      {
        assignment_id: assignment.id,
        model: "fixture",
        agent_cli_version: "fixture",
      },
      p,
    ),
  );
  f.apply((s, a, p) =>
    dispatchRun(s, a, { run_id: run.id, runtime_ref: f.refFor(assignment) }, p),
  );
  return run;
}

test("C-1093: an empty diagnostics read records one quiet event: no notification, no Run, no wake", async () => {
  expect(await diagnose(f.project, ops.id)).toEqual([]);
  f.advance(INTERVAL - 1);
  expect(patrol()).toBeUndefined();
  f.advance(1);
  await patrol();
  expect(events(HOST_OPS_PATROL_QUIET).map((e) => e.payload)).toEqual([
    { assignment_id: ops.id },
  ]);
  expect(events(HOST_OPS_PATROL_DUE)).toEqual([]);
  expect(opsNotifications()).toEqual([]);
  expect(opsRuns()).toEqual([]);
  // The quiet check restarts the interval: no second read before it is over.
  f.advance(INTERVAL - 1);
  expect(patrol()).toBeUndefined();
  f.advance(1);
  await patrol();
  expect(events(HOST_OPS_PATROL_QUIET)).toHaveLength(2);
  expect(opsNotifications()).toEqual([]);
});

test("C-1093: diagnostics entries wake host ops with the entries on the bell", async () => {
  const run = dispatched();
  f.advance(INTERVAL);
  await patrol();
  expect(events(HOST_OPS_PATROL_QUIET)).toEqual([]);
  const [due] = events(HOST_OPS_PATROL_DUE);
  expect(due?.payload).toEqual({
    assignment_id: ops.id,
    reason: "findings",
    findings: expect.arrayContaining([
      { key: "patrol_runs", count: 1, refs: [run.id] },
    ]),
    changed: expect.arrayContaining(["patrol_runs"]),
    seen: expect.arrayContaining([
      { key: "patrol_runs", count: 1, entries: [expect.any(String)] },
    ]),
  });
  expect(opsNotifications().map((n) => n.event_id)).toEqual([due?.id]);
});

test("C-1093: the backstop wakes host ops at its interval although every read is empty", async () => {
  const backstopMs = 2 * INTERVAL;
  const diagnosis = { diagnose: vi.fn(diagnose), backstopMs };
  f.advance(INTERVAL);
  await patrol(diagnosis);
  expect(events(HOST_OPS_PATROL_QUIET)).toHaveLength(1);
  f.advance(INTERVAL);
  // Due by the backstop: no diagnostics read, an unconditional wake.
  expect(patrol(diagnosis)).toBeUndefined();
  expect(diagnosis.diagnose).toHaveBeenCalledTimes(1);
  expect(events(HOST_OPS_PATROL_DUE).map((e) => e.payload)).toEqual([
    { assignment_id: ops.id, reason: "backstop" },
  ]);
  expect(opsNotifications()).toHaveLength(1);
});

test("C-1093: the default backstop is six hours", async () => {
  expect(DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS).toBe(6 * 60 * 60_000);
  for (let i = 0; i < 11; i += 1) {
    f.advance(INTERVAL);
    await patrol();
  }
  expect(events(HOST_OPS_PATROL_QUIET)).toHaveLength(11);
  expect(events(HOST_OPS_PATROL_DUE)).toEqual([]);
  f.advance(INTERVAL);
  await patrol();
  expect(events(HOST_OPS_PATROL_DUE).map((e) => e.payload)).toEqual([
    { assignment_id: ops.id, reason: "backstop" },
  ]);
});

test("C-1093: a quiet read that ends past the backstop still wakes", async () => {
  let finish: (findings: readonly PatrolFinding[]) => void = () => {};
  f.advance(INTERVAL);
  const read = patrol({
    backstopMs: INTERVAL + 1,
    diagnose: () => new Promise((resolve) => (finish = resolve)),
  });
  f.advance(1);
  finish([]);
  await read;
  expect(events(HOST_OPS_PATROL_QUIET)).toEqual([]);
  expect(events(HOST_OPS_PATROL_DUE).map((e) => e.payload)).toEqual([
    { assignment_id: ops.id, reason: "backstop" },
  ]);
});

test("C-1093: a failed diagnostics read wakes host ops", async () => {
  f.advance(INTERVAL);
  await patrol({
    diagnose: async () => {
      throw new Error("worker probe failed");
    },
  });
  expect(events(HOST_OPS_PATROL_DUE).map((e) => e.payload)).toEqual([
    { assignment_id: ops.id, reason: "diagnostics_failed" },
  ]);
  expect(opsNotifications()).toHaveLength(1);
});

test("C-1093: host ops woken while the read was in flight gets no patrol event", async () => {
  let finish: (findings: readonly PatrolFinding[]) => void = () => {};
  f.advance(INTERVAL);
  const read = patrol({
    diagnose: () => new Promise((resolve) => (finish = resolve)),
  });
  // Something else woke host ops meanwhile (an instant push).
  f.store.uow.run((tx) => {
    const event = {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(f.project),
      type: "bell_wake_escalated",
      actor: { kind: "system" as const, project_id: f.project },
      payload: { assignment_id: ops.id },
      created_at: f.clock.now(),
    };
    tx.events.append(f.project, event);
    recordNotification(f.store.database, {
      project_id: f.project,
      event_id: event.id,
      seq: event.seq,
      kind: "assignment",
      at: event.created_at,
      recipient: { kind: "assignment", assignment_id: ops.id },
    });
  });
  finish([{ key: "lost", count: 1, refs: ["A-1"] }]);
  await read;
  // The writer re-checks the read snapshot's gates: one bell, no patrol event.
  expect(events(HOST_OPS_PATROL_DUE)).toEqual([]);
  expect(events(HOST_OPS_PATROL_QUIET)).toEqual([]);
  expect(opsNotifications()).toHaveLength(1);
});

test("C-1093: without a diagnostics source every due patrol wakes, as before", () => {
  f.advance(INTERVAL);
  patrolHostOps(f.store, f.project, f.clock);
  expect(events(HOST_OPS_PATROL_DUE).map((e) => e.payload)).toEqual([
    { assignment_id: ops.id },
  ]);
  expect(events(HOST_OPS_PATROL_QUIET)).toEqual([]);
});

test("C-1093: the dispatcher reads diagnostics off the tick: quiet records, findings wake once", async () => {
  const r = recoveryFixture();
  try {
    r.store.uow.run((tx) =>
      tx.roles.put(r.project, {
        role_id: "host_ops",
        role_version: 1,
        allowed_tools: HOST_OPS_ROLE_TOOLS,
        capabilities: [],
      }),
    );
    const host = r.apply((s, a, p) =>
      createHostOpsAssignment(s, a, {}, p),
    ).assignment;
    let findings: readonly PatrolFinding[] = [];
    const read = vi.fn(async () => findings);
    const dispatcher = new Dispatcher({
      ...r.options,
      hostOpsPatrolDiagnose: read,
    });
    const of = (type: string) =>
      r
        .state()
        .events.filter(
          (e) =>
            e.type === type &&
            (e.payload as { assignment_id?: string }).assignment_id === host.id,
        );
    try {
      r.advance(INTERVAL);
      await dispatcher.tick();
      await dispatcher.tick();
      await dispatcher.close();
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(r.project, host.id);
      expect(of(HOST_OPS_PATROL_QUIET)).toHaveLength(1);
      expect(of(HOST_OPS_PATROL_DUE)).toEqual([]);
      expect(
        r.state().runs.filter((run) => run.assignment_id === host.id),
      ).toEqual([]);
      findings = [{ key: "orphan_processes", count: 2, refs: ["A-7"] }];
      const next = new Dispatcher({
        ...r.options,
        hostOpsPatrolDiagnose: read,
      });
      try {
        r.advance(INTERVAL);
        await next.tick();
        await next.close();
        expect(of(HOST_OPS_PATROL_DUE).map((e) => e.payload)).toEqual([
          {
            assignment_id: host.id,
            reason: "findings",
            findings,
            changed: ["orphan_processes"],
            seen: [{ key: "orphan_processes", count: 2, entries: ["A-7"] }],
          },
        ]);
      } finally {
        await next.close();
      }
    } finally {
      await dispatcher.close();
    }
  } finally {
    r.close();
  }
});

test("C-1095: entries already seen by the previous check do not wake; new entries do", async () => {
  let findings: PatrolFinding[] = [
    { key: "escalated", count: 2, refs: ["N-1"], entries: ["h1", "h2"] },
    { key: "findings", count: 2, refs: ["k"], entries: ["f1", "f1"] },
  ];
  const diagnosis = { diagnose: vi.fn(async () => findings) };
  f.advance(INTERVAL);
  await patrol(diagnosis);
  const [first] = events(HOST_OPS_PATROL_DUE);
  // The bell keeps the readable part; the hashes go to `seen`.
  expect(first?.payload).toEqual({
    assignment_id: ops.id,
    reason: "findings",
    findings: [
      { key: "escalated", count: 2, refs: ["N-1"] },
      { key: "findings", count: 2, refs: ["k"] },
    ],
    changed: ["escalated", "findings"],
    seen: [
      { key: "escalated", count: 2, entries: ["h1", "h2"] },
      { key: "findings", count: 2, entries: ["f1", "f1"] },
    ],
  });
  expect(opsNotifications()).toHaveLength(1);
  // Host ops handles its bell; the same entries are there at the next check.
  for (const n of opsNotifications())
    moveNotification(f.store.database, {
      project_id: f.project,
      id: n.id,
      event: "ack",
    });
  f.advance(INTERVAL);
  await patrol(diagnosis);
  expect(events(HOST_OPS_PATROL_DUE)).toHaveLength(1);
  expect(events(HOST_OPS_PATROL_QUIET).map((e) => e.payload)).toEqual([
    {
      assignment_id: ops.id,
      reason: "unchanged",
      seen: [
        { key: "escalated", count: 2, entries: ["h1", "h2"] },
        { key: "findings", count: 2, entries: ["f1", "f1"] },
      ],
    },
  ]);
  expect(opsNotifications().filter((n) => n.status !== "acked")).toEqual([]);
  // One entry went away: still nothing new, still quiet.
  findings = [
    { key: "escalated", count: 1, refs: ["N-1"], entries: ["h1"] },
    { key: "findings", count: 2, refs: ["k"], entries: ["f1", "f1"] },
  ];
  f.advance(INTERVAL);
  await patrol(diagnosis);
  expect(events(HOST_OPS_PATROL_DUE)).toHaveLength(1);
  expect(events(HOST_OPS_PATROL_QUIET)).toHaveLength(2);
  // A new entry wakes host ops, naming the key that changed.
  findings = [
    { key: "escalated", count: 2, refs: ["N-1", "N-3"], entries: ["h1", "h3"] },
    { key: "findings", count: 2, refs: ["k"], entries: ["f1", "f1"] },
  ];
  f.advance(INTERVAL);
  await patrol(diagnosis);
  const wakes = events(HOST_OPS_PATROL_DUE);
  expect(wakes).toHaveLength(2);
  expect(wakes[1]?.payload).toMatchObject({
    reason: "findings",
    changed: ["escalated"],
  });
  expect(opsNotifications().filter((n) => n.status !== "acked")).toHaveLength(
    1,
  );
});

test("C-1095: a backstop wake keeps the previous check's entries as the baseline", async () => {
  const findings: PatrolFinding[] = [
    { key: "lost", count: 1, refs: ["A-9"], entries: ["a9"] },
  ];
  const diagnosis = {
    diagnose: vi.fn(async () => findings),
    backstopMs: 2 * INTERVAL,
  };
  const settle = () => {
    for (const n of opsNotifications().filter((n) => n.status !== "acked"))
      moveNotification(f.store.database, {
        project_id: f.project,
        id: n.id,
        event: "ack",
      });
  };
  f.advance(INTERVAL);
  await patrol(diagnosis);
  settle();
  f.advance(INTERVAL);
  await patrol(diagnosis);
  settle();
  f.advance(INTERVAL);
  await patrol(diagnosis);
  settle();
  expect(events(HOST_OPS_PATROL_DUE).map((e) => e.payload)).toEqual([
    expect.objectContaining({ reason: "findings" }),
    { assignment_id: ops.id, reason: "backstop" },
  ]);
  // After the backstop the same entry is still not new.
  f.advance(INTERVAL);
  await patrol(diagnosis);
  expect(events(HOST_OPS_PATROL_DUE)).toHaveLength(2);
  expect(events(HOST_OPS_PATROL_QUIET).at(-1)?.payload).toMatchObject({
    reason: "unchanged",
  });
});

test("C-1095: a C-1093 findings wake without entries is no baseline; empty checks are", async () => {
  const findings: PatrolFinding[] = [
    { key: "lost", count: 1, refs: ["A-9"], entries: ["a9"] },
  ];
  // The last wake was written before C-1095: it kept no entries.
  f.store.uow.run((tx) =>
    tx.events.append(f.project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(f.project),
      type: HOST_OPS_PATROL_DUE,
      actor: { kind: "system", project_id: f.project },
      payload: {
        assignment_id: ops.id,
        reason: "findings",
        findings: [{ key: "lost", count: 1, refs: ["A-9"] }],
      },
      created_at: f.clock.now(),
    }),
  );
  f.advance(INTERVAL);
  await patrol({ diagnose: async () => findings });
  expect(events(HOST_OPS_PATROL_DUE)).toHaveLength(2);
  // After an empty check the entry is new again.
  for (const n of opsNotifications())
    moveNotification(f.store.database, {
      project_id: f.project,
      id: n.id,
      event: "ack",
    });
  f.advance(INTERVAL);
  await patrol({ diagnose: async () => [] });
  f.advance(INTERVAL);
  await patrol({ diagnose: async () => findings });
  expect(events(HOST_OPS_PATROL_DUE)).toHaveLength(3);
});
