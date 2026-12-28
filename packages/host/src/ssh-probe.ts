import type { ProbeAdapter, ProbeJob } from "@cardigan/domain";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import { CheckAdmissionClosed, type Store } from "@cardigan/store";
import { runCheckExecutor, SshCheckExecutor } from "./check-executor.js";
import { DeploymentInProgress } from "./deployment-capacity.js";
import { acquireMergeCheckCapacity } from "./merge-check-capacity.js";
import { executorFingerprint } from "./merge-gate-config.js";
import type { SshMergeGateExecutor } from "./merge-gate-executors.js";
import type { runInTemporaryCheckout } from "./temporary-checkout.js";

/** The project's own merge-gate SSH executor, resolved by the host for each run. */
export interface SshProbeTarget {
  readonly executor: SshMergeGateExecutor;
  readonly execution: ExecutionConfig;
  /** The project's merge-gate check environment (redacted like check logs). */
  readonly env: Readonly<Record<string, string>>;
  readonly totalTimeoutMs?: number;
}
/** Fixed reasons only: executor output and diagnostics never reach the job. */
export const SSH_PROBE_REASONS = {
  unavailable: "项目没有可用的 SSH 检查执行器或冒烟命令",
  waiting: "等待 SSH 检查执行器名额",
  restarted: "主机重启，原执行已随 SSH 连接结束，请重新 smoke",
  prepare: "准备候选或分发到执行器失败",
  failed: "冒烟命令未通过",
  timed_out: "冒烟超时",
  interrupted: "冒烟被中断",
  executor_unreachable: "SSH 检查执行器不可用",
  cleanup: "远端临时目录清理未确认，需主机运维核对",
} as const;
/** Merge checks admit one check at a time on an SSH executor; probes share it. */
const SSH_PROBE_CAPACITY = 1;

/**
 * C-1100: runs the host-configured smoke commands of an `ssh` probe on the
 * project's merge-gate SSH executor, against the candidate of the producer's
 * exact HEAD merged onto its baseline. Admission is the merge-check capacity
 * of that executor; the remote checkout is the merge-check temporary checkout
 * with its unconditional cleanup.
 */
export class SshProbe implements ProbeAdapter {
  constructor(
    private readonly options: {
      store: Store;
      target: (project: string) => SshProbeTarget | undefined;
      prepare: (
        job: ProbeJob,
      ) => Promise<{ sha: string; tree: string; baseline: string }>;
      distribute: (job: ProbeJob, execution: ExecutionConfig) => Promise<void>;
      run?: typeof runInTemporaryCheckout;
      /** Cancellation polling interval (default 1 s). */
      cancelPollMs?: number;
    },
  ) {}
  async advance(
    job: ProbeJob,
    checkpoint: (job: ProbeJob) => void,
    cancelled = () => job.cancel_requested === true,
  ): Promise<ProbeJob> {
    // Unconfirmed remote cleanup stays visible until the host operator settles it.
    if (job.cleanup === "held") return job;
    if (cancelled()) job = { ...job, cancel_requested: true };
    if (job.executor_fingerprint) {
      // Started by an earlier host process. The remote checkout worker stops and
      // cleans up when its SSH connection closes, as for interrupted prechecks;
      // never start a second execution for the same job.
      return {
        ...job,
        status: job.cancel_requested ? "cancelled" : "failed",
        cleanup: "complete",
        reason: SSH_PROBE_REASONS.restarted,
      };
    }
    if (job.cancel_requested)
      return { ...job, status: "cancelled", cleanup: "complete" };
    const target = this.options.target(job.project_id);
    const checks = job.profile.checks ?? [];
    if (!target || !checks.length)
      return {
        ...job,
        status: "failed",
        cleanup: "complete",
        reason: SSH_PROBE_REASONS.unavailable,
      };
    let release: (() => void) | undefined;
    try {
      release = acquireMergeCheckCapacity(
        this.options.store,
        job.project_id,
        `probe-${job.id}`,
        undefined,
        target.executor.name,
        undefined,
        SSH_PROBE_CAPACITY,
      );
    } catch (error) {
      if (
        error instanceof CheckAdmissionClosed ||
        error instanceof DeploymentInProgress
      )
        return {
          ...job,
          cleanup: "pending",
          reason: SSH_PROBE_REASONS.waiting,
        };
      throw error;
    }
    const { reason: _waiting, ...admitted } = job;
    job = {
      ...admitted,
      executor_fingerprint: executorFingerprint(target.executor),
    };
    const abort = new AbortController();
    const watch = setInterval(() => {
      if (cancelled()) abort.abort();
    }, this.options.cancelPollMs ?? 1000);
    try {
      // Persisted before any IO: a restart never repeats this execution.
      checkpoint(job);
      let candidate: { sha: string; tree: string; baseline: string };
      try {
        candidate = await this.options.prepare(job);
      } catch {
        return {
          ...job,
          status: "failed",
          cleanup: "complete",
          reason: SSH_PROBE_REASONS.prepare,
        };
      }
      job = {
        ...job,
        tested_sha: candidate.sha,
        tree_sha: candidate.tree,
        baseline_branch: candidate.baseline,
      };
      checkpoint(job);
      if (cancelled() || abort.signal.aborted)
        return {
          ...job,
          cancel_requested: true,
          status: "cancelled",
          cleanup: "complete",
        };
      const execution = target.execution;
      const totalTimeoutMs = Math.min(
        job.profile.timeout_ms,
        target.totalTimeoutMs ?? job.profile.timeout_ms,
      );
      let result: Awaited<ReturnType<typeof runCheckExecutor>>;
      try {
        result = await runCheckExecutor(
          new SshCheckExecutor({
            execution,
            distribute: () => this.options.distribute(job, execution),
            ...(this.options.run ? { run: this.options.run } : {}),
          }),
          {
            kind: "precheck",
            project: job.project_id,
            attempt: job.id,
            sha: candidate.sha,
            tree: candidate.tree,
            checks: checks.map((check) => ({
              name: check.name,
              run: check.run,
              ...(check.timeout_ms === undefined
                ? {}
                : { timeoutMs: Math.min(check.timeout_ms, totalTimeoutMs) }),
            })),
            env: target.env,
            totalTimeoutMs,
            serialize: true,
            lockSlot: 0,
            signal: abort.signal,
          },
          () => {},
        );
      } catch {
        return {
          ...job,
          status: cancelled() ? "cancelled" : "failed",
          cleanup: "complete",
          reason: SSH_PROBE_REASONS.prepare,
        };
      }
      const stopped = cancelled() || abort.signal.aborted;
      const clean = !result.cleanup_errors.length && !result.manual_attention;
      const status = stopped
        ? "cancelled"
        : result.status === "passed"
          ? "passed"
          : "failed";
      const reason = !clean
        ? SSH_PROBE_REASONS.cleanup
        : status === "failed"
          ? SSH_PROBE_REASONS[
              result.status === "passed" ? "failed" : result.status
            ]
          : undefined;
      return {
        ...job,
        ...(stopped ? { cancel_requested: true } : {}),
        checks: result.checks.map(({ name, status }) => ({ name, status })),
        status,
        cleanup: clean ? "complete" : "held",
        ...(reason ? { reason } : {}),
      };
    } finally {
      clearInterval(watch);
      release();
    }
  }
}
