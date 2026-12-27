import {
  type Assignment,
  createHostOpsAssignment,
  HOST_OPS_ROLE_TOOLS,
  type Runtime,
} from "@cardigan/domain";
import {
  authenticate,
  hostOpsTools,
  loadCommandState,
  persistEffect,
  type ToolContext,
  unwrap,
} from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { HostOpsService } from "./host-ops.js";
import {
  DEFAULT_MACHINE_HOST_OPS_PROJECT,
  machineHostOpsOwners,
  preferredMachineHostOpsProject,
  scopeMachineRows,
} from "./machine-host-ops.js";

const clock = { now: () => "2026-12-27T05:00:00.000Z" };
const stores: Store[] = [];
const services: HostOpsService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  for (const store of stores.splice(0)) store.close();
});

function withHostOps(store: Store, project: string): Assignment {
  return store.uow.run((tx) => {
    tx.roles.put(project, {
      role_id: "host_ops",
      role_version: 1,
      allowed_tools: HOST_OPS_ROLE_TOOLS,
      capabilities: [],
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
        { ids: tx.ids, clock },
      ),
    );
    persistEffect(tx, project, effect);
    return effect.data.assignment;
  });
}

test("C-1094: the designated project comes from the host environment, default cardigan", () => {
  expect(preferredMachineHostOpsProject({})).toBe(
    DEFAULT_MACHINE_HOST_OPS_PROJECT,
  );
  expect(DEFAULT_MACHINE_HOST_OPS_PROJECT).toBe("cardigan");
  expect(
    preferredMachineHostOpsProject({
      CARDIGAN_MACHINE_HOST_OPS_PROJECT: " sensen ",
    }),
  ).toBe("sensen");
  expect(
    preferredMachineHostOpsProject({ CARDIGAN_MACHINE_HOST_OPS_PROJECT: "" }),
  ).toBe("cardigan");
});

test("C-1094: only bound, active projects with an available host ops handle a machine", () => {
  const store = Store.open({ dbPath: ":memory:" });
  stores.push(store);
  for (const id of ["alpha", "cardigan", "beta", "gamma"])
    store.createProject({ id });
  const cardigan = withHostOps(store, "cardigan");
  withHostOps(store, "beta");
  withHostOps(store, "gamma");
  // `local` is bound to every project; `worker-a` only to beta and gamma.
  for (const id of ["beta", "gamma"])
    store.uow.run((tx) => {
      const local = tx.machines.get(id, "local");
      if (!local) throw new Error("fixture machine missing");
      tx.machines.put(id, {
        ...local,
        id: "worker-a",
        label: "Worker A",
        herdr_machine: "worker-a",
      });
    });
  const owners = () => machineHostOpsOwners(store, {});
  expect(owners().get("local")).toBe("cardigan");
  expect(owners().get("worker-a")).toBe("beta");
  // alpha has no host ops; a released or lost cardigan host ops hands over
  // to the next project in registration order that has one.
  store.uow.run((tx) =>
    tx.assignments.put("cardigan", { ...cardigan, status: "released" }),
  );
  expect(owners().get("local")).toBe("beta");
  store.setProjectArchived("beta", clock.now());
  expect(owners().get("local")).toBe("gamma");
  expect(owners().get("worker-a")).toBe("gamma");
  store.uow.run((tx) =>
    tx.assignments.put("cardigan", { ...cardigan, status: "active" }),
  );
  expect(owners().get("local")).toBe("cardigan");
  expect(
    machineHostOpsOwners(store, {
      CARDIGAN_MACHINE_HOST_OPS_PROJECT: "gamma",
    }).get("local"),
  ).toBe("gamma");
});

test("C-1094: rows of an unhandled machine stay with their own project", () => {
  const rows = [
    { project: "a", machine: "m", pid: 1, started: "s" },
    { project: "b", machine: "m", pid: 2, started: "s" },
  ];
  expect(scopeMachineRows(rows, "a", new Map())).toEqual({
    rows: [rows[0]],
    handled_by: [],
  });
});

