import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import { type MachineReadiness, Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import {
  assignment,
  now,
  run,
} from "../../domain/src/commands/test-fixtures.js";
import { AGENT_TOOLS_CAPABILITY } from "./agent-tools.js";
import { refreshMachineObservations } from "./machine-capabilities.js";
import {
  CLEANUP_SCRIPT,
  carryStreaks,
  ECHO_SCRIPT,
  observeReadiness,
  READINESS_SCRIPT,
  RELEASED_GRACE_MS,
  type ReadinessRunner,
  recordReadiness,
  runEchoProcess,
  runScriptProcess,
  runUploadProcess,
  THROUGHPUT_SCRIPT,
  UPLOAD_SCRIPT,
} from "./machine-readiness.js";
import {
  DEFAULT_READINESS_CONFIG,
  loadReadinessConfig,
  networkThresholds,
  parseReadinessConfig,
  type ReadinessConfig,
} from "./machine-readiness-config.js";
import {
  digestMismatch,
  gitHelperMismatch,
  manualHelperMismatch,
} from "./worker-helper-release.js";

const roots: string[] = [];
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "machine-readiness-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) {
    for (const path of [join(root, "denied"), join(root, "locked")])
      if (existsSync(path)) chmodSync(path, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});
const GIB = 1024 ** 3;
const project = "sample",
  machine = "worker-a";
const execution: Extract<ExecutionConfig, { mode: "agent-ssh" }> = {
  mode: "agent-ssh",
  dataDir: "/fixture",
  agentRoot: "/workers/sample",
  machine,
  gid: 2201,
  identityFile: "/test/identity",
  knownHostsFile: "/test/hosts",
  mcp: { url: "https://control.example.ts.net:8443/mcp", timeoutMs: 10000 },
};
const later = new Date(Date.parse(now) + RELEASED_GRACE_MS * 2).toISOString();
function fixtureStore() {
  const store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project });
  return store;
}
const ok = { blockers: [], capability_failures: [] };
function runner(
  answers: Partial<
    Record<
      "readiness" | "throughput" | "cleanup" | "upload" | "echo",
      unknown | ((request: Record<string, unknown>) => unknown)
    >
  >,
) {
  return vi.fn<ReadinessRunner>(async (_execution, script, request) => {
    const answer = answers[script];
    if (answer === undefined) throw new Error("probe failed");
    return typeof answer === "function" ? answer(request) : answer;
  });
}
const healthy = {
  disk: { free: 100 * GIB, total: 500 * GIB },
  rtt_ms: 40,
  avds: {},
  simulators: {},
};
const fast = { bytes: 4 * 1024 * 1024, seconds: 0.25, complete: true };
const config =
  (overrides: Partial<ReadinessConfig> = {}, invalid = false) =>
  () => ({ config: { ...DEFAULT_READINESS_CONFIG, ...overrides }, invalid });
const observe = (
  store: Store,
  run: ReadinessRunner,
  overrides: Partial<Parameters<typeof observeReadiness>[0]> = {},
) =>
  observeReadiness({
    store,
    project,
    machine,
    os: "darwin",
    execution,
    health: ok,
    capabilities: [AGENT_TOOLS_CAPABILITY],
    now: () => later,
    config: config(),
    run,
    ...overrides,
  });
const item = (r: MachineReadiness, key: string) =>
  r.items.find((i) => i.key === key);

test("configuration: defaults, explicit values and fail-closed parsing", () => {
  expect(parseReadinessConfig(undefined)).toBe(DEFAULT_READINESS_CONFIG);
  expect(DEFAULT_READINESS_CONFIG).toMatchObject({
    disk_min_free_bytes: 20 * GIB,
    min_throughput_bytes_per_s: 2_000_000,
    max_rtt_ms: 500,
  });
  expect(
    parseReadinessConfig({
      version: 1,
      disk_min_free_gib: 30,
      network: { min_throughput_mb_s: 5, max_rtt_ms: 200, payload_mib: 1 },
      projects: {
        "sensen-godot": {
          android_avds: ["Pixel_7_API_34"],
          ios_simulators: ["iPhone 15"],
        },
      },
    }),
  ).toEqual({
    disk_min_free_bytes: 30 * GIB,
    min_throughput_bytes_per_s: 5_000_000,
    max_rtt_ms: 200,
    payload_bytes: 1024 * 1024,
    machines: {},
    projects: {
      "sensen-godot": {
        android_avds: ["Pixel_7_API_34"],
        ios_simulators: ["iPhone 15"],
      },
    },
  });
  for (const bad of [
    { version: 2 },
    { version: 1, other: true },
    { version: 1, disk_min_free_gib: -1 },
    { version: 1, network: { max_rtt_ms: "fast" } },
    { version: 1, projects: { "../x": {} } },
    { version: 1, projects: { p: { android_avds: ["a/b"] } } },
    { version: 1, projects: { p: { android_avds: "Pixel" } } },
  ])
    expect(() => parseReadinessConfig(bad)).toThrow(
      "Machine readiness configuration invalid",
    );
});

test("C-1053: a machine's network entry overrides the global thresholds field by field", () => {
  const parsed = parseReadinessConfig({
    version: 1,
    network: { min_throughput_mb_s: 3, max_rtt_ms: 400 },
    machines: {
      "mac-mini-2": { network: { min_throughput_mb_s: 1, payload_mib: 2 } },
      "worker-b": {},
    },
  });
  // Fields the machine names are its own; the rest are the global values.
  expect(networkThresholds(parsed, "mac-mini-2")).toEqual({
    min_throughput_bytes_per_s: 1_000_000,
    max_rtt_ms: 400,
    payload_bytes: 2 * 1024 * 1024,
  });
  expect(networkThresholds(parsed, "worker-b")).toEqual({
    min_throughput_bytes_per_s: 3_000_000,
    max_rtt_ms: 400,
    payload_bytes: 4 * 1024 * 1024,
  });
  // A machine without an entry, or an inherited name, uses the global values.
  for (const other of ["worker-a", "constructor", "__proto__"])
    expect(networkThresholds(parsed, other)).toEqual({
      min_throughput_bytes_per_s: 3_000_000,
      max_rtt_ms: 400,
      payload_bytes: 4 * 1024 * 1024,
    });
  expect(networkThresholds(DEFAULT_READINESS_CONFIG, "mac-mini-2")).toEqual({
    min_throughput_bytes_per_s: 2_000_000,
    max_rtt_ms: 500,
    payload_bytes: 4 * 1024 * 1024,
  });
  // One bad machine entry makes the whole file invalid, never a partial apply.
  for (const machines of [
    { "../x": { network: {} } },
    { "mac-mini-2": null },
    { "mac-mini-2": { disk_min_free_gib: 5 } },
    { "mac-mini-2": { network: { min_throughput_mb_s: -1 } } },
    { "mac-mini-2": { network: { max_rtt_ms: "slow" } } },
    { "mac-mini-2": { network: { payload_mib: 65 } } },
    { "mac-mini-2": { network: { other: 1 } } },
    ["mac-mini-2"],
    Object.fromEntries(
      Array.from({ length: 65 }, (_, i) => [`m${i}`, { network: {} }]),
    ),
  ])
    expect(() =>
      parseReadinessConfig({
        version: 1,
        network: { min_throughput_mb_s: 1 },
        machines,
      }),
    ).toThrow("Machine readiness configuration invalid");
});

