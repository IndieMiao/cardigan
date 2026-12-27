import {
  type Assignment,
  createHostOpsAssignment,
  HOST_OPS_ROLE_TOOLS,
} from "@cardigan/domain";
import {
  machineHostOpsOwners,
  refreshMachineObservations,
} from "@cardigan/host";
import { loadCommandState, persistEffect, unwrap } from "@cardigan/mcp-server";
import {
  type MachineReadiness,
  readMachineObservations,
  Store,
} from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { routeProjectEvents } from "./dispatch-inbox.js";

const machine = "worker-a";
const execution = {
  mode: "agent-ssh" as const,
  dataDir: "/fixture",
  agentRoot: "/workers/fixture",
  machine,
  gid: 2201,
  identityFile: "/test/identity",
  knownHostsFile: "/test/hosts",
};
let time = Date.parse("2026-12-27T05:00:00.000Z");
const now = () => new Date(time).toISOString();
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

/** Projects in registration order, each with a standing host ops and `worker-a`. */
function fixture(projects: readonly string[]) {
  const store = Store.open({ dbPath: ":memory:" });
  stores.push(store);
  const ops = new Map<string, Assignment>();
  for (const project of projects) {
    store.createProject({ id: project });
    ops.set(
      project,
      store.uow.run((tx) => {
        tx.roles.put(project, {
          role_id: "host_ops",
          role_version: 1,
          allowed_tools: HOST_OPS_ROLE_TOOLS,
          capabilities: [],
        });
        const local = tx.machines.get(project, "local");
        if (!local) throw new Error("fixture machine missing");
        tx.machines.put(project, {
          ...local,
          id: machine,
          label: "Worker A",
          herdr_machine: machine,
        });
        const effect = unwrap(
          createHostOpsAssignment(
            loadCommandState(tx, project),
            {
              kind: "human",
              project_id: project,
              member_id: "M-1",
              project_role: "owner",
              via: "cli",
            },
            {},
            { ids: tx.ids, clock: { now } },
          ),
        );
        persistEffect(tx, project, effect);
        return effect.data.assignment;
      }),
    );
  }
  const items: { current: MachineReadiness["items"] } = { current: [] };
  /** One machine check of `project` on `worker-a` reporting `items.current`. */
  const check = async (project: string) => {
    time += 60_000;
    const registered = store.uow.read((tx) =>
      tx.machines.get(project, machine),
    );
    if (!registered) throw new Error("fixture machine missing");
    await refreshMachineObservations({
      store,
      project,
      machine,
      now,
      target: () => ({ machine: registered, execution }),
      check: async () => ({ blockers: [], launch_enabled: true }),
      catalog: () => [],
      readiness: vi.fn(async () => ({
        readiness: { checked_at: now(), items: items.current },
      })),
    });
  };
  /** Host action wakes each project's host ops has received so far. */
  const wakes = (project: string) => {
    routeProjectEvents(store, project);
    return store
      .listNotifications({ project_id: project })
      .filter(
        (n) =>
          n.kind === "human_action" &&
          n.recipient.kind === "assignment" &&
          n.recipient.assignment_id === ops.get(project)?.id,
      ).length;
  };
  const lose = (project: string) =>
    store.uow.run((tx) => {
      const a = ops.get(project);
      if (!a) throw new Error("fixture host ops missing");
      tx.assignments.put(project, { ...a, runtime_state: "lost" });
    });
  return { store, items, check, wakes, lose };
}

const disk = {
  key: "disk",
  status: "warning" as const,
  detail: "可用 3.0 GiB，低于 20 GiB",
};

test("C-1094: a machine-level readiness alert seen by every bound project wakes only the designated host ops", async () => {
  const f = fixture(["sensen", "cardigan", "alpha"]);
  expect(machineHostOpsOwners(f.store, {}).get(machine)).toBe("cardigan");
  f.items.current = [disk];
  for (let round = 0; round < 3; round++)
    for (const project of ["sensen", "cardigan", "alpha"])
      await f.check(project);
  expect([f.wakes("cardigan"), f.wakes("sensen"), f.wakes("alpha")]).toEqual([
    1, 0, 0,
  ]);
  // The other projects still record the observation and name who handles it.
  expect(
    readMachineObservations(f.store, "sensen", machine, now()).health?.readiness
      ?.items,
  ).toEqual([{ ...disk, streak: 3, handled_by: "cardigan" }]);
  expect(
    readMachineObservations(f.store, "cardigan", machine, now()).health
      ?.readiness?.items,
  ).toEqual([{ ...disk, streak: 3 }]);
});

test("C-1094: project-level readiness items still alert each project's own host ops", async () => {
  const f = fixture(["sensen", "cardigan"]);
  f.items.current = [
    { key: "avd:Pixel_7", status: "warning", detail: "AVD 不存在" },
  ];
  await f.check("sensen");
  await f.check("cardigan");
  expect([f.wakes("cardigan"), f.wakes("sensen")]).toEqual([1, 1]);
});

test("C-1094: while the designated host ops is unavailable the next bound project takes over, once", async () => {
  const f = fixture(["sensen", "cardigan", "alpha"]);
  f.items.current = [disk];
  f.lose("cardigan");
  expect(machineHostOpsOwners(f.store, {}).get(machine)).toBe("sensen");
  await f.check("cardigan");
  await f.check("sensen");
  await f.check("alpha");
  expect([f.wakes("cardigan"), f.wakes("sensen"), f.wakes("alpha")]).toEqual([
    0, 1, 0,
  ]);
  // Configured elsewhere: that project's host ops takes the problem it
  // already had over on its next check, once.
  expect(
    machineHostOpsOwners(f.store, {
      CARDIGAN_MACHINE_HOST_OPS_PROJECT: "alpha",
    }).get(machine),
  ).toBe("alpha");
  vi.stubEnv("CARDIGAN_MACHINE_HOST_OPS_PROJECT", "alpha");
  try {
    await f.check("alpha");
    await f.check("alpha");
    await f.check("sensen");
  } finally {
    vi.unstubAllEnvs();
  }
  expect([f.wakes("sensen"), f.wakes("alpha")]).toEqual([1, 1]);
});
