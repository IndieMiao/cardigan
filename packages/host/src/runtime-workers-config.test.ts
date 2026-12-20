import {
  chmodSync,
  linkSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignOrDefer, saveMachine } from "@cardigan/domain";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import { parseLaunchConfig } from "@cardigan/roles";
import {
  beginMachineObservation,
  completeMachineObservation,
  MACHINE_OBSERVATION_TTL_MS,
  Store,
} from "@cardigan/store";
import { afterEach, expect, test } from "vitest";
import {
  assignment,
  card,
  id,
  machine,
  now,
  ports,
  role,
  run,
  value,
} from "../../domain/src/commands/test-fixtures.js";
import { refreshMachineObservations } from "./machine-capabilities.js";
import { BUILTIN_MACHINE_CAPABILITIES } from "./machine-capability-catalog.js";
import { configureMachinePlacement } from "./machine-placement.js";
import { MachineLeases } from "./resource-leases.js";
import { loadRunCapacityConfig } from "./run-capacity-config.js";
import { runtimeTargetBinding } from "./runtime-target-fingerprint.js";
import { RuntimeTargets } from "./runtime-targets.js";
import {
  loadRuntimeWorkers,
  parseRuntimeWorkers,
  runtimeWorkerMcpHosts,
} from "./runtime-workers-config.js";
import { workerPreparationOutcome } from "./worker-maintenance.js";

export const workerConfig = () => ({
  version: 1,
  machines: [
    {
      id: "worker-a",
      os: "darwin",
      arch: "arm64",
      host: "worker-a.invalid",
      port: 22,
      identity_file: "/private/identity",
      known_hosts_file: "/private/known_hosts",
      host_key_alias: "worker-a",
      projects: [
        {
          project_id: "fixture",
          user: "project_a",
          gid: 2001,
          alias: "fixture-a",
          session: "fixture-a",
          root: "/workers/a",
          path: "/usr/local/bin:/usr/bin:/bin",
          generation: "one",
          mcp_url: "https://control.example-tailnet.ts.net/mcp",
        },
      ],
    },
  ],
});
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test("remote launch requires an explicit boolean opt-in in the private project binding", () => {
  const base = workerConfig();
  const machine = base.machines[0];
  const project = machine?.projects[0];
  if (!machine || !project) throw new Error("Missing fixture");
  const config = (allow_remote_launch: unknown) => ({
    ...base,
    machines: [{ ...machine, projects: [{ ...project, allow_remote_launch }] }],
  });
  for (const enabled of [undefined, false, true])
    expect(
      parseRuntimeWorkers(config(enabled), "/private/data")[0]
        ?.allow_remote_launch,
    ).toBe(enabled === true);
  for (const enabled of ["true", 1, null, {}, []])
    expect(() => parseRuntimeWorkers(config(enabled), "/private/data")).toThrow(
      "configuration invalid",
    );
});

test("worker env is bounded literal project data; omitted and empty keep the legacy target", () => {
  const base = workerConfig();
  const machine = base.machines[0];
  const project = machine?.projects[0];
  if (!machine || !project) throw new Error("Missing fixture");
  const parse = (env?: unknown) => {
    const [worker] = parseRuntimeWorkers(
      { ...base, machines: [{ ...machine, projects: [{ ...project, env }] }] },
      "/private/data",
    );
    if (!worker) throw new Error("Missing worker");
    return worker;
  };
  const sdk = {
    ANDROID_HOME: "/fixture/Android's SDK",
    ANDROID_ADB_SERVER_PORT: "15037",
  };
  const worker = parse(sdk);
  expect(worker.execution.env).toEqual(sdk);
  expect(parse({})).toEqual(parse());
  expect(parse().execution).not.toHaveProperty("env");
  const pin = (env?: unknown) => runtimeTargetBinding(parse(env)).fingerprint;
  expect(pin(sdk)).toBe(
    pin({ ANDROID_ADB_SERVER_PORT: "15037", ANDROID_HOME: sdk.ANDROID_HOME }),
  );
  expect(pin(sdk)).not.toBe(pin());
  expect(pin(sdk)).not.toBe(pin({ ...sdk, ANDROID_ADB_SERVER_PORT: "15038" }));
  expect(parse({ A: "é".repeat(512) }).execution.env?.A).toHaveLength(512);
  for (const env of [
    null,
    [],
    "SDK=x",
    ["A"],
    { A: 15037 },
    { A: {} },
    { A: "x\n" },
    { A: "x\0" },
    { A: "é".repeat(513) },
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`A${i}`, "x"])),
    Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`A${i}`, "x".repeat(1024)]),
    ),
    ...[
      "lower",
      "1ABC",
      "A-B",
      "A".repeat(65),
      "API_TOKEN_ID",
      "MY_SECRET",
      "API_KEY",
      "PASSWORD_FILE",
      "MYSQL_PWD",
      "DATABASE_PWD_FILE",
      "SERVICE_PRIVATE",
      "CLIENT_CERT",
      "SERVICE_ACCESS_ID",
      "HOME",
      "PATH",
      "CARDIGAN_DATA_DIR",
      "LOGNAME",
      "GIT_CONFIG_COUNT",
      "LD_PRELOAD",
      "OPENSSL_CONF",
      "OPENSSL_MODULES",
      "OPENSSL_ENGINES",
      "EDITOR",
      "VISUAL",
      "PAGER",
      "MANPAGER",
      "BROWSER",
      "LESSOPEN",
      "LESSCLOSE",
      "SSL_CERT_FILE",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "BASH_ENV",
      "ADB_SERVER_SOCKET",
      "ANDROID_SERIAL",
    ].map((k) => ({ [k]: "invalid" })),
  ]) {
    expect(() => parse(env)).toThrow(/^Runtime worker configuration invalid$/);
  }
});

