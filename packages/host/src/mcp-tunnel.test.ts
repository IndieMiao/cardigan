import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpsServer, type Server } from "node:https";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { MCP_BRIDGE_SOURCE } from "@cardigan/roles";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import {
  classifyTunnelExit,
  type McpTunnelBackoff,
  McpTunnels,
  mcpTunnelForward,
  mcpTunnelKey,
  mcpTunnelStatusPath,
  readMcpTunnel,
} from "./mcp-tunnel.js";
import type { RuntimeWorker } from "./runtime-workers-config.js";

type Worker = Extract<ExecutionConfig, { mode: "agent-ssh" }>;
const SSHD = "/usr/sbin/sshd";
const CONTROL = "control.example.ts.net";
const FAST: McpTunnelBackoff = { initialMs: 100, maxMs: 400, stableMs: 60_000 };

/**
 * C-1026 integration: a worker sshd that only lets the control host's key
 * listen on one loopback port, a relay sshd that only forwards to the worker,
 * the control host's HTTPS endpoint (a test CA's certificate for its name)
 * and the real Card MCP probe with the worker's hosts entry simulated.
 */
const available =
  process.platform === "linux" &&
  existsSync(SSHD) &&
  existsSync("/usr/bin/ssh") &&
  existsSync("/usr/bin/ssh-keygen") &&
  existsSync("/usr/bin/openssl") &&
  existsSync("/usr/bin/pgrep") &&
  existsSync("/usr/bin/python3");

let root = "";
let worker: Worker;
let started = false;
const servers: ChildProcess[] = [];
const closers: (() => Promise<void>)[] = [];
let listenPort = 0,
  otherPort = 0,
  controlPort = 0;
/** Every request the control host's HTTPS endpoint received. */
const seen: { authorization?: string; host?: string }[] = [];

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
const file = (name: string) => join(root, name);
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
    file(name),
  ]);
const publicKey = async (name: string) =>
  (await readFile(file(`${name}.pub`), "utf8"))
    .split(" ")
    .slice(0, 2)
    .join(" ");
const openssl = (...args: string[]) =>
  execFileSync("/usr/bin/openssl", args, { stdio: "ignore" });
