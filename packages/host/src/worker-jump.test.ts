import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import {
  agentProcessCommand,
  type ExecutionConfig,
} from "@cardigan/runtime-herdr";
import { afterAll, beforeAll, expect, test } from "vitest";
import { classifyJumpError, probeWorkerJump } from "./worker-jump.js";
import { workerReadiness } from "./worker-readiness.js";

type Worker = Extract<ExecutionConfig, { mode: "agent-ssh" }>;
const SSHD = "/usr/sbin/sshd";

/**
 * C-1025 integration: two unprivileged OpenSSH servers on loopback, a worker
 * and a relay that may only forward to the worker's port (and one dead port).
 * Without OpenSSH's server binary the classification tests below still run.
 */
const available =
  process.platform === "linux" &&
  existsSync(SSHD) &&
  existsSync("/usr/bin/ssh") &&
  existsSync("/usr/bin/ssh-keygen");

let root = "";
let worker: Worker;
const servers: ChildProcess[] = [];
let workerPort = 0,
  jumpPort = 0,
  deadPort = 0,
  closedPort = 0;
let started = false;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
const keygen = (name: string) =>
  execFileSync("/usr/bin/ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-C",
    "",
    "-f",
    join(root, name),
  ]);
const publicKey = async (name: string) =>
  (await readFile(join(root, `${name}.pub`), "utf8"))
    .split(" ")
    .slice(0, 2)
    .join(" ");