test("C-1053: an invalid file keeps the last valid content as a whole", () => {
  const root = temp();
  const env = { CARDIGAN_CONFIG_DIR: root };
  const file = join(root, "machine-readiness.yaml");
  const write = (text: string) => writeFileSync(file, text, { mode: 0o600 });
  // Never read: the defaults, no problem.
  expect(loadReadinessConfig(env)).toEqual({
    config: DEFAULT_READINESS_CONFIG,
    invalid: false,
  });
  // Invalid before any valid content: the defaults, reported.
  write("version: 1\nnetwork: { max_rtt_ms: fast }\n");
  expect(loadReadinessConfig(env)).toEqual({
    config: DEFAULT_READINESS_CONFIG,
    invalid: true,
  });
  write(
    "version: 1\nmachines:\n  mac-mini-2:\n    network: { min_throughput_mb_s: 1 }\n",
  );
  const valid = loadReadinessConfig(env);
  expect(valid.invalid).toBe(false);
  expect(networkThresholds(valid.config, "mac-mini-2")).toMatchObject({
    min_throughput_bytes_per_s: 1_000_000,
  });
  // A later edit with one bad field applies nothing of itself: neither the
  // new global value nor the new machine; the previous file stays in force.
  write(
    "version: 1\nnetwork: { min_throughput_mb_s: 5 }\nmachines:\n  mac-mini-2:\n    network: { min_throughput_mb_s: 0.5 }\n  worker-b:\n    network: { max_rtt_ms: -3 }\n",
  );
  const bad = loadReadinessConfig(env);
  expect(bad).toEqual({ config: valid.config, invalid: true, previous: true });
  expect(bad.config.min_throughput_bytes_per_s).toBe(2_000_000);
  // Removing the file is a deliberate return to the defaults.
  rmSync(file);
  expect(loadReadinessConfig(env)).toEqual({
    config: DEFAULT_READINESS_CONFIG,
    invalid: false,
  });
  write("version: 2\n");
  expect(loadReadinessConfig(env)).toEqual({
    config: DEFAULT_READINESS_CONFIG,
    invalid: true,
  });
});

test("a healthy worker reports every item without repairs or alerts", async () => {
  const store = fixtureStore();
  const probe = runner({ readiness: healthy, throughput: fast });
  const { readiness, repaired } = await observe(store, probe);
  expect(repaired).toBeUndefined();
  expect(readiness.items).toEqual([
    { key: "disk", status: "ok", detail: "可用 100.0 GiB" },
    { key: "network", status: "ok", detail: "下行 16.8 MB/s，往返 40 ms" },
    { key: "mcp", status: "ok", detail: "Card MCP 可达" },
    { key: "helper", status: "ok", detail: "与当前部署一致" },
    { key: "agent_tools", status: "ok", detail: "附件助手就绪" },
  ]);
  expect(readiness.metrics).toEqual({
    disk_free_bytes: 100 * GIB,
    rtt_ms: 40,
    throughput_bytes_per_s: 16777216,
  });
  // The probe targets the MCP host and the worker root, never a project path.
  expect(probe.mock.calls[0]?.[2]).toMatchObject({
    root: "/workers/sample",
    mcp: { host: "control.example.ts.net", port: 8443 },
    avds: [],
    simulators: [],
  });
  expect(probe.mock.calls[1]?.[3]).toMatchObject({ payload: 4 * 1024 * 1024 });
  expect(probe).toHaveBeenCalledTimes(2);
});

test("low disk is cleaned first; account caches only while this project is idle", async () => {
  const store = fixtureStore();
  const old = { released_at: now, status: "released" as const };
  store.uow.run((tx) => {
    tx.assignments.put(project, {
      ...assignment(1),
      ...old,
      machine_id: machine,
    });
    // Released recently, with a Run still pending, or on another machine: kept.
    tx.assignments.put(project, {
      ...assignment(2),
      status: "released",
      released_at: later,
      machine_id: machine,
    });
    tx.assignments.put(project, {
      ...assignment(3),
      ...old,
      machine_id: machine,
    });
    tx.runs.put(project, { ...run(3, 3), status: "queued" });
    tx.assignments.put(project, {
      ...assignment(4),
      ...old,
      machine_id: "other",
    });
    tx.assignments.put(project, { ...assignment(5), machine_id: machine });
  });
  const cleanup = vi.fn((request: Record<string, unknown>) => ({
    before: 10 * GIB,
    after: 25 * GIB,
    removed: 3,
    request,
  }));
  const low = { ...healthy, disk: { free: 10 * GIB, total: 500 * GIB } };
  const probe = runner({ readiness: low, throughput: fast, cleanup });
  const first = await observe(store, probe);
  expect(cleanup).toHaveBeenCalledWith({
    root: "/workers/sample",
    project,
    assignments: ["A-1"],
    account_caches: true,
  });
  expect(item(first.readiness, "disk")).toEqual({
    key: "disk",
    status: "repaired",
    detail: "已自动清理 3 处缓存，释放 15.0 GiB，可用 25.0 GiB",
  });
  expect(first.repaired).toEqual({ freed_bytes: 15 * GIB, removed: 3 });

  // A Run of this project occupies the machine: keep account caches, still too low.
  store.uow.run((tx) =>
    tx.runs.put(project, { ...run(5, 5), status: "running" }),
  );
  cleanup.mockReturnValue({
    before: 10 * GIB,
    after: 12 * GIB,
    removed: 1,
    request: {},
  });
  const second = await observe(store, probe);
  expect(cleanup.mock.lastCall?.[0]).toMatchObject({ account_caches: false });
  expect(item(second.readiness, "disk")).toEqual({
    key: "disk",
    status: "warning",
    detail:
      "可用 12.0 GiB，低于 20.0 GiB；已自动清理 1 处缓存，释放 2.0 GiB（有任务在跑，账号级缓存留到空闲时清）",
  });
});

