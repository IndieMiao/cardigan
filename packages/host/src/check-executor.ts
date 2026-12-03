import { randomUUID } from "node:crypto";
import type { ExecutionConfig } from "@cardigan/runtime-herdr";
import { withCheckoutDeadline } from "./checkout-deadline.js";
import {
  type DispatchUnknownDetail,
  dispatchFailure,
  formatDispatchUnknown,
} from "./executor-diagnostics.js";
import { githubJobLog, type StepTime } from "./github-job-log.js";
import {
  type CheckoutInput,
  type CheckoutResult,
  runInTemporaryCheckout,
} from "./temporary-checkout.js";

export {
  CandidateRepositoryBusy,
  CheckExecutorSuspended,
} from "./checkout-deadline.js";

/** Fixed provider categories only; raw transport errors must not cross this boundary. */
export class CheckExecutorUnavailable extends Error {
  /** Only a redacted, bounded host diagnostic may be attached here. */
  diagnostic?: string;
  /** C-681: which dispatch_unknown branch was taken, with redacted HTTP evidence. */
  dispatch?: DispatchUnknownDetail;
  constructor(
    readonly category:
      | "auth"
      | "api"
      | "security"
      | "recovery_incomplete"
      | "dispatch_unknown"
      | "card_busy"
      | "resume_unproven",
  ) {
    super(`Check executor unavailable: ${category}`);
  }
}
/**
 * C-876: a restart could not prove the run an earlier server started for this
 * attempt (repository, workflow or credentials changed). Not an executor
 * outage or a security finding: the attempt ends interrupted and is queued
 * again; the earlier run is cancelled by journal maintenance.
 */
export const GITHUB_RESUME_UNPROVEN =
  "server 重启后无法接回在途的 GitHub 检查运行（执行器的仓库、工作流或凭据配置已变），重新排队";
/** Trusted host requests only; prechecks never become merge-check records. */
export interface CheckRequest extends Omit<CheckoutInput, "execution"> {
  readonly mergeTier?: "card" | "batch";
  readonly kind: "merge_check" | "precheck";
  /** C-611: host-validated test files for the macOS workflow; never a command. */
  readonly workflowInputs?: { readonly files: string };
  /** Recheck scheduling after asynchronous preparation, immediately before execution. */
  readonly beforeDispatch?: () => void | Promise<void>;
  /** Host shutdown detaches supervision; business cancellation continues to use signal. */
  readonly hostSignal?: AbortSignal;
  /** Trusted provider progress; never candidate output. */
  readonly onProgress?: (summary: string) => void;
  readonly resetFailureLog?: (name: string) => void;
  readonly onExecutionStarted?: () => void;
}
/** Provider-private state is held by the executor, never by domain events. */
export interface CheckHandle {
  readonly id: string;
}
/** Each download attempt starts a fresh stream; partial logs must not be spliced. */
export type OpenFailureLog = (
  steps?: readonly StepTime[],
) => (text: string) => void;
export class FailureLogError extends Error {
  constructor(
    readonly category: NonNullable<CheckoutResult["logFailure"]>,
    /** Built by the provider client from fixed text, numbers and codes only. */
    readonly detail?: string,
  ) {
    super(category);
  }
}
export interface CheckExecutor {
  /** Additional startup budget; execution gets its original deadline on start. */
  readonly startupTimeoutMs?: number;
  dispatch(request: CheckRequest): Promise<CheckHandle>;
  /** Long poll: resolves at a terminal result, without controller busy polling. */
  poll(handle: CheckHandle): Promise<CheckoutResult>;
  cancel(handle: CheckHandle): Promise<void>;
  /** Raw private output; consumers must use the host log redactor. */
  fetchFailureLog(
    handle: CheckHandle,
    open: OpenFailureLog,
    signal?: AbortSignal,
  ): Promise<void>;
}

