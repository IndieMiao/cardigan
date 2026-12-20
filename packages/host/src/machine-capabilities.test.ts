import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import * as herdr from "@cardigan/runtime-herdr";
import {
  readMachineObservations,
  recordAcceptedBrowserPath,
  Store,
} from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import {
  ANDROID_DEVICE_INIT_SCRIPT,
  ANDROID_DEVICE_PROBE_COMMAND,
  ANDROID_DEVICE_USB_SCRIPT,
  androidDeviceProvider,
} from "./android-device-provider.js";
import { chromiumSearch } from "./chromium-search.js";
import { deviceList } from "./device-list.js";
import { DeviceRegistry } from "./device-registry.js";
import { refreshMachineObservations } from "./machine-capabilities.js";
import {
  BUILTIN_MACHINE_CAPABILITIES,
  loadMachineCapabilityCatalog,
  parseCapabilityVersion,
  parseMachineCapabilityCatalog,
  suggestedForGpu,
} from "./machine-capability-catalog.js";
import {
  CAPABILITY_PROBE_SCRIPT,
  type CapabilityCommand,
  probeMachineCapability,
} from "./machine-capability-probe.js";
import { webkitSearch } from "./webkit-search.js";

const roots: string[] = [];
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "machine-capabilities-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test("catalog includes OS-specific probes and normalizes versions without retaining banners", () => {
  expect(BUILTIN_MACHINE_CAPABILITIES.map((c) => c.key)).toEqual([
    "harness.claude-code",
    "harness.codex",
    "harness.pi",
    "blender",
    "godot",
    "gpu.nvidia",
    "gpu.apple",
    "android.sdk",
    "android.emulator",
    "xcode",
    "ios.simulator",
    "docker",
    "node",
    "python",
    "browser.chromium",
    "browser.webkit",
  ]);
  expect(
    BUILTIN_MACHINE_CAPABILITIES.find((c) => c.key === "xcode")?.os,
  ).toEqual(["darwin"]);
  expect(
    BUILTIN_MACHINE_CAPABILITIES.find((c) => c.key === "gpu.nvidia")?.os,
  ).toEqual(["linux"]);
  for (const [output, version] of [
    ["v24.11.0", "24.11.0"],
    ["4.5.1.stable.official", "4.5.1"],
    ["Xcode 16.2\nBuild version fixture", "16.2"],
    ["logged in fixture-secret", null],
  ])
    expect(parseCapabilityVersion(output)).toBe(version);
});

test("private custom catalog cannot replace builtins or load unsafe files", () => {
  const root = temp(),
    env = { CARDIGAN_CONFIG_DIR: root },
    file = join(root, "machine-capabilities.yaml");
  expect(loadMachineCapabilityCatalog(env)).toEqual(
    BUILTIN_MACHINE_CAPABILITIES,
  );
  writeFileSync(
    file,
    "version: 1\ncapabilities:\n  lark-cli:\n    check: [lark-cli, auth, status]\n    version: [lark-cli, --version]\n",
    { mode: 0o600 },
  );
  expect(loadMachineCapabilityCatalog(env).at(-1)?.key).toBe("lark-cli");
  chmodSync(file, 0o644);
  expect(() => loadMachineCapabilityCatalog(env)).toThrow(
    "configuration invalid",
  );
  rmSync(file);
  symlinkSync("elsewhere", file);
  expect(() => loadMachineCapabilityCatalog(env)).toThrow(
    "configuration invalid",
  );
  for (const custom of [
    { node: { check: ["echo", "24.0"] } },
    { bad: { check: "shell command" } },
    { bad: { check: ["tool"], os: ["windows"] } },
    // C-813: device keys only come from the device listing.
    { "android.device": { check: ["true"] } },
    { "android.device.model.x": { check: ["true"] } },
    // C-815: alternatives are rolled up from their options.
    { "android.any": { check: ["true"] } },
  ])
    expect(() =>
      parseMachineCapabilityCatalog({ version: 1, capabilities: custom }),
    ).toThrow();
});

test.each([
  ["linux", "chromium-8/chrome-linux64/chrome"],
  ["linux", "chromium_headless_shell-8/chrome-linux/headless_shell"],
  ["darwin", "chromium-8/chrome-mac/Chromium.app/Contents/MacOS/Chromium"],
  [
    "darwin",
    "chromium-8/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  ],
])(
  "%s Chromium probe prefers the literal configured registry (%s) over the Run PATH",
  (os, layout) => {
    const home = temp(),
      path = join(home, "bin"),
      registry = join(home, "registry $(false) [abc] '");
    const install = (file: string, version: string, code = 0) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `#!/bin/sh\n[ "$1" = --version ] || exit 1\necho 'Chromium ${version}'\nexit ${code}\n`,
        { mode: 0o700 },
      );
    };
    install(join(path, "chromium"), "2.0");
    const browser = join(registry, layout);
    install(browser, "152.1.2.3");
    const entry = parseMachineCapabilityCatalog(undefined, registry, os).find(
      (c) => c.key === "browser.chromium",
    );
    if (!entry) throw new Error("Missing browser probe");
    // Exercise the real worker protocol with a synthetic OS layout. PATH is isolated;
    // the wrapper still verifies the actual OS and restores the actual worker account.
    const python = execFileSync(
      "python3",
      ["-c", "import sys; print(sys.executable)"],
      { encoding: "utf8" },
    ).trim();
    const plan = entry.check;
    if (!("scopes" in plan)) throw new Error("Missing search plan");
    const run = () => {
      const output = execFileSync(
        python,
        [
          "-I",
          "-B",
          "-c",
          CAPABILITY_PROBE_SCRIPT,
          JSON.stringify({
            os: process.platform,
            argv: {
              ...plan,
              scopes: plan.scopes.map((s) =>
                s.kind === "cache"
                  ? { ...s, kind: "registry", value: join(home, s.value) }
                  : s,
              ),
            },
            timeout_ms: 1000,
          }),
        ],
        { env: { PATH: path }, encoding: "utf8" },
      );
      const result = JSON.parse(output);
      return result.ok ? entry.parseVersion(result.output) : null;
    };
    expect(run()).toBe("152.1.2.3");
    install(browser, "99.9", 1);
    expect(run()).toBe("2.0"); // Ignore the failed binary's banner.
    install(browser, "unknown"); // A successful exit without a version must not mask PATH.
    expect(run()).toBe("2.0");
    chmodSync(browser, 0o600);
    expect(run()).toBe("2.0");
    if (os === "linux") {
      rmSync(join(path, "chromium"));
      expect(run()).toBeNull();
      install(join(home, ".cache/ms-playwright", layout), "3.0");
      expect(run()).toBe("3.0");
    }
  },
);

