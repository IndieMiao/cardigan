import { createHash, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type {
  CardId,
  Clock,
  HumanProjectRole,
  Member,
  MemberId,
  NeedsYouSection,
  ProjectId,
} from "@cardigan/domain";
import {
  activeOwner,
  decisionDelegation,
  extractQualifiedReferences,
  highRiskPaths,
  humanCardTemplates,
  INDEPENDENT_REVIEW_DELEGATION_MAX,
  independentReviewMaxRounds,
  mergeBatches,
  mergeConfirmSnoozeDefaultMinutes,
  mergeConfirmSnoozeMaxMinutes,
  mergeConfirmStallAfterMinutes,
  OWNER_DEFAULT_LOGIN,
  pmConfirmHumanDecidedMerges,
  pmConfirmRoleRuleImplementations,
  pmMergeConfirmation,
  projectPreferences,
  REVIEW_MAX_ROUNDS_CEILING,
  reviewMaxRounds,
} from "@cardigan/domain";
import type {
  HostOpsService,
  MergeGateConfiguration,
  ReadResourceLimits,
} from "@cardigan/host";
import {
  MAX_ATTACHMENT_BYTES,
  offsiteFor,
  uploadSessionsFor,
} from "@cardigan/mcp-server";
import { resolveDataDirectory } from "@cardigan/runtime-herdr";
import {
  acceptMemberInvitation,
  acceptMemberPasswordReset,
  feishuStatus,
  listRoleVersions,
  MemberAccountError,
  MIN_WEB_PASSWORD_LENGTH,
  manageFeishuBinding,
  type Store,
  type WebSession,
} from "@cardigan/store";
import { beginActivity } from "../activity.js";
import { type BuildInfo, readBuildInfo } from "../build-info.js";
import { DEFAULT_SHUTDOWN_GRACE_MS } from "../config.js";
import { DEFAULT_HOST_OPS_PATROL_INTERVAL_MS } from "../host-ops-patrol.js";
import { type ShutdownTimer, systemShutdownTimer } from "../lifecycle.js";
import { mergeProjectSettings } from "../merge-push-loop.js";
import { type ProcessRole, processHealthView } from "../process-health.js";
import { readActivity } from "./activity-state.js";
import {
  ASSIGNMENT_OPS_ROUTE,
  type AssignmentOps,
  serveAssignmentOps,
} from "./assignment-ops.js";
import { readAttachmentRefs } from "./attachment-ref-read.js";
import {
  serveAttachment,
  serveAttachmentPreview,
  serveVideoPoster,
} from "./attachments.js";
import { serveAvatar } from "./avatars.js";
import { serveCapabilityGuides } from "./capability-guides.js";
import { CARD_FAVORITES_ROUTE, serveCardFavorites } from "./card-favorites.js";
import type { CardsCacheOptions } from "./cards-cache.js";
import {
  allowedHosts,
  bracket,
  requireLoopbackHost,
  type WebConfig,
} from "./config.js";
import { readDecisionHistory } from "./decision-history-state.js";
import { DevicePairings } from "./device-pairings.js";
import { drainTasks } from "./drain-tasks.js";
import {
  capacityMachineConfigs,
  capacityMergeGates,
  ExecutionCapacitySnapshots,
  executionCapacityInputs,
} from "./execution-capacity.js";
import { FeishuSettings } from "./feishu-settings.js";
import {
  applySecurityHeaders,
  cardsQueryLog,
  clearedSessionCookie,
  HttpRejection,
  methodNotAllowed,
  parseCookies,
  type RequestLogTags,
  readJsonBody,
  requestRoute,
  requestSection,
  requireHost,
  requireOrigin,
  SESSION_COOKIE,
  sendError,
  sendJson,
  sendJsonText,
  sessionCookie,
  unauthorized,
} from "./http.js";
import { LaunchSettings } from "./launch-settings.js";
import { LoginLimiter, MAX_LOGIN_FAILURES } from "./login-limiter.js";
import { MachineChecks } from "./machine-checks.js";
import type { MachineHost } from "./machine-host.js";
import { serveMachines } from "./machines.js";
import { serveMembers } from "./members.js";
import { serveMemory } from "./memory.js";
import { readMentionCandidates } from "./mention-candidates.js";
import { serveMergeCheckLog } from "./merge-check-log.js";
import { needsBodyFor } from "./needs-viewer.js";
import {
  viewerProjectRole,
  viewerSees,
  visibleProjects,
  type WebViewer,
  webViewer,
} from "./project-access.js";
import { serveProjectGroups } from "./project-groups.js";
import {
  PROJECT_ICON_ROUTE,
  projectViews,
  serveProjectIcon,
} from "./project-icon.js";
import {
  type ProjectNewLauncher,
  ProjectNewRuns,
  serveProjectNew,
  serveProjectNewStaff,
} from "./project-new.js";
import {
  serveProjectTemplateChoices,
  serveProjectTemplates,
} from "./project-templates.js";
import { qualifiedReferenceResolver } from "./qualified-refs.js";
import {
  contextUsageRevision,
  type ExecutionContexts,
  projectSnapshotView,
  projectState,
  roleDetail,
  roleHistory,
  roleList,
  templateHistory,
  templateList,
  webMemberView,
} from "./read.js";
import {
  fromReadError,
  type HostFacts,
  type HostFactsReader,
  runWorkbenchRead,
  toReadError,
  type WorkbenchReadOp,
  type WorkbenchReadResult,
} from "./read-ops.js";
import { type WorkbenchReadOptions, WorkbenchReadPool } from "./read-pool.js";
import { releaseNotesView } from "./release-notes.js";
import { serveRunMode } from "./run-mode.js";
import { serveSharedFiles } from "./shared-files.js";
import { emptyState } from "./sql-state.js";
import { acceptsGzip, serveStatic } from "./static.js";
import {
  CAPACITY_REVISION_HEADER,
  parseAfter,
  QUEUE_READ_ROUTE,
  QUEUE_REVISION_HEADER,
  queueRevision,
  STREAM_MARK_HEADER,
  type StreamCursor,
  StreamHub,
  serveStream,
} from "./stream.js";
import { serveAttachmentThumbnail } from "./thumbnails.js";
import { serveUploads } from "./uploads.js";
import { VersionLane } from "./version-lane.js";
import { WorkerWizards } from "./worker-wizards.js";
import { serveWrite, type WriteContext } from "./write.js";

const HTTP_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

/**
 * The Workbench listener (M5 plan §3.1).
 *
 * A second, independent HTTP server beside the MCP endpoint: it serves the SPA,
 * the read/写 Workbench API and the SSE stream, and it accepts only a logged-in
 * human session. An MCP Bearer token is never consulted here, and a session
 * cookie is never consulted by the MCP endpoint (§3.2 credential separation).
 */

export interface WebServerOptions {
  readonly feishuSettingsPath?: string;
  readonly launchSettings?: {
    dir: string;
    effective: () => import("@cardigan/roles").LaunchConfig;
    adopt: (generation: import("../live-launch.js").LaunchGeneration) => void;
  };
  readonly machineHost?: MachineHost;
  readonly roleLaunchConfig?: () =>
    | import("@cardigan/roles").LaunchConfig
    | undefined;
  readonly launchProfiles?: () => readonly string[];
  readonly executionDiagnostics?: HostOpsService["executionDiagnostics"];
  /** C-703: start, stop and diff an Assignment from the Workbench. */
  readonly assignmentOps?: AssignmentOps;
  readonly cardsCache?: CardsCacheOptions;
  /**
   * C-644: run the heavy Workbench reads (cards, card detail, Needs You,
   * execution, check-log lookups) in read workers with a private query-only
   * connection. Absent: they run inline on this thread, as before.
   */
  readonly workbenchReads?: WorkbenchReadOptions;
  readonly runLimit?: (machine: string) => number;
  readonly runLimitMaximum?: (machine: string) => number;
  readonly machineDisplayName?: (machine: string) => string | undefined;
  /** MC-4 trusted per-machine resource limits, for the capacity read only. */
  readonly resourceLimits?: ReadResourceLimits;
  /**
   * MC-5 host capability catalog (built-in + private custom keys), read per
   * execution request so catalog edits show without a restart. Keys only.
   */
  readonly capabilityCatalog?: () => readonly {
    readonly key: string;
    readonly os: readonly string[];
  }[];
  /** 按 q(228) 定为 30 分钟；修改配置后重启 Web 服务生效。 */
  readonly queueWarningMinutes?: number;
  /**
   * C-232: the host patrol's latest fresh context samples per Assignment
   * (memory only). Absent without a dispatcher; the column then shows "—".
   */
  readonly contextUsage?: (project: ProjectId) => ExecutionContexts;
  readonly store: Store;
  readonly config: WebConfig;
  /** Structured log line per request, like the MCP endpoint's log. */
  readonly log?: (event: Readonly<Record<string, unknown>>) => void;
  readonly clock?: Clock;
  readonly loginLimiter?: LoginLimiter;
  /**
   * C-986 (ADR 0013 §9.2): whether members other than the administrator may
   * accept invitations and sign in. Off by default; production turns it on
   * only outside the local execution mode.
   */
  readonly allowMembers?: boolean;
  /** Attachment blobs live beside the database (§9.3). */
  readonly dataDir?: string;
  /** C-638: this process on the health page; "web" also shows the background one. */
  readonly processRole?: ProcessRole;
  readonly mergeGate?: MergeGateConfiguration;
  /**
   * C-1043: how “新建项目” starts `cardigan project new`; tests stub it,
   * production runs the CLI beside this server.
   */
  readonly projectNewLauncher?: ProjectNewLauncher;
  /** C-153: the host_ops patrol cadence Needs You quotes to the human. */
  readonly hostOpsPatrolIntervalMs?: number;
  /** C-153: the hc session registered in runtime.json, for operator commands. */
  readonly hcSession?: string;
  /** C-228 / Q-387: failures-only unknown grace before Needs You; 60 s default. */
  readonly runtimeUnknownGraceMs?: number;
  /** SSE cadence; tests shorten it, production uses the plan's 500 ms / 15 s. */
  readonly stream?: {
    readonly pollMs?: number;
    readonly heartbeatMs?: number;
    /** C-986: how often an open stream re-checks its session. */
    readonly sessionCheckMs?: number;
  };
  /**
   * How long in-flight requests may run after `close()` before their
   * connections are cut. SSE streams never get it: they end at once.
   */
  readonly shutdownGraceMs?: number;
  /** Grace-period timer; tests drive it by hand. */
  readonly shutdownTimer?: ShutdownTimer;
}

export interface RunningWebServer {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  /**
   * C-944: resolves once the read workers have built every project's read
   * state (or gave up, or closed); at once without read workers.
   */
  readsWarmed(): Promise<void>;
  close(): Promise<void>;
}

const systemClock: Clock = { now: () => new Date().toISOString() };
const API_PREFIX = "/api/";

interface RequestContext {
  readonly feishuSettings: FeishuSettings | undefined;
  readonly launchSettings: LaunchSettings | undefined;
  readonly wizards: WorkerWizards;
  readonly pairings: DevicePairings;
  readonly checks: MachineChecks;
  readonly host: MachineHost | undefined;
  readonly recordTiming: (stage: string, ms: number) => void;
  /** C-949: fixed, non-secret fields added to this request's `web_http` line. */
  readonly tagLog: (fields: RequestLogTags) => void;
  readonly roleLaunchConfig: WebServerOptions["roleLaunchConfig"];
  readonly launchProfiles: WebServerOptions["launchProfiles"];
  readonly executionDiagnostics: WebServerOptions["executionDiagnostics"];
  readonly assignmentOps: WebServerOptions["assignmentOps"];
  readonly buildInfo: BuildInfo;
  readonly cardsCache: CardsCacheOptions | undefined;
  /** C-644: one heavy read, in its worker when configured, else inline. */
  readonly read: (
    op: WorkbenchReadOp,
    recordTiming?: (stage: string, ms: number) => void,
  ) => Promise<WorkbenchReadResult>;
  readonly needsReadEpoch: string;
  /** C-905: version checks, outside the project read queue. */
  readonly versions: VersionLane;
  /** C-905: shared by the cards version and the pages of every read worker. */
  readonly cardsEpoch: string;
  readonly capacity: ExecutionCapacitySnapshots;
  /** C-945: one revision poll per project, shared by its SSE connections. */
  readonly streamHub: StreamHub;
  readonly runLimit: WebServerOptions["runLimit"];
  readonly runLimitMaximum: WebServerOptions["runLimitMaximum"];
  readonly machineDisplayName: WebServerOptions["machineDisplayName"];
  readonly resourceLimits: WebServerOptions["resourceLimits"];
  readonly capabilityCatalog: WebServerOptions["capabilityCatalog"];
  readonly queueWarningMinutes: number;
  readonly contextUsage: WebServerOptions["contextUsage"];
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly url: URL;
  readonly store: Store;
  readonly config: WebConfig;
  readonly clock: Clock;
  readonly limiter: LoginLimiter;
  readonly allowMembers: boolean;
  readonly dataDir: string;
  readonly processRole: ProcessRole;
  readonly mergeGate: MergeGateConfiguration | undefined;
  readonly projectNew: ProjectNewRuns;
  readonly hostOpsPatrolIntervalMs: number | undefined;
  readonly hcSession: string | undefined;
  readonly runtimeUnknownGraceMs: number | undefined;
  readonly stream: WebServerOptions["stream"];
  readonly shutdown: AbortSignal;
  /** Only the validated Host and explicit configuration decide cookie flags. */
  readonly secureCookie: boolean;
  readonly log: (event: Readonly<Record<string, unknown>>) => void;
}

export async function startWebServer(
  options: WebServerOptions,
): Promise<RunningWebServer> {
  // The listener, not just the config resolver, enforces §0: a config object
  // built by hand must not put the Workbench on a network interface.
  const config: WebConfig = {
    ...options.config,
    host: requireLoopbackHost(options.config.host),
  };
  const { store } = options;
  const buildInfo = readBuildInfo();
  const queueWarningMinutes =
    options.queueWarningMinutes ??
    Number(process.env.CARDIGAN_QUEUE_WARNING_MINUTES ?? 30);
  if (!Number.isSafeInteger(queueWarningMinutes) || queueWarningMinutes < 1)
    throw new Error(
      "CARDIGAN_QUEUE_WARNING_MINUTES 必须是正整数（按 q(228) 定为 30 分钟）",
    );
  const clock = options.clock ?? systemClock;
  const needsReadEpoch = randomUUID();
  const cardsEpoch = randomUUID();
  const limiter = options.loginLimiter ?? new LoginLimiter();
  const log =
    options.log ??
    ((event) => {
      process.stdout.write(`${JSON.stringify(event)}\n`);
    });
  const contextUsage = options.contextUsage;
  const streamHub = new StreamHub({
    pollMs: options.stream?.pollMs,
    log,
    revisions: (project_id) => ({
      queue: queueRevision(store, project_id),
      context: contextUsage
        ? contextUsageRevision(contextUsage(project_id))
        : undefined,
      capacity: capacity.revision(project_id),
    }),
  });
  const dataDir = resolveDataDirectory({
    ...process.env,
    CARDIGAN_DATA_DIR: options.dataDir ?? process.env.CARDIGAN_DATA_DIR,
  });
  // C-1043: one record of the background `project new` runs per server.
  const projectNew = new ProjectNewRuns(dataDir, options.projectNewLauncher);
  const feishuSettings = options.feishuSettingsPath
    ? new FeishuSettings(store, options.feishuSettingsPath)
    : undefined;
  const launchSettings = options.launchSettings
    ? new LaunchSettings(
        store,
        options.launchSettings.dir,
        dataDir,
        options.launchSettings.effective,
        options.launchSettings.adopt,
      )
    : undefined;
  const host = config.host;
  // Filled in once the socket is bound: the Host allow-list needs the port.
  let boundPort = 0;
  // Aborted by close(): SSE streams end, and responses stop keeping sockets.
  const shutdown = new AbortController();
  const checks = new MachineChecks(
    store,
    clock,
    shutdown.signal,
    options.machineHost,
  );

  // Host facts stay on this thread: they read private runtime files and
  // in-memory check jobs. Only machines named by open notices are asked, or,
  // for a capacity build, the machines it lists (configuration only).
  const hostFacts: HostFactsReader = async ({ project, machines, purpose }) => {
    // C-1004: a capacity build asks only for trusted configuration.
    if (purpose === "capacity")
      return Object.fromEntries(
        Object.entries(capacityMachineConfigs(options, machines)).map(
          ([machine, capacity]) => [machine, { capacity }],
        ),
      );
    const records = store.uow.read((tx) =>
      machines.map((id) => [id, tx.machines.get(project, id)] as const),
    );
    const facts: Record<string, HostFacts[string]> = {};
    for (const [id, machine] of records) {
      if (purpose === "needs_version") {
        facts[id] = {
          manual: checks.currentBinding(project, machine, "manual-upgrade"),
          ...(machine
            ? { tools: checks.currentToolsCommand(project, machine) }
            : {}),
        };
        continue;
      }
      const binding = checks.currentBinding(project, machine);
      facts[id] = {
        binding,
        ...(machine && binding
          ? { upgrade: checks.currentUpgradeCommand(project, machine, binding) }
          : {}),
        ...(machine
          ? { tools: checks.currentToolsCommand(project, machine) }
          : {}),
      };
    }
    return facts;
  };
  const pool = options.workbenchReads
    ? new WorkbenchReadPool({
        // C-944: how long warming took, and any worker that had to restart.
        onWarmed: ({ worker, ms }) =>
          log({
            event: "web_read_warmed",
            timestamp: new Date().toISOString(),
            role: "web",
            pid: process.pid,
            worker,
            duration_ms: ms,
          }),
        onWorkerExit: ({ worker, reading }) =>
          log({
            event: "web_read_worker_exit",
            timestamp: new Date().toISOString(),
            role: "web",
            pid: process.pid,
            worker,
            reading,
          }),
        ...options.workbenchReads,
      })
    : undefined;
  const read = async (
    op: WorkbenchReadOp,
    recordTiming?: (stage: string, ms: number) => void,
    signal?: AbortSignal,
  ): Promise<WorkbenchReadResult> => {
    if (pool) return pool.read(op, hostFacts, recordTiming, signal);
    let result: WorkbenchReadResult;
    try {
      result = await runWorkbenchRead(store, op, hostFacts);
    } catch (error) {
      const rejection = toReadError(error);
      throw rejection ? fromReadError(rejection) : error;
    }
    for (const [stage, ms] of Object.entries(result.timings))
      recordTiming?.(stage, ms);
    return result;
  };
  // C-634 / C-1004: every SSE connection and the GET share one snapshot per
  // project, built off this thread (a read worker when the pool runs).
  const capacity = new ExecutionCapacitySnapshots({
    now: () => clock.now(),
    inputs: (now) => executionCapacityInputs(store, now),
    compute: async (project, now, visible) =>
      (
        await read({
          kind: "capacity",
          project: (project ?? "") as ProjectId,
          now,
          ...(visible === undefined ? {} : { visible: [...visible].sort() }),
          mergeGates: capacityMergeGates(
            options.mergeGate,
            store.listProjects().map((p) => p.id),
          ),
        })
      ).body ?? "null",
    onRevision: (project) => {
      if (project !== undefined) streamHub.refresh(project as ProjectId);
    },
    onError: (error) =>
      log({
        event: "web_capacity_refresh_failed",
        timestamp: new Date().toISOString(),
        role: "web",
        pid: process.pid,
        error:
          error instanceof HttpRejection
            ? error.code
            : error instanceof Error
              ? error.name
              : "unknown",
      }),
  });
  const versions = new VersionLane({
    store,
    read,
    busy: pool ? (project) => pool.busy(project) : undefined,
    hostFacts,
  });

  // C-705: one-time device pairing codes feed the add-worker wizard.
  const pairings = new DevicePairings(clock, !!options.machineHost?.wizard);
  const wizards = new WorkerWizards(
    store,
    clock,
    checks,
    shutdown.signal,
    options.machineHost?.wizard,
    options.runLimit,
    options.runLimitMaximum,
    pairings,
  );

  const http = createServer((req, res) => {
    if (shutdown.signal.aborted) res.setHeader("Connection", "close");
    // While closing, a finished keep-alive socket is idle; close it so
    // `http.close()` does not wait for the browser to hang up.
    res.once("close", () => {
      if (shutdown.signal.aborted)
        setImmediate(() => http.closeIdleConnections());
    });
    const startedAt = performance.now();
    // C-1011: how busy the main thread was while this request was open.
    const loopAtStart = performance.eventLoopUtilization();
    const requestId = randomUUID();
    let headersAt: number | undefined;
    const writeHead = res.writeHead;
    res.writeHead = function (
      this: ServerResponse,
      ...args: Parameters<typeof res.writeHead>
    ) {
      headersAt ??= performance.now();
      return writeHead.apply(this, args);
    } as typeof res.writeHead;
    // C-1011: body bytes of a response without Content-Length (SSE, files
    // streamed in chunks); the others report their header.
    let streamedBytes = 0;
    const countChunk = (chunk: unknown, encoding?: unknown) => {
      if (typeof chunk === "string")
        streamedBytes += Buffer.byteLength(
          chunk,
          typeof encoding === "string"
            ? (encoding as BufferEncoding)
            : undefined,
        );
      else if (chunk instanceof Uint8Array) streamedBytes += chunk.byteLength;
    };
    const write = res.write;
    res.write = function (this: ServerResponse, ...args: unknown[]) {
      if (!res.hasHeader("content-length")) countChunk(args[0], args[1]);
      return (write as (...a: unknown[]) => boolean).apply(this, args);
    } as typeof res.write;
    const end = res.end;
    res.end = function (this: ServerResponse, ...args: unknown[]) {
      if (typeof args[0] !== "function" && !res.hasHeader("content-length"))
        countChunk(args[0], args[1]);
      return (end as (...a: unknown[]) => ServerResponse).apply(this, args);
    } as typeof res.end;
    let code = "ok";
    let route = "unmatched";
    let section: string | undefined;
    try {
      const url = new URL(req.url ?? "/", "http://workbench.invalid");
      route = requestRoute(url.pathname);
      section = requestSection(route, url.searchParams);
    } catch {
      /* Invalid URLs are handled below. */
    }
    const phases: Record<string, number> = {};
    const tags: RequestLogTags = {};
    // C-1006: a client that hangs up first drops its reads still queued.
    const cancel = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) cancel.abort();
    });
    // C-638: named by method and route template only, for stall attribution.
    const activity = beginActivity(
      "request",
      `web ${HTTP_METHODS.has(req.method ?? "") ? req.method : "OTHER"} ${route}`,
    );
    let logged = false;
    const completed = () => {
      activity.end();
      if (logged) return;
      logged = true;
      const finishedAt = performance.now();
      const toHeaders = (headersAt ?? finishedAt) - startedAt;
      const queue = phases.read_queue ?? 0;
      const length = Number(res.getHeader("content-length"));
      log({
        event: "web_http",
        timestamp: new Date().toISOString(),
        role: "web",
        pid: process.pid,
        request_id: requestId,
        phases_ms: {
          ...phases,
          to_headers: toHeaders,
          response: finishedAt - (headersAt ?? startedAt),
        },
        method: req.method,
        route,
        ...(section === undefined ? {} : { section }),
        ...tags,
        code: res.writableFinished ? code : "aborted",
        status: res.statusCode,
        duration_ms: finishedAt - startedAt,
        // C-1011: queue (waiting for a read worker), compute (everything
        // else before the headers) and send (headers to the last byte).
        queue_ms: queue,
        compute_ms: Math.max(0, toHeaders - queue),
        send_ms: finishedAt - (headersAt ?? finishedAt),
        main_thread_busy_ms:
          performance.eventLoopUtilization(loopAtStart).active,
        response_bytes: Number.isFinite(length) ? length : streamedBytes,
        compressed: res.getHeader("content-encoding") !== undefined,
        // C-1011: an event stream's duration is its lifetime; how long it
        // took to open is a column of its own.
        ...(route.endsWith("/stream") && headersAt !== undefined
          ? { connect_ms: toHeaders }
          : {}),
      });
    };
    res.once("finish", completed);
    res.once("close", completed);
    void activity
      .run(() =>
        handle(
          req,
          res,
          (stage, ms) => {
            // C-1011: a request that reads twice (a member's Needs You
            // counts) waited in the queue for both.
            phases[stage] =
              stage === "read_queue" ? (phases[stage] ?? 0) + ms : ms;
          },
          (fields) => Object.assign(tags, fields),
          cancel.signal,
        ),
      )
      .catch((error: unknown) => {
        code = error instanceof HttpRejection ? error.code : "internal_error";
        if (!(error instanceof HttpRejection)) {
          if (!res.headersSent) {
            sendError(res, 500, "internal_error", "internal error");
          } else {
            res.end();
          }
          return;
        }
        if (!res.headersSent) {
          sendError(res, error.status, error.code, error.message, {
            ...(error.details === undefined ? {} : { details: error.details }),
            headers: error.headers,
          });
        } else {
          res.end();
        }
      });
  });

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    recordTiming: RequestContext["recordTiming"],
    tagLog: RequestContext["tagLog"],
    signal: AbortSignal,
  ): Promise<void> {
    applySecurityHeaders(res, offsiteFor(dataDir)?.imageOrigin());
    // Parsing against a fixed base keeps the URL independent of the Host header;
    // requireHost decides separately whether that header may be trusted.
    const url = new URL(req.url ?? "/", "http://workbench.invalid");
    const hostHeader = requireHost(
      req,
      allowedHosts(host, boundPort, config.publicOrigins),
    );
    requireOrigin(req, hostHeader, config.publicOrigins);

    if (url.pathname.startsWith(API_PREFIX) || url.pathname === "/api") {
      await handleApi({
        checks,
        wizards,
        pairings,
        host: options.machineHost,
        recordTiming,
        tagLog,
        buildInfo,
        cardsCache: options.cardsCache,
        // C-1011: the read's worker thread and cache use, for this request's
        // `web_http` line; C-1006: why the cache missed, and coalesced reads.
        read: async (op, timing) => {
          try {
            const result = await read(op, timing, signal);
            if (result.cacheHit !== undefined)
              tagLog({
                cache_hit: result.cacheHit,
                ...(result.cacheMiss === undefined
                  ? {}
                  : { cache_miss: result.cacheMiss }),
              });
            if (result.coalesced) tagLog({ read_coalesced: true });
            return result;
          } finally {
            if (pool) tagLog({ read_worker: pool.workerOf(op) });
          }
        },
        needsReadEpoch,
        versions,
        cardsEpoch,
        capacity,
        streamHub,
        req,
        res,
        url,
        store,
        config,
        clock,
        limiter,
        allowMembers: options.allowMembers === true,
        dataDir,
        processRole: options.processRole ?? "server",
        mergeGate: options.mergeGate,
        projectNew,
        hostOpsPatrolIntervalMs: options.hostOpsPatrolIntervalMs,
        hcSession: options.hcSession,
        runtimeUnknownGraceMs: options.runtimeUnknownGraceMs,
        launchSettings,
        feishuSettings,
        roleLaunchConfig: launchSettings
          ? () => launchSettings.effective()
          : options.roleLaunchConfig,
        launchProfiles: launchSettings
          ? () => Object.keys(launchSettings.effective().profiles)
          : options.launchProfiles,
        runLimit: options.runLimit,
        runLimitMaximum: options.runLimitMaximum,
        machineDisplayName: options.machineDisplayName,
        resourceLimits: options.resourceLimits,
        capabilityCatalog: options.capabilityCatalog,
        stream: options.stream,
        queueWarningMinutes,
        contextUsage: options.contextUsage,
        executionDiagnostics: options.executionDiagnostics,
        assignmentOps: options.assignmentOps,
        shutdown: shutdown.signal,
        secureCookie: config.publicOrigins.includes(`https://${hostHeader}`),
        log,
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      methodNotAllowed(["GET", "HEAD"]);
    }
    const served = await serveStatic(req, res, config.staticDir, url.pathname);
    if (!served.served) {
      throw new HttpRejection(404, "not_found", "not found");
    }
  }

  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(config.port, host, () => resolve());
    });
  } catch (error) {
    // C-774: a server that never bound leaves no read workers behind (they
    // would keep a role that gives up on its port from exiting).
    await pool?.close();
    throw error;
  }
  // C-774: warm the read workers only once this server serves.
  pool?.warm(warmOrder(store));
  const address = http.address() as AddressInfo;
  boundPort = address.port;
  const graceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const timer = options.shutdownTimer ?? systemShutdownTimer;
  let closing: Promise<void> | undefined;

  return {
    host,
    port: address.port,
    url: `http://${bracket(host)}:${address.port}`,
    readsWarmed: () => pool?.warmed() ?? Promise.resolve(),
    close: () =>
      (closing ??= new Promise<void>((resolve, reject) => {
        launchSettings?.checks.beginShutdown();
        feishuSettings?.beginShutdown();
        let cancel = (): void => {};
        // Stop listening first, then end the streams; `close` also drops the
        // connections that are already idle.
        http.close((error) => {
          cancel();
          void drainTasks([
            pool?.close(),
            checks.settled(),
            wizards.settled(),
            launchSettings?.checks.drain(),
            feishuSettings?.drain(),
          ]).then(
            () => (error ? reject(error) : resolve()),
            (reason) => reject(error ?? reason),
          );
        });
        shutdown.abort();
        http.closeIdleConnections();
        cancel = timer(graceMs, () => http.closeAllConnections());
      })),
  };
}