test("C-1094: diagnostics list machine-level rows once, to the host ops that handles the machine", async () => {
  const store = Store.open({ dbPath: ":memory:" });
  stores.push(store);
  for (const id of ["sensen", "cardigan"]) store.createProject({ id });
  const ops = {
    sensen: withHostOps(store, "sensen"),
    cardigan: withHostOps(store, "cardigan"),
  };
  const db = store.database;
  const emulator = db.prepare(
    "INSERT INTO machine_unregistered_emulators (project,machine,pid,started,kind,port,assignment_id,run_id,first_seen_at,last_seen_at,stop_reason,stop_failed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  // The same stray emulator on `local`, seen by both projects' sweeps, and
  // one only the sensen account sees.
  const stray = (project: string, pid: number, own?: string) =>
    emulator.run(
      project,
      "local",
      pid,
      "Sat Dec 27 04:00:00 2026",
      "qemu",
      5554,
      own ? `A-${own}` : null,
      own ? `R-${own}0` : null,
      clock.now(),
      clock.now(),
      "over_limit",
      clock.now(),
    );
  stray("cardigan", 4242);
  stray("sensen", 4242, "7");
  stray("sensen", 5000, "8");
  // Orphan processes stay with the project whose Assignment left them.
  db.prepare(
    "INSERT INTO machine_orphan_processes (project,machine,pid,started,name,assignment_ids,basis,session,running_seconds,cpu_seconds,first_seen_at,last_seen_at,stop_reason,stop_failed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    "sensen",
    "local",
    777,
    "Sat Dec 27 03:00:00 2026",
    "node",
    "A-7",
    "cwd",
    "exited",
    3600,
    1800,
    clock.now(),
    clock.now(),
    "session_exited",
    clock.now(),
  );
  const service = new HostOpsService({
    store,
    runtime: { release: vi.fn(), wake: vi.fn() } as unknown as Runtime,
    snapshot: async () => ({ model: "fixture", agent_cli_version: "fixture" }),
    clock,
    env: {},
  });
  services.push(service);
  const read = hostOpsTools({ hostOps: service.tools }).find(
    (t) => t.name === "host_ops_read_diagnostics",
  );
  if (!read) throw new Error("Missing diagnostics tool");
  const diagnostics = async (project: "sensen" | "cardigan") => {
    const token = store.issueToken({
      project_id: project,
      assignment_id: ops[project].id,
      role: { role_version: 1, allowed_tools: HOST_OPS_ROLE_TOOLS },
    });
    const context: ToolContext = {
      store,
      identity: unwrap(authenticate(store, token.token)),
    };
    return (await read.handler(read.input.parse({}), context)) as Record<
      string,
      unknown
    >;
  };
  const handler = await diagnostics("cardigan");
  // Another project's row: the process, not that project's Assignment or Run.
  expect(handler.unregistered_emulators).toEqual([
    expect.objectContaining({ project: "cardigan", pid: 4242 }),
    expect.objectContaining({
      project: "sensen",
      pid: 5000,
      stop_reason: "over_limit",
      stop_failed_at: clock.now(),
      read_only: true,
    }),
  ]);
  expect(JSON.stringify(handler.unregistered_emulators)).not.toMatch(
    /A-8|R-80/u,
  );
  expect(handler).not.toHaveProperty("machine_level_handled_by");
  expect(handler.orphan_processes).toEqual([]);
  const other = await diagnostics("sensen");
  expect(other.unregistered_emulators).toEqual([]);
  expect(other.machine_level_handled_by).toEqual([
    { machine_id: "local", project_id: "cardigan" },
  ]);
  expect(other.orphan_processes).toEqual([
    expect.objectContaining({ pid: 777, assignment_ids: ["A-7"] }),
  ]);
  // C-1093's patrol reads the same diagnostics: the stray emulator wakes
  // only the handling host ops; the orphan still wakes its own project's.
  const keys = async (project: "sensen" | "cardigan") =>
    (await service.patrolFindings(project, ops[project].id)).map((f) => f.key);
  expect(await keys("cardigan")).toContain("unregistered_emulators");
  expect(await keys("sensen")).not.toContain("unregistered_emulators");
  expect(await keys("sensen")).toContain("orphan_processes");
  expect(await keys("cardigan")).not.toContain("orphan_processes");
});