test("a slow link is a named warning; an unreachable MCP is the only failure", async () => {
  const store = fixtureStore();
  const slow = runner({
    readiness: { ...healthy, rtt_ms: 820 },
    throughput: { bytes: 4 * 1024 * 1024, seconds: 7, complete: true },
  });
  const r = (
    await observe(store, slow, {
      health: { blockers: ["mcp_timeout"], capability_failures: [] },
    })
  ).readiness;
  const link = "链路慢：下行 0.6 MB/s，往返 820 ms（阈值 2.0 MB/s、500 ms）";
  expect(item(r, "network")).toEqual({
    key: "network",
    status: "warning",
    detail: link,
  });
  expect(item(r, "mcp")).toEqual({
    key: "mcp",
    status: "failed",
    detail: `Card MCP 不可达（mcp_timeout），暂停向该机器派发；${link}`,
  });
  // A download that never completes is slow too, and RTT alone can trigger it.
  const stalled = runner({ readiness: healthy });
  expect(item((await observe(store, stalled)).readiness, "network")).toEqual({
    key: "network",
    status: "warning",
    detail: "链路慢：下行测速未完成，往返 40 ms（阈值 2.0 MB/s、500 ms）",
  });
  const none = runner({});
  expect(item((await observe(store, none)).readiness, "network")).toEqual({
    key: "network",
    status: "unknown",
    detail: "链路未能测量",
  });
});

test("helper, attachment tools, AVD, simulator and configuration findings stay warnings", async () => {
  const store = fixtureStore();
  const probe = runner({
    readiness: {
      ...healthy,
      avds: { Pixel_7: "unreadable", Tablet: "missing", Phone: "ok" },
      simulators: { "iPhone 15": "missing" },
    },
    throughput: fast,
  });
  const r = (
    await observe(store, probe, {
      health: {
        blockers: [],
        warnings: [digestMismatch],
        capability_failures: [
          {
            key: AGENT_TOOLS_CAPABILITY,
            search_locations: [],
            reason: "附件助手 download-attachment.mjs 缺失",
          },
        ],
      },
      capabilities: [],
      config: config(
        {
          projects: {
            [project]: {
              android_avds: ["Pixel_7", "Tablet", "Phone"],
              ios_simulators: ["iPhone 15"],
            },
          },
        },
        true,
      ),
    })
  ).readiness;
  expect(probe.mock.calls[0]?.[2]).toMatchObject({
    avds: ["Pixel_7", "Tablet", "Phone"],
    simulators: ["iPhone 15"],
  });
  expect(r.items.filter((i) => i.status !== "ok")).toEqual([
    {
      key: "helper",
      status: "warning",
      detail: `${digestMismatch}；协议兼容，继续派发并自动升级`,
    },
    {
      key: "agent_tools",
      status: "warning",
      detail: "附件助手 download-attachment.mjs 缺失",
    },
    {
      key: "avd:Pixel_7",
      status: "warning",
      detail: "AVD 文件无法读取（检查外接盘与系统隐私权限）",
    },
    { key: "avd:Tablet", status: "warning", detail: "AVD 不存在" },
    {
      key: "simulator:iPhone 15",
      status: "warning",
      detail: "模拟器设备不存在或不可用",
    },
    {
      key: "config",
      status: "warning",
      detail: "就绪巡检配置无效，已按默认值检查",
    },
  ]);
  // Simulators are only declared on macOS workers.
  const linux = runner({ readiness: healthy, throughput: fast });
  await observe(store, linux, {
    os: "linux",
    config: config({
      projects: {
        [project]: { android_avds: [], ios_simulators: ["iPhone 15"] },
      },
    }),
  });
  expect(linux.mock.calls[0]?.[2]).toMatchObject({ simulators: [] });
});

// C-997: only a machine with the restricted upgrade entry is promised an
// automatic upgrade; a Git helper drift is never called protocol compatible.
test("helper drift text follows the upgrade route and the drifted file", async () => {
  const store = fixtureStore();
  const git = gitHelperMismatch(["worker-git.py"]);
  const helper = async (health: { blockers?: string[]; warnings?: string[] }) =>
    item(
      (
        await observe(store, runner({ readiness: healthy, throughput: fast }), {
          health: { ...ok, ...health },
        })
      ).readiness,
      "helper",
    );
  expect(await helper({ warnings: [digestMismatch] })).toEqual({
    key: "helper",
    status: "warning",
    detail: `${digestMismatch}；协议兼容，继续派发并自动升级`,
  });
  expect(await helper({ warnings: [git] })).toEqual({
    key: "helper",
    status: "warning",
    detail: `${git}；继续派发，启动前先尝试自动升级`,
  });
  const manual = await helper({
    warnings: [manualHelperMismatch(digestMismatch)],
  });
  expect(manual).toMatchObject({ status: "warning" });
  expect(manual?.detail).not.toContain("自动升级");
  expect(manual?.detail).toContain("请按待办执行升级命令");
  const stop = await helper({ blockers: [manualHelperMismatch(git)] });
  expect(stop).toMatchObject({ status: "failed" });
  expect(stop?.detail).not.toContain("自动升级");
  expect(stop?.detail).not.toContain("协议兼容");
  expect(stop?.detail).toContain("worker-git.py");
  expect(stop?.detail).toContain("已暂停向该机器派发新任务");
  expect(stop?.detail).toContain("进行中的任务不打断");
});

test("the control host's own account checks disk only", async () => {
  const store = fixtureStore();
  const probe = runner({ readiness: healthy });
  const r = (await observe(store, probe, { machine: "local" })).readiness;
  expect(r.items.map((i) => i.key)).toEqual(["disk", "agent_tools"]);
  expect(probe).toHaveBeenCalledOnce();
  expect(probe.mock.calls[0]?.[2]).not.toHaveProperty("mcp");
});