test("trusted workers carry physical identity and project-specific endpoint/account/PATH", () => {
  const [target] = parseRuntimeWorkers(workerConfig(), "/private/data");
  expect(target).toMatchObject({
    machine_id: "worker-a",
    project_id: "fixture",
    session: "fixture-a",
    generation: "one",
    execution: {
      host: "worker-a.invalid",
      user: "project_a",
      machine: "fixture-a",
      path: "/usr/local/bin:/usr/bin:/bin",
      macosCore: {
        python: "/opt/homebrew/bin/python3",
        retiredLaunchdLabel: "dev.cardigan.fixture",
      },
      mcp: {
        url: "https://control.example-tailnet.ts.net/mcp",
        timeoutMs: 10000,
      },
    },
  });
});
test("macOS retired service labels are validated and Linux never opts into the new entry", () => {
  const base = workerConfig();
  const m = base.machines[0];
  const p = m?.projects[0];
  if (!m || !p) throw new Error("Missing fixture");
  const config = (os: string, retired_launchd_label?: unknown) => ({
    ...base,
    machines: [
      {
        ...m,
        os,
        projects: [
          {
            ...p,
            ...(retired_launchd_label === undefined
              ? {}
              : { retired_launchd_label }),
          },
        ],
      },
    ],
  });
  expect(
    parseRuntimeWorkers(
      config("macos", "dev.cardigan.custom"),
      "/private/data",
    )[0]?.execution.macosCore?.retiredLaunchdLabel,
  ).toBe("dev.cardigan.custom");
  expect(
    parseRuntimeWorkers(config("linux"), "/private/data")[0]?.execution
      .macosCore,
  ).toBeUndefined();
  for (const label of ["../escape", "x/y", "", "has space", 1, null])
    expect(() =>
      parseRuntimeWorkers(config("darwin", label), "/private/data"),
    ).toThrow();
  expect(() =>
    parseRuntimeWorkers(
      config("linux", "dev.cardigan.fixture"),
      "/private/data",
    ),
  ).toThrow();
});
test("remote MCP requires a tailnet HTTPS endpoint and valid explicit timeouts; local stays unchanged", () => {
  const config = workerConfig();
  const machine = config.machines[0];
  const project = machine?.projects[0];
  if (!machine || !project) throw new Error("Missing fixture");
  const configured = (patch: object, local = false) => ({
    ...config,
    machines: [
      {
        ...machine,
        ...(local ? { id: "local", host: "localhost" } : {}),
        projects: [{ ...project, ...patch }],
      },
    ],
  });
  expect(() =>
    parseRuntimeWorkers(configured({ mcp_url: undefined }), "/private/data"),
  ).toThrow("mcp_config_missing");
  for (const mcp_url of [
    "",
    "http://control.example-tailnet.ts.net/mcp",
    "https://example.com/mcp",
    "https://ts.net/mcp",
    "https://control.ts.net/mcp",
    "https://control.example-tailnet.ts.net.evil/mcp",
    "https://user:secret@control.example-tailnet.ts.net/mcp",
    "https://control.example-tailnet.ts.net/mcp?token=secret",
    "https://control.example-tailnet.ts.net/mcp#x",
    "https://127.0.0.1/mcp",
    "https://control.example-tailnet.ts.net/other",
    "https://control.example-tailnet.ts.net:65536/mcp",
    "https://control.example-tailnet.ts.net:0/mcp",
  ])
    expect(() =>
      parseRuntimeWorkers(configured({ mcp_url }), "/private/data"),
    ).toThrow(/^mcp_config_invalid$/);
  for (const mcp_timeout_ms of [0, -1, 1.5, "1000", 2147483648, null])
    expect(() =>
      parseRuntimeWorkers(configured({ mcp_timeout_ms }), "/private/data"),
    ).toThrow("mcp_config_invalid");
  expect(
    parseRuntimeWorkers(
      configured({ mcp_timeout_ms: 5000 }),
      "/private/data",
    )[0]?.execution.mcp?.timeoutMs,
  ).toBe(5000);
  expect(
    parseRuntimeWorkers(
      configured({ mcp_url: undefined }, true),
      "/private/data",
    )[0]?.execution.mcp,
  ).toBeUndefined();
  expect(() =>
    parseRuntimeWorkers(configured({}, true), "/private/data"),
  ).toThrow("configuration invalid");
});
test.each([
  ["443", ""],
  ["0443", ""],
  ["8443", ":8443"],
  ["08443", ":8443"],
])(
  "canonical port %s is shared by target configuration and proxy Host",
  (port, suffix) => {
    const config = workerConfig();
    const project = config.machines[0]?.projects[0];
    if (!project) throw new Error("Missing fixture");
    project.mcp_url = `https://control.example-tailnet.ts.net:${port}/mcp`;
    const workers = parseRuntimeWorkers(config, "/private/data");
    expect(workers[0]?.execution.mcp?.url).toBe(
      `https://control.example-tailnet.ts.net${suffix}/mcp`,
    );
    expect(runtimeWorkerMcpHosts(workers, "fixture")).toEqual([
      `control.example-tailnet.ts.net${suffix}`,
    ]);
  },
);
test("two project accounts retain one physical machine and may use the same terminal session name", () => {
  const config = workerConfig();
  const machine = config.machines[0];
  const project = machine?.projects[0];
  if (!machine || !project) throw new Error("Missing fixture");
  machine.projects.push({
    ...project,
    project_id: "other",
    user: "project_b",
    gid: 2002,
    root: "/workers/b",
    alias: "fixture-b",
  });
  Object.assign(project, { env: { ANDROID_ADB_SERVER_PORT: "15037" } });
  const workers = parseRuntimeWorkers(config, "/private/data");
  expect(workers.map((w) => w.execution.env)).toEqual([
    { ANDROID_ADB_SERVER_PORT: "15037" },
    undefined,
  ]);
  expect(workers).toHaveLength(2);
  expect(new Set(workers.map((w) => w.machine_id))).toEqual(
    new Set(["worker-a"]),
  );
  expect(workers[0]?.session).toBe(workers[1]?.session);
  expect(runtimeWorkerMcpHosts(workers, "fixture")).toEqual([
    "control.example-tailnet.ts.net",
  ]);
  expect(runtimeWorkerMcpHosts(workers, "unknown")).toEqual([]);
});
test("publication has no implicit limits; only complete trusted limits and helper paths are accepted", () => {
  const base = workerConfig();
  const machine = base.machines[0];
  const project = machine?.projects[0];
  if (!machine || !project) throw new Error("Missing fixture worker");
  const publication = {
    header_max_bytes: 4096,
    file_max_bytes: 2048,
    batch_max_bytes: 8192,
    timeout_ms: 2000,
  };
  const configured = (patch: object) => ({
    ...base,
    machines: [{ ...machine, projects: [{ ...project, ...patch }] }],
  });
  expect(
    parseRuntimeWorkers(base, "/private/data")[0]?.execution.publication,
  ).toBeUndefined();
  const parsed = parseRuntimeWorkers(
    configured({
      publication,
      preparation_cooldown: { failures: 2, duration_ms: 1000 },
      preparation_evidence_ttl_ms: 86_400_000,
      python: "/usr/bin/python3",
      file_helper: "/opt/worker/worker-files.py",
    }),
    "/private/data",
  )[0];
  expect(parsed?.execution.publication).toEqual(publication);
  expect(parsed?.execution.preparationCooldown).toEqual({
    failures: 2,
    duration_ms: 1000,
  });
  expect(parsed?.execution.preparationEvidenceTtlMs).toBe(86_400_000);
  expect(parsed?.execution.fileHelper).toEqual({
    python: "/usr/bin/python3",
    path: "/opt/worker/worker-files.py",
  });
  for (const patch of [
    { preparation_cooldown: { failures: 0, duration_ms: 1 } },
    { preparation_cooldown: { failures: 2, duration_ms: -1 } },
    { preparation_evidence_ttl_ms: 0 },
    { preparation_evidence_ttl_ms: "86400000" },
    { preparation_evidence_ttl_ms: 367 * 86_400_000 },
    { publication: {} },
    { publication: { ...publication, timeout_ms: 0 } },
    { publication: { ...publication, file_max_bytes: 8193 } },
    { publication: { ...publication, header_max_bytes: "4096" } },
    { publication: { ...publication, unknown: 1 } },
    { python: "/usr/bin/python3" },
    { python: "python3", file_helper: "/opt/worker/worker-files.py" },
    { python: "/usr/bin/python3", file_helper: "/opt/worker/../escape.py" },
  ])
    expect(() =>
      parseRuntimeWorkers(configured(patch), "/private/data"),
    ).toThrow(/^Runtime worker configuration invalid$/u);
});
test("invalid, duplicate, shared-account and overlapping target configuration fail closed without exposing values", () => {
  const base = workerConfig();
  const machine = base.machines[0];
  const project = machine?.projects[0];
  if (!machine || !project) throw new Error("Missing fixture worker");
  const invalids = [
    { ...base, enabled: true },
    { ...base, version: 2 },
    { ...base, machines: [{ ...machine, id: "local" }] },
    { ...base, machines: [machine, machine] },
    {
      ...base,
      machines: [machine, { ...machine, id: "alias-of-same-machine" }],
    },
    ...[
      { user: "root" },
      { user: "bad;SECRET" },
      { alias: "local" },
      { session: "bad/socket" },
      { path: "/usr/bin:." },
      { root: "/workers/../private" },
      { root: "/private" },
      { gid: 0 },
      { generation: "" },
      { command: "SECRET" },
    ].map((patch) => ({
      ...base,
      machines: [{ ...machine, projects: [{ ...project, ...patch }] }],
    })),
    {
      ...base,
      machines: [
        {
          ...machine,
          projects: [
            project,
            {
              ...project,
              project_id: "other",
              alias: "other",
              root: "/workers/b",
            },
          ],
        },
      ],
    },
    {
      ...base,
      machines: [
        {
          ...machine,
          projects: [
            project,
            {
              ...project,
              project_id: "other",
              user: "other",
              root: "/workers/b",
            },
          ],
        },
      ],
    },
    { ...base, machines: [{ ...machine, host: "SECRET;evil" }] },
    { ...base, machines: [{ ...machine, port: 65536 }] },
  ];
  for (const raw of invalids)
    expect(() => parseRuntimeWorkers(raw, "/private/data")).toThrow(
      /^Runtime worker configuration invalid$/u,
    );
});
test("missing config is compatible; malformed, permissive and symlink files are not", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-workers-"));
  roots.push(root);
  const file = join(root, "workers.yaml");
  expect(loadRuntimeWorkers("/private/data", file)).toEqual([]);
  writeFileSync(file, JSON.stringify(workerConfig()), { mode: 0o600 });
  expect(loadRuntimeWorkers("/private/data", file)).toHaveLength(1);
  const hardlink = join(root, "hardlink");
  linkSync(file, hardlink);
  expect(() => loadRuntimeWorkers("/private/data", file)).toThrow(
    "configuration invalid",
  );
  rmSync(hardlink);
  chmodSync(file, 0o644);
  expect(() => loadRuntimeWorkers("/private/data", file)).toThrow(
    "configuration invalid",
  );
  chmodSync(file, 0o600);
  const link = join(root, "link");
  symlinkSync(file, link);
  expect(() => loadRuntimeWorkers("/private/data", link)).toThrow(
    "configuration invalid",
  );
  writeFileSync(file, "version: 1\nversion: 2\nmachines: []\n");
  expect(() => loadRuntimeWorkers("/private/data", file)).toThrow(
    "configuration invalid",
  );
});

