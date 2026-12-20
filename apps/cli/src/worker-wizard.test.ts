import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { toolNames } from "@cardigan/domain";
import {
  type CapabilityProbe,
  configureMachinePlacement,
  loadRunCapacityConfig,
  onboardWorker,
  parseWorkerOnboarding,
  RuntimeTargets,
  runtimeTargetBinding,
  WORKER_PROBES,
} from "@cardigan/host";
import {
  readMachineObservations,
  recordAcceptedBrowserPath,
  Store,
} from "@cardigan/store";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { parse, stringify } from "yaml";
import { MachineChecks } from "../../server/src/web/machine-checks.js";
import { machineHost } from "../../server/src/web/machine-host.js";
import { CLI_TOOLS, requireCliTool } from "./command-access.js";
import { main } from "./index.js";
import type { CliIo } from "./io.js";
import { runWorkerCommand } from "./worker-wizard.js";

const capabilityProbe = vi.hoisted(() => vi.fn<CapabilityProbe>());
// Onboarding fixtures contain example SSH paths; never contact those endpoints.
vi.mock("@cardigan/host", async (importOriginal) => {
  const host = await importOriginal<typeof import("@cardigan/host")>();
  return {
    ...host,
    onboardWorker: vi.fn(host.onboardWorker),
    observeRegisteredMachine: (
      ...[options, create]: Parameters<typeof host.observeRegisteredMachine>
    ) =>
      host.observeRegisteredMachine(
        { ...options, probe: capabilityProbe },
        create,
      ),
    // `machine check` reaches the observation inside the host package.
    checkRegisteredMachine: (
      ...[options, ...rest]: Parameters<typeof host.checkRegisteredMachine>
    ) =>
      host.checkRegisteredMachine(
        { ...options, probe: capabilityProbe },
        ...rest,
      ),
    refreshWorkerObservations: (
      ...args: Parameters<typeof host.refreshWorkerObservations>
    ) =>
      host.refreshWorkerObservations(args[0], args[1], args[2], args[3], {
        ...args[4],
        probe: capabilityProbe,
      }),
  };
});

