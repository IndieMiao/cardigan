import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  agentTunnelCommand,
  type ExecutionConfig,
  type McpTunnelForward,
  TUNNEL_READY_LOG,
} from "@cardigan/runtime-herdr";
import type { RuntimeWorker } from "./runtime-workers-config.js";

type Worker = Extract<ExecutionConfig, { mode: "agent-ssh" }>;

/**
 * C-1026: why a worker's Card MCP tunnel is not up. Only these fixed codes
 * leave the supervisor; ssh's own diagnostics are classified and dropped.
 */
export const MCP_TUNNEL_FAILURES = [
  "tunnel_forward_failed",
  "tunnel_connect_failed",
  "tunnel_dropped",
  "tunnel_failed",
] as const;
export type McpTunnelFailure = (typeof MCP_TUNNEL_FAILURES)[number];
export const MCP_TUNNEL_FAILURE_TEXT: Readonly<
  Record<McpTunnelFailure, string>
> = {
  tunnel_forward_failed: "worker 拒绝反向转发或回环端口已被占用",
  tunnel_connect_failed: "连不上 worker 的 SSH",
  tunnel_dropped: "隧道连接断开",
  tunnel_failed: "隧道进程异常退出",
};

/** What a machine check sees: the supervisor's state for the current binding. */
export type McpTunnelView =
  | { readonly state: "up"; readonly since: string }
  | { readonly state: "connecting"; readonly since: string }
  | {
      readonly state: "retrying";
      readonly failure: McpTunnelFailure;
      readonly attempts: number;
      readonly next_attempt_at: string;
    }
  /** No live supervisor holds a tunnel for this exact configuration. */
  | { readonly state: "stopped" };

interface StatusEntry {
  readonly project_id: string;
  readonly machine_id: string;
  readonly key: string;
  readonly view: McpTunnelView;
}
interface StatusFile {
  readonly version: 1;
  readonly owner_pid: number;
  readonly updated_at: string;
  readonly tunnels: readonly StatusEntry[];
}

export const mcpTunnelStatusPath = (dataDir: string) =>
  join(dataDir, "mcp-tunnels.json");
/** A supervisor rewrites its file at least this often while it runs. */
export const MCP_TUNNEL_HEARTBEAT_MS = 30_000;
const STALE_MS = 4 * MCP_TUNNEL_HEARTBEAT_MS;

/** The worker loopback port and control-host target, or none without a tunnel. */
export function mcpTunnelForward(
  execution: Worker,
): McpTunnelForward | undefined {
  const mcp = execution.mcp;
  if (!mcp?.tunnel || !execution.jump) return undefined;
  return {
    listenPort: Number(new URL(mcp.url).port),
    targetHost: mcp.tunnel.host,
    targetPort: mcp.tunnel.port,
  };
}

/** Everything the tunnel's SSH command depends on; a change restarts it. */
export function mcpTunnelKey(execution: Worker): string | undefined {
  const forward = mcpTunnelForward(execution);
  if (!forward) return undefined;
  return createHash("sha256")
    .update(
      JSON.stringify([
        execution.host ?? null,
        execution.port ?? null,
        execution.user ?? null,
        execution.identityFile,
        execution.knownHostsFile,
        execution.hostKeyAlias ?? null,
        execution.jump,
        forward,
      ]),
    )
    .digest("hex");
}