async function handleApi(context: RequestContext): Promise<void> {
  const { req, res, url } = context;
  const path = url.pathname;

  if (path === "/api/login") {
    if (req.method !== "POST") methodNotAllowed(["POST"]);
    return login(context);
  }
  if (path === "/api/session") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    return sessionStatus(context);
  }
  // C-986: invitation and reset links; no session, rate limited.
  if (
    path === "/api/invitations/accept" ||
    path === "/api/password-resets/accept"
  ) {
    if (req.method !== "POST") methodNotAllowed(["POST"]);
    return acceptLink(
      context,
      path === "/api/invitations/accept" ? "invite" : "reset",
    );
  }

  // C-705: a new device has no account; it only gets a one-time pairing code.
  // C-706: the claimed device fetches its init script and reports the result.
  if (
    /^\/api\/device-pairings(?:\/(?:status|init-script|initialized))?$/.test(
      path,
    )
  )
    return context.pairings.serveDevice(
      req,
      context.res,
      path.slice("/api/device-pairings".length),
    );

  // C-725/C-703: an Agent's MCP Token is refused outright, not asked to log in.
  if (
    (CAPABILITY_GUIDES_ROUTE.test(path) ||
      MEMORY_ROUTE.test(path) ||
      ASSIGNMENT_OPS_ROUTE.test(path) ||
      CARD_FAVORITES_ROUTE.test(path) ||
      PROJECT_ICON_ROUTE.test(path)) &&
    req.headers.authorization !== undefined
  )
    throw new HttpRejection(403, "unauthorized", "仅限人类登录会话");

  // Everything below needs a session; an MCP Bearer token does not count.
  const session = requireSession(context);
  const member = sessionMember(context, session);
  // C-988 (ADR 0013 §4.6, §6.2): the C-986 gate opens now that project
  // grants, command tiers and administrator-only reasons are in place. Below
  // the administrator a session reaches only the global routes listed in
  // `MEMBER_GLOBAL_ROUTES` and the project routes, which check the grant of
  // their project (`serveProjectRoute`). Every other global route — settings,
  // shared files, host health, and any route added later — stays the
  // administrator's, here and again in its own handler.
  if (
    member.role !== "owner" &&
    !PROJECT_ROUTE.test(path) &&
    !memberGlobalRoute(path, req.method)
  )
    throw new HttpRejection(403, "owner_required", "仅管理员可以访问");
  const viewer = webViewer(context.store, member);

  if (
    path === "/api/feishu-settings" ||
    path.startsWith("/api/feishu-settings/")
  ) {
    if (!context.feishuSettings)
      throw new HttpRejection(503, "unavailable", "未配置飞书设置");
    const owner = createHash("sha256")
      .update(`feishu-settings:${sessionToken(req)}`)
      .digest("hex");
    return context.feishuSettings.serve(
      path.slice("/api/feishu-settings".length),
      req,
      res,
      () => requireOwnerSession(context),
      owner,
    );
  }
  if (
    path === "/api/launch-settings" ||
    path.startsWith("/api/launch-settings/")
  ) {
    if (!context.launchSettings)
      throw new HttpRejection(503, "unavailable", "未配置启动设置");
    const owner = createHash("sha256")
      .update(`launch-settings:${sessionToken(req)}`)
      .digest("hex");
    return context.launchSettings.serve(
      path.slice("/api/launch-settings".length),
      req,
      res,
      () => requireOwnerSession(context),
      owner,
    );
  }

  // C-990 (ADR 0013 §8): every active member binds their own Feishu; the
  // session names the member, never the request.
  if (path === "/api/me/feishu") {
    if (req.method !== "GET" && req.method !== "POST")
      methodNotAllowed(["GET", "POST"]);
    if (req.method === "GET") {
      sendJson(
        res,
        200,
        feishuStatus(context.store.database, Date.now(), member.id),
      );
      return;
    }
    const input = await readJsonBody(req);
    const action = input.action;
    if (
      Object.keys(input).length !== 1 ||
      (action !== "code" && action !== "unbind")
    )
      throw new HttpRejection(400, "invalid_action", "绑定操作无效");
    const output = context.store.uow.run(() => {
      const live = sessionMember(context, requireSession(context));
      try {
        return manageFeishuBinding(context.store.database, live.id, action);
      } catch {
        throw new HttpRejection(
          409,
          "binding_unavailable",
          "当前不能执行绑定操作，请刷新",
        );
      }
    });
    sendJson(res, 200, {
      ...feishuStatus(context.store.database, Date.now(), member.id),
      ...output,
    });
    return;
  }
  if (path.startsWith("/api/avatars/")) {
    return serveAvatar(
      req,
      res,
      context.dataDir,
      path.slice("/api/avatars/".length),
    );
  }

  // C-614: off-site copy health for the control host; counts only, no secrets.
  if (path === "/api/offsite") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    // C-988 (ADR 0013 §6.2): host health is the administrator's.
    requireOwnerSession(context);
    sendJson(res, 200, offsiteFor(context.dataDir)?.status() ?? null);
    return;
  }

  // C-685: the cross-project shared file library; a human session acts here.
  if (path === "/api/shared-files" || path.startsWith("/api/shared-files/")) {
    // C-988 (ADR 0013 §6.2, §12 item 1): the library spans projects and is
    // not filtered by grant, so in this phase only the administrator uses it.
    requireOwnerSession(context);
    return serveSharedFiles({
      req,
      res,
      url,
      store: context.store,
      dataDir: context.dataDir,
      human: { kind: "human", member_id: session.member_id ?? null },
      authorize: () => requireOwnerSession(context),
    });
  }

  // C-638: heap use and limit of the server processes; numbers only.
  if (path === "/api/process-health") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    requireOwnerSession(context);
    sendJson(res, 200, processHealthView(context.dataDir, context.processRole));
    return;
  }

  // C-896/C-897: the global run mode; switching needs the owner's session.
  if (path === "/api/run-mode")
    return serveRunMode({
      req,
      res,
      store: context.store,
      clock: context.clock,
      normalPatrolMs:
        context.hostOpsPatrolIntervalMs ?? DEFAULT_HOST_OPS_PATROL_INTERVAL_MS,
      authorize: () => requireOwnerSession(context),
    });

  // C-989: the members page (invite, roles, grants, deactivation); the
  // administrator's, here (not in `MEMBER_GLOBAL_ROUTES`) and in each handler.
  if (path === "/api/members" || path.startsWith("/api/members/")) {
    requireOwnerSession(context);
    return serveMembers({
      req,
      res,
      store: context.store,
      clock: context.clock,
      rest: path.slice("/api/members".length),
      allowMembers: context.allowMembers,
      authorize: () => requireOwnerSession(context),
    });
  }

  // C-1044: project templates are global; the administrator's, here and in
  // each write (not in `MEMBER_GLOBAL_ROUTES`).
  if (
    path === "/api/project-templates" ||
    path.startsWith("/api/project-templates/")
  ) {
    requireOwnerSession(context);
    return serveProjectTemplates({
      req,
      res,
      store: context.store,
      clock: context.clock,
      rest: path.slice("/api/project-templates".length),
      mergeGate: (project) => context.mergeGate?.forProject(project),
      authorize: () => requireOwnerSession(context),
    });
  }
  // C-1106: project groups are global; the administrator's, here and in each
  // write (not in `MEMBER_GLOBAL_ROUTES`).
  if (
    path === "/api/project-groups" ||
    path.startsWith("/api/project-groups/")
  ) {
    requireOwnerSession(context);
    return serveProjectGroups({
      req,
      res,
      store: context.store,
      clock: context.clock,
      rest: path.slice("/api/project-groups".length),
      authorize: () => requireOwnerSession(context),
    });
  }
  // C-1043: 新建项目 runs `cardigan project new`; the administrator's only.
  if (path === "/api/project-new" || path.startsWith("/api/project-new/")) {
    requireOwnerSession(context);
    return serveProjectNew({
      req,
      res,
      store: context.store,
      runs: context.projectNew,
      rest: path.slice("/api/project-new".length),
      authorize: () => requireOwnerSession(context),
    });
  }
  if (path === "/api/project-new-staff") {
    requireOwnerSession(context);
    return serveProjectNewStaff({
      req,
      res,
      url,
      store: context.store,
      runs: context.projectNew,
      authorize: () => requireOwnerSession(context),
    });
  }
  if (path === "/api/project-template-choices") {
    requireOwnerSession(context);
    return serveProjectTemplateChoices({ req, res, store: context.store });
  }

  if (path === "/api/me") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    sendJson(res, 200, {
      authenticated: true,
      member: webMemberView(member),
      // C-986: the global role and login; the page hides what it cannot use.
      role: member.role,
      login: member.login ?? null,
      // C-988 (ADR 0013 §4.3): the projects this person can open, with the
      // effective role in each; null for the administrator (every project).
      projects:
        viewer.projects === "all"
          ? null
          : [...viewer.projects].map(([id, role]) => ({ id, role })),
      created_at: session.created_at,
      expires_at: session.expires_at,
    });
    return;
  }
  if (path === "/api/logout") {
    if (req.method !== "POST") methodNotAllowed(["POST"]);
    // §3.2: every non-GET JSON endpoint checks its Content-Type, logout included.
    await readJsonBody(req);
    const token = sessionToken(req);
    if (token !== undefined) {
      context.store.revokeWebSession(token);
    }
    sendJson(
      res,
      200,
      { ok: true },
      {
        "Set-Cookie": clearedSessionCookie(context.secureCookie),
      },
    );
    return;
  }

  if (path === "/api/projects") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    sendJson(res, 200, {
      // C-988 (ADR 0013 §6.2): only the projects this person was granted.
      // C-1046: archived projects leave the list until restored.
      // C-1104: each with its icon and whether it is the default.
      projects: projectViews(
        context.store,
        context.store
          .activeProjects()
          .filter((project) => viewerSees(viewer, project.id)),
      ),
    });
    return;
  }

  // C-675: a full number typed into a search box (`SEN-C-34`, `SEN-Q-12`,
  // `SEN-H-46`), resolved in the project its code names; null when there is
  // no such project or entity.
  if (path === "/api/refs/resolve") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    const id = (url.searchParams.get("id") ?? "").trim();
    const refs = extractQualifiedReferences(id).filter(
      (ref) => ref.qualified === id,
    );
    // C-988 (ADR 0013 §6.1): an ungranted project's number reads as absent.
    const [found] = qualifiedReferenceResolver(
      context.store,
      visibleProjects(viewer),
    )(refs).filter((ref) => ref.exists);
    sendJson(res, 200, { reference: found ?? null });
    return;
  }

  const route = PROJECT_ROUTE.exec(path);
  if (route !== null) {
    const project_id = decodeURIComponent(route[1] ?? "") as ProjectId;
    const rest = route[2] ?? "/";
    // C-988 (ADR 0013 §6.1): below the administrator, an unknown project and
    // an ungranted one answer the same 403, so neither reveals the other.
    if (!viewerSees(viewer, project_id))
      throw new HttpRejection(403, "project_forbidden", "无权访问该项目");
    if (context.store.getProject(project_id) === undefined) {
      throw new HttpRejection(
        404,
        "not_found",
        `project ${project_id} not found`,
      );
    }
    // C-949: only a registered project's id, after login, like the project
    // ids other log events carry; a path that names no project logs none.
    context.tagLog({ project_id });
    return await serveProjectRoute(context, project_id, rest, session);
  }

  throw new HttpRejection(404, "not_found", "not found");
}

