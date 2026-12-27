import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import type { Machine } from "@cardigan/domain";
import { parseWorkerEnvironment } from "@cardigan/roles";
import {
  type ExecutionConfig,
  type SshJump,
  validateSshConfig,
  workerPublishLimits,
} from "@cardigan/runtime-herdr";
import { parse } from "yaml";
import { WorkerMcpError, workerMcpConfig } from "./worker-mcp.js";

export interface RuntimeWorker {
  readonly machine_id: string;
  readonly project_id: string;
  readonly os: Machine["os"];
  readonly arch: string;
  readonly session: string;
  readonly generation: string;
  /** Operator opt-in in the private control-host file; never an Agent input. */
  readonly allow_remote_launch?: boolean;
  readonly execution: Extract<ExecutionConfig, { mode: "agent-ssh" }>;
}
/** Placement and launch compare the normalized private binding to the registry identically. */
export function matchesWorkerPlatform(
  machine: Machine,
  worker: RuntimeWorker,
): boolean {
  return machine.os === worker.os && machine.arch === worker.arch;
}

export const runtimeWorkersPath = (env: NodeJS.ProcessEnv = process.env) =>
  join(
    env.CARDIGAN_CONFIG_DIR ?? join(homedir(), ".config", "cardigan"),
    "runtime-workers.yaml",
  );

/** Tailscale Serve preserves Host; never derive this fence from forwarded headers. */
export function runtimeWorkerMcpHosts(
  workers: readonly RuntimeWorker[],
  projectId: string,
): string[] {
  return [
    ...new Set(
      workers
        .filter(
          (worker) =>
            worker.project_id === projectId && worker.machine_id !== "local",
        )
        .flatMap((worker) =>
          worker.execution.mcp
            ? [
                new URL(
                  workerMcpConfig(
                    worker.execution.mcp.url,
                    worker.execution.mcp.timeoutMs,
                  ).url,
                ).host,
              ]
            : [],
        ),
    ),
  ];
}
const invalid = (): never => {
  throw new Error("Runtime worker configuration invalid");
};
function object(value: unknown, keys: string): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.split(" ").includes(key))
  )
    return invalid();
  return value as Record<string, unknown>;
}
function cooldown(value: unknown) {
  const { failures, duration_ms } = object(value, "failures duration_ms");
  if (
    typeof failures !== "number" ||
    !Number.isSafeInteger(failures) ||
    failures <= 0 ||
    typeof duration_ms !== "number" ||
    !Number.isSafeInteger(duration_ms) ||
    duration_ms <= 0 ||
    duration_ms > 2147483647
  )
    return invalid();
  return { failures, duration_ms };
}
// C-784: an idle worker keeps an observed preparation for at most a year.
function evidenceTtl(value: unknown) {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > 366 * 86_400_000
  )
    return invalid();
  return value;
}
const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : invalid();
const str = (value: unknown): string =>
  typeof value === "string" && value.length > 0 ? value : invalid();
const id = (value: unknown): string => {
  const text = str(value);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(text) ? text : invalid();
};
const path = (value: unknown): string => {
  const text = str(value);
  return /^\/[A-Za-z0-9._/-]+$/u.test(text) &&
    posix.normalize(text) === text &&
    text !== "/" &&
    !text.endsWith("/")
    ? text
    : invalid();
};
/** C-1025: the optional relay a remote machine is dialed through. */
function sshJump(value: unknown): SshJump {
  const j = object(
    value,
    "host port user identity_file known_hosts_file host_key_alias",
  );
  if (!Number.isInteger(j.port)) return invalid();
  return {
    host: str(j.host),
    port: j.port as number,
    user: str(j.user),
    identityFile: path(j.identity_file),
    knownHostsFile: path(j.known_hosts_file),
    hostKeyAlias: str(j.host_key_alias),
  };
}
/**
 * C-1026: a relayed binding may carry its Card MCP connection over a
 * control-host-owned SSH reverse forward. The worker maps the control host's
 * name to its loopback, so the URL keeps that name (and its certificate) and
 * only its port is the worker's loopback port: an explicit, unprivileged
 * port, one per binding on the machine. The control host dials `target_host`
 * (default: the URL's own name) on `target_port` (default 443).
 */