/** A CA, a certificate for the control host's name it signed, and an impostor's. */
async function certificates() {
  openssl(
    ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
    ...["-nodes", "-days", "2", "-subj", "/CN=Cardigan Test CA"],
    ...["-addext", "basicConstraints=critical,CA:TRUE"],
    ...["-addext", "keyUsage=critical,keyCertSign,cRLSign"],
    ...["-keyout", file("ca.key"), "-out", file("ca.pem")],
  );
  // Python 3.13+ verifies strictly (VERIFY_X509_STRICT): a complete leaf.
  await writeFile(
    file("san.ext"),
    [
      `subjectAltName=DNS:${CONTROL}`,
      "basicConstraints=critical,CA:FALSE",
      "keyUsage=critical,digitalSignature",
      "extendedKeyUsage=serverAuth",
      "subjectKeyIdentifier=hash",
      "authorityKeyIdentifier=keyid,issuer",
      "",
    ].join("\n"),
  );
  openssl(
    ...["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
    ...["-nodes", "-subj", `/CN=${CONTROL}`],
    ...["-keyout", file("control.key"), "-out", file("control.csr")],
  );
  openssl(
    ...["x509", "-req", "-in", file("control.csr"), "-CA", file("ca.pem")],
    ...["-CAkey", file("ca.key"), "-CAcreateserial", "-days", "2"],
    ...["-extfile", file("san.ext"), "-out", file("control.pem")],
  );
  // Same name, not signed by anyone the worker trusts.
  openssl(
    ...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256"],
    ...["-nodes", "-days", "2", "-subj", `/CN=${CONTROL}`],
    ...["-addext", `subjectAltName=DNS:${CONTROL}`],
    ...["-keyout", file("impostor.key"), "-out", file("impostor.pem")],
  );
}
async function https(
  port: number,
  name: "control" | "impostor",
  record: { authorization?: string; host?: string }[],
): Promise<() => Promise<void>> {
  const server: Server = createHttpsServer(
    {
      key: await readFile(file(`${name}.key`)),
      cert: await readFile(file(`${name}.pem`)),
    },
    (request, response) => {
      record.push({
        ...(request.headers.authorization
          ? { authorization: request.headers.authorization }
          : {}),
        ...(request.headers.host ? { host: request.headers.host } : {}),
      });
      request.resume();
      request.on("end", () => {
        if (request.headers.authorization !== "Bearer worker-token") {
          response.writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": "Bearer",
          });
          response.end(JSON.stringify({ error: { code: "unauthorized" } }));
          return;
        }
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: { name: "cardigan" },
            },
          }),
        );
      });
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  return () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
}
async function sshd(name: string, port: number, extra: string[]) {
  const config = file(`sshd-${name}.conf`);
  const write = (options: string[]) =>
    writeFile(
      config,
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${file(`host-${name}`)}`,
        `AuthorizedKeysFile ${file(`authorized-${name}`)}`,
        "PidFile none",
        "UsePAM no",
        "StrictModes no",
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        ...options,
        "",
      ].join("\n"),
    );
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
  return log.includes("Server listening");
}

beforeAll(async () => {
  if (!available) return;
  root = await mkdtemp(join(tmpdir(), "cg-tunnel-"));
  for (const name of ["host-worker", "host-jump", "client", "jump-client"])
    keygen(name);
  await certificates();
  let workerPort: number, jumpPort: number;
  [workerPort, jumpPort, listenPort, otherPort, controlPort] =
    await Promise.all([
      freePort(),
      freePort(),
      freePort(),
      freePort(),
      freePort(),
    ]);
  // The documented worker line: no other forward, one loopback listen port.
  await writeFile(
    file("authorized-worker"),
    `restrict,port-forwarding,permitlisten="127.0.0.1:${listenPort}" ${await publicKey("client")}\n`,
  );
  await writeFile(
    file("authorized-jump"),
    `restrict,port-forwarding,permitopen="127.0.0.1:${workerPort}",command="/bin/false" ${await publicKey("jump-client")}\n`,
  );
  await writeFile(
    file("known-worker"),
    `worker-a ${await publicKey("host-worker")}\n`,
  );
  await writeFile(
    file("known-jump"),
    `worker-a-jump ${await publicKey("host-jump")}\n`,
  );
  for (const name of ["client", "jump-client", "known-worker", "known-jump"])
    await chmod(file(name), 0o600);
  started =
    (await sshd("worker", workerPort, [])) &&
    (await sshd("jump", jumpPort, ["AllowTcpForwarding local"]));
  closers.push(await https(controlPort, "control", seen));
  worker = {
    mode: "agent-ssh",
    dataDir: root,
    agentRoot: file("agent"),
    gid: 2001,
    machine: "worker-a",
    host: "127.0.0.1",
    port: workerPort,
    user: userInfo().username,
    identityFile: file("client"),
    knownHostsFile: file("known-worker"),
    hostKeyAlias: "worker-a",
    path: "/usr/bin:/bin",
    jump: {
      host: "127.0.0.1",
      port: jumpPort,
      user: userInfo().username,
      identityFile: file("jump-client"),
      knownHostsFile: file("known-jump"),
      hostKeyAlias: "worker-a-jump",
    },
    mcp: {
      url: `https://${CONTROL}:${listenPort}/mcp`,
      timeoutMs: 5000,
      tunnel: { host: "127.0.0.1", port: controlPort },
    },
    target: {
      project_id: "cardigan",
      machine_id: "worker-a",
      session: "cg",
      generation: "one",
      fingerprint: "f".repeat(64),
    },
  };
}, 60_000);
afterAll(async () => {
  for (const close of closers) await close();
  for (const child of servers) child.kill("SIGTERM");
  if (root) await rm(root, { recursive: true, force: true });
});