const CAPABILITY_GUIDES_ROUTE = /^\/api\/projects\/[^/]+\/capability-guides$/;
/** C-880: the memory page API; Agents use the MCP memory tools instead. */
const MEMORY_ROUTE = /^\/api\/projects\/[^/]+\/memory(?:\/|$)/;

/** `/api/projects/<id><rest>`; the id is URL-encoded by the client. */
const PROJECT_ROUTE = /^\/api\/projects\/([^/]+)(\/.*)$/;

/**
 * Read-only project routes (M5 plan §4 M5.1). They answer from the domain
 * queries, as the human, and never write: see `read.ts` for the mapping to
 * §8.3–§8.6.
 */
async function serveProjectRoute(
  context: RequestContext,
  project_id: ProjectId,
  rest: string,
  session: WebSession,
): Promise<void> {
  const { req, res, url, clock, store } = context;
  // C-988 (ADR 0013 §6.2): every project route needs a grant on this project
  // (the administrator has all). Re-checked here and inside each handler's
  // `authorize`, write commands inside their write transaction.
  const access = requireProjectSession(context, project_id);
  /** Any role with access: reads and one's own marks. */
  const reader = () => requireProjectSession(context, project_id).session;
  /** The administrator only. */
  const admin = () => requireOwnerSession(context);
  const now = clock.now();
  // C-1008: the project's event mark as this read begins (a lower bound for
  // whatever it then reads). The stream's first frame carries the mark its
  // cursors start from, so the client can prove its first reads already
  // cover the window before the stream opened and skip re-reading them.
  if (req.method === "GET" && rest !== "/stream")
    res.setHeader(
      STREAM_MARK_HEADER,
      String(store.uow.read(() => store.eventMark(project_id))),
    );
  // C-1008: queue positions also move with other projects' runs on shared
  // machines, which no event of this project marks. Reads that show queued
  // runs carry the run queue revision the stream compares as well.
  if (req.method === "GET" && QUEUE_READ_ROUTE.test(rest))
    res.setHeader(QUEUE_REVISION_HEADER, queueRevision(store, project_id));

  if (rest === "/worker-wizards" || rest.startsWith("/worker-wizards/")) {
    admin();
    return context.wizards.serve(req, res, project_id, rest, admin);
  }

  if (rest === "/memory" || rest.startsWith("/memory/")) {
    // ADR 0013 §6.2: members read this project's memory; the other layers
    // (role, global, employee notes) span projects and stay the
    // administrator's, like every memory write and approval.
    const layer = url.searchParams.get("layer");
    const projectRead =
      req.method === "GET" &&
      rest !== "/memory/layers" &&
      (layer === null || layer === "project");
    return serveMemory(
      { ...context, authorize: projectRead ? reader : admin },
      project_id,
      rest.slice("/memory".length),
    );
  }

  if (rest === "/capability-guides")
    return serveCapabilityGuides(
      { ...context, authorize: req.method === "GET" ? reader : admin },
      project_id,
    );

  if (rest === "/machines" || rest.startsWith("/machines/")) {
    admin();
    return serveMachines({ ...context, authorize: admin }, project_id, rest);
  }

  if (rest === "/stream") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    let after: StreamCursor[];
    try {
      after = parseAfter(url.searchParams.get("after"));
    } catch (error) {
      throw new HttpRejection(
        400,
        "validation_failed",
        error instanceof Error ? error.message : "malformed cursors",
      );
    }
    const token = sessionToken(req);
    await serveStream({
      store,
      project_id,
      req,
      res,
      after,
      // C-986: a stream ends soon after its session is revoked (logout,
      // password change, deactivation), also from another process.
      // C-988 (ADR 0013 §6.3): also when the grant is revoked or demoted away.
      alive: () => {
        try {
          requireProjectSession(context, project_id);
          return token !== undefined;
        } catch {
          return false;
        }
      },
      ...(context.stream?.sessionCheckMs === undefined
        ? {}
        : { aliveCheckMs: context.stream.sessionCheckMs }),
      hub: context.streamHub,
      ...(context.stream?.heartbeatMs === undefined
        ? {}
        : { heartbeatMs: context.stream.heartbeatMs }),
      log: context.log,
      signal: context.shutdown,
    });
    return;
  }

  if (
    await serveUploads(
      {
        req,
        res,
        url,
        project_id,
        dataDir: context.dataDir,
        // Upload sessions feed `upload_attachment`, a member-level command;
        // observers are refused here, the command checks the tier again.
        authorize: () =>
          requireProjectSession(context, project_id, "member").session,
      },
      rest,
    )
  )
    return;

  // C-982: a person's card favorites; no event, no timeline entry.
  if (
    await serveCardFavorites(
      {
        req,
        res,
        store,
        clock,
        project_id,
        // C-988: one's own marks, like reading notices.
        authorize: reader,
      },
      rest,
    )
  )
    return;

  // C-1104: the project icon is the owner's alone.
  if (rest === "/icon")
    return serveProjectIcon({ req, res, store, project_id, authorize: admin });

  const write: WriteContext = {
    checks: context.checks,
    req,
    res,
    store,
    project_id,
    clock,
    dataDir: context.dataDir,
    roleLaunchConfig: context.roleLaunchConfig,
    launchProfiles: context.launchProfiles,
    mergeGate: context.mergeGate?.forProject(project_id),
    runLimit: context.runLimit,
    runLimitMaximum: context.runLimitMaximum,
    // C-988: write routes are the administrator's unless `write.ts` lists
    // them as member routes (`authorizeMember`); the command tier table
    // checks the actor again inside the transaction.
    authorize: admin,
    authorizeMember: () =>
      requireProjectSession(context, project_id, "member").session,
    authorizeReader: reader,
    visibleProjects: () =>
      visibleProjects(requireProjectSession(context, project_id).viewer),
  };
  if (await serveAssignmentOps({ ...write, ops: context.assignmentOps }, rest))
    return;
  if (await serveWrite(write, rest)) return;

  if (req.method !== "GET") methodNotAllowed(["GET"]);

  if (rest === "/execution/capacity") {
    // C-988 (ADR 0013 §6.1): another project's occupants read "其它项目".
    const read = await context.capacity.read(
      project_id,
      visibleProjects(access.viewer),
    );
    // C-1008: compared with the stream's opening capacity revision.
    res.setHeader(CAPACITY_REVISION_HEADER, read.revision);
    sendJsonText(res, 200, read.body);
    return;
  }

  if (rest.startsWith("/prechecks/")) {
    let header = "";
    return serveMergeCheckLog({
      res,
      dataDir: context.dataDir,
      projectId: project_id,
      attempt: rest.slice("/prechecks/".length),
      precheck: true,
      hasAttempt: async (attempt) => {
        const { value } = await context.read(
          { kind: "precheck_attempt", project: project_id, attempt },
          context.recordTiming,
        );
        if (typeof value !== "string") return false;
        header = value;
        return true;
      },
      logHeader: () => header,
      authorize: reader,
    });
  }

  if (rest.startsWith("/merge-batches/")) {
    reader();
    const id = rest.slice("/merge-batches/".length);
    const batches = mergeBatches(projectState(store, project_id).events);
    const batch = batches.find(
      (b) => b.id === id && b.project_id === project_id,
    );
    if (!batch) {
      sendJson(res, 404, { error: "批次不存在" });
      return;
    }
    sendJson(res, 200, {
      batch,
      probes: batches.filter((b) => b.parent_batch_id === batch.id),
    });
    return;
  }
  if (rest.startsWith("/merge-checks/")) {
    return serveMergeCheckLog({
      res,
      dataDir: context.dataDir,
      projectId: project_id,
      attempt: rest.slice("/merge-checks/".length),
      hasAttempt: async (attempt) =>
        (
          await context.read(
            { kind: "merge_check_attempt", project: project_id, attempt },
            context.recordTiming,
          )
        ).value === true,
      authorize: reader,
    });
  }

  const thumbnail = /^\/attachments\/([^/]+)\/thumbnail$/.exec(rest);
  if (thumbnail !== null) {
    const served = await serveAttachmentThumbnail({
      store,
      project_id,
      attachment_id: decodeURIComponent(thumbnail[1] ?? ""),
      req,
      res,
      dataDir: context.dataDir,
    });
    if (!served) {
      throw new HttpRejection(404, "not_found", "attachment not found");
    }
    return;
  }

  const poster = /^\/attachments\/([^/]+)\/poster$/.exec(rest);
  if (poster !== null) {
    const served = await serveVideoPoster({
      store,
      project_id,
      attachment_id: decodeURIComponent(poster[1] ?? ""),
      req,
      res,
      dataDir: context.dataDir,
    });
    if (!served) {
      throw new HttpRejection(404, "not_found", "attachment not found");
    }
    return;
  }

  const preview = /^\/attachments\/([^/]+)\/preview$/.exec(rest);
  if (preview !== null) {
    const served = await serveAttachmentPreview({
      store,
      project_id,
      attachment_id: decodeURIComponent(preview[1] ?? ""),
      req,
      res,
      dataDir: context.dataDir,
    });
    if (!served) {
      throw new HttpRejection(404, "not_found", "attachment not found");
    }
    return;
  }

  const attachment = /^\/attachments\/([^/]+)$/.exec(rest);
  if (attachment !== null) {
    const served = await serveAttachment({
      store,
      project_id,
      attachment_id: decodeURIComponent(attachment[1] ?? ""),
      req,
      res,
      dataDir: context.dataDir,
    });
    if (!served) {
      throw new HttpRejection(404, "not_found", "attachment not found");
    }
    return;
  }

  if (rest === "/cards" || rest === "/cards/version") {
    context.tagLog(cardsQueryLog(url));
    const token = sessionToken(req);
    if (!token) throw new HttpRejection(401, "unauthorized", "需要登录");
    const cache = {
      ...context.cardsCache,
      readScope: createHash("sha256")
        .update(`needs-you-read-scope:${token}`)
        .digest("hex"),
      epoch: context.cardsEpoch,
      // C-982: each card carries this member's favorite mark.
      ...(session.member_id ? { member: session.member_id } : {}),
      // C-988 (ADR 0013 §8): "needs me" counts what this person may handle.
      viewerRole: access.role,
      // C-1110: an ungranted project's end of a link is its number only.
      ...(access.viewer.projects === "all"
        ? {}
        : { visible: [...access.viewer.projects.keys()].sort() }),
    };
    if (rest === "/cards/version") {
      sendJsonText(
        res,
        200,
        context.versions.cards(project_id, url, cache, context.recordTiming),
      );
      return;
    }
    // C-1009: board and list pages are compressed for a client that accepts it.
    const acceptGzip = acceptsGzip(req.headers["accept-encoding"]);
    const { body, gzip } = await context.read(
      {
        kind: "cards",
        project: project_id,
        url: url.href,
        version: false,
        cache,
        ...(acceptGzip ? { acceptGzip } : {}),
      },
      context.recordTiming,
    );
    if (gzip) {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        "Content-Length": gzip.byteLength,
        "Cache-Control": "no-store",
        Vary: "Accept-Encoding",
      });
      res.end(gzip);
      return;
    }
    sendJsonText(res, 200, body ?? "null", { Vary: "Accept-Encoding" });
    return;
  }

  // C-615 / V-3070: another card's attachment as a chip of this card. The
  // reference is rechecked on every read (sensitive source card, cross-card
  // reading off); the plain /attachments routes keep their own rules.
  const refFile =
    /^\/cards\/([^/]+)\/attachment-refs\/([^/]+)(\/thumbnail|\/preview|\/poster)?$/.exec(
      rest,
    );
  if (refFile !== null) {
    const card_id = decodeURIComponent(refFile[1] ?? "") as CardId;
    const attachment_id = decodeURIComponent(refFile[2] ?? "");
    const allowed = readAttachmentRefs(
      store,
      project_id,
      card_id,
      attachment_id,
    )?.attachments.some((a) => a.id === attachment_id);
    if (!allowed)
      throw new HttpRejection(404, "not_found", "attachment not found");
    const part = refFile[3];
    const serve =
      part === "/thumbnail"
        ? serveAttachmentThumbnail
        : part === "/preview"
          ? serveAttachmentPreview
          : part === "/poster"
            ? serveVideoPoster
            : serveAttachment;
    const served = await serve({
      store,
      project_id,
      attachment_id,
      req,
      res,
      dataDir: context.dataDir,
    });
    if (!served)
      throw new HttpRejection(404, "not_found", "attachment not found");
    return;
  }

  const attachmentRefs = /^\/cards\/([^/]+)\/attachment-refs$/.exec(rest);
  if (attachmentRefs !== null) {
    const card_id = decodeURIComponent(attachmentRefs[1] ?? "") as CardId;
    const refs = readAttachmentRefs(
      store,
      project_id,
      card_id,
      url.searchParams.get("ids"),
    );
    if (refs === undefined) {
      throw new HttpRejection(404, "not_found", `card ${card_id} not found`);
    }
    sendJson(res, 200, refs);
    return;
  }

  const mentions = /^\/cards\/([^/]+)\/mentions$/.exec(rest);
  if (mentions !== null) {
    const card_id = decodeURIComponent(mentions[1] ?? "") as CardId;
    const candidates = readMentionCandidates(store, project_id, card_id);
    if (candidates === undefined) {
      throw new HttpRejection(404, "not_found", `card ${card_id} not found`);
    }
    sendJson(res, 200, candidates);
    return;
  }

  const card = /^\/cards\/([^/]+)$/.exec(rest);
  if (card !== null) {
    const ifNoneMatch = req.headers["if-none-match"];
    const acceptGzip = /\bgzip\b/.test(
      String(req.headers["accept-encoding"] ?? ""),
    );
    const { body, gzip, etag, notModified } = await context.read(
      {
        kind: "card",
        project: project_id,
        card: decodeURIComponent(card[1] ?? "") as CardId,
        url: url.href,
        mergeGateStatus:
          context.mergeGate?.forProject(project_id).status ?? "disabled",
        now,
        // C-982: the detail carries this member's favorite mark.
        ...(session.member_id ? { member: session.member_id } : {}),
        // C-988 (ADR 0013 §6.1): full numbers resolve only in granted projects.
        ...(access.viewer.projects === "all"
          ? {}
          : { visible: [...access.viewer.projects.keys()].sort() }),
        ...(ifNoneMatch ? { ifNoneMatch } : {}),
        ...(acceptGzip ? { acceptGzip } : {}),
      },
      context.recordTiming,
    );
    // C-688: an open detail revalidates; an unchanged card answers 304.
    const validator = etag ? { ETag: etag } : {};
    if (notModified) {
      res.writeHead(304, { "Cache-Control": "no-store", ...validator });
      res.end();
      return;
    }
    if (gzip) {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Encoding": "gzip",
        "Content-Length": gzip.byteLength,
        "Cache-Control": "no-store",
        Vary: "Accept-Encoding",
        ...validator,
      });
      res.end(gzip);
      return;
    }
    sendJsonText(res, 200, body ?? "null", {
      Vary: "Accept-Encoding",
      ...validator,
    });
    return;
  }

  if (rest === "/roles" || rest.startsWith("/roles/")) {
    serveRoleRead(context, project_id, rest);
    return;
  }

  if (rest === "/activity") {
    sendJson(res, 200, readActivity(store, project_id, url, now));
    return;
  }

  if (rest === "/decision-history") {
    sendJson(res, 200, readDecisionHistory(store, project_id, url));
    return;
  }
  if (rest === "/execution/diagnostics") {
    // Host configuration and live sessions: the administrator's (§6.2 hosts).
    admin();
    sendJson(
      res,
      200,
      (await context.executionDiagnostics?.(project_id)) ?? {
        configuration: [],
        sessions: [],
      },
    );
    return;
  }
  if (rest === "/execution") {
    const { body } = await context.read(
      {
        kind: "execution",
        project: project_id,
        url: url.href,
        now,
        queueWarningMinutes: context.queueWarningMinutes,
        contexts: context.contextUsage?.(project_id),
        capabilityCatalog: capabilityCatalog(context),
      },
      context.recordTiming,
    );
    sendJsonText(res, 200, body ?? "null");
    return;
  }
  const runPage = /^\/execution\/assignments\/([^/]+)\/runs$/u.exec(rest);
  if (runPage) {
    let assignmentId: string;
    try {
      assignmentId = decodeURIComponent(runPage[1] ?? "");
    } catch {
      throw new HttpRejection(404, "not_found", "Assignment 不存在");
    }
    const { body } = await context.read(
      {
        kind: "execution_runs",
        project: project_id,
        assignment: assignmentId,
        before: url.searchParams.get("before") ?? undefined,
      },
      context.recordTiming,
    );
    sendJsonText(res, 200, body ?? "null");
    return;
  }
  if (rest === "/needs-you/version") {
    reader();
    const token = sessionToken(req);
    if (!token) throw new HttpRejection(401, "unauthorized", "需要登录");
    const body = await context.versions.needs(
      {
        project: project_id,
        now,
        readScope: createHash("sha256")
          .update(`needs-you-read-scope:${token}`)
          .digest("hex"),
        context: JSON.stringify([
          context.needsReadEpoch,
          context.mergeGate?.forProject(project_id).status ?? "disabled",
          context.hostOpsPatrolIntervalMs ?? null,
          context.hcSession ?? null,
          context.runtimeUnknownGraceMs ?? null,
        ]),
        runtimeUnknownGraceMs: context.runtimeUnknownGraceMs,
      },
      context.recordTiming,
    );
    sendJsonText(res, 200, body);
    return;
  }
  if (rest === "/needs-you" || rest === "/needs-you/counts") {
    reader();
    const token = sessionToken(req);
    if (!token) throw new HttpRejection(401, "unauthorized", "需要登录");
    const section = url.searchParams.get("section");
    if (
      section !== null &&
      !["decisions", "merges", "actions", "later", "notices"].includes(section)
    )
      throw new HttpRejection(400, "validation_failed", "Needs You 标签无效");
    // C-988 (ADR 0013 §8): the shared body, then this person's view of it.
    const needsViewer = {
      role: access.role,
      member_id: access.viewer.member_id,
    };
    const counts = rest === "/needs-you/counts";
    const readNeeds = (countsOnly: boolean) =>
      context.read(
        {
          kind: "needs",
          project: project_id,
          counts: countsOnly,
          section: (countsOnly ? undefined : (section ?? undefined)) as
            | NeedsYouSection
            | undefined,
          now,
          mergeGateStatus: context.mergeGate?.forProject(project_id).status,
          projectSettings: context.mergeGate
            ? (mergeProjectSettings(context.mergeGate, project_id) ?? {})
            : undefined,
          hostOpsPatrolIntervalMs: context.hostOpsPatrolIntervalMs,
          hcSession: context.hcSession,
          runtimeUnknownGraceMs: context.runtimeUnknownGraceMs,
          member: access.viewer.member_id,
          // C-1008: the worker counts what this person can act on.
          ...(countsOnly && access.role !== "owner"
            ? { viewer: needsViewer }
            : {}),
        },
        context.recordTiming,
      );
    const raw = (await readNeeds(counts)).body ?? "null";
    const body =
      access.role === "owner" || counts ? raw : needsBodyFor(raw, needsViewer);
    sendJsonText(res, 200, body, {
      "X-Cardigan-Read-At": now,
      "X-Cardigan-Read-Scope": createHash("sha256")
        .update(`needs-you-read-scope:${token}`)
        .digest("hex"),
    });
    return;
  }
  if (rest === "/notices") {
    const { body } = await context.read(
      {
        kind: "notices",
        project: project_id,
        before: url.searchParams.get("before") ?? undefined,
        // C-988 (ADR 0013 §8): read marks are per member.
        member: access.viewer.member_id,
      },
      context.recordTiming,
    );
    sendJsonText(res, 200, body ?? "null");
    return;
  }

  if (rest === "/preferences") {
    const state = store.uow.read((tx) => emptyState(tx, project_id));
    // Preferences do not need project history.
    sendJson(res, 200, {
      ...projectPreferences(state),
      cross_card_read: projectPreferences(state).cross_card_read !== false,
      high_risk_paths: highRiskPaths(projectPreferences(state)),
      human_card_templates: humanCardTemplates(projectPreferences(state)),
      auto_merge_paused: projectPreferences(state).auto_merge_paused === true,
      decision_delegation: decisionDelegation(projectPreferences(state)),
      pm_merge_confirmation: pmMergeConfirmation(projectPreferences(state)),
      pm_confirm_role_rule_implementations: pmConfirmRoleRuleImplementations(
        projectPreferences(state),
      ),
      pm_confirm_human_decided_merges: pmConfirmHumanDecidedMerges(
        projectPreferences(state),
      ),
      merge_confirm_snooze_default_minutes: mergeConfirmSnoozeDefaultMinutes(
        projectPreferences(state),
      ),
      merge_confirm_snooze_max_minutes: mergeConfirmSnoozeMaxMinutes(
        projectPreferences(state),
      ),
      merge_confirm_stall_after_minutes: mergeConfirmStallAfterMinutes(
        projectPreferences(state),
      ),
      review_max_rounds: reviewMaxRounds(projectPreferences(state)),
      independent_review_max_rounds: independentReviewMaxRounds(
        projectPreferences(state),
      ),
      review_max_rounds_ceiling: REVIEW_MAX_ROUNDS_CEILING,
      independent_review_limit_delegation:
        projectPreferences(state).independent_review_limit_delegation === true,
      independent_review_limit_delegation_max:
        projectPreferences(state).independent_review_limit_delegation_max ??
        null,
      independent_review_limit_delegation_ceiling:
        INDEPENDENT_REVIEW_DELEGATION_MAX,
      merge_gate_enabled: false,
    });
    return;
  }
  const state = projectState(store, project_id);
  if (rest === "/card-templates") {
    sendJson(res, 200, { templates: templateList(state) });
    return;
  }
  const template = /^\/card-templates\/([a-z0-9-]+)(\/history)?$/.exec(rest);
  if (template) {
    const history = templateHistory(state, template[1] ?? "");
    if (!history.length)
      throw new HttpRejection(404, "not_found", "模板不存在");
    sendJson(
      res,
      200,
      template[2]
        ? { versions: history }
        : { template: history[0], previous: history[1] ?? null },
    );
    return;
  }
  if (rest === "/snapshot") {
    sendJson(res, 200, projectSnapshotView(state, now));
    return;
  }
  if (rest === "/release-notes") {
    sendJson(res, 200, releaseNotesView(state, url));
    return;
  }

  throw new HttpRejection(404, "not_found", "not found");
}