/** ssh's stderr, classified here and never stored or forwarded. */
export function classifyTunnelExit(
  stderr: string,
  wasUp: boolean,
): McpTunnelFailure {
  if (/remote port forwarding failed/iu.test(stderr))
    return "tunnel_forward_failed";
  if (wasUp) return "tunnel_dropped";
  if (
    /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Permission denied|Too many authentication failures|Could not resolve hostname|Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection reset|Connection closed by|kex_exchange_identification|banner exchange/iu.test(
      stderr,
    )
  )
    return "tunnel_connect_failed";
  return "tunnel_failed";
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * C-1026: the current tunnel state of one binding, as the supervising
 * (background) process last wrote it. A missing, foreign, stale or
 * unreadable record, or one written for another configuration, is `stopped`:
 * never `up` on evidence that does not belong to this binding.
 */
export function readMcpTunnel(
  execution: Worker,
  options: {
    readonly now?: number;
    readonly alive?: (pid: number) => boolean;
  } = {},
): McpTunnelView | undefined {
  const key = mcpTunnelKey(execution);
  const pin = execution.target;
  if (!key) return undefined;
  if (!pin) return { state: "stopped" };
  let fd: number;
  try {
    fd = openSync(
      mcpTunnelStatusPath(execution.dataDir),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    return { state: "stopped" };
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      stat.size > 1 << 20
    )
      return { state: "stopped" };
    const file = JSON.parse(readFileSync(fd, "utf8")) as StatusFile;
    const now = options.now ?? Date.now();
    const updated = Date.parse(file.updated_at);
    if (
      file.version !== 1 ||
      !Number.isSafeInteger(file.owner_pid) ||
      file.owner_pid <= 0 ||
      !(updated > now - STALE_MS) ||
      !(options.alive ?? alive)(file.owner_pid) ||
      !Array.isArray(file.tunnels)
    )
      return { state: "stopped" };
    const entry = file.tunnels.find(
      (t) =>
        t?.project_id === pin.project_id &&
        t.machine_id === pin.machine_id &&
        t.key === key,
    );
    return entry ? view(entry.view) : { state: "stopped" };
  } catch {
    return { state: "stopped" };
  } finally {
    closeSync(fd);
  }
}
function view(value: unknown): McpTunnelView {
  const v = value as Record<string, unknown> | null;
  const time = (t: unknown) =>
    typeof t === "string" && Number.isFinite(Date.parse(t));
  if (v?.state === "up" && time(v.since))
    return { state: "up", since: v.since as string };
  if (v?.state === "connecting" && time(v.since))
    return { state: "connecting", since: v.since as string };
  if (
    v?.state === "retrying" &&
    MCP_TUNNEL_FAILURES.includes(v.failure as McpTunnelFailure) &&
    Number.isSafeInteger(v.attempts) &&
    time(v.next_attempt_at)
  )
    return {
      state: "retrying",
      failure: v.failure as McpTunnelFailure,
      attempts: v.attempts as number,
      next_attempt_at: v.next_attempt_at as string,
    };
  return { state: "stopped" };
}

export interface McpTunnelBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
  /** Up at least this long: the next failure starts the backoff over. */
  readonly stableMs: number;
}
export const DEFAULT_MCP_TUNNEL_BACKOFF: McpTunnelBackoff = {
  initialMs: 1_000,
  maxMs: 60_000,
  stableMs: 60_000,
};
export interface McpTunnelOptions {
  readonly dataDir: string;
  /** The private worker bindings; a throw keeps the running tunnels as they are. */
  readonly workers: () => readonly RuntimeWorker[];
  readonly command?: (
    execution: Worker,
    forward: McpTunnelForward,
  ) => Promise<{ file: string; args: readonly string[] }>;
  readonly backoff?: McpTunnelBackoff;
  readonly now?: () => number;
  /** State changes, for the process log: fixed words and codes only. */
  readonly log?: (entry: Record<string, unknown>) => void;
}

/**
 * C-1026: keeps one SSH reverse forward per relayed binding that asks for it,
 * reconnecting with backoff, and publishes each tunnel's state for machine
 * checks in any process. It never falls back to another route: a tunnel that
 * is down leaves the worker's MCP address refusing connections.
 */
export class McpTunnels {
  private readonly tunnels = new Map<string, Tunnel>();
  private written = 0;
  private stopped = false;
  constructor(private readonly options: McpTunnelOptions) {}

  /** Starts, restarts and stops tunnels to match the bindings; refreshes the status file. */
  sync(): void {
    if (this.stopped) return;
    let workers: readonly RuntimeWorker[];
    try {
      workers = this.options.workers();
    } catch {
      this.publish(false);
      return;
    }
    const wanted = new Map<string, { worker: RuntimeWorker; key: string }>();
    for (const worker of workers) {
      const key = mcpTunnelKey(worker.execution);
      if (key)
        wanted.set(`${worker.project_id}\u0000${worker.machine_id}`, {
          worker,
          key,
        });
    }
    let changed = false;
    for (const [id, tunnel] of this.tunnels) {
      if (wanted.get(id)?.key === tunnel.key) continue;
      tunnel.stop();
      this.tunnels.delete(id);
      changed = true;
    }
    for (const [id, { worker, key }] of wanted) {
      if (this.tunnels.has(id)) continue;
      const tunnel = new Tunnel(worker, key, this.options, () =>
        this.publish(true),
      );
      this.tunnels.set(id, tunnel);
      tunnel.start();
      changed = true;
    }
    this.publish(changed);
  }

  /** Every tunnel's state, for tests and diagnostics. */
  statuses(): readonly StatusEntry[] {
    return [...this.tunnels.values()].map((t) => t.entry());
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const tunnels = [...this.tunnels.values()];
    this.tunnels.clear();
    await Promise.all(tunnels.map((t) => t.stop()));
    this.publish(true, true);
  }

  private publish(changed: boolean, final = false) {
    const now = (this.options.now ?? Date.now)();
    if (!changed && now - this.written < MCP_TUNNEL_HEARTBEAT_MS) return;
    // Nothing to report and nothing reported before: leave no file behind.
    if (!this.tunnels.size && !this.written) return;
    const file: StatusFile = {
      version: 1,
      owner_pid: process.pid,
      updated_at: new Date(now).toISOString(),
      tunnels: final ? [] : this.statuses(),
    };
    const path = mcpTunnelStatusPath(this.options.dataDir);
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(file), {
        mode: 0o600,
        flag: "w",
      });
      renameSync(temporary, path);
      this.written = now;
    } catch {
      // Readers treat a missing or stale record as stopped; retried next sync.
    }
  }
}

