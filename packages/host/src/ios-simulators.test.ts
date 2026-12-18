import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Assignment, Machine, Run } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { assignment, run } from "../../domain/src/commands/test-fixtures.js";
import {
  IOS_SIMULATOR_SCRIPT,
  type IosSimulatorDevice,
  type IosSimulatorOutcome,
  type IosSimulatorProbe,
  type IosSimulatorProbeContext,
  iosSimulatorTargetProbe,
} from "./ios-simulator-probe.js";
import {
  attributeSimulators,
  IOS_SIMULATOR_WAIT_REASON,
  IosSimulators,
} from "./ios-simulators.js";
import { MachineLeases } from "./resource-leases.js";
import type { ResourceProbe } from "./resource-probe.js";
import { loadRunCapacityConfig } from "./run-capacity-config.js";

// C-1029 (SEN-C-884 / SEN-C-886): a Run booted a simulator and ended; it
// stayed Booted and the next Run found it occupied. Real SQLite, fake worker.
const PROJECT = "sensen";
const MACHINE = "mac-mini";
const IOS = "ios.simulator";
const at = "2032-02-01T00:00:00.000Z";
const t = (ms: number) => new Date(Date.parse(at) + ms).toISOString();
const MIN = 60_000;
const U = (n: number) => `0000000${n}-AAAA-BBBB-CCCC-DDDDDDDDDDDD`;
let dir: string, store: Store;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cg-ios-"));
  store = Store.open({ dataDir: dir });
  store.createProject({ id: PROJECT });
  store.uow.run((tx) =>
    tx.machines.put(PROJECT, {
      id: MACHINE,
      label: MACHINE,
      herdr_machine: MACHINE,
      os: "darwin",
      arch: "arm64",
      tags: [],
      max_assignments: 4,
      status: "online",
      last_seen: at,
    } as unknown as Machine),
  );
});
afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function owner(n: number) {
  const a = { ...assignment(n), machine_id: MACHINE } as Assignment;
  store.uow.run((tx) => tx.assignments.put(PROJECT, a));
  return a;
}
function putRun(n: number, a: number, patch: Partial<Run>) {
  const r = {
    ...run(n, a),
    trigger_event_id: `${"0".repeat(24)}${String(n).padStart(2, "0")}`,
    resource_keys: [IOS],
    ...patch,
  } as Run;
  store.uow.run((tx) => tx.runs.put(PROJECT, r));
  return r;
}
const ended = (n: number, a: number, start: number, end: number) =>
  putRun(n, a, {
    status: "completed",
    outcome: "completed",
    started_at: t(start),
    finished_at: t(end),
  });
const booted = (n: number, agoMs: number): IosSimulatorDevice => ({
  udid: U(n),
  name: `iPhone ${n}`,
  state: "booted",
  boot_age_seconds: agoMs / 1000,
});
const events = (type: string) =>
  store
    .getUpdates({ project_id: PROJECT })
    .events.filter((e) => e.type === type)
    .map((e) => e.payload);

function fakeProbe(
  devices: () => IosSimulatorDevice[] | undefined,
  outcome: (udid: string) => IosSimulatorOutcome = (u) =>
    devices()?.find((d) => d.udid === u)?.state === "booted"
      ? "shutdown"
      : "not_booted",
) {
  const calls: IosSimulatorProbeContext[] = [];
  const probe = vi.fn<IosSimulatorProbe>(async (c) => {
    calls.push(c);
    const listed = devices();
    if (!listed) return undefined;
    return {
      target: "t",
      supported: true,
      devices: c.action === "list" ? listed : [],
      results:
        c.action === "stop"
          ? c.devices.map(([udid]) => ({ udid, outcome: outcome(udid) }))
          : [],
    };
  });
  return { probe, calls };
}