let root: string, configRoot: string, io: CliIo, lines: string[];
let file: string;
const args = ["--project", "example", "--machine", "worker-a"];
beforeEach(() => {
  capabilityProbe.mockReset().mockResolvedValue({ ok: false, output: "" });
  root = mkdtempSync(join(tmpdir(), "worker-cli-"));
  configRoot = join(root, "config");
  mkdirSync(configRoot, { mode: 0o700 });
  file = join(configRoot, "worker-worker-a-example.yaml");
  lines = [];
  io = {
    cwd: root,
    platform: "linux",
    env: {
      CARDIGAN_DATA_DIR: join(root, "data"),
      CARDIGAN_CONFIG_DIR: configRoot,
    },
    signals: { on() {}, off() {} },
    stdout: (line) => lines.push(line),
    stderr: (line) => lines.push(line),
    spawnInherit: () => {
      throw new Error("unexpected spawn");
    },
    captureCommand: async () => {
      throw new Error("unexpected process");
    },
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
async function bootstrap() {
  expect(await main(["init"], io)).toBe(0);
  expect(
    await main(["project", "create", "example", "--code", "EXA"], io),
  ).toBe(0);
  const input = {
    version: 1,
    uid: 2201,
    home: "/home/cg_example",
    mcp_url: "https://control.example.ts.net/mcp",
    runtime: {
      version: 1,
      machines: [
        {
          id: "worker-a",
          os: "linux",
          arch: "x64",
          host: "worker.invalid",
          port: 22,
          identity_file: "/private/identity",
          known_hosts_file: "/private/known_hosts",
          host_key_alias: "worker-a",
          projects: [
            {
              project_id: "example",
              user: "cg_example",
              gid: 2201,
              alias: "example-a",
              session: "example-a",
              root: "/workers/example",
              path: "/usr/local/bin:/usr/bin:/bin",
              generation: "one",
              publication: {
                header_max_bytes: 65536,
                file_max_bytes: 1048576,
                batch_max_bytes: 8388608,
                timeout_ms: 30000,
              },
              python: "/usr/bin/python3",
              file_helper: "/workers/example/libexec/worker-files.py",
              git_helper: "/workers/example/libexec/worker-git.py",
            },
          ],
        },
      ],
    },
  };
  writeFileSync(file, stringify(input), { mode: 0o600 });
  lines = [];
}
function machines() {
  const store = Store.open({ dataDir: join(root, "data") });
  try {
    return store.uow.read((tx) => tx.machines.list("example"));
  } finally {
    store.close();
  }
}

test("macOS add/resume/check/status preserve offline identity and recheck capacity", async () => {
  await bootstrap();
  const guide = readFileSync(
    new URL("../../../docs/macos-worker.md", import.meta.url),
    "utf8",
  );
  const input = parse(/```yaml\n([\s\S]*?)```/u.exec(guide)?.[1] ?? "");
  writeFileSync(file, stringify(input));
  writeFileSync(
    join(configRoot, "run-capacity.yaml"),
    stringify({ machines: { "worker-a": { limit: 1, max_limit: 1 } } }),
    { mode: 0o600 },
  );
  const probe = vi.fn(async () => true);
  for (const mode of ["add", "resume", "check", "status"]) {
    probe.mockClear();
    expect(await runWorkerCommand([mode, ...args], io, probe)).toBe(0);
    expect(probe).toHaveBeenCalledTimes(
      mode === "status" ? 0 : WORKER_PROBES.length,
    );
    expect(machines().filter((machine) => machine.id === "worker-a")).toEqual([
      expect.objectContaining({
        os: "darwin",
        arch: "arm64",
        status: "offline",
      }),
    ]);
  }
  expect(lines.join("\n")).not.toContain("systemctl");
});

test("CLI and Workbench checks use only the dispatch owner's accepted browser directory", async () => {
  await bootstrap();
  const dataDir = join(root, "data"),
    store = Store.open({ dataDir });
  const directory = "/fixture/registry";
  let webPath = directory;
  const execution = { mode: "local" as const, dataDir };
  const host = machineHost(store, execution, "example", io.env, () => webPath);
  const runtimeCheck = vi
    .spyOn(RuntimeTargets.prototype, "check")
    .mockResolvedValue({
      ok: true,
      value: { machine_id: "local", blockers: [], launch_enabled: false },
    });
  // C-1066: the WebKit search never reads the browser MCP's directory.
  const browserScopes = () =>
    capabilityProbe.mock.calls.flatMap(([, , cmd]) =>
      "scopes" in cmd && cmd.kind === "chromium"
        ? [cmd.scopes.filter((s) => s.kind === "registry").map((s) => s.value)]
        : [],
    );
  try {
    writeFileSync(
      join(configRoot, "launch.yaml"),
      stringify({
        browser: { command: "/fixture/mcp", browsers_path: directory },
      }),
    );
    recordAcceptedBrowserPath(store, directory);
    expect(await runWorkerCommand(["add", ...args], io, async () => true)).toBe(
      0,
    );
    expect(browserScopes()).toEqual([[directory]]);
    for (const kind of ["machine", "worker"] as const) {
      for (webPath of [directory, "/fixture/unaccepted"]) {
        capabilityProbe.mockClear();
        if (kind === "worker")
          vi.mocked(onboardWorker).mockResolvedValueOnce(true);
        const machine = kind === "worker" ? "worker-a" : "local";
        expect(
          await host.check(
            "example",
            machine,
            kind,
            () => {},
            new AbortController().signal,
            "fixture-job",
          ),
        ).toMatchObject({ status: "passed" });
        expect(browserScopes()).toEqual([
          webPath === directory ? [directory] : [],
        ]);
      }
    }
  } finally {
    runtimeCheck.mockRestore();
    store.close();
  }
});

test("apply-config checks the applied environment without modifying or trusting a changed enrollment", async () => {
  await bootstrap();
  expect(await runWorkerCommand(["add", ...args], io, async () => true)).toBe(
    0,
  );
  const draft = join(
    configRoot,
    "worker-onboarding/worker-a/example.runtime-workers.yaml",
  );
  const enrolled = readFileSync(draft, "utf8");
  const effective = parse(enrolled);
  const binding = effective.machines[0].projects[0];
  binding.path = `/new/tool/bin:${binding.path}`;
  binding.env = { ANDROID_HOME: "/new/sdk" };
  const applied = join(configRoot, "runtime-workers.yaml");
  writeFileSync(applied, stringify(effective), { mode: 0o600 });
  const probe = vi.fn(
    async (_step: string, config: ReturnType<typeof parseWorkerOnboarding>) => {
      expect(config.worker.execution).toMatchObject({
        path: binding.path,
        env: binding.env,
      });
      return true;
    },
  );
  const machine = vi
    .spyOn(RuntimeTargets.prototype, "check")
    .mockResolvedValue({
      ok: true,
      value: { machine_id: "worker-a", blockers: [], launch_enabled: false },
    });
  try {
    expect(await runWorkerCommand(["apply-config", ...args], io, probe)).toBe(
      0,
    );
    expect(probe).toHaveBeenCalledTimes(WORKER_PROBES.length);
    expect(machine).toHaveBeenCalledTimes(1);
    expect(readFileSync(draft, "utf8")).toBe(enrolled);
    probe.mockClear();
    machine.mockClear();
    binding.user = "different";
    writeFileSync(applied, stringify(effective));
    await expect(
      runWorkerCommand(["apply-config", ...args], io, probe),
    ).rejects.toThrow();
    expect(probe).not.toHaveBeenCalled();
    expect(machine).not.toHaveBeenCalled();
  } finally {
    machine.mockRestore();
  }
});

test("Workbench confirmation and regular worker checks use the applied PATH, not the enrollment PATH", async () => {
  await bootstrap();
  expect(await runWorkerCommand(["add", ...args], io, async () => true)).toBe(
    0,
  );
  const dataDir = join(root, "data");
  const store = Store.open({ dataDir });
  const host = machineHost(
    store,
    { mode: "local", dataDir },
    "example",
    io.env,
  );
  const input = parse(readFileSync(file, "utf8"));
  const oldBinding = runtimeTargetBinding(
    parseWorkerOnboarding(input, dataDir).worker,
  ).fingerprint;
  const draft = join(
    configRoot,
    "worker-onboarding/worker-a/example.runtime-workers.yaml",
  );
  const original = readFileSync(draft, "utf8");
  const runtime = parse(original);
  const edited = runtime.machines[0].projects[0];
  edited.path = `/new/bin:${edited.path}`;
  edited.allow_remote_launch = true;
  const live = join(configRoot, "runtime-workers.yaml");
  writeFileSync(live, stringify(runtime), { mode: 0o600 });
  const webCheck = (binding?: string) =>
    host.check(
      "example",
      "worker-a",
      "worker",
      () => {},
      new AbortController().signal,
      "fixture-check",
      binding ? { binding } : undefined,
    );
  const probe = vi.fn(
    async (_step: string, config: ReturnType<typeof parseWorkerOnboarding>) =>
      config.worker.execution.path === edited.path,
  );
  const actual =
    await vi.importActual<typeof import("@cardigan/host")>("@cardigan/host");
  try {
    const registered = store.uow.read((tx) =>
      tx.machines.get("example", "worker-a"),
    );
    if (!registered) throw new Error("missing test machine");
    const fingerprint = host.bindingFingerprint?.("example", registered);
    if (!fingerprint) throw new Error("missing test binding");
    expect(fingerprint).not.toBe(oldBinding);
    expect(await webCheck(oldBinding)).toMatchObject({
      status: "failed",
      failed_steps: ["configuration"],
    });
    for (const pin of [fingerprint, undefined]) {
      vi.mocked(onboardWorker).mockImplementationOnce((opts) =>
        actual.onboardWorker({ ...opts, probe }),
      );
      expect(await webCheck(pin)).toMatchObject({ status: "passed" });
    }
    expect(await runWorkerCommand(["check", ...args], io, probe)).toBe(0);
    expect(probe).toHaveBeenCalledTimes(3 * WORKER_PROBES.length);
    expect(readFileSync(draft, "utf8")).toBe(original);
    // Even a correct live fingerprint cannot confirm a different enrollment.
    for (const change of [
      "user",
      "generation",
      "known_hosts_file",
      "removed",
    ]) {
      const changed = structuredClone(runtime);
      if (change === "removed") changed.machines = [];
      else if (change === "known_hosts_file")
        changed.machines[0][change] += ".new";
      else changed.machines[0].projects[0][change] = "other";
      writeFileSync(live, stringify(changed));
      const pin =
        host.bindingFingerprint?.("example", registered) ?? fingerprint;
      await expect(webCheck(pin)).rejects.toThrow();
    }
    expect(probe).toHaveBeenCalledTimes(3 * WORKER_PROBES.length);
  } finally {
    store.close();
  }
});

test("a changed session offers exact-digest confirmation and preserves CLI config selection", async () => {
  await bootstrap();
  const probe = vi.fn(async () => true);
  expect(await runWorkerCommand(["add", ...args], io, probe)).toBe(0);
  const input = parse(readFileSync(file, "utf8"));
  input.runtime.machines[0].projects[0].session = "short";
  writeFileSync(file, stringify(input));
  lines = [];
  expect(await main(["worker", "resume", ...args, "--config", file], io)).toBe(
    1,
  );
  const digest = /--confirm-config ([a-f0-9]{64})/u.exec(lines.join("\n"))?.[1];
  expect(digest).toBeDefined();
  expect(lines.join("\n")).toContain(`--config '${file}'`);
  probe.mockClear();
  expect(
    await runWorkerCommand(
      [
        "resume",
        ...args,
        "--config",
        file,
        "--confirm-config",
        digest as string,
      ],
      io,
      probe,
    ),
  ).toBe(0);
  expect(probe).toHaveBeenCalledTimes(WORKER_PROBES.length);
  for (const mode of ["add", "check", "status"])
    await expect(
      runWorkerCommand(
        [mode, ...args, "--confirm-config", digest as string],
        io,
        probe,
      ),
    ).rejects.toThrow("仅用于 resume");
});

test.each(["add", "resume", "check", "status"] as const)(
  "worker %s is human-only even with all Assignment capabilities",
  async (command) => {
    expect(CLI_TOOLS[`worker ${command}`]).toBeNull();
    expect(() =>
      requireCliTool(
        {
          kind: "assignment",
          project_id: "example",
          assignment_id: "A-1" as never,
          role_id: "pm",
          role_version: 1,
          allowed_tools: toolNames,
          capabilities: [],
        },
        `worker ${command}`,
      ),
    ).toThrow("仅限人类");
    for (const tokenIo of [
      { ...io, env: { ...io.env, CARDIGAN_TOKEN: "SYNTHETIC_TOKEN" } },
      { ...io, env: { ...io.env, MCP_TOKEN: "SYNTHETIC_TOKEN" } },
      { ...io, tokenFile: join(root, "missing") },
    ]) {
      expect(
        await main(["worker", command, ...args, "--dry-run"], tokenIo),
      ).not.toBe(0);
      await expect(
        runWorkerCommand([command, ...args], tokenIo),
      ).rejects.toThrow("仅限人类");
    }
    expect(readdirSync(root)).toEqual(["config"]);
    expect(lines.join("\n")).not.toContain("SYNTHETIC_TOKEN");
  },
);

test("worker check reports a failed capability refresh instead of claiming success", async () => {
  await bootstrap();
  writeFileSync(
    join(configRoot, "machine-capabilities.yaml"),
    "version: 1\ncapabilities:\n  node:\n    check: [echo, forged]\n",
    { mode: 0o600 },
  );
  await expect(
    runWorkerCommand(["add", ...args], io, async () => true),
  ).rejects.toThrow("worker_capability_check_failed");
  const store = Store.open({ dataDir: join(root, "data") });
  try {
    expect(
      readMachineObservations(store, "example", "worker-a").health,
    ).toMatchObject({ status: "failed", available: false });
    expect(lines.join("\n")).not.toContain("接入检查通过");
  } finally {
    store.close();
  }
});

test.skipIf(process.platform !== "linux")(
  "Web joins a live CLI worker by id and reports its final capability failure; the second CLI fails busy",
  async () => {
    await bootstrap();
    expect(await runWorkerCommand(["add", ...args], io, async () => true)).toBe(
      0,
    );
    writeFileSync(
      join(configRoot, "machine-capabilities.yaml"),
      "version: 1\ncapabilities:\n  node:\n    check: [echo, forged]\n",
      { mode: 0o600 },
    );
    const dataDir = join(root, "data");
    const store = Store.open({ dataDir });
    const host = machineHost(store, { mode: "local", dataDir }, "test", io.env);
    const check = vi.fn(host.check);
    const checks = new MachineChecks(
      store,
      { now: () => new Date().toISOString() },
      new AbortController().signal,
      { ...host, check },
    );
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("../test-support/held-worker-check.mjs", import.meta.url),
        ),
        ...args,
      ],
      {
        env: { ...io.env, PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 20_000,
      },
    );
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s) => {
      stderr += s;
    });
    child.stdout.resume();
    const latest = () => checks.latest("worker-a", "example", "worker");
    try {
      await vi.waitFor(
        () =>
          expect(latest()).toMatchObject({ status: "running", step: "ssh" }),
        { timeout: 10_000 },
      );
      const actual = latest();
      const joined = checks.start(
        "example",
        "worker-a",
        "machine",
        () => "fixture-human",
      );
      expect(joined).toEqual(actual);
      expect(host.workerRecord("example", "worker-a")).toMatchObject({
        status: "checking",
      });
      const secondProbe = vi.fn(async () => true);
      await expect(
        runWorkerCommand(["check", ...args], io, secondProbe),
      ).rejects.toThrow("worker_busy");
      expect(secondProbe).not.toHaveBeenCalled();
      child.stdin.end("release\n");
      expect(await closed).toEqual([1, null]);
      expect(stderr).toContain("worker_capability_check_failed");
      await checks.settled();
      expect(check).not.toHaveBeenCalled();
      const final = checks.read("worker-a", joined.id);
      expect(final).toMatchObject({
        kind: "worker",
        status: "failed",
        failed_steps: ["capabilities"],
      });
      expect(latest()).toEqual(final);
      expect(host.workerRecord("example", "worker-a")).toEqual({
        status: "failed",
        checked_at: final?.checked_at,
        failed_steps: ["capabilities"],
      });
      expect(
        store.uow.read((tx) => tx.global_events.listAfter(0)),
      ).toContainEqual(
        expect.objectContaining({
          type: "machine_check_joined",
          payload: expect.objectContaining({ check_id: joined.id }),
        }),
      );
    } finally {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      store.close();
    }
  },
  30_000,
);

