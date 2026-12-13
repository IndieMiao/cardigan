import { dirname, posix, resolve } from "node:path";
import type { GitRepositoryAddress, GitWorkspaceFiles } from "@cardigan/domain";
import {
  CentralGitTransport,
  type GitTimeoutOptions,
  LocalGitTransport,
  withGitTimeout,
} from "@cardigan/git-transport";
import {
  type AgentExecution,
  type WorkerGitRequest,
  workerGit,
  workerGitFailure,
  workerGitPack,
} from "@cardigan/runtime-herdr";
import { observedStaleGitHelpers } from "./worker-readiness.js";

export interface WorkerGitOptions extends GitTimeoutOptions {
  readonly validateTarget?: () => void;
  readonly onHostCommand?: (cwd: string, args: readonly string[]) => void;
}

/**
 * C-997: a Git failure on a binding whose latest readiness probe found a
 * drifted Git helper names that helper as the likely cause. Only the release's
 * own file names are added; the original diagnostic is kept after it.
 */
export function explainStaleGitHelper(
  config: Pick<AgentExecution, "target">,
  error: unknown,
): unknown {
  const stale = observedStaleGitHelpers(config.target?.fingerprint);
  if (!stale.length || !(error instanceof Error)) return error;
  const hint = `本机 ${stale.join("、")} 与当前部署不一致（helper 版本过旧），拉取或交付失败多半由此引起，请先按待办升级 helper`;
  const e = error as Error & { stderr?: unknown };
  if (e.message.startsWith(hint)) return error;
  e.message = `${hint}：${e.message}`;
  if (typeof e.stderr === "string" && e.stderr.trim())
    e.stderr = `${hint}：${e.stderr}`;
  return error;
}
const explained = <T>(
  config: Pick<AgentExecution, "target">,
  work: Promise<T>,
): Promise<T> =>
  work.catch((error: unknown) => {
    throw explainStaleGitHelper(config, error);
  });

/** Remote workspace IO never calls the host filesystem for worker paths. */
export class WorkerGitTransport extends LocalGitTransport {
  readonly files: GitWorkspaceFiles;
  readonly repository: string;
  private readonly machineId: string;
  private readonly request: Pick<WorkerGitRequest, "project" | "assignment">;
  constructor(
    private readonly config: AgentExecution,
    project: string,
    assignment: string,
    private readonly options: WorkerGitOptions = {},
  ) {
    const request = { project, assignment };
    const operation = <T>(
      input: Omit<WorkerGitRequest, "project" | "assignment" | "timeout_ms">,
    ) => {
      options.validateTarget?.();
      return explained(
        config,
        withGitTimeout("status", options, (timeout_ms) =>
          workerGit<T>(config, { ...request, ...input, timeout_ms }),
        ),
      );
    };
    const files: GitWorkspaceFiles = {
      exists: (repository) =>
        operation<boolean>({ operation: "exists", repository }),
      isDirectory: (repository) =>
        operation<boolean>({ operation: "exists", repository }),
      directories: (repository) =>
        operation<readonly string[]>({ operation: "directories", repository }),
      prepareWorktree: (repository) =>
        operation<void>({ operation: "prepare", repository }),
      removeEmpty: (repository) =>
        operation<void>({ operation: "remove-empty", repository }),
    };
    super("git", options, {
      files,
      run: (args, timeout_ms) => {
        options.validateTarget?.();
        return explained(
          config,
          workerGit<string>(config, {
            ...request,
            operation: "git",
            args,
            timeout_ms,
          }),
        );
      },
    });
    if (
      !config.target ||
      config.target.project_id !== project ||
      !config.gitHelper
    )
      throw new Error("Worker Git requires a trusted project target");
    this.machineId = config.target.machine_id;
    this.files = files;
    this.request = request;
    this.repository = posix.join(config.agentRoot, "repos", project);
  }
  private address(path: string): GitRepositoryAddress {
    this.options.validateTarget?.();
    return {
      kind: "worker-remote",
      path,
      root: this.config.agentRoot,
      project_id: this.request.project,
      machine_id: this.machineId,
    };
  }
  private check(repository: string) {
    this.options.validateTarget?.();
    if (repository !== this.repository)
      throw new Error("Unexpected worker repository");
  }
  private central(source: string) {
    return new CentralGitTransport({
      ...this.options,
      dataDir: this.config.dataDir,
      centralRoot: dirname(source),
      ...(this.options.onHostCommand
        ? { onCommand: this.options.onHostCommand }
        : {}),
    });
  }
  private async metadata(source: string) {
    if (
      source !==
      resolve(this.config.dataDir, "central", `${this.request.project}.git`)
    )
      throw new Error("Worker clone requires its registered private center");
    return {
      source: `cardigan-central:${this.request.project}`,
      format: await this.central(source).objectFormat(source),
    };
  }
  private async pushBaseline(
    source: string,
    request: WorkerGitRequest & { repository: string },
  ) {
    const target = this.address(request.repository);
    const entry = await workerGitPack(this.config, request);
    try {
      await this.central(source).pushBaseline(source, target, entry);
    } catch (error) {
      // Git forwards SSH stderr (including endpoint/account) and may echo --receive-pack.
      throw workerGitFailure("receive-pack", error);
    }
  }
  override async ensureClone(
    source: string,
    repository: string,
  ): Promise<void> {
    this.check(repository);
    const metadata = await this.metadata(source);
    await explained(
      this.config,
      withGitTimeout("fetch", this.options, async (timeout_ms) => {
        const request = { ...this.request, ...metadata, timeout_ms };
        if (await this.files.exists(repository)) {
          await workerGit(this.config, {
            ...request,
            operation: "validate",
            repository,
          });
          return;
        }
        const stage = await workerGit<string>(this.config, {
          ...request,
          operation: "stage",
        });
        // A failed or disconnected stage is deliberately retained for controlled cleanup.
        await this.pushBaseline(source, {
          ...request,
          operation: "receive-pack",
          repository: stage,
        });
        this.options.validateTarget?.();
        await workerGit(this.config, {
          ...request,
          operation: "publish",
          repository: stage,
        });
      }),
    );
    this.options.validateTarget?.();
  }
  override async fetch(repository: string, source: string): Promise<void> {
    this.check(repository);
    const metadata = await this.metadata(source);
    await explained(
      this.config,
      withGitTimeout("fetch", this.options, async (timeout_ms) => {
        await this.pushBaseline(source, {
          ...this.request,
          ...metadata,
          timeout_ms,
          operation: "receive-pack",
          repository,
        });
      }),
    );
    this.options.validateTarget?.();
  }
}
