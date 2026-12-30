import { homedir } from "node:os";
import { join } from "node:path";
import {
  type Assignment,
  DEFAULT_STALE_ATTENTION_MS,
  type ProjectId,
  type Run,
  type RunId,
  tickProfileOn,
} from "@cardigan/domain";
import {
  acquireRepositoryFlock,
  adbEnvironmentWarnings,
  CpuProfileController,
  configureMachinePlacement,
  defaultExtMessagePath,
  describeConfigReload,
  enqueueOwnerMessage,
  executorExecution,
  GITHUB_APP_RECHECK_INTERVAL_MS,
  HostOpsService,
  holdLongOperation,
  LiveExtMessageSender,
  liveMergeGateConfig,
  liveRunCapacityConfig,
  loadMachineCapabilityCatalog,
  loadMergeGateConfig,
  loadRunCapacityConfig,
  loadRuntimeWorkers,
  MachineLeases,
  McpTunnels,
  machineRunCapacity,
  mergeGateConfigPath,
  RuntimeTargets,
  recheckGithubApps,
  recordRevokedTokenSighting,
  redactFailureLine,
  runCapacityConfigPath,
  runtimeWorkerMcpHosts,
  runtimeWorkersPath,
  scrubRunCredentials,
  sessionFingerprint,
  ToolCatalogKeeper,
  targetProbe,
  wallClock,
  withCapacityOverrides,
} from "@cardigan/host";
import {
  defaultToolCatalog,
  defaultToolCatalogSnapshot,
  type Logger,
  type McpBackend,
  Offsite,
  type RunningServer,
  registerOffsite,
  startMcpServer,
  stdoutLogger,
} from "@cardigan/mcp-server";
import {
  DEFAULT_HC_SESSION,
  describeRuntime,
  LOCAL_RUNTIME_WARNING,
  REGISTERED_RUNTIME_FILE,
  readRegisteredRuntime,
  resolveExecutionConfig,
  runtimeOwnsRef,
  secureDataDirectory,
  writeRegisteredRuntime,
} from "@cardigan/runtime-herdr";
import {
  getRoleVersion,
  listCapabilityGuides,
  memoryToolHost,
  migrateProjectCapabilityGuides,
  projectCapabilityNote,
  projectCapabilityTopics,
  readMemoryBriefing,
  Store,
  tokensForAssignment,
} from "@cardigan/store";
import { beginActivity, StallWatch } from "./activity.js";
import {
  type ControlPlane,
  type ControlPlaneOptions,
  startControlPlane,
} from "./assembly.js";
import { checkArtifact, readCheckApproval } from "./check-handoff-artifact.js";
import { startCheckControl } from "./check-handoff-control.js";
import { retryingCheckHeadReader } from "./check-head-retry.js";
import {
  DEFAULT_LISTEN_RETRY_INTERVAL_MS,
  DEFAULT_LISTEN_RETRY_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  resolveServerConfig,
  type ServerConfig,
  type ServerEnv,
} from "./config.js";
import { startDbOptimizeLoop } from "./db-optimize.js";
import { DiagnosticsReader } from "./diagnostics-reader.js";
import { type GitBinding, ServerGit } from "./git.js";
import {
  DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS,
  DEFAULT_HOST_OPS_PATROL_INTERVAL_MS,
} from "./host-ops-patrol.js";
import {
  ImageGenerationService,
  imageGenerationConfigLoader,
} from "./image-generation.js";
import type { ShutdownTimer } from "./lifecycle.js";
import { createListenRetry } from "./listen-retry.js";
import { startTimerLoop, type TimerLoop } from "./loop.js";
import { serverMacosChecks } from "./macos-checks.js";
import { McpReader } from "./mcp-reader.js";
import { mergeProjectSettings } from "./merge-push-loop.js";
import {
  drainMobileSigning,
  openMobileArtifact,
  registerChainCandidate,
  requestMobileSignature,
  signedCandidateSource,
} from "./mobile-signing.js";
import { recordStorageCors } from "./offsite-cors-notice.js";
import { OFFSITE_SYNC_INTERVAL_MS, OffsiteSync } from "./offsite-sync.js";
import { serverProbes } from "./probes.js";
import {
  processHealthHistoryPoints,
  publishProcessHealth,
} from "./process-health.js";
import {
  resumeInterruptedPublications,
  trackedPublisher,
} from "./publication-recovery.js";
import { apkPublisher } from "./publish-artifact.js";
import { approvalPrecheck } from "./publish-precheck.js";
import { centralReleaseTagger } from "./release-tag.js";
import { RepositoryLockMetrics } from "./repository-lock-metrics.js";
import { attentionResolver } from "./stale-attention.js";
import { backfillStreamedInlineImages } from "./streamed-image-backfill.js";
import {
  clearTickProfileSync,
  releaseSha,
  setTickProfileSync,
  TickProfiler,
  TickProfileSwitch,
  tickProfileEnabled,
  tickStoreObserver,
} from "./tick-profile.js";
import { warmCommandEvents } from "./warm-command-events.js";
import { type WebConfig, workbenchOrigins } from "./web/config.js";
import { machineHost } from "./web/machine-host.js";
import { readMergeCheckLogRange } from "./web/merge-check-log.js";
import { workbenchReadOptionsFromEnv } from "./web/read-pool.js";
import {
  type RunningWebServer,
  startWebServer,
  type WebServerOptions,
} from "./web/server.js";
import { sharedFileLibrary } from "./web/shared-files.js";

/**
 * Signing helpers get the shutdown grace minus this margin to finish on their
 * own, then SIGTERM and `MOBILE_SIGNING_TERM_MS` to record `interrupted`; the
 * process exit deadline is the grace plus `SHUTDOWN_EXIT_MARGIN_MS` (C-601).
 */
const MOBILE_SIGNING_DRAIN_MARGIN_MS = 3_000;
const MOBILE_SIGNING_TERM_MS = 2_000;

export interface StartServerOptions {
  /** Explicit production role. Omitted only for embedded single-process callers. */
  readonly role?: "web" | "background";
  /**
   * C-614: directory of the private OSS storage credential; defaults to
   * `<config dir>/storage`. `false` disables the off-site copy entirely.
   */
  readonly offsiteStorageDir?: string | false;
  /** Activate the launch publisher only while this process owns the dispatch lock. */
  readonly backgroundReady?: Promise<void>;
  readonly onBackgroundOwner?: () => () => void;
  readonly env?: ServerEnv;
  readonly config?: ServerConfig;
  /** Inject a store (tests); otherwise one is opened from the config. */
  readonly store?: Store;
  readonly log?: Logger;
  readonly warn?: (message: string) => void;
  /** Trusted artifact reader port; production uses the built executable identity. */
  readonly checkArtifact?: typeof checkArtifact;
  /**
   * M3.5: the Dispatcher and RuntimeMonitor loops. Omitted in tests that only
   * need the MCP endpoint; `runServer` always provides it.
   */
  readonly dispatcher?: Omit<ControlPlaneOptions, "store" | "git">;
  /**
   * M4.4: the Git assembly. `runServer` passes one that also routes workspace
   * Git through the Agent in agent-ssh mode; tests get the local default.
   */
  readonly git?: GitBinding;
  /**
   * The Agent execution entry. agent-ssh mode cannot run workspace Git without
   * it, so the server refuses to start rather than fall back to the host
   * identity inside an Agent-writable repository (§3.4, §14).
   */
  readonly captureAgent?: (
    command: "git",
    args: readonly string[],
    timeoutMs?: number,
  ) => Promise<
    | { readonly ok: true; readonly value: string }
    | {
        readonly ok: false;
        readonly error: { readonly code: string; readonly message: string };
      }
  >;
  /**
   * M5.1: the Workbench listener. Deliberately a separate listener from the MCP
   * endpoint (§3.1); absent in tests that only exercise the MCP surface.
   */
  readonly web?: {
    readonly launchSettings?: WebServerOptions["launchSettings"];
    readonly config: WebConfig;
    readonly log?: (event: Readonly<Record<string, unknown>>) => void;
    /** SSE cadence; tests shorten it. */
    readonly stream?: {
      readonly pollMs?: number;
      readonly heartbeatMs?: number;
    };
    /** Drives the request grace period after `close()`; tests control it. */
    readonly shutdownTimer?: ShutdownTimer;
  };
}

