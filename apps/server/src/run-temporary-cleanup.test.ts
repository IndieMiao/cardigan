import type {
  Assignment,
  AssignmentId,
  CardId,
  ExecutionConfig,
  ProjectId,
} from "@cardigan/domain";
import type {
  measureRunDirectories,
  RunDirMeasurement,
  RunDirReply,
  reclaimRunDirectories,
} from "@cardigan/host";
import { runDirectoryHolds } from "@cardigan/host";
import { listRunUsage } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { type M4Fixture, m4Fixture, m4Scenario } from "./m4-fixtures.js";
import { RunDirRetention } from "./run-dir-cleanup.js";
import {
  RUN_TEMPORARIES_RECLAIMED,
  RUN_TEMPORARY_OVERSIZE,
  RunTemporarySweep,
  runTemporarySettings,
} from "./run-temporary-cleanup.js";

const now = Date.parse("2030-01-10T00:00:00.000Z");
const MIN = 60_000;
const GIB = 1024 ** 3;
let f: M4Fixture;
type Call = {
  machine: string;
  names: readonly string[];
  options: Parameters<typeof reclaimRunDirectories>[3];
};
let calls: Call[];
let measured: string[];
let replies: Map<string, RunDirReply | Error>;
let usage: Map<string, RunDirMeasurement | Error>;

function put(n: number, machine: string, minutes: number | null) {
  const a = {
    id: `A-${n}` as AssignmentId,
    scope: "standing",
    role_id: "pm",
    role_version: 1,
    status: minutes === null ? "active" : "released",
    runtime_state: "idle",
    machine_id: machine,
    runtime_ref: null,
    session_ref: "fixture",
    mcp_token_id: `token-${n}`,
    created_at: "2030-01-01T00:00:00.000Z",
    ...(minutes === null
      ? {}
      : { released_at: new Date(now - minutes * MIN).toISOString() }),
  } as unknown as Assignment;
  f.store.uow.run((tx) => tx.assignments.put(f.project_id, a));
}

beforeEach(() => {
  f = m4Fixture({ memoryDatabase: true });
  calls = [];
  measured = [];
  replies = new Map();
  usage = new Map();
  const local = f.store.uow.read((tx) =>
    tx.machines.get(f.project_id, "local"),
  );
  if (!local) throw new Error("fixture machine");
  f.store.uow.run((tx) => {
    for (const id of ["mac-mini", "cardigan-ci", "steamdeck"])
      tx.machines.put(f.project_id, {
        ...local,
        id,
        label: id,
        herdr_machine: id,
      });
    tx.machines.put(f.project_id, {
      ...local,
      id: "gone",
      label: "gone",
      herdr_machine: "gone",
      status: "offline",
    });
  });
  put(901, "local", 45);
  put(902, "local", 10); // Within the grace period.
  put(903, "mac-mini", 31);
  put(904, "cardigan-ci", 600);
  put(905, "steamdeck", 120);
  put(906, "gone", 600);
  put(907, "mac-mini", null); // In use.
});
afterEach(() => f.close());

const reclaim = (async (execution, _project, names, options) => {
  const machine = (execution as unknown as { machine: string }).machine;
  calls.push({ machine, names: [...names], options });
  const reply = replies.get(machine);
  if (reply instanceof Error) throw reply;
  return (
    reply ?? {
      results: names.map((name) => ({
        name,
        state: options?.preview ? "preview" : "removed",
        freed_bytes: GIB,
      })),
      complete: true,
    }
  );
}) as typeof reclaimRunDirectories;

const measure = (async (execution) => {
  const machine = (execution as unknown as { machine: string }).machine;
  measured.push(machine);
  const reply = usage.get(machine);
  if (reply instanceof Error) throw reply;
  return reply ?? { usage: [], total_bytes: 0, complete: true };
}) as typeof measureRunDirectories;