async function sshd(name: string, port: number, extra: string[]) {
  const config = join(root, `sshd-${name}.conf`);
  const write = (options: string[]) =>
    writeFile(
      config,
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${join(root, `host-${name}`)}`,
        `AuthorizedKeysFile ${join(root, `authorized-${name}`)}`,
        "PidFile none",
        "UsePAM no",
        "StrictModes no",
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        ...options,
        "",
      ].join("\n"),
    );
  // OpenSSH 9.8+ refuses a source after the deliberate failures below
  // (PerSourcePenalties); older servers do not know the option.
  await write([...extra, "PerSourcePenalties no"]);
  try {
    execFileSync(SSHD, ["-t", "-f", config], { stdio: "ignore" });
  } catch {
    await write(extra);
  }
  const child = spawn(SSHD, ["-D", "-e", "-f", config], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  servers.push(child);
  let log = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    log += chunk.toString();
  });
  const deadline = Date.now() + 10_000;
  while (!log.includes("Server listening") && Date.now() < deadline) {
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { ok: log.includes("Server listening"), log: () => log };
}
let jumpLog: () => string = () => "";

beforeAll(async () => {
  if (!available) return;
  root = await mkdtemp(join(tmpdir(), "cg-jump-"));
  for (const name of [
    "host-worker",
    "host-jump",
    "host-other",
    "client",
    "jump-client",
    "stranger",
  ])
    keygen(name);
  [workerPort, jumpPort, deadPort, closedPort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
    freePort(),
  ]);
  await writeFile(join(root, "authorized-worker"), await publicKey("client"));
  await writeFile(
    join(root, "authorized-jump"),
    `restrict,port-forwarding,permitopen="127.0.0.1:${workerPort}",permitopen="127.0.0.1:${deadPort}",command="/bin/false" ${await publicKey("jump-client")}\n`,
  );
  await writeFile(
    join(root, "known-worker"),
    `worker-a ${await publicKey("host-worker")}\n`,
  );
  await writeFile(
    join(root, "known-jump"),
    `worker-a-jump ${await publicKey("host-jump")}\n`,
  );
  await writeFile(
    join(root, "known-wrong"),
    `worker-a ${await publicKey("host-other")}\nworker-a-jump ${await publicKey("host-other")}\n`,
  );
  for (const file of [
    "client",
    "jump-client",
    "stranger",
    "known-worker",
    "known-jump",
    "known-wrong",
  ])
    await chmod(join(root, file), 0o600);
  const w = await sshd("worker", workerPort, []);
  const j = await sshd("jump", jumpPort, ["AllowTcpForwarding local"]);
  jumpLog = j.log;
  started = w.ok && j.ok;
  worker = {
    mode: "agent-ssh",
    dataDir: join(root, "data"),
    agentRoot: join(root, "agent"),
    gid: 2001,
    machine: "worker-a",
    host: "127.0.0.1",
    port: workerPort,
    user: userInfo().username,
    identityFile: join(root, "client"),
    knownHostsFile: join(root, "known-worker"),
    hostKeyAlias: "worker-a",
    path: "/usr/bin:/bin",
    jump: {
      host: "127.0.0.1",
      port: jumpPort,
      user: userInfo().username,
      identityFile: join(root, "jump-client"),
      knownHostsFile: join(root, "known-jump"),
      hostKeyAlias: "worker-a-jump",
    },
  };
}, 30_000);
afterAll(async () => {
  for (const child of servers) child.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

const run = (command: { file: string; args: readonly string[] }) =>
  new Promise<{ code: number | null; stdout: string }>((resolve) => {
    const child = spawn(command.file, command.args, {
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.once("close", (code) => resolve({ code, stdout }));
  });
const accepted = () => jumpLog().match(/Accepted publickey/gu)?.length ?? 0;

test.skipIf(!available)(
  "a worker command goes through the relay; both host keys are pinned and either mismatch refuses the connection",
  async (ctx) => {
    if (!started) ctx.skip();
    const before = accepted();
    const ok = await run(await agentProcessCommand(worker, ["echo", "via"]));
    expect(ok).toEqual({ code: 0, stdout: "via\n" });
    expect(accepted()).toBe(before + 1);

    // The worker's own key is still checked through the relay.
    const wrongWorker = await run(
      await agentProcessCommand(
        { ...worker, knownHostsFile: join(root, "known-wrong") },
        ["echo", "via"],
      ),
    );
    expect(wrongWorker).toEqual({ code: 255, stdout: "" });
    // The relay's key is pinned on its own; nothing reaches the worker.
    const relayed = accepted();
    const wrongJump = await run(
      await agentProcessCommand(
        {
          ...worker,
          jump: {
            ...(worker.jump as NonNullable<Worker["jump"]>),
            knownHostsFile: join(root, "known-wrong"),
          },
        },
        ["echo", "via"],
      ),
    );
    expect(wrongJump).toEqual({ code: 255, stdout: "" });
    expect(accepted()).toBe(relayed);
  },
  60_000,
);

test.skipIf(!available)(
  "the relay probe names the broken relay leg instead of the worker",
  async (ctx) => {
    if (!started) ctx.skip();
    const jump = worker.jump as NonNullable<Worker["jump"]>;
    const ok = await probeWorkerJump(worker);
    expect(ok.ok).toBe(true);
    const cases: [Partial<Worker>, string][] = [
      [
        { jump: { ...jump, knownHostsFile: join(root, "known-wrong") } },
        "jump_host_key_mismatch",
      ],
      [
        { jump: { ...jump, identityFile: join(root, "stranger") } },
        "jump_auth_failed",
      ],
      [{ jump: { ...jump, port: closedPort } }, "jump_unreachable"],
      [{ port: closedPort }, "jump_forward_denied"],
      [{ port: deadPort }, "jump_target_unreachable"],
    ];
    for (const [change, code] of cases)
      expect(await probeWorkerJump({ ...worker, ...change })).toEqual({
        ok: false,
        code,
      });
  },
  60_000,
);

test.skipIf(!available)(
  "a machine check reports the relay's reason code, and worker_unreachable only when the relay works",
  async (ctx) => {
    if (!started) ctx.skip();
    const jump = worker.jump as NonNullable<Worker["jump"]>;
    const checked: Worker = {
      ...worker,
      target: {
        project_id: "fixture",
        machine_id: "worker-a",
        session: "fixture",
        generation: "one",
        fingerprint: "a".repeat(64),
      },
      gitHelper: { python: "/usr/bin/python3", path: "/opt/x/worker-git.py" },
      fileHelper: {
        python: "/usr/bin/python3",
        path: "/opt/x/worker-files.py",
      },
    };
    // Relay fine, the worker's own key wrong: the worker is the one at fault.
    expect(
      await workerReadiness({
        ...checked,
        knownHostsFile: join(root, "known-wrong"),
      }),
    ).toEqual(["worker_unreachable"]);
    expect(
      await workerReadiness({
        ...checked,
        jump: { ...jump, identityFile: join(root, "stranger") },
      }),
    ).toEqual(["jump_auth_failed"]);
    expect(
      await workerReadiness({
        ...checked,
        jump: { ...jump, port: closedPort },
      }),
    ).toEqual(["jump_unreachable"]);
  },
  60_000,
);

test("ssh diagnostics map to fixed relay reason codes", () => {
  expect(classifyJumpError("Host key verification failed.\r\n")).toBe(
    "jump_host_key_mismatch",
  );
  expect(
    classifyJumpError(
      "No ED25519 host key is known for x-jump and you have requested strict checking.",
    ),
  ).toBe("jump_host_key_mismatch");
  expect(classifyJumpError("relay@dmit: Permission denied (publickey).")).toBe(
    "jump_auth_failed",
  );
  expect(
    classifyJumpError(
      "channel 0: open failed: administratively prohibited: open failed\r\nstdio forwarding failed",
    ),
  ).toBe("jump_forward_denied");
  expect(
    classifyJumpError(
      "channel 0: open failed: connect failed: Connection refused\r\nstdio forwarding failed",
    ),
  ).toBe("jump_target_unreachable");
  for (const text of [
    "ssh: connect to host 192.0.2.1 port 22: Connection timed out",
    "ssh: connect to host 127.0.0.1 port 2: Connection refused",
    "ssh: Could not resolve hostname relay.invalid: Name or service not known",
    "kex_exchange_identification: Connection closed by remote host",
  ])
    expect(classifyJumpError(text)).toBe("jump_unreachable");
  expect(classifyJumpError("")).toBe("jump_failed");
});