test("timeline records changes and repairs; host ops hears about each new problem once", () => {
  const store = fixtureStore();
  const at = (items: MachineReadiness["items"]): MachineReadiness => ({
    checked_at: later,
    items,
  });
  const record = (
    previous: MachineReadiness | undefined,
    items: MachineReadiness["items"],
    repaired?: { freed_bytes: number; removed: number },
  ) =>
    store.uow.run((tx) =>
      recordReadiness(
        tx,
        project,
        machine,
        previous,
        { readiness: at(items), ...(repaired ? { repaired } : {}) },
        later,
      ),
    );
  const events = () =>
    store.uow
      .read((tx) => tx.events.listAfter(project, undefined, 0))
      .filter((e) => e.type.startsWith("machine_readiness_"));
  const actions = () => store.uow.read((tx) => tx.human_actions.list(project));
  const slow = {
    key: "network",
    status: "warning" as const,
    detail: "链路慢：下行 0.6 MB/s",
  };
  const helper = {
    key: "helper",
    status: "warning" as const,
    detail: digestMismatch,
  };
  const disk = { key: "disk", status: "ok" as const, detail: "可用 50.0 GiB" };
  record(undefined, [disk, slow, helper], { freed_bytes: GIB, removed: 2 });
  expect(events().map((e) => [e.type, e.payload])).toEqual([
    [
      "machine_readiness_repaired",
      { machine_id: machine, key: "disk", freed_bytes: GIB, removed: 2 },
    ],
    [
      "machine_readiness_changed",
      { machine_id: machine, items: [disk, slow, helper] },
    ],
  ]);
  // C-1031: a slow link waits for the second observation; helper drift
  // already has its own upgrade task.
  expect(actions()).toEqual([]);
  const unchanged = at([disk, slow, helper]);
  record(unchanged, [disk, slow, helper]);
  expect(events()).toHaveLength(2);
  expect(actions()).toMatchObject([
    {
      triage: "host",
      host_operator: "host_ops",
      blocked_work_items: [],
      instructions: `项目 ${project} 的机器 ${machine} 就绪巡检：链路慢：下行 0.6 MB/s。系统已继续派发能做的任务，处理后等待下次巡检确认。`,
    },
  ]);
  record(unchanged, [disk, slow, helper]);
  expect(actions()).toHaveLength(1);
  const mcp = {
    key: "mcp",
    status: "failed" as const,
    detail: "Card MCP 不可达（mcp_timeout），暂停向该机器派发",
  };
  // C-1028: an unreachable MCP alerts once it repeats, not on a first blip.
  record(unchanged, [disk, slow, helper, mcp]);
  expect(events()).toHaveLength(3);
  expect(actions()).toHaveLength(1);
  record(at([disk, slow, helper, mcp]), [disk, slow, helper, mcp]);
  expect(events()).toHaveLength(3);
  expect(actions()).toHaveLength(2);
  expect(actions()[1]?.instructions).not.toContain("继续派发");
});

test("C-1028: a recovered stable item closes its open notice in the same transaction with the new check text", () => {
  const store = fixtureStore();
  const at = (items: MachineReadiness["items"]): MachineReadiness => ({
    checked_at: later,
    items,
  });
  const record = (
    previous: MachineReadiness | undefined,
    items: MachineReadiness["items"],
    observation = "obs-1",
  ) => {
    const outcome = carryStreaks(previous, { readiness: at(items) });
    store.uow.run((tx) =>
      recordReadiness(
        tx,
        project,
        machine,
        previous,
        outcome,
        later,
        observation,
      ),
    );
    return outcome.readiness;
  };
  const actions = () => store.uow.read((tx) => tx.human_actions.list(project));
  const completions = () =>
    store.uow
      .read((tx) => tx.events.listAfter(project, undefined, 0))
      .filter((e) => e.type === "human_action_completed");
  const jump = { key: "jump", status: "ok" as const, detail: "跳板连通" };
  const low = {
    key: "disk",
    status: "warning" as const,
    detail: "可用 1.2 GiB，低于 5.0 GiB",
  };
  const lower = {
    key: "disk",
    status: "failed" as const,
    detail: "可用 0.2 GiB，低于 5.0 GiB",
  };
  const freed = {
    key: "disk",
    status: "ok" as const,
    detail: "可用 49.0 GiB",
  };
  const helper = {
    key: "helper",
    status: "warning" as const,
    detail: digestMismatch,
  };
  let last = record(undefined, [jump, low, helper]);
  expect(actions()).toMatchObject([{ status: "open" }]);
  // Still low, or a different problem of the same item: neither closed nor repeated.
  last = record(last, [jump, { ...low, detail: "可用 0.9 GiB，低于 5.0 GiB" }]);
  last = record(last, [jump, lower]);
  expect(actions()).toMatchObject([{ status: "open" }]);
  expect(completions()).toEqual([]);
  // Back to ok: closed with the new check text and observation id.
  last = record(last, [jump, freed, helper], "obs-9");
  const [closed] = actions();
  expect(closed).toMatchObject({ status: "done" });
  expect(closed?.result?.text).toContain("可用 49.0 GiB");
  expect(closed?.result?.text).toContain("巡检 obs-9");
  expect(completions().map((e) => e.payload)).toEqual([
    {
      human_action_id: closed?.id,
      basis: "readiness_recovered",
      resume_work_items: [],
    },
  ]);
  // Staying ok closes nothing again; a new failure is a new notice.
  last = record(last, [jump, freed]);
  expect(completions()).toHaveLength(1);
  last = record(last, [jump, low]);
  expect(actions().map((a) => a.status)).toEqual(["done", "open"]);
  // One a person cancelled is neither closed again nor reopened.
  const second = actions()[1];
  if (!second) throw new Error("missing notice");
  store.uow.run((tx) =>
    tx.human_actions.put(project, {
      ...second,
      status: "cancelled",
      cancellation: {
        reason: "已核",
        by: "human",
        at: later,
        source: "human",
      },
    }),
  );
  last = record(last, [jump, low]);
  last = record(last, [jump, freed]);
  last = record(last, [jump, freed]);
  expect(actions().map((a) => a.status)).toEqual(["done", "cancelled"]);
  expect(completions()).toHaveLength(1);
});