test("unchanged content reuses one parse; edits, data directory and permissions still apply", () => {
  const root = mkdtempSync(join(tmpdir(), "cg-workers-"));
  roots.push(root);
  const file = join(root, "workers.yaml");
  writeFileSync(file, JSON.stringify(workerConfig()), { mode: 0o600 });
  const first = loadRuntimeWorkers("/private/data", file);
  expect(loadRuntimeWorkers("/private/data", file)).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  // Same file, another data directory: parsed separately.
  expect(loadRuntimeWorkers("/other/data", file)).not.toBe(first);
  const edited = workerConfig();
  edited.machines[0]!.id = "worker-b";
  writeFileSync(file, JSON.stringify(edited), { mode: 0o600 });
  expect(JSON.stringify(loadRuntimeWorkers("/private/data", file))).toContain(
    "worker-b",
  );
  chmodSync(file, 0o644);
  expect(() => loadRuntimeWorkers("/private/data", file)).toThrow(
    "configuration invalid",
  );
  chmodSync(file, 0o600);
  rmSync(file);
  expect(loadRuntimeWorkers("/private/data", file)).toEqual([]);
});

test("loopback spellings cannot split the same physical machine into separate buckets", () => {
  const original = workerConfig().machines[0];
  for (const host of ["127.0.0.1", "::1", "LOCALHOST"])
    expect(() =>
      parseRuntimeWorkers(
        {
          version: 1,
          machines: [
            { ...original, id: "local", host: "localhost" },
            { ...original, id: "other", host, projects: [] },
          ],
        },
        "/private/data",
      ),
    ).toThrow("configuration invalid");
});