test("dry-run has no filesystem, database or process side effects even with nonexistent configuration", async () => {
  const probe = vi.fn(async () => true);
  expect(
    await runWorkerCommand(
      [
        "add",
        ...args,
        "--host",
        "worker.invalid",
        "--config",
        join(root, "missing"),
        "--dry-run",
      ],
      io,
      probe,
    ),
  ).toBe(0);
  expect(probe).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual(["config"]);
  expect(readdirSync(configRoot)).toEqual([]);
  expect(lines.join("\n")).toContain("dry-run");
});

test("actual CLI registers offline once, creates draft, and repeats without changing identity or state", async () => {
  await bootstrap();
  const probe = vi.fn(async () => true);
  expect(
    await runWorkerCommand(
      ["add", ...args, "--host", "worker.invalid"],
      io,
      probe,
    ),
  ).toBe(0);
  const first = machines();
  expect(first.filter((m) => m.id === "worker-a")).toMatchObject([
    { status: "offline", arch: "x64", os: "linux" },
  ]);
  expect(await runWorkerCommand(["resume", ...args], io, probe)).toBe(0);
  expect(machines()).toEqual(first);
  expect(probe).toHaveBeenCalledTimes(WORKER_PROBES.length * 2);
  expect(existsSync(join(configRoot, "runtime-workers.yaml"))).toBe(false);
  expect(await main(["worker", "status", ...args], io)).toBe(0);
  const output = lines.join("\n");
  expect(output).toContain("recorded_at");
  for (const value of [
    "worker.invalid",
    "/private/identity",
    "cg_example",
    "control.example.ts.net",
    "identity_file:",
  ])
    expect(output).not.toContain(value);
});