test("C-1029: an ended Run's simulators are shut down; one already running before it, or booted during a live simulator Run, is not touched; the slot is held until then", async () => {
  owner(1);
  owner(2);
  // The ended Run ran from -30 min to -1 min.
  ended(1, 1, -30 * MIN, -MIN);
  // Another simulator Run of the project started 10 min ago and is running.
  putRun(2, 2, { status: "running", started_at: t(-10 * MIN) });
  const { probe, calls } = fakeProbe(() => [
    booted(1, 20 * MIN), // booted during the ended Run
    booted(0, 120 * MIN), // before it started
    booted(2, 5 * MIN), // the live Run may have booted it
  ]);
  const ios = new IosSimulators(store, probe);
  // Even before any reconcile pass (e.g. right after a restart).
  expect(ios.blocked(MACHINE, [IOS], at)).toBe(IOS_SIMULATOR_WAIT_REASON);
  expect(ios.blocked(MACHINE, ["android.emulator"], at)).toBeUndefined();
  expect(ios.blocked("other", [IOS], at)).toBeUndefined();
  expect(ios.freeCount(MACHINE, IOS, at)).toBe(0);

  await ios.reconcile(PROJECT, () => at);
  expect(calls.map((c) => c.action)).toEqual(["list", "stop"]);
  expect(calls[1]).toMatchObject({
    action: "stop",
    project: PROJECT,
    machine: MACHINE,
    devices: [[U(1), 1200, false]],
  });
  expect(events("machine_ios_simulator_released")).toEqual([
    {
      machine: MACHINE,
      run_id: "R-1",
      assignment_id: "A-1",
      started_at: t(-30 * MIN),
      result: "closed",
      closed: U(1),
      devices: `${U(1)}:shutdown`,
      kept: `${U(0)}:before_run,${U(2)}:live_run`,
    },
  ]);
  expect(ios.blocked(MACHINE, [IOS], at)).toBeUndefined();
  expect(ios.freeCount(MACHINE, IOS, at)).toBeUndefined();
  // Settled once; a restart reads the recorded event and does nothing again.
  await ios.reconcile(PROJECT, () => t(MIN));
  const again = new IosSimulators(store, probe);
  expect(again.blocked(MACHINE, [IOS], t(MIN))).toBeUndefined();
  await again.reconcile(PROJECT, () => t(MIN));
  expect(calls).toHaveLength(2);
});

test("C-1029: a running Run holds nothing extra; once it ends its cleanup starts on the next pass", async () => {
  owner(1);
  putRun(1, 1, { status: "running", started_at: t(-5 * MIN) });
  const { probe, calls } = fakeProbe(() => [booted(1, 4 * MIN)]);
  const ios = new IosSimulators(store, probe);
  await ios.reconcile(PROJECT, () => at);
  expect(calls).toEqual([]);
  expect(ios.blocked(MACHINE, [IOS], at)).toBeUndefined();
  // finish_run: completed, session may stay idle.
  putRun(1, 1, {
    status: "completed",
    outcome: "completed",
    started_at: t(-5 * MIN),
    finished_at: t(10_000),
  });
  expect(ios.blocked(MACHINE, [IOS], t(11_000))).toBe(
    IOS_SIMULATOR_WAIT_REASON,
  );
  await ios.reconcile(PROJECT, () => t(11_000));
  expect(calls.map((c) => c.action)).toEqual(["list", "stop"]);
  expect(ios.blocked(MACHINE, [IOS], t(11_000))).toBeUndefined();
});

test("C-1029: nothing found is recorded and frees the slot; an unreachable worker is retried with backoff", async () => {
  owner(1);
  ended(1, 1, -30 * MIN, -MIN);
  let reachable = false;
  const { probe, calls } = fakeProbe(() =>
    reachable ? [booted(0, 120 * MIN)] : undefined,
  );
  const ios = new IosSimulators(store, probe);
  await ios.reconcile(PROJECT, () => at);
  expect(events("machine_ios_simulator_release_pending")).toEqual([
    { machine: MACHINE, run_id: "R-1", reason: "目标不可达或未确认" },
  ]);
  expect(ios.blocked(MACHINE, [IOS], at)).toBe(IOS_SIMULATOR_WAIT_REASON);
  // Not again before the backoff (30 s).
  await ios.reconcile(PROJECT, () => t(10_000));
  expect(calls).toHaveLength(1);
  reachable = true;
  await ios.reconcile(PROJECT, () => t(31_000));
  expect(calls.map((c) => c.action)).toEqual(["list", "list"]);
  expect(events("machine_ios_simulator_released")).toMatchObject([
    {
      run_id: "R-1",
      result: "none_found",
      closed: "",
      kept: `${U(0)}:before_run`,
    },
  ]);
  expect(ios.blocked(MACHINE, [IOS], t(31_000))).toBeUndefined();
});