test("placement reads current project opt-in and unexpired observations in the command transaction, with physical occupancy", async () => {
  const root = mkdtempSync(join(tmpdir(), "placement-"));
  roots.push(root);
  const store = Store.open({ dataDir: root });
  const project = "fixture",
    env = { CARDIGAN_CONFIG_DIR: root };
  const config = workerConfig();
  const write = (
    allow_remote_launch: boolean,
    platform: { os?: string; arch?: string } = {},
    generation = "one",
    user = "project_a",
  ) =>
    writeFileSync(
      join(root, "runtime-workers.yaml"),
      JSON.stringify({
        ...config,
        machines: config.machines.map((m) => ({
          ...m,
          ...platform,
          projects: m.projects.map((p) => ({
            ...p,
            allow_remote_launch,
            generation,
            user,
            publication: {
              header_max_bytes: 4096,
              file_max_bytes: 2048,
              batch_max_bytes: 8192,
              timeout_ms: 2000,
            },
            python: "/usr/bin/python3",
            git_helper: "/opt/worker/worker-git.py",
            file_helper: "/opt/worker/worker-files.py",
          })),
        })),
      }),
      { mode: 0o600 },
    );
  try {
    write(true);
    writeFileSync(
      join(root, "run-capacity.yaml"),
      "machines: {worker-a: {limit: 6, resources: {godot: 2}}}",
      {
        mode: 0o600,
      },
    );
    for (const p of [project, "other"]) store.createProject({ id: p });
    store.uow.run((tx) => {
      tx.machines.put(project, {
        ...machine(),
        label: "Worker A",
        id: "worker-a",
        herdr_machine: "worker-a",
        os: "darwin",
        arch: "arm64",
        tags: ["fixture-only"],
      });
      tx.cards.put(project, { ...card(), project_id: project });
      tx.roles.put(project, {
        ...role("coder"),
        launch_profile_ref: "role-profile",
        worktree: "none",
      });
      tx.work_items.put(project, {
        id: id("work_item", 1),
        card_id: card().id,
        kind: "produce",
        title: "Build",
        role_id: "coder",
        required: true,
        status: "ready",
        completion_criteria: [],
        depends_on: [],
      });
    });
    const actor = { kind: "system", project_id: project } as const;
    beginMachineObservation(store, actor, project, "worker-a", "check", now);
    completeMachineObservation(
      store,
      actor,
      project,
      "worker-a",
      "check",
      { status: "passed", checked_at: now, blockers: [], launch_enabled: true },
      [
        {
          key: "harness.codex",
          version: "1.2.3",
          verified_at: now,
          evidence_ref: "fixture",
        },
        {
          key: "godot",
          version: "4.10",
          verified_at: now,
          evidence_ref: "fixture",
        },
      ],
    );
    configureMachinePlacement(
      store,
      root,
      env,
      await loadRunCapacityConfig({ env }),
      () =>
        parseLaunchConfig({
          providers: {},
          profiles: {
            "role-profile": { harness: "codex" },
            personal: { harness: "claude-code" },
          },
        }),
    );
    const read = (p = project, t = now) =>
      store.uow.run((tx) =>
        loadCommandState(tx, p)
          .read_machine_placement?.(p, t)
          .machines.get("worker-a"),
      );
    expect(read()).toMatchObject({
      remote_binding: "allowed",
      limit: 6,
      occupied: 0,
      health: { available: true },
      capabilities: [
        { key: "godot", available: true },
        { key: "harness.codex", available: true },
      ],
    });
    const select = (required_tags: string[]) =>
      store.uow.run((tx) =>
        value(
          assignOrDefer(
            loadCommandState(tx, project),
            {
              kind: "human" as const,
              project_id: project,
              member_id: "M-1",
              project_role: "owner" as const,
              via: "cli" as const,
            },
            {
              work_item_id: id("work_item", 1),
              role_id: "coder",
              required_tags,
            },
            ports(),
          ),
        ),
      );
    // Legacy observations have no binding, even if the TTL and version are valid.
    expect(select(["fixture-only"]).data).toMatchObject({
      deferred: true,
      reason: expect.stringContaining("绑定"),
    });
    const runtime = await RuntimeTargets.create({
      execution: { mode: "local", dataDir: root },
      store,
      env,
    });
    if (!runtime.ok) throw new Error("Invalid fixture runtime");
    const refresh = (hasCodex = true) =>
      refreshMachineObservations({
        store,
        project,
        machine: "worker-a",
        now: () => now,
        target: () => runtime.value.resolve(project, "worker-a"),
        check: async () => ({ blockers: [], launch_enabled: true }),
        catalog: () =>
          BUILTIN_MACHINE_CAPABILITIES.filter((c) =>
            ["harness.codex", "godot"].includes(c.key),
          ),
        probe: async (_exec, _os, command) => ({
          ok: hasCodex || command[0] !== "codex",
          output: "4.10",
        }),
      });
    await refresh();
    expect(select(["fixture-only"]).data).toMatchObject({
      machine_id: "worker-a",
    });
    // Change the registry and private config together. Neither a shared machine ID
    // nor the current registry/config agreement proves what was actually probed.
    for (const platform of [
      { os: "darwin", arch: "x64" }, // architecture only
      { os: "linux", arch: "x64" }, // OS only
      { os: "darwin", arch: "arm64" },
    ]) {
      write(true, platform);
      store.uow.run((tx) => {
        const machine = tx.machines.get(project, "worker-a");
        if (!machine) throw new Error("Missing worker fixture");
        persistEffect(
          tx,
          project,
          value(
            saveMachine(
              loadCommandState(tx, project),
              {
                kind: "human" as const,
                project_id: project,
                member_id: "M-1",
                project_role: "owner" as const,
                via: "cli" as const,
              },
              { operation: "update", machine: { ...machine, ...platform } },
              { clock: ports().clock, ids: tx.ids },
            ),
          ),
        );
      });
      expect(read()).toMatchObject({
        remote_binding: "allowed",
        health: { available: true },
      });
      expect(select(["fixture-only"]).data).toMatchObject({
        deferred: true,
        reason: expect.stringContaining("harness.codex"),
      });
      expect(select([]).events.at(-1)).toMatchObject({
        type: "machine_selected",
        payload: {
          excluded: [
            {
              machine_id: "worker-a",
              reasons: [expect.stringContaining("平台")],
            },
          ],
        },
      });
      await refresh(false);
      expect(select(["fixture-only"]).data).toMatchObject({
        deferred: true,
        reason: expect.stringContaining("harness.codex：未验证"),
      });
      await refresh();
      expect(select(["fixture-only"]).data).toMatchObject({
        machine_id: "worker-a",
      });
    }
    store.uow.run((tx) => {
      const shared = tx.machines.get(project, "worker-a");
      if (!shared) throw new Error("Missing worker fixture");
      tx.machines.put("other", shared);
      tx.assignments.put("other", { ...assignment(), machine_id: "worker-a" });
      tx.runs.put("other", { ...run(), resource_keys: ["godot"] });
    });
    expect(read()).toMatchObject({
      occupied: 1,
      resources: new Map([["godot", { limit: 2, occupied: 1 }]]),
    });
    // The same physical worker serves both projects. A queued owner is forecast once;
    // moving into a real Run slot replaces (not adds to) that forecast.
    store.uow.run((tx) => {
      const item = tx.work_items.get(project, id("work_item", 1));
      if (!item) throw new Error("Missing work item");
      tx.work_items.put("other", {
        ...item,
        assignment_id: assignment().id,
        requirements: { capabilities: ["godot"] },
      });
      tx.runs.put("other", { ...run(), status: "queued" });
    });
    // C-826: the waiting owner's godot claim is forecast as well.
    const godot = (occupied: number) =>
      new Map([["godot", { limit: 2, occupied }]]);
    expect(read()).toMatchObject({
      occupied: 1,
      pending_assignments: 1,
      resources: godot(1),
    });
    store.uow.run((tx) =>
      tx.runs.put("other", { ...run(), resource_keys: ["godot"] }),
    );
    expect(read()).toMatchObject({
      occupied: 1,
      pending_assignments: 0,
      resources: godot(1),
    });
    store.uow.run((tx) =>
      tx.runs.put("other", { ...run(), status: "completed" }),
    );
    expect(read()).toMatchObject({
      occupied: 0,
      pending_assignments: 0,
      resources: godot(0),
    });
    // C-826#10: another project's exclusive reservation is reported as such.
    await new MachineLeases(
      store,
      await loadRunCapacityConfig({ env }),
      (() => {
        throw new Error("unused probe");
      }) as never,
    ).reserve(
      {
        kind: "human" as const,
        project_id: "other",
        member_id: "M-1",
        project_role: "owner" as const,
        via: "cli" as const,
      },
      "worker-a",
      "godot",
      now,
      "2026-01-02T00:00:00.000Z",
      () => now,
    );
    expect(read()?.reserved).toEqual(["godot"]);
    expect(read("other")?.reserved).toBeUndefined();
    expect(read("other")).toMatchObject({
      remote_binding: "disabled",
      health: null,
      capabilities: [],
    });
    // Exercise the actual transaction reader and employee-over-role profile precedence.
    const employee = {
      id: id("employee", 1),
      name: "Worker",
      title: "Coder",
      bio: "",
      avatar: null,
      role_id: "coder",
      status: "active" as const,
      created_at: now,
      updated_at: now,
    };
    store.uow.run((tx) =>
      tx.employees.put({ ...employee, launch_profile_ref: "personal" }),
    );
    expect(select([]).events.at(-1)).toMatchObject({
      type: "machine_selected",
      payload: {
        machine_id: "local",
        excluded: [
          { machine_id: "worker-a", reasons: ["harness.claude-code：未验证"] },
        ],
      },
    });
    store.uow.run((tx) =>
      tx.employees.put({ ...employee, launch_profile_ref: "unknown" }),
    );
    expect(select(["fixture-only"]).data).toMatchObject({
      deferred: true,
      reason: expect.stringContaining("启动配置未知"),
    });
    store.uow.run((tx) =>
      tx.employees.put({ ...employee, launch_profile_ref: null }),
    );
    expect(select(["fixture-only"]).data).toMatchObject({
      machine_id: "worker-a",
    });
    // Same project, machine ID and platform: account and generation each invalidate launch proof.
    for (const [generation, user] of [
      ["one", "project_b"],
      ["two", "project_b"],
    ] as const) {
      write(true, {}, generation, user);
      expect(select([]).events.at(-1)).toMatchObject({
        type: "machine_selected",
        payload: {
          machine_id: "local",
          excluded: [
            {
              machine_id: "worker-a",
              reasons: [expect.stringContaining("绑定")],
            },
          ],
        },
      });
      await refresh();
      expect(select(["fixture-only"]).data).toMatchObject({
        machine_id: "worker-a",
      });
    }
    write(true);
    await refresh();
    const setPolicy = (worktree: "none" | "write") =>
      store.uow.run((tx) => {
        tx.roles.put(project, {
          ...role("coder"),
          launch_profile_ref: "role-profile",
          worktree,
        });
      });
    setPolicy("write");
    // C-1060: a passing machine check without any evidence admits one first
    // launch; its real preparation is what records the evidence.
    const fingerprint = runtime.value.resolve(project, "worker-a").execution
      .target?.fingerprint;
    if (!fingerprint) throw new Error("Missing fixture binding");
    expect(read()).toMatchObject({
      worktree_preparation: "missing",
      first_preparation: "available",
    });
    const first = select(["fixture-only"]);
    expect(first.data).toMatchObject({ machine_id: "worker-a" });
    expect(first.events.at(-1)).toMatchObject({
      type: "machine_selected",
      payload: {
        candidates: [{ machine_id: "worker-a", first_preparation: true }],
      },
    });
    // Only one at a time: while one of this project's Assignments is placed
    // there, nothing else follows it (the other project's one never counts).
    const placed = { ...assignment(9), machine_id: "worker-a" };
    store.uow.run((tx) => tx.assignments.put(project, placed));
    expect(read()?.first_preparation).toBe("in_flight");
    store.uow.run((tx) =>
      tx.assignments.put(project, { ...placed, status: "released" }),
    );
    expect(read()?.first_preparation).toBe("available");
    // A worker-side failure on this binding keeps it out until a success.
    const outcome = (failure: string | null, target = fingerprint) =>
      store.uow.run((tx) =>
        workerPreparationOutcome(
          store,
          tx,
          project,
          "worker-a",
          target,
          { now: () => now },
          failure,
        ),
      );
    outcome("SSH connection refused", "another-binding");
    expect(read()?.first_preparation).toBe("available");
    outcome("SSH connection refused");
    expect(read()?.first_preparation).toBe("failed");
    expect(select(["fixture-only"]).data).toMatchObject({
      deferred: true,
      reason: expect.stringContaining("首发启动准备失败"),
    });
    expect(
      store.uow
        .read((tx) => tx.human_actions.list(project))
        .filter((t) => t.instructions.includes("首次启动准备失败")),
    ).toMatchObject(
      // One per binding that failed its first launch.
      ["another-binding", fingerprint].map(() => ({
        triage: "host",
        instructions: expect.stringContaining("SSH connection refused"),
      })),
    );
    outcome(null);
    expect(read()?.first_preparation).toBe("available");
    // A binding that cannot record evidence never gets a first launch.
    store.database
      .prepare(
        "INSERT INTO worktree_preparation_evidence VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(
        project,
        "worker-a",
        fingerprint,
        "other",
        "darwin",
        "arm64",
        now,
        "2026-01-01T01:00:00.000Z",
        "A-1/R-1",
      );
    expect(read()).toMatchObject({ worktree_preparation: "verified" });
    expect(read()).not.toHaveProperty("first_preparation");
    store.database.prepare("DELETE FROM worktree_preparation_evidence").run();
    const proof = {
      target_fingerprint: runtime.value.resolve(project, "worker-a").execution
        .target?.fingerprint,
      os: "darwin",
      arch: "arm64",
      evidence_ref: "fixture-acceptance",
      verified_at: now,
      expires_at: "2026-01-01T01:00:00.000Z",
    };
    const file = join(root, "worktree-preparation.yaml");
    const attest = (key: string, patch: object = {}) =>
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          bindings: { [key]: { ...proof, ...patch } },
        }),
        { mode: 0o600 },
      );
    const key = `${project}/worker-a`;
    for (const other of [`${project}/worker-b`, "other/worker-a"]) {
      attest(other);
      expect(read()?.worktree_preparation).toBe("missing");
    }
    attest(key);
    expect(select(["fixture-only"]).data).toMatchObject({
      machine_id: "worker-a",
    });
    expect(read(project, proof.expires_at)?.worktree_preparation).toBe(
      "expired",
    );
    expect(
      read(project, "2025-12-31T23:59:59.999Z")?.worktree_preparation,
    ).toBe("invalid");
    write(true, {}, "two");
    expect(read()?.worktree_preparation).toBe("invalid");
    write(true);
    for (const patch of [
      { os: "linux" },
      { arch: "x64" },
      { target_fingerprint: "wrong" },
      { evidence_ref: " " },
      { expires_at: "invalid" },
      { verified_at: "2026-02-30" },
      { enabled: false },
    ]) {
      attest(key, patch);
      expect(read()?.worktree_preparation).toBe("invalid");
    }
    attest(key);
    chmodSync(file, 0o644);
    expect(select(["fixture-only"]).data).toMatchObject({ deferred: true });
    rmSync(file);
    expect(read()?.worktree_preparation).toBe("missing");
    setPolicy("none");
    for (const platform of [{ os: "linux" }, { arch: "x64" }]) {
      write(true, platform);
      expect(read()).toMatchObject({
        remote_binding: "platform_mismatch",
        health: { available: true },
      });
      const fallback = select([]);
      expect(fallback.data).toMatchObject({ machine_id: "local" });
      expect(fallback.events.at(-1)).toMatchObject({
        type: "machine_selected",
        payload: {
          excluded: [
            {
              machine_id: "worker-a",
              reasons: [expect.stringContaining("OS 或架构与机器登记不一致")],
            },
          ],
        },
      });
      const gap = select(["fixture-only"]);
      expect(gap.data).toMatchObject({ deferred: true });
      expect(gap.events).toMatchObject([
        {
          type: "system_assignment_deferred",
          payload: {
            reason: expect.stringContaining("OS 或架构与机器登记不一致"),
          },
        },
      ]);
      expect(gap.token_requests).toEqual([]);
      expect(gap.changes).toEqual([]);
    }
    write(false);
    expect(read()).toMatchObject({
      remote_binding: "disabled",
      health: { available: true },
    });
    expect(
      read(
        project,
        new Date(
          Date.parse(now) + MACHINE_OBSERVATION_TTL_MS + 1,
        ).toISOString(),
      ),
    ).toMatchObject({
      health: { available: false },
      capabilities: [
        { key: "godot", available: false },
        { key: "harness.codex", available: false },
      ],
    });
  } finally {
    store.close();
  }
});