test("C-1028: a transient tunnel blip never opens a notice; a repeated one opens one, once", () => {
  const store = fixtureStore();
  const at = (items: MachineReadiness["items"]): MachineReadiness => ({
    checked_at: later,
    items,
  });
  const record = (
    previous: MachineReadiness | undefined,
    items: MachineReadiness["items"],
  ) => {
    const outcome = carryStreaks(previous, { readiness: at(items) });
    store.uow.run((tx) =>
      recordReadiness(tx, project, machine, previous, outcome, later, "obs"),
    );
    return outcome.readiness;
  };
  const actions = () => store.uow.read((tx) => tx.human_actions.list(project));
  const up = { key: "tunnel", status: "ok" as const, detail: "回连隧道已连通" };
  const connecting = {
    key: "tunnel",
    status: "warning" as const,
    detail: "回连隧道正在建立",
  };
  let last = record(undefined, [up]);
  last = record(last, [connecting]);
  expect(last.items).toEqual([connecting]);
  last = record(last, [up]);
  expect(actions()).toEqual([]);
  last = record(last, [connecting]);
  last = record(last, [connecting]);
  expect(last.items).toEqual([{ ...connecting, streak: 2 }]);
  expect(actions()).toMatchObject([{ status: "open" }]);
  // Further repeats keep the count and never repeat the notice.
  last = record(last, [connecting]);
  expect(last.items).toEqual([{ ...connecting, streak: 3 }]);
  expect(actions()).toHaveLength(1);
  record(last, [up]);
  expect(actions()).toMatchObject([{ status: "done" }]);
});

/** C-1031: record a readiness series the way the observation loop does. */
function readinessSeries(store: ReturnType<typeof fixtureStore>) {
  let last: MachineReadiness | undefined;
  let n = 0;
  const record = (items: MachineReadiness["items"]) => {
    const outcome = carryStreaks(last, {
      readiness: { checked_at: later, items },
    });
    const previous = last;
    n += 1;
    store.uow.run((tx) =>
      recordReadiness(
        tx,
        project,
        machine,
        previous,
        outcome,
        later,
        `obs-${n}`,
      ),
    );
    last = outcome.readiness;
  };
  const notices = (key: string) =>
    store.uow
      .read((tx) => tx.human_actions.list(project))
      .filter((a) => a.instructions.includes(`就绪巡检：${key}`))
      .map((a) => a.status);
  const all = () =>
    store.uow.read((tx) => tx.human_actions.list(project)).map((a) => a.status);
  const completions = () =>
    store.uow
      .read((tx) => tx.events.listAfter(project, undefined, 0))
      .filter((e) => e.type === "human_action_completed").length;
  return { record, notices, all, completions };
}

const link = (ms: number) =>
  ms > 1000
    ? {
        key: "network",
        status: "warning" as const,
        detail: `链路慢：往返 ${ms} ms（阈值 5.0 MB/s、1000 ms）`,
      }
    : { key: "network", status: "ok" as const, detail: `往返 ${ms} ms` };

test("C-1031: the mac-mini 12-18 20:13-20:50Z WiFi sequence keeps one notice and never opens and closes it in turn", () => {
  const store = fixtureStore();
  const { record, all, completions } = readinessSeries(store);
  // ok(7) → warning(1027) → warning(1975) → ok(6) → warning(2385): before
  // C-1031 this opened H-325, closed it and opened H-326.
  for (const ms of [7, 1027, 1975, 6, 2385]) record([link(ms)]);
  expect(all()).toEqual(["open"]);
  expect(completions()).toBe(0);
  // The link keeps swinging: still the same single open notice.
  for (const ms of [8, 1039, 7, 2100, 6, 1500]) record([link(ms)]);
  expect(all()).toEqual(["open"]);
  expect(completions()).toBe(0);
});

test("C-1031: an alternating link opens no notice at all", () => {
  const store = fixtureStore();
  const { record, all } = readinessSeries(store);
  for (const ms of [1027, 7, 1975, 6, 2385, 8, 1039, 7]) record([link(ms)]);
  expect(all()).toEqual([]);
});

test("C-1031: a slow link opens on the second consecutive warning and closes on the second consecutive ok", () => {
  const store = fixtureStore();
  const { record, all, completions } = readinessSeries(store);
  record([link(7)]);
  record([link(1027)]);
  expect(all()).toEqual([]);
  record([link(1975)]);
  expect(all()).toEqual(["open"]);
  // Staying slow never repeats the notice.
  record([link(2385)]);
  expect(all()).toEqual(["open"]);
  record([link(6)]);
  expect(all()).toEqual(["open"]);
  record([link(7)]);
  expect(all()).toEqual(["done"]);
  expect(completions()).toBe(1);
  // Staying ok closes nothing again; only a new run of two warnings reopens.
  record([link(6)]);
  record([link(1100)]);
  expect(all()).toEqual(["done"]);
  record([link(1200)]);
  expect(all()).toEqual(["done", "open"]);
  expect(completions()).toBe(1);
});

test("C-1031: tunnel and mcp still open on the second problem; disk still opens on the first and closes on the first ok", () => {
  const store = fixtureStore();
  const { record, notices } = readinessSeries(store);
  const tunnel = (ok: boolean) =>
    ok
      ? { key: "tunnel", status: "ok" as const, detail: "回连隧道已连通" }
      : {
          key: "tunnel",
          status: "warning" as const,
          detail: "回连隧道正在建立",
        };
  const mcp = (ok: boolean) =>
    ok
      ? { key: "mcp", status: "ok" as const, detail: "Card MCP 可达" }
      : {
          key: "mcp",
          status: "failed" as const,
          detail: "Card MCP 不可达（mcp_timeout），暂停向该机器派发",
        };
  const disk = (ok: boolean) =>
    ok
      ? { key: "disk", status: "ok" as const, detail: "可用 49.0 GiB" }
      : {
          key: "disk",
          status: "warning" as const,
          detail: "可用 1.0 GiB，低于 5.0 GiB",
        };
  const round = (t: boolean, m: boolean, d: boolean) =>
    record([tunnel(t), mcp(m), disk(d)]);
  round(true, true, true);
  round(false, false, false);
  expect(notices("回连隧道")).toEqual([]);
  expect(notices("Card MCP")).toEqual([]);
  expect(notices("可用 1.0 GiB")).toEqual(["open"]);
  round(true, true, true);
  expect(notices("可用 1.0 GiB")).toEqual(["done"]);
  round(false, false, true);
  round(false, false, true);
  expect(notices("回连隧道")).toEqual(["open"]);
  expect(notices("Card MCP")).toEqual(["open"]);
  // A transient item still closes on the first ok.
  round(true, true, true);
  expect(notices("回连隧道")).toEqual(["done"]);
  expect(notices("Card MCP")).toEqual(["done"]);
  expect(notices("可用 1.0 GiB")).toEqual(["done"]);
});