test("C-1029: a shutdown that keeps failing records why, and the slot is released after the hold time instead of staying held", async () => {
  owner(1);
  ended(1, 1, -30 * MIN, -MIN);
  const { probe, calls } = fakeProbe(
    () => [booted(1, 20 * MIN)],
    () => "failed",
  );
  const ios = new IosSimulators(store, probe, { holdMs: 5 * MIN });
  await ios.reconcile(PROJECT, () => at);
  expect(events("machine_ios_simulator_release_pending")).toEqual([
    {
      machine: MACHINE,
      run_id: "R-1",
      reason: "模拟器关闭失败",
      devices: `${U(1)}:failed`,
    },
  ]);
  expect(ios.blocked(MACHINE, [IOS], at)).toBe(IOS_SIMULATOR_WAIT_REASON);
  await ios.reconcile(PROJECT, () => t(31_000));
  expect(calls.map((c) => c.action)).toEqual(["list", "stop", "list", "stop"]);
  // Same reason: recorded once.
  expect(events("machine_ios_simulator_release_pending")).toHaveLength(1);
  // Four minutes after the Run ended the hold (5 min) is over.
  expect(ios.blocked(MACHINE, [IOS], t(4 * MIN))).toBeUndefined();
  await ios.reconcile(PROJECT, () => t(4 * MIN));
  expect(events("machine_ios_simulator_released")).toMatchObject([
    { run_id: "R-1", result: "gave_up", reason: "模拟器关闭失败" },
  ]);
  await ios.reconcile(PROJECT, () => t(10 * MIN));
  expect(calls).toHaveLength(4);
});

test("C-1029: a Run that started again is a new life: cleaned again after it ends again", async () => {
  owner(1);
  ended(1, 1, -30 * MIN, -2 * MIN);
  const { probe, calls } = fakeProbe(() => []);
  const ios = new IosSimulators(store, probe);
  await ios.reconcile(PROJECT, () => at);
  expect(events("machine_ios_simulator_released")).toHaveLength(1);
  putRun(1, 1, { status: "running", started_at: t(MIN) });
  await ios.reconcile(PROJECT, () => t(MIN));
  expect(calls).toHaveLength(1);
  putRun(1, 1, {
    status: "failed",
    outcome: "failed",
    started_at: t(MIN),
    finished_at: t(2 * MIN),
  });
  expect(ios.blocked(MACHINE, [IOS], t(2 * MIN))).toBe(
    IOS_SIMULATOR_WAIT_REASON,
  );
  await ios.reconcile(PROJECT, () => t(2 * MIN));
  expect(events("machine_ios_simulator_released")).toHaveLength(2);
  expect(calls.map((c) => c.action)).toEqual(["list", "list"]);
});

test("C-1029: boot times come from boot ages, with a small margin at the Run's start and a minute after its end", () => {
  const received = Date.parse(at);
  const window = { start: received - 10 * MIN, end: received - 5 * MIN };
  const { mine, kept } = attributeSimulators(
    [
      booted(1, 10 * MIN + 3_000), // 3 s before start: within the margin
      booted(2, 10 * MIN + 30_000),
      booted(3, 4 * MIN + 30_000), // 30 s after the end
      booted(4, 2 * MIN),
      { udid: U(5), name: "x", state: "booted" },
      { udid: U(6), name: "y", state: "shutdown", boot_age_seconds: 1 },
    ],
    window,
    [],
    received,
  );
  expect(mine.map((d) => d.udid)).toEqual([U(1), U(3)]);
  expect(kept.map((k) => [k.device.udid, k.why])).toEqual([
    [U(2), "before_run"],
    [U(4), "after_run"],
    [U(5), "boot_unknown"],
  ]);
});