/** The C-743 loop with its own removal off, running the C-935 step. */
function sweep(
  mode: "auto" | "preview" | "off" = "auto",
  alertBytes = 10 * GIB,
) {
  return new RunDirRetention(
    f.store,
    {
      resolve: (_project: ProjectId, machine: string) =>
        ({
          execution: {
            mode: "agent-ssh",
            machine,
          } as unknown as ExecutionConfig,
        }) as unknown as ReturnType<
          import("@cardigan/host").RuntimeTargets["resolve"]
        >,
    },
    { days: 3, mode: "off" },
    {
      now: () => now,
      temporaries: new RunTemporarySweep(
        f.store,
        { graceMs: 30 * MIN, alertBytes, mode },
        {
          reclaim,
          measure,
          now: () => now,
          directoryHolds: (state, at) => runDirectoryHolds(state, 3, at),
        },
      ),
    },
  );
}
const events = (type: string, card?: CardId) =>
  f.store.uow.read((tx) =>
    tx.events.listAfter(f.project_id, card, 0).filter((e) => e.type === type),
  );

test("C-935: on every online machine, released Assignments past the grace period lose only their temporary, checked for processes on the machine", async () => {
  await sweep().sweep();
  expect(
    calls.map((c) => [c.machine, c.names, c.options?.hostOwnsParent]).sort(),
  ).toEqual([
    ["cardigan-ci", ["A-904"], false],
    ["local", ["A-901"], true],
    ["mac-mini", ["A-903"], false],
    ["steamdeck", ["A-905"], false],
  ]);
  expect(
    calls.every(
      (c) =>
        c.options?.part === "temporary" &&
        c.options.inUse === true &&
        c.options.preview === false,
    ),
  ).toBe(true);
  expect(measured.sort()).toEqual([
    "cardigan-ci",
    "local",
    "mac-mini",
    "steamdeck",
  ]);
  expect(
    events(RUN_TEMPORARIES_RECLAIMED).map((e) => e.payload),
  ).toContainEqual(
    expect.objectContaining({
      machine_id: "mac-mini",
      mode: "auto",
      status: "completed",
      grace_minutes: 30,
      removed: 1,
      freed_bytes: GIB,
      names: ["A-903"],
      notice: expect.stringContaining("腾出 1.0 GB"),
    }),
  );
});

test("C-935: a temporary still in use is asked about again next round; one removed or absent is not", async () => {
  replies.set("mac-mini", {
    results: [{ name: "A-903", state: "in_use", freed_bytes: 0 }],
    complete: true,
  });
  replies.set("local", {
    results: [{ name: "A-901", state: "absent", freed_bytes: 0 }],
    complete: true,
  });
  const s = sweep();
  await s.sweep();
  await s.sweep();
  expect(calls.filter((c) => c.machine === "mac-mini")).toHaveLength(2);
  expect(calls.filter((c) => c.machine === "local")).toHaveLength(1);
  expect(calls.filter((c) => c.machine === "steamdeck")).toHaveLength(1);
  // The unchanged in-use outcome is said once.
  expect(
    events(RUN_TEMPORARIES_RECLAIMED)
      .map((e) => e.payload as Record<string, unknown>)
      .filter((p) => p.machine_id === "mac-mini"),
  ).toEqual([
    expect.objectContaining({
      removed: 0,
      in_use: ["A-903"],
      notice: expect.stringContaining("1 个仍有进程在用"),
    }),
  ]);
  replies.delete("mac-mini");
  await s.sweep();
  expect(calls.filter((c) => c.machine === "mac-mini")).toHaveLength(3);
});

test("C-935: preview removes nothing; off removes nothing but still measures", async () => {
  await sweep("preview").sweep();
  expect(calls.every((c) => c.options?.preview === true)).toBe(true);
  expect(events(RUN_TEMPORARIES_RECLAIMED)[0]?.payload).toMatchObject({
    mode: "preview",
    notice: expect.stringContaining("预览"),
  });
  calls = [];
  measured = [];
  await sweep("off").sweep();
  expect(calls).toEqual([]);
  expect(measured).toHaveLength(4);
});

