import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignOrDefer } from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { parseLaunchConfig } from "@cardigan/roles";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import * as herdr from "@cardigan/runtime-herdr";
import { Store } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import {
  card,
  id,
  now,
  ports,
  role,
  value,
} from "../../domain/src/commands/test-fixtures.js";
import { refreshMachineObservations } from "./machine-capabilities.js";
import {
  BUILTIN_MACHINE_CAPABILITIES,
  parseMachineCapabilityCatalog,
} from "./machine-capability-catalog.js";
import {
  CAPABILITY_PROBE_SCRIPT,
  type CapabilityCommand,
  type CapabilityProbeResult,
  probeMachineCapability,
} from "./machine-capability-probe.js";
import { configureMachinePlacement } from "./machine-placement.js";
import { loadRunCapacityConfig } from "./run-capacity-config.js";
import { WEBKIT_UNUSABLE_REASON, webkitSearch } from "./webkit-search.js";

const roots: string[] = [];
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), "webkit-capability-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
const python = () =>
  execFileSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  }).trim();
const webkit = (os: string) => {
  const entry = parseMachineCapabilityCatalog(undefined, undefined, os).find(
    (c) => c.key === "browser.webkit",
  );
  if (!entry) throw new Error("Missing browser.webkit");
  return entry;
};

/**
 * A stand-in for Playwright's `webkit-<revision>/pw_run.sh`. `answers` speaks
 * the inspector pipe (fd 3 in, fd 4 out, NUL-terminated JSON) with an event
 * before each reply; `hangs` starts and never answers, as WebKit does under
 * the worker's SSH login on macOS; `exits` fails at once; `refuses` errors on
 * the page. Each start writes its pid.
 */