test("refreshMachineObservations stores readiness with the health and never lets it fail the check", async () => {
  const store = fixtureStore();
  store.uow.run((tx) => {
    const local = tx.machines.get(project, "local");
    if (!local) throw new Error("fixture machine missing");
    tx.machines.put(project, {
      ...local,
      id: machine,
      label: "Worker A",
      herdr_machine: machine,
    });
  });
  const registered = store.uow.read((tx) => tx.machines.get(project, machine));
  if (!registered) throw new Error("fixture machine missing");
  const readiness = vi.fn(async () => ({
    readiness: at([{ key: "disk", status: "warning", detail: "可用 1.0 GiB" }]),
  }));
  const at = (items: MachineReadiness["items"]): MachineReadiness => ({
    checked_at: later,
    items,
  });
  const options = {
    store,
    project,
    machine,
    target: () => ({ machine: registered, execution }),
    check: async () => ({
      blockers: [digestMismatch],
      launch_enabled: false,
    }),
    catalog: () => [],
    readiness,
  };
  const observed = await refreshMachineObservations(options);
  expect(observed.health).toMatchObject({
    status: "passed",
    available: true,
    blockers: [],
    warnings: [digestMismatch],
    readiness: at([{ key: "disk", status: "warning", detail: "可用 1.0 GiB" }]),
  });
  expect(readiness.mock.calls[0]?.[0]).toMatchObject({
    os: registered.os,
    health: { blockers: [], warnings: [digestMismatch] },
  });
  readiness.mockRejectedValueOnce(new Error("probe crashed"));
  const again = await refreshMachineObservations(options);
  expect(again.health).toMatchObject({ status: "passed", available: true });
  expect(again.health).not.toHaveProperty("readiness");
  // An unreachable worker is not probed again for readiness.
  readiness.mockClear();
  await refreshMachineObservations({
    ...options,
    check: async () => ({
      blockers: ["worker_unreachable"],
      launch_enabled: false,
    }),
  });
  expect(readiness).not.toHaveBeenCalled();
});

// The fixed scripts run as the worker account; exercise them with this account.
const python = (script: string, request: unknown, prelude = "") => ({
  file: "python3",
  args: ["-I", "-B", "-c", `${prelude}\n${script}`, JSON.stringify(request)],
});

test("readiness script: disk, TCP round trip, readable and unreadable AVDs", async () => {
  const root = temp();
  const avd = join(root, "avd");
  mkdirSync(join(avd, "Phone.avd"), { recursive: true });
  writeFileSync(join(avd, "Phone.ini"), `path=${join(avd, "Phone.avd")}\n`);
  writeFileSync(join(avd, "Phone.avd", "config.ini"), "hw=1\n");
  writeFileSync(join(avd, "Phone.avd", "userdata-qemu.img"), "x");
  // An AVD on a disk the account may not read (macOS privacy denial).
  const denied = join(root, "denied");
  mkdirSync(denied);
  writeFileSync(join(avd, "Locked.ini"), `path=${denied}\n`);
  chmodSync(denied, 0o000);
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const result = await runScriptProcess(
      python(READINESS_SCRIPT, {
        root,
        env: { ANDROID_AVD_HOME: avd },
        mcp: { host: "127.0.0.1", port },
        avds: ["Phone", "Locked", "Missing"],
        simulators: [],
      }),
      { timeoutMs: 20000 },
    );
    expect(result).toMatchObject({
      disk: { free: expect.any(Number), total: expect.any(Number) },
      rtt_ms: expect.any(Number),
      avds: {
        Phone: "ok",
        Locked: process.getuid?.() === 0 ? "ok" : "unreadable",
        Missing: "missing",
      },
      simulators: {},
    });
  } finally {
    server.close();
  }
});

test("throughput script times only the bytes sent after the worker is ready", async () => {
  const result = (await runScriptProcess(
    python(THROUGHPUT_SCRIPT, { bytes: 1024 * 1024 }),
    { timeoutMs: 20000, payload: 1024 * 1024 },
  )) as { bytes: number; seconds: number; complete: boolean };
  expect(result.complete).toBe(true);
  expect(result.bytes).toBeLessThanOrEqual(1024 * 1024);
  expect(result.seconds).toBeGreaterThanOrEqual(0);
  // Fewer bytes than announced: never reported as a completed measurement.
  expect(
    await runScriptProcess(python(THROUGHPUT_SCRIPT, { bytes: 4096 }), {
      timeoutMs: 20000,
      payload: 1024,
    }),
  ).toMatchObject({ complete: false });
  await expect(
    runScriptProcess(python("import time\ntime.sleep(5)", {}), {
      timeoutMs: 200,
    }),
  ).rejects.toThrow("readiness_timeout");
});

test("cleanup script removes only owned spare directories and keeps sessions", async () => {
  const root = temp();
  const home = join(root, "home");
  const runs = join(root, "runs", project);
  for (const a of ["A-1", "A-2"])
    for (const kind of ["cache", "generations", "temporary", "sessions"]) {
      mkdirSync(join(runs, a, kind, "nested"), { recursive: true });
      writeFileSync(join(runs, a, kind, "nested", "file"), "x");
    }
  // Read-only directories (Go module caches) are still removable.
  chmodSync(join(runs, "A-1", "cache", "nested"), 0o500);
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "x");
  mkdirSync(join(runs, "A-3"), { recursive: true });
  symlinkSync(outside, join(runs, "A-3", "cache"));
  symlinkSync(outside, join(runs, "A-4"));
  const derived = join(home, "Library/Developer/Xcode/DerivedData");
  mkdirSync(join(derived, "App-abc"), { recursive: true });
  mkdirSync(join(home, ".npm/_cacache"), { recursive: true });
  // Point the account's home at the fixture; the script itself never takes a path for it.
  const prelude = `import pwd\n_real = pwd.getpwuid\npwd.getpwuid = lambda uid: type('P', (), dict(pw_dir=${JSON.stringify(home)}, pw_name=_real(uid).pw_name))()`;
  const result = (await runScriptProcess(
    python(
      CLEANUP_SCRIPT,
      {
        root,
        project,
        assignments: ["A-1", "A-3", "A-4", "../x"],
        account_caches: true,
      },
      prelude,
    ),
    { timeoutMs: 20000 },
  )) as Record<string, number>;
  expect(result).toMatchObject({
    before: expect.any(Number),
    after: expect.any(Number),
    failed: 1,
  });
  for (const kind of ["cache", "generations", "temporary"])
    expect(existsSync(join(runs, "A-1", kind))).toBe(false);
  expect(existsSync(join(runs, "A-1", "sessions", "nested", "file"))).toBe(
    true,
  );
  expect(existsSync(join(runs, "A-2", "cache", "nested", "file"))).toBe(true);
  expect(existsSync(join(outside, "keep"))).toBe(true);
  expect(existsSync(join(runs, "A-3", "cache"))).toBe(true);
  if (process.platform === "darwin") {
    expect(existsSync(derived)).toBe(true);
    expect(existsSync(join(derived, "App-abc"))).toBe(false);
  }
  expect(existsSync(join(home, ".npm/_cacache"))).toBe(false);
});