test("C-935: diagnostics usage lists each machine's runs total and largest Assignments, in use and released apart", async () => {
  usage.set("mac-mini", {
    usage: [
      { name: "A-903", bytes: 6 * GIB, temporary_bytes: 5 * GIB },
      { name: "A-907", bytes: 3 * GIB, temporary_bytes: GIB },
      { name: "A-999", bytes: 2 * GIB, temporary_bytes: 0 },
    ],
    total_bytes: 11 * GIB + 7,
    complete: true,
  });
  usage.set("steamdeck", new Error("ssh"));
  await sweep().sweep();
  const rows = listRunUsage(f.store, f.project_id);
  expect(rows.map((r) => [r.machine_id, r.status])).toEqual([
    ["cardigan-ci", "measured"],
    ["local", "measured"],
    ["mac-mini", "measured"],
    ["steamdeck", "failed"],
  ]);
  expect(rows.find((r) => r.machine_id === "mac-mini")?.measured).toEqual({
    measured_at: new Date(now).toISOString(),
    total_bytes: 11 * GIB + 7,
    complete: true,
    in_use: {
      bytes: 3 * GIB,
      temporary_bytes: GIB,
      count: 1,
      largest: [
        { assignment_id: "A-907", bytes: 3 * GIB, temporary_bytes: GIB },
      ],
    },
    // A run directory no Assignment names counts as released.
    released: {
      bytes: 8 * GIB,
      temporary_bytes: 5 * GIB,
      count: 2,
      largest: [
        {
          assignment_id: "A-903",
          bytes: 6 * GIB,
          temporary_bytes: 5 * GIB,
          // Its temporary is removed this round; the rest waits for C-743.
          directory_hold: "released_recently",
        },
        { assignment_id: "A-999", bytes: 2 * GIB, temporary_bytes: 0 },
      ],
      temporary_holds: {},
    },
  });
  // A later failure keeps the last measurement.
  usage.set("mac-mini", new Error("ssh"));
  await sweep().sweep();
  const again = listRunUsage(f.store, f.project_id).find(
    (r) => r.machine_id === "mac-mini",
  );
  expect(again?.status).toBe("failed");
  expect(again?.measured?.total_bytes).toBe(11 * GIB + 7);
});

test("C-935: an in-use Assignment over the threshold is never removed and tells PM Ops once, on its card", async () => {
  const { development } = m4Scenario(f);
  f.store.uow.run((tx) => {
    const a = tx.assignments.get(f.project_id, "A-907" as AssignmentId);
    tx.assignments.put(f.project_id, {
      ...a,
      scope: "work_item",
      work_item_id: development.id,
    } as Assignment);
  });
  usage.set("mac-mini", {
    usage: [
      { name: "A-903", bytes: 30 * GIB, temporary_bytes: 30 * GIB },
      { name: "A-907", bytes: 13 * GIB, temporary_bytes: 12 * GIB },
    ],
    total_bytes: 43 * GIB,
    complete: true,
  });
  const s = sweep();
  await s.sweep();
  await s.sweep();
  expect(calls.flatMap((c) => c.names)).not.toContain("A-907");
  const alerts = events(RUN_TEMPORARY_OVERSIZE, development.card_id);
  // Released A-903 is removed by the sweep instead; no alert for it.
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({
    card_id: development.card_id,
    payload: {
      assignment_id: "A-907",
      machine_id: "mac-mini",
      temporary_bytes: 12 * GIB,
      threshold_bytes: 10 * GIB,
      notice: expect.stringContaining("系统不会自动删除"),
    },
  });
  const notices = f.store.listNotifications({
    project_id: f.project_id,
    recipient_kind: "pm_ops",
  });
  expect(
    notices.filter((n) => n.event_id === alerts[0]?.id).map((n) => n.kind),
  ).toEqual(["run_attention"]);
  const timeline = f.store.uow.read((tx) =>
    tx.timeline.list(f.project_id, development.card_id),
  );
  expect(timeline.at(-1)?.body).toContain("A-907");
  // Below the threshold: nothing.
  const quiet = sweep("auto", 20 * GIB);
  await quiet.sweep();
  expect(events(RUN_TEMPORARY_OVERSIZE, development.card_id)).toHaveLength(1);
  expect(events(RUN_TEMPORARY_OVERSIZE)).toHaveLength(0);
});

test("C-935: a standing in-use Assignment over the threshold tells PM Ops on the project stream", async () => {
  usage.set("mac-mini", {
    usage: [{ name: "A-907", bytes: 11 * GIB, temporary_bytes: 11 * GIB }],
    total_bytes: 11 * GIB,
    complete: true,
  });
  await sweep().sweep();
  const [alert] = events(RUN_TEMPORARY_OVERSIZE);
  expect(alert?.card_id).toBeUndefined();
  expect(
    f.store
      .listNotifications({ project_id: f.project_id, recipient_kind: "pm_ops" })
      .some((n) => n.event_id === alert?.id),
  ).toBe(true);
});