test("C-1029: host operations shut down an Assignment's simulators and delete those its Runs created, or exactly the named UDIDs; a live simulator Run's device is refused", async () => {
  const a = owner(1);
  owner(2);
  ended(1, 1, -60 * MIN, -40 * MIN);
  // A-1 is still in use: its current Run is live and booted U(4).
  putRun(3, 1, { status: "running", started_at: t(-10 * MIN) });
  const devices: IosSimulatorDevice[] = [
    { ...booted(1, 50 * MIN), created_age_seconds: 50 * 60 }, // created in R-1
    { ...booted(2, 45 * MIN), created_age_seconds: 900 * 60 }, // booted in R-1
    {
      udid: U(3),
      name: "iPhone 3",
      state: "shutdown",
      created_age_seconds: 55 * 60,
    },
    { ...booted(4, 5 * MIN), created_age_seconds: 5 * 60 },
    booted(9, 300 * MIN),
  ];
  const { probe, calls } = fakeProbe(
    () => devices,
    (u) => (u === U(2) ? "shutdown" : "deleted"),
  );
  const ios = new IosSimulators(store, probe);
  const result = await ios.stop(
    PROJECT,
    { machine: MACHINE, assignment: a },
    () => at,
    "A-9",
  );
  expect(calls[0]).toMatchObject({ action: "list", created_within: 3605 });
  expect(calls[1]).toMatchObject({
    action: "stop",
    devices: [
      [U(1), 3000, true],
      [U(2), 2700, false],
      [U(3), null, true],
    ],
  });
  expect(result).toEqual({
    machine_id: MACHINE,
    supported: true,
    devices: [
      {
        udid: U(1),
        name: "iPhone 1",
        basis: "created_in_run",
        outcome: "deleted",
      },
      {
        udid: U(2),
        name: "iPhone 2",
        basis: "booted_in_run",
        outcome: "shutdown",
      },
      {
        udid: U(3),
        name: "iPhone 3",
        basis: "created_in_run",
        outcome: "deleted",
      },
    ],
    kept: [{ udid: U(4), name: "iPhone 4", why: "in_use" }],
  });
  expect(events("machine_ios_simulators_stopped")).toEqual([
    {
      machine: MACHINE,
      requested_by: "A-9",
      assignment_id: "A-1",
      devices: `${U(1)}:deleted,${U(2)}:shutdown,${U(3)}:deleted`,
      left: 0,
    },
  ]);

  calls.length = 0;
  const named = await ios.stop(
    PROJECT,
    { machine: MACHINE, udids: [U(9), U(4), U(7), "not-a-udid"] },
    () => at,
    "A-9",
  );
  expect(calls[1]).toMatchObject({
    action: "stop",
    devices: [
      [U(9), 18000, true],
      [U(7), null, true],
    ],
  });
  expect(named?.kept).toEqual([
    { udid: U(4), name: "iPhone 4", why: "in_use" },
  ]);
  expect(named?.devices.map((d) => [d.udid, d.basis])).toEqual([
    [U(9), "udid"],
    [U(7), "udid"],
  ]);
});

