import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Assignment, Run, Runtime } from "@cardigan/domain";
import {
  dispatchRun,
  finishRun,
  issueInstruction,
  updateWorkItem,
} from "@cardigan/domain";
import {
  DeviceRegistry,
  loadRunCapacityConfig,
  MachineLeases,
  type ResourceProbe,
} from "@cardigan/host";
import {
  beginMachineObservation,
  completeMachineObservation,
} from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { Dispatcher, type DispatcherOptions } from "./dispatch.js";

// C-943 (SEN-C-614): a Run needing the device and the emulator queued first,
// later Runs each needing one of them. Each time one freed up, a later
// single-resource Run took it, so the earlier Run never had both. Real
// SQLite, fake runtime, no CPU load.
let f: ReturnType<typeof dispatchFixture>,
  runtime: Runtime,
  options: DispatcherOptions;
beforeEach(() => {
  f = dispatchFixture();
  runtime = {
    status: vi.fn(async () => ({
      ok: true,
      value: { process: "alive", agent: "idle", observed_seq: 1 },
    })),
    wake: vi.fn(async () => ({ ok: true, value: { sent: true } })),
    provision: async () => {
      throw new Error("use host callback");
    },
    release: vi.fn(async () => ({ ok: true, value: undefined })),
    interrupt: async () => ({ ok: true, value: undefined }),
    resume_or_replace: async () => {
      throw new Error("unused");
    },
    human_entry: async () => ({ ok: true, value: "fixture" }),
  };
  options = {
    store: f.store,
    runtime,
    clock: f.clock,
    deliveryLeaseMs: 1000,
    snapshot: vi.fn(async () => ({
      model: "new-model",
      agent_cli_version: "new-cli",
    })),
    startRun: vi.fn(async ({ run, assignment }) => {
      f.apply((s, a, p) =>
        dispatchRun(
          s,
          a,
          { run_id: run.id, runtime_ref: f.refFor(assignment) },
          p,
        ),
      );
    }),
  };
});
afterEach(() => f.close());

type Owner = ReturnType<typeof f.create>;
function owner(capabilities: string[], running = false): Owner {
  const o = f.create();
  f.apply((s, a, p) =>
    updateWorkItem(
      s,
      a,
      { work_item_id: o.item.id, requirements: { capabilities } },
      p,
    ),
  );
  f.session(o.assignment, !running);
  return o;
}
function instruct(o: Owner) {
  f.advance(1000);
  f.apply((s, a, p) =>
    issueInstruction(
      s,
      a,
      { card_id: o.card.id, work_item_id: o.item.id, body: "Do the work" },
      p,
    ),
  );
}
function finish(o: Owner) {
  const run = f
    .state()
    .runs.find(
      (r) => r.assignment_id === o.assignment.id && r.status === "running",
    );
  if (!run) throw new Error("Missing running Run");
  f.apply(
    (s, a, p) =>
      finishRun(
        s,
        a,
        { run_id: run.id, outcome: "completed", summary: "done" },
        p,
      ),
    f.actorFor(o.assignment),
  );
}
const latest = (o: Owner): Run | undefined =>
  f.state().runs.findLast((r) => r.assignment_id === o.assignment.id);
const status = (o: Owner) => latest(o)?.status;
const reason = (o: Owner) =>
  (
    f.store.database
      .prepare(
        "SELECT reason FROM machine_resource_waits WHERE project=? AND run_id=?",
      )
      .get(f.project, latest(o)?.id ?? "") as { reason?: string } | undefined
  )?.reason;

const TABLET = "WGC6R21609003324";
const PHONE = "R58N12345";
/** Tablets listed on the machine and enabled for the project (C-817). */
function observeTablets(ids: readonly string[] = [TABLET]) {
  const at = f.clock.now();
  const tablets = ids.map((id) => ({
    type: "android.device",
    id,
    state: "available" as const,
    model: "MRR-W39",
  }));
  const registry = new DeviceRegistry(f.store);
  for (const tablet of tablets) {
    if (!registry.get("local", tablet.type, tablet.id))
      registry.discover("local", tablet, at);
    f.store.database
      .prepare(
        "UPDATE machine_devices SET status='enabled', projects=?, initialized_at=? WHERE machine='local' AND type=? AND device=?",
      )
      .run(JSON.stringify([f.project]), at, tablet.type, tablet.id);
  }
  const actor = { kind: "system" as const, project_id: f.project };
  const id = `obs-${at}`;
  beginMachineObservation(f.store, actor, f.project, "local", id, at);
  completeMachineObservation(
    f.store,
    actor,
    f.project,
    "local",
    id,
    {
      status: "passed",
      checked_at: at,
      blockers: [],
      launch_enabled: true,
      devices: tablets,
    },
    [],
  );
}

