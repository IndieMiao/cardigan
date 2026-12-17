import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  agentCoreCommand,
  agentJumpProbeCommand,
  agentProcessCommand,
  agentReceivePack,
  agentSshCommand,
  agentTunnelCommand,
  agentUploadPack,
  mirrorReceivePack,
  validateSshConfig,
} from "./agent-ssh.js";
import { type ExecutionConfig, shellQuote } from "./execution.js";

type Worker = Extract<ExecutionConfig, { mode: "agent-ssh" }>;
let root: string, worker: Worker;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cg-ssh-jump-"));
  for (const name of ["key", "known", "jump-key", "jump-known"])
    await writeFile(join(root, name), "fixture-only", { mode: 0o600 });
  worker = {
    mode: "agent-ssh",
    dataDir: join(root, "data"),
    agentRoot: join(root, "agent"),
    gid: 2001,
    machine: "cg-mac",
    host: "mac-mini-2",
    port: 22,
    user: "cg_cardigan",
    identityFile: join(root, "key"),
    knownHostsFile: join(root, "known"),
    hostKeyAlias: "mac-mini-2",
    path: "/usr/bin:/bin",
    jump: {
      host: "relay.example.test",
      port: 2222,
      user: "cardigan-relay",
      identityFile: join(root, "jump-key"),
      knownHostsFile: join(root, "jump-known"),
      hostKeyAlias: "mac-mini-2-jump",
    },
  };
});
afterEach(() => rm(root, { recursive: true, force: true }));

const relayLeg = (target = "mac-mini-2:22") => [
  "ssh",
  "-F",
  "/dev/null",
  "-i",
  join(root, "jump-key"),
  ...[
    "BatchMode=yes",
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    "ForwardAgent=no",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "StrictHostKeyChecking=yes",
    `UserKnownHostsFile=${join(root, "jump-known")}`,
    "GlobalKnownHostsFile=/dev/null",
    "HostKeyAlias=mac-mini-2-jump",
    "HostKeyAlgorithms=ssh-ed25519",
    "ConnectTimeout=10",
    "ProxyCommand=none",
    "ServerAliveInterval=15",
    "ServerAliveCountMax=3",
  ].flatMap((option) => ["-o", option]),
  "-p",
  "2222",
  "-W",
  target,
  "--",
  "cardigan-relay@relay.example.test",
];
const proxy = (target?: string) =>
  `ProxyCommand=${relayLeg(target).map(shellQuote).join(" ")}`;

test("every SSH entry to a relayed worker carries one pinned relay leg and keeps the worker's own pin", async () => {
  const process = await agentProcessCommand(worker, ["true"]);
  const entries = [
    process.args,
    (await agentJumpProbeCommand(worker)).args,
    [agentSshCommand(worker)],
    [
      agentCoreCommand(
        {
          ...worker,
          macosCore: {
            python: "/opt/homebrew/bin/python3",
            retiredLaunchdLabel: "dev.cardigan.cardigan",
          },
        },
        "cg",
      ),
    ],
    [await agentUploadPack(worker, join(worker.agentRoot, "repos", "p"))],
    [await agentReceivePack(worker, join(worker.agentRoot, "repos", "p"))],
    [await mirrorReceivePack(worker, join(worker.agentRoot, "repos", "p"))],
  ];
  // The streaming entry: worker pin, then the relay, then the worker address.
  const at = process.args.indexOf(proxy());
  expect(at).toBeGreaterThan(0);
  expect(process.args.filter((a) => a.startsWith("ProxyCommand="))).toEqual([
    proxy(),
  ]);
  expect(process.args).toContain("StrictHostKeyChecking=yes");
  expect(process.args).toContain(`UserKnownHostsFile=${join(root, "known")}`);
  expect(process.args).toContain("HostKeyAlias=mac-mini-2");
  expect(process.args.slice(at + 1, at + 5)).toEqual([
    "-p",
    "22",
    "--",
    "cg_cardigan@mac-mini-2",
  ]);
  // The probe is exactly the relay leg itself.
  expect(["ssh", ...(entries[1] ?? [])]).toEqual(relayLeg());
  // Shell-built entries (hc --via, Git pack services) quote the same option.
  expect(entries[2]?.[0]).toContain(` ${shellQuote(proxy())} `);
  for (const entry of entries.slice(3)) {
    // The worker's proxy, and the relay leg's own `ProxyCommand=none`.
    expect(entry[0]?.match(/ProxyCommand=/gu)).toHaveLength(2);
    expect(entry[0]?.match(/ProxyCommand=none/gu)).toHaveLength(1);
    expect(entry[0]).toContain("mac-mini-2:22");
    expect(entry[0]).toContain("HostKeyAlias=mac-mini-2-jump");
    expect(entry[0]).toContain("cardigan-relay@relay.example.test");
  }
});

test("an IPv6 worker address is bracketed for the relay's forward", async () => {
  const { args } = await agentProcessCommand({ ...worker, host: "fd7a::2" }, [
    "true",
  ]);
  expect(args).toContain(proxy("[fd7a::2]:22"));
});

test("without a relay the SSH entry has no proxy at all", async () => {
  const { jump: _, ...direct } = worker;
  const { args } = await agentProcessCommand(direct, ["true"]);
  expect(args.some((a) => a.startsWith("ProxyCommand"))).toBe(false);
  await expect(agentJumpProbeCommand(direct)).rejects.toThrow(/No SSH jump/);
});

