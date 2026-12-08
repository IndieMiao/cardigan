import { type ChildProcess, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import type { Assignment, Machine } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { assignment } from "../../domain/src/commands/test-fixtures.js";
import {
  type OrphanProbe,
  type OrphanProbeContext,
  type OrphanProcess,
  orphanRoots,
} from "./orphan-process-probe.js";
import { listOrphanProcesses, OrphanProcesses } from "./orphan-processes.js";
import { MachineLeases } from "./resource-leases.js";
import { targetProbe } from "./resource-probe.js";
import { loadRunCapacityConfig } from "./run-capacity-config.js";
import { resourceTarget } from "./run-resource-worker.js";

const PROJECT = "sensen-godot";
const at = "2032-02-01T00:00:00.000Z";
const later = (ms: number) => new Date(Date.parse(at) + ms).toISOString();
let dir: string, store: Store;
const children: ChildProcess[] = [];
const pids: number[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cg-orphan-"));
  store = Store.open({ dataDir: dir });
  store.createProject({ id: PROJECT });
  store.uow.run((tx) =>
    tx.machines.put(PROJECT, {
      id: "local",
      label: "local",
      herdr_machine: "local",
      os: platform(),
      arch: arch(),
      tags: [],
      max_assignments: 4,
      status: "online",
      last_seen: at,
    } as unknown as Machine),
  );
});
afterEach(async () => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  for (const pid of pids.splice(0))
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  store.close();
  await rm(dir, { recursive: true, force: true });
});

function put(n: number, patch: Partial<Assignment> = {}) {
  const a = { ...assignment(n), ...patch } as Assignment;
  store.uow.run((tx) => tx.assignments.put(PROJECT, a));
  return a;
}
const events = () =>
  store
    .getUpdates({ project_id: PROJECT })
    .events.filter((e) => e.type === "machine_orphan_processes");

const row = (p: Partial<OrphanProcess> = {}): OrphanProcess => ({
  pid: 739505,
  started: "1234",
  age_seconds: 78_360,
  cpu_seconds: 415_000,
  owners: ["A-1591"],
  via: ["cwd", "argv", "env"],
  ppid: 1,
  name: "godot",
  ...p,
});
function fakeProbe(list: () => OrphanProcess[], stop = true) {
  const calls: OrphanProbeContext[] = [];
  const probe = vi.fn<OrphanProbe>(async (c) => {
    calls.push(c);
    if (c.action === "list") {
      const processes = list();
      return {
        target: "t",
        found: processes.length,
        left: 0,
        processes,
      };
    }
    const named = (c.pids ?? []).map(([pid]) => pid);
    return {
      target: "t",
      found: named.length,
      left: stop ? 0 : named.length,
      stopped: stop ? named : [],
    };
  });
  return { probe, calls };
}

test("C-927: the sweep stops what an exited session left at once and never names a live Assignment's process", async () => {
  put(1591, { status: "released", released_at: later(-60_000) });
  put(1600, { worktree_path: "/w/worktrees/other/A-1591" });
  const { probe, calls } = fakeProbe(() => [
    row({ session: "exited" }),
    row({ pid: 739492, started: "1200", name: "xvfb-run", cpu_seconds: 1 }),
  ]);
  const o = new OrphanProcesses(store, probe);
  await o.reconcile(PROJECT, () => at);
  const [list, stop] = calls;
  // Every Assignment that is not released (with its own worktree path) is live.
  expect(list?.live).toEqual([
    { id: "A-1600", worktree: "/w/worktrees/other/A-1591" },
  ]);
  expect(stop).toMatchObject({
    action: "stop",
    pids: [
      [739505, "1234"],
      [739492, "1200"],
    ],
  });
  expect(listOrphanProcesses(store.database)).toEqual([]);
  expect(events().map((e) => e.payload)).toEqual([
    {
      machine: "local",
      action: "stopped",
      trigger: "sweep",
      processes: 2,
      assignment_ids: "A-1591",
      longest_running_seconds: 78_360,
      max_cpu_percent: 530,
      reasons: "session_exited,released",
    },
  ]);
  // Not again before the next interval.
  await o.reconcile(PROJECT, () => later(30_000));
  expect(calls).toHaveLength(2);
});