test("C-1025: a relay block is parsed into the pinned SSH target and validated like the worker's own", () => {
  const original = workerConfig().machines[0];
  const jump = {
    host: "relay.example-tailnet.ts.net",
    port: 22,
    user: "cardigan-relay",
    identity_file: "/private/jump-identity",
    known_hosts_file: "/private/jump-known-hosts",
    host_key_alias: "worker-a-jump",
  };
  const parse = (machines: unknown[]) =>
    parseRuntimeWorkers({ version: 1, machines }, "/private/data");
  const [worker] = parse([{ ...original, jump }]);
  expect(worker?.execution.jump).toEqual({
    host: "relay.example-tailnet.ts.net",
    port: 22,
    user: "cardigan-relay",
    identityFile: "/private/jump-identity",
    knownHostsFile: "/private/jump-known-hosts",
    hostKeyAlias: "worker-a-jump",
  });
  expect(worker?.execution.host).toBe("worker-a.invalid");
  // Without the block the target is unchanged.
  expect(parse([original])[0]?.execution).not.toHaveProperty("jump");
  // One relay can serve two machines; the same machine twice cannot.
  expect(
    parse([
      { ...original, jump },
      {
        ...original,
        id: "worker-b",
        host: "worker-b.invalid",
        jump,
        projects: [],
      },
    ]),
  ).toHaveLength(1);
  for (const bad of [
    { ...jump, extra: true },
    { ...jump, port: "22" },
    { ...jump, host: "relay%h" },
    { ...jump, identity_file: "relative" },
    { ...jump, identity_file: "/private/identity" },
    { ...jump, host_key_alias: "worker-a" },
    { ...jump, known_hosts_file: "/workers/a/known" },
  ])
    expect(() => parse([{ ...original, jump: bad }])).toThrow(
      "configuration invalid",
    );
  expect(() =>
    parse([{ ...original, id: "local", host: "localhost", jump }]),
  ).toThrow("configuration invalid");
});