test("existing draining machine and descriptive label are preserved", async () => {
  await bootstrap();
  expect(
    await main(
      [
        "machine",
        "register",
        "worker-a",
        "--project",
        "example",
        "--label",
        "Worker A",
        "--os",
        "linux",
        "--arch",
        "x64",
        "--status",
        "draining",
      ],
      io,
    ),
  ).toBe(0);
  const first = machines();
  expect(await runWorkerCommand(["add", ...args], io, async () => true)).toBe(
    0,
  );
  expect(machines()).toEqual(first);
});

test("check cannot register an absent machine, and physical metadata conflicts block before SSH", async () => {
  await bootstrap();
  const probe = vi.fn(async () => true);
  expect(await runWorkerCommand(["check", ...args], io, probe)).toBe(1);
  expect(machines().some((m) => m.id === "worker-a")).toBe(false);
  expect(
    await main(
      [
        "machine",
        "register",
        "worker-a",
        "--project",
        "example",
        "--label",
        "Worker A",
        "--os",
        "linux",
        "--arch",
        "arm64",
      ],
      io,
    ),
  ).toBe(0);
  expect(await runWorkerCommand(["add", ...args], io, probe)).toBe(1);
  expect(probe).not.toHaveBeenCalled();
});

test("invalid config and host override fail closed without exposing content", async () => {
  await bootstrap();
  const probe = vi.fn(async () => true);
  await expect(
    runWorkerCommand(
      ["add", ...args, "--host", "different.invalid"],
      io,
      probe,
    ),
  ).rejects.toThrow("worker_identity_conflict");
  writeFileSync(
    file,
    `${readFileSync(file, "utf8")}\ntoken: SYNTHETIC_SECRET\n`,
  );
  expect(await main(["worker", "add", ...args], io)).toBe(1);
  expect(lines.join("\n")).not.toContain("SYNTHETIC_SECRET");
  expect(probe).not.toHaveBeenCalled();
  expect(machines().some((m) => m.id === "worker-a")).toBe(false);
});