test("C-927: a process started after the release, or of a session still alive, is listed with its CPU and basis for host operations, not stopped", async () => {
  put(1591, { status: "released", released_at: later(-30 * 60_000) });
  const young = row({ age_seconds: 30, cpu_seconds: 15, pid: 900 });
  const after = row({ pid: 901, age_seconds: 20 * 60 });
  const alive = row({ pid: 902, session: "alive" });
  const unknown = row({ pid: 903, owners: ["A-1591", "A-77"] });
  const { probe, calls } = fakeProbe(() => [young, after, alive, unknown]);
  const o = new OrphanProcesses(store, probe);
  await o.reconcile(PROJECT, () => at);
  expect(calls.map((c) => c.action)).toEqual(["list"]);
  const listed = listOrphanProcesses(store.database, { project: PROJECT });
  // Only long-running ones (10 min by default) are listed.
  expect(listed.map((r) => r.pid).sort()).toEqual([901, 902, 903]);
  expect(listed.find((r) => r.pid === 902)).toMatchObject({
    machine: "local",
    name: "godot",
    assignment_ids: ["A-1591"],
    basis: ["cwd", "argv", "env"],
    session: "alive",
    running_seconds: 78_360,
    cpu_percent: 530,
    first_seen_at: at,
  });
  expect(events().map((e) => e.payload)).toMatchObject([
    { action: "observed", processes: 3, assignment_ids: "A-1591,A-77" },
  ]);
  // Seen again: no new event, first_seen_at kept.
  await o.reconcile(PROJECT, () => later(60_000));
  expect(events()).toHaveLength(1);
  expect(
    listOrphanProcesses(store.database).find((r) => r.pid === 902),
  ).toMatchObject({ first_seen_at: at, last_seen_at: later(60_000) });
});

test("C-927: a stop that fails is kept with its reason and reported once", async () => {
  put(1591, { status: "released", released_at: later(-60_000) });
  const { probe } = fakeProbe(() => [row({ session: "exited" })], false);
  const o = new OrphanProcesses(store, probe, { sweepMs: 1 });
  await o.reconcile(PROJECT, () => at);
  await o.reconcile(PROJECT, () => later(1_000));
  expect(listOrphanProcesses(store.database)).toMatchObject([
    { pid: 739505, stop_reason: "session_exited", stop_failed_at: at },
  ]);
  expect(events().map((e) => e.payload.action)).toEqual(["stop_failed"]);
});

test("C-927: the managed entry stops only the named released Assignment's processes, or an exited session's of a live one", async () => {
  const released = put(1591, {
    status: "released",
    released_at: later(-60_000),
  });
  const live = put(1600);
  const { probe, calls } = fakeProbe(() => [
    row({ pid: 10, age_seconds: 5 }),
    row({ pid: 11, owners: ["A-1600"], session: "exited" }),
    row({ pid: 12, owners: ["A-1600"] }),
    row({ pid: 13, owners: ["A-1591", "A-9"] }),
  ]);
  const o = new OrphanProcesses(store, probe);
  const result = await o.stopAssignment(PROJECT, released, () => at, "A-5");
  expect(calls.at(-1)?.pids).toEqual([[10, "1234"]]);
  expect(result).toMatchObject({
    machine_id: "local",
    released: true,
    found: 1,
    stopped: [{ pid: 10, assignment_ids: ["A-1591"] }],
    left: [],
  });
  expect(events().at(-1)?.payload).toMatchObject({
    action: "stopped",
    trigger: "host_ops",
    requested_by: "A-5",
  });
  await o.stopAssignment(PROJECT, live, () => at, "A-5");
  expect(calls.at(-1)?.pids).toEqual([[11, "1234"]]);
  // No answer from the machine: nothing is claimed.
  const silent = new OrphanProcesses(store, async () => undefined);
  expect(
    await silent.stopAssignment(PROJECT, released, () => at, "A-5"),
  ).toBeUndefined();
});

// ---- SEN-C-557: xvfb-run + godot outliving A-1591's session ----------------

/** Wait until `check` holds (the processes are being set up), at most 10 s. */
async function until<T>(read: () => Promise<T>, check: (v: T) => boolean) {
  let v = await read();
  for (let i = 0; i < 100 && !check(v); i++) {
    await new Promise((r) => setTimeout(r, 100));
    v = await read();
  }
  return v;
}

/**
 * The session CLI stand-in names itself in the environment like the
 * launcher does, starts `xvfb-run -a godot ... -- <TMPDIR>/c481/shots6`
 * detached (new session, like `nohup ... &`), reports the PIDs and exits:
 * xvfb-run and godot are re-parented to the subreaper or init.
 */
