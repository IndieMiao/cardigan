import { spawn } from "node:child_process";
import {
  agentJumpProbeCommand,
  type ExecutionConfig,
} from "@cardigan/runtime-herdr";

type Worker = Extract<ExecutionConfig, { mode: "agent-ssh" }>;

/**
 * C-1025: why the relay leg of a worker's SSH path failed. A machine check
 * reports these instead of `worker_unreachable`, so a broken relay is never
 * mistaken for a fault of the worker itself.
 */
export const JUMP_FAILURES = [
  "jump_unreachable",
  "jump_auth_failed",
  "jump_host_key_mismatch",
  "jump_forward_denied",
  "jump_target_unreachable",
  "jump_failed",
] as const;
export type JumpFailure = (typeof JUMP_FAILURES)[number];
export type JumpProbe =
  | { readonly ok: true; readonly connect_ms: number }
  | { readonly ok: false; readonly code: JumpFailure };
export type JumpProbeRunner = (
  execution: Worker,
  options?: { readonly timeoutMs?: number },
) => Promise<JumpProbe>;

/**
 * ssh's own diagnostics, classified here and then dropped: neither stderr,
 * the relay address nor the command ever leaves this function.
 */
export function classifyJumpError(stderr: string): JumpFailure {
  if (
    /Host key verification failed|host key is known for|REMOTE HOST IDENTIFICATION HAS CHANGED/iu.test(
      stderr,
    )
  )
    return "jump_host_key_mismatch";
  if (/Permission denied|Too many authentication failures/iu.test(stderr))
    return "jump_auth_failed";
  if (/open failed: administratively prohibited/iu.test(stderr))
    return "jump_forward_denied";
  if (
    /open failed: (connect failed|.*(refused|unreachable|timed out|resolve))/iu.test(
      stderr,
    )
  )
    return "jump_target_unreachable";
  if (
    /Could not resolve hostname|Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection reset|Connection closed by|kex_exchange_identification|banner exchange/iu.test(
      stderr,
    )
  )
    return "jump_unreachable";
  return "jump_failed";
}

/**
 * One relay connection that forwards to the worker's SSH port and waits for
 * the worker's SSH banner. Reaching the banner proves the relay, its pinned
 * host key, the dedicated account and its forward permission; the worker
 * session itself is checked by the normal machine check.
 */
export const probeWorkerJump: JumpProbeRunner = async (
  execution,
  options = {},
) => {
  let command: Awaited<ReturnType<typeof agentJumpProbeCommand>>;
  try {
    command = await agentJumpProbeCommand(execution);
  } catch {
    return { ok: false, code: "jump_failed" };
  }
  return new Promise<JumpProbe>((resolve) => {
    const started = performance.now();
    const child = spawn(command.file, command.args, {
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "",
      stderr = "",
      settled: JumpProbe | undefined;
    const finish = (result: JumpProbe) => {
      if (settled) return;
      settled = result;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ ok: false, code: "jump_unreachable" }),
      options.timeoutMs ?? 20_000,
    );
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("latin1");
      if (stdout.length > 512) finish({ ok: false, code: "jump_failed" });
      else if (stdout.includes("\n"))
        finish(
          stdout.startsWith("SSH-")
            ? {
                ok: true,
                connect_ms: Math.round(performance.now() - started),
              }
            : { ok: false, code: "jump_failed" },
        );
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8");
    });
    child.once("error", () => finish({ ok: false, code: "jump_failed" }));
    child.once("close", () =>
      finish({ ok: false, code: classifyJumpError(stderr) }),
    );
  });
};

/** Readable Chinese text for each relay failure; shared by the Workbench and alerts. */
export const JUMP_FAILURE_TEXT: Readonly<Record<JumpFailure, string>> = {
  jump_unreachable: "连不上跳板",
  jump_auth_failed: "跳板拒绝了专用账号或密钥",
  jump_host_key_mismatch: "跳板主机公钥与钉死的不一致",
  jump_forward_denied: "跳板不允许转发到这台 worker",
  jump_target_unreachable: "跳板连不到 worker 的 SSH 端口",
  jump_failed: "跳板连接失败",
};