test.each(["wizard", "capability"] as const)(
  "registry change during %s probes cannot certify a different platform",
  async (phase) => {
    await bootstrap();
    const project = "example",
      machine = "worker-a",
      dataDir = join(root, "data");
    const version = { ok: true, output: "codex-cli 1.2.3" };
    capabilityProbe.mockImplementation(async (_e, _os, command) =>
      !("scopes" in command) && command[0] === "codex"
        ? version
        : { ok: false, output: "" },
    );
    expect(await runWorkerCommand(["add", ...args], io, async () => true)).toBe(
      0,
    );
    const input = parse(readFileSync(file, "utf8"));
    input.runtime.machines[0].projects[0].allow_remote_launch = true;
    const enable = () =>
      writeFileSync(
        join(configRoot, "runtime-workers.yaml"),
        stringify(parseWorkerOnboarding(input, dataDir).runtime),
        { mode: 0o600 },
      );
    enable();
    const store = Store.open({ dataDir });
    try {
      configureMachinePlacement(
        store,
        dataDir,
        io.env,
        await loadRunCapacityConfig({ env: io.env }),
        () => undefined,
      );
      const placement = () =>
        store.uow.run((tx) =>
          tx
            .read_machine_placement?.(project, new Date().toISOString())
            .machines.get(machine),
        );
      expect(placement()).toMatchObject({
        remote_binding: "allowed",
        observation_target_matches: true,
        capabilities: [{ key: "harness.codex", version: "1.2.3" }],
      });
      const changeRegistry = async () => {
        expect(
          await main(
            [
              "machine",
              "update",
              machine,
              "--project",
              project,
              "--arch",
              "arm64",
            ],
            io,
          ),
        ).toBe(0);
      };
      capabilityProbe
        .mockClear()
        .mockImplementation(async (_e, _os, command) => {
          if ("scopes" in command || command[0] !== "codex")
            return { ok: false, output: "" };
          if (phase === "capability") await changeRegistry();
          return version; // Result from the x64 worker, even when the registry now says arm64.
        });
      await expect(
        runWorkerCommand(["check", ...args], io, async (step) => {
          if (phase === "wizard" && step === "mcp") await changeRegistry();
          return true;
        }),
      ).rejects.toThrow(
        phase === "wizard"
          ? "worker_identity_conflict"
          : "worker_capability_check_failed",
      );
      if (phase === "wizard") expect(capabilityProbe).not.toHaveBeenCalled();
      input.runtime.machines[0].arch = "arm64";
      enable();
      expect(placement()).toMatchObject({
        remote_binding: "allowed",
        observation_target_matches: false,
      });
    } finally {
      store.close();
    }
  },
);