async function senC557(
  bin: string,
  worktree: string,
  temporary: string,
  env: Record<string, string>,
) {
  const shots = join(temporary, "c481", "shots6");
  await mkdir(shots, { recursive: true });
  // `godot` keeps a stand-in name and sleeps: no CPU load is generated.
  await writeFile(
    join(bin, "godot"),
    "#!/usr/bin/python3\nimport os,sys\nos.execv('/usr/bin/python3',['godot','-c','import time; time.sleep(120)',*sys.argv[1:]])\n",
  );
  await writeFile(
    join(bin, "xvfb-run"),
    '#!/bin/sh\n# stand-in: run the command under a display, wait for it\n[ "$1" = -a ] && shift\n"$@" &\necho $$ $! > "$CG_PIDS.tmp" && mv "$CG_PIDS.tmp" "$CG_PIDS"\nwait\n',
  );
  await chmod(join(bin, "godot"), 0o755);
  await chmod(join(bin, "xvfb-run"), 0o755);
  const cli = `import os,subprocess,sys,time
with open('/proc/self/stat') as f: start=f.read().rsplit(')',1)[1].split()[19]
with open('/proc/sys/kernel/random/boot_id') as f: boot=f.read().strip()
env=dict(os.environ, CARDIGAN_SESSION_PID=str(os.getpid()), CARDIGAN_SESSION_BIRTH='%s:%d:%s'%(boot,os.getuid(),start), CG_PIDS=sys.argv[4])
subprocess.Popen([sys.argv[1]+'/xvfb-run','-a',sys.argv[1]+'/godot','--headless','--path',sys.argv[2],'-s','res://tools/pizza_bench_shots.gd','--',sys.argv[3]],
 cwd=sys.argv[2],env=env,start_new_session=True,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
for _ in range(100):
 if os.path.exists(sys.argv[4]): break
 time.sleep(0.05)
print(open(sys.argv[4]).read().strip(),flush=True)`;
  const out = await new Promise<string>((resolve, reject) => {
    const file = join(bin, `pids-${Date.now()}-${Math.random()}`);
    const c = spawn(
      "/usr/bin/python3",
      ["-c", cli, bin, worktree, shots, file],
      {
        cwd: worktree,
        env: { PATH: "/usr/bin:/bin", ...env },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    let text = "";
    c.stdout.on("data", (d) => {
      text += d;
    });
    c.on("exit", () => resolve(text));
    c.on("error", reject);
  });
  const [xvfb, godot] = out.trim().split(" ").map(Number);
  if (!xvfb || !godot) throw new Error("stand-ins did not start");
  pids.push(xvfb, godot);
  return { xvfb, godot };
}
const exists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("SEN-C-557: xvfb-run and godot left by A-1591's ended session are found by cwd, argv and env and stopped; a live Assignment's process is kept", async () => {
  if (platform() !== "linux") return;
  const execution = { mode: "local" as const, dataDir: dir };
  const roots = orphanRoots(execution, PROJECT);
  const target = resourceTarget(PROJECT, "local", execution);
  const bin = join(dir, "bin");
  await mkdir(bin);
  const worktree = join(roots.trees[0] as string, "A-1591");
  const otherTree = join(roots.trees[0] as string, "A-1600");
  await mkdir(worktree, { recursive: true });
  await mkdir(otherTree, { recursive: true });
  const { xvfb, godot } = await senC557(
    bin,
    worktree,
    join(roots.runs, "A-1591", "temporary"),
    {
      CARDIGAN_RESOURCE_TARGET: target,
      CARDIGAN_RESOURCE_SESSION: "A-1591.R-13111",
      TMPDIR: join(roots.runs, "A-1591", "temporary"),
    },
  );
  // A live Assignment's own long-running work in its worktree, naming its
  // running session (this test process), and a lookalike path.
  const [boot, start] = await Promise.all([
    import("node:fs/promises").then((f) =>
      f.readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    ),
    import("node:fs/promises").then((f) =>
      f.readFile(`/proc/${process.pid}/stat`, "utf8"),
    ),
  ]);
  const sleeper = (cwd: string, args: string[], env = {}) => {
    const c = spawn(
      "/usr/bin/python3",
      ["-c", "import time; time.sleep(120)", ...args],
      { cwd, env: { PATH: "/usr/bin:/bin", ...env }, stdio: "ignore" },
    );
    children.push(c);
    return c;
  };
  const kept = sleeper(otherTree, [], {
    CARDIGAN_RESOURCE_TARGET: target,
    CARDIGAN_RESOURCE_SESSION: "A-1600.R-14000",
    CARDIGAN_SESSION_PID: String(process.pid),
    CARDIGAN_SESSION_BIRTH: `${boot.trim()}:${process.getuid?.()}:${start.slice(start.lastIndexOf(") ") + 2).split(" ")[19]}`,
  });
  const lookalike = sleeper(dir, [
    join(roots.runs, "A-1591.bak", "x"),
    `${join(roots.runs, "A-1591")}x`,
  ]);
  // Another project's session on the same account is not this project's.
  const foreign = sleeper(dir, [], {
    CARDIGAN_RESOURCE_TARGET: "f".repeat(64),
    CARDIGAN_RESOURCE_SESSION: "A-1591.R-1",
  });

  put(1591, { status: "released", released_at: later(-60_000) });
  put(1600);
  const probe = targetProbe(() => execution).orphans as OrphanProbe;
  const context = {
    project: PROJECT,
    machine: "local",
    generation: "g-1",
    live: [{ id: "A-1600" }],
  };
  const listed = await until(
    () => probe({ ...context, action: "list" }),
    (r) =>
      [xvfb, godot].every((pid) =>
        r?.processes?.some((p) => p.pid === pid && p.name !== "python3"),
      ),
  );
  const mine = (listed?.processes ?? []).filter((p) =>
    [xvfb, godot, kept.pid, lookalike.pid, foreign.pid].includes(p.pid),
  );
  expect(mine.map((p) => p.pid).sort()).toEqual([xvfb, godot].sort());
  expect(mine.find((p) => p.pid === godot)).toMatchObject({
    name: "godot",
    owners: ["A-1591"],
    via: ["cwd", "argv", "env"],
    session: "exited",
  });
  expect(mine.find((p) => p.pid === xvfb)).toMatchObject({
    owners: ["A-1591"],
    session: "exited",
  });
  // The system sweep stops them through the machine's leases.
  await writeFile(join(dir, "run-capacity.yaml"), "{}", { mode: 0o600 });
  const leases = new MachineLeases(
    store,
    await loadRunCapacityConfig({ configDir: dir }),
    targetProbe(() => execution),
  );
  await leases.orphans.reconcile(PROJECT, () => new Date().toISOString());
  await until(
    async () => [xvfb, godot].some(exists),
    (v) => !v,
  );
  expect([xvfb, godot].some(exists)).toBe(false);
  expect(exists(kept.pid ?? 0)).toBe(true);
  expect(exists(lookalike.pid ?? 0)).toBe(true);
  expect(exists(foreign.pid ?? 0)).toBe(true);
  expect(events().at(-1)?.payload).toMatchObject({
    action: "stopped",
    trigger: "sweep",
    assignment_ids: "A-1591",
    reasons: "session_exited",
  });
}, 30_000);

test("SEN-C-557 without environment (macOS-style): the released Assignment's godot is attributed by cwd and argv, stopped by the release rule; one started after release waits for host operations", async () => {
  if (platform() !== "linux") return;
  const execution = { mode: "local" as const, dataDir: dir };
  const roots = orphanRoots(execution, PROJECT);
  const bin = join(dir, "bin");
  await mkdir(bin);
  const worktree = join(roots.trees[0] as string, "A-1591");
  await mkdir(worktree, { recursive: true });
  const first = await senC557(
    bin,
    worktree,
    join(roots.runs, "A-1591", "temporary"),
    {},
  );
  const probe = targetProbe(() => execution).orphans as OrphanProbe;
  await until(
    () =>
      probe({
        project: PROJECT,
        machine: "local",
        generation: "g",
        action: "list",
        live: [],
      }),
    (r) =>
      !!r?.processes?.some((p) => p.pid === first.godot && p.name === "godot"),
  );
  // Released before it started: only the managed entry may stop it.
  put(1591, {
    status: "released",
    released_at: new Date(Date.now() - 3_600_000).toISOString(),
  });
  const o = new OrphanProcesses(store, probe, { listAfterMs: 0 });
  await o.reconcile(PROJECT, () => new Date().toISOString());
  expect(exists(first.godot)).toBe(true);
  const row = listOrphanProcesses(store.database).find(
    (r) => r.pid === first.godot,
  );
  expect(row).toMatchObject({
    name: "godot",
    assignment_ids: ["A-1591"],
    basis: ["cwd", "argv"],
  });
  expect(row?.session).toBeUndefined();
  const released = store.uow.read((tx) =>
    tx.assignments.get(PROJECT, "A-1591" as never),
  ) as Assignment;
  const result = await o.stopAssignment(
    PROJECT,
    released,
    () => new Date().toISOString(),
    "A-5",
  );
  expect(result?.stopped.map((p) => p.pid).sort()).toEqual(
    [first.godot, first.xvfb].sort(),
  );
  expect([first.godot, first.xvfb].some(exists)).toBe(false);

  // Released after it started: the sweep stops it by itself.
  const second = await senC557(
    bin,
    worktree,
    join(roots.runs, "A-1591", "temporary"),
    {},
  );
  await until(
    () =>
      probe({
        project: PROJECT,
        machine: "local",
        generation: "g",
        action: "list",
        live: [],
      }),
    (r) =>
      !!r?.processes?.some((p) => p.pid === second.godot && p.name === "godot"),
  );
  put(1591, {
    status: "released",
    released_at: new Date(Date.now() + 60_000).toISOString(),
  });
  const sweep = new OrphanProcesses(store, probe);
  await sweep.reconcile(PROJECT, () => new Date().toISOString());
  expect([second.godot, second.xvfb].some(exists)).toBe(false);
  expect(events().at(-1)?.payload).toMatchObject({
    action: "stopped",
    reasons: "released",
  });
}, 30_000);