const relayed = {
  ...execution,
  host: "100.64.0.9",
  jump: {
    host: "relay.example.ts.net",
    port: 22,
    user: "cardigan-relay",
    identityFile: "/test/jump-identity",
    knownHostsFile: "/test/jump-hosts",
    hostKeyAlias: "worker-a-jump",
  },
};
test("C-1025: through a relay both directions, the SSH round trip and the relay itself are measured", async () => {
  const store = fixtureStore();
  const run = runner({
    readiness: healthy,
    throughput: fast,
    upload: { bytes: 4 * 1024 * 1024, seconds: 0.8, complete: true },
    echo: { rtt_ms: 151.6 },
  });
  const jumpProbe = vi.fn(async () => ({ ok: true as const, connect_ms: 420 }));
  const { readiness } = await observe(store, run, {
    execution: relayed,
    jumpProbe,
  });
  expect(jumpProbe).toHaveBeenCalledWith(relayed);
  expect(item(readiness, "jump")).toEqual({
    key: "jump",
    status: "ok",
    detail: "跳板连通，经跳板到 worker 建连 420 ms",
  });
  expect(item(readiness, "network")).toEqual({
    key: "network",
    status: "ok",
    detail: "下行 16.8 MB/s，上行 5.2 MB/s，SSH 往返 152 ms，到 MCP 往返 40 ms",
  });
  expect(readiness.metrics).toMatchObject({
    throughput_bytes_per_s: 16777216,
    upload_bytes_per_s: 5242880,
    ssh_rtt_ms: 152,
    jump_connect_ms: 420,
    rtt_ms: 40,
  });

  // A slow upload alone is a slow link; a failed relay names its reason.
  const slow = await observe(
    store,
    runner({
      readiness: healthy,
      throughput: fast,
      upload: { bytes: 1024 * 1024, seconds: 10, complete: true },
      echo: { rtt_ms: 150 },
    }),
    {
      execution: relayed,
      jumpProbe: async () => ({ ok: false, code: "jump_auth_failed" }),
    },
  );
  expect(item(slow.readiness, "network")?.status).toBe("warning");
  expect(item(slow.readiness, "network")?.detail).toContain("上行 0.1 MB/s");
  expect(item(slow.readiness, "jump")).toEqual({
    key: "jump",
    status: "warning",
    detail: "跳板拒绝了专用账号或密钥（jump_auth_failed）",
  });

  // A direct worker keeps its old items, text and probes.
  const direct = runner({ readiness: healthy, throughput: fast });
  const plain = await observe(store, direct, { jumpProbe });
  expect(item(plain.readiness, "jump")).toBeUndefined();
  expect(direct.mock.calls.map(([, script]) => script).sort()).toEqual([
    "readiness",
    "throughput",
  ]);
  expect(jumpProbe).toHaveBeenCalledTimes(1);
});

/**
 * C-1053: mac-mini-2's patrols on 12-19 (via the dmit relay): down 1.2-4.9
 * MB/s, up 1.3-4.4 MB/s, SSH round trip 160-240 ms, swinging slower than the
 * C-1031 two-in-a-row debounce (H-350, H-352, H-353 that day).
 */
const MAC_MINI_2_1219 = [
  [4.9, 4.4, 160],
  [1.6, 1.9, 210],
  [1.2, 1.3, 240],
  [1.5, 1.4, 230],
  [3.8, 3.1, 175],
  [2.4, 2.2, 190],
  [1.3, 1.6, 220],
  [1.2, 1.3, 235],
  [4.1, 3.9, 165],
  [4.6, 4.4, 170],
  [1.4, 1.5, 225],
  [1.2, 1.4, 240],
  [2.9, 2.6, 180],
] as const;
async function patrolMacMini2(
  readiness: () => {
    config: ReadinessConfig;
    invalid: boolean;
  },
) {
  const store = fixtureStore();
  const target = "mac-mini-2";
  const payload = 4 * 1024 * 1024;
  const timed = (mb: number) => ({
    bytes: payload,
    seconds: payload / (mb * 1e6),
    complete: true,
  });
  let last: MachineReadiness | undefined;
  const network: string[] = [];
  for (const [n, [down, up, rtt]] of MAC_MINI_2_1219.entries()) {
    const outcome = carryStreaks(
      last,
      await observe(
        store,
        runner({
          readiness: healthy,
          throughput: timed(down),
          upload: timed(up),
          echo: { rtt_ms: rtt },
        }),
        {
          machine: target,
          execution: relayed,
          jumpProbe: async () => ({ ok: true, connect_ms: 420 }),
          config: readiness,
        },
      ),
    );
    const previous = last;
    store.uow.run((tx) =>
      recordReadiness(
        tx,
        project,
        target,
        previous,
        outcome,
        later,
        `mac-mini-2-${n}`,
      ),
    );
    last = outcome.readiness;
    network.push(item(last, "network")?.status ?? "missing");
  }
  const notices = store.uow
    .read((tx) => tx.human_actions.list(project))
    .map((a) => a.status);
  return { network, notices };
}

test("C-1053: mac-mini-2's 12-19 series opens no notice with its own 1.0 MB/s threshold", async () => {
  // The global 2 MB/s reproduces the notices of that day.
  const global = await patrolMacMini2(config());
  expect(global.network).toContain("warning");
  expect(global.notices).toContain("open");
  // Its own entry: every check is ok and no notice is opened.
  const own = parseReadinessConfig({
    version: 1,
    machines: { "mac-mini-2": { network: { min_throughput_mb_s: 1 } } },
  });
  const tuned = await patrolMacMini2(() => ({ config: own, invalid: false }));
  expect(tuned.network.every((status) => status === "ok")).toBe(true);
  expect(tuned.notices).toEqual([]);
  // The entry only applies to its machine: the same file still checks others at 2 MB/s.
  const store = fixtureStore();
  const slow = {
    bytes: 4 * 1024 * 1024,
    seconds: (4 * 1024 * 1024) / 1.5e6,
    complete: true,
  };
  const other = await observe(
    store,
    runner({ readiness: healthy, throughput: slow }),
    { config: () => ({ config: own, invalid: false }) },
  );
  expect(item(other.readiness, "network")).toEqual({
    key: "network",
    status: "warning",
    detail: "链路慢：下行 1.5 MB/s，往返 40 ms（阈值 2.0 MB/s、500 ms）",
  });
  const mine = await observe(
    store,
    runner({ readiness: healthy, throughput: slow }),
    { machine: "mac-mini-2", config: () => ({ config: own, invalid: false }) },
  );
  expect(item(mine.readiness, "network")).toEqual({
    key: "network",
    status: "ok",
    detail: "下行 1.5 MB/s，往返 40 ms",
  });
});