/** V9b 角色管理: list, one role's current definition, and its version history. */
function serveRoleRead(
  context: RequestContext,
  project_id: ProjectId,
  rest: string,
): void {
  const versions = context.store.uow.read((tx) =>
    listRoleVersions(tx, project_id),
  );
  if (rest === "/roles") {
    sendJson(
      context.res,
      200,
      roleList(project_id, versions, context.roleLaunchConfig?.()),
    );
    return;
  }
  const match = /^\/roles\/([^/]+)(\/history)?$/u.exec(rest);
  let role_id: string | undefined;
  try {
    role_id = match ? decodeURIComponent(match[1] ?? "") : undefined;
  } catch {
    role_id = undefined;
  }
  const body =
    role_id === undefined
      ? undefined
      : match?.[2]
        ? roleHistory(
            projectState(context.store, project_id),
            versions,
            role_id,
          )
        : roleDetail(versions, role_id);
  if (body === undefined)
    throw new HttpRejection(404, "not_found", "角色不存在，请核对角色编号。");
  sendJson(context.res, 200, { project_id, ...body });
}

/** §8.6 filters: card, role, type, paging. Absent parameters mean "no filter". */
/** Public: tells the login page whether a password exists and who you are. */
function sessionStatus(context: RequestContext): void {
  const token = sessionToken(context.req);
  const session =
    token === undefined ? undefined : context.store.webSession(token);
  // C-986: the same member checks as every other request.
  let live = session;
  if (session !== undefined)
    try {
      sessionMember(context, session);
    } catch {
      live = undefined;
    }
  sendJson(context.res, 200, {
    authenticated: live !== undefined,
    ...(live && token
      ? {
          build: context.buildInfo,
          // C-616: lets the comment box refuse an oversized file before posting.
          attachment_max_bytes: MAX_ATTACHMENT_BYTES,
          // C-683: videos go through resumable uploads with their own limit.
          video_max_bytes: uploadSessionsFor(context.dataDir).maxBytes,
          video_chunk_bytes: uploadSessionsFor(context.dataDir).chunkBytes,
          read_scope: createHash("sha256")
            .update(`needs-you-read-scope:${token}`)
            .digest("hex"),
        }
      : {}),
    password_configured: context.store.webPasswordConfigured(),
  });
}