test("apply-config dry-run describes drain and both checks without opening the registry", async () => {
  expect(
    await runWorkerCommand(["apply-config", ...args, "--dry-run"], io),
  ).toBe(0);
  expect(lines.join(" ")).toMatch(/排空.*worker.*机器/u);
  await expect(
    runWorkerCommand(["apply-config", ...args], {
      ...io,
      env: { ...io.env, MCP_TOKEN: "fixture" },
    }),
  ).rejects.toThrow(/人类/u);
});

// C-1059: a machine that already serves another project.
async function pairedFixture() {
  expect(await main(["init"], io)).toBe(0);
  expect(
    await main(["project", "create", "kestrel", "--code", "KES"], io),
  ).toBe(0);
  const blob = Buffer.concat([
    Buffer.from("\0\0\0\x0bssh-ed25519\0\0\0\x20", "latin1"),
    Buffer.alloc(32, 5),
  ]).toString("base64");
  writeFileSync(join(configRoot, "worker-key.pub"), `ssh-ed25519 ${blob}\n`, {
    mode: 0o600,
  });
  const runtime = {
    version: 1,
    machines: [
      {
        id: "worker-a",
        os: "linux",
        arch: "x64",
        host: "worker.invalid",
        port: 22,
        identity_file: join(configRoot, "worker-key"),
        known_hosts_file: join(configRoot, "worker-known-hosts"),
        host_key_alias: "worker-a",
        projects: [
          {
            project_id: "sensen",
            user: "cg_sensen",
            gid: 2201,
            alias: "sensen-a",
            session: "cg",
            root: "/srv/cardigan-workers/sensen",
            path: "/home/cg_sensen/.local/bin:/usr/local/bin:/usr/bin:/bin",
            generation: "one",
            allow_remote_launch: true,
            mcp_url: "https://control.example.ts.net/mcp",
            publication: {
              header_max_bytes: 65536,
              file_max_bytes: 1048576,
              batch_max_bytes: 8388608,
              timeout_ms: 30000,
            },
            python: "/usr/bin/python3",
            file_helper: "/srv/cardigan-workers/sensen/libexec/worker-files.py",
            git_helper: "/srv/cardigan-workers/sensen/libexec/worker-git.py",
          },
        ],
      },
    ],
  };
  const text = `# keep\n${stringify(runtime)}`;
  writeFileSync(join(configRoot, "runtime-workers.yaml"), text, {
    mode: 0o600,
  });
  lines = [];
  return text;
}
const kestrel = ["--project", "kestrel", "--machine", "worker-a"];
function clock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}
const queryIds = vi.fn(async () => ({
  ids: [2201, 2202],
  names: ["cg_sensen"],
  accounts: { cg_sensen: 2201 },
}));