const supervisors: McpTunnels[] = [];
afterEach(async () => {
  for (const s of supervisors.splice(0)) await s.stop();
});
const binding = (execution: Worker): RuntimeWorker => ({
  machine_id: "worker-a",
  project_id: "cardigan",
  os: "darwin",
  arch: "arm64",
  session: "cg",
  generation: "one",
  execution,
});
function supervise(execution = worker) {
  const s = new McpTunnels({
    dataDir: root,
    workers: () => [binding(execution)],
    backoff: FAST,
  });
  supervisors.push(s);
  s.sync();
  return s;
}
async function until<T>(read: () => T, ok: (value: T) => boolean) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = read();
    if (ok(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const state = (execution = worker) => readMcpTunnel(execution);

/**
 * The real Card MCP probe (the code the Codex bridge, launch preflight and
 * machine check run), as the worker runs it: the control host's name resolves
 * to the loopback (the hosts entry) and the system trust is the test CA.
 */
function mcpProbe(token: string) {
  const hosts = [
    "import socket, ssl",
    "_resolve = socket.getaddrinfo",
    `socket.getaddrinfo = lambda host, *a, **k: _resolve('127.0.0.1' if host == ${JSON.stringify(CONTROL)} else host, *a, **k)`,
    // Every Python verifies like 3.13+, whichever one runs the test.
    "_context = ssl.create_default_context",
    "def _strict(*a, **k):",
    "    c = _context(*a, **k)",
    "    c.verify_flags |= ssl.VERIFY_X509_STRICT",
    "    return c",
    "ssl.create_default_context = _strict",
  ].join("\n");
  return new Promise<string>((resolve) => {
    const child = spawn(
      "/usr/bin/python3",
      ["-I", "-B", "-c", `${hosts}\n${MCP_BRIDGE_SOURCE}`, "probe"],
      {
        env: { PATH: "/usr/bin:/bin", SSL_CERT_FILE: file("ca.pem") },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.once("close", () => resolve(out.trim()));
    child.stdin.end(
      JSON.stringify({
        url: worker.mcp?.url,
        timeoutMs: 5000,
        authenticate: true,
        token,
      }),
    );
  });
}

test.skipIf(!available)(
  "the tunnel carries the worker's MCP call to the control host, whose own certificate ends TLS",
  async () => {
    expect(started).toBe(true);
    seen.length = 0;
    const s = supervise();
    expect(await until(state, (v) => v?.state === "up")).toMatchObject({
      state: "up",
    });
    expect(s.statuses()).toEqual([
      expect.objectContaining({
        project_id: "cardigan",
        machine_id: "worker-a",
      }),
    ]);
    expect(await mcpProbe("worker-token")).toBe("ok");
    // The request arrived intact at the control host's HTTPS endpoint, under
    // the URL's own name and port: the tunnel only moved encrypted bytes.
    expect(seen).toEqual([
      {
        authorization: "Bearer worker-token",
        host: `${CONTROL}:${listenPort}`,
      },
    ]);
    // The supervisor's record is private to the control host account.
    expect(statSync(mcpTunnelStatusPath(root)).mode & 0o777).toBe(0o600);
  },
  60_000,
);

test.skipIf(!available)(
  "a hijacked loopback port: the tunnel is never reported up and the MCP client refuses the impostor before sending the Token",
  async () => {
    expect(started).toBe(true);
    // Another account on the worker took the port while no tunnel held it.
    const stolen: { authorization?: string; host?: string }[] = [];
    const release = await https(listenPort, "impostor", stolen);
    try {
      supervise();
      const failed = await until(
        state,
        (v) => v?.state === "retrying" && v.attempts >= 2,
      );
      expect(failed).toMatchObject({
        state: "retrying",
        failure: "tunnel_forward_failed",
      });
      expect(await mcpProbe("worker-token")).toBe("mcp_tls_failed");
      expect(stolen).toEqual([]);
    } finally {
      await release();
    }
    // Once the port is free again the tunnel reconnects by itself.
    expect(await until(state, (v) => v?.state === "up")).toMatchObject({
      state: "up",
    });
    expect(await mcpProbe("worker-token")).toBe("ok");
  },
  60_000,
);

test.skipIf(!available)(
  "a dropped session reconnects, and the worker only lets it listen on its own port",
  async () => {
    expect(started).toBe(true);
    supervise();
    await until(state, (v) => v?.state === "up");
    // Kill the tunnel's SSH client as a network failure would end it.
    const pids = execFileSync(
      "/usr/bin/pgrep",
      ["-f", `127.0.0.1:${listenPort}:127.0.0.1:${controlPort}`],
      { encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .map(Number);
    for (const pid of pids) process.kill(pid, "SIGKILL");
    expect(await until(state, (v) => v?.state === "retrying")).toMatchObject({
      state: "retrying",
      failure: "tunnel_dropped",
    });
    expect(await until(state, (v) => v?.state === "up")).toMatchObject({
      state: "up",
    });

    // permitlisten: any other port is refused by the worker's sshd.
    const elsewhere: Worker = {
      ...worker,
      mcp: {
        url: `https://${CONTROL}:${otherPort}/mcp`,
        timeoutMs: 5000,
        tunnel: { host: "127.0.0.1", port: controlPort },
      },
    };
    await supervisors.splice(0)[0]?.stop();
    supervise(elsewhere);
    expect(
      await until(
        () => state(elsewhere),
        (v) => v?.state === "retrying",
      ),
    ).toMatchObject({ state: "retrying", failure: "tunnel_forward_failed" });
  },
  60_000,
);

// Supervisor bookkeeping with a stand-in ssh: no OpenSSH needed.
const fake = (script: string) => async () => ({
  file: process.execPath,
  args: ["-e", script],
});
const UP = `process.stderr.write("debug1: remote forward success for: listen 127.0.0.1:1, connect x:1\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`;
const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "cg-tunnel-unit-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const execution: Worker = {
    mode: "agent-ssh",
    dataDir: dir,
    agentRoot: "/workers/a",
    gid: 2001,
    machine: "worker-a",
    host: "worker-a.invalid",
    port: 22,
    user: "cg_a",
    identityFile: "/private/identity",
    knownHostsFile: "/private/known",
    hostKeyAlias: "worker-a",
    jump: {
      host: "relay.invalid",
      port: 22,
      user: "relay",
      identityFile: "/private/jump",
      knownHostsFile: "/private/jump-known",
      hostKeyAlias: "worker-a-jump",
    },
    mcp: {
      url: `https://${CONTROL}:18443/mcp`,
      timeoutMs: 5000,
      tunnel: { host: CONTROL, port: 443 },
    },
    target: {
      project_id: "cardigan",
      machine_id: "worker-a",
      session: "cg",
      generation: "one",
      fingerprint: "f".repeat(64),
    },
  };
  return { dir, execution };
};

test("the forward follows the URL's port; no relay or no tunnel means no tunnel at all", async () => {
  const { execution } = await fixture();
  expect(mcpTunnelForward(execution)).toEqual({
    listenPort: 18443,
    targetHost: CONTROL,
    targetPort: 443,
  });
  const { jump: _, ...direct } = execution;
  expect(mcpTunnelForward(direct)).toBeUndefined();
  expect(readMcpTunnel(direct)).toBeUndefined();
  const plain = {
    ...execution,
    mcp: { url: execution.mcp?.url ?? "", timeoutMs: 1 },
  };
  expect(mcpTunnelKey(plain)).toBeUndefined();
  expect(mcpTunnelKey(execution)).not.toBe(
    mcpTunnelKey({
      ...execution,
      mcp: {
        ...(execution.mcp as NonNullable<Worker["mcp"]>),
        url: `https://${CONTROL}:18444/mcp`,
      },
    }),
  );
});

test("stderr is classified into fixed codes", () => {
  expect(
    classifyTunnelExit(
      "Error: remote port forwarding failed for listen port 18443\n",
      false,
    ),
  ).toBe("tunnel_forward_failed");
  expect(classifyTunnelExit("Permission denied (publickey).\n", false)).toBe(
    "tunnel_connect_failed",
  );
  expect(
    classifyTunnelExit(
      "kex_exchange_identification: Connection closed by remote host\n",
      false,
    ),
  ).toBe("tunnel_connect_failed");
  expect(classifyTunnelExit("Timeout, server not responding.\n", true)).toBe(
    "tunnel_dropped",
  );
  expect(classifyTunnelExit("", false)).toBe("tunnel_failed");
});

test("a record that is not this binding's live supervisor's is never read as up", async () => {
  const { dir, execution } = await fixture();
  const s = new McpTunnels({
    dataDir: dir,
    workers: () => [binding(execution)],
    command: fake(UP),
    backoff: FAST,
  });
  supervisors.push(s);
  expect(readMcpTunnel(execution)).toEqual({ state: "stopped" });
  s.sync();
  expect(
    await until(
      () => readMcpTunnel(execution),
      (v) => v?.state === "up",
    ),
  ).toMatchObject({ state: "up" });
  // Another configuration, another binding, a dead or stale owner.
  const moved = {
    ...execution,
    mcp: {
      ...(execution.mcp as NonNullable<Worker["mcp"]>),
      url: `https://${CONTROL}:18444/mcp`,
    },
  };
  expect(readMcpTunnel(moved)).toEqual({ state: "stopped" });
  expect(
    readMcpTunnel({
      ...execution,
      target: {
        ...(execution.target as NonNullable<Worker["target"]>),
        machine_id: "worker-b",
      },
    }),
  ).toEqual({ state: "stopped" });
  expect(readMcpTunnel(execution, { alive: () => false })).toEqual({
    state: "stopped",
  });
  expect(readMcpTunnel(execution, { now: Date.now() + 10 * 60_000 })).toEqual({
    state: "stopped",
  });
  // A file others may write is not evidence.
  await chmod(mcpTunnelStatusPath(dir), 0o644);
  expect(readMcpTunnel(execution)).toEqual({ state: "stopped" });
  await chmod(mcpTunnelStatusPath(dir), 0o600);
  // Stopping the supervisor ends the session and clears the record.
  await s.stop();
  expect(readMcpTunnel(execution)).toEqual({ state: "stopped" });
  expect(
    JSON.parse(await readFile(mcpTunnelStatusPath(dir), "utf8")).tunnels,
  ).toEqual([]);
});

test("failures back off and a changed or removed binding restarts or stops its tunnel", async () => {
  const { dir, execution } = await fixture();
  let bindings = [binding(execution)];
  let broken = false;
  const commands: number[] = [];
  const s = new McpTunnels({
    dataDir: dir,
    workers: () => {
      if (broken) throw new Error("Runtime worker configuration invalid");
      return bindings;
    },
    command: async (_, forward) => {
      commands.push(forward.listenPort);
      return {
        file: process.execPath,
        args: [
          "-e",
          forward.listenPort === 18443
            ? `process.stderr.write("Error: remote port forwarding failed for listen port 18443\\n"); process.exit(255)`
            : UP,
        ],
      };
    },
    backoff: FAST,
  });
  supervisors.push(s);
  s.sync();
  const failing = await until(
    () => readMcpTunnel(execution),
    (v) => v?.state === "retrying" && v.attempts >= 3,
  );
  expect(failing).toMatchObject({
    state: "retrying",
    failure: "tunnel_forward_failed",
  });
  // The binding moves to another port: the old tunnel stops, a new one runs.
  const moved = {
    ...execution,
    mcp: {
      ...(execution.mcp as NonNullable<Worker["mcp"]>),
      url: `https://${CONTROL}:18444/mcp`,
    },
  };
  bindings = [binding(moved)];
  s.sync();
  expect(
    await until(
      () => readMcpTunnel(moved),
      (v) => v?.state === "up",
    ),
  ).toMatchObject({ state: "up" });
  const tried = commands.length;
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(commands.slice(tried)).toEqual([]);
  // An unreadable configuration keeps what runs; an empty one stops it.
  broken = true;
  s.sync();
  expect(readMcpTunnel(moved)).toMatchObject({ state: "up" });
  broken = false;
  bindings = [];
  s.sync();
  expect(s.statuses()).toEqual([]);
  expect(readMcpTunnel(moved)).toEqual({ state: "stopped" });
});