function mcpWithTunnel(
  mcp: { url: string; timeoutMs: number },
  value: unknown,
  jump: SshJump | undefined,
  ports: Set<number>,
) {
  if (value === undefined) return mcp;
  const t = object(value, "target_host target_port");
  const url = new URL(mcp.url);
  const port = Number(url.port);
  const targetPort = t.target_port ?? 443;
  const host = t.target_host === undefined ? url.hostname : str(t.target_host);
  if (
    !jump ||
    !Number.isInteger(port) ||
    port < 1024 ||
    ports.has(port) ||
    !Number.isInteger(targetPort) ||
    (targetPort as number) < 1 ||
    (targetPort as number) > 65535 ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(host)
  )
    return invalid();
  ports.add(port);
  return { ...mcp, tunnel: { host, port: targetPort as number } };
}
const overlaps = (a: string, b: string) =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Private control-host input, unrelated to project files or merge-gate.yaml. */
export function parseRuntimeWorkers(
  value: unknown,
  dataDir: string,
): readonly RuntimeWorker[] {
  try {
    const raw = object(value, "version machines");
    if (raw.version !== 1) return invalid();
    const workers: RuntimeWorker[] = [];
    const machines = new Set<string>(),
      endpoints = new Set<string>(),
      aliases = new Set<string>();
    for (const entry of list(raw.machines)) {
      const m = object(
        entry,
        "id os arch host port identity_file known_hosts_file host_key_alias jump projects",
      );
      const machine_id = id(m.id),
        host = str(m.host);
      const jump = m.jump === undefined ? undefined : sshJump(m.jump);
      const direct = ["localhost", "127.0.0.1", "::1"].includes(
        host.toLowerCase(),
      )
        ? "loopback"
        : host.toLowerCase();
      // Through a relay the host is resolved by the relay: one endpoint per relay.
      const endpoint = jump
        ? `${jump.host.toLowerCase()}:${jump.port}>${direct}:${String(m.port)}`
        : direct;
      if (machines.has(machine_id) || endpoints.has(endpoint)) return invalid();
      if (
        machine_id === "local" &&
        (jump || !["localhost", "127.0.0.1", "::1"].includes(host))
      )
        return invalid();
      machines.add(machine_id);
      endpoints.add(endpoint);
      if (!["linux", "darwin", "macos"].includes(str(m.os))) return invalid();
      const tunnelPorts = new Set<number>();
      const users = new Set<string>(),
        groups = new Set<number>(),
        projects = new Set<string>(),
        roots: string[] = [];
      for (const binding of list(m.projects)) {
        const p = object(
          binding,
          "project_id user gid alias session root path helper_node env generation publication preparation_cooldown preparation_evidence_ttl_ms python file_helper git_helper allow_remote_launch mcp_url mcp_timeout_ms mcp_tunnel retired_launchd_label",
        );
        const project_id = id(p.project_id),
          user = str(p.user),
          alias = str(p.alias);
        const session = str(p.session),
          root = path(p.root);
        if (
          p.allow_remote_launch !== undefined &&
          typeof p.allow_remote_launch !== "boolean"
        )
          return invalid();
        if (
          projects.has(project_id) ||
          users.has(user) ||
          user === "root" ||
          groups.has(p.gid as number) ||
          aliases.has(alias) ||
          !/^[a-z][a-z0-9_-]{0,31}$/u.test(alias) ||
          alias === "local" ||
          !/^[A-Za-z0-9_-]{1,48}$/u.test(session) ||
          !Number.isSafeInteger(p.gid) ||
          (p.gid as number) <= 0 ||
          roots.some((other) => overlaps(root, other))
        )
          return invalid();
        projects.add(project_id);
        users.add(user);
        groups.add(p.gid as number);
        aliases.add(alias);
        roots.push(root);
        const darwin = m.os === "macos" || m.os === "darwin";
        const retiredLabel =
          p.retired_launchd_label === undefined
            ? `dev.cardigan.${project_id}`
            : p.retired_launchd_label;
        if (
          (p.retired_launchd_label !== undefined && !darwin) ||
          (darwin &&
            (typeof retiredLabel !== "string" ||
              !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(retiredLabel)))
        )
          return invalid();
        const env = parseWorkerEnvironment(p.env);
        const execution: RuntimeWorker["execution"] = {
          mode: "agent-ssh",
          dataDir,
          agentRoot: root,
          gid: p.gid as number,
          machine: alias,
          host,
          user,
          port: m.port as number,
          identityFile: path(m.identity_file),
          knownHostsFile: path(m.known_hosts_file),
          hostKeyAlias: str(m.host_key_alias),
          ...(jump ? { jump } : {}),
          path: str(p.path),
          ...(p.helper_node === undefined
            ? {}
            : { helperNode: path(p.helper_node) }),
          ...(Object.keys(env).length ? { env } : {}),
          ...(darwin
            ? {
                macosCore: {
                  python:
                    p.python === undefined
                      ? "/opt/homebrew/bin/python3"
                      : path(p.python),
                  retiredLaunchdLabel: retiredLabel as string,
                },
              }
            : {}),
          ...(machine_id === "local"
            ? {}
            : {
                mcp: mcpWithTunnel(
                  workerMcpConfig(p.mcp_url, p.mcp_timeout_ms),
                  p.mcp_tunnel,
                  jump,
                  tunnelPorts,
                ),
              }),
          ...(p.preparation_cooldown === undefined
            ? {}
            : { preparationCooldown: cooldown(p.preparation_cooldown) }),
          ...(p.preparation_evidence_ttl_ms === undefined
            ? {}
            : {
                preparationEvidenceTtlMs: evidenceTtl(
                  p.preparation_evidence_ttl_ms,
                ),
              }),
          ...(p.publication === undefined
            ? {}
            : { publication: workerPublishLimits(p.publication) }),
          ...(p.git_helper === undefined
            ? {}
            : {
                gitHelper: { python: path(p.python), path: path(p.git_helper) },
              }),
          ...(p.file_helper === undefined
            ? {}
            : {
                fileHelper: {
                  python: path(p.python),
                  path: path(p.file_helper),
                },
              }),
        };
        if (
          (machine_id === "local" &&
            (p.mcp_url !== undefined ||
              p.mcp_timeout_ms !== undefined ||
              p.mcp_tunnel !== undefined)) ||
          (p.python !== undefined &&
            p.file_helper === undefined &&
            p.git_helper === undefined) ||
          !Number.isInteger(m.port) ||
          overlaps(root, dataDir) ||
          overlaps(root, execution.identityFile) ||
          overlaps(root, execution.knownHostsFile) ||
          (jump !== undefined &&
            (overlaps(root, jump.identityFile) ||
              overlaps(root, jump.knownHostsFile)))
        )
          return invalid();
        validateSshConfig(execution);
        workers.push({
          machine_id,
          project_id,
          os: (m.os === "macos" ? "darwin" : m.os) as Machine["os"],
          arch: id(m.arch),
          session,
          generation: id(p.generation),
          allow_remote_launch: p.allow_remote_launch === true,
          execution,
        });
      }
    }
    return workers;
  } catch (error) {
    if (error instanceof WorkerMcpError) throw error;
    return invalid();
  }
}