/**
 * C-986 (ADR 0013 §4.4): every request reaches us from the loopback address
 * (Tailscale Serve), so failures are counted per login name, with a looser
 * global count on top as the overall brake. No forwarded header is trusted.
 */
const GLOBAL_LOGIN_KEY = "login:*";
const GLOBAL_LINK_KEY = "link:*";
const GLOBAL_FAILURE_FACTOR = 5;

function throttled(limiter: LoginLimiter, keys: readonly string[]): void {
  const waiting = Math.max(
    ...keys.map((key) => limiter.retryAfterSeconds(key) ?? 0),
  );
  if (waiting > 0)
    throw new HttpRejection(
      429,
      "too_many_attempts",
      "too many failed attempts, wait before trying again",
      { retry_after_seconds: waiting },
      { "Retry-After": String(waiting) },
    );
}

function failed(limiter: LoginLimiter, account: string, global: string): void {
  limiter.recordFailure(account);
  limiter.recordFailure(
    global,
    undefined,
    MAX_LOGIN_FAILURES * GLOBAL_FAILURE_FACTOR,
  );
}

async function login(context: RequestContext): Promise<void> {
  const { req, store, config, limiter } = context;
  const body = await readJsonBody(req);
  const password = body.password;
  if (typeof password !== "string" || password.length === 0) {
    throw new HttpRejection(400, "validation_failed", "password is required");
  }
  const name = body.login;
  if (
    name !== undefined &&
    (typeof name !== "string" || Array.from(name).length > 64)
  )
    throw new HttpRejection(400, "validation_failed", "login is invalid");
  // No name means the administrator (ADR 0013 §4.1): count it under the
  // administrator's actual login, so a renamed owner still has one counter.
  const normalized = (name ?? "").trim().toLowerCase();
  const ownerLogin =
    store.uow.read((tx) => activeOwner(tx.members.list())?.login) ??
    OWNER_DEFAULT_LOGIN;
  const account = `login:${normalized === "" ? ownerLogin : normalized}`;
  throttled(limiter, [account, GLOBAL_LOGIN_KEY]);

  const member_id = store.verifyWebLogin(name, password);
  const member =
    member_id === undefined
      ? undefined
      : store.uow.read((tx) => tx.members.get(member_id));
  // In local mode a member's correct password fails exactly like a wrong one,
  // so the answer never tells whether the password was right.
  if (
    member_id === undefined ||
    member === undefined ||
    (member.role !== "owner" && !context.allowMembers)
  ) {
    failed(limiter, account, GLOBAL_LOGIN_KEY);
    // A fixed latency on failure: guessing over the loopback interface costs
    // time even before the lockout window starts.
    await delay(config.loginFailureDelayMs);
    throw new HttpRejection(401, "invalid_credentials", "invalid credentials");
  }

  limiter.recordSuccess(account);
  limiter.recordSuccess(GLOBAL_LOGIN_KEY);
  issueSession(context, member_id, { ok: true });
}

