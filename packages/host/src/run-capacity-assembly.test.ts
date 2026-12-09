import type { Assignment, QueuedRun } from "@cardigan/domain";
import type { ReadRepositories, Store } from "@cardigan/store";
import { expect, test } from "vitest";
import {
  type AssemblyLeases,
  assemblyHold,
  assemblyHoldReason,
  noteAdmissionBlock,
} from "./run-capacity.js";

// C-943: unit view of the hold rule; the dispatcher test covers the scene.
const at = "2032-02-01T00:00:00.000Z";
const minutes = (n: number) =>
  new Date(Date.parse(at) + n * 60_000).toISOString();
const entry = {
  project_id: "first",
  run_id: "R-1",
  assignment_id: "A-1",
  machine_id: "mac",
} as unknown as QueuedRun;
const owner = { id: "A-1", machine_id: "mac" } as unknown as Assignment;
const earlierKeys = ["android.device", "android.emulator", "godot"];

function setup(
  options: {
    block?: "transient" | "persistent" | undefined;
    emulator?: { limit: number; occupied: number };
    godot?: { limit: number; occupied: number };
  } = {},
) {
  const store = {} as Store;
  const tx = {
    runs: { get: () => ({ status: "queued" }) },
  } as unknown as ReadRepositories;
  const leases: AssemblyLeases = {
    assemblyBlock: () => options.block,
    freeUnits: () => undefined,
    idleDevices: () => undefined,
    deviceFor: () => undefined,
  };
  const resources = new Map([
    ["android.emulator", options.emulator ?? { limit: 1, occupied: 0 }],
    ["godot", options.godot ?? { limit: 3, occupied: 0 }],
  ]);
  const hold = (keys: readonly string[], now = at, admissible = true) =>
    assemblyHold({
      store,
      tx,
      machine: "mac",
      project: "first",
      keys,
      resources,
      leases,
      now,
      holdMs: 10 * 60_000,
      scarce: ["android.emulator", "android.device", "godot"],
      admissible: () => admissible,
    })(entry, owner, earlierKeys);
  return { store, hold };
}

test("C-943 only the last free unit of a shared scarce resource is kept, for an admissible waiter without a persistent block", () => {
  expect(setup({ block: "transient" }).hold(["android.emulator"])).toBe(true);
  // godot has three free slots: taking one leaves enough.
  expect(setup({ block: "transient" }).hold(["godot"])).toBe(false);
  expect(
    setup({ block: "transient", godot: { limit: 3, occupied: 2 } }).hold([
      "godot",
    ]),
  ).toBe(true);
  // Nothing shared, or the later Run claims nothing.
  expect(setup({ block: "transient" }).hold(["blender"])).toBe(false);
  expect(setup({ block: "transient" }).hold([])).toBe(false);
  // Reserved elsewhere, offline device...: never kept.
  expect(setup({ block: "persistent" }).hold(["android.emulator"])).toBe(false);
  // Over its own project quota or without a run target: never kept.
  expect(
    setup({ block: "transient" }).hold(["android.emulator"], at, false),
  ).toBe(false);
});

test("C-943 the hold alternates: kept for the window, then released for as long, then kept again", () => {
  const { hold } = setup({ block: "transient" });
  expect(hold(["android.emulator"], at)).toBe(true);
  expect(hold(["android.emulator"], minutes(9))).toBe(true);
  expect(hold(["android.emulator"], minutes(10))).toBe(false);
  expect(hold(["android.emulator"], minutes(19))).toBe(false);
  expect(hold(["android.emulator"], minutes(20))).toBe(true);
});

test("C-943 a waiter whose resources look free again keeps nothing if its last admission failed persistently", () => {
  const { store, hold } = setup({ block: undefined });
  expect(hold(["android.emulator"])).toBe(true);
  noteAdmissionBlock(store, "first", "R-1", true);
  expect(hold(["android.emulator"])).toBe(false);
  noteAdmissionBlock(store, "first", "R-1", false);
  expect(hold(["android.emulator"])).toBe(true);
});

test("C-943 the queue reason names an earlier Run of the same project only", () => {
  expect(assemblyHoldReason("R-15324")).toBe("等前面的 R-15324 凑齐资源");
  expect(assemblyHoldReason("R-15324", false)).toBe(
    "等前面其它项目的 Run 凑齐资源",
  );
});

test("C-943 the window restarts once the waiter stops qualifying (e.g. a reservation came and went)", () => {
  const options: { block?: "transient" | "persistent" } = {
    block: "transient",
  };
  const { hold } = setup(options);
  expect(hold(["android.emulator"], at)).toBe(true);
  expect(hold(["android.emulator"], minutes(10))).toBe(false);
  options.block = "persistent";
  expect(hold(["android.emulator"], minutes(11))).toBe(false);
  options.block = "transient";
  expect(hold(["android.emulator"], minutes(12))).toBe(true);
  expect(hold(["android.emulator"], minutes(21))).toBe(true);
  expect(hold(["android.emulator"], minutes(22))).toBe(false);
});

test("C-943 (V-3737) a device the waiter cannot use is never kept; one it can use is kept only when the later Run would take it", () => {
  const store = {} as Store;
  const tx = {
    runs: { get: () => ({ status: "queued" }) },
  } as unknown as ReadRepositories;
  const run = (usable: string[], taken: string | undefined, limit = 3) =>
    assemblyHold({
      store,
      tx,
      machine: "mac",
      project: "second",
      keys: ["android.device"],
      resources: new Map([["android.device", { limit, occupied: 0 }]]),
      leases: {
        assemblyBlock: () => "transient",
        freeUnits: () => undefined,
        idleDevices: (project) => (project === "first" ? usable : ["Y"]),
        deviceFor: (project) => (project === "second" ? taken : undefined),
      },
      now: at,
      holdMs: 60_000,
      scarce: ["android.device"],
      admissible: () => true,
    })(entry, owner, ["android.device"]);
  // Its own device is held elsewhere; the later project's idle one is useless to it.
  expect(run([], "Y")).toBe(false);
  expect(run([], "Y", 1)).toBe(false);
  // It could use X: kept only if the later Run would take X (or the last slot).
  expect(run(["X"], "X")).toBe(true);
  expect(run(["X"], "Y")).toBe(false);
  expect(run(["X"], "Y", 1)).toBe(true);
  expect(run(["X", "Z"], "X")).toBe(false);
});