test("C-1026: an MCP tunnel needs a relay and an explicit unprivileged port, one per machine", () => {
  const original = workerConfig().machines[0];
  const binding = original?.projects[0];
  if (!original || !binding) throw new Error("Missing fixture");
  const jump = {
    host: "relay.example-tailnet.ts.net",
    port: 22,
    user: "cardigan-relay",
    identity_file: "/private/jump-identity",
    known_hosts_file: "/private/jump-known-hosts",
    host_key_alias: "worker-a-jump",
  };
  const tunnelled = {
    ...binding,
    mcp_url: "https://control.example-tailnet.ts.net:18443/mcp",
    mcp_tunnel: {},
  };
  const parse = (projects: unknown[], relay: unknown = jump) =>
    parseRuntimeWorkers(
      {
        version: 1,
        machines: [
          { ...original, ...(relay ? { jump: relay } : {}), projects },
        ],
      },
      "/private/data",
    );
  // The URL keeps the control host's name; it dials its own HTTPS port.
  expect(parse([tunnelled])[0]?.execution.mcp).toEqual({
    url: "https://control.example-tailnet.ts.net:18443/mcp",
    timeoutMs: 10000,
    tunnel: { host: "control.example-tailnet.ts.net", port: 443 },
  });
  expect(
    parse([
      {
        ...tunnelled,
        mcp_tunnel: { target_host: "100.64.0.1", target_port: 8443 },
      },
    ])[0]?.execution.mcp?.tunnel,
  ).toEqual({ host: "100.64.0.1", port: 8443 });
  // Without the block nothing changes, relay or not.
  expect(parse([binding])[0]?.execution.mcp).toEqual({
    url: "https://control.example-tailnet.ts.net/mcp",
    timeoutMs: 10000,
  });
  const second = {
    ...tunnelled,
    project_id: "other",
    user: "project_b",
    gid: 2002,
    alias: "other-b",
    session: "other-b",
    root: "/workers/b",
  };
  expect(
    parse([
      second,
      {
        ...tunnelled,
        mcp_url: "https://control.example-tailnet.ts.net:18444/mcp",
      },
    ]),
  ).toHaveLength(2);
  for (const [projects, relay] of [
    [[tunnelled], false],
    [[{ ...tunnelled, mcp_url: binding.mcp_url }], jump],
    [
      [
        {
          ...tunnelled,
          mcp_url: "https://control.example-tailnet.ts.net:443/mcp",
        },
      ],
      jump,
    ],
    [
      [
        {
          ...tunnelled,
          mcp_url: "https://control.example-tailnet.ts.net:1023/mcp",
        },
      ],
      jump,
    ],
    [[tunnelled, second], jump],
    [[{ ...tunnelled, mcp_tunnel: { extra: 1 } }], jump],
    [[{ ...tunnelled, mcp_tunnel: { target_port: 0 } }], jump],
    [[{ ...tunnelled, mcp_tunnel: { target_port: "443" } }], jump],
    [[{ ...tunnelled, mcp_tunnel: { target_host: "a b" } }], jump],
    [[{ ...tunnelled, mcp_tunnel: { target_host: "%h" } }], jump],
    [[{ ...tunnelled, mcp_tunnel: true }], jump],
  ] as const)
    expect(() => parse([...projects], relay)).toThrow("configuration invalid");
});