/**
 * ADR 0013 §4.3: always a fresh random token; the session the request came
 * with, if any, is revoked so a planted cookie cannot be promoted.
 */
function issueSession(
  context: RequestContext,
  member_id: MemberId,
  body: Readonly<Record<string, unknown>>,
): void {
  const { req, res, store, config } = context;
  const previous = sessionToken(req);
  if (previous !== undefined) store.revokeWebSession(previous);
  const issued = store.createWebSession({
    member_id,
    ttlMs: config.sessionTtlMs,
  });
  sendJson(
    res,
    200,
    { ...body, expires_at: issued.session.expires_at },
    {
      "Set-Cookie": sessionCookie(
        issued.token,
        Math.floor(config.sessionTtlMs / 1000),
        context.secureCookie,
      ),
    },
  );
}

/**
 * C-986 (ADR 0013 §4.2): accept an invitation or a password-reset link and
 * sign in. Every unusable link — unknown, expired, used, revoked — answers
 * the same 401 after the same delay; attempts share one global count.
 */
async function acceptLink(
  context: RequestContext,
  kind: "invite" | "reset",
): Promise<void> {
  const { req, store, config, limiter } = context;
  if (!context.allowMembers)
    throw new HttpRejection(
      403,
      "members_disabled",
      "当前执行模式只允许管理员登录",
    );
  throttled(limiter, [GLOBAL_LINK_KEY]);
  const body = await readJsonBody(req);
  const text = (key: string, max: number): string => {
    const value = body[key];
    if (typeof value !== "string" || Array.from(value).length > max)
      throw new HttpRejection(400, "validation_failed", `${key} is required`);
    return value;
  };
  const token = text("token", 128);
  const password = text("password", 1024);
  let member_id: MemberId;
  try {
    member_id = store.memberAccounts((db, now) =>
      kind === "invite"
        ? acceptMemberInvitation(
            db,
            token,
            { name: text("name", 64), login: text("login", 64), password },
            now,
          )
        : acceptMemberPasswordReset(db, token, password, now),
    );
  } catch (error) {
    if (error instanceof MemberAccountError && error.code === "unauthorized") {
      limiter.recordFailure(
        GLOBAL_LINK_KEY,
        undefined,
        MAX_LOGIN_FAILURES * GLOBAL_FAILURE_FACTOR,
      );
      await delay(config.loginFailureDelayMs);
      throw new HttpRejection(401, "invalid_link", error.message);
    }
    if (error instanceof MemberAccountError)
      throw new HttpRejection(400, "validation_failed", error.message);
    if (error instanceof Error && /at least/.test(error.message))
      throw new HttpRejection(
        400,
        "validation_failed",
        `密码至少 ${MIN_WEB_PASSWORD_LENGTH} 位`,
      );
    throw error;
  }
  issueSession(context, member_id, { ok: true, member_id });
}