async function dispatcher(
  extra: Record<string, unknown> = {},
  devices: readonly string[] = [TABLET],
) {
  await writeFile(
    join(f.dataDir, "run-capacity.yaml"),
    JSON.stringify({
      ...extra,
      machines: {
        local: {
          limit: 8,
          resources: {
            "android.device": devices.length,
            "android.emulator": 1,
            godot: 3,
          },
          adb_slots: {
            resources: ["android.emulator", "android.device"],
            adb_port_base: 15100,
            emulator_port_base: 5600,
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  const cfg = await loadRunCapacityConfig({ configDir: f.dataDir });
  expect(cfg.errors).toEqual([]);
  const probe = Object.assign(
    vi.fn(async () => "target-1"),
    {
      adb: vi.fn(async (c: { action: string }) => ({
        target: "target-1",
        found: c.action === "check" ? 0 : 1,
        left: 0,
      })),
    },
  ) as unknown as ResourceProbe;
  const leases = new MachineLeases(f.store, cfg, probe);
  observeTablets(devices);
  return {
    leases,
    dispatcher: new Dispatcher({
      ...options,
      leases,
      resourceLimits: cfg.resourcesForMachine,
      runLimit: () => 8,
    }),
  };
}

/** Device and emulator held; the earlier Run needs both, later Runs one each. */
function scene() {
  const deviceHolder = owner(["android.device"], true);
  const emulatorHolder = owner(["android.emulator"], true);
  const earlier = owner(["android.device", "android.emulator", "godot"]);
  const emulatorOnly = owner(["android.emulator"]);
  const deviceOnly = owner(["android.device"]);
  const godotOnly = owner(["godot"]);
  instruct(earlier);
  instruct(emulatorOnly);
  instruct(deviceOnly);
  instruct(godotOnly);
  return {
    deviceHolder,
    emulatorHolder,
    earlier,
    emulatorOnly,
    deviceOnly,
    godotOnly,
  };
}
const id = (o: Owner) => latest(o)?.id;
const ids = (...owners: Owner[]) => owners.map(id);
const assignments = (...owners: Owner[]) =>
  owners.map((o) => o.assignment.id as Assignment["id"]);

test("C-943 resources freed one by one go to the earlier Run needing both; later single-resource Runs do not cut in", async () => {
  const { dispatcher: d } = await dispatcher();
  const s = scene();
  await d.tick();
  expect(
    ids(s.earlier, s.emulatorOnly, s.deviceOnly).map((run) =>
      f.state().runs.find((r) => r.id === run),
    ),
  ).toMatchObject([
    { status: "queued" },
    { status: "queued" },
    { status: "queued" },
  ]);
  // godot has free slots to spare: an ordinary later Run is not held back.
  expect(status(s.godotOnly)).toBe("dispatched");

  // The emulator frees first. Before C-943 the emulator-only Run took it.
  finish(s.emulatorHolder);
  await d.tick();
  await d.tick();
  expect(status(s.earlier)).toBe("queued");
  expect(status(s.emulatorOnly)).toBe("queued");
  expect(reason(s.emulatorOnly)).toBe(`等前面的 ${id(s.earlier)} 凑齐资源`);

  // Then the device: the earlier Run has both and starts first.
  finish(s.deviceHolder);
  await d.tick();
  expect(status(s.earlier)).toBe("dispatched");
  expect(latest(s.earlier)?.resource_keys).toEqual([
    "android.device",
    "android.emulator",
    "godot",
  ]);
  expect(status(s.emulatorOnly)).toBe("queued");
  expect(status(s.deviceOnly)).toBe("queued");
  // No hold is left behind once the earlier Run has started.
  expect(reason(s.emulatorOnly)).not.toContain("凑齐资源");
  expect(assignments(s.earlier)).toHaveLength(1);
});

test("C-943 an earlier Run whose other resource is reserved by another project does not hold the free one", async () => {
  const { dispatcher: d, leases } = await dispatcher();
  f.store.createProject({ id: "priority" });
  const at = f.clock.now();
  await leases.reserve(
    {
      kind: "human" as const,
      project_id: "priority",
      member_id: "M-1",
      project_role: "owner" as const,
      via: "cli" as const,
    },
    "local",
    "android.device",
    at,
    new Date(Date.parse(at) + 24 * 3_600_000).toISOString(),
    () => at,
  );
  const earlier = owner(["android.device", "android.emulator"]);
  const emulatorOnly = owner(["android.emulator"]);
  instruct(earlier);
  instruct(emulatorOnly);
  await d.tick();
  await d.tick();
  expect(status(earlier)).toBe("queued");
  expect(reason(earlier)).toContain("android.device");
  // The machine keeps working: the emulator is not kept for a Run that
  // cannot have the device for a day.
  expect(status(emulatorOnly)).toBe("dispatched");
});

test("C-943 an earlier Run keeps a free resource for at most the hold window, then lets later Runs have it", async () => {
  const { dispatcher: d } = await dispatcher({
    queued_assembly_hold_minutes: 10,
  });
  const deviceHolder = owner(["android.device"], true);
  const earlier = owner(["android.device", "android.emulator"]);
  const emulatorOnly = owner(["android.emulator"]);
  instruct(earlier);
  instruct(emulatorOnly);
  await d.tick();
  expect(status(emulatorOnly)).toBe("queued");
  expect(reason(emulatorOnly)).toBe(`等前面的 ${id(earlier)} 凑齐资源`);
  f.advance(9 * 60_000);
  await d.tick();
  expect(status(emulatorOnly)).toBe("queued");
  // The device stays taken: after 10 minutes the emulator goes to the later Run.
  f.advance(60_000);
  await d.tick();
  expect(status(emulatorOnly)).toBe("dispatched");
  expect(status(earlier)).toBe("queued");
  expect(status(deviceHolder)).toBe("running");
});

test("C-943 (V-3737) an earlier Run waiting for its one leased device does not keep another device it cannot use", async () => {
  const { dispatcher: d } = await dispatcher({}, [TABLET, PHONE]);
  // The holder really leases the tablet (through the dispatcher).
  const holder = owner([`android.device:${TABLET}`]);
  instruct(holder);
  await d.tick();
  expect(status(holder)).toBe("dispatched");
  const earlier = owner([`android.device:${TABLET}`]);
  const anyDevice = owner(["android.device"]);
  instruct(earlier);
  instruct(anyDevice);
  await d.tick();
  await d.tick();
  expect(status(earlier)).toBe("queued");
  expect(reason(earlier)).toContain("没有空闲的可用设备");
  // The phone is free and only the later Run can use it: it starts as before.
  expect(status(anyDevice)).toBe("dispatched");
  expect(reason(anyDevice)).toBeUndefined();
});