class Tunnel {
  private child: ChildProcess | undefined;
  private timer: NodeJS.Timeout | undefined;
  private state: McpTunnelView;
  private attempts = 0;
  private upAt: number | undefined;
  private closing = false;
  private exited: Promise<void> = Promise.resolve();

  constructor(
    private readonly worker: RuntimeWorker,
    readonly key: string,
    private readonly options: McpTunnelOptions,
    private readonly changed: () => void,
  ) {
    this.state = { state: "connecting", since: this.iso() };
  }
  private now() {
    return (this.options.now ?? Date.now)();
  }
  private iso(at = this.now()) {
    return new Date(at).toISOString();
  }
  entry(): StatusEntry {
    return {
      project_id: this.worker.project_id,
      machine_id: this.worker.machine_id,
      key: this.key,
      view: this.state,
    };
  }
  private set(state: McpTunnelView) {
    this.state = state;
    this.options.log?.({
      mcp_tunnel: state.state,
      project_id: this.worker.project_id,
      machine_id: this.worker.machine_id,
      ...(state.state === "retrying"
        ? { failure: state.failure, attempts: state.attempts }
        : {}),
    });
    this.changed();
  }

  start() {
    if (this.closing) return;
    this.timer = undefined;
    if (this.state.state !== "connecting")
      this.set({ state: "connecting", since: this.iso() });
    const execution = this.worker.execution;
    const forward = mcpTunnelForward(execution);
    if (!forward) return;
    const command = this.options.command ?? agentTunnelCommand;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.exited = promise;
    command(execution, forward).then(
      (c) => {
        if (this.closing) return resolve();
        this.spawn(c, resolve);
      },
      () => {
        resolve();
        this.retry("tunnel_failed");
      },
    );
  }

  private spawn(
    command: { file: string; args: readonly string[] },
    done: () => void,
  ) {
    let child: ChildProcess;
    try {
      child = spawn(command.file, command.args, {
        env: { PATH: "/usr/bin:/bin" },
        // stdin stays open: the remote `cat`, and with it the session and the
        // forward, ends when this process (and so the pipe) goes away.
        stdio: ["pipe", "ignore", "pipe"],
      });
    } catch {
      done();
      this.retry("tunnel_failed");
      return;
    }
    this.child = child;
    let line = "",
      diagnostics = "",
      up = false;
    child.stdin?.on("error", () => undefined);
    child.stderr?.on("data", (chunk: Buffer) => {
      line += chunk.toString("utf8");
      for (;;) {
        const index = line.indexOf("\n");
        if (index < 0) break;
        const text = line.slice(0, index);
        line = line.slice(index + 1);
        if (!up && text.includes(TUNNEL_READY_LOG)) {
          up = true;
          this.upAt = this.now();
          this.set({ state: "up", since: this.iso(this.upAt) });
        } else if (!text.startsWith("debug") && diagnostics.length < 8192)
          diagnostics += `${text}\n`;
      }
      if (line.length > 8192) line = "";
    });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      this.child = undefined;
      done();
      if (this.closing) return;
      const failure = classifyTunnelExit(diagnostics + line, up);
      const stable =
        up &&
        this.upAt !== undefined &&
        this.now() - this.upAt >=
          (this.options.backoff ?? DEFAULT_MCP_TUNNEL_BACKOFF).stableMs;
      if (stable) this.attempts = 0;
      this.retry(failure);
    };
    // A failed spawn reports only `error`; a running child ends with `close`.
    child.once("error", () => {
      if (child.pid === undefined) end();
    });
    child.once("close", end);
  }

  private retry(failure: McpTunnelFailure) {
    if (this.closing) return;
    const backoff = this.options.backoff ?? DEFAULT_MCP_TUNNEL_BACKOFF;
    this.attempts += 1;
    const delay = Math.min(
      backoff.maxMs,
      backoff.initialMs * 2 ** Math.min(this.attempts - 1, 20),
    );
    this.set({
      state: "retrying",
      failure,
      attempts: this.attempts,
      next_attempt_at: this.iso(this.now() + delay),
    });
    this.timer = setTimeout(() => this.start(), delay);
    this.timer.unref?.();
  }

  /** Ends the session (stdin first, then signals) and waits for ssh to exit. */
  stop(): Promise<void> {
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin?.end();
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
      kill.unref?.();
      return this.exited.finally(() => clearTimeout(kill));
    }
    return this.exited;
  }
}