test("C-1029: the worker script lists booted devices with their boot age, shuts down only the same boot, deletes when asked, and is unsupported off macOS", async () => {
  const fake = await mkdtemp(join(tmpdir(), "cg-ios-fake-"));
  try {
    const state = join(fake, "state.json");
    const uid = process.getuid?.() ?? 0;
    await writeFile(
      state,
      JSON.stringify({
        [U(1)]: { name: "iPhone 15", state: "Booted", etime: "20:00" },
        [U(2)]: { name: "iPad", state: "Booted", etime: "1-02:00:00" },
        [U(3)]: { name: "Old", state: "Shutdown", etime: null },
        [U(4)]: { name: "Again", state: "Booted", etime: "00:05" },
      }),
    );
    const xcrun = join(fake, "xcrun");
    await writeFile(
      xcrun,
      `#!/usr/bin/python3
import json,sys
p=${JSON.stringify(state)}
s=json.load(open(p))
a=sys.argv[2:]
if a[0]=='list':
 print(json.dumps({'devices':{'com.apple.CoreSimulator.SimRuntime.iOS-17-5':[{'udid':u,'name':d['name'],'state':d['state']} for u,d in s.items()]}}))
elif a[0]=='shutdown':
 s[a[1]]['state']='Shutdown'
elif a[0]=='delete':
 del s[a[1]]
json.dump(s,open(p,'w'))
`,
    );
    const ps = join(fake, "ps");
    await writeFile(
      ps,
      `#!/usr/bin/python3
import json
s=json.load(open(${JSON.stringify(state)}))
print('${uid} 1:00 /usr/sbin/sshd')
for u,d in s.items():
 if d['state']=='Booted': print('  ${uid}   %s launchd_sim /Users/x/Library/Developer/CoreSimulator/Devices/%s/data/var/run/launchd_bootstrap.plist' % (d['etime'],u))
print('99999 20:00 launchd_sim /Users/y/Library/Developer/CoreSimulator/Devices/${U(8)}/data/x')
`,
    );
    await chmod(xcrun, 0o755);
    await chmod(ps, 0o755);
    const script = IOS_SIMULATOR_SCRIPT.replace(
      "sys.platform!='darwin' or not os.path.exists('/usr/bin/xcrun')",
      "False",
    )
      .replaceAll("'/usr/bin/xcrun'", `'${xcrun}'`)
      .replace("'/bin/ps'", `'${ps}'`);
    const run = async (_config: unknown, args: readonly string[]) =>
      (
        await promisify(execFile)("/usr/bin/python3", [
          "-I",
          "-B",
          "-c",
          script,
          String(args[4]),
        ])
      ).stdout;
    const probe = iosSimulatorTargetProbe(
      async () => ({ config: { mode: "local" } as never, target: "t" }),
      run,
    );
    const ctx = { project: PROJECT, machine: MACHINE, generation: "g" };
    const listed = await probe({ ...ctx, action: "list" });
    expect(listed).toEqual({
      target: "t",
      supported: true,
      devices: [
        {
          udid: U(1),
          name: "iPhone 15",
          state: "booted",
          boot_age_seconds: 1200,
        },
        { udid: U(2), name: "iPad", state: "booted", boot_age_seconds: 93600 },
        { udid: U(4), name: "Again", state: "booted", boot_age_seconds: 5 },
      ],
      results: [],
    });
    const stopped = await probe({
      ...ctx,
      action: "stop",
      devices: [
        [U(1), 1200, false],
        [U(4), 600, false], // booted again since listed: left alone
        [U(3), null, true],
        [U(7), null, true],
      ],
    });
    expect(stopped?.results).toEqual([
      { udid: U(1), outcome: "shutdown" },
      { udid: U(4), outcome: "rebooted" },
      { udid: U(3), outcome: "deleted" },
      { udid: U(7), outcome: "absent" },
    ]);
    const after = await probe({ ...ctx, action: "list" });
    expect(after?.devices.map((d) => d.udid)).toEqual([U(2), U(4)]);
    // A wrong generation is not an answer.
    expect(
      await iosSimulatorTargetProbe(
        async () => ({ config: { mode: "local" } as never, target: "t" }),
        async () => JSON.stringify({ generation: "other", supported: false }),
      )({ ...ctx, action: "list" }),
    ).toBeUndefined();
    // The unpatched script on a Linux worker.
    if (process.platform === "linux") {
      const real = iosSimulatorTargetProbe(
        async () => ({ config: { mode: "local" } as never, target: "t" }),
        async (_c, args) =>
          (await promisify(execFile)("/usr/bin/python3", [...args])).stdout,
      );
      expect(await real({ ...ctx, action: "list" })).toEqual({
        target: "t",
        supported: false,
        devices: [],
        results: [],
      });
    }
  } finally {
    await rm(fake, { recursive: true, force: true });
  }
});

test("C-1029: machine admission of any project waits for the cleanup on that machine; the wait is transient for the C-943 hold", async () => {
  await writeFile(
    join(dir, "run-capacity.yaml"),
    JSON.stringify({
      machines: { [MACHINE]: { limit: 4, resources: { [IOS]: 1 } } },
    }),
    { mode: 0o600 },
  );
  const cfg = await loadRunCapacityConfig({ configDir: dir });
  expect(cfg.errors).toEqual([]);
  const { probe: ios, calls } = fakeProbe(() => [booted(1, 20 * MIN)]);
  const probe = Object.assign(
    vi.fn(async () => "t"),
    { ios },
  ) as unknown as ResourceProbe;
  const leases = new MachineLeases(store, cfg, probe);
  owner(1);
  ended(1, 1, -30 * MIN, -MIN);
  for (const project of [PROJECT, "another-project"])
    expect(leases.blocked(project, MACHINE, [IOS], at)).toBe(
      IOS_SIMULATOR_WAIT_REASON,
    );
  expect(leases.blocked(PROJECT, MACHINE, ["godot"], at)).toBeUndefined();
  expect(leases.assemblyBlock(PROJECT, MACHINE, [IOS], at)).toBe("transient");
  expect(leases.freeUnits(MACHINE, IOS, at)).toBe(0);
  await leases.reconcile(PROJECT, () => at);
  await leases.ios.idle();
  expect(calls.map((c) => c.action)).toEqual(["list", "stop"]);
  expect(leases.blocked(PROJECT, MACHINE, [IOS], at)).toBeUndefined();
  expect(leases.assemblyBlock(PROJECT, MACHINE, [IOS], at)).toBeUndefined();
});