/** Provider-independent deadline, cancellation and late-callback fence. */
export async function runCheckExecutor(
  executor: CheckExecutor,
  request: CheckRequest,
  onError: (error: Error) => void,
): Promise<CheckoutResult> {
  let closed = false;
  let polled: CheckoutResult | undefined;
  const diagnostic = (message: string) => {
    // Provider errors may contain credentials or transport details. Only this
    // fixed host diagnostic goes to either the reporter or the private log.
    try {
      request.onOutput?.("executor-log", message);
    } catch {
      // Log delivery is diagnostic-only too.
    }
    try {
      onError(new Error(message));
    } catch {
      // A failed reporter cannot replace the supervisor's result either.
    }
  };
  try {
    const result = await withCheckoutDeadline(
      request,
      async (input) => {
        let executing = true;
        const { resetFailureLog, ...dispatchInput } = input;
        const handle = await executor.dispatch({
          ...dispatchInput,
          onProgress: (summary) => {
            if (executing && !closed && !input.signal?.aborted)
              input.onProgress?.(summary);
          },
          // Poll completion ends provider callbacks, even while diagnostics are
          // still downloading. Downloaded text uses the guarded host input below.
          onReady: (owner) => {
            if (executing) input.onReady?.(owner);
          },
          ...(input.onVerifiedCheckout
            ? {
                onVerifiedCheckout: (
                  context: Parameters<
                    NonNullable<CheckRequest["onVerifiedCheckout"]>
                  >[0],
                ) => {
                  if (executing) input.onVerifiedCheckout?.(context);
                },
              }
            : {}),
          onOutput: (name, text) => {
            if (executing) input.onOutput?.(name, text);
          },
          ...(input.onRegistered
            ? {
                onRegistered: (
                  binding: Parameters<
                    NonNullable<CheckRequest["onRegistered"]>
                  >[0],
                ) => {
                  if (executing) input.onRegistered?.(binding);
                },
              }
            : {}),
        });
        const cancel = () => {
          if (request.hostSignal?.aborted) return;
          void Promise.resolve()
            .then(() => executor.cancel(handle))
            .catch(() => {
              if (!closed) diagnostic("检查执行器取消请求失败，远端清理未确认");
            });
        };
        input.signal?.addEventListener("abort", cancel, { once: true });
        if (input.signal?.aborted || closed) cancel();
        try {
          // A late dispatch still needs cancelling, but cannot start another poll.
          if (input.signal?.aborted || closed)
            return { status: "interrupted", checks: [], cleanup_errors: [] };
          const terminal = await executor.poll(handle);
          executing = false;
          if (input.signal?.aborted || closed) return terminal;
          polled = terminal;
          if (terminal.status !== "passed") {
            const name =
              terminal.checks.find(
                (step) =>
                  !["passed", "not_run", "skipped"].includes(step.status),
              )?.name ?? "executor";
            const signal =
              request.hostSignal && input.signal
                ? AbortSignal.any([input.signal, request.hostSignal])
                : input.signal;
            const streams = new Set([name]);
            let router: ReturnType<typeof githubJobLog> | undefined;
            const emit = (step: string, text: string) => {
              if (closed || signal?.aborted) return;
              streams.add(step);
              input.onOutput?.(step, text);
            };
            try {
              await executor.fetchFailureLog(
                handle,
                (steps) => {
                  if (!closed && !signal?.aborted)
                    for (const key of streams) resetFailureLog?.(key);
                  router = steps
                    ? githubJobLog(
                        steps,
                        terminal.checks.map((s) => s.name),
                        emit,
                        terminal.failedGithubStep,
                      )
                    : undefined;
                  return router?.write ?? ((text) => emit(name, text));
                },
                signal,
              );
              if (router && !router.finish())
                polled = { ...terminal, logAttributionIncomplete: true };
            } catch (error) {
              const category = signal?.aborted
                ? "timeout_or_cancel"
                : error instanceof FailureLogError
                  ? error.category
                  : "api";
              const detail =
                !signal?.aborted && error instanceof FailureLogError
                  ? error.detail
                  : undefined;
              if (terminal.logSource)
                polled = {
                  ...terminal,
                  logFailure: category,
                  ...(detail ? { logFailureDetail: detail } : {}),
                };
              if (!closed && !signal?.aborted)
                diagnostic("检查失败日志获取失败，保留原执行结果与清理提示");
            }
          }
          return polled;
        } finally {
          executing = false;
          input.signal?.removeEventListener("abort", cancel);
        }
      },
      request.hostSignal,
      executor.startupTimeoutMs,
    );
    // Downloading diagnostics is subordinate to an already trusted terminal
    // result. A stuck download is bounded by the same deadline as execution.
    if (polled && result !== polled) {
      diagnostic("检查失败日志获取超时或取消，保留原执行结果与清理提示");
      return polled.logSource
        ? { ...polled, logFailure: "timeout_or_cancel" }
        : polled;
    }
    return result;
  } catch (error) {
    if (!(error instanceof CheckExecutorUnavailable)) throw error;
    if (error.category === "resume_unproven") {
      diagnostic(GITHUB_RESUME_UNPROVEN);
      return {
        status: "interrupted",
        checks: [],
        cleanup_errors: [],
        reason: GITHUB_RESUME_UNPROVEN,
      };
    }
    const reason = `检查执行器不可用：${error.category}${error.diagnostic ? ` (${error.diagnostic})` : ""}${error.dispatch ? `（${formatDispatchUnknown(error.dispatch)}）` : ""}`;
    diagnostic(reason);
    return {
      status: "executor_unreachable",
      checks: [],
      cleanup_errors: [],
      reason,
      executorFailure: dispatchFailure(error.category, error.dispatch),
    };
  } finally {
    closed = true;
  }
}

/** Existing SSH/local supervisor; the common runner supplies the deadline. */
export class SshCheckExecutor implements CheckExecutor {
  private readonly runs = new WeakMap<
    CheckHandle,
    { abort: AbortController; result: Promise<CheckoutResult> }
  >();
  constructor(
    private readonly options: {
      execution: ExecutionConfig;
      distribute: () => Promise<void>;
      run?: typeof runInTemporaryCheckout;
    },
  ) {}
  async dispatch(request: CheckRequest): Promise<CheckHandle> {
    await this.options.distribute();
    const { kind: _kind, ...input } = request;
    await request.beforeDispatch?.();
    const abort = new AbortController();
    const handle = { id: randomUUID() };
    const result = (this.options.run ?? runInTemporaryCheckout)({
      ...input,
      execution: this.options.execution,
      signal: request.signal
        ? AbortSignal.any([request.signal, abort.signal])
        : abort.signal,
    });
    // Dispatch and poll are separate calls; retain rejection for poll without
    // exposing an unhandled rejection if cancellation happens in between.
    void result.catch(() => {});
    this.runs.set(handle, { abort, result });
    return handle;
  }
  poll(handle: CheckHandle): Promise<CheckoutResult> {
    return this.run(handle).result;
  }
  async cancel(handle: CheckHandle): Promise<void> {
    this.run(handle).abort.abort();
  }
  async fetchFailureLog(handle: CheckHandle): Promise<undefined> {
    this.run(handle);
    // SSH streams through onOutput; fetching it again would duplicate output.
    return undefined;
  }
  private run(handle: CheckHandle) {
    const run = this.runs.get(handle);
    if (!run) throw new Error("Unknown check execution handle");
    return run;
  }
}