test("C-1053: an invalid file that kept its previous content says so", async () => {
  const { readiness } = await observe(
    fixtureStore(),
    runner({ readiness: healthy, throughput: fast }),
    {
      config: () => ({
        config: DEFAULT_READINESS_CONFIG,
        invalid: true,
        previous: true,
      }),
    },
  );
  expect(item(readiness, "config")).toEqual({
    key: "config",
    status: "warning",
    detail: "就绪巡检配置无效，整份未生效，已按上次有效配置检查",
  });
});

test("C-1025: upload and echo scripts time the worker-to-controller direction and the session round trip", async () => {
  const upload = (await runUploadProcess(
    python(UPLOAD_SCRIPT, { bytes: 1024 * 1024 }),
    1024 * 1024,
    { timeoutMs: 20000 },
  )) as { bytes: number; seconds: number; complete: boolean };
  expect(upload.complete).toBe(true);
  expect(upload.bytes).toBeLessThanOrEqual(1024 * 1024);
  expect(upload.seconds).toBeGreaterThanOrEqual(0);
  expect(
    await runUploadProcess(python(UPLOAD_SCRIPT, { bytes: 1024 }), 4096, {
      timeoutMs: 20000,
    }),
  ).toMatchObject({ complete: false });
  const echo = (await runEchoProcess(python(ECHO_SCRIPT, {}), 5, {
    timeoutMs: 20000,
  })) as { rtt_ms: number };
  expect(echo.rtt_ms).toBeGreaterThanOrEqual(0);
  await expect(
    runEchoProcess(python("print('nope')", {}), 5, { timeoutMs: 20000 }),
  ).rejects.toThrow("readiness_failed");
});

const tunnelled = {
  ...relayed,
  mcp: {
    url: "https://control.example.ts.net:18443/mcp",
    timeoutMs: 10000,
    tunnel: { host: "control.example.ts.net", port: 443 },
  },
};
test("C-1026: the MCP tunnel's state and the worker's hosts entry are their own item", async () => {
  const store = fixtureStore();
  const answers = (loopback: unknown) =>
    runner({
      readiness: { ...healthy, mcp_loopback: loopback },
      throughput: fast,
      upload: fast,
      echo: { rtt_ms: 150 },
    });
  const jumpProbe = async () => ({ ok: true as const, connect_ms: 400 });
  const at = (
    tunnel: Parameters<typeof observeReadiness>[0]["tunnel"],
    loopback: unknown = true,
    blockers: string[] = [],
  ) =>
    observe(store, answers(loopback), {
      execution: tunnelled,
      jumpProbe,
      tunnel,
      health: { blockers, capability_failures: [] },
    });
  const up = await at(() => ({ state: "up", since: later }));
  expect(item(up.readiness, "tunnel")).toEqual({
    key: "tunnel",
    status: "ok",
    detail: "回连隧道已连通",
  });
  // A loopback connect says nothing about the link: no MCP round trip.
  expect(item(up.readiness, "network")?.detail).not.toContain("MCP");
  expect(up.readiness.metrics).not.toHaveProperty("rtt_ms");
  // The worker only resolves the name; it never times a loopback connect.
  const run = answers(true);
  await observe(store, run, {
    execution: tunnelled,
    jumpProbe,
    tunnel: () => ({ state: "up", since: later }),
  });
  expect(
    run.mock.calls.find(([, script]) => script === "readiness")?.[2],
  ).toMatchObject({
    mcp: { host: "control.example.ts.net", port: 18443, resolve_only: true },
  });

  expect(
    item(
      (await at(() => ({ state: "up", since: later }), false)).readiness,
      "tunnel",
    ),
  ).toEqual({
    key: "tunnel",
    status: "warning",
    detail:
      "回连隧道已连通，但 worker 上控制主机名没有指向本机回环，MCP 未经隧道",
  });
  const retrying = await at(
    () => ({
      state: "retrying",
      failure: "tunnel_forward_failed",
      attempts: 3,
      next_attempt_at: later,
    }),
    true,
    ["mcp_tunnel_down"],
  );
  expect(item(retrying.readiness, "tunnel")).toEqual({
    key: "tunnel",
    status: "failed",
    detail:
      "回连隧道未连通：worker 拒绝反向转发或回环端口已被占用（tunnel_forward_failed），已失败 3 次，自动重连中",
  });
  expect(item(retrying.readiness, "mcp")?.status).toBe("failed");
  expect(
    item((await at(() => ({ state: "stopped" }))).readiness, "tunnel"),
  ).toEqual({ key: "tunnel", status: "warning", detail: "回连隧道未运行" });
  expect(
    item(
      (await at(() => ({ state: "connecting", since: later }))).readiness,
      "tunnel",
    ),
  ).toEqual({ key: "tunnel", status: "warning", detail: "回连隧道正在建立" });

  // Without a tunnel nothing changes.
  const plain = await observe(store, answers(true), {
    execution: relayed,
    jumpProbe,
  });
  expect(item(plain.readiness, "tunnel")).toBeUndefined();
  expect(item(plain.readiness, "network")?.detail).toContain(
    "到 MCP 往返 40 ms",
  );
});

test("C-1026: the readiness script reports whether the MCP name resolves to the loopback", async () => {
  const root = temp();
  const request = (host: string, resolve_only: boolean) => ({
    root,
    env: {},
    mcp: { host, port: 9, resolve_only },
    avds: [],
    simulators: [],
  });
  const loop = await runScriptProcess(
    python(READINESS_SCRIPT, request("127.0.0.1", true)),
    { timeoutMs: 20000 },
  );
  expect(loop).toMatchObject({ mcp_loopback: true, rtt_ms: null });
  const away = await runScriptProcess(
    python(READINESS_SCRIPT, request("192.0.2.1", true)),
    { timeoutMs: 20000 },
  );
  expect(away).toMatchObject({ mcp_loopback: false, rtt_ms: null });
});