test.each([
  ["a %-token host", { host: "relay%h" }],
  ["a user with a space", { user: "relay user" }],
  ["port 0", { port: 0 }],
  ["a relative key", { identityFile: "jump-key" }],
  ["an expanding known_hosts path", { knownHostsFile: "/tmp/$HOME/known" }],
  ["the worker's own key", { identityFile: "WORKER_KEY" }],
  ["the worker's host key alias", { hostKeyAlias: "mac-mini-2" }],
  ["one file as key and known_hosts", { knownHostsFile: "JUMP_KEY" }],
])("a relay with %s is refused before any command", async (_, change) => {
  const jump = Object.fromEntries(
    Object.entries({ ...worker.jump, ...change }).map(([k, v]) => [
      k,
      v === "WORKER_KEY"
        ? worker.identityFile
        : v === "JUMP_KEY"
          ? worker.jump?.identityFile
          : v,
    ]),
  ) as unknown as NonNullable<Worker["jump"]>;
  const bad = { ...worker, jump };
  expect(() => validateSshConfig(bad)).toThrow(/jump/);
  expect(() => agentSshCommand(bad)).toThrow(/jump/);
  await expect(agentProcessCommand(bad, ["true"])).rejects.toThrow(/jump/);
});

test("the relay's key files are held to the same private-file rule", async () => {
  await chmod(join(root, "jump-known"), 0o644);
  await expect(agentProcessCommand(worker, ["true"])).rejects.toThrow(/0600/);
  await chmod(join(root, "jump-known"), 0o600);
  await chmod(join(root, "jump-key"), 0o640);
  await expect(agentJumpProbeCommand(worker)).rejects.toThrow(/0600/);
});

test.skipIf(!existsSync("/usr/bin/ssh"))(
  "OpenSSH parses the relay as the worker connection's proxy command, unexpanded",
  async () => {
    const { args } = await agentProcessCommand(worker, ["true"]);
    const config = execFileSync(
      "/usr/bin/ssh",
      ["-G", ...args.slice(0, args.indexOf("--") + 2)],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } },
    );
    const line = config.split("\n").find((l) => l.startsWith("proxycommand "));
    expect(line).toBe(`proxycommand ${relayLeg().map(shellQuote).join(" ")}`);
    expect(config).toContain("hostkeyalias mac-mini-2\n");
    expect(config).toContain("stricthostkeychecking true\n");
  },
);

const forward = {
  listenPort: 18443,
  targetHost: "control.example.ts.net",
  targetPort: 443,
};
test("C-1026: the MCP tunnel is the pinned relayed entry plus exactly one loopback reverse forward", async () => {
  const { file, args } = await agentTunnelCommand(worker, forward);
  expect(file).toBe("ssh");
  expect(args.filter((a) => a === "-R")).toHaveLength(1);
  expect(args[args.indexOf("-R") + 1]).toBe(
    "127.0.0.1:18443:control.example.ts.net:443",
  );
  expect(args).toContain("ExitOnForwardFailure=yes");
  expect(args).not.toContain("ClearAllForwardings=yes");
  expect(args).not.toContain("-N");
  expect(args.filter((a) => a.startsWith("ProxyCommand="))).toEqual([proxy()]);
  expect(args).toContain("StrictHostKeyChecking=yes");
  expect(args).toContain("HostKeyAlias=mac-mini-2");
  // The session lives exactly as long as its stdin.
  expect(args.slice(args.indexOf("--") + 1)).toEqual([
    "cg_cardigan@mac-mini-2",
    `${shellQuote("env")} ${shellQuote("-i")} ${shellQuote("PATH=/usr/bin:/bin")} ${shellQuote("cat")}`,
  ]);
  // Every other entry still clears forwardings.
  expect((await agentProcessCommand(worker, ["true"])).args).toContain(
    "ClearAllForwardings=yes",
  );
});

test.each([
  ["a privileged listen port", { listenPort: 443 }],
  ["listen port 0", { listenPort: 0 }],
  ["a fractional port", { listenPort: 18443.5 }],
  ["target port 0", { targetPort: 0 }],
  ["a %-token target", { targetHost: "%h" }],
  ["a target with a colon", { targetHost: "fd7a::1" }],
  ["a target with a space", { targetHost: "a b" }],
])("C-1026: a tunnel with %s is refused", async (_, change) => {
  await expect(
    agentTunnelCommand(worker, { ...forward, ...change }),
  ).rejects.toThrow(/tunnel/);
});

test.skipIf(!existsSync("/usr/bin/ssh"))(
  "C-1026: OpenSSH reads the tunnel's forward and keeps the relay as its proxy",
  async () => {
    const { args } = await agentTunnelCommand(worker, forward);
    const config = execFileSync(
      "/usr/bin/ssh",
      ["-G", ...args.slice(0, args.indexOf("--") + 2)],
      { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } },
    );
    expect(config).toContain(
      "remoteforward [127.0.0.1]:18443 [control.example.ts.net]:443\n",
    );
    expect(config).not.toContain("localforward");
    expect(config).toContain("exitonforwardfailure yes\n");
    expect(config).toContain("clearallforwardings no\n");
    expect(config.split("\n").find((l) => l.startsWith("proxycommand "))).toBe(
      `proxycommand ${relayLeg().map(shellQuote).join(" ")}`,
    );
  },
);