type Behaviour = "answers" | "hangs" | "exits" | "refuses";
function install(
  cache: string,
  revision: number | string,
  behaviour: Behaviour,
) {
  const dir = join(cache, `webkit-${revision}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "pw_run.sh");
  writeFileSync(
    file,
    `#!${python()}
import json, os, sys, time
with open(${JSON.stringify(join(dir, "pids"))}, 'a') as f: f.write(str(os.getpid()) + '\\n')
if sys.argv[1:] != ['--inspector-pipe', '--headless', '--no-startup-window']: sys.exit(2)
behaviour = ${JSON.stringify(behaviour)}
if behaviour == 'hangs': time.sleep(60)
if behaviour == 'exits': sys.exit(1)
pending = b''
while True:
    chunk = os.read(3, 4096)
    if not chunk: sys.exit(0)
    pending += chunk
    while b'\\0' in pending:
        raw, pending = pending.split(b'\\0', 1)
        message = json.loads(raw)
        method, params = message['method'], message.get('params', {})
        if method == 'Playwright.close': sys.exit(0)
        result = {'Playwright.enable': {}, 'Playwright.createContext': {'browserContextId': 'context-1'}}.get(method)
        if method == 'Playwright.createPage' and params == {'browserContextId': 'context-1'} and behaviour != 'refuses':
            result = {'pageProxyId': 'page-1'}
        os.write(4, json.dumps({'method': 'Playwright.pageProxyCreated', 'params': {}}).encode() + b'\\0')
        reply = {'result': result} if result is not None else {'error': {'message': 'refused'}}
        os.write(4, json.dumps(dict(id=message['id'], **reply)).encode() + b'\\0')
`,
    { mode: 0o700 },
  );
  return {
    pids: () => {
      const path = join(dir, "pids");
      return existsSync(path)
        ? readFileSync(path, "utf8").trim().split("\n").map(Number)
        : [];
    },
  };
}
/** The real worker helper on this host, with the account cache moved under `home`. */
function run(home: string, timeout_ms = 10_000) {
  const plan = webkit(process.platform).check;
  if (!("scopes" in plan)) throw new Error("Missing search plan");
  return JSON.parse(
    execFileSync(
      python(),
      [
        "-I",
        "-B",
        "-c",
        CAPABILITY_PROBE_SCRIPT,
        JSON.stringify({
          os: process.platform,
          argv: {
            ...plan,
            scopes: plan.scopes.map((s) => ({
              ...s,
              kind: "registry",
              value: join(home, s.value),
            })),
          },
          timeout_ms,
        }),
      ],
      { encoding: "utf8", timeout: 30_000, env: { PATH: "/usr/bin:/bin" } },
    ),
  );
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("C-1066: browser.webkit is a built-in search of the Run account's Playwright cache on both systems", () => {
  expect(webkitSearch("darwin")).toEqual({
    kind: "webkit",
    patterns: ["webkit-*/pw_run.sh"],
    scopes: [
      {
        kind: "cache",
        value: "Library/Caches/ms-playwright",
        label: "$HOME/Library/Caches/ms-playwright",
      },
    ],
  });
  expect(webkitSearch("linux").scopes.map((s) => s.label)).toEqual([
    "$HOME/.cache/ms-playwright",
  ]);
  const entry = BUILTIN_MACHINE_CAPABILITIES.find(
    (c) => c.key === "browser.webkit",
  );
  expect(entry?.os).toEqual(["linux", "darwin"]);
  // The version is the Playwright revision that passed; nothing else is kept.
  expect(entry?.parseVersion("2413")).toBe("2413");
  expect(entry?.parseVersion("2413 private-output")).toBeNull();
});

test("C-1066: WebKit counts only when it answers Playwright's inspector pipe and opens a page; a found WebKit that hangs is reported unusable and stopped", () => {
  const home = temp();
  const cache = join(
    home,
    process.platform === "darwin"
      ? "Library/Caches/ms-playwright"
      : ".cache/ms-playwright",
  );
  expect(run(home)).toEqual({
    ok: false,
    output: "",
    attempted: 1,
    incomplete: false,
  });
  // A folder without a revision is not Playwright's: never started.
  const unnamed = install(cache, "dev", "answers");
  expect(run(home)).toEqual({
    ok: false,
    output: "",
    attempted: 1,
    incomplete: false,
  });
  expect(unnamed.pids()).toEqual([]);
  // Newest revision first; an older one is not started once one passed.
  const older = install(cache, 999, "answers");
  const newest = install(cache, 2413, "answers");
  expect(run(home)).toEqual({ ok: true, output: "2413" });
  expect(newest.pids()).toHaveLength(1);
  expect(older.pids()).toEqual([]);
  rmSync(join(cache, "webkit-999"), { recursive: true });
  for (const behaviour of ["hangs", "exits", "refuses"] as const) {
    const broken = install(cache, 2413, behaviour);
    const started = Date.now();
    expect(run(home, 2000)).toEqual({
      ok: false,
      output: "",
      attempted: 1,
      incomplete: false,
      unusable: true,
    });
    // Bounded by the helper's own deadline, not the browser.
    expect(Date.now() - started).toBeLessThan(10_000);
    // The helper kills the browser's whole process group before answering.
    expect(broken.pids().every((pid) => !alive(pid))).toBe(true);
  }
  // An older working revision still passes after the newest one failed.
  install(cache, 999, "answers");
  expect(run(home)).toEqual({ ok: true, output: "999" });
}, 60_000);

test("C-1066: the WebKit smoke runs through the worker's own SSH entry, never sudo or another session", async () => {
  using transport = vi
    .spyOn(herdr, "agentProcessCommand")
    .mockResolvedValue({ file: "/usr/bin/false", args: [] });
  const execution: ExecutionConfig = {
    mode: "agent-ssh",
    machine: "mac-mini",
    agentRoot: "/worker",
    dataDir: "/data",
    gid: 2001,
    identityFile: "/private/key",
    knownHostsFile: "/private/known",
  };
  const plan = webkit("darwin").check;
  expect(await probeMachineCapability(execution, "darwin", plan)).toEqual({
    ok: false,
    output: "",
  });
  expect(transport).toHaveBeenCalledOnce();
  const [worker, args] = transport.mock.calls[0] ?? [];
  expect(worker).toBe(execution);
  expect(args?.slice(0, 5)).toEqual([
    "python3",
    "-I",
    "-B",
    "-c",
    CAPABILITY_PROBE_SCRIPT,
  ]);
  expect(JSON.parse(args?.[5] ?? "")).toEqual({
    os: "darwin",
    argv: plan,
    timeout_ms: 10_000,
  });
  for (const word of ["sudo", "launchctl", "asuser", "bsexec"])
    expect(args?.join(" ")).not.toContain(word);
});

test("C-1066: machine show records why WebKit is unavailable, and work that needs it is not placed there until a check passes", async () => {
  const root = temp();
  const store = Store.open({ dataDir: root });
  const project = "fixture",
    env = { CARDIGAN_CONFIG_DIR: root };
  try {
    store.createProject({ id: project });
    store.uow.run((tx) => {
      tx.cards.put(project, { ...card(), project_id: project });
      tx.roles.put(project, { ...role("coder"), worktree: "none" });
      tx.work_items.put(project, {
        id: id("work_item", 1),
        card_id: card().id,
        kind: "produce",
        title: "WebKit e2e",
        role_id: "coder",
        required: true,
        status: "ready",
        completion_criteria: [],
        depends_on: [],
        requirements: { capabilities: ["browser.webkit"] },
      });
    });
    configureMachinePlacement(
      store,
      root,
      env,
      await loadRunCapacityConfig({ env }),
      () => parseLaunchConfig({ providers: {}, profiles: {} }),
    );
    const machine = () => {
      const registered = store.uow.read((tx) =>
        tx.machines.get(project, "local"),
      );
      if (!registered) throw new Error("Missing fixture machine");
      return registered;
    };
    const execution: ExecutionConfig = { mode: "local", dataDir: root };
    let smoke: CapabilityProbeResult = {
      ok: false,
      output: "",
      attempted: 1,
      incomplete: false,
      unusable: true,
    };
    const probe = vi.fn(
      async (_e: ExecutionConfig, _os: string, _c: CapabilityCommand) => smoke,
    );
    const refresh = () =>
      refreshMachineObservations({
        store,
        project,
        machine: "local",
        target: () => ({ execution, machine: machine() }),
        check: async () => ({ blockers: [], launch_enabled: true }),
        catalog: () => [webkit(machine().os)],
        probe,
        now: () => now,
      });
    const select = () =>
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
            { work_item_id: id("work_item", 1), role_id: "coder" },
            ports(),
          ),
        ),
      );
    const hung = await refresh();
    expect(probe).toHaveBeenCalledWith(
      execution,
      machine().os,
      webkitSearch(machine().os),
      undefined,
    );
    expect(hung.health).toMatchObject({ status: "passed", available: true });
    expect(hung.capabilities).toEqual([]);
    expect(hung.health?.capability_failures).toEqual([
      {
        key: "browser.webkit",
        search_locations: webkitSearch(machine().os).scopes.map((s) => s.label),
        reason: WEBKIT_UNUSABLE_REASON,
      },
    ]);
    expect(select().data).toMatchObject({
      deferred: true,
      reason: expect.stringContaining("browser.webkit：未验证"),
    });
    // Not installed at all: no reason beyond where it looked.
    smoke = { ok: false, output: "", attempted: 1, incomplete: false };
    expect((await refresh()).health?.capability_failures).toEqual([
      {
        key: "browser.webkit",
        search_locations: webkitSearch(machine().os).scopes.map((s) => s.label),
      },
    ]);
    smoke = { ok: true, output: "2413" };
    const passed = await refresh();
    expect(passed.capabilities).toMatchObject([
      { key: "browser.webkit", version: "2413", available: true },
    ]);
    expect(passed.health?.capability_failures).toBeUndefined();
    expect(select().data).toMatchObject({ machine_id: "local" });
  } finally {
    store.close();
  }
});