function delay(ms: number): Promise<void> {
  return ms <= 0
    ? Promise.resolve()
    : new Promise((done) => setTimeout(done, ms));
}

function sessionToken(req: IncomingMessage): string | undefined {
  const token = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
  return token === undefined || token.length === 0 ? undefined : token;
}

/**
 * Resolve the cookie to a live session or reject with 401.
 *
 * An `Authorization: Bearer` header is deliberately ignored: MCP tokens must
 * not open the Workbench API (§3.2).
 */
/** What the session checks read: the store, the request's cookie, the mode. */
export interface SessionAuthContext {
  readonly store: Store;
  readonly req: IncomingMessage;
  readonly allowMembers: boolean;
}

/**
 * C-986: the second-layer check as a standalone `authorize` for the read and
 * write layers (and their tests): passes only for the active administrator.
 */
export function ownerSessionAuthorizer(
  context: SessionAuthContext,
): () => WebSession {
  return () => requireOwnerSession(context);
}

/**
 * C-986 (ADR 0013 §4.6, second layer): every read, write and settings entry
 * that acts as the human re-checks that the session belongs to the active
 * administrator, independently of the route gate in `handleApi`. Write
 * commands call it inside their write transaction (`write.ts` authorize), so a
 * demotion or deactivation that commits first is seen.
 */