export interface CardiganServer {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  /** The store the MCP endpoint reads and writes. */
  readonly store: Store;
  /** The Workbench listener, when this server was started with one. */
  readonly web?: RunningWebServer;
  close(): Promise<void>;
}

/**
 * Assemble the control plane: open the store (running migrations), hand it to
 * the MCP server as a `McpBackend`, and listen on loopback.
 */
export async function startCardiganServer(
  options: StartServerOptions = {},
): Promise<CardiganServer> {
  if (options.role === "background" && !options.dispatcher)
    throw new Error("Background role requires control-plane wiring");
  if (options.role === "web" || !options.dispatcher)
    return assembleServer(options);
  const config =
    options.config ?? resolveServerConfig(options.env ?? process.env);
  const execution =
    config.execution ??
    resolveExecutionConfig({
      ...(options.env ?? process.env),
      CARDIGAN_DATA_DIR: config.dataDir,
    });
  await secureDataDirectory({ ...execution, dataDir: config.dataDir });
  // Same lifetime as the background process; a crash closes the lock descriptor.
  // Reuse the existing supervisor lock acquisition budget, without retry rules.
  const unlock = await acquireRepositoryFlock(
    join(config.dataDir, "locks", "background.lock"),
    1,
  );
  let stopPublishing: (() => void) | undefined;
  try {
    stopPublishing = options.onBackgroundOwner?.();
    const server = await assembleServer(options);
    return {
      ...server,
      close: async () => {
        await server.close();
        stopPublishing?.();
        await unlock();
      },
    };
  } catch (error) {
    stopPublishing?.();
    await unlock();
    throw error;
  }
}

export {
  resumeInterruptedPublications,
  trackedPublisher,
} from "./publication-recovery.js";