const parsedWorkers = new Map<
  string,
  { text: string; workers: readonly RuntimeWorker[] }
>();
/** Missing is compatible; malformed, linked or non-private input never falls back. */
export function loadRuntimeWorkers(
  dataDir: string,
  file = runtimeWorkersPath(),
): readonly RuntimeWorker[] {
  let fd: number;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return invalid();
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.uid !== process.getuid?.()
    )
      return invalid();
    // C-670: the targets router reloads this on nearly every runtime call.
    // Permission checks and the read stay per call; only identical content
    // for the same data directory reuses the parsed (frozen) result.
    const text = readFileSync(fd, "utf8");
    const key = `${file}\u0000${dataDir}`;
    const cached = parsedWorkers.get(key);
    if (cached?.text === text) return cached.workers;
    const workers = Object.freeze(parseRuntimeWorkers(parse(text), dataDir));
    parsedWorkers.delete(key);
    parsedWorkers.set(key, { text, workers });
    // Few real files exist; keep the cache bounded (oldest entry first).
    for (const old of parsedWorkers.keys()) {
      if (parsedWorkers.size <= 8) break;
      parsedWorkers.delete(old);
    }
    return workers;
  } catch (error) {
    if (error instanceof WorkerMcpError) throw error;
    return invalid();
  } finally {
    closeSync(fd);
  }
}