test("C-935: settings default to 30 minutes, 10 GiB, automatic, and reject bad values", () => {
  expect(runTemporarySettings({})).toEqual({
    graceMs: 30 * MIN,
    alertBytes: 10 * GIB,
    mode: "auto",
  });
  expect(
    runTemporarySettings({
      CARDIGAN_RUN_TEMPORARY_GRACE_MINUTES: "120",
      CARDIGAN_RUN_TEMPORARY_ALERT_GIB: "4",
      CARDIGAN_RUN_TEMPORARY_RETENTION: "off",
    }),
  ).toEqual({ graceMs: 120 * MIN, alertBytes: 4 * GIB, mode: "off" });
  for (const env of [
    { CARDIGAN_RUN_TEMPORARY_GRACE_MINUTES: "0" },
    { CARDIGAN_RUN_TEMPORARY_GRACE_MINUTES: "1.5" },
    { CARDIGAN_RUN_TEMPORARY_ALERT_GIB: "-1" },
    { CARDIGAN_RUN_TEMPORARY_RETENTION: "delete" },
  ])
    expect(() => runTemporarySettings(env)).toThrow();
});

test("C-935: an open human action holds the run directory but not its temporary; diagnostics say why each large released one is kept", async () => {
  const { development } = m4Scenario(f);
  f.store.uow.run((tx) => {
    for (const [id, extra] of [
      [
        "A-903",
        {
          scope: "work_item",
          work_item_id: development.id,
          // Past C-743's three days: only the human action keeps it.
          released_at: new Date(now - 5 * 86_400_000).toISOString(),
        },
      ],
      [
        "A-905",
        {
          runtime_ref: {
            machine_id: "steamdeck",
            runtime_machine: "steamdeck",
            terminal_ref: "steamdeck/t1",
            agent_name: "fixture",
          },
        },
      ],
    ] as const) {
      const a = tx.assignments.get(f.project_id, id as AssignmentId);
      tx.assignments.put(f.project_id, { ...a, ...extra } as Assignment);
    }
    tx.human_actions.put(f.project_id, {
      id: "HA-1",
      card_id: development.card_id,
      status: "open",
      blocked_work_items: [],
      follow_up_work_items: [development.id],
    } as unknown as Parameters<typeof tx.human_actions.put>[1]);
  });
  replies.set("mac-mini", {
    results: [{ name: "A-903", state: "in_use", freed_bytes: 0 }],
    complete: true,
  });
  usage.set("mac-mini", {
    usage: [{ name: "A-903", bytes: 7 * GIB, temporary_bytes: 6 * GIB }],
    total_bytes: 7 * GIB,
    complete: true,
  });
  usage.set("steamdeck", {
    usage: [{ name: "A-905", bytes: 4 * GIB, temporary_bytes: 3 * GIB }],
    total_bytes: 4 * GIB,
    complete: true,
  });
  await sweep().sweep();
  // The human action does not stop the temporary removal being tried.
  expect(calls.find((c) => c.machine === "mac-mini")?.names).toEqual(["A-903"]);
  // An unconfirmed terminal exit does.
  expect(calls.some((c) => c.machine === "steamdeck")).toBe(false);
  const released = (machine: string) =>
    listRunUsage(f.store, f.project_id).find((r) => r.machine_id === machine)
      ?.measured?.released;
  expect(released("mac-mini")).toMatchObject({
    largest: [
      {
        assignment_id: "A-903",
        temporary_hold: "in_use_by_process",
        directory_hold: "human_action",
      },
    ],
    temporary_holds: {
      in_use_by_process: { count: 1, temporary_bytes: 6 * GIB },
    },
  });
  expect(released("steamdeck")).toMatchObject({
    largest: [
      {
        assignment_id: "A-905",
        temporary_hold: "terminal_unconfirmed",
        directory_hold: "released_recently",
      },
    ],
    temporary_holds: {
      terminal_unconfirmed: { count: 1, temporary_bytes: 3 * GIB },
    },
  });
});