async function assembleServer(
  options: StartServerOptions,
): Promise<CardiganServer> {
  const config =
    options.config ?? resolveServerConfig(options.env ?? process.env);
  const execution =
    config.execution ??
    resolveExecutionConfig({
      ...(options.env ?? process.env),
      CARDIGAN_DATA_DIR: config.dataDir,
    });
  const runtimeEnv = options.env ?? process.env;
  const session = runtimeEnv.CARDIGAN_HC_SESSION ?? DEFAULT_HC_SESSION;
  // C-155: confirm the data directory is private and host-owned before
  // trusting anything inside it, including the runtime registration.
  await secureDataDirectory({ ...execution, dataDir: config.dataDir });
  // C-152: an existing agent-ssh registration is never downgraded by a shell
  // that merely forgot runtime.env; switching to local must be explicit.
  // Only a missing file means "not registered"; an unreadable or corrupt one
  // might hide an agent-ssh registration, so it stops the start (V-489).
  const previous = await readRegisteredRuntime(config.dataDir).catch(
    (error: unknown) => {
      throw new Error(
        `拒绝启动：无法读取数据目录中已有的运行时登记 ${REGISTERED_RUNTIME_FILE}（${error instanceof Error ? error.message : String(error)}）；它可能记录着 agent-ssh，不能当作未登记。请修复该文件的权限或内容；确认要重新登记时，先把它移走，再用正确的运行环境启动 server。`,
        { cause: error },
      );
    },
  );
  if (
    previous?.mode === "agent-ssh" &&
    execution.mode === "local" &&
    (runtimeEnv.CARDIGAN_RUNTIME_MODE ?? "") === ""
  )
    throw new Error(
      `拒绝启动：数据目录已登记 ${describeRuntime(previous)}，当前环境没有设置 CARDIGAN_RUNTIME_MODE（没有加载 runtime.env）。请加载 runtime.env 后再启动；确实要改为本机模式时显式设置 CARDIGAN_RUNTIME_MODE=local。`,
    );
  if (execution.mode === "local")
    (options.warn ?? ((message) => process.stderr.write(`${message}\n`)))(
      LOCAL_RUNTIME_WARNING,
    );
  if (options.dispatcher?.runtime instanceof RuntimeTargets)
    options.dispatcher.runtime.assertRegistration(execution, session);
  const store = options.store ?? Store.open({ dataDir: config.dataDir });
  const ownsStore = options.store === undefined;
  // C-216: opt-in tick measurement. C-265: the human's `tick-profile`
  // preference turns it on or off at the start of the next loop tick, without
  // a restart; CARDIGAN_TICK_PROFILE=1 still forces it on.
  const warnLine =
    options.warn ?? ((line: string) => process.stderr.write(`${line}\n`));
  const sha = releaseSha();
  let cpuProfile: CpuProfileController | undefined;
  const profiles = new TickProfileSwitch({
    forced: tickProfileEnabled(runtimeEnv),
    enabled: () =>
      store.uow.read((tx) =>
        store
          .listProjects()
          .some((project) =>
            tickProfileOn(tx.project_preferences.get(project.id, project.id)),
          ),
      ),
    create: () =>
      new TickProfiler({
        log: (line) => process.stdout.write(`${JSON.stringify(line)}\n`),
        sha,
      }),
    attach: () => store.observe(tickStoreObserver),
    detach: () => store.observe(undefined),
    onError: (error) =>
      warnLine(
        `性能计时开关读取失败，保持当前状态：${error instanceof Error ? error.message : String(error)}`,
      ),
  });
  const syncProfiles = () => {
    profiles.sync();
    cpuProfile?.sync();
  };
  setTickProfileSync(syncProfiles);
  profiles.sync();
  // C-638: always on, independent of the switch above: an event-loop stall of
  // 2 s or more logs the loops and requests that were running.
  const stalls = new StallWatch({
    log: (line) => process.stdout.write(`${JSON.stringify(line)}\n`),
    sha,
  });
  // C-638: the web process reads this for the health page (heap vs limit).
  // C-835: both production roles also keep an hourly short history.
  const stopHealth =
    options.role !== undefined
      ? publishProcessHealth(config.dataDir, options.role, {
          historyPoints: processHealthHistoryPoints(runtimeEnv, warnLine),
        })
      : undefined;
  // C-636: always-on repository lock wait/hold times, by operation.
  const lockMetrics = new RepositoryLockMetrics({
    log: (line) => process.stdout.write(`${JSON.stringify(line)}\n`),
    sha,
  });
  let profilerStopped = false;
  const stopProfiler = () => {
    if (profilerStopped) return;
    profilerStopped = true;
    clearTickProfileSync(syncProfiles);
    profiles.close();
    stalls.stop();
    stopHealth?.();
    lockMetrics.stop();
  };
  // Request latencies go to whichever profiler is installed right now.
  const mcpLog: Logger = (entry) => {
    if (entry.event !== "tool") syncProfiles();
    if (entry.event === "http") {
      if (entry.duration_ms !== undefined)
        profiles.profiler?.request("mcp", entry.duration_ms);
    }
    (options.log ?? stdoutLogger)(entry);
  };
  // M4.5: stamp `standing_mode` on rows written before the field existed, so
  // routing and token issuance only ever read the field.
  store.backfillStandingModes();
  // C-819: streamed images uploaded before C-809's check get its verdict once.
  if (options.role !== "web") {
    try {
      const images = await backfillStreamedInlineImages(store, config.dataDir);
      if (images.inline || images.download || images.skipped)
        warnLine(
          `旧流式图片补标记：可内嵌 ${images.inline} 条，只给下载 ${images.download} 条，文件不在本机跳过 ${images.skipped} 条`,
        );
    } catch {
      warnLine("旧流式图片补标记未完成，下次启动重试");
    }
  }
  // C-881: project-level capability notes move into memory; a topic already
  // there is left alone, so this runs on every start.
  if (options.role !== "web")
    for (const project of store.listProjects()) {
      try {
        const report = migrateProjectCapabilityGuides(
          store,
          project.id,
          new Date().toISOString(),
        );
        if (
          report.migrated.length ||
          report.failed.length ||
          report.differs.length
        )
          warnLine(
            `项目 ${project.id} 的项目级能力说明迁入记忆：迁移 ${report.migrated.length} 条，未迁移 ${report.failed.length} 条${report.failed.map((f) => `（${f.topic}：${f.reason}）`).join("")}${report.differs.length ? `；记忆里的文字与原说明不同 ${report.differs.length} 条（${report.differs.join("、")}）` : ""}`,
          );
      } catch {
        warnLine(
          `项目 ${project.id} 的项目级能力说明迁入记忆未完成，下次启动重试`,
        );
      }
    }
  // C-1040: both files are re-read while running; only new projects, machines
  // and project quotas take effect, and a file with a new error is rejected.
  const hostEnv = { ...(options.env ?? process.env) };
  const mergeGate = await liveMergeGateConfig({
    file: mergeGateConfigPath({ env: hostEnv }),
    projects: () =>
      store
        .listProjects()
        .map((p) => ({ id: p.id, base_branch: p.base_branch ?? "main" })),
    load: (projects) =>
      loadMergeGateConfig({
        dataDir: config.dataDir,
        baseBranches: Object.fromEntries(
          projects.map((p) => [p.id, p.base_branch]),
        ),
        projectIds: projects.map((project) => project.id),
        env: hostEnv,
      }),
  });
  const liveCapacity = await liveRunCapacityConfig({
    file: runCapacityConfigPath({ env: hostEnv }),
    load: () => loadRunCapacityConfig({ env: hostEnv }),
  });
  // C-792: resource slots and project ceilings also have live database overrides.
  const runCapacity = withCapacityOverrides(liveCapacity, store.database);
  const targets = options.dispatcher?.runtime;
  const leases = new MachineLeases(
    store,
    runCapacity,
    targetProbe(async (project, machine_id) =>
      targets instanceof RuntimeTargets
        ? (
            await targets.forLaunch(project, {
              machine_id,
              runtime_ref: null,
            })
          ).execution
        : execution,
    ),
    targets instanceof RuntimeTargets
      ? targets.publicationResourceProbe
      : undefined,
  );
  configureMachinePlacement(
    store,
    config.dataDir,
    { ...runtimeEnv },
    runCapacity,
    () => options.dispatcher?.upstream,
  );
  let adbWarnings: string[] = [];
  try {
    adbWarnings = adbEnvironmentWarnings(
      loadRuntimeWorkers(config.dataDir, runtimeWorkersPath({ ...runtimeEnv })),
      runCapacity,
    );
  } catch {
    // An invalid worker file is reported where it is used.
  }
  for (const message of [
    ...mergeGate.errors,
    ...runCapacity.errors,
    ...adbWarnings,
  ])
    (options.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
      message,
    );
  // Use the execution that was resolved above (config or environment): the
  // Agent mode decides whether workspace Git may run as the host at all.
  const git =
    options.git ??
    new ServerGit({
      store,
      dataDir: config.dataDir,
      execution,
      ...(options.dispatcher?.runtime instanceof RuntimeTargets
        ? { targets: options.dispatcher.runtime }
        : {}),
      // P2a-12 C: reconcile a project's remote check directories over SSH.
      checkExecutor: (project_id) => {
        const settings = mergeGate.forProject(project_id);
        return settings.status === "enabled" &&
          settings.executor &&
          settings.executor.type !== "github"
          ? executorExecution(settings.executor, execution)
          : undefined;
      },
      ...(config.checkCleanupGraceMs === undefined
        ? {}
        : { checkCleanupGraceMs: config.checkCleanupGraceMs }),
      ...(options.captureAgent === undefined
        ? {}
        : { captureAgent: options.captureAgent }),
      onSourceError: (entry) =>
        process.stdout.write(`${JSON.stringify(entry)}\n`),
      onSourceLock: (entry) =>
        process.stdout.write(`${JSON.stringify(entry)}\n`),
      onVerifySteps: (entry) =>
        process.stdout.write(`${JSON.stringify(entry)}\n`),
      onLockSample: lockMetrics.record,
    });

  const probes = serverProbes({
    store,
    dataDir: config.dataDir,
    env: runtimeEnv,
    git,
    configuration: mergeGate,
    releaseSha: sha,
    execution,
  });
  const macosChecks = serverMacosChecks({
    store,
    dataDir: config.dataDir,
    env: runtimeEnv,
    git,
    configuration: mergeGate,
  });
  // C-734: host-run image generation. The provider key is read from the
  // host-only file named in image-generation.yaml at call time; it never
  // reaches Agent environments, events or logs.
  const imageGeneration = new ImageGenerationService({
    store,
    dataDir: config.dataDir,
    config: imageGenerationConfigLoader(
      runtimeEnv.CARDIGAN_CONFIG_DIR ??
        join(
          process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"),
          "cardigan",
        ),
    ),
  });
  // A job cut off by a restart is reported failed, never re-billed.
  if (options.role !== "background")
    try {
      imageGeneration.recover();
    } catch {}

  // Assigned once, read from `close()`; the compiler cannot see through the
  // callback, so use `let` with a definite type.
  const hostOpsOptions:
    | ConstructorParameters<typeof HostOpsService>[0]
    | undefined = options.dispatcher
    ? {
        store,
        runtime: options.dispatcher.runtime,
        ...(config.workerInspectionIntervalMs
          ? { workerInspectionIntervalMs: config.workerInspectionIntervalMs }
          : {}),
        workerExecution: (project, machine) => {
          const runtime = options.dispatcher?.runtime;
          if (!(runtime instanceof RuntimeTargets))
            throw new Error("Worker registry unavailable");
          return runtime.resolve(project, machine).execution;
        },
        snapshot: options.dispatcher.snapshot,
        ...(git.stallBackup ? { stallBackup: git.stallBackup.bind(git) } : {}),
        get upstream() {
          return options.dispatcher?.upstream;
        },
        contextUsage: {
          execution,
          cacheDir:
            config.contextUsageCacheDir ??
            join(
              execution.mode === "local"
                ? execution.dataDir
                : execution.agentRoot,
              "shared",
              "context-usage",
            ),
          staleAfterMs: config.contextUsageStaleAfterMs ?? 600_000,
          ...(config.contextRestartRetryDelaysMs
            ? { restartRetryDelaysMs: config.contextRestartRetryDelaysMs }
            : {}),
        },
        scrubCredentials: async (project, assignment, ref) => {
          const runtime = options.dispatcher?.runtime;
          const targetExecution =
            runtime instanceof RuntimeTargets && ref
              ? runtime.executionForRef(ref, project)
              : execution;
          await scrubRunCredentials(targetExecution, project, assignment, ref);
          // C-152: a terminal started in local mode left its credentials
          // under the private data directory, not the Agent root.
          if (
            ref &&
            execution.mode !== "local" &&
            ref.runtime_machine === "local"
          )
            await scrubRunCredentials(
              { mode: "local", dataDir: config.dataDir },
              project,
              assignment,
            );
        },
        ownsRuntimeRef: (ref) =>
          options.dispatcher?.runtime instanceof RuntimeTargets
            ? options.dispatcher.runtime.ownsRef(ref)
            : runtimeOwnsRef(execution, ref),
        runtimeLabel: describeRuntime(execution),
        hcSession: session,
        ...(runCapacity.scarceInactiveCancel
          ? { scarceResources: runCapacity.scarceInactiveCancel.resources }
          : {}),
        resourceLimits: runCapacity.resourcesForMachine,
        orphanProcesses: leases.orphans,
        iosSimulators: leases.ios,
        onError: (error) =>
          options.dispatcher?.onError?.(
            new Error(
              `context patrol failed: ${redactFailureLine(error instanceof Error ? error.message : String(error))}`,
            ),
          ),
        settings: (project) => ({
          merge_gate_enabled:
            mergeGate.forProject(project).status === "enabled",
        }),
        ...(options.dispatcher.clock
          ? { clock: options.dispatcher.clock }
          : {}),
      }
    : undefined;
  const hostOps = hostOpsOptions
    ? new HostOpsService(hostOpsOptions)
    : undefined;
  const databaseFile = String(
    store.database.prepare("PRAGMA database_list").get()?.file ?? "",
  );
  const diagnostics =
    hostOpsOptions && options.role !== "background" && databaseFile
      ? new DiagnosticsReader(
          {
            dbPath: databaseFile,
            get upstream() {
              return hostOpsOptions.upstream;
            },
            ...(hostOpsOptions.contextUsage
              ? { contextUsage: hostOpsOptions.contextUsage }
              : {}),
          },
          hostOpsOptions.runtime,
          hostOpsOptions.clock,
        )
      : undefined;
  // C-648: project_snapshot reads off the Web event loop.
  const reader =
    options.role !== "background" && databaseFile
      ? new McpReader({ dbPath: databaseFile })
      : undefined;
  const listen = createListenRetry({
    intervalMs:
      config.listenRetryIntervalMs ?? DEFAULT_LISTEN_RETRY_INTERVAL_MS,
    timeoutMs: config.listenRetryTimeoutMs ?? DEFAULT_LISTEN_RETRY_TIMEOUT_MS,
    warn: options.warn ?? ((line) => process.stderr.write(`${line}\n`)),
  });
  const mobileSigning =
    options.role !== "background" &&
    execution.mode === "agent-ssh" &&
    runtimeEnv.CARDIGAN_MOBILE_SIGNING === "1";
  // C-609: one publisher per server, so its shutdown marks cut-off uploads.
  const publisher =
    options.role !== "background" &&
    execution.mode === "agent-ssh" &&
    runtimeEnv.CARDIGAN_ARTIFACT_PUBLICATION === "1"
      ? trackedPublisher(store, apkPublisher(config.dataDir))
      : undefined;
  // C-953: release tags in the central repository, when the target has a template.
  // C-957: a plain publish approval's source commit from its signed candidate.
  const tagRelease = publisher
    ? centralReleaseTagger(config.dataDir, {
        signedSource: (project, sha256) =>
          signedCandidateSource(config.dataDir, project, sha256),
      })
    : undefined;
  let mcp: RunningServer;
  try {
    mcp =
      options.role === "background"
        ? {
            host: config.host,
            port: config.port,
            url: `http://${config.host === "::1" ? "[::1]" : config.host}:${config.port}/mcp`,
            toolCatalog: defaultToolCatalog,
            toolCatalogSnapshot: defaultToolCatalogSnapshot,
            close: async () => {},
          }
        : await listen(config.port, () =>
            startMcpServer({
              // The store satisfies McpBackend structurally; this keeps mcp-server
              // depending on domain only (§20.2).
              store: store as McpBackend,
              // C-638: stall attribution and lock timing by channel.
              beginRequest: () => beginActivity("request", "mcp"),
              probeHost: probes,
              macosCheckHost: macosChecks,
              imageGenerator: imageGeneration,
              // C-685: shared file library; signs OSS URLs, never relays bytes.
              sharedFiles: sharedFileLibrary(store, config.dataDir),
              // C-726: read-only capability usage notes of the caller's project.
              capabilityGuides: (project) =>
                listCapabilityGuides(store, project),
              // C-881: migrated project-level notes are read from memory.
              projectCapabilityNote: (project, topic, entries) =>
                projectCapabilityNote(store, project, topic, entries),
              projectCapabilityTopics: (project, entries) =>
                projectCapabilityTopics(store, project, entries),
              // C-880: layered memory (project layer) for the memory tools.
              memory: memoryToolHost(store),
              // C-881: on_match summaries and change notices in get_updates.
              memoryBriefing: (project, input) =>
                readMemoryBriefing(store, project, input),
              ...(publisher ? { publishArtifact: publisher } : {}),
              ...(tagRelease ? { tagRelease } : {}),
              // C-754: a publish approval reaches no one unless this host could honour it.
              precheckPublication: publisher
                ? approvalPrecheck(config.dataDir)
                : async () => ["本主机未开启测试包外发"],
              ...(mobileSigning
                ? {
                    openMobileArtifact: (scope, id, current) =>
                      openMobileArtifact(config.dataDir, scope, id, current),
                    signMobile: (scope, current, chain) =>
                      requestMobileSignature(
                        config.dataDir,
                        scope,
                        current,
                        {},
                        chain,
                        (signing) =>
                          holdLongOperation(store, {
                            kind: "mobile_signing",
                            project_id: signing.project,
                            card_id: signing.card,
                            label: `受管送签（${signing.platform}）`,
                          }),
                      ),
                    chainSigning: (scope, candidate, current) =>
                      registerChainCandidate(
                        config.dataDir,
                        scope,
                        candidate,
                        current,
                      ),
                  }
                : {}),
              // C-923: a standing session's revoked Token still in use is
              // recorded; the stall patrol ends the old process or restarts.
              onRevokedTokenUse: ({ project_id, ...use }) => {
                recordRevokedTokenSighting(
                  store,
                  options.dispatcher?.clock ?? wallClock,
                  project_id,
                  use,
                );
              },
              enqueueOwnerMessage: (actor, input, revalidate) =>
                enqueueOwnerMessage(store, actor, input, revalidate),
              reserveResource: (actor, input, revalidate) =>
                leases.reserve(
                  actor,
                  input.machine,
                  input.resource,
                  input.starts_at,
                  input.ends_at,
                  () => new Date().toISOString(),
                  { key: input.idempotency_key, revalidate },
                ),
              auditProbeCall: (actor, code) =>
                store.uow.run((tx) => {
                  tx.global_events.append({
                    id: tx.global_ids.nextEventId(),
                    seq: tx.global_ids.nextEventSequence(),
                    actor: { kind: "system" },
                    type: "probe_call",
                    payload: {
                      project_id: actor.project_id,
                      assignment_id: actor.assignment_id,
                      code,
                    },
                    created_at: new Date().toISOString(),
                  });
                }),
              dataDir: config.dataDir,
              ...(config.attachmentInlineBytes === undefined
                ? {}
                : { attachmentInlineBytes: config.attachmentInlineBytes }),
              ...(config.checkLogLimits
                ? { checkLogLimits: config.checkLogLimits }
                : {}),
              checkLogReader: (input) =>
                readMergeCheckLogRange({
                  dataDir: config.dataDir,
                  projectId: input.project_id,
                  attempt: input.attempt_id,
                  offset: input.offset,
                  limit: input.limit,
                }),
              host: config.host,
              port: config.port,
              proxyHosts: (projectId) =>
                runtimeWorkerMcpHosts(
                  loadRuntimeWorkers(
                    config.dataDir,
                    runtimeWorkersPath({ ...runtimeEnv }),
                  ),
                  projectId,
                ),
              projectSettings: (projectId) => ({
                ...mergeProjectSettings(mergeGate, projectId),
                merge_gate_enabled:
                  mergeGate.forProject(projectId).status !== "disabled",
              }),
              runCapacity: () =>
                store.uow.read((tx) =>
                  machineRunCapacity(store, tx, {
                    defaults: runCapacity.forMachine,
                    maximums: runCapacity.maxForMachine,
                    displayName: runCapacity.displayNameForMachine,
                    reservationsAt: new Date().toISOString(),
                  }),
                ),
              // §3.3: production always verifies against the real Git service, and the
              // verifier follows the project the request belongs to.
              deliveryVerifier: git.verifierFor,
              // C-632: a busy repository lock is retried before failing.
              checkHead: (project) =>
                retryingCheckHeadReader(git, project, config.checkHeadRetry),
              ...(hostOps
                ? {
                    hostOps: {
                      ...hostOps.tools,
                      ...(diagnostics
                        ? {
                            read: (context, project) =>
                              diagnostics.read(context, project),
                          }
                        : {}),
                    },
                  }
                : {}),
              pinDelivery: (request) => git.pinDelivery(request),
              // C-1095: host ops / PM Office close needs_attention rows.
              resolveAttention: attentionResolver(store, () =>
                (options.dispatcher?.clock ?? wallClock).now(),
              ),
              ...(reader
                ? {
                    readProjectSnapshot: (context, input) =>
                      reader.projectSnapshot(context, input),
                  }
                : {}),
              log: mcpLog,
            }),
          );
  } catch (error) {
    await diagnostics?.close();
    await reader?.close();
    await hostOps?.close();
    stopProfiler();
    if (ownsStore) {
      store.close();
    }
    throw error;
  }

  // The Workbench is a second listener on its own loopback port (§3.1). It
  // shares the store but nothing else: a failure here must not leave a
  // half-started server behind.
  let web: RunningWebServer | undefined;
  const checkHost = machineHost(
    store,
    execution,
    session,
    { ...runtimeEnv },
    () => options.dispatcher?.upstream?.browser?.browsers_path,
  );
  const webOptions = options.web;
  // C-644: heavy Workbench reads leave this event loop when the store is a file.
  let workbenchReads: WebServerOptions["workbenchReads"];
  try {
    const reads =
      webOptions !== undefined && options.role !== "background" && databaseFile
        ? workbenchReadOptionsFromEnv({ ...runtimeEnv })
        : undefined;
    workbenchReads = reads && { dbPath: databaseFile, ...reads };
  } catch (error) {
    await diagnostics?.close();
    await hostOps?.close();
    await mcp.close();
    stopProfiler();
    if (ownsStore) store.close();
    throw error;
  }
  if (webOptions !== undefined && options.role !== "background") {
    try {
      web = await listen(webOptions.config.port, () =>
        startWebServer({
          store,
          mergeGate,
          ...(workbenchReads ? { workbenchReads } : {}),
          processRole: options.role === "web" ? "web" : "server",
          ...(hostOps
            ? {
                contextUsage: (project) => hostOps.contextUsage(project),
                executionDiagnostics: (project) =>
                  diagnostics
                    ? diagnostics.execution(project)
                    : hostOps.executionDiagnostics(project),
              }
            : {}),
          ...(options.dispatcher
            ? {
                assignmentOps: {
                  runtime: options.dispatcher.runtime,
                  snapshot: options.dispatcher.snapshot,
                  diff: async (project, assignment) => {
                    const central = git.projectOf(project);
                    if (!central)
                      throw new Error(`项目 ${project} 没有登记中心仓库`);
                    return git.diffWorktree({ project: central, assignment });
                  },
                },
              }
            : {}),
          machineHost: checkHost,
          machineDisplayName: runCapacity.displayNameForMachine,
          resourceLimits: runCapacity.resourcesForMachine,
          capabilityCatalog: () =>
            loadMachineCapabilityCatalog({ ...runtimeEnv }),
          runLimit: runCapacity.forMachine,
          runLimitMaximum: runCapacity.maxForMachine,
          dataDir: config.dataDir,
          config: webOptions.config,
          // C-986 (ADR 0013 §9.2): in local mode Agents share the host
          // account, so only the administrator may sign in. Tests pass
          // `allowMembers` to startWebServer directly; no environment opens it.
          allowMembers: execution.mode !== "local",
          feishuSettingsPath: defaultExtMessagePath({ ...runtimeEnv }),
          ...(webOptions.launchSettings
            ? { launchSettings: webOptions.launchSettings }
            : {}),
          roleLaunchConfig: () => options.dispatcher?.upstream,
          launchProfiles: () =>
            Object.keys(options.dispatcher?.upstream?.profiles ?? {}),
          hcSession: session,
          ...(config.runtimeUnknownGraceMs === undefined
            ? {}
            : { runtimeUnknownGraceMs: config.runtimeUnknownGraceMs }),
          hostOpsPatrolIntervalMs:
            options.dispatcher?.hostOpsPatrolIntervalMs ??
            config.hostOpsPatrolIntervalMs ??
            DEFAULT_HOST_OPS_PATROL_INTERVAL_MS,
          log: (entry) => {
            let event = entry;
            if (entry.event === "web_http") {
              // C-1011: the release, so latencies group by version.
              event = { ...entry, sha };
              syncProfiles();
              const labels = {
                ...(typeof entry.route === "string"
                  ? { route: entry.route }
                  : {}),
                ...(typeof entry.section === "string"
                  ? { section: entry.section }
                  : {}),
              };
              // An event stream's lifetime is no latency; its opening is.
              if (typeof entry.connect_ms === "number")
                profiles.profiler?.request(
                  "web_stream_connect",
                  entry.connect_ms,
                  labels,
                );
              else if (typeof entry.duration_ms === "number")
                profiles.profiler?.request("web", entry.duration_ms, labels);
            }
            (
              webOptions.log ??
              ((line) => process.stdout.write(`${JSON.stringify(line)}\n`))
            )(event);
          },
          ...(webOptions.stream === undefined
            ? {}
            : { stream: webOptions.stream }),
          ...(config.shutdownGraceMs === undefined
            ? {}
            : { shutdownGraceMs: config.shutdownGraceMs }),
          ...(webOptions.shutdownTimer === undefined
            ? {}
            : { shutdownTimer: webOptions.shutdownTimer }),
        }),
      );
    } catch (error) {
      await diagnostics?.close();
      await reader?.close();
      await hostOps?.close();
      await mcp.close();
      stopProfiler();
      if (ownsStore) store.close();
      throw error;
    }
  }

  // Start background work only after every listener is bound. A Web port
  // timeout must not have to drain a merge, dispatch or reconciliation that
  // started during the retry window.
  // C-614: the off-site copy is optional. Without its credential file every
  // read, upload and thumbnail stays local, exactly as before.
  const offsiteStorage =
    options.offsiteStorageDir ??
    join(
      runtimeEnv.CARDIGAN_CONFIG_DIR ??
        process.env.CARDIGAN_CONFIG_DIR ??
        join(homedir(), ".config", "cardigan"),
      "storage",
    );
  const offsite =
    offsiteStorage === false
      ? undefined
      : new Offsite({
          dataDir: config.dataDir,
          storageDir: offsiteStorage,
          role: options.role ?? "server",
        });
  const unregisterOffsite = offsite ? registerOffsite(offsite) : undefined;
  let offsiteSync: OffsiteSync | undefined;
  let offsiteLoop: TimerLoop | undefined;
  const startup = Promise.withResolvers<boolean>();
  // C-1040: pick up merge gate sections and capacity entries added meanwhile.
  const hostConfigLoop = startTimerLoop({
    name: "host-config-reload",
    startup: startup.promise,
    intervalMs: config.hostConfigReloadIntervalMs ?? 5000,
    initialDelayMs: config.hostConfigReloadIntervalMs ?? 5000,
    tick: async () => {
      for (const [file, live] of [
        ["merge-gate.yaml", mergeGate],
        ["run-capacity.yaml", liveCapacity],
      ] as const)
        for (const line of describeConfigReload(file, await live.refresh()))
          warnLine(line);
    },
    onError: () => warnLine("主机配置重新读取未完成，将重试"),
  });
  let plane: ControlPlane | undefined;
  let extLoop: TimerLoop | undefined;
  let probeLoop: TimerLoop | undefined;
  let macosLoop: TimerLoop | undefined;
  let githubAppLoop: TimerLoop | undefined;
  let dbOptimizeLoop: TimerLoop | undefined;
  let tunnelLoop: TimerLoop | undefined;
  let tunnels: McpTunnels | undefined;
  // C-1026: the tunnel loop first, so no sync restarts a tunnel being stopped.
  const stopTunnels = async () => {
    await tunnelLoop?.stop();
    await tunnels?.stop();
  };
  let extSender: LiveExtMessageSender | undefined;
  if (options.dispatcher !== undefined && options.role !== "web") {
    try {
      // C-1026: relayed workers' Card MCP tunnels live with the background work.
      const supervisor = new McpTunnels({
        dataDir: config.dataDir,
        workers: () =>
          loadRuntimeWorkers(
            config.dataDir,
            runtimeWorkersPath({ ...runtimeEnv }),
          ),
        log: (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`),
      });
      tunnels = supervisor;
      tunnelLoop = startTimerLoop({
        name: "mcp-tunnels",
        startup: startup.promise,
        intervalMs: 5000,
        tick: async () => supervisor.sync(),
        onError: () => warnLine("MCP 回连隧道同步未完成，将重试"),
      });
      probeLoop = startTimerLoop({
        name: "probes",
        startup: startup.promise,
        initialDelayMs: 1500,
        intervalMs: 5000,
        slowTickMs: 60000,
        tick: () => probes.tick(),
        onError: () => warnLine("集成探针执行或清理未完成，将重试"),
      });
      macosLoop = startTimerLoop({
        name: "macos-checks",
        startup: startup.promise,
        initialDelayMs: 2000,
        intervalMs: 15000,
        slowTickMs: 120000,
        tick: () => macosChecks.tick(),
        onError: () => warnLine("macOS 检查执行或清理未完成，将重试"),
      });
      // C-1041: a GitHub bootstrap waiting on the App continues once it is installed.
      const githubAppClock = options.dispatcher.clock ?? wallClock;
      githubAppLoop = startTimerLoop({
        name: "github-app-coverage",
        startup: startup.promise,
        initialDelayMs: 10_000,
        intervalMs: GITHUB_APP_RECHECK_INTERVAL_MS,
        slowTickMs: 60_000,
        tick: () =>
          recheckGithubApps({
            store,
            dataDir: config.dataDir,
            clock: githubAppClock,
            // C-1067: the App coverage API requests use the host GitHub proxy too.
            ...(mergeGate.githubProxy ? { proxy: mergeGate.githubProxy } : {}),
            onError: (project) =>
              warnLine(`项目 ${project} 的 GitHub App 覆盖复检未完成，将重试`),
          }),
        onError: () => warnLine("GitHub App 覆盖复检未完成，将重试"),
      });
      dbOptimizeLoop = startDbOptimizeLoop({
        store,
        startup: startup.promise,
        onError: () => warnLine("数据库统计信息维护未完成，将重试"),
      });
      const mergeIntervalMs =
          options.dispatcher.mergeIntervalMs ?? config.mergeIntervalMs,
        mergeWatchdogMs =
          options.dispatcher.mergeWatchdogMs ?? config.mergeWatchdogMs,
        frameworkWaitReminderMs =
          options.dispatcher.frameworkWaitReminderMs ??
          config.frameworkWaitReminderMs,
        storySummaryHandoffMs =
          options.dispatcher.storySummaryHandoffMs ??
          config.storySummaryHandoffMs,
        officeHandoffMs =
          options.dispatcher.officeHandoffMs ?? config.officeHandoffMs,
        mergeBlockedReminderMs =
          options.dispatcher.mergeBlockedReminderMs ??
          config.mergeBlockedReminderMs,
        cleanupIntervalMs =
          options.dispatcher.cleanupIntervalMs ?? config.cleanupIntervalMs,
        reconcileIntervalMs =
          options.dispatcher.reconcileIntervalMs ?? config.reconcileIntervalMs,
        backupIntervalMs =
          options.dispatcher.backupIntervalMs ?? config.backupIntervalMs,
        centralMaintenanceWindow =
          options.dispatcher.centralMaintenanceWindow ??
          config.centralMaintenanceWindow,
        centralMaintenanceIntervalMs =
          options.dispatcher.centralMaintenanceIntervalMs ??
          config.centralMaintenanceIntervalMs,
        centralCruftIntervalMs =
          options.dispatcher.centralCruftIntervalMs ??
          config.centralCruftIntervalMs,
        centralRefRetentionMs =
          options.dispatcher.centralRefRetentionMs ??
          config.centralRefRetentionMs,
        attachmentIntervalMs =
          options.dispatcher.attachmentIntervalMs ??
          config.attachmentIntervalMs;
      const served = mcp;
      // C-797: keeps each served catalog's structure for later compatibility.
      const toolCatalogs = new ToolCatalogKeeper(
        store,
        options.dispatcher.clock ?? wallClock,
        options.dispatcher.onError,
      );
      plane = startControlPlane({
        machineHost: checkHost,
        // P2a-10 A: the fingerprint comes from the endpoint's own tool set, so
        // it always matches what a new session would list.
        toolCatalog: (assignment, project) => {
          const role = store.uow.read((tx) =>
            getRoleVersion(
              tx,
              project,
              assignment.role_id,
              assignment.role_version,
            ),
          );
          const allowed =
            tokensForAssignment(store.database, project, assignment.id).at(-1)
              ?.allowed_tools ?? role?.allowed_tools;
          // P2a-3: plus the verifier launch-environment revision, so a session
          // launched without the build checkout environment is replaced once.
          return allowed === undefined || role === undefined
            ? undefined
            : sessionFingerprint(
                toolCatalogs.record(
                  served.toolCatalogSnapshot(allowed, assignment),
                ),
                role,
                assignment,
              );
        },
        toolCatalogCompatible: (previous, current) =>
          toolCatalogs.compatible(previous, current),
        ...(config.providerFailureThreshold !== undefined
          ? { providerFailureThreshold: config.providerFailureThreshold }
          : {}),
        ...(config.providerCooldownMs !== undefined
          ? { providerCooldownMs: config.providerCooldownMs }
          : {}),
        ...(config.mcpHandshakeTimeoutMs !== undefined
          ? { mcpHandshakeTimeoutMs: config.mcpHandshakeTimeoutMs }
          : {}),
        ...options.dispatcher,
        startup: startup.promise,
        ...((options.dispatcher.runtimeFailureLimit ??
          config.runtimeFailureLimit) === undefined
          ? {}
          : {
              runtimeFailureLimit:
                options.dispatcher.runtimeFailureLimit ??
                config.runtimeFailureLimit,
            }),
        ...((options.dispatcher.runtimeUnknownGraceMs ??
          config.runtimeUnknownGraceMs) === undefined
          ? {}
          : {
              runtimeUnknownGraceMs:
                options.dispatcher.runtimeUnknownGraceMs ??
                config.runtimeUnknownGraceMs,
            }),
        ...(hostOps
          ? {
              hostOpsTick: () => hostOps.tick(),
              // C-1093: the patrol wakes host ops only on findings or at the backstop.
              hostOpsPatrolDiagnose: (
                project: ProjectId,
                assignment: Assignment["id"],
              ) => hostOps.patrolFindings(project, assignment),
              inspectHarnessActivity: (
                project: ProjectId,
                stopTarget?: Assignment["id"],
                localOnly?: boolean,
              ) =>
                hostOps.inspectHarnessActivity(project, stopTarget, localOnly),
              recordLaunchEvidence: (
                project: ProjectId,
                run: RunId,
                reason: NonNullable<Run["dispatch_stop"]>["reason"],
              ) => hostOps.recordLaunchEvidence(project, run, reason),
              harnessActivity: (
                project: ProjectId,
                assignment: Assignment["id"],
              ) => hostOps.harnessActivity(project, assignment),
              harnessFileActivity: (
                project: ProjectId,
                assignment: Assignment["id"],
              ) => hostOps.harnessFileActivity(project, assignment),
            }
          : {}),
        hostOpsPatrolIntervalMs:
          options.dispatcher.hostOpsPatrolIntervalMs ??
          config.hostOpsPatrolIntervalMs ??
          DEFAULT_HOST_OPS_PATROL_INTERVAL_MS,
        hostOpsPatrolBackstopMs:
          options.dispatcher.hostOpsPatrolBackstopMs ??
          config.hostOpsPatrolBackstopMs ??
          DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS,
        staleAttentionMs:
          options.dispatcher.staleAttentionMs ??
          config.staleAttentionMs ??
          DEFAULT_STALE_ATTENTION_MS,
        ...((options.dispatcher.intervalMs ?? config.dispatchIntervalMs) ===
        undefined
          ? {}
          : {
              intervalMs:
                options.dispatcher.intervalMs ?? config.dispatchIntervalMs,
            }),
        ...((options.dispatcher.dispatchTimeoutMs ??
          config.dispatchTimeoutMs) === undefined
          ? {}
          : {
              dispatchTimeoutMs:
                options.dispatcher.dispatchTimeoutMs ??
                config.dispatchTimeoutMs,
            }),
        store,
        git,
        mergeGate: {
          configuration: mergeGate,
          execution,
          ...(config.recoveryInspectionIntervalMs === undefined
            ? {}
            : {
                recoveryInspectionIntervalMs:
                  config.recoveryInspectionIntervalMs,
              }),
          ...(config.recoveryRetryCapMs === undefined
            ? {}
            : { recoveryRetryCapMs: config.recoveryRetryCapMs }),
          ...(config.recoveryOccupiedLimitMs === undefined
            ? {}
            : { recoveryOccupiedLimitMs: config.recoveryOccupiedLimitMs }),
        },
        runLimit: runCapacity.forMachine,
        runLimitMaximum: runCapacity.maxForMachine,
        leases,
        projectQuota: runCapacity.projectQuota,
        resourceLimits: runCapacity.resourcesForMachine,
        queuedRecheckAfterMs: runCapacity.queuedRecheckAfterMs,
        queuedMigrateAfterMs: runCapacity.queuedMigrateAfterMs,
        queuedMigrationCooldownMs: runCapacity.queuedMigrationCooldownMs,
        inboxStallAfterMs: runCapacity.inboxStallAfterMs,
        inactiveCancelAfterMs: runCapacity.inactiveCancelAfterMs,
        scarceInactiveCancel: runCapacity.scarceInactiveCancel,
        // Test overrides win; otherwise the server configuration decides.
        ...(mergeIntervalMs === undefined ? {} : { mergeIntervalMs }),
        ...(mergeWatchdogMs === undefined ? {} : { mergeWatchdogMs }),
        ...(frameworkWaitReminderMs === undefined
          ? {}
          : { frameworkWaitReminderMs }),
        ...(storySummaryHandoffMs === undefined
          ? {}
          : { storySummaryHandoffMs }),
        ...(officeHandoffMs === undefined ? {} : { officeHandoffMs }),
        ...(mergeBlockedReminderMs === undefined
          ? {}
          : { mergeBlockedReminderMs }),
        ...(cleanupIntervalMs === undefined ? {} : { cleanupIntervalMs }),
        buildRetry: {
          ...(config.buildRetryBaseMs === undefined
            ? {}
            : { baseMs: config.buildRetryBaseMs }),
          ...(config.buildRetryMaxMs === undefined
            ? {}
            : { maxMs: config.buildRetryMaxMs }),
        },
        ...(reconcileIntervalMs === undefined ? {} : { reconcileIntervalMs }),
        ...(backupIntervalMs === undefined ? {} : { backupIntervalMs }),
        ...(centralMaintenanceWindow === undefined
          ? {}
          : { centralMaintenanceWindow }),
        ...(centralMaintenanceIntervalMs === undefined
          ? {}
          : { centralMaintenanceIntervalMs }),
        ...(centralCruftIntervalMs === undefined
          ? {}
          : { centralCruftIntervalMs }),
        ...(centralRefRetentionMs === undefined
          ? {}
          : { centralRefRetentionMs }),
        centralMaintenanceLog: (line) =>
          process.stdout.write(`${JSON.stringify(line)}\n`),
        ...(attachmentIntervalMs === undefined ? {} : { attachmentIntervalMs }),
        // The blob GC sweeps `<dataDir>/attachments`; §9.3.
        dataDir: config.dataDir,
      });
      if (offsite) {
        // C-628: only this (background) role syncs; the flock inside each
        // tick keeps any other process on standby, so one host never scans
        // and hashes twice at the same time.
        const clock = options.dispatcher.clock ?? wallClock;
        const sync = new OffsiteSync({
          offsite,
          store,
          role: options.role ?? "server",
          log: (line) => process.stdout.write(`${JSON.stringify(line)}\n`),
          // C-807: browser uploads from the Workbench need a bucket CORS rule.
          ...(options.web
            ? { corsOrigins: workbenchOrigins(options.web.config) }
            : {}),
          onCors: (report) => recordStorageCors(store, report, clock),
        });
        offsiteSync = sync;
        offsiteLoop = startTimerLoop({
          name: "offsite-sync",
          startup: startup.promise,
          initialDelayMs: 5000,
          intervalMs: OFFSITE_SYNC_INTERVAL_MS,
          // A large artifact may take minutes; that is expected, not a stall.
          slowTickMs: 15 * 60_000,
          continueSoon: () => sync.continueSoon,
          tick: () => sync.tick(),
          onError: () => warnLine("附件异地同步本轮未完成，将重试"),
        });
      }
      extSender = new LiveExtMessageSender(
        defaultExtMessagePath({ ...runtimeEnv }),
        {
          store,
          gate: (project) => ({
            ...mergeProjectSettings(mergeGate, project),
            merge_gate_enabled:
              mergeGate.forProject(project).status !== "disabled",
          }),
        },
      );
      extSender.start();
      const notificationSender = extSender;
      extLoop = startTimerLoop({
        name: "ext-message",
        startup: startup.promise,
        initialDelayMs: 1000,
        intervalMs:
          options.dispatcher.intervalMs ?? config.dispatchIntervalMs ?? 1000,
        tick: () => notificationSender.tick(),
        onError: () => options.warn?.("外部通知循环失败，将在下一轮恢复"),
      });
    } catch (error) {
      startup.resolve(false);
      offsiteSync?.stop();
      await Promise.allSettled([
        hostConfigLoop.stop(),
        extSender?.stop(),
        extLoop?.stop(),
        probeLoop?.stop(),
        macosLoop?.stop(),
        githubAppLoop?.stop(),
        dbOptimizeLoop?.stop(),
        stopTunnels(),
        offsiteLoop?.stop(),
        plane?.stop(),
      ]);
      unregisterOffsite?.();
      await web?.close();
      await diagnostics?.close();
      await reader?.close();
      await hostOps?.close();
      await mcp.close();
      stopProfiler();
      if (ownsStore) store.close();
      throw error;
    }
  }

  let checkControl: Awaited<ReturnType<typeof startCheckControl>> | undefined;
  // C-152: register only once every listener is up, so a failed or
  // competing start (e.g. EADDRINUSE) cannot replace the live server's entry.
  try {
    if (
      process.platform === "linux" &&
      options.role !== "web" &&
      options.dispatcher &&
      git instanceof ServerGit
    ) {
      const artifact = options.checkArtifact ?? checkArtifact;
      const startupArtifact = await artifact().catch(() => {
        (options.warn ?? ((line: string) => process.stderr.write(`${line}\n`)))(
          "检查移交已禁用（artifact_unavailable）：启动制品身份核验失败。请修复制品后重新启动控制进程；普通 Run/Web 继续运行。",
        );
        return undefined;
      });
      checkControl = await startCheckControl({
        store,
        git: Object.freeze({
          projectOf: git.projectOf.bind(git),
          verifyCheckCandidate: git.verifyCheckCandidate.bind(git),
          distribute: git.distribute.bind(git),
        }),
        execution,
        configuration: mergeGate,
        freshConfiguration: () =>
          loadMergeGateConfig({
            dataDir: config.dataDir,
            baseBranches: Object.fromEntries(
              store.listProjects().map((p) => [p.id, p.base_branch ?? "main"]),
            ),
            projectIds: store.listProjects().map((p) => p.id),
            env: { ...(options.env ?? process.env) },
          }),
        approval: () => readCheckApproval(config.dataDir),
        artifact,
        startupArtifact,
      });
    }
    if (options.role !== "background")
      await writeRegisteredRuntime(config.dataDir, execution, session);
  } catch (error) {
    startup.resolve(false);
    await checkControl?.close();
    await web?.close();
    offsiteSync?.stop();
    await Promise.allSettled([
      hostConfigLoop.stop(),
      extSender?.stop(),
      extLoop?.stop(),
      probeLoop?.stop(),
      macosLoop?.stop(),
      githubAppLoop?.stop(),
      dbOptimizeLoop?.stop(),
      stopTunnels(),
      offsiteLoop?.stop(),
      plane?.stop(),
    ]);
    unregisterOffsite?.();
    await diagnostics?.close();
    await reader?.close();
    await hostOps?.close();
    await mcp.close();
    stopProfiler();
    if (ownsStore) store.close();
    throw error;
  }

  // Only explicit split-process roles register targets. Missing release identity
  // disables this optional diagnostic; it never weakens the ordinary server.
  if (options.role === "web" || options.role === "background") {
    try {
      cpuProfile = new CpuProfileController({
        dataDir: config.dataDir,
        role: options.role,
        sha,
        notice: (code) => warnLine(`cpu_profile_${code}`),
      });
    } catch {
      warnLine("cpu_profile_unavailable");
    }
  }
  // runServer releases this only after handlers are installed and stdout reports ready.
  // Embedded servers without a supervisor use completion of their own initialization.
  // C-649: decode histories in short slices before the loops' first ticks.
  const warmed = warmCommandEvents(store);
  if (options.backgroundReady)
    void Promise.all([options.backgroundReady, warmed]).then(() =>
      startup.resolve(true),
    );
  else void warmed.then(() => startup.resolve(true));
  // C-609: publications a restart cut off continue without their caller.
  if (publisher)
    void resumeInterruptedPublications(store, publisher, tagRelease);
  return {
    url: mcp.url,
    host: mcp.host,
    port: mcp.port,
    store,
    ...(web === undefined ? {} : { web }),
    close: async () => {
      // C-609: uploads failing from here on were cut off, not refused.
      publisher?.drain();
      // The Workbench closes first, alongside the control plane: it stops
      // accepting connections and ends every SSE stream at once, so an open
      // browser tab cannot hold the restart while the phase loops drain their
      // current tick (a merge is never cut in half). In-flight requests get
      // the grace period. The MCP endpoint and the store close after both.
      const results = await Promise.allSettled([
        cpuProfile?.close(),
        checkControl?.close(),
        web?.close(),
        plane?.stop(),
        hostConfigLoop.stop(),
        extSender?.stop(),
        extLoop?.stop(),
        probeLoop?.stop(),
        macosLoop?.stop(),
        githubAppLoop?.stop(),
        dbOptimizeLoop?.stop(),
        stopTunnels(),
        (offsiteSync?.stop(), offsiteLoop?.stop()),
        // C-601: in-flight signing helpers end inside the shutdown grace (a
        // margin before the forced exit), never as orphans of this process.
        mobileSigning
          ? drainMobileSigning({
              waitMs:
                (config.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS) -
                MOBILE_SIGNING_DRAIN_MARGIN_MS,
              killMs: MOBILE_SIGNING_TERM_MS,
            })
          : undefined,
      ]);
      await diagnostics?.close();
      await reader?.close();
      await hostOps?.close();
      await mcp.close();
      unregisterOffsite?.();
      stopProfiler();
      if (ownsStore) {
        store.close();
      }
      const failed = results.find((result) => result.status === "rejected");
      if (failed !== undefined) throw failed.reason;
    },
  };
}