test("C-933: Linux keeps the C-519 browser search order and layouts", () => {
  expect(chromiumSearch("linux", "/srv/browsers")).toEqual({
    kind: "chromium",
    patterns: [
      "chromium-*/chrome-linux*/chrome",
      "chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell",
      "chromium_headless_shell-*/chrome-linux*/headless_shell",
    ],
    scopes: [
      {
        kind: "registry",
        value: "/srv/browsers",
        label: "launch.yaml:browser.browsers_path",
      },
      { kind: "path", value: "chromium", label: "PATH:chromium" },
      {
        kind: "path",
        value: "chromium-browser",
        label: "PATH:chromium-browser",
      },
      { kind: "path", value: "google-chrome", label: "PATH:google-chrome" },
      {
        kind: "cache",
        value: ".cache/ms-playwright",
        label: "$HOME/.cache/ms-playwright",
      },
    ],
  });
  expect(chromiumSearch("linux").scopes.map((s) => s.label)).toEqual([
    "PATH:chromium",
    "PATH:chromium-browser",
    "PATH:google-chrome",
    "$HOME/.cache/ms-playwright",
  ]);
});

test("C-933: macOS looks for Playwright's browsers before PATH and reads the system Chrome's version from its Info.plist without starting it", () => {
  expect(
    chromiumSearch("darwin", "/srv/browsers").scopes.map((s) => s.label),
  ).toEqual([
    "launch.yaml:browser.browsers_path",
    "$HOME/Library/Caches/ms-playwright",
    "PATH:chromium",
    "PATH:chromium-browser",
    "PATH:google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ]);
  const home = temp(),
    path = join(home, "bin"),
    started = join(home, "started");
  const install = (file: string, version: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `#!/bin/sh\necho run >> '${started}'\necho 'Chromium ${version}'\n`,
      { mode: 0o700 },
    );
  };
  // The system Chrome stand-in records any start.
  const app = join(home, "Applications", "Google Chrome.app");
  const plist = (exe: string, version: string) =>
    writeFileSync(
      join(app, "Contents", "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleExecutable</key><string>${exe}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>\n`,
    );
  install(join(app, "Contents", "MacOS", "Google Chrome"), "1.0");
  plist("Google Chrome", "143.0.7499.40");
  install(join(path, "google-chrome"), "2.0");
  const shell = join(
    home,
    "Library/Caches/ms-playwright",
    "chromium_headless_shell-1200/chrome-headless-shell-mac-arm64/chrome-headless-shell",
  );
  install(shell, "152.0.1.2");
  const entry = parseMachineCapabilityCatalog(
    undefined,
    undefined,
    "darwin",
  ).find((c) => c.key === "browser.chromium");
  if (!entry || !("scopes" in entry.check))
    throw new Error("Missing browser probe");
  const plan = entry.check;
  const python = execFileSync(
    "python3",
    ["-c", "import sys; print(sys.executable)"],
    { encoding: "utf8" },
  ).trim();
  const run = () => {
    const result = JSON.parse(
      execFileSync(
        python,
        [
          "-I",
          "-B",
          "-c",
          CAPABILITY_PROBE_SCRIPT,
          JSON.stringify({
            os: process.platform,
            argv: {
              ...plan,
              scopes: plan.scopes.map((s) =>
                s.kind === "cache"
                  ? { ...s, kind: "registry", value: join(home, s.value) }
                  : s.kind === "app"
                    ? { ...s, value: app }
                    : s,
              ),
            },
            timeout_ms: 1000,
          }),
        ],
        { env: { PATH: path }, encoding: "utf8" },
      ),
    );
    return result.ok ? entry.parseVersion(result.output) : null;
  };
  const starts = () =>
    existsSync(started)
      ? readFileSync(started, "utf8").split("\n").length - 1
      : 0;
  // Playwright's browser wins over PATH and the system Chrome.
  expect(run()).toBe("152.0.1.2");
  rmSync(shell);
  expect(run()).toBe("2.0");
  expect(starts()).toBe(2);
  // Only the system Chrome is left: its Info.plist answers, it never starts.
  rmSync(join(path, "google-chrome"));
  expect(run()).toBe("143.0.7499.40");
  expect(starts()).toBe(2);
  // A bundle whose named executable is missing or not executable, or whose
  // Info.plist is malformed or names a path, does not count.
  chmodSync(join(app, "Contents", "MacOS", "Google Chrome"), 0o600);
  expect(run()).toBeNull();
  chmodSync(join(app, "Contents", "MacOS", "Google Chrome"), 0o700);
  plist("../../MacOS/Google Chrome", "143.0.7499.40");
  expect(run()).toBeNull();
  writeFileSync(join(app, "Contents", "Info.plist"), "<plist><dict>");
  expect(run()).toBeNull();
  expect(starts()).toBe(2);
});

test.each(["linux", "darwin"])(
  "refresh probes %s as the configured project worker, persists only safe proof, and revokes failures",
  async (os) => {
    const store = Store.open({ dataDir: temp() });
    try {
      store.createProject({ id: "a" });
      const machine = () => {
        const registered = store.uow.read((tx) =>
          tx.machines.get("a", "local"),
        );
        if (!registered) throw new Error("Missing fixture machine");
        return registered;
      };
      const initial = machine();
      store.uow.run((tx) => tx.machines.put("a", { ...initial, os }));
      const execution: ExecutionConfig = {
        mode: "agent-ssh",
        dataDir: "/fixture/controller",
        agentRoot: "/fixture/worker",
        machine: "project-a",
        user: "worker-a",
        identityFile: "/fixture/id",
        knownHostsFile: "/fixture/known",
      };
      const probe = vi.fn(
        async (
          _execution: ExecutionConfig,
          _os: string,
          _command: CapabilityCommand,
          _signal?: AbortSignal,
        ) => ({
          ok: true,
          output: "Fixture 4.7.1\ncredential-never-persisted",
        }),
      );
      const options = {
        store,
        project: "a",
        machine: "local",
        target: () => ({
          execution,
          machine: machine(),
        }),
        check: async () => ({ blockers: [], launch_enabled: true }),
        catalog: () =>
          parseMachineCapabilityCatalog({
            version: 1,
            capabilities: {
              "lark-cli": {
                check: ["lark-cli", "auth", "status"],
                version: ["lark-cli", "--version"],
              },
            },
          }),
        now: () => "2026-11-18T00:00:00.000Z",
        probe,
      };
      const first = await refreshMachineObservations(options);
      expect(first.health?.available).toBe(true);
      for (const [harness, binary] of [
        ["claude-code", "claude"],
        ["codex", "codex"],
        ["pi", "pi"],
      ]) {
        expect(probe).toHaveBeenCalledWith(
          execution,
          os,
          [binary, "--version"],
          undefined,
        );
        expect(first.capabilities).toContainEqual(
          expect.objectContaining({
            key: `harness.${harness}`,
            version: "4.7.1",
            available: true,
          }),
        );
      }
      expect(
        first.capabilities.find((c) => c.key === "lark-cli")?.version,
      ).toBe("4.7.1");
      expect(first.capabilities.some((c) => c.key === "xcode")).toBe(
        os === "darwin",
      );
      expect(first.capabilities.some((c) => c.key === "gpu.nvidia")).toBe(
        os === "linux",
      );
      expect(probe.mock.calls.every((call) => call[0] === execution)).toBe(
        true,
      );
      expect(
        JSON.stringify(
          store.database.prepare("SELECT * FROM machine_capabilities").all(),
        ),
      ).not.toContain("credential-never-persisted");
      probe.mockClear();
      const unhealthy = await refreshMachineObservations({
        ...options,
        check: async () => ({
          blockers: ["worker_account"],
          launch_enabled: false,
        }),
      });
      expect(unhealthy.capabilities).toEqual([]);
      expect(unhealthy.health?.blockers).toEqual(["worker_account"]);
      expect(probe).not.toHaveBeenCalled();
      probe.mockResolvedValue({ ok: false, output: "private-error" });
      expect((await refreshMachineObservations(options)).capabilities).toEqual(
        [],
      );
      expect(
        (
          await refreshMachineObservations({
            ...options,
            target: () => {
              throw new Error("private-path");
            },
          })
        ).health,
      ).toMatchObject({
        status: "failed",
        blockers: ["machine_observation_failed"],
      });
    } finally {
      store.close();
    }
  },
);

test("local probe uses its account HOME and never forwards controller credentials", async () => {
  vi.stubEnv("MCP_TOKEN", "fixture-token");
  vi.stubEnv("CARDIGAN_TOKEN", "fixture-token");
  const execution = { mode: "local" as const, dataDir: temp() };
  const result = await probeMachineCapability(execution, process.platform, [
    "python3",
    "-c",
    "import os,pwd; print(os.environ['HOME'] == pwd.getpwuid(os.getuid()).pw_dir); print('MCP_TOKEN' in os.environ or 'CARDIGAN_TOKEN' in os.environ)",
  ]);
  expect(result).toEqual({ ok: true, output: "True\nFalse\n" });
  expect(
    await probeMachineCapability(execution, process.platform, [
      "python3",
      "-c",
      "print('x'*20000)",
    ]),
  ).toEqual({ ok: false, output: "" });
  expect(
    await probeMachineCapability(execution, "unsupported", [
      "python3",
      "--version",
    ]),
  ).toEqual({ ok: false, output: "" });
});

test("only the bound worker variables reach the capability subprocess as literals", async () => {
  vi.stubEnv("MCP_TOKEN", "fixture-only");
  vi.stubEnv("UNBOUND", "controller-only");
  // Stub just the SSH hop; execute both the real probe and its child.
  using transport = vi
    .spyOn(herdr, "agentProcessCommand")
    .mockImplementation(async (_worker, [file, ...args]) => ({
      file: file as string,
      args,
    }));
  const env = {
    ANDROID_HOME: "/SDK's $(false) tools",
    ANDROID_ADB_SERVER_PORT: "15037",
  };
  const execution: ExecutionConfig = {
    mode: "agent-ssh",
    machine: "fixture",
    agentRoot: "/worker",
    dataDir: "/data",
    gid: 2001,
    identityFile: "/private/key",
    knownHostsFile: "/private/known",
    env,
  };
  const result = await probeMachineCapability(execution, process.platform, [
    "python3",
    "-c",
    "import json,os; print(json.dumps([os.getenv(k) for k in ('ANDROID_HOME', 'ANDROID_ADB_SERVER_PORT', 'MCP_TOKEN', 'UNBOUND')]))",
  ]);
  expect(transport).toHaveBeenCalledOnce();
  expect(result.ok).toBe(true);
  expect(JSON.parse(result.output)).toEqual([
    env.ANDROID_HOME,
    env.ANDROID_ADB_SERVER_PORT,
    null,
    null,
  ]);
});

test("a late initialization failure cannot overwrite a newer successful observation", async () => {
  const store = Store.open({ dataDir: temp() });
  try {
    store.createProject({ id: "a" });
    const machine = store.uow.read((tx) => tx.machines.get("a", "local"));
    if (!machine) throw new Error("Missing fixture machine");
    const target = {
      execution: { mode: "local" as const, dataDir: "/fixture" },
      machine,
    };
    const options = {
      store,
      project: "a",
      machine: "local",
      target: () => target,
      check: async () => ({ blockers: [], launch_enabled: true }),
      catalog: () => [],
    };
    const initialization = Promise.withResolvers<never>();
    const check = vi.fn(options.check);
    const older = refreshMachineObservations({
      ...options,
      target: () => initialization.promise,
      check,
    });
    const newer = await refreshMachineObservations(options);
    initialization.reject(new Error("private-configuration-error"));
    expect(await older).toEqual(newer);
    expect(newer.health).toMatchObject({ status: "passed", available: true });
    expect(check).not.toHaveBeenCalled();
  } finally {
    store.close();
  }
});

// `xcrun simctl list runtimes available` on mac-mini (Xcode 26.6), 155 bytes.
const SIMCTL_RUNTIMES_AVAILABLE = [
  "== Runtimes ==",
  "iOS 18.6 (18.6 - 22G86) - com.apple.CoreSimulator.SimRuntime.iOS-18-6",
  "iOS 26.5 (26.5 - 23F77) - com.apple.CoreSimulator.SimRuntime.iOS-26-5",
  "",
].join("\n");
const iosSimulator = () => {
  const entry = BUILTIN_MACHINE_CAPABILITIES.find(
    (c) => c.key === "ios.simulator",
  );
  if (!entry?.acceptsOutput) throw new Error("Missing ios.simulator check");
  return { ...entry, acceptsOutput: entry.acceptsOutput };
};

test("iOS simulator requires an available iOS runtime", () => {
  const { acceptsOutput: accepts } = iosSimulator();
  expect(accepts(SIMCTL_RUNTIMES_AVAILABLE)).toBe(true);
  expect(
    accepts(
      "== Runtimes ==\r\niOS 26.5 (26.5 - 23F77) - com.apple.CoreSimulator.SimRuntime.iOS-26-5\r\n",
    ),
  ).toBe(true);
  expect(accepts("")).toBe(false);
  expect(accepts("== Runtimes ==\n")).toBe(false);
  expect(
    accepts(
      [
        "== Runtimes ==",
        "tvOS 26.5 (26.5 - 23L5) - com.apple.CoreSimulator.SimRuntime.tvOS-26-5",
        "watchOS 26.5 (26.5 - 23R5) - com.apple.CoreSimulator.SimRuntime.watchOS-26-5",
        "visionOS 26.5 (26.5 - 23O5) - com.apple.CoreSimulator.SimRuntime.xrOS-26-5",
        "",
      ].join("\n"),
    ),
  ).toBe(false);
  expect(
    accepts(
      "== Runtimes ==\niOS 17.0 (17.0 - 21A328) - com.apple.CoreSimulator.SimRuntime.iOS-17-0 (unavailable, runtime path not found)\n",
    ),
  ).toBe(false);
  expect(accepts('{"runtimes":[]}')).toBe(false);
});

test("iOS simulator check stays within the worker output bound", () => {
  const entry = iosSimulator();
  expect(entry.check).toEqual([
    "xcrun",
    "simctl",
    "list",
    "runtimes",
    "available",
  ]);
  // Two runtimes with their supportedDeviceTypes, as `--json` prints them.
  const json = JSON.stringify(
    {
      runtimes: ["18-6", "26-5"].map((v) => ({
        identifier: `com.apple.CoreSimulator.SimRuntime.iOS-${v}`,
        isAvailable: true,
        supportedDeviceTypes: Array.from({ length: 80 }, (_, i) => ({
          bundlePath: `/Library/Developer/CoreSimulator/Profiles/DeviceTypes/iPhone ${i}.simdevicetype`,
          name: `iPhone ${i}`,
          identifier: `com.apple.CoreSimulator.SimDeviceType.iPhone-${i}`,
          productFamily: "iPhone",
        })),
      })),
    },
    null,
    2,
  );
  expect(json.length).toBeGreaterThan(16384);
  const bin = temp();
  writeFileSync(join(bin, "runtimes.json"), json);
  writeFileSync(join(bin, "runtimes.txt"), SIMCTL_RUNTIMES_AVAILABLE);
  writeFileSync(
    join(bin, "xcrun"),
    `#!/bin/sh\ncase "$4" in --json) exec cat '${bin}/runtimes.json';; available) exec cat '${bin}/runtimes.txt';; esac\nexit 64\n`,
  );
  chmodSync(join(bin, "xcrun"), 0o755);
  const probe = (argv: CapabilityCommand) =>
    JSON.parse(
      execFileSync(
        "python3",
        [
          "-I",
          "-B",
          "-c",
          CAPABILITY_PROBE_SCRIPT,
          JSON.stringify({ os: process.platform, argv, timeout_ms: 5000 }),
        ],
        {
          encoding: "utf8",
          timeout: 10_000,
          env: { PATH: `${bin}:${process.env.PATH}` },
        },
      ),
    );
  const legacy = ["xcrun", "simctl", "list", "runtimes", "--json"];
  // The command itself succeeds; only the worker's 16 KB bound rejects it.
  expect(
    execFileSync(join(bin, "xcrun"), legacy.slice(1), {
      encoding: "utf8",
    }),
  ).toBe(json);
  expect(probe(legacy)).toEqual({
    ok: false,
    output: "",
  });
  const result = probe(entry.check);
  expect(result).toEqual({ ok: true, output: SIMCTL_RUNTIMES_AVAILABLE });
  expect(entry.acceptsOutput(result.output)).toBe(true);
});

test("worker-side timeout terminates a sleeping command without retaining its output", () => {
  const output = execFileSync(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      CAPABILITY_PROBE_SCRIPT,
      JSON.stringify({
        os: process.platform,
        argv: ["python3", "-c", "import time; time.sleep(1)"],
        timeout_ms: 20,
      }),
    ],
    { encoding: "utf8", timeout: 5000, env: { PATH: process.env.PATH } },
  );
  expect(JSON.parse(output)).toEqual({ ok: false, output: "" });
});

test("cancelling a running local probe drains its child process", async () => {
  const root = temp(),
    pidFile = join(root, "probe.pid"),
    controller = new AbortController();
  const pending = probeMachineCapability(
    { mode: "local", dataDir: root },
    process.platform,
    [
      "python3",
      "-c",
      "import os,pathlib,sys,time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(5)",
      pidFile,
    ],
    controller.signal,
  );
  try {
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const pid = Number(readFileSync(pidFile, "utf8"));
    controller.abort();
    expect((await pending).ok).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    controller.abort();
    await pending;
  }
});

test("a timed-out configured candidate leaves time for PATH and no surviving child", async () => {
  const dir = temp(),
    root = join(dir, "registry"),
    bin = join(dir, "bin"),
    pid = join(dir, "child.pid");
  const browser = join(root, "chromium-9/chrome-linux64/chrome");
  mkdirSync(dirname(browser), { recursive: true });
  mkdirSync(bin);
  writeFileSync(
    browser,
    `#!/bin/sh\necho $$ > '${pid}'\nexec /bin/sleep 30\n`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(bin, "chromium"),
    "#!/bin/sh\necho 'Chromium 150.2.3.4'\n",
    { mode: 0o700 },
  );
  const plan = parseMachineCapabilityCatalog(undefined, root, "linux").find(
    (c) => c.key === "browser.chromium",
  )?.check;
  if (!plan || !("scopes" in plan)) throw new Error("Missing browser plan");
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  const result = await probeMachineCapability(
    { mode: "local", dataDir: dir },
    process.platform,
    plan,
  );
  expect(result).toEqual({ ok: true, output: "150.2.3.4" });
  expect(existsSync(pid)).toBe(true);
  expect(() => process.kill(Number(readFileSync(pid, "utf8")), 0)).toThrow();
});

test("a browser path change fences an in-flight result in either commit order without losing node", async () => {
  const dataDir = temp(),
    store = Store.open({ dataDir }),
    publisher = Store.open({ dataDir });
  try {
    store.createProject({ id: "a" });
    const machine = store.uow.read((tx) => tx.machines.get("a", "local"));
    if (!machine) throw new Error("Missing machine");
    const path = "/fixture/A",
      changed = "/fixture/B";
    recordAcceptedBrowserPath(publisher, path);
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    const options = {
      store,
      project: "a",
      machine: "local",
      target: () => ({
        machine,
        execution: { mode: "local" as const, dataDir },
      }),
      check: async () => ({ blockers: [], launch_enabled: true }),
      browsersPath: () => path,
      probe: async (
        _execution: ExecutionConfig,
        _os: string,
        cmd: CapabilityCommand,
      ) => {
        if ("scopes" in cmd) {
          started.resolve();
          await finish.promise;
          return { ok: true, output: "Chromium 150.1" };
        }
        return { ok: cmd[0] === "node", output: "Node 24.1" };
      },
    };
    const first = refreshMachineObservations(options);
    await started.promise;
    recordAcceptedBrowserPath(publisher, changed);
    finish.resolve();
    const result = await first;
    expect(result.health?.available).toBe(true);
    expect(result.capabilities.map((c) => c.key)).toEqual(["node"]);
    recordAcceptedBrowserPath(publisher, path);
    expect(
      (await refreshMachineObservations(options)).capabilities.map(
        (c) => c.key,
      ),
    ).toEqual(["browser.chromium", "node"]);
    recordAcceptedBrowserPath(publisher, changed);
    expect(
      readMachineObservations(store, "a", "local").capabilities.map(
        (c) => c.key,
      ),
    ).toEqual(["node"]);
    const partial = await refreshMachineObservations({
      ...options,
      browsersPath: () => changed,
      probe: async () => ({
        ok: false,
        output: "private-error",
        attempted: 1,
        incomplete: true,
      }),
    });
    expect(partial.health?.capability_failures).toEqual([
      {
        key: "browser.chromium",
        search_locations: ["launch.yaml:browser.browsers_path"],
        search_incomplete: true,
      },
      // C-1066: WebKit keeps its own search of the account's cache.
      {
        key: "browser.webkit",
        search_locations: webkitSearch(machine.os).scopes.map((s) => s.label),
        search_incomplete: true,
      },
      // C-595: an unfinished built-in tool check keeps only fixed text.
      {
        key: "agent.attachment_tools",
        search_locations: [],
        reason: "附件助手检查未完成",
      },
    ]);
  } finally {
    publisher.close();
    store.close();
  }
});

test.each([
  ["worker helper 落后（已装 1，需要 2）"],
  ["worker helper 与当前部署的 SHA-256 不一致", "worker_helpers"],
])(
  "the post-deploy patrol opens one host_ops upgrade task per worker: %s",
  async (...blockers) => {
    const store = Store.open({ dataDir: temp() });
    try {
      store.createProject({ id: "a" });
      const machine = store.uow.run((tx) => {
        const local = tx.machines.get("a", "local");
        if (!local) throw new Error("fixture machine missing");
        const remote = {
          ...local,
          id: "remote",
          label: "Remote",
          herdr_machine: "remote",
        };
        tx.machines.put("a", remote);
        return remote;
      });
      const terminal = {
        target: machine.id,
        login: "admin",
        command: "fixture",
        expected_output: "OK",
        on_failure: "stop",
      };
      const options = {
        store,
        project: "a",
        machine: machine.id,
        stageUpgrade: vi
          .fn()
          .mockRejectedValueOnce(new Error("secret"))
          .mockResolvedValue(terminal),
        target: () => ({
          machine,
          execution: {
            mode: "agent-ssh" as const,
            dataDir: "/fixture",
            agentRoot: "/fixture/worker",
            machine: machine.id,
            gid: 123,
            identityFile: "/test/identity",
            knownHostsFile: "/test/hosts",
            target: {
              project_id: "a",
              machine_id: machine.id,
              session: "fixture",
              generation: "1",
              fingerprint: "pinned",
            },
          },
        }),
        check: async () => ({ blockers, launch_enabled: false }),
      };
      await refreshMachineObservations(options);
      const first = store.uow.read((tx) => tx.human_actions.list("a"))[0];
      expect(first?.terminal).toBeUndefined();
      expect(first?.instructions).toContain("暂存失败");
      expect(first?.instructions).not.toContain("secret");
      for (let i = 0; i < 2; i++)
        expect(
          (await refreshMachineObservations(options)).health,
        ).toMatchObject({
          // C-608: a same-protocol digest mismatch is only a warning.
          blockers: blockers.filter((b) => !b.includes("SHA-256")),
          available: false,
        });
      const actions = store.uow.read((tx) => tx.human_actions.list("a"));
      expect(actions).toHaveLength(1);
      expect(actions[0]).toMatchObject({
        status: "open",
        triage: "host",
        host_operator: "host_ops",
        blocked_work_items: [],
      });
      expect(actions[0]).toMatchObject({
        id: first?.id,
        terminal,
        helper_upgrade: { machine_id: machine.id, binding: "pinned" },
      });
      for (const [name, sha] of Object.entries(workerHelperDigests()))
        expect(actions[0]?.instructions).toContain(`${sha}  ${name}`);
      const target = options.target();
      const { target: _removed, ...unbound } = target.execution;
      await refreshMachineObservations({
        ...options,
        target: () => ({ machine, execution: unbound }),
      });
      const unboundAction = store.uow.read((tx) =>
        tx.human_actions.list("a"),
      )[0];
      expect(unboundAction).toMatchObject({
        id: first?.id,
        status: "open",
        helper_upgrade: { machine_id: machine.id, binding: null },
      });
      expect(unboundAction?.terminal).toBeUndefined();
      expect(options.stageUpgrade).toHaveBeenCalledTimes(3);
    } finally {
      store.close();
    }
  },
);

// C-997: a stale worker-git.py on a machine without the restricted upgrade
// entry stops dispatch; the task carries the command, and the first check that
// finds the helper current dispatches again.
test("a manual Git helper stop opens an upgrade task with its command and clears once current", async () => {
  const store = Store.open({ dataDir: temp() });
  try {
    store.createProject({ id: "a" });
    const machine = store.uow.run((tx) => {
      const local = tx.machines.get("a", "local");
      if (!local) throw new Error("fixture machine missing");
      const remote = {
        ...local,
        id: "remote",
        label: "Remote",
        herdr_machine: "remote",
      };
      tx.machines.put("a", remote);
      return remote;
    });
    const terminal = {
      target: machine.id,
      login: "admin",
      command: "fixture",
      expected_output: "OK",
      on_failure: "stop",
    };
    const stop = manualHelperMismatch(gitHelperMismatch(["worker-git.py"]));
    let blockers: string[] = [stop];
    const options = {
      store,
      project: "a",
      machine: machine.id,
      stageUpgrade: vi.fn().mockResolvedValue(terminal),
      target: () => ({
        machine,
        execution: {
          mode: "agent-ssh" as const,
          dataDir: "/fixture",
          agentRoot: "/fixture/worker",
          machine: machine.id,
          gid: 123,
          identityFile: "/test/identity",
          knownHostsFile: "/test/hosts",
          target: {
            project_id: "a",
            machine_id: machine.id,
            session: "fixture",
            generation: "1",
            fingerprint: "pinned",
          },
        },
      }),
      check: async () => ({ blockers, launch_enabled: false }),
    };
    expect((await refreshMachineObservations(options)).health).toMatchObject({
      status: "failed",
      blockers: [stop],
      available: false,
    });
    const [action] = store.uow.read((tx) => tx.human_actions.list("a"));
    expect(action).toMatchObject({ status: "open", terminal });
    expect(action?.instructions).toContain(stop);
    expect(action?.instructions).toContain("系统已暂停向该机器派发新任务");
    expect(action?.instructions).toContain("进行中的任务不打断");
    expect(action?.instructions).toContain("自动恢复派发");
    expect(action?.instructions).not.toContain("自动升级");
    blockers = [];
    expect((await refreshMachineObservations(options)).health).toMatchObject({
      status: "passed",
      blockers: [],
      available: true,
    });
  } finally {
    store.close();
  }
});

test("only consecutive preparations on one binding cool it down; expiry or success re-admits it", () => {
  const store = Store.open({ dataDir: temp() });
  let ms = Date.now();
  const clock = { now: () => new Date(ms).toISOString() };
  const outcome = (reason: string | null, target = "binding") =>
    store.uow.run((tx) =>
      workerPreparationOutcome(store, tx, "a", "remote", target, clock, reason),
    );
  const cooldown = () =>
    workerCooldown(store, "a", "remote", "binding", clock.now());
  try {
    store.createProject({ id: "a" });
    outcome("failed");
    outcome("failed");
    outcome(null);
    outcome("failed");
    outcome("failed");
    outcome("failed", "other");
    expect(cooldown()).toEqual({});
    outcome("failed");
    expect(cooldown()).toEqual({
      preparation_cooldown_until: new Date(ms + 1800000).toISOString(),
    });
    const tasks = () => store.uow.read((tx) => tx.human_actions.list("a"));
    expect(
      tasks().filter((t) => t.instructions.includes("连续")),
    ).toMatchObject([
      { triage: "host", instructions: expect.stringContaining("连续 3 次") },
    ]);
    // C-1060: without evidence, the first failure of each binding is
    // explained once; a repeat after a success while it is open is not.
    expect(
      tasks()
        .filter((t) => t.instructions.includes("首次启动准备失败"))
        .map((t) => t.status),
    ).toEqual(["open", "open"]);
    ms += 1800000;
    expect(cooldown()).toEqual({});
    outcome("failed");
    expect(cooldown()).toEqual({});
    outcome("failed");
    outcome("failed");
    outcome(null);
    expect(cooldown()).toEqual({});
  } finally {
    store.close();
  }
});

import {
  gitHelperMismatch,
  manualHelperMismatch,
  workerHelperDigests,
} from "./worker-helper-release.js";
import {
  workerCooldown,
  workerPreparationOutcome,
} from "./worker-maintenance.js";

test("C-708: a tool the probe cannot find leaves the machine's other capabilities and its launch eligibility intact", async () => {
  const store = Store.open({ dataDir: temp() });
  try {
    store.createProject({ id: "a" });
    const machine = () => {
      const registered = store.uow.read((tx) => tx.machines.get("a", "local"));
      if (!registered) throw new Error("Missing fixture machine");
      return registered;
    };
    const execution: ExecutionConfig = { mode: "local", dataDir: temp() };
    const installed = new Set(["node", "adb"]);
    const probe = vi.fn(
      async (_e: ExecutionConfig, _os: string, command: CapabilityCommand) => {
        const binary = Array.isArray(command) ? command[0] : undefined;
        return binary && installed.has(binary)
          ? { ok: true, output: `${binary} 24.11.0` }
          : { ok: false, output: "" };
      },
    );
    const catalog = () =>
      BUILTIN_MACHINE_CAPABILITIES.filter((c) =>
        [
          "node",
          "godot",
          "blender",
          "android.sdk",
          "android.emulator",
        ].includes(c.key),
      );
    const options = {
      store,
      project: "a",
      machine: "local",
      target: () => ({ execution, machine: machine() }),
      check: async () => ({ blockers: [], launch_enabled: true }),
      catalog,
      probe,
      now: () => "2026-11-25T00:00:00.000Z",
    };
    const first = await refreshMachineObservations(options);
    expect(first.health).toMatchObject({
      status: "passed",
      blockers: [],
      launch_enabled: true,
      available: true,
    });
    expect(first.capabilities.map((c) => c.key).sort()).toEqual([
      "android.sdk",
      "node",
    ]);
    // Installed on the device afterwards: the next check registers it too.
    installed.add("godot");
    const second = await refreshMachineObservations(options);
    expect(second.health).toMatchObject({ status: "passed", blockers: [] });
    expect(second.capabilities.map((c) => c.key).sort()).toEqual([
      "android.sdk",
      "godot",
      "node",
    ]);
  } finally {
    store.close();
  }
});

test("C-813: machine check asks each device provider; devices and their states are recorded, available (and held) ones become capabilities", async () => {
  const store = Store.open({ dataDir: temp() });
  try {
    store.createProject({ id: "a" });
    const machine = () => {
      const registered = store.uow.read((tx) => tx.machines.get("a", "local"));
      if (!registered) throw new Error("Missing fixture machine");
      return registered;
    };
    const execution: ExecutionConfig = { mode: "local", dataDir: temp() };
    let adb = true;
    let listing: { ok: boolean; output: string } = {
      ok: true,
      output: JSON.stringify({
        devices: [
          {
            serial: "WGC6R21609003324",
            state: "device",
            model: "MRR-W39",
            android: "12",
          },
          { serial: "R58N", state: "unauthorized" },
        ],
      }),
    };
    const probe = vi.fn(
      async (_e: ExecutionConfig, _os: string, command: CapabilityCommand) => {
        if (command === ANDROID_DEVICE_PROBE_COMMAND) return listing;
        if (Array.isArray(command) && command[4] === ANDROID_DEVICE_INIT_SCRIPT)
          return {
            ok: true,
            output: JSON.stringify({
              result: "ok",
              resolution: "1600x2560",
              version: "12",
            }),
          };
        return Array.isArray(command) && command[0] === "adb" && adb
          ? { ok: true, output: "Version 37.0.3" }
          : { ok: false, output: "" };
      },
    );
    const options = {
      store,
      project: "a",
      machine: "local",
      target: () => ({ execution, machine: machine() }),
      check: async () => ({ blockers: [], launch_enabled: true }),
      catalog: () =>
        BUILTIN_MACHINE_CAPABILITIES.filter((c) => c.key === "android.sdk"),
      probe,
      deviceProviders: [androidDeviceProvider],
      now: () => "2026-11-25T00:00:00.000Z",
    };
    const keys = (r: Awaited<ReturnType<typeof refreshMachineObservations>>) =>
      r.capabilities.map((c) => c.key).sort();
    const tablet = {
      type: "android.device",
      id: "WGC6R21609003324",
      state: "available",
      model: "MRR-W39",
      version: "12",
    };
    const discovered = await refreshMachineObservations(options);
    expect(discovered.health?.devices).toEqual([
      { type: "android.device", id: "R58N", state: "unauthorized" },
      tablet,
    ]);
    // C-817: listed, registered as new, but not offered until enabled.
    expect(keys(discovered)).toEqual(["android.sdk"]);
    const registry = new DeviceRegistry(store);
    expect(registry.list("local").map((d) => [d.id, d.status])).toEqual([
      ["WGC6R21609003324", "pending"],
    ]);
    registry.request({
      machine: "local",
      type: "android.device",
      id: "WGC6R21609003324",
      request: "enable",
      projects: ["a"],
      now: options.now(),
    });
    const first = await refreshMachineObservations(options);
    expect(
      registry.get("local", "android.device", "WGC6R21609003324"),
    ).toMatchObject({ status: "enabled", resolution: "1600x2560" });
    expect(keys(first)).toEqual([
      // C-815: a usable device also provides 安卓设备任一.
      "android.any",
      "android.device",
      "android.device.model.mrr-w39",
      "android.device:WGC6R21609003324",
      "android.sdk",
    ]);
    // Unplugged: gone from the list, and the machine loses the capability.
    listing = { ok: true, output: JSON.stringify({ devices: [] }) };
    const unplugged = await refreshMachineObservations(options);
    expect(unplugged.health?.devices).toEqual([]);
    expect(keys(unplugged)).toEqual(["android.sdk"]);
    // Plugged back in but the authorization was revoked.
    listing = {
      ok: true,
      output: JSON.stringify({
        devices: [{ serial: "WGC6R21609003324", state: "unauthorized" }],
      }),
    };
    const revoked = await refreshMachineObservations(options);
    expect(revoked.health?.devices).toEqual([
      { type: "android.device", id: "WGC6R21609003324", state: "unauthorized" },
    ]);
    expect(keys(revoked)).toEqual(["android.sdk"]);
    expect(revoked.health?.status).toBe("passed");
    // Available again, then held by a Run's own adb server: the listing no
    // longer sees it, but it stays as in use with the machine's capability.
    listing = {
      ok: true,
      output: JSON.stringify({
        devices: [
          { serial: "WGC6R21609003324", state: "device", model: "MRR-W39" },
        ],
      }),
    };
    await refreshMachineObservations(options);
    store.database
      .prepare(
        "INSERT INTO machine_device_leases (generation,machine,type,device,project,assignment_id,run_id,acquired_at) VALUES ('g','local','android.device','WGC6R21609003324','a','A-1','R-1','2026-11-25T00:00:00.000Z')",
      )
      .run();
    listing = { ok: true, output: JSON.stringify({ devices: [] }) };
    const held = await refreshMachineObservations(options);
    expect(held.health?.devices).toEqual([
      {
        type: "android.device",
        id: "WGC6R21609003324",
        state: "in_use",
        model: "MRR-W39",
      },
    ]);
    expect(keys(held)).toContain("android.device");
    expect(keys(held)).toContain("android.any");
    // An unreadable listing is reported but does not fail the machine.
    listing = { ok: false, output: "" };
    const failed = await refreshMachineObservations(options);
    expect(failed.health).toMatchObject({ status: "passed", available: true });
    expect(failed.health?.capability_failures).toEqual([
      {
        key: "android.device",
        search_locations: [],
        reason: "无法列出安卓真机",
      },
    ]);
    // No adb on the machine: the provider is not asked at all.
    adb = false;
    probe.mockClear();
    const none = await refreshMachineObservations(options);
    expect(none.health?.devices).toBeUndefined();
    expect(
      probe.mock.calls.some(([, , c]) => c === ANDROID_DEVICE_PROBE_COMMAND),
    ).toBe(false);
  } finally {
    store.close();
  }
});

test("C-951: a device a Run holds that is no longer on USB is reported missing by the machine check, not in use and available; back on USB it is in use again", async () => {
  const store = Store.open({ dataDir: temp() });
  try {
    store.createProject({ id: "a" });
    const machine = () => {
      const registered = store.uow.read((tx) => tx.machines.get("a", "local"));
      if (!registered) throw new Error("Missing fixture machine");
      return registered;
    };
    const execution: ExecutionConfig = { mode: "local", dataDir: temp() };
    const VIVO = "15636358020010C";
    let listed: unknown[] = [
      { serial: VIVO, state: "device", model: "V2130A", android: "13" },
    ];
    /** What the USB registry has per serial (see ANDROID_DEVICE_USB_SCRIPT). */
    let usb: Record<string, string> | undefined = { [VIVO]: "adb" };
    const probe = vi.fn(
      async (_e: ExecutionConfig, _os: string, command: CapabilityCommand) => {
        if (command === ANDROID_DEVICE_PROBE_COMMAND)
          return { ok: true, output: JSON.stringify({ devices: listed }) };
        if (Array.isArray(command) && command[4] === ANDROID_DEVICE_INIT_SCRIPT)
          return { ok: true, output: JSON.stringify({ result: "ok" }) };
        if (Array.isArray(command) && command[4] === ANDROID_DEVICE_USB_SCRIPT)
          return usb
            ? { ok: true, output: JSON.stringify({ devices: usb }) }
            : { ok: false, output: "" };
        return Array.isArray(command) && command[0] === "adb"
          ? { ok: true, output: "Version 37.0.3" }
          : { ok: false, output: "" };
      },
    );
    const now = "2026-12-09T23:30:14.000Z";
    const options = {
      store,
      project: "a",
      machine: "local",
      target: () => ({ execution, machine: machine() }),
      check: async () => ({ blockers: [], launch_enabled: true }),
      catalog: () =>
        BUILTIN_MACHINE_CAPABILITIES.filter((c) => c.key === "android.sdk"),
      probe,
      deviceProviders: [androidDeviceProvider],
      now: () => now,
    };
    const keys = (r: Awaited<ReturnType<typeof refreshMachineObservations>>) =>
      r.capabilities.map((c) => c.key).sort();
    await refreshMachineObservations(options);
    new DeviceRegistry(store).request({
      machine: "local",
      type: "android.device",
      id: VIVO,
      request: "enable",
      projects: ["a"],
      now,
    });
    await refreshMachineObservations(options);
    // A Run holds the phone; its own adb server has it, so the listing does
    // not see it.
    store.database
      .prepare(
        `INSERT INTO machine_device_leases (generation,machine,type,device,project,assignment_id,run_id,acquired_at) VALUES ('g','local','android.device','${VIVO}','a','A-2093','R-16259','2026-12-09T23:26:18.000Z')`,
      )
      .run();
    listed = [];
    // Still on USB with its adb interface: in use, the machine keeps it.
    const held = await refreshMachineObservations(options);
    expect(held.health?.devices).toEqual([
      {
        type: "android.device",
        id: VIVO,
        state: "in_use",
        model: "V2130A",
        version: "13",
      },
    ]);
    expect(keys(held)).toContain(`android.device:${VIVO}`);
    // Only the USB registry was read for the held phone, with its serial.
    expect(
      probe.mock.calls
        .map(([, , c]) => c)
        .filter((c) => Array.isArray(c) && c[4] === ANDROID_DEVICE_USB_SCRIPT),
    ).toContainEqual([
      "python3",
      "-I",
      "-B",
      "-c",
      ANDROID_DEVICE_USB_SCRIPT,
      JSON.stringify([VIVO]),
    ]);
    // Gone from USB (23:29 ioreg) while held: missing, not available.
    usb = {};
    const gone = await refreshMachineObservations(options);
    expect(gone.health?.devices).toEqual([]);
    expect(keys(gone)).toEqual(["android.sdk"]);
    expect(
      deviceList(store, "a", "local", now).map((d) => [
        d.id,
        d.state,
        d.holder?.run_id,
      ]),
    ).toEqual([[VIVO, "missing", "R-16259"]]);
    // On USB with only a HID interface (19:2x): not usable either.
    usb = { [VIVO]: "no_adb" };
    expect((await refreshMachineObservations(options)).health?.devices).toEqual(
      [],
    );
    // No answer from the USB registry: what is known is kept (in use).
    usb = { [VIVO]: "adb" };
    await refreshMachineObservations(options);
    usb = undefined;
    const unknown = await refreshMachineObservations(options);
    expect(unknown.health?.devices?.map((d) => d.state)).toEqual(["in_use"]);
    // Plugged back in while still held: in use again with what is known.
    usb = {};
    await refreshMachineObservations(options);
    usb = { [VIVO]: "adb" };
    const back = await refreshMachineObservations(options);
    expect(back.health?.devices).toEqual([
      {
        type: "android.device",
        id: VIVO,
        state: "in_use",
        model: "V2130A",
        version: "13",
      },
    ]);
    expect(keys(back)).toContain(`android.device:${VIVO}`);
  } finally {
    store.close();
  }
});

test("C-815: 安卓设备任一 is provided by a verified emulator or a usable device, and by nothing else", async () => {
  const store = Store.open({ dataDir: temp() });
  try {
    store.createProject({ id: "a" });
    const machine = () => {
      const registered = store.uow.read((tx) => tx.machines.get("a", "local"));
      if (!registered) throw new Error("Missing fixture machine");
      return registered;
    };
    const execution: ExecutionConfig = { mode: "local", dataDir: temp() };
    const installed = new Set(["adb", "emulator"]);
    let devices: unknown[] = [];
    const probe = vi.fn(
      async (_e: ExecutionConfig, _os: string, command: CapabilityCommand) => {
        if (command === ANDROID_DEVICE_PROBE_COMMAND)
          return { ok: true, output: JSON.stringify({ devices }) };
        if (Array.isArray(command) && command[4] === ANDROID_DEVICE_INIT_SCRIPT)
          return { ok: true, output: JSON.stringify({ result: "ok" }) };
        const binary = Array.isArray(command) ? command[0] : undefined;
        return binary && installed.has(binary)
          ? { ok: true, output: `${binary} 36.1.9` }
          : { ok: false, output: "" };
      },
    );
    const options = {
      store,
      project: "a",
      machine: "local",
      target: () => ({ execution, machine: machine() }),
      check: async () => ({ blockers: [], launch_enabled: true }),
      catalog: () =>
        BUILTIN_MACHINE_CAPABILITIES.filter((c) =>
          ["android.sdk", "android.emulator"].includes(c.key),
        ),
      probe,
      deviceProviders: [androidDeviceProvider],
      now: () => "2026-11-25T00:00:00.000Z",
    };
    const keys = (r: Awaited<ReturnType<typeof refreshMachineObservations>>) =>
      r.capabilities.map((c) => c.key).sort();
    // Emulator only.
    const emulator = await refreshMachineObservations(options);
    expect(keys(emulator)).toEqual([
      "android.any",
      "android.emulator",
      "android.sdk",
    ]);
    expect(
      emulator.capabilities.find((c) => c.key === "android.any"),
    ).toMatchObject({ version: null });
    // Neither: the SDK alone is no Android device.
    installed.delete("emulator");
    expect(keys(await refreshMachineObservations(options))).toEqual([
      "android.sdk",
    ]);
    // An unauthorized device is no Android device either; an authorized one is.
    devices = [{ serial: "WGC6R21609003324", state: "unauthorized" }];
    expect(keys(await refreshMachineObservations(options))).toEqual([
      "android.sdk",
    ]);
    devices = [{ serial: "WGC6R21609003324", state: "device" }];
    // C-817: an authorized device counts only once a person enabled it.
    expect(keys(await refreshMachineObservations(options))).toEqual([
      "android.sdk",
    ]);
    new DeviceRegistry(store).request({
      machine: "local",
      type: "android.device",
      id: "WGC6R21609003324",
      request: "enable",
      projects: ["a"],
      now: options.now(),
    });
    expect(keys(await refreshMachineObservations(options))).toEqual([
      "android.any",
      "android.device",
      "android.device:WGC6R21609003324",
      "android.sdk",
    ]);
  } finally {
    store.close();
  }
});

test("C-843: GPU tools are suggested only for a GPU of their vendor", () => {
  const deck =
    "Advanced Micro Devices, Inc. [AMD/ATI] VanGogh [AMD Custom GPU 0405]";
  expect(suggestedForGpu("gpu.nvidia", deck)).toBe(false);
  expect(
    suggestedForGpu(
      "gpu.nvidia",
      "NVIDIA Corporation AD104 [GeForce RTX 4070]",
    ),
  ).toBe(true);
  expect(suggestedForGpu("gpu.apple", "Apple M2 Pro")).toBe(true);
  expect(suggestedForGpu("gpu.apple", "Intel Iris Plus Graphics")).toBe(false);
  // No GPU report (a hand-filled wizard): unchanged.
  expect(suggestedForGpu("gpu.nvidia", undefined)).toBe(true);
  // Not a GPU capability.
  expect(suggestedForGpu("godot", deck)).toBe(true);
});