test("C-1059: add on a paired machine derives the draft, prints one setup line, waits and appends only the new binding", async () => {
  const original = await pairedFixture();
  let round = 0;
  const probe = vi.fn(async (step: string) => {
    if (step === "ssh") round++;
    // The account appears once the operator has run the setup line.
    return !(step === "account" && round === 1);
  });
  const machine = vi
    .spyOn(RuntimeTargets.prototype, "check")
    .mockResolvedValue({
      ok: true,
      value: { machine_id: "worker-a", blockers: [], launch_enabled: false },
    });
  try {
    expect(
      await runWorkerCommand(
        ["add", ...kestrel, "--admin", "admin"],
        io,
        probe,
        {
          queryIds,
          ...clock(),
        },
      ),
    ).toBe(0);
    expect(machine).toHaveBeenCalledTimes(1);
  } finally {
    machine.mockRestore();
  }
  const output = lines.join("\n");
  expect(output).toContain(
    "已照同机项目 sensen 生成接入配置 worker-worker-a-kestrel.yaml：账号 cg_kestrel，UID/GID 2203",
  );
  expect(output).toContain("account: blocked");
  expect(output).toContain("在控制主机执行上面那一行设备命令");
  expect(output).toMatch(
    /^scp .* 'admin@worker\.invalid:cardigan-setup-kestrel\.py' && ssh -t .* sudo '\/usr\/bin\/python3' -IB 'cardigan-setup-kestrel\.py'$/mu,
  );
  expect(output).toContain("已追加到 runtime-workers.yaml");
  expect(queryIds).toHaveBeenCalledTimes(1);
  const draft = parseWorkerOnboarding(
    parse(
      readFileSync(join(configRoot, "worker-worker-a-kestrel.yaml"), "utf8"),
    ),
    join(root, "data"),
  );
  expect(draft.uid).toBe(2203);
  const after = readFileSync(join(configRoot, "runtime-workers.yaml"), "utf8");
  expect(after.startsWith("# keep\n")).toBe(true);
  const live = parse(after);
  expect(live.machines[0].projects[0]).toEqual(
    parse(original).machines[0].projects[0],
  );
  expect(live.machines[0].projects[1]).toMatchObject({
    project_id: "kestrel",
    user: "cg_kestrel",
    gid: 2203,
  });
  expect(live.machines[0].projects[1].allow_remote_launch).toBeUndefined();

  // Again: nothing new is derived or written.
  lines = [];
  queryIds.mockClear();
  const again = vi.spyOn(RuntimeTargets.prototype, "check").mockResolvedValue({
    ok: true,
    value: { machine_id: "worker-a", blockers: [], launch_enabled: false },
  });
  try {
    expect(
      await runWorkerCommand(["add", ...kestrel], io, async () => true, {
        queryIds,
        ...clock(),
      }),
    ).toBe(0);
  } finally {
    again.mockRestore();
  }
  expect(queryIds).not.toHaveBeenCalled();
  expect(lines.join("\n")).toContain("runtime-workers.yaml 已有同样的条目");
  expect(readFileSync(join(configRoot, "runtime-workers.yaml"), "utf8")).toBe(
    after,
  );
});

test("C-1059: a paired add that never passes gives up after --wait without touching runtime-workers.yaml", async () => {
  const original = await pairedFixture();
  const probe = vi.fn(async (step: string) => step !== "directories");
  const c = clock();
  const sleep = vi.fn(c.sleep);
  expect(
    await runWorkerCommand(["add", ...kestrel, "--wait", "1"], io, probe, {
      queryIds,
      now: c.now,
      sleep,
    }),
  ).toBe(1);
  // One minute at 15 seconds per round.
  expect(sleep).toHaveBeenCalledTimes(4);
  const output = lines.join("\n");
  expect(output).toContain("<管理员>@worker.invalid");
  // Repeated rounds print each line once.
  expect(output.match(/directories: blocked/gu)).toHaveLength(1);
  expect(readFileSync(join(configRoot, "runtime-workers.yaml"), "utf8")).toBe(
    original,
  );
  await expect(
    runWorkerCommand(["check", ...kestrel, "--wait", "1"], io, probe),
  ).rejects.toThrow();
  await expect(
    runWorkerCommand(["add", ...kestrel, "--wait", "x"], io, probe),
  ).rejects.toThrow();
});

// C-1061: the project's launch profiles decide which harnesses must run.
async function harnessFixture() {
  await pairedFixture();
  writeFileSync(
    join(configRoot, "launch.yaml"),
    stringify({
      profiles: {
        "c1061-codex": { harness: "codex" },
        "c1061-claude": { harness: "claude-code" },
        // Nobody in kestrel launches with pi.
        "c1061-pi": { harness: "pi" },
      },
    }),
    { mode: 0o600 },
  );
  const store = Store.open({ dataDir: join(root, "data") });
  try {
    store.uow.run((tx) => {
      for (const [role_id, kind, ref] of [
        ["builder", "produce", "c1061-codex"],
        ["checker", "verify", "c1061-claude"],
      ] as const)
        tx.roles.put("kestrel", {
          role_id,
          version: 1,
          role_version: 1,
          display_name: role_id,
          kind,
          core_prompt: "Fixture",
          harness: "codex",
          launch_profile_ref: ref,
          allowed_tools: ["whoami"],
          capabilities: [],
          abilities: [],
          worktree: "write",
          required_machine_tags: [],
        });
    });
  } finally {
    store.close();
  }
}
function harnessProbe(installed: Set<string>) {
  capabilityProbe.mockImplementation(async (_execution, _os, command) => {
    const binary = Array.isArray(command) ? command[0] : undefined;
    return binary && installed.has(binary)
      ? { ok: true, output: `${binary} 1.2.3\n` }
      : { ok: false, output: "" };
  });
}