function requireOwnerSession(context: SessionAuthContext): WebSession {
  const session = requireSession(context);
  if (sessionMember(context, session).role !== "owner")
    throw new HttpRejection(403, "owner_required", "仅管理员可以访问");
  return session;
}

/**
 * C-988 (ADR 0013 §3.2, §6.1): the session's member and its role in
 * `project_id`, re-read on every call (also inside write transactions). No
 * grant — or an unknown project — is the same 403 `project_forbidden`;
 * `minimum: "member"` also refuses an observer.
 */
function requireProjectSession(
  context: SessionAuthContext,
  project_id: string,
  minimum: "observer" | "member" = "observer",
): {
  readonly session: WebSession;
  readonly viewer: WebViewer;
  readonly role: HumanProjectRole;
} {
  const session = requireSession(context);
  const viewer = webViewer(context.store, sessionMember(context, session));
  const role = viewerProjectRole(viewer, project_id);
  if (role === undefined)
    throw new HttpRejection(403, "project_forbidden", "无权访问该项目");
  if (minimum === "member" && role === "observer")
    throw new HttpRejection(
      403,
      "forbidden",
      "观察者只能查看，不能执行这项操作",
    );
  return { session, viewer, role };
}

/**
 * C-988 (ADR 0013 §6.2): the global routes a member or observer may use. A
 * route missing here is the administrator's, so a new global route never
 * widens access by being forgotten.
 */
function memberGlobalRoute(path: string, method: string | undefined): boolean {
  if (path === "/api/logout" || path.startsWith("/api/avatars/")) return true;
  // C-990: a member's own Feishu binding (status, code, unbind).
  if (path === "/api/me/feishu") return true;
  return (
    method === "GET" &&
    (path === "/api/me" ||
      path === "/api/projects" ||
      path === "/api/refs/resolve" ||
      path === "/api/run-mode")
  );
}

/** C-986: the session's member, re-read on every request (ADR 0013 §4.3). */
function sessionMember(
  context: SessionAuthContext,
  session: WebSession,
): Member {
  // Also called inside write transactions (write.ts authorize).
  const member = context.store.sessionMember(session.member_id);
  if (member === undefined || member.status !== "active")
    unauthorized("session expired or revoked");
  if (member.role !== "owner" && !context.allowMembers)
    unauthorized("session expired or revoked");
  return member;
}

function requireSession(context: SessionAuthContext): WebSession {
  const token = sessionToken(context.req);
  if (token === undefined) {
    unauthorized();
  }
  const session = context.store.webSession(token);
  if (session === undefined) {
    unauthorized("session expired or revoked");
  }
  return session;
}

/** An unreadable catalog declares nothing rather than failing the read. */
function capabilityCatalog(context: RequestContext) {
  if (!context.capabilityCatalog) return undefined;
  try {
    // Keys and platforms only: entries also carry parsers, which never clone.
    return context
      .capabilityCatalog()
      .map(({ key, os }) => ({ key, os: [...os] }));
  } catch {
    return undefined;
  }
}

/**
 * C-774: projects for the read workers to warm at start, those with the most
 * cards first, so the two busiest land on different workers. Best effort.
 */
function warmOrder(store: Store): string[] {
  try {
    return store.database
      .prepare(
        "SELECT p.id AS id FROM projects p LEFT JOIN (SELECT project_id, count(*) AS n FROM cards GROUP BY project_id) c ON c.project_id = p.id ORDER BY COALESCE(c.n, 0) DESC, p.id",
      )
      .all()
      .map((row) => String(row.id));
  } catch {
    return [];
  }
}