test("C-1061: worker add and check fail on a harness the project's launch profiles use, naming it and the fix", async () => {
  await harnessFixture();
  const before = readFileSync(join(configRoot, "runtime-workers.yaml"), "utf8");
  const installed = new Set(["codex"]);
  harnessProbe(installed);
  expect(
    await runWorkerCommand(
      ["add", ...kestrel, "--wait", "0"],
      io,
      async () => true,
      {
        queryIds,
        ...clock(),
      },
    ),
  ).toBe(1);
  let output = lines.join("\n");
  expect(output).toContain("harnesses: blocked (worker_harness_missing)");
  expect(output).toContain(
    "缺 claude-code（命令 claude）：启动配置 c1061-claude（角色 checker）要用它，worker 账号 cg_kestrel 上 claude --version 没有读到版本。",
  );
  expect(output).toMatch(
    /修复：在 worker 上把 claude 装进该账号 PATH（\/home\/cg_kestrel\/\.local\/bin:[^）]*）里的目录/u,
  );
  expect(output).toContain(
    "重跑 cardigan worker add --project kestrel --machine worker-a",
  );
  // Codex is there and pi is not used: neither is reported.
  expect(output).not.toMatch(/缺 (codex|pi)/u);
  // The setup line can carry the sibling's harness link; nothing is appended.
  expect(output).toContain("设备命令");
  expect(readFileSync(join(configRoot, "runtime-workers.yaml"), "utf8")).toBe(
    before,
  );

  // With claude available the same add passes and appends the binding.
  installed.add("claude");
  lines = [];
  const machine = vi
    .spyOn(RuntimeTargets.prototype, "check")
    .mockResolvedValue({
      ok: true,
      value: { machine_id: "worker-a", blockers: [], launch_enabled: false },
    });
  try {
    expect(
      await runWorkerCommand(["add", ...kestrel], io, async () => true, {
        queryIds,
        ...clock(),
      }),
    ).toBe(0);
    expect(lines.join("\n")).not.toContain("harnesses:");
    expect(lines.join("\n")).toContain("已追加到 runtime-workers.yaml");

    // Gone again: worker check and machine check both fail and say so.
    installed.delete("claude");
    lines = [];
    expect(
      await runWorkerCommand(["check", ...kestrel], io, async () => true),
    ).toBe(1);
    output = lines.join("\n");
    expect(output).toContain("harnesses: blocked (worker_harness_missing)");
    expect(output).toContain(
      "重跑 cardigan worker check --project kestrel --machine worker-a",
    );
    lines = [];
    expect(
      await main(["machine", "check", "worker-a", "--project", "kestrel"], io),
    ).toBe(1);
    output = lines.join("\n");
    expect(output).toContain("机器检查未通过：缺本项目启动配置要用的 harness");
    expect(output).toContain(
      "缺 claude-code（命令 claude）：启动配置 c1061-claude（角色 checker）要用它，worker 账号 cg_kestrel 上",
    );
    expect(output).toContain(
      "重跑 cardigan machine check worker-a --project kestrel",
    );

    // An unused harness missing (pi) never fails either check.
    installed.add("claude");
    lines = [];
    expect(
      await runWorkerCommand(["check", ...kestrel], io, async () => true),
    ).toBe(0);
    expect(
      await main(["machine", "check", "worker-a", "--project", "kestrel"], io),
    ).toBe(0);
    expect(lines.join("\n")).not.toMatch(/harnesses:|缺 /u);
  } finally {
    machine.mockRestore();
  }
});

test("C-1061: an unreadable launch.yaml is noted, not treated as a missing harness", async () => {
  await harnessFixture();
  writeFileSync(join(configRoot, "launch.yaml"), "profiles: [", {
    mode: 0o600,
  });
  harnessProbe(new Set());
  const machine = vi
    .spyOn(RuntimeTargets.prototype, "check")
    .mockResolvedValue({
      ok: true,
      value: { machine_id: "worker-a", blockers: [], launch_enabled: false },
    });
  try {
    expect(
      await runWorkerCommand(["add", ...kestrel], io, async () => true, {
        queryIds,
        ...clock(),
      }),
    ).toBe(0);
  } finally {
    machine.mockRestore();
  }
  expect(lines.join("\n")).toContain(
    "harnesses: skipped (launch_config_unreadable)",
  );
});
