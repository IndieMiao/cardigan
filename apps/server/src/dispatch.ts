import { randomUUID } from "node:crypto";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import type {
  Assignment,
  Clock,
  CommandState,
  DispatchRunParams,
  ModelRefusalPolicy,
  Notification,
  ProjectId,
  QueuedRun,
  Run,
  RunId,
  Runtime,
} from "@cardigan/domain";
import {
  abortDispatch,
  assignmentCardHeld,
  assignmentCardId,
  assignmentDependenciesAllowStart,
  assignmentMisfit,
  baselineWaitBranches,
  canDispatchRun,
  cardDependencyDispatchOrder,
  compareDispatchOrder,
  DEFAULT_INACTIVE_CANCEL_AFTER_MS,
  DEFAULT_STALE_ATTENTION_MS,
  darwinWorker,
  decisionFollowupPrompt,
  dispatchRecoveryFailed,
  dispatchRun,
  dispatchRunKind,
  dispatchTier,
  type EffectiveRunMode,
  eventById,
  eventsOfType,
  eventsOfTypes,
  expireMergeSnoozes,
  type HarnessActivity,
  hasRunTarget,
  hostOpsPatrolIntervalMs,
  hostOpsPending,
  idleWakeGuard,
  isRunCapacityExempt,
  isStandingPm,
  launchSettings,
  NORMAL_RUN_MODE,
  newPmNotification,
  notificationCardHeld,
  obsoleteDispatchAttention,
  parkedPauseRepair,
  pmNotificationState,
  preparationRetryWaiting,
  providerAdmission,
  queueRun,
  type RetirementDispatchWait,
  refreshRunTargetWait,
  refreshTestReviewLimits,
  remainingResourceRatio,
  remindDecisionFollowups,
  remindSuggestionProgress,
  resolveDispatchAttention,
  retirementOwnsSession,
  reviewRunWakeDisposition,
  runnableQueuedRun,
  runsOf,
  settledHumanActionNeedsYou,
  standingRunDormant,
  stoppedByHuman,
  supersededRetirement,
  trackRetirementDispatch,
  unreadableCommentTrigger,
  untouchedStallSuccessor,
} from "@cardigan/domain";
import {
  ASSEMBLY_HOLD_REASON_PREFIX,
  armBellReceipt,
  assemblyHold,
  assemblyHoldReason,
  assignmentResourceKeys,
  bindRepairAttempt,
  boundedRetirementError,
  CAPACITY_WAIT_REASON,
  capacityWaiterRunnable,
  chooseResourceAlternatives,
  crossRepairSendBoundary,
  DEFAULT_QUEUED_ASSEMBLY_HOLD_MS,
  DEFAULT_SCARCE_RESOURCES,
  deferIfTargetWait,
  deferTargetAttempt,
  deferTargetInTransaction,
  earlierCapacityWaiter,
  effectiveRunLimit,
  failAutomaticContextRun,
  type HarnessActivityInspection,
  HostLaunchError,
  IDLE_ROLE_UPGRADE_INTERVAL_MS,
  type MachineLeases,
  maintenanceActive,
  noteAdmissionBlock,
  observeRetirementForDispatch,
  preparationPolicy,
  type ReadProjectQuota,
  type ReadResourceLimits,
  type ResourceAccess,
  type ResourceAdmission,
  RetainedWriterRefused,
  RunPreflightDeferred,
  RunPreparationDeferred,
  RunTargetDeferred,
  RuntimeTargetError,
  type RuntimeTargets,
  recordRetainedWriterRefusal,
  recordRetirementDispatch,
  redactFailureLine,
  resourceYield,
  retainedWriterRefusal,
  runCapacitySnapshot,
  runResourceClaim,
  runResourceKeys,
  settleTestReviewLimits,
  testReviewRunPrompt,
  tryHostOpsLock,
  type UnresponsiveProof,
  unclaimedResourceKeys,
  upgradeIdleAssignmentRoles,
  WORKTREE_LAUNCH_LEASE_MS,
  wakeIsCurrent,
} from "@cardigan/host";
import {
  effectWrites,
  loadCommandState,
  persistEffect,
  unwrap,
} from "@cardigan/mcp-server";
import { payloadString } from "@cardigan/router";
import { type HerdrRuntime, hcCallPolicy } from "@cardigan/runtime-herdr";
import {
  type BellAttempt,
  beginBellAttempt,
  beginLaunchAttempt,
  confirmReviewNotSent,
  finishBellAttempt,
  getRoleVersion,
  moveNotification,
  PROJECT_EVENT_STREAM,
  type ReadRepositories,
  recentBellOutcomes,
  type Store,
  type StoreTransactionContext,
  unfinishedBellAttempts,
  withdrawBellAttempt,
} from "@cardigan/store";
import { checkBellReceipts } from "./bell-receipt.js";
import {
  CANDIDATE_FEED,
  type Candidate,
  CandidateIndex,
  type InboxTarget,
  inboxCause,
  inboxTarget,
  notificationBlocked,
  sameInboxTarget,
} from "./candidate-index.js";
import {
  DECISION_FOLLOWUP_FEED,
  DecisionFollowupSchedule,
} from "./decision-followup-schedule.js";
import {
  alertAudience,
  type DeliveryFailure,
  type DeliveryStage,
  deliveryAttemptFailed,
  deliveryFailure,
  deliveryFailureLine,
  dispatchAlert,
  unfinishedRun,
  wakeFailure,
} from "./dispatch-alert.js";
import { ClientRecovery } from "./dispatch-client-recovery.js";
import {
  InactiveRunReaper,
  type ScarceInactiveCancel,
} from "./dispatch-inactive.js";
import { InactivityAlerts } from "./dispatch-inactivity-alerts.js";
import {
  acknowledgeInbox,
  dispatcherClock,
  listAttentionCandidates,
  memoStanding,
  notificationBell,
  notificationOwner,
  resolveObsoletePmNotifications,
  resolveUnreadableNotifications,
  retireCancelledQueueNotes,
  routeProjectEvents,
  type StandingResolver,
} from "./dispatch-inbox.js";
import { LaunchLanes } from "./dispatch-lanes.js";
import { ModelRefusalRecovery } from "./dispatch-model-refusal.js";
import { dispatchRecovery, retryDispatchedRuns } from "./dispatch-retry.js";
import { DispatchSkips } from "./dispatch-skips.js";
import { dispatchStateLoader, type StateLoader } from "./dispatch-state.js";
import {
  ContinuingTurnPrompt,
  handoffUnread,
  keptPromptBinding,
  previousInboxTurn,
  recordContinuingPromptBell,
  recordTurnWait,
  settleRefusedWake,
  systemTurnWaitingNotes,
} from "./dispatch-turn-guard.js";
import {
  type UpstreamOutageOptions,
  UpstreamOutageRecovery,
} from "./dispatch-upstream-outage.js";
import type { MergeGit } from "./git.js";
import {
  DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS,
  DEFAULT_HOST_OPS_PATROL_INTERVAL_MS,
  type HostOpsPatrolDiagnosis,
  patrolHostOps,
} from "./host-ops-patrol.js";
import { escalatePmMergeStalls } from "./pm-merge-stall-attention.js";
import { orderPmCandidates } from "./pm-notification-order.js";
import { recoverPmSession, type StandingExitSightings } from "./pm-recovery.js";
import { QueuedRunPatrol } from "./queued-run-patrol.js";
import { escalateReviewLimitWaits } from "./review-limit-attention.js";
import { refreshRunMode } from "./run-mode.js";
import { recordSessionEnvironment } from "./session-environment.js";
import { resolveStaleAttention } from "./stale-attention.js";
import { runSystemReviewLimits, runSystemRules } from "./system-rules.js";
import {
  profileProject,
  profileSpan,
  profileSpanSync,
  profileTick,
} from "./tick-profile.js";

/** The model/CLI snapshot a queued Run records; C-106 adds harness and effort. */
export type LaunchSnapshot = Pick<
  Run,
  | "model"
  | "agent_cli_version"
  | "launch_profile_ref"
  | "launch_fingerprint"
  | "harness"
  | "effort"
>;

export interface DispatcherOptions {
  /** C-1092: tests substitute the worker's session exit proof. */
  readonly sessionGone?: UnresponsiveProof["sessionGone"];
  /** Passive standing-PM observation; inactivity cancellation keeps its existing policy. */
  readonly providerFailureThreshold?: number;
  readonly providerCooldownMs?: number;
  /** C-600: deadline for a verified new session to list the Card tools. */
  readonly mcpHandshakeTimeoutMs?: number;
  readonly pmRecoveryIntervalMs?: number;
  /** C-1115: a standing terminal seen gone must still be gone this long later. */
  readonly standingExitConfirmMs?: number;
  /** C-1115: Card MCP silence before a running standing session is probed. */
  readonly standingExitQuietMs?: number;
  readonly proveReviewLimit?: NonNullable<MergeGit["proveReviewLimit"]>;
  readonly recoverLaunches?: (project: ProjectId) => Promise<void>;
  readonly harnessActivity?: (
    project: ProjectId,
    assignment: Assignment["id"],
  ) => HarnessActivity | undefined;
  /** C-752: cached Claude transcript write evidence for the inactivity reaper. */
  readonly harnessFileActivity?: (
    project: ProjectId,
    assignment: Assignment["id"],
  ) => HarnessActivity | undefined;
  readonly inspectHarnessActivity?: (
    project: ProjectId,
    stopTarget?: Assignment["id"],
    localOnly?: boolean,
  ) => Promise<ReadonlyMap<Assignment["id"], HarnessActivityInspection>>;
  readonly inactivityInspectionTimeoutMs?: number;
  /** C-821: model service outages seen on the sessions' own screens. */
  readonly upstreamOutage?: UpstreamOutageOptions;
  /** C-924: overrides of the model refusal detection timing. */
  readonly modelRefusal?: Partial<ModelRefusalPolicy>;
  /** C-806: see `HostOpsService.recordLaunchEvidence`. */
  readonly recordLaunchEvidence?: (
    project: ProjectId,
    run: RunId,
    reason: NonNullable<Run["dispatch_stop"]>["reason"],
  ) => Promise<void>;
  readonly hostOpsTick?: () => Promise<void>;
  readonly baselineForWait?: (
    project: ProjectId,
  ) => Promise<{ branch: string; sha: string } | undefined>;
  /** C-978: the central tip of one card baseline branch (C-589). */
  readonly branchBaselineForWait?: (
    project: ProjectId,
    branch: string,
  ) => Promise<string | undefined>;
  /** C-978: see `runSystemRules`. */
  readonly declaredWaitStallMs?: number;
  /** C-1020: see `runSystemRules`. */
  readonly unassignedStallMs?: number;
  readonly mergeGateEnabled?: (project: ProjectId) => boolean;
  readonly frameworkWaitReminderMs?: number;
  readonly storySummaryHandoffMs?: number;
  /** C-999: see `runSystemRules`. */
  readonly officeHandoffMs?: number;
  /** Maximum automatic baseline synchronizations per work item and precheck HEAD. */
  readonly baselineConflictMaxResumes?: number;
  readonly authorPrecheckFailureLimit?: number;
  readonly mergeShadowTick?: (project: ProjectId) => Promise<void>;
  /** C-782: trial-merge delivered heads on a moved baseline; tell idle authors. */
  readonly earlyConflictTick?: (project: ProjectId) => Promise<void>;
  /**
   * C-882: memory governance (decision reminders to PM Office, ledger
   * appends). Advisory: a failure is logged by the tick and never stops
   * dispatch.
   */
  readonly memoryTick?: (project: ProjectId, loadState: StateLoader) => void;
  /**
   * C-884: memory sources citing repository files that changed on the
   * baseline wait for review; PM Office is told. Advisory like memoryTick.
   */
  readonly memoryDriftTick?: (project: ProjectId) => Promise<void>;
  readonly hostOpsPatrolIntervalMs?: number;
  /**
   * C-1093: read the host ops diagnostics before a patrol wakes host ops
   * (`HostOpsService.patrolFindings`). Absent: every due patrol wakes it.
   */
  readonly hostOpsPatrolDiagnose?: HostOpsPatrolDiagnosis["diagnose"];
  /** C-1093: the unconditional patrol wake; 6 hours by default. */
  readonly hostOpsPatrolBackstopMs?: number;
  /**
   * C-1095: a needs_attention row no rule retires is handed to PM Office
   * once and resolved after this long; 3 days by default.
   */
  readonly staleAttentionMs?: number;
  readonly store: Store;
  readonly runtime: Runtime &
    Partial<Pick<HerdrRuntime, "terminalActivity">> &
    Partial<
      Pick<RuntimeTargets, "changedSessionEnvironment" | "canAdmitSession">
    >;
  readonly clock?: Clock;
  readonly standing?: StandingResolver;
  readonly deliveryLeaseMs?: number;
  readonly retryBaseMs?: number;
  /** Retries after the initial send; zero disables retries. */
  readonly maxRetries?: number;
  /** Loaded once by the host; the decision reads the supplied limit on every claim. */
  readonly runLimit?: (machine: string) => number;
  readonly leases?: MachineLeases;
  readonly projectQuota?: ReadProjectQuota;
  readonly resourceLimits?: ReadResourceLimits;
  readonly runLimitMaximum?: (machine: string) => number;
  readonly inactivityGraceMs?: number;
  readonly dispatchTimeoutMs?: number;
  readonly deliveryRetryBaseMs?: number;
  /** C-922: spacing of empty-editor reads for one continuing turn (default 30 s). */
  readonly continuingPromptIntervalMs?: number;
  /**
   * C-788: post-claim wakes and starts running at once, across machines (one
   * per machine). Defaults to the smaller of the hc call and preparation
   * queue widths, so dispatch alone never queues past either.
   */
  readonly launchConcurrency?: number;
  /**
   * C-788: where the idle retirement and default-role upgrade pass runs.
   * `inline` (the default) awaits it inside each project's routing, before
   * delivery; `beside` runs it next to dispatch so a slow pass never holds a
   * tick, and fences that project's work-item deliveries until it ends. The
   * control plane uses `beside`; `inline` keeps tick-by-tick results
   * independent of the pass's real IO time.
   */
  readonly roleUpgradePass?: "inline" | "beside";
  readonly queuedRecheckAfterMs?: number;
  /** C-826: wait before a never-started queued Run may move machines; null disables. */
  readonly queuedMigrateAfterMs?: number | null;
  /** C-826: no second migration of the same work item within this interval. */
  readonly queuedMigrationCooldownMs?: number;
  readonly inboxStallAfterMs?: number;
  readonly inactiveCancelAfterMs?: number | null;
  /** C-752: optional shorter grace for Runs holding scarce resources; off by default. */
  readonly scarceInactiveCancel?: ScarceInactiveCancel | null;
  /** Snapshot for a NEW terminal; an existing session keeps its previous Run's snapshot. */
  readonly snapshot: (
    assignment: Assignment,
    project: ProjectId,
  ) => Promise<LaunchSnapshot>;
  /**
   * P2a-10 A: fingerprint of the MCP tools/list this deploy serves to the
   * Assignment. A live session whose recorded fingerprint differs is replaced
   * on its next natural wake. Absent (or undefined) disables the check.
   */
  readonly toolCatalog?: (
    assignment: Assignment,
    project: ProjectId,
  ) => string | undefined;
  /**
   * C-797: whether a live session that recorded `previous` may keep running
   * under a deploy whose fingerprint is `current` (they differ). Absent, any
   * difference replaces the session; a throw counts as incompatible.
   */
  readonly toolCatalogCompatible?: (
    previous: string,
    current: string,
  ) => boolean;
  /** M3.5 host adapter: provision and dispatch THIS queued Run with bell as first prompt.
   * Never queue another Run. Own token/terminal compensation on startup failure. */
  readonly startRun: (input: {
    project: ProjectId;
    assignment: Assignment;
    run: Run;
    bell: string;
    resourceAccess?: ResourceAccess;
    resourceGate?: () => boolean;
    resourcePreflight?: () => Promise<boolean>;
    snapshot?: LaunchSnapshot;
    replacement?: DispatchRunParams["replacement"];
    /** C-834: the launch reads this Run's adb slot and devices from it. */
    leases?: MachineLeases;
  }) => Promise<void>;
  /** Prepare Git after claiming an idle Run; append current baseline to its prompt. */
  readonly beforeWake?: (input: {
    project: ProjectId;
    assignment: Assignment;
  }) => Promise<string | undefined> | Promise<void>;
  /** Server log for a failed bell delivery (sanitized, one line). */
  readonly onError?: (error: unknown) => void;
}
const sameRef = (a: Assignment, b: Assignment) =>
  JSON.stringify(a.runtime_ref) === JSON.stringify(b.runtime_ref);
/** C-721: a submit/reply follow-up runs without its work item's resources. */
const unclaimedResourcesRule = (keys: readonly string[], reason?: string) =>
  keys.length
    ? `本次 Run 未占用 ${keys.join("、")} 名额${reason ? `（原因：${reason}）` : ""}，只做提交和回帖：不要启动或操作这些资源；需要它们的工作（包括本次 Run 新收到的通知）用 report_blocker（needs=role）说明所需资源后结束本次 Run，恢复后的 Run 会按工作项占用名额。`
    : undefined;
const covered = (n: Notification, s: CommandState, owner: Assignment["id"]) =>
  s.cursors.some(
    (c) =>
      c.assignment_id === owner &&
      c.card_id === (n.card_id ?? PROJECT_EVENT_STREAM) &&
      c.acked_seq >= n.seq,
  );
/** C-788: what the pre-claim checks decided, carried to claim and launch. */
interface ClaimContext {
  readonly snapshot: LaunchSnapshot;
  readonly live: boolean;
  readonly sessionCatalog: string | undefined;
  readonly guard: ReturnType<typeof idleWakeGuard>;
  readonly guardedTurn:
    | {
        readonly turn: Run;
        readonly reason:
          | "continuing_turn"
          | "system_finished_turn"
          | "unread_reminder";
      }
    | undefined;
  readonly reminder: Run | undefined;
  readonly observation: string;
  readonly replacement: DispatchRunParams["replacement"];
  readonly replaceProfile: boolean;
  readonly retirementHeld: boolean;
  readonly changedEnvironment: string | undefined;
}
interface Job {
  sessionEnvironment?: string;
  resourceAccess?: ResourceAccess;
  attempt: BellAttempt;
  run: Run;
  assignment: Assignment;
  bell: string;
}

/**
 * The dispatch priority of an Assignment's card. C-244: the work item is found
 * once instead of inside the card predicate (same first matches, no C × W scan).
 */
function cardPriority(state: CommandState, a: Assignment): number {
  const card = state.work_items.find((w) => w.id === a.work_item_id)?.card_id;
  return state.cards.find((c) => c.id === card)?.priority ?? 0;
}

// C-247: the RuntimeMonitor may mark a leftover Run unknown before the first
// tick (runtime_not_found, exit event, snapshot without the terminal); an
// unstarted unknown Run is still a dispatch that never began working.
const startupCandidate = (r: Run) =>
  (r.status === "dispatched" || r.status === "unknown") &&
  !r.started_at &&
  !r.dispatch_stop &&
  !r.inactivity_stop &&
  (!r.launch_publication ||
    ["started", "exited"].includes(r.launch_publication.phase));

export class Dispatcher {
  private readonly pmRecoveryChecks = new Map<ProjectId, number>();
  /** C-1115: first sighting of a gone standing terminal, per Assignment. */
  private readonly standingExits: StandingExitSightings = new Map();
  readonly clock: Clock;
  private loadState: StateLoader = loadCommandState;
  /** C-896: the global run mode read at the start of the current tick. */
  private runMode: EffectiveRunMode = NORMAL_RUN_MODE;
  private serial: Promise<void> = Promise.resolve();
  /** C-244: per project; survives ticks, a restart starts empty and re-evaluates once. */
  private readonly followups = new Map<ProjectId, DecisionFollowupSchedule>();
  /** C-649: projects whose state was warmed in a read slice after start. */
  private readonly warmed = new Set<ProjectId>();
  /** C-1093: a project's patrol diagnostics read, off the tick's path. */
  private readonly patrols = new Map<ProjectId, Promise<void>>();
  private readonly nextRoleUpgrade = new Map<ProjectId, number>();
  /** C-788: the idle role-upgrade pass running beside dispatch, if any. */
  private roleUpgrade: Promise<void> | undefined;
  /** C-788: projects whose role-upgrade pass is scheduled or running. */
  private readonly upgrading = new Set<ProjectId>();
  /** C-244: candidate lists per project, kept across ticks (memory only). */
  private candidateIndex: CandidateIndex | undefined;
  private readonly leaseMs: number;
  private readonly retryBaseMs: number;
  private readonly maxRetries: number;
  private readonly inactivityGraceMs: number;
  private readonly dispatchTimeoutMs: number;
  private readonly deliveryRetryBaseMs: number;
  private readonly launchConcurrency: number;
  private readonly inactive: InactiveRunReaper;
  private readonly skips: DispatchSkips;
  private readonly queuedRunPatrol: QueuedRunPatrol;
  private readonly clientRecovery: ClientRecovery;
  private readonly continuingPrompt: ContinuingTurnPrompt;
  private readonly inactivityAlerts: InactivityAlerts;
  private readonly upstreamOutage: UpstreamOutageRecovery | undefined;
  private readonly modelRefusal: ModelRefusalRecovery | undefined;
  /** C-247: set once shutdown begins; no Run is claimed, woken or launched after it. */
  private closing = false;
  /**
   * C-247: Runs a previous server process left dispatched without
   * run_started. Collected on the first tick; each entry stays until the
   * terminal is confirmed gone (recovered), confirmed alive (left to the
   * dispatch timeout) or another path took the Run over.
   */
  private startup: Map<ProjectId, Set<RunId>> | undefined;
  constructor(readonly options: DispatcherOptions) {
    this.queuedRunPatrol = new QueuedRunPatrol(options, (tx, state, a, run) =>
      this.queueFit(tx, state, a, run),
    );
    this.clock = options.clock ?? dispatcherClock;
    this.skips = new DispatchSkips(() => this.clock.now());
    this.leaseMs = options.deliveryLeaseMs ?? 60_000;
    this.retryBaseMs = options.retryBaseMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 4;
    this.inactivityGraceMs = options.inactivityGraceMs ?? 15 * 60_000;
    this.dispatchTimeoutMs = options.dispatchTimeoutMs ?? 10 * 60_000;
    this.deliveryRetryBaseMs = options.deliveryRetryBaseMs ?? 30_000;
    this.continuingPrompt = new ContinuingTurnPrompt(
      options.runtime,
      options.continuingPromptIntervalMs,
    );
    this.launchConcurrency =
      options.launchConcurrency ??
      Math.min(preparationPolicy().maxConcurrent, hcCallPolicy().concurrency);
    if (
      !Number.isSafeInteger(this.launchConcurrency) ||
      this.launchConcurrency < 1
    )
      throw new Error("Invalid dispatcher launch concurrency");
    // Reject invalid source settings before deriving the cancellation grace.
    if (
      !Number.isSafeInteger(this.maxRetries) ||
      this.maxRetries < 0 ||
      this.maxRetries > 30 ||
      ![
        options.providerFailureThreshold ?? 1,
        options.providerCooldownMs ?? 1,
        this.retryBaseMs,
        this.inactivityGraceMs,
        this.dispatchTimeoutMs,
        this.deliveryRetryBaseMs,
        this.deliveryRetryBaseMs * 2 ** Math.max(0, this.maxRetries - 1),
        this.retryDelay(this.maxRetries + 1),
      ].every((n) => Number.isSafeInteger(n) && n > 0)
    )
      throw new Error("Invalid dispatcher retry/watchdog settings");
    if (!Number.isFinite(this.leaseMs) || this.leaseMs <= 0)
      throw new Error("Invalid delivery lease");
    const cancelAfterMs =
      options.inactiveCancelAfterMs === undefined
        ? Math.max(DEFAULT_INACTIVE_CANCEL_AFTER_MS, this.inactivityGraceMs)
        : options.inactiveCancelAfterMs;
    if (
      cancelAfterMs !== null &&
      (!Number.isSafeInteger(cancelAfterMs) || cancelAfterMs < 1)
    )
      throw new Error("Invalid inactive Run cancellation grace");
    this.clientRecovery = new ClientRecovery(
      options,
      this.clock,
      () => this.closing,
    );
    this.upstreamOutage =
      options.upstreamOutage && options.runtime.observe_prompt
        ? new UpstreamOutageRecovery(
            {
              store: options.store,
              runtime: options.runtime,
              upstreamOutage: options.upstreamOutage,
              onError: (error) => options.onError?.(error),
            },
            this.clock,
            () => this.closing,
          )
        : undefined;
    this.modelRefusal = options.runtime.observe_model_refusal
      ? new ModelRefusalRecovery(
          {
            store: options.store,
            runtime: options.runtime,
            ...(options.modelRefusal ? { policy: options.modelRefusal } : {}),
            onError: (error) => options.onError?.(error),
          },
          this.clock,
          () => this.closing,
        )
      : undefined;
    this.inactivityAlerts = new InactivityAlerts({
      ...options,
      ...(this.upstreamOutage ? { outage: this.upstreamOutage } : {}),
      ...(this.modelRefusal ? { refusal: this.modelRefusal } : {}),
      clock: this.clock,
      graceMs: this.inactivityGraceMs,
      ...(options.inactivityInspectionTimeoutMs !== undefined
        ? { inspectionTimeoutMs: options.inactivityInspectionTimeoutMs }
        : {}),
    });
    const outage = this.upstreamOutage;
    this.inactive = new InactiveRunReaper({
      inspectionPending: (project, run) =>
        this.inactivityAlerts.pending(project, run),
      ...(outage
        ? {
            held: (state: CommandState, run: Run, at: string) =>
              outage.held(state, run.id, at),
          }
        : {}),
      store: options.store,
      runtime: options.runtime,
      clock: this.clock,
      afterMs: cancelAfterMs,
      onError: (error) => options.onError?.(error),
      ...(options.inspectHarnessActivity
        ? { inspectHarnessActivity: options.inspectHarnessActivity }
        : {}),
      ...(options.harnessActivity
        ? { harnessActivity: options.harnessActivity }
        : {}),
      ...(options.harnessFileActivity
        ? { harnessFileActivity: options.harnessFileActivity }
        : {}),
      ...(options.scarceInactiveCancel
        ? { scarce: options.scarceInactiveCancel }
        : {}),
      ...(options.sessionGone ? { sessionGone: options.sessionGone } : {}),
      loadState: (tx, project) => this.loadState(tx, project),
      alert: (tx, state, assignment, run, reason) => {
        if (
          eventsOfType(state.events, reason).some(
            (e) => payloadString(e.payload, "run_id") === run.id,
          )
        )
          return;
        const audience = isStandingPm(assignment)
          ? assignment.standing_mode === "office"
            ? "human_only"
            : "human"
          : alertAudience(assignment, state, options.standing);
        dispatchAlert(tx, options.store, state, this.clock.now(), {
          assignment,
          type: reason,
          reason,
          audience,
          run_id: run.id,
          mark: reason === "inactive_stop_unconfirmed",
          card_id: state.work_items.find(
            (w) => w.id === assignment.work_item_id,
          )?.card_id,
        });
      },
    });
  }
  /**
   * C-247: stop claiming new work synchronously so a shutdown
   * signal takes effect before the current tick reaches its next delivery. A
   * delivery already past its claim finishes; one not yet woken or launched
   * withdraws its intent and leaves the Run queued for the next process.
   * Await the result before closing resources used by in-flight worker stops.
   */
  close(): Promise<void> {
    this.closing = true;
    this.inactivityAlerts.close();
    return Promise.all([
      this.inactive.close(),
      this.clientRecovery.drain(),
      this.upstreamOutage?.drain(),
      this.modelRefusal?.drain(),
      this.roleUpgradesSettled(),
      ...this.patrols.values(),
    ]).then(() => {});
  }
  /** Calls on one instance serialize; cross-process attempts are guarded in SQLite. */
  // Keep the legacy argument for callers; scheduling always spans all projects.
  tick(_project?: ProjectId): Promise<void> {
    const next = this.serial.then(async () => {
      this.loadState = dispatchStateLoader(this.options.store);
      try {
        if (this.closing) return;
        this.runMode = this.readRunMode();
        await profileSpan("startup_check", () => this.startupCheck());
        await profileSpan("host_ops", async () => this.options.hostOpsTick?.());
        if (this.options.roleUpgradePass === "beside") this.startRoleUpgrades();
        // Route every project before choosing any winner. Project enumeration is
        // not a scheduling priority, even when a caller requests a project tick.
        // C-1046: an archived project gets no Runs.
        const candidates: Candidate[] = [];
        await profileSpan("route", async () => {
          for (const project of this.options.store.activeProjects())
            candidates.push(
              ...(await profileProject(project.id, () =>
                this.project(project.id),
              )),
            );
        });
        await profileSpan("inactive", () =>
          this.inactive.tick(
            this.options.store.listProjects().map((p) => p.id),
          ),
        );
        const preferred = (c: Candidate) =>
          Number(
            this.options.leases?.config.preferred(c.assignment.machine_id) ===
              c.project,
          );
        candidates.sort(
          (a, b) =>
            preferred(b) - preferred(a) ||
            compareDispatchOrder(a.order, b.order),
        );
        // C-390: a human maintenance window starts no Run and delivers no
        // bell; queued work waits for the window to end.
        if (
          this.options.store.uow.read(() =>
            maintenanceActive(this.options.store),
          )
        )
          return;
        // C-896: rest starts no Run and delivers no bell; Runs already going
        // finish their round, and pending work goes out in order on resume.
        if (this.runMode.mode === "rest") return;
        await profileSpan("deliver", async () => {
          // C-788: claims stay in this order; wakes and starts after a claim
          // overlap across machines (see LaunchLanes) and all settle here,
          // before this tick's state loader is retired.
          const lanes = new LaunchLanes(this.launchConcurrency);
          try {
            for (const candidate of orderPmCandidates(candidates, (c) =>
              this.state(c.project),
            )) {
              if (this.closing) break;
              // C-788: as when the pass ran inline before delivery, a
              // project's work-item sessions are not woken or started while
              // its pass may retire or upgrade them; next tick delivers.
              if (
                candidate.assignment.scope === "work_item" &&
                this.upgrading.has(candidate.project)
              ) {
                this.skips.record(
                  candidate.project,
                  candidate.assignment.id,
                  candidate.notes[0]?.id ?? candidate.assignment.id,
                  candidate.notes[0]?.created_at ??
                    candidate.assignment.created_at,
                  "role_upgrade_pass",
                );
                continue;
              }
              const after = () => this.checkStandingInbox(candidate);
              if (
                !(await profileProject(candidate.project, () =>
                  this.deliver(candidate, lanes, after),
                ))
              )
                after();
            }
          } catch (error) {
            await lanes.drain().catch(() => {});
            throw error;
          }
          await lanes.drain();
        });
      } finally {
        this.loadState = loadCommandState;
      }
    });
    this.serial = next.catch(() => {});
    return next;
  }
  private state(project: ProjectId) {
    return this.options.store.uow.read((tx) => this.loadState(tx, project));
  }
  /** C-896: an unreadable mode is reported and treated as normal for this tick. */
  private readRunMode(): EffectiveRunMode {
    try {
      return refreshRunMode(this.options.store, this.clock);
    } catch (error) {
      try {
        this.options.onError?.(error);
      } catch {
        /* Reporting cannot interrupt dispatch. */
      }
      return NORMAL_RUN_MODE;
    }
  }
  /**
   * C-788: idle retirement and default-role upgrades (runtime IO, up to tens
   * of seconds) run beside dispatch instead of inside its routing pass: at
   * most one pass at a time, each project at most once per interval. They
   * take the same host-ops and launch locks as any other host operation, and
   * delivery honours their durable fences (`role_upgrade`, `idle_retirement`).
   */
  private startRoleUpgrades() {
    if (this.roleUpgrade || this.closing) return;
    const now = Date.parse(this.clock.now());
    const due = this.options.store
      .activeProjects()
      .map((p) => p.id)
      .filter((p) => now >= (this.nextRoleUpgrade.get(p) ?? 0));
    if (!due.length) return;
    // Fenced from now on: no launch of this dispatcher is in flight between
    // ticks, so none overlaps a project's pass.
    for (const project of due) {
      this.nextRoleUpgrade.set(project, now + IDLE_ROLE_UPGRADE_INTERVAL_MS);
      this.upgrading.add(project);
    }
    const pass = profileTick("dispatch_role_upgrade", async () => {
      for (const project of due) {
        if (this.closing) break;
        try {
          await profileProject(project, () => this.upgradeRoles(project));
        } finally {
          this.upgrading.delete(project);
        }
      }
    })
      .catch(() => {
        /* Each project's failure was reported above. */
      })
      .finally(() => {
        for (const project of due) this.upgrading.delete(project);
        if (this.roleUpgrade === pass) this.roleUpgrade = undefined;
      });
    this.roleUpgrade = pass;
  }
  /** One project's idle role-upgrade pass; a failure is reported, never thrown. */
  private async upgradeRoles(project: ProjectId) {
    try {
      await upgradeIdleAssignmentRoles(
        this.options.store,
        project,
        this.options.runtime,
        this.clock,
      );
    } catch {
      try {
        this.options.onError?.(
          new Error("Idle role upgrade maintenance failed; dispatch continues"),
        );
      } catch {
        /* Reporting cannot interrupt unrelated routing. */
      }
    }
  }
  /** C-788: resolves once the background role-upgrade pass (if any) is done. */
  roleUpgradesSettled(): Promise<void> {
    return this.roleUpgrade ?? Promise.resolve();
  }
  private owner(n: Notification, state: CommandState) {
    return notificationOwner(n, state, this.options.standing);
  }
  private async project(project: ProjectId): Promise<Candidate[]> {
    const { store, standing } = this.options;
    // C-221: sub-spans of `route`; timing only. Synchronous steps stay
    // synchronous (no added await), so step order and interleaving are unchanged.
    const step = <T>(name: string, run: () => T) =>
      profileSpanSync(`route.${name}`, run);
    await this.options.leases?.reconcile(project, () => this.clock.now());
    // C-649: after a restart, decode the project's history and build its first
    // state in a read slice of its own, then yield, so the first write
    // transaction does not add that work to one long main-thread pause.
    if (!this.warmed.has(project)) {
      try {
        while (!step("warm_events", () => store.warmCommandEvents(project)))
          await yieldToLoop();
        await yieldToLoop();
        step("warm_state", () =>
          store.uow.read((tx) => this.loadState(tx, project)),
        );
      } catch {
        // Best effort: the first reader decodes whatever is left.
      } finally {
        this.warmed.add(project);
      }
      await yieldToLoop();
    }
    // C-896: slow mode stretches the patrol interval; rest pauses it.
    const patrolMs = hostOpsPatrolIntervalMs(
      this.runMode,
      this.options.hostOpsPatrolIntervalMs ??
        DEFAULT_HOST_OPS_PATROL_INTERVAL_MS,
    );
    if (patrolMs !== null && !this.patrols.has(project))
      step("patrol_host_ops", () => {
        const diagnose = this.options.hostOpsPatrolDiagnose;
        const read = patrolHostOps(
          store,
          project,
          this.clock,
          patrolMs,
          this.loadState,
          diagnose
            ? {
                diagnose,
                backstopMs:
                  this.options.hostOpsPatrolBackstopMs ??
                  DEFAULT_HOST_OPS_PATROL_BACKSTOP_MS,
              }
            : undefined,
        );
        if (!read) return;
        // The diagnostics probe sessions and workers; the tick does not wait.
        const settled = read
          .catch((error: unknown) => this.options.onError?.(error))
          .finally(() => this.patrols.delete(project));
        this.patrols.set(project, settled);
      });
    // C-244: only decisions whose row changed since the last committed pass,
    // unsettled ones, and waits whose 30-minute delay is over are evaluated
    // (DecisionFollowupSchedule); the schedule learns the answers and the feed
    // position only after the transaction commits.
    step("decision_followups", () => {
      let schedule = this.followups.get(project);
      if (!schedule) {
        schedule = new DecisionFollowupSchedule();
        this.followups.set(project, schedule);
      }
      const plan = schedule;
      // C-641: evaluated in a read snapshot; only due reminders take the
      // writer lock. The feed is the `decisions` collection, which the
      // command-state version revalidates.
      const { planned, statuses } = store.uow.optimistic(project, (tx) => {
        const changes = store.changesSince(
          project,
          DECISION_FOLLOWUP_FEED,
          plan.cursor,
        );
        const state = step("decision_followups.state", () =>
          this.loadState(tx, project),
        );
        const at = this.clock.now();
        const planned = plan.plan(state, changes, at);
        const statuses = step("decision_followups.evaluate", () =>
          plan.evaluate(state, planned, at),
        );
        const due = new Set(
          [...statuses]
            .filter(([, status]) => status.kind === "due")
            .map(([q]) => q.id),
        );
        const effect = due.size
          ? unwrap(
              remindDecisionFollowups(
                state,
                { kind: "system", project_id: project },
                { clock: { now: () => at }, ids: tx.ids },
                { decision_ids: due },
              ),
            )
          : undefined;
        return {
          value: { planned, statuses },
          ...(effect && effectWrites(effect)
            ? {
                write: (w) =>
                  step("decision_followups.persist", () =>
                    persistEffect(w, project, effect),
                  ),
              }
            : {}),
        };
      });
      plan.record(planned, statuses);
    });
    await profileSpan("route.merge_shadow", async () =>
      this.options.mergeShadowTick?.(project),
    );
    await profileSpan("route.early_conflicts", async () =>
      this.options.earlyConflictTick?.(project),
    );
    await profileSpan("route.memory_drift", async () => {
      try {
        await this.options.memoryDriftTick?.(project);
      } catch {
        // Advisory: retried on a later pass.
      }
    });
    if (this.options.memoryTick)
      step("memory_governance", () => {
        try {
          this.options.memoryTick?.(project, this.loadState);
        } catch {
          // Advisory: retried on the next pass.
        }
      });
    step("suggestion_progress", () =>
      store.uow.optimistic(project, (tx) => {
        const effect = unwrap(
          remindSuggestionProgress(
            this.loadState(tx, project),
            { kind: "system", project_id: project },
            { clock: this.clock, ids: tx.ids },
          ),
        );
        return {
          value: undefined,
          ...(effectWrites(effect)
            ? { write: (w) => persistEffect(w, project, effect) }
            : {}),
        };
      }),
    );
    if (this.options.roleUpgradePass !== "beside") {
      const now = Date.parse(this.clock.now());
      if (now >= (this.nextRoleUpgrade.get(project) ?? 0)) {
        this.nextRoleUpgrade.set(project, now + IDLE_ROLE_UPGRADE_INTERVAL_MS);
        await profileSpan("route.role_upgrade", () =>
          this.upgradeRoles(project),
        );
      }
    }
    // Awaiting an already-resolved promise does not run timers or socket IO.
    // These boundaries hold no transaction; all consumers recheck revisions.
    await yieldToLoop();
    let waitBaseline: { branch: string; sha: string } | undefined;
    const branchBaselines: { branch: string; sha: string }[] = [];
    const waitState = this.state(project);
    // C-978: the card baselines whose waits need a Git observation. A card on
    // its own branch (C-589) is compared with that branch's tip, never with
    // the project's registered one.
    const waitBranches = baselineWaitBranches(waitState, project);
    if (waitBranches.size) {
      try {
        waitBaseline = await this.options.baselineForWait?.(project);
      } catch {
        /* A failed Git observation never resolves a wait; retry next tick. */
      }
      for (const branch of waitBranches) {
        if (branch === undefined || branch === waitBaseline?.branch) continue;
        try {
          const sha = await this.options.branchBaselineForWait?.(
            project,
            branch,
          );
          if (sha) branchBaselines.push({ branch, sha });
        } catch {
          /* Only this branch's waits wait for the next tick. */
        }
      }
    }
    step("system_rules", () =>
      runSystemRules(
        store,
        project,
        this.clock,
        this.loadState,
        waitBaseline,
        branchBaselines.length
          ? { ...this.options, branchBaselines }
          : this.options,
      ),
    );
    await yieldToLoop();
    const pmRecoveryAt = Date.parse(this.clock.now());
    if (
      !this.closing &&
      pmRecoveryAt >= (this.pmRecoveryChecks.get(project) ?? 0)
    ) {
      this.pmRecoveryChecks.set(
        project,
        pmRecoveryAt + (this.options.pmRecoveryIntervalMs ?? 30_000),
      );
      await recoverPmSession(
        store,
        project,
        this.options.runtime,
        this.clock,
        (state, assignment) =>
          !this.closing &&
          (!standing ||
            assignment.role_id === "host_ops" ||
            standing(
              project,
              assignment.standing_mode === "office" ? "pm_office" : "pm_ops",
              state,
            ) === assignment.id),
        this.loadState,
        {
          sightings: this.standingExits,
          ...(this.options.standingExitConfirmMs === undefined
            ? {}
            : { confirmMs: this.options.standingExitConfirmMs }),
          ...(this.options.standingExitQuietMs === undefined
            ? {}
            : { quietMs: this.options.standingExitQuietMs }),
        },
      );
    }
    const proveReviewLimit = this.options.proveReviewLimit;
    if (proveReviewLimit)
      await profileSpan("route.system_review_limits", () =>
        runSystemReviewLimits(
          store,
          project,
          this.clock,
          proveReviewLimit,
          this.loadState,
        ),
      );
    step("route_events", () =>
      routeProjectEvents(store, project, {
        clock: this.clock,
        loadState: this.loadState,
      }),
    );
    step("unreadable", () =>
      resolveUnreadableNotifications(
        store,
        project,
        this.clock,
        this.loadState,
      ),
    );
    step("ack_inbox", () =>
      acknowledgeInbox(store, project, standing, this.clock, this.loadState),
    );
    try {
      await this.options.recoverLaunches?.(project);
    } catch (error) {
      this.options.onError?.(error);
    }
    await profileSpan("route.bell_attempts", async () => {
      for (const attempt of unfinishedBellAttempts(store.database, project)) {
        const assignment = this.state(project).assignments.find(
          (a) => a.id === attempt.assignment_id,
        );
        if (
          attempt.lease_until <= this.clock.now() &&
          assignment?.status !== "suspended" &&
          !assignment?.external
        ) {
          const unlock = await tryHostOpsLock(
            store,
            project,
            attempt.assignment_id,
            "launch",
          );
          if (!unlock) continue;
          try {
            this.settle(attempt, false, "interrupted_delivery");
          } finally {
            await unlock();
          }
        }
      }
    });
    const outage = this.upstreamOutage;
    // C-1014: a dispatched Run stopped on a model error waits for its resume.
    const upstreamHeld = outage
      ? { upstreamHeld: outage.held.bind(outage) }
      : {};
    await checkBellReceipts(
      { ...this.options, ...upstreamHeld },
      project,
      this.state(project),
      this.loadState,
      this.clock,
      this.dispatchTimeoutMs,
      () => this.closing,
    );
    await profileSpan("route.retry_dispatched", () =>
      retryDispatchedRuns(
        {
          ...this.options,
          ...upstreamHeld,
          clock: this.clock,
          loadState: this.loadState,
          closing: () => this.closing,
        },
        project,
        {
          timeoutMs: this.dispatchTimeoutMs,
          retryBaseMs: this.deliveryRetryBaseMs,
          maxRetries: this.maxRetries,
          leaseMs: this.leaseMs,
        },
        this.settle.bind(this),
      ),
    );
    // Recovery and escalation are durable events, including CLI starts without an inbox row.
    step("route_events", () =>
      routeProjectEvents(store, project, {
        clock: this.clock,
        loadState: this.loadState,
      }),
    );
    step("maintenance", () => this.maintenance(project));
    if (this.options.runtime.observe_prompt)
      this.clientRecovery.schedule(this.state(project));
    this.upstreamOutage?.schedule(this.state(project));
    this.modelRefusal?.schedule(this.state(project));
    resolveObsoletePmNotifications(
      store,
      project,
      this.clock,
      this.loadState,
      standing,
    );
    return step("candidates", () => this.candidates(project));
  }
  private candidates(project: ProjectId): Candidate[] {
    const { store } = this.options;
    // C-244: maintained across passes from the Store's row change feed; only
    // what depends on a changed row is evaluated again (CandidateIndex).
    this.candidateIndex ??= new CandidateIndex(
      this.options.standing,
      (p, a, id, at, why) => this.skips.record(p, a, id, at, why),
    );
    const index = this.candidateIndex;
    return store.uow.read((tx) =>
      index.candidates(project, {
        changes: (cursor) =>
          profileSpanSync("route.candidates.changes", () =>
            store.changesSince(project, CANDIDATE_FEED, cursor),
          ),
        state: () =>
          profileSpanSync("route.candidates.state", () =>
            this.loadState(tx, project),
          ),
        notifications: (ids) =>
          profileSpanSync("route.candidates.notifications", () =>
            store.listNotifications({
              project_id: project,
              status: "pending",
              ...(ids ? { ids } : {}),
            }),
          ),
        claimed: () =>
          new Set(
            unfinishedBellAttempts(store.database, project).flatMap(
              (a) => a.notification_ids,
            ),
          ),
      }),
    );
  }
  private queued(state: CommandState, a: Assignment) {
    // Domain resumption can queue work before (or independently of) the
    // pending notification. That Run is the work to dispatch, not a busy flag.
    // A standing owner can leave held work queued while servicing another card.
    return runnableQueuedRun(a, state);
  }
  private busy(state: CommandState, a: Assignment, continuing?: RunId) {
    if (a.role_upgrade) return "role_upgrade";
    // C-690: a handoff left behind by an earlier session (released by a
    // human stop, then started anew) does not fence the current session;
    // maintenance clears it.
    if (
      (a.idle_retirement?.handoff && !supersededRetirement(a)) ||
      a.idle_retirement?.phase === "stopping"
    )
      return "idle_retirement";
    if (hostOpsPending(state.events, a.id)) return "host_operation";
    // C-211: a stopped Assignment waits for the human's start; its bells stay
    // pending and no session is woken, replaced or started for it.
    if (stoppedByHuman(state.events, a.id)) return "human_stopped";
    const queued = this.queued(state, a);
    // A refused preserved checkout waits for Ops; never retry it every tick.
    if (queued && retainedWriterRefusal(state, queued)) return "host_operation";
    // C-244: keyed per Run snapshot; same as scanning runs for `a`.
    return runsOf(state.runs, a.id).some(
      (r) =>
        r.dispatch_stop ||
        r.inactivity_stop ||
        (r.launch_publication &&
          !["started", "exited"].includes(r.launch_publication.phase)) ||
        (unfinishedRun(r) &&
          r.id !== continuing &&
          r.id !== queued?.id &&
          !standingRunDormant(a, r) &&
          !parkedPauseRepair(state, a, r)),
    )
      ? "unfinished_run"
      : undefined;
  }
  /**
   * Deliver one candidate. C-788: with `lanes`, the post-claim wake or start
   * runs in the background in its machine's lane; true means it was handed
   * off there and `after` runs once it settles.
   */
  private async deliver(
    {
      project,
      notes,
      assignment: expected,
      target: candidateTarget,
    }: Candidate,
    lanes?: LaunchLanes,
    after?: () => void,
  ): Promise<boolean | undefined> {
    await lanes?.idle(expected.id);
    // C-788: an external Office is never woken or started here, and the flag
    // is immutable; skip its plain inbox before loading state. A release or
    // a Run target still goes through the full path below (released inbox
    // rejected, queued Run marked evaluated).
    if (
      expected.external &&
      expected.status === "active" &&
      candidateTarget.mode === "inbox" &&
      !this.closing
    )
      return this.skips.record(
        project,
        expected.id,
        notes[0]?.id ?? expected.id,
        notes[0]?.created_at ?? expected.created_at,
        "external",
      );
    const state = profileSpanSync("deliver.state", () => this.state(project));
    const a = state.assignments.find((a) => a.id === expected.id);
    const note = notes[0];
    const target = a && inboxTarget(state, a, notes);
    const queued =
      target && !("reason" in target) && target.mode === "queued"
        ? target.run
        : undefined;
    const skip = (reason: string) =>
      this.skips.record(
        project,
        expected.id,
        note?.id ?? queued?.id ?? expected.id,
        note?.created_at ?? queued?.queue_entered_at ?? expected.created_at,
        reason,
      );
    if (this.closing) return skip("shutting_down");
    if (!a || !target) return skip("assignment_missing");
    if ("reason" in target) return skip(target.reason);
    if (a.scope === "standing" && !sameInboxTarget(candidateTarget, target))
      return skip("inbox_target_changed");
    if (queued) this.queuedRunPatrol.evaluated(queued, this.clock.now());
    if (a.status === "released") {
      this.reject(project, notes, a, "assignment_released");
      return;
    }
    // A finished harness turn is not a finished business Run. Only new inbox
    // work can continue it; never turn queued-only work into a second launch.
    const continuing = target.mode === "continue" ? target.run : undefined;
    if (a.external) return skip("external");
    if (a.status !== "active") return skip("assignment_inactive");
    const busy = this.busy(state, a, continuing?.id);
    if (busy) return skip(busy);
    if (!assignmentDependenciesAllowStart(state, a))
      return skip("dependencies");
    if (assignmentCardHeld(a, state)) return skip("card_held");
    // C-836: never take leases for a new Run whose checkout cannot be
    // prepared; one already queued is settled by launch as before.
    const misfit = assignmentMisfit(a, state);
    if (misfit === "readonly_producer" && !queued) return skip(misfit);
    if (!hasRunTarget(a, state)) return skip(misfit ?? "no_target");
    if (a.snapshot_retry && a.snapshot_retry.ready_at > this.clock.now())
      return skip("snapshot_backoff");
    // A previously enqueued Run already has its snapshot. Skip remote IO while
    // it cannot compete; the authoritative check remains inside claim().
    if (
      !this.options.leases?.configured(project, a.machine_id) &&
      queued?.queue_reason === "concurrency_limit" &&
      this.options.store.uow.read((tx) => {
        const why: { reason?: string } = {};
        if (
          this.availableResources(
            tx,
            state,
            a,
            queued,
            this.runKeys(
              tx,
              state,
              a,
              queued,
              this.readyNotes(state, a, notes),
            ),
            why,
          )
        )
          return false;
        // C-943: let the claim record a new or ended hold reason once.
        const recorded = this.options.leases?.waitReason(project, queued.id);
        return (
          !this.options.leases ||
          recorded === why.reason ||
          (!why.reason && !recorded?.startsWith(ASSEMBLY_HOLD_REASON_PREFIX))
        );
      })
    )
      return skip("concurrency_limit");
    // C-1115: bells that keep failing into the same running turn back off
    // instead of retrying on every pass; the standing recovery meanwhile
    // checks whether that turn's terminal is still there.
    if (continuing && this.continuationBackoff(project, continuing))
      return skip("delivery_backoff");
    let live = false;
    let guard: ReturnType<typeof idleWakeGuard>;
    let replacement: DispatchRunParams["replacement"];
    const retirementHeld = retirementOwnsSession(a);
    const changedEnvironment = this.options.runtime.changedSessionEnvironment?.(
      project,
      a,
    );
    const retirementWait = (observation: RetirementDispatchWait) => {
      if (queued)
        recordRetirementDispatch(
          this.options.store,
          project,
          a,
          queued.id,
          observation,
          this.clock,
        );
    };
    const guardedTurn = continuing
      ? ({ turn: continuing, reason: "continuing_turn" } as const)
      : previousInboxTurn(state, a, notes);
    const reminder =
      guardedTurn?.reason === "unread_reminder" ? guardedTurn.turn : undefined;
    if (guardedTurn?.reason === "unread_reminder" && !a.runtime_ref) {
      this.waitForTurn(
        project,
        a,
        guardedTurn,
        notes,
        "no_runtime_ref",
        queued,
      );
      return skip("wake_guard:no_runtime_ref");
    }
    const prior = state.runs
      .filter(
        (r) =>
          r.assignment_id === a.id &&
          r.started_at &&
          r.role_version === a.role_version,
      )
      .sort((x, y) => Number(y.id.slice(2)) - Number(x.id.slice(2)))[0];
    if (changedEnvironment && a.runtime_ref) {
      if (!continuing && (!prior || unfinishedRun(prior)))
        return skip("prior_run_unsettled");
      if (
        !continuing &&
        !reminder &&
        !(await this.options.runtime.canAdmitSession?.(
          project,
          a,
          changedEnvironment,
        ))
      )
        return skip("session_environment_not_ready");
      const owner = await this.options.runtime
        .observe_retirement?.(a.runtime_ref, {
          project_id: project,
          assignment_id: a.id,
        })
        .catch(() => undefined);
      if (!owner?.ok || owner.value !== "alive")
        return skip("session_owner_unconfirmed");
    }
    let observation = "unavailable";
    const binding = keptPromptBinding(project, a, prior?.harness);
    if (binding && a.runtime_ref) {
      const prompt = await this.options.runtime
        .observe_prompt?.(a.runtime_ref, binding)
        .catch(() => undefined);
      if (prompt?.ok && prompt.value) {
        guard = { prompt_binding: binding };
        live = true;
        observation = "bound_idle_prompt";
      }
    }
    if (a.runtime_ref && !live) {
      const runtimeRef = a.runtime_ref;
      if (retirementHeld) {
        const owner = await observeRetirementForDispatch(
          this.options.store,
          project,
          a,
          this.options.runtime,
          this.clock,
        );
        if (owner !== "alive" || binding) {
          if (guardedTurn && owner !== "exited")
            this.waitForTurn(
              project,
              a,
              guardedTurn,
              notes,
              "bound_prompt_unconfirmed",
              queued,
            );
          if (owner === "alive") {
            retirementWait({ source: "snapshot", status: "unknown" });
            return skip("bound_prompt_unconfirmed");
          }
          if (owner !== "deferred" && owner !== "exited")
            retirementWait({ source: "owner", status: owner });
          return skip(`retirement_owner:${owner}`);
        }
      }
      const observed = await profileSpan("deliver.runtime_status", () =>
        this.options.runtime.status(runtimeRef).catch(() => undefined),
      );
      if (
        retirementHeld &&
        (!observed?.ok || observed.value.process !== "alive")
      ) {
        const status = observed?.ok
          ? observed.value.process === "exited"
            ? "exited"
            : "unknown"
          : boundedRetirementError(observed?.error.code);
        retirementWait({ source: "snapshot", status });
        return skip(`retirement_snapshot:${status}`); // A generic snapshot is not exit proof.
      }
      observation = observed?.ok
        ? `${observed.value.process}/${observed.value.agent}`
        : (observed?.error.code ?? "unavailable");
      // C-667/C-672: never type a bell into a live terminal whose CLI is
      // gone (the shell of a kept terminal, or a launcher such as the macOS
      // idle owner that outlived the CLI). Keep it pending; maintenance
      // closes the proven terminal and the next pass starts a fresh session
      // (on the latest role version). A continuing turn just reported in.
      if (
        observed?.ok &&
        observed.value.process === "alive" &&
        (observed.value.kept || (!continuing && darwinWorker(state, a))) &&
        (await this.options.runtime
          .observe_agent_exit?.(runtimeRef, {
            project_id: project,
            assignment_id: a.id,
          })
          .then((exited) => exited.ok && exited.value)
          .catch(() => false))
      )
        return skip(observed.value.kept ? "kept_shell" : "agent_exited");
      const systemTurn = guardedTurn?.reason === "system_finished_turn";
      const sessionLoss = observed?.ok
        ? observed.value.process === "exited"
        : observed?.error.code === "runtime_not_found" ||
          observed?.error.code === "runtime_unavailable";
      let previousExitConfirmed = false;
      // Only an existing queued Run can take the between-Runs recovery path.
      // With a checkout, positive exit only accelerates the preservation patrol;
      // it never authorizes this dispatch to skip the backup or launch directly.
      if (
        queued &&
        systemTurn &&
        sessionLoss &&
        a.machine_id === "local" &&
        !retirementHeld &&
        untouchedStallSuccessor(state, a, queued)
      ) {
        // A missing event-snapshot row is not exit proof: check the bound
        // terminal itself, or its local launch receipt when the core is gone.
        const exact = await this.options.runtime
          .observe_retirement?.(runtimeRef, {
            project_id: project,
            assignment_id: a.id,
          })
          .catch(() => undefined);
        previousExitConfirmed = exact?.ok === true && exact.value === "exited";
        if (
          !exact?.ok &&
          exact?.error.code === "runtime_unavailable" &&
          a.machine_id === "local"
        ) {
          const gone = await this.options.runtime
            .confirm_local_exit?.(runtimeRef, {
              project_id: project,
              assignment_id: a.id,
            })
            .catch(() => undefined);
          previousExitConfirmed = gone?.ok === true && gone.value === true;
        }
      }
      if (
        queued &&
        guardedTurn?.reason === "system_finished_turn" &&
        previousExitConfirmed &&
        (a.worktree_path || runtimeRef.worktree_path)
      ) {
        this.waitForTurn(
          project,
          a,
          guardedTurn,
          notes,
          observation,
          queued,
          true,
        );
        return skip("awaiting_workspace_preservation");
      }
      if (retirementHeld || guardedTurn || changedEnvironment) {
        guard ??= observed?.ok ? idleWakeGuard(observed.value) : undefined;
        // C-922: a running Run whose CLI ended its own turn and sits on the
        // bound empty editor, while hc reports no activity, takes the bell now.
        if (!guard && continuing && !retirementHeld && observed?.ok) {
          const binding = await this.continuingPrompt.observe(
            state,
            a,
            continuing,
            runtimeRef,
            observed.value,
            this.clock.now(),
          );
          if (binding) {
            guard = { prompt_binding: binding };
            observation = "bound_idle_prompt";
          }
        }
        // An explicit finish does not waive the idle check for a retirement-held session.
        if (
          !guard &&
          (retirementHeld ||
            changedEnvironment ||
            continuing ||
            reminder ||
            !sessionLoss ||
            (systemTurn && !previousExitConfirmed))
        ) {
          if (guardedTurn)
            this.waitForTurn(
              project,
              a,
              guardedTurn,
              notes,
              observation,
              queued,
            );
          return skip(`wake_guard:${observation}`);
        }
      }
      if (!observed) {
        this.waitForRuntime(project, a);
        return skip("runtime_unavailable");
      }
      if (observed.ok) {
        if (observed.value.process === "unknown") {
          this.waitForRuntime(project, a);
          return skip("process_unknown");
        }
        live = observed.value.process === "alive";
      } else if (
        observed.error.code === "runtime_not_found" ||
        observed.error.code === "runtime_unavailable"
      ) {
        replacement = {
          previous: a.runtime_ref,
          reason: observed.error.code,
          ...(previousExitConfirmed
            ? { previous_exit_confirmed: true as const }
            : {}),
        };
      } else {
        this.waitForRuntime(project, a);
        return skip("runtime_unavailable");
      }
    }
    let snapshot: LaunchSnapshot;
    let replaceProfile = false;
    // P2a-10 A (finding 40): the Harness lists MCP tools once per session, so
    // a session started under an older deploy keeps the old tools/list. Only a
    // recorded fingerprint that differs from this deploy's counts; legacy Runs
    // without one never trigger a replacement.
    const catalog = this.catalog(a, project);
    // C-786: the fingerprint ignores wording. C-797: a session whose tools
    // only lack new optional parameters keeps running; the endpoint still
    // validates every call against this deploy's tools and the token.
    const catalogChanged =
      catalog !== undefined &&
      prior?.tool_catalog !== undefined &&
      prior.tool_catalog !== catalog &&
      !this.catalogCompatible(prior.tool_catalog, catalog);
    // C-786: device resource isolation is its own replacement reason, so a
    // count of deploy-caused replacements never includes it.
    const isolate =
      live &&
      !continuing &&
      !catalogChanged &&
      (this.options.leases?.freshSession(project, a) ||
        // C-721: a Run without some of its work item's resources never
        // shares a session (and its device environment) with one that has them.
        this.admissionKeys(project, a, notes, prior).restricted);
    const replaceCatalog = live && (catalogChanged || isolate);
    try {
      if (reminder) snapshot = reminder;
      else if (continuing) snapshot = continuing;
      else if (
        queued?.recovery_policy &&
        queued.recovery_policy.root_run_id !== queued.id
      ) {
        snapshot = queued;
      } else if (a.employee_id || (live && prior?.launch_profile_ref)) {
        snapshot = await this.options.snapshot(a, project);
        replaceProfile =
          live &&
          snapshot.launch_profile_ref !== undefined &&
          (prior?.launch_profile_ref !== snapshot.launch_profile_ref ||
            prior.model !== snapshot.model ||
            (snapshot.launch_fingerprint !== undefined
              ? prior.launch_fingerprint !== snapshot.launch_fingerprint
              : prior.effort !== snapshot.effort ||
                prior.harness !== snapshot.harness));
        if (replaceProfile) {
          live = false;
          if (a.runtime_ref)
            replacement = {
              previous: a.runtime_ref,
              reason: "launch_profile_changed",
            };
        } else if (live && prior && !replaceCatalog) snapshot = prior;
      } else if (queued) snapshot = queued;
      else if (live && !replaceCatalog) {
        if (!prior) {
          this.reject(project, notes, a, "missing_session_snapshot");
          return;
        }
        snapshot = prior;
      } else snapshot = await this.options.snapshot(a, project);
    } catch (error) {
      if (this.closing) return skip("shutting_down");
      const versionProbe =
        error instanceof HostLaunchError && error.step === "cli version";
      const cause = versionProbe ? error.cause : error;
      // hc returned before executing --version. Do not retry general CLI or
      // adapter errors, even if their diagnostic mentions a queue timeout.
      const versionNotExecuted =
        versionProbe &&
        typeof cause === "object" &&
        cause !== null &&
        "code" in cause &&
        cause.code === "runtime_queue_timeout";
      if (
        !this.reject(
          project,
          notes,
          a,
          "snapshot_unavailable",
          queued?.id,
          versionNotExecuted ||
            (cause instanceof RuntimeTargetError && cause.transient),
        )
      )
        return;
      this.options.onError?.(
        new Error(
          `bell delivery rejected: project=${project} asg=${a.id} reason=snapshot_unavailable message=${redactFailureLine(error instanceof Error ? error.message : String(error))}`,
        ),
      );
      return;
    }
    if (
      !continuing &&
      !reminder &&
      replaceCatalog &&
      !replaceProfile &&
      a.runtime_ref
    ) {
      // Same replacement path as a lost runtime: resume_or_replace force-
      // releases the live terminal and starts a fresh CLI session, so the new
      // session lists the current tools.
      live = false;
      replacement = {
        previous: a.runtime_ref,
        reason: catalogChanged ? "tool_catalog_changed" : "resource_isolation",
      };
    }
    if (changedEnvironment && !live) return skip("session_replacement_pending");
    if (retirementHeld && !live) {
      retirementWait({ source: "replacement", status: "replacement_required" });
      return skip("retirement_replacement_required");
    }
    // A reused session keeps the catalog it listed; a new one lists this deploy's.
    const sessionCatalog = live ? prior?.tool_catalog : catalog;
    // C-247: runtime status and snapshot IO were awaited; shutdown may have begun.
    if (this.closing) return skip("shutting_down");
    // C-788: claim only with this machine's lane free, so the claimed attempt
    // is delivered right away; the claim rechecks everything read above.
    const lane = await lanes?.acquire(a.id, a.machine_id);
    let handedOff = false;
    try {
      return await this.claimAndLaunch(
        project,
        notes,
        a,
        queued,
        continuing,
        target,
        skip,
        (launch) => {
          if (!lane) return false;
          lane.run(launch, after);
          handedOff = true;
          return true;
        },
        {
          snapshot,
          live,
          sessionCatalog,
          guard,
          guardedTurn,
          reminder,
          observation,
          replacement,
          replaceProfile,
          retirementHeld,
          changedEnvironment,
        },
      );
    } finally {
      if (!handedOff) lane?.release();
    }
  }
  private async claimAndLaunch(
    project: ProjectId,
    notes: Notification[],
    a: Assignment,
    queued: Run | undefined,
    continuing: Run | undefined,
    target: InboxTarget,
    skip: (reason: string) => undefined,
    background: (launch: () => Promise<void>) => boolean,
    {
      snapshot,
      live,
      sessionCatalog,
      guard,
      guardedTurn,
      reminder,
      observation,
      replacement,
      replaceProfile,
      retirementHeld,
      changedEnvironment,
    }: ClaimContext,
  ): Promise<boolean | undefined> {
    if (this.closing) return skip("shutting_down");
    const inspection =
      !continuing &&
      (this.options.leases?.configured(project, a.machine_id) ||
        this.options.leases?.adbNeeded(project, a))
        ? await this.options.leases?.inspect(
            project,
            a,
            this.admissionKeys(project, a, notes).keys,
          )
        : undefined;
    if (this.closing) return skip("shutting_down");
    let job: Job | undefined;
    try {
      job = profileSpanSync("deliver.claim", () =>
        this.claim(
          project,
          notes,
          a,
          snapshot,
          live,
          sessionCatalog,
          inspection,
          guardedTurn?.turn.id,
          target,
          skip,
        ),
      );
    } catch (error) {
      if (a.role_id === "independent_reviewer")
        settleTestReviewLimits(this.options.store, project, this.clock);
      if (
        error &&
        !(error instanceof Error) &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string"
      ) {
        this.reject(
          project,
          notes,
          a,
          `dispatch_rejected:${error.code}`,
          queued?.id,
        );
        return;
      }
      throw error;
    }
    if (!job) return;
    const claimed = job;
    const launch = () =>
      this.launch(project, notes, a, queued, continuing, skip, claimed, {
        snapshot,
        live,
        sessionCatalog,
        guard,
        guardedTurn,
        reminder,
        observation,
        replacement,
        replaceProfile,
        retirementHeld,
        changedEnvironment,
      });
    if (background(launch)) return true;
    await launch();
    return undefined;
  }
  private async launch(
    project: ProjectId,
    notes: Notification[],
    a: Assignment,
    queued: Run | undefined,
    continuing: Run | undefined,
    skip: (reason: string) => undefined,
    job: Job,
    {
      snapshot,
      live,
      guard,
      guardedTurn,
      reminder,
      observation,
      replacement,
      replaceProfile,
      retirementHeld,
      changedEnvironment,
    }: ClaimContext,
  ): Promise<void> {
    if (changedEnvironment && !continuing && !reminder)
      job.sessionEnvironment = changedEnvironment;
    const leases = this.options.leases;
    const preflight =
      job.resourceAccess?.target && leases && !continuing
        ? () =>
            leases.canPublish(
              project,
              a,
              job.run,
              () => this.clock.now(),
              job.resourceAccess,
            )
        : undefined;
    let sent = false,
      reason = "delivery_failed",
      failure: DeliveryFailure | undefined,
      stage: DeliveryStage = "delivery_call";
    let unlockWake: (() => Promise<void>) | undefined;
    try {
      const runtimeRef = job.assignment.runtime_ref;
      if (live && runtimeRef) {
        unlockWake = await tryHostOpsLock(
          this.options.store,
          project,
          job.assignment.id,
          "launch",
        );
        if (!unlockWake) throw new RunPreparationDeferred();
        stage = "before_wake";
        const baseline = continuing
          ? undefined
          : await profileSpan("deliver.before_wake", async () =>
              this.options.beforeWake?.({
                project,
                assignment: job.assignment,
              }),
            );
        if (
          !continuing &&
          deferIfTargetWait(this.options.store, job.attempt, this.clock)
        ) {
          return skip("target_wait");
        }
        if (this.withdrawOnClose(job, queued?.queue_reason))
          return skip("shutting_down");
        if (preflight && !(await preflight())) {
          this.options.store.uow.run(() =>
            withdrawBellAttempt(
              this.options.store.database,
              project,
              job.attempt.id,
            ),
          );
          return skip("machine_preflight");
        }
        if (!profileSpanSync("deliver.activate", () => this.activate(job)))
          return skip("activation_changed");
        const scope = () =>
          job.assignment.role_id === "independent_reviewer"
            ? this.options.store.uow.read((tx) =>
                testReviewRunPrompt(
                  loadCommandState(tx, project),
                  job.assignment.id,
                  job.run.id,
                ),
              )
            : undefined;
        const reviewPrompt = scope();
        stage = "wake";
        const result = await profileSpan("deliver.wake", () =>
          this.options.runtime.wake(
            runtimeRef,
            [job.bell, baseline, reviewPrompt].filter(Boolean).join("\n"),
            {
              ...guard,
              ...(runtimeRef.machine_id !== "local"
                ? { session_run: { assignment_id: a.id, run_id: job.run.id } }
                : {}),
              ...(retirementHeld && !guard?.prompt_binding
                ? {
                    retirement_owner: {
                      project_id: project,
                      assignment_id: a.id,
                    },
                  }
                : {}),
              ...(preflight ? { resource_preflight: preflight } : {}),
              before_send: () =>
                !this.withdrawOnClose(job, queued?.queue_reason) &&
                scope() === reviewPrompt &&
                (continuing ||
                  !this.options.leases?.startBlocked(
                    project,
                    a,
                    job.run,
                    this.clock.now(),
                    job.resourceAccess,
                  )) &&
                (job.attempt.review_wake
                  ? crossRepairSendBoundary(
                      this.options.store,
                      job.attempt,
                      job.assignment,
                      this.clock,
                    ) === "send"
                  : this.activate(job)) &&
                (job.run.status !== "queued" ||
                  armBellReceipt(
                    this.options.store,
                    project,
                    job.run.id,
                    runtimeRef,
                    undefined,
                    job.attempt.review_wake,
                  )),
            },
          ),
        );
        if (result.ok && result.value.withdrawn) {
          settleRefusedWake(
            this.options.store,
            job.attempt,
            job.assignment,
            this.clock.now(),
            `${observation} (send withdrawn)`,
            this.dispatchTimeoutMs,
            this.options.standing,
          );
          // The adapter may repeatedly refuse in its send slot even when the earlier probe saw idle.
          if (guardedTurn && (continuing || reminder) && guard)
            this.waitForTurn(
              project,
              a,
              guardedTurn,
              notes,
              `${observation} (send withdrawn)`,
              queued,
            );
          return skip("wake_guard_changed");
        }
        if (result.ok && !result.value.sent && job.attempt.review_wake) {
          const unsent = job.attempt;
          this.options.store.uow.run(() =>
            confirmReviewNotSent(this.options.store.database, unsent),
          );
        }
        sent = result.ok && result.value.sent;
        if (!result.ok) ({ reason, failure } = wakeFailure(result.error));
      } else {
        if (this.withdrawOnClose(job, queued?.queue_reason)) return;
        if (replaceProfile && job.assignment.runtime_ref) {
          const released = await this.options.runtime.release(
            job.assignment.runtime_ref,
            { force: true },
          );
          if (!released.ok)
            throw new Error(
              "Previous launch profile session could not be released",
            );
        }
        await profileSpan("deliver.start_run", () =>
          this.options.startRun({
            project,
            assignment: job.assignment,
            run: job.run,
            bell: job.bell,
            snapshot,
            ...(job.resourceAccess
              ? { resourceAccess: job.resourceAccess }
              : {}),
            ...(preflight ? { resourcePreflight: preflight } : {}),
            ...(this.options.leases
              ? {
                  resourceGate: () =>
                    !this.options.leases?.startBlocked(
                      project,
                      a,
                      job.run,
                      this.clock.now(),
                      job.resourceAccess,
                    ),
                }
              : {}),
            ...(replacement ? { replacement } : {}),
            ...(this.options.leases ? { leases: this.options.leases } : {}),
          }),
        );
        const actual = this.state(project).runs.find(
          (r) => r.id === job?.run.id,
        );
        sent =
          !!actual &&
          ["dispatched", "acked", "running", "completed"].includes(
            actual.status,
          );
        if (
          !sent &&
          actual?.status === "queued" &&
          deferIfTargetWait(this.options.store, job.attempt, this.clock)
        ) {
          return skip("target_wait");
        }
        reason = "startup_did_not_dispatch";
      }
    } catch (error) {
      if (
        !live &&
        error instanceof RunPreflightDeferred &&
        this.deferPreflight(job, queued?.queue_reason)
      )
        return skip("preflight_wait");
      if (error instanceof RetainedWriterRefused) {
        // Definitely unsent: the launch kept the queued Run. Withdraw this
        // attempt with the refusal so lease recovery cannot cancel the Run.
        recordRetainedWriterRefusal(
          this.options.store,
          project,
          job.run.id,
          this.clock,
          job.attempt.id,
        );
        return skip("writer_refused");
      }
      if (error instanceof RunPreparationDeferred) {
        const attempt = job.attempt;
        this.options.store.uow.run(() =>
          withdrawBellAttempt(this.options.store.database, project, attempt.id),
        );
        return skip("preparation_wait");
      }
      // Only pre-delivery waits can withdraw an intent. A failed wake is still
      // ambiguous and must retain its attempt and normal retry semantics.
      if (stage !== "wake" && error instanceof RunTargetDeferred) {
        deferTargetAttempt(this.options.store, job.attempt, this.clock);
        return skip("target_wait");
      }
      if (
        stage !== "wake" &&
        (stage === "before_wake" ||
          (this.state(project).runs.find((r) => r.id === job.run.id)?.status ===
            "queued" &&
            !(error instanceof HostLaunchError))) &&
        deferIfTargetWait(this.options.store, job.attempt, this.clock)
      )
        return;
      if (live && stage !== "wake" && !this.activate(job))
        return skip("claim_changed");
      ({ reason, failure } = deliveryFailure(stage, error));
    } finally {
      await unlockWake?.();
    }
    if (failure)
      this.options.onError?.(
        new Error(
          deliveryFailureLine({
            project,
            assignment: job.assignment.id,
            run: job.run.id,
            reason,
            failure,
          }),
        ),
      );
    this.settle(
      job.attempt,
      sent,
      reason,
      job.bell,
      failure,
      sent &&
        live &&
        retirementHeld &&
        (guard?.prompt_binding || a.idle_retirement?.dispatch_wait)
        ? a
        : undefined,
    );
    if (sent && live && continuing && !retirementHeld && guard?.prompt_binding)
      recordContinuingPromptBell(
        this.options.store,
        job.assignment,
        job.attempt,
        continuing,
        notes,
        this.clock.now(),
      );
  }
  private catalogCompatible(previous: string, current: string): boolean {
    const compatible = this.options.toolCatalogCompatible;
    if (!compatible) return false;
    try {
      return compatible(previous, current);
    } catch (error) {
      // An unreadable difference replaces the session.
      this.options.onError?.(
        new Error(
          `tool catalog comparison failed: message=${redactFailureLine(error instanceof Error ? error.message : String(error))}`,
        ),
      );
      return false;
    }
  }
  private catalog(a: Assignment, project: ProjectId): string | undefined {
    try {
      return this.options.toolCatalog?.(a, project);
    } catch (error) {
      // A fingerprint failure must not block delivery; it only skips the check.
      this.options.onError?.(
        new Error(
          `tool catalog unavailable: project=${project} asg=${a.id} message=${redactFailureLine(error instanceof Error ? error.message : String(error))}`,
        ),
      );
      return undefined;
    }
  }
  /** Catch no-Run stalls independently of the turn guard (e.g. status unavailable before claim).
   * Use the routed candidate's IDs; never scan all inbox history or preempt a successful delivery. */
  private checkStandingInbox({ project, assignment, notes }: Candidate) {
    // C-788: `external` is immutable, so the routed snapshot is enough to
    // leave an external Office alone without opening a write transaction;
    // the transaction below still checks the fresh owner.
    if (
      this.closing ||
      assignment.scope !== "standing" ||
      assignment.external ||
      !notes.length
    )
      return;
    const at = this.clock.now(),
      deadline = Date.parse(at) - this.dispatchTimeoutMs;
    const overdue = notes.filter((n) => Date.parse(n.updated_at) <= deadline);
    if (!overdue.length) return;
    const { store, standing } = this.options;
    store.uow.run((tx) => {
      const state = this.loadState(tx, project);
      const owner = state.assignments.find((a) => a.id === assignment.id);
      if (
        owner?.scope !== "standing" ||
        owner.status !== "active" ||
        owner.external ||
        !sameRef(owner, assignment) ||
        owner.session_ref !== assignment.session_ref ||
        this.busy(state, owner) ||
        runsOf(state.runs, owner.id).some(unfinishedRun) ||
        unfinishedBellAttempts(store.database, project, owner.id).length
      )
        return;
      const turnWaits = systemTurnWaitingNotes(state, owner);
      const pending = this.pendingForOwner(state, owner, overdue).filter(
        (n) =>
          Date.parse(n.updated_at) <= deadline &&
          // This notification has its own deadline and PM recovery path.
          !turnWaits.has(n.id) &&
          !(
            owner.standing_mode === "ops" &&
            newPmNotification(state, n) &&
            pmNotificationState(state, n) === "obsolete"
          ),
      );
      if (pending.length)
        handoffUnread(
          tx,
          store,
          state,
          at,
          {
            assignment: owner,
            card_id: pending[0]?.card_id,
            type: "standing_inbox_stalled",
            reason: "pending_without_run",
          },
          pending.map((n) => n.id),
          pending,
          standing,
        );
    });
  }

  private pendingForOwner(
    state: CommandState,
    owner: Assignment,
    notes: readonly Notification[],
  ) {
    if (!notes.length) return [];
    return this.options.store
      .listNotifications({
        project_id: state.project_id,
        status: "pending",
        ids: notes.map((n) => n.id),
      })
      .filter(
        (n) =>
          this.owner(n, state) === owner.id &&
          !covered(n, state, owner.id) &&
          !notificationBlocked(state, n.event_id, owner.id) &&
          !notificationCardHeld(owner, state.cards, n.card_id),
      );
  }
  private waitForTurn(
    project: ProjectId,
    a: Assignment,
    guarded: {
      turn: Run;
      reason: "continuing_turn" | "system_finished_turn" | "unread_reminder";
    },
    notes: readonly Notification[],
    observation: string,
    queued: Run | undefined,
    observedExit = false,
  ) {
    const { turn, reason } = guarded;
    const continuing = reason === "continuing_turn";
    this.options.store.uow.run((tx) => {
      const fresh = this.loadState(tx, project);
      const owner = fresh.assignments.find((o) => o.id === a.id);
      if (
        !owner ||
        owner.external ||
        owner.status !== "active" ||
        !sameRef(owner, a) ||
        owner.session_ref !== a.session_ref ||
        !hasRunTarget(owner, fresh) ||
        !assignmentDependenciesAllowStart(fresh, owner) ||
        assignmentCardHeld(owner, fresh) ||
        unfinishedBellAttempts(this.options.store.database, project, owner.id)
          .length ||
        this.busy(fresh, owner, continuing ? turn.id : undefined) ||
        (continuing
          ? !wakeIsCurrent(fresh, owner, turn.id) ||
            !fresh.runs.some((r) => r.id === turn.id && r.status === "running")
          : previousInboxTurn(fresh, owner, notes)?.turn.id !== turn.id)
      )
        return;
      const pending = this.pendingForOwner(fresh, owner, notes);
      const currentQueue = queued ? this.queued(fresh, owner) : undefined;
      if (
        notes.length
          ? !pending.length
          : !queued || currentQueue?.id !== queued.id
      )
        return;
      if (
        observedExit &&
        (!currentQueue ||
          currentQueue.id !== queued?.id ||
          !untouchedStallSuccessor(fresh, owner, currentQueue))
      )
        return;
      recordTurnWait(tx, this.options.store, fresh, this.clock.now(), {
        owner,
        turn,
        reason,
        observation,
        ...(observedExit ? { observed_exit: true } : {}),
        notes: pending,
        ...(queued ? { queued_run_id: queued.id } : {}),
        timeoutMs: this.dispatchTimeoutMs,
        standing: this.options.standing,
      });
    });
  }
  private waitForRuntime(project: ProjectId, expected: Assignment) {
    this.options.store.uow.run((tx) => {
      const state = this.loadState(tx, project);
      const a = state.assignments.find((a) => a.id === expected.id);
      if (!a || !sameRef(a, expected)) return;
      const run = this.queued(state, a);
      if (!run || run.queue_reason === "runtime_unavailable") return;
      tx.runs.put(project, { ...run, queue_reason: "runtime_unavailable" });
      if (
        !state.events.some(
          (e) =>
            e.type === "queued_runtime_unavailable" &&
            payloadString(e.payload, "run_id") === run.id,
        )
      )
        dispatchAlert(tx, this.options.store, state, this.clock.now(), {
          assignment: a,
          type: "queued_runtime_unavailable",
          reason: "runtime_status_unknown",
          audience: alertAudience(a, state, this.options.standing),
          mark: true,
          card_id: state.work_items.find((w) => w.id === a.work_item_id)
            ?.card_id,
          run_id: run.id,
        });
    });
  }
  /** C-216: fetch only the requested pending rows instead of decoding the
   * project's whole notification history on every claim. */
  private readyNotes(
    state: CommandState,
    a: Assignment,
    notes: readonly Notification[],
  ) {
    return this.options.store
      .listNotifications({
        project_id: state.project_id,
        status: "pending",
        ids: notes.map((n) => n.id),
      })
      .filter(
        (n) =>
          this.owner(n, state) === a.id &&
          !covered(n, state, a.id) &&
          !notificationBlocked(state, n.event_id, a.id) &&
          !(
            a.standing_mode === "ops" &&
            newPmNotification(state, n) &&
            pmNotificationState(state, n) === "obsolete"
          ),
      );
  }
  /**
   * C-721: the resources the Run addressed by these ready notices would claim:
   * its own queued Run, else the one the first notice would queue. Computed
   * the same way before inspection and inside the claim, so the inspected
   * signature matches unless the notices really changed.
   */
  private runKeys(
    tx: ReadRepositories,
    state: CommandState,
    a: Assignment,
    run: Run | undefined,
    ready: readonly Notification[],
  ) {
    return this.runClaim(tx, state, a, run, ready).keys;
  }
  /** C-736: `runKeys` with the reason recorded on the admitted Run. */
  private runClaim(
    tx: ReadRepositories,
    state: CommandState,
    a: Assignment,
    run: Run | undefined,
    ready: readonly Notification[],
  ) {
    const cause = run ? undefined : inboxCause(state, a, ready);
    const claim = runResourceClaim(
      tx,
      state.project_id,
      a,
      state.events,
      run ?? {
        kind: dispatchRunKind(
          eventById(state.events, cause?.event_id),
          a,
          cause?.kind === "review",
        ),
        ...(cause ? { trigger_event_id: cause.event_id } : {}),
      },
      ready,
      state.timeline,
    );
    const { keys, choices } = this.chooseKeys(
      tx,
      state.project_id,
      a,
      claim.keys,
    );
    return { ...claim, keys, choices };
  }
  /** C-815: `android.any` becomes the emulator or device free right now. */
  private resolveKeys(
    tx: ReadRepositories,
    project: string,
    a: Assignment,
    keys: readonly string[],
  ) {
    return this.chooseKeys(tx, project, a, keys).keys;
  }
  /** C-850: `resolveKeys` with each pick and its reason, for the claimed Run. */
  private chooseKeys(
    tx: ReadRepositories,
    project: string,
    a: Assignment,
    keys: readonly string[],
  ) {
    return chooseResourceAlternatives(
      this.options.store,
      project,
      a,
      keys,
      this.clock.now(),
      () =>
        runCapacitySnapshot(
          this.options.store,
          tx,
          this.options.resourceLimits,
          this.options.projectQuota,
        ),
      this.options.leases,
    );
  }
  /**
   * C-721: before the claim, the keys the addressed Run would claim, computed
   * exactly as inside the claim. `restricted`: this Run or the session's
   * prior Run holds fewer than the work item's resources.
   */
  private admissionKeys(
    project: ProjectId,
    a: Assignment,
    notes: readonly Notification[],
    prior?: Run,
  ) {
    return this.options.store.uow.read((tx) => {
      const state = this.loadState(tx, project);
      const ready = this.readyNotes(state, a, notes);
      const cause = inboxCause(state, a, ready);
      const keys = this.runKeys(
        tx,
        state,
        a,
        this.queued(state, a) ??
          state.runs.find(
            (r) =>
              r.assignment_id === a.id &&
              (r.id === cause?.run_id ||
                r.trigger_event_id === cause?.event_id),
          ),
        ready,
      );
      return {
        keys,
        restricted: [{ resource_keys: keys }, prior].some(
          (r) => unclaimedResourceKeys(tx, project, a, r).length > 0,
        ),
      };
    });
  }
  /** C-721: an earlier waiter is judged by what its own Run would claim. */
  private waiterKeys(tx: ReadRepositories) {
    const pending = new Map<string, readonly Notification[]>();
    const full = (entry: QueuedRun, owner: Assignment) =>
      this.resolveKeys(
        tx,
        entry.project_id,
        owner,
        assignmentResourceKeys(tx, entry.project_id, owner),
      );
    return (entry: QueuedRun, owner: Assignment) => {
      const state = this.loadState(tx, entry.project_id);
      const run = state.runs.find((r) => r.id === entry.run_id);
      if (!run) return full(entry, owner);
      // Only a light trigger can lighten the Run; skip the notice read otherwise.
      if (
        runResourceKeys(
          tx,
          entry.project_id,
          owner,
          state.events,
          run,
          [],
          state.timeline,
        ).length
      )
        return full(entry, owner);
      let notes = pending.get(entry.project_id);
      if (!notes) {
        notes = this.options.store.listNotifications({
          project_id: entry.project_id,
          status: "pending",
        });
        pending.set(entry.project_id, notes);
      }
      return this.runKeys(
        tx,
        state,
        owner,
        run,
        this.readyNotes(
          state,
          owner,
          notes.filter((n) => this.owner(n, state) === owner.id),
        ),
      );
    };
  }
  /**
   * C-826: could this queued Run start right now on its own machine, and on
   * which other registered machines, under the same admission as a claim
   * (resolved resource keys, machine leases and reservations, project quota,
   * resource slots, earlier waiters, Run limit)?
   */
  private queueFit(
    tx: ReadRepositories,
    state: CommandState,
    a: Assignment,
    run: Run,
  ) {
    const project = state.project_id;
    const at = this.clock.now();
    const notes = this.readyNotes(
      state,
      a,
      this.options.store.listNotifications({
        project_id: project,
        status: "pending",
        assignment_id: a.id,
      }),
    );
    const keysOn = (owner: Assignment) =>
      this.runKeys(tx, state, owner, run, notes);
    const admits = (machine: string) => {
      const owner = { ...a, machine_id: machine };
      const keys = keysOn(owner);
      return (
        !this.options.leases?.blocked(project, machine, keys, at) &&
        !!this.availableResources(tx, state, owner, run, keys)
      );
    };
    return {
      here: admits(a.machine_id),
      elsewhere: tx.machines
        .list(project)
        .map((m) => m.id)
        .filter((m) => m !== a.machine_id && admits(m)),
      block: runCapacitySnapshot(
        this.options.store,
        tx,
        this.options.resourceLimits,
        this.options.projectQuota,
      ).capacityBlock(project, a, keysOn(a)),
    };
  }
  private availableResources(
    tx: ReadRepositories,
    state: CommandState,
    a: Assignment,
    run: Run,
    keys: readonly string[],
    why?: { reason?: string },
  ) {
    const project = state.project_id;
    const capacity = runCapacitySnapshot(
      this.options.store,
      tx,
      this.options.resourceLimits,
      this.options.projectQuota,
    );
    const slots = capacity.resourcesForMachine(a.machine_id);
    if (!capacity.withinProjectQuota(project, a, keys)) return undefined;
    const trigger = eventById(state.events, run.trigger_event_id);
    const order = {
      ...dispatchTier(state, a, run, trigger),
      priority: cardPriority(state, a),
      ...cardDependencyDispatchOrder(state, a),
      project_id: project,
      assignment_id: a.id,
      created_at: trigger?.created_at ?? a.created_at,
      trigger_event_id: run.trigger_event_id,
      // C-1029: woken after giving up a resource, it queues behind earlier waiters.
      ...resourceYield(trigger),
    };
    const runnable = capacityWaiterRunnable(
      capacity,
      this.options.leases,
      this.clock.now(),
      tx,
    );
    const targeted = (p: string, owner: Assignment) =>
      hasRunTarget(owner, {
        work_items: tx.work_items.list(p),
        deliveries: tx.deliveries.list(p),
      });
    const earlier = earlierCapacityWaiter(
      tx,
      capacity.queue,
      order,
      a.machine_id,
      slots,
      this.clock.now(),
      {
        eligible: (p, owner, ownerKeys) =>
          // C-825: the same judgement as the host launch.
          runnable(p, owner, ownerKeys) && targeted(p, owner),
        preferredProject: this.options.leases?.config.preferred(a.machine_id),
        keysFor: this.waiterKeys(tx),
        // C-943: an earlier Run still assembling several resources keeps them.
        holds: assemblyHold({
          store: this.options.store,
          tx,
          machine: a.machine_id,
          project: project,
          keys,
          resources: slots,
          leases: this.options.leases,
          now: this.clock.now(),
          holdMs:
            this.options.leases?.config.queuedAssemblyHoldMs ??
            DEFAULT_QUEUED_ASSEMBLY_HOLD_MS,
          scarce:
            this.options.leases?.config.scarceResources ??
            DEFAULT_SCARCE_RESOURCES,
          admissible: (p, owner, ownerKeys) =>
            capacity.withinProjectQuota(p, owner, ownerKeys) &&
            targeted(p, owner),
        }),
      },
    );
    if (
      why &&
      earlier?.hold &&
      !isRunCapacityExempt(a) &&
      remainingResourceRatio(keys, slots) > 0
    )
      why.reason = assemblyHoldReason(
        earlier.entry.run_id,
        earlier.entry.project_id === project,
      );
    if (
      remainingResourceRatio(keys, slots) <= 0 ||
      (!isRunCapacityExempt(a) && earlier) ||
      !canDispatchRun(
        effectiveRunLimit(
          this.options.store,
          a.machine_id,
          this.options.runLimit,
          this.options.runLimitMaximum,
        ),
        capacity.occupied.get(a.machine_id) ?? 0,
        isRunCapacityExempt(a),
      )
    )
      return undefined;
    return [...keys];
  }
  private claim(
    project: ProjectId,
    notes: readonly Notification[],
    expected: Assignment,
    snapshot: LaunchSnapshot,
    live: boolean,
    catalog: string | undefined,
    inspection: ResourceAdmission | undefined,
    guardedTurn: RunId | undefined,
    expectedTarget: InboxTarget,
    skip: (reason: string) => undefined,
  ): Job | undefined {
    const { store } = this.options;
    return store.uow.run((tx) => {
      let state = this.loadState(tx, project);
      const a = state.assignments.find((a) => a.id === expected.id);
      if (
        a?.status !== "active" ||
        a.external ||
        !sameRef(a, expected) ||
        retirementOwnsSession(a) !== retirementOwnsSession(expected) ||
        a.snapshot_retry?.ready_at !== expected.snapshot_retry?.ready_at
      )
        return skip("assignment_changed");
      const continuing =
        expectedTarget.mode === "continue" ? expectedTarget.run : undefined;
      if (
        continuing &&
        (a.session_ref !== expected.session_ref ||
          a.last_mcp_activity_at !== expected.last_mcp_activity_at ||
          !wakeIsCurrent(state, expected, continuing.id) ||
          !state.runs.some(
            (r) => r.id === continuing.id && r.status === "running",
          ))
      )
        return skip("continuation_changed");
      const waiting = continuing ? undefined : this.queued(state, a);
      if (
        !assignmentDependenciesAllowStart(state, a) ||
        assignmentCardHeld(a, state, waiting?.trigger_event_id) ||
        (a.scope === "standing" &&
          notes.some((n) => notificationCardHeld(a, state.cards, n.card_id)))
      )
        return skip("dependency_or_hold");
      // A delivery may have been superseded while runtime/snapshot IO was in flight.
      // Keep notifications pending without allocating a Run or a bell attempt.
      if (!hasRunTarget(a, state)) {
        if (waiting)
          persistEffect(
            tx,
            project,
            unwrap(
              refreshRunTargetWait(
                state,
                { kind: "system", project_id: project },
                { run_id: waiting.id },
                { ids: tx.ids, clock: this.clock },
              ),
            ),
          );
        return skip("target_changed");
      }
      if (
        a.scope === "standing" &&
        a.role_id === "pm" &&
        a.standing_mode === "ops"
      ) {
        const fresh = new CandidateIndex(this.options.standing)
          .candidates(project, {
            changes: () => undefined,
            state: () => state,
            notifications: () =>
              store.listNotifications({
                project_id: project,
                status: "pending",
              }),
            claimed: () =>
              new Set(
                unfinishedBellAttempts(store.database, project).flatMap(
                  (attempt) => attempt.notification_ids,
                ),
              ),
          })
          .filter((c) => c.assignment.id === a.id);
        if (
          fresh.some((c) => c.notes.some((n) => newPmNotification(state, n)))
        ) {
          fresh.sort((left, right) =>
            compareDispatchOrder(left.order, right.order),
          );
          const first = orderPmCandidates(fresh, () => state)[0];
          if (
            first &&
            (first.notes.length !== notes.length ||
              first.notes.some((n) => !notes.some((old) => old.id === n.id)))
          )
            return skip("pm_priority");
        }
      }
      const requested = new Set(notes.map((n) => n.id));
      const ready = this.readyNotes(state, a, notes);
      {
        const target = inboxTarget(state, a, ready);
        if ("reason" in target) return skip(target.reason);
        if (!sameInboxTarget(expectedTarget, target))
          return skip("inbox_target_changed");
      }
      const previous = continuing
        ? undefined
        : previousInboxTurn(state, a, ready);
      if (!continuing && previous?.turn.id !== guardedTurn)
        return skip("guarded_turn_changed");
      if (
        (!ready.length &&
          waiting?.queue_reason === undefined &&
          !waiting?.dispatch_target_wait &&
          !waiting?.preparation_retry) ||
        (!ready.length &&
          waiting &&
          notificationBlocked(state, waiting.trigger_event_id, a.id)) ||
        (continuing && !ready.length) ||
        this.busy(state, a, continuing?.id)
      )
        return skip("notification_not_ready");
      if (
        unfinishedBellAttempts(store.database, project).some(
          (r) =>
            r.assignment_id === a.id ||
            r.notification_ids.some((id) => requested.has(id)),
        )
      )
        return skip("bell_claimed");
      const cause = inboxCause(state, a, ready);
      if (!cause && !waiting) return skip("no_pending_work");
      let run =
        continuing ??
        (previous?.reason === "unread_reminder" ? previous.turn : undefined) ??
        waiting ??
        state.runs.find(
          (r) =>
            r.assignment_id === a.id &&
            (r.id === cause?.run_id || r.trigger_event_id === cause?.event_id),
        );
      const at = this.clock.now(),
        ports = { clock: { now: () => at }, ids: tx.ids },
        actor = { kind: "system" as const, project_id: project };
      if (!run && cause) {
        const event = eventById(state.events, cause.event_id);
        // §6.4: merge conflicts and returned merges wake the coder for a fix Run.
        // The router marks this as run_kind=fix; the trigger event is
        // the only place it survives, because notifications store no run kind.
        const kind = dispatchRunKind(event, a, cause.kind === "review");
        const effect = unwrap(
          queueRun(
            state,
            actor,
            {
              assignment_id: a.id,
              trigger_event_id: cause.event_id,
              kind,
              model: snapshot.model,
              agent_cli_version: snapshot.agent_cli_version,
              ...(snapshot.launch_profile_ref
                ? { launch_profile_ref: snapshot.launch_profile_ref }
                : {}),
              ...launchSettings(snapshot),
            },
            ports,
          ),
        );
        persistEffect(tx, project, effect);
        run = effect.data;
        state = this.loadState(tx, project);
      }
      if (!run) return skip("run_missing");
      if (preparationRetryWaiting(run, this.clock.now()))
        return skip("preparation_backoff");
      if (unreadableCommentTrigger(state, run))
        return skip("unreadable_trigger");
      if (run.status === "queued") {
        const profile =
          snapshot.launch_profile_ref ??
          run.launch_profile_ref ??
          (a.employee_id &&
            tx.employees.get(a.employee_id)?.launch_profile_ref) ??
          getRoleVersion(tx, project, a.role_id, a.role_version)
            ?.launch_profile_ref;
        const probe = providerAdmission(state, profile, at, (r) =>
          unfinishedBellAttempts(store.database, project, r.assignment_id).some(
            (b) => b.run_id === r.id,
          ),
        );
        if (probe === "wait") {
          if (run.queue_reason !== "provider_unavailable")
            tx.runs.put(project, {
              ...run,
              queue_reason: "provider_unavailable",
            });
          return skip("provider_unavailable");
        }
        const leases = this.options.leases;
        const claim = this.runClaim(tx, state, a, run, ready);
        const keysNeeded = claim.keys;
        const blocked = leases?.blocked(
          project,
          a.machine_id,
          keysNeeded,
          at,
          inspection,
        );
        const why: { reason?: string } = {};
        const keys = blocked
          ? undefined
          : this.availableResources(tx, state, a, run, keysNeeded, why);
        if (!keys) {
          // C-943: whether this Run may keep resources for itself meanwhile.
          noteAdmissionBlock(
            store,
            project,
            run.id,
            !!blocked &&
              !!leases?.persistentBlock(
                project,
                a.machine_id,
                keysNeeded,
                at,
                inspection,
              ),
          );
          if (
            leases &&
            (blocked ||
              why.reason ||
              leases.configured(project, a.machine_id) ||
              leases
                .waitReason(project, run.id)
                ?.startsWith(ASSEMBLY_HOLD_REASON_PREFIX))
          )
            leases.wait(
              tx,
              project,
              a,
              run,
              blocked ?? why.reason ?? CAPACITY_WAIT_REASON,
              at,
              !!blocked,
            );
          if (run.queue_reason !== "concurrency_limit")
            tx.runs.put(project, { ...run, queue_reason: "concurrency_limit" });
          return skip(blocked ? "machine_admission" : "concurrency_limit");
        }
        // C-943: a hold reason must not outlive the wait when no acquire clears it.
        if (
          leases
            ?.waitReason(project, run.id)
            ?.startsWith(ASSEMBLY_HOLD_REASON_PREFIX)
        )
          leases.clearWait(project, run.id);
        // A pending launch is reserved by its BellAttempt until dispatchRun
        // commits. It must no longer appear as a capacity wait in read views.
        const cleared = {
          ...run,
          resource_keys: keys,
          ...(claim.reason ? { resource_reason: claim.reason } : {}),
          ...(claim.choices.length ? { resource_choices: claim.choices } : {}),
          ...(probe ? { provider_probe: probe } : {}),
        };
        delete cleared.queue_reason;
        if (!claim.reason) delete cleared.resource_reason;
        if (!claim.choices.length) delete cleared.resource_choices;
        run = cleared;
        tx.runs.put(project, run);
        state = this.loadState(tx, project);
      }
      if (run.status === "queued" && snapshot.launch_profile_ref) {
        const { harness: _harness, effort: _effort, ...rest } = run;
        run = {
          ...rest,
          ...launchSettings(snapshot),
          ...(snapshot.launch_fingerprint
            ? { launch_fingerprint: snapshot.launch_fingerprint }
            : {}),
          model: snapshot.model,
          agent_cli_version: snapshot.agent_cli_version,
          launch_profile_ref: snapshot.launch_profile_ref,
        };
        tx.runs.put(project, run);
        state = this.loadState(tx, project);
      }
      if (
        run.status === "queued" &&
        catalog !== undefined &&
        run.tool_catalog !== catalog
      ) {
        run = { ...run, tool_catalog: catalog };
        tx.runs.put(project, run);
        state = this.loadState(tx, project);
      }
      if (!live && run.status !== "queued")
        throw { code: "finished_run_needs_attention" };
      // §6.2: the bell names the Run, because the Agent needs it for
      // finish_run and heartbeat even when the host started the session.
      const workItemCard = state.work_items.find(
        (w) => w.id === a.work_item_id,
      )?.card_id;
      // A capacity retry can outlive the notification. Use the queued Run's
      // stream for that bell and its receipt, not the standing recipient's scope.
      const bellCard = cause
        ? cause.card_id
        : (workItemCard ?? assignmentCardId(a, state, run.trigger_event_id));
      const stream = bellCard
        ? `card=${bellCard}${a.scope === "work_item" ? ` wi=${a.work_item_id}` : ""}`
        : `project=${project}`;
      const bell = !ready.length
        ? `[bell] ${stream} asg=${a.id} run=${run.id} kind=${run.kind}\n→ 请调用 whoami、get_card、get_updates 继续已排队工作`
        : notificationBell(project, a.id, run.id, ready);
      // Set the budget on the durable intent *before* publication copies it.
      // Live wakes (including retries), local starts and no-checkout roles keep the bell lease.
      const worktree =
        !live &&
        a.machine_id !== "local" &&
        workItemCard &&
        state.cards.find((c) => c.id === workItemCard)?.repo &&
        getRoleVersion(tx, project, a.role_id, a.role_version)?.worktree;
      const leaseMs =
        worktree === "write" || worktree === "readonly"
          ? Math.max(this.leaseMs, WORKTREE_LAUNCH_LEASE_MS)
          : this.leaseMs;
      const intent = {
        id: randomUUID(),
        project_id: project,
        assignment_id: a.id,
        run_id: run.id,
        notification_ids: ready.map((n) => n.id),
        started_at: at,
        lease_until: new Date(Date.parse(at) + leaseMs).toISOString(),
      };
      const access =
        run.status === "queued" && inspection
          ? this.options.leases?.acquire(
              tx,
              project,
              a,
              run,
              run.resource_keys ?? [],
              inspection,
              at,
            )
          : undefined;
      let attempt = ready.length
        ? beginBellAttempt(store.database, intent)
        : beginLaunchAttempt(store.database, intent);
      if (run.status === "queued" && run.bell_delivery?.run_id !== run.id) {
        run = {
          ...run,
          bell_delivery: {
            run_id: run.id,
            ...(bellCard ? { card_id: bellCard } : {}),
          },
        };
        tx.runs.put(project, run);
        state = this.loadState(tx, project);
      }
      // Keep producer/standing dispatch timing unchanged. Only verification
      // needs to remain queued until asynchronous target preparation finishes.
      if (
        live &&
        run.status === "queued" &&
        !this.options.leases?.configured(project, a.machine_id) &&
        state.work_items.find((w) => w.id === a.work_item_id)?.kind !== "verify"
      ) {
        const effect = unwrap(
          dispatchRun(state, actor, { run_id: run.id }, ports),
        );
        persistEffect(tx, project, effect);
        attempt = bindRepairAttempt(store, state, effect.data, attempt);
      } else if (live) attempt = bindRepairAttempt(store, state, run, attempt);

      // C-721: every bell of a Run admitted without some resources says so.
      const unclaimed = unclaimedResourceKeys(tx, project, a, run);
      const followup = decisionFollowupPrompt(
        state,
        [...new Set([run.trigger_event_id, ...ready.map((n) => n.event_id)])],
        a.id,
      );
      return {
        ...(access ? { resourceAccess: access } : {}),
        attempt,
        run,
        assignment: a,
        bell: [
          bell,
          followup,
          unclaimedResourcesRule(unclaimed, run.resource_reason),
        ]
          .filter(Boolean)
          .join("\n"),
      };
    });
  }
  /**
   * C-247: during shutdown, give back a claimed delivery that has not crossed
   * dispatch. Nothing was sent, so the reservation is withdrawn and the Run
   * stays queued with its notifications pending. A Run the claim already
   * dispatched (an idle producer session) is completed by the wake instead,
   * so no Run is left dispatched without a delivery attempt. A wait marker the
   * claim cleared is restored, because a Run without notifications is only
   * picked up again through it.
   */
  private withdrawOnClose(
    job: Job,
    waited: Run["queue_reason"] | undefined,
  ): boolean {
    if (!this.closing) return false;
    const { store } = this.options;
    const project = job.attempt.project_id;
    return store.uow.run((tx) => {
      const run = tx.runs.get(project, job.run.id);
      if (
        run?.status !== "queued" ||
        !withdrawBellAttempt(store.database, project, job.attempt.id)
      )
        return false;
      if (waited && run.queue_reason === undefined)
        tx.runs.put(project, { ...run, queue_reason: waited });
      return true;
    });
  }
  /** C-247: the startup check; see `startup`. */
  private async startupCheck() {
    const { store } = this.options;
    if (!this.startup) {
      this.startup = new Map();
      for (const { id: project } of store.listProjects()) {
        const ids = store.uow
          .read((tx) => tx.runs.list(project))
          .filter((r) => startupCandidate(r))
          .map((r) => r.id);
        if (ids.length) this.startup.set(project, new Set(ids));
      }
    }
    const until = performance.now() + 250;
    let count = 0;
    for (const [project, ids] of [...this.startup]) {
      // Rotate projects and retryable IDs so an unreachable terminal cannot starve another.
      this.startup.delete(project);
      this.startup.set(project, ids);
      for (const id of [...ids]) {
        if (this.closing) return;
        const result = await this.checkStartupRun(project, id);
        ids.delete(id);
        if (result === "retry") ids.add(id);
        if (++count >= 16 || performance.now() >= until) return;
      }
      if (!ids.size) this.startup.delete(project);
    }
  }
  private async checkStartupRun(
    project: ProjectId,
    id: RunId,
  ): Promise<"recovered" | "left" | "retry"> {
    const { store, runtime } = this.options;
    const state = this.state(project);
    const run = state.runs.find((r) => r.id === id);
    const a = state.assignments.find((a) => a.id === run?.assignment_id);
    // Started, finished, fenced or escalated meanwhile: its owner handles it.
    if (
      !run ||
      !startupCandidate(run) ||
      a?.status !== "active" ||
      a.external ||
      !a.runtime_ref ||
      hostOpsPending(state.events, a.id) ||
      state.events.some(
        (e) =>
          e.type === "run_dispatch_stalled" &&
          payloadString(e.payload, "run_id") === run.id,
      )
    )
      return "left";
    // An in-flight delivery decides first; its lease expiry is settled by routing.
    if (
      unfinishedBellAttempts(store.database, project).some(
        (t) => t.assignment_id === a.id,
      )
    )
      return "retry";
    const observed = await runtime.status(a.runtime_ref).catch(() => undefined);
    if (
      observed?.ok
        ? observed.value.process === "exited"
        : observed?.error.code === "runtime_not_found"
    ) {
      const stopped = await dispatchRecovery(
        {
          ...this.options,
          store,
          runtime,
          clock: this.clock,
          loadState: (tx, p) => this.loadState(tx, p),
        },
        project,
        {
          timeoutMs: this.dispatchTimeoutMs,
          maxRetries: this.maxRetries,
          leaseMs: this.leaseMs,
        },
      ).stopRun(run.id, "server_restart");
      // C-247: the stop re-observes before fencing and never force-closes; a
      // terminal seen again (still starting) withdraws the fence, and the next
      // tick decides with a fresh observation.
      return stopped === "not_exited" ? "retry" : "recovered";
    }
    // A live terminal may still be starting: the dispatch timeout stays in
    // charge. Unknown or unreachable status is asked again next tick.
    return observed?.ok && observed.value.process === "alive"
      ? "left"
      : "retry";
  }
  /** The lease reserves a queued Run during preparation; dispatch immediately before wake. */
  private activate(job: Job): boolean {
    const { store } = this.options;
    const project = job.attempt.project_id;
    return store.uow.run((tx) => {
      if (
        !unfinishedBellAttempts(store.database, project).some(
          (a) => a.id === job.attempt.id,
        )
      )
        return false;
      let state = loadCommandState(tx, project);
      if (
        job.assignment.role_id === "independent_reviewer" &&
        state.deliveries.some((v) => v.test_review)
      ) {
        const limits = unwrap(
          refreshTestReviewLimits(
            state,
            { kind: "system", project_id: project },
            { clock: this.clock, ids: tx.ids },
          ),
        );
        persistEffect(tx, project, limits);
        state = loadCommandState(tx, project);
      }
      const run = state.runs.find((r) => r.id === job.run.id);
      const owner = state.assignments.find((a) => a.id === job.assignment.id);
      if (
        owner &&
        run &&
        reviewRunWakeDisposition(state, owner, run) === "paused"
      ) {
        deferTargetInTransaction(store, tx, state, job.attempt, this.clock);
        return false;
      }
      // The producer was dispatched before asynchronous lock/preparation IO.
      // Recheck its authority immediately before sending: a human stop or a
      // replaced/finished session must not receive this stale bell.
      if (
        !run ||
        !owner ||
        !wakeIsCurrent(state, job.assignment, job.run.id) ||
        !this.wakeStatusCurrent(state, job, owner, run)
      ) {
        withdrawBellAttempt(store.database, project, job.attempt.id);
        return false;
      }
      if (
        (run.status === "queued" &&
          assignmentCardHeld(owner, state, run.trigger_event_id)) ||
        !hasRunTarget(owner, state)
      ) {
        if (withdrawBellAttempt(store.database, project, job.attempt.id))
          persistEffect(
            tx,
            project,
            unwrap(
              refreshRunTargetWait(
                state,
                { kind: "system", project_id: project },
                { run_id: run.id, withdrawn_attempt_id: job.attempt.id },
                { ids: tx.ids, clock: this.clock },
              ),
            ),
          );
        return false;
      }
      const denied =
        job.run.status !== "running" &&
        this.options.leases?.startBlocked(
          project,
          owner,
          run,
          this.clock.now(),
          job.resourceAccess,
          tx,
        );
      if (denied) {
        this.options.leases?.wait(
          tx,
          project,
          owner,
          run,
          denied,
          this.clock.now(),
        );
        withdrawBellAttempt(store.database, project, job.attempt.id);
        if (run.status === "queued")
          tx.runs.put(project, { ...run, queue_reason: "concurrency_limit" });
        return false;
      }
      if (run?.status === "queued")
        persistEffect(
          tx,
          project,
          unwrap(
            dispatchRun(
              state,
              { kind: "system", project_id: project },
              { run_id: run.id },
              { ids: tx.ids, clock: this.clock },
            ),
          ),
        );
      if (job.sessionEnvironment) {
        recordSessionEnvironment(
          tx,
          project,
          owner,
          run.id,
          job.sessionEnvironment,
          this.clock.now(),
        );
      }
      return true;
    });
  }
  private wakeStatusCurrent(
    state: CommandState,
    job: Job,
    owner: Assignment,
    run: Run,
  ) {
    if (job.run.status !== "running" && job.run.status !== "completed")
      return ["queued", "dispatched"].includes(run.status);
    // An unread reminder is bound to the old Run: recheck its cursor and owner
    // at the send slot just as for a continuation, including if a new Run started.
    if (
      this.closing ||
      run.status !== job.run.status ||
      run.heartbeat_at !== job.run.heartbeat_at ||
      owner.last_mcp_activity_at !== job.assignment.last_mcp_activity_at ||
      this.busy(state, owner, run.id) ||
      !assignmentDependenciesAllowStart(state, owner) ||
      assignmentCardHeld(owner, state, run.trigger_event_id)
    )
      return false;
    const notes = this.options.store.listNotifications({
      project_id: state.project_id,
      ids: job.attempt.notification_ids,
    });
    return (
      notes.length === job.attempt.notification_ids.length &&
      notes.every(
        (n) =>
          n.status === "pending" &&
          !covered(n, state, owner.id) &&
          !notificationBlocked(state, n.event_id, owner.id) &&
          !notificationCardHeld(owner, state.cards, n.card_id),
      )
    );
  }
  private settle(
    attempt: BellAttempt,
    sent: boolean,
    reason: string,
    bell?: string,
    failure?: DeliveryFailure,
    resumedRetirement?: Assignment,
  ) {
    const { store } = this.options,
      { project_id: project, continuation } = attempt;
    store.uow.run((tx) => {
      const at = this.clock.now();
      // A FIFO/slot timeout is proven pre-send. Keep the notification's failed
      // attempt and backoff without recording an ambiguous external send.
      const recorded =
        !sent && continuation && failure?.category === "runtime_queue_timeout"
          ? withdrawBellAttempt(store.database, project, attempt.id)
          : finishBellAttempt(
              store.database,
              project,
              attempt.id,
              sent ? "sent" : "failed",
              at,
            );
      if (!recorded) return;
      const owner = tx.assignments.get(project, attempt.assignment_id);
      if (owner?.snapshot_retry) {
        const { snapshot_retry: _retry, ...cleared } = owner;
        tx.assignments.put(project, cleared);
      }
      let state = this.loadState(tx, project);
      if (resumedRetirement) {
        if (
          resumedRetirement.idle_retirement?.evidence?.reason ===
          "kept_terminal"
        )
          dispatchAlert(tx, store, state, at, {
            assignment: resumedRetirement,
            run_id: attempt.run_id,
            card_id: state.work_items.find(
              (w) => w.id === resumedRetirement.work_item_id,
            )?.card_id,
            type: "retained_session_bell_sent",
            reason: "已核对原会话并直接投递",
            notification_ids: attempt.notification_ids,
            audience: "activity_log",
          });
        persistEffect(
          tx,
          project,
          unwrap(
            trackRetirementDispatch(
              state,
              { kind: "system", project_id: project },
              resumedRetirement,
              attempt.run_id,
              "woken",
              { ids: tx.ids, clock: this.clock },
            ),
          ),
        );
        state = this.loadState(tx, project);
      }
      // A queued Run has never crossed dispatch/sentinel. Fence it atomically
      // with lease recovery so a late provision cannot dispatch after its slot
      // has been handed to another Run. Dispatched/unknown work stays uncertain.
      if (
        !sent &&
        state.runs.find((r) => r.id === attempt.run_id)?.status === "queued"
      ) {
        persistEffect(
          tx,
          project,
          unwrap(
            abortDispatch(
              state,
              { kind: "system", project_id: project },
              { run_id: attempt.run_id, reason },
              { ids: tx.ids, clock: this.clock },
            ),
          ),
        );
        state = this.loadState(tx, project);
      }
      const run = state.runs.find((r) => r.id === attempt.run_id);
      const notes = store.listNotifications({
        project_id: project,
        ids: attempt.notification_ids,
      });
      // Only a positively settled first send arms replay. A lost transport ACK,
      // shared-review withdrawal or legacy row stays with the existing recovery policy.
      if (
        sent &&
        !continuation &&
        run?.bell_delivery &&
        run.bell_delivery.run_id === run.id &&
        !run.bell_delivery.sent_at &&
        run.bell_delivery.runtime_ref
      ) {
        tx.runs.put(project, {
          ...run,
          bell_delivery: { ...run.bell_delivery, sent_at: at },
        });
      }
      let failed = !sent && notes.length === 0;
      for (const n of notes) {
        if (!["pending", "belled", "delivery_failed"].includes(n.status))
          continue;
        const acked = covered(n, state, attempt.assignment_id);
        const failedContinuation = !sent && !acked && continuation === true;
        moveNotification(store.database, {
          project_id: project,
          id: n.id,
          event: acked ? "ack" : sent ? "bell" : "deliver_failed",
          at,
          unbind_continuation: failedContinuation,
          patch: {
            ...(failedContinuation ? {} : { run_id: attempt.run_id }),
            attempts: n.attempts + 1,
            ...(bell ? { bell } : {}),
            // C-680: a project-stream bell is retried like a card one; the
            // project cursor tells whether it was read.
            ...(failedContinuation || sent
              ? {
                  next_attempt_at: new Date(
                    Date.parse(at) + this.retryDelay(n.attempts + 1),
                  ).toISOString(),
                }
              : {}),
          },
        });
        failed ||= !sent && !acked;
      }
      if (
        !sent &&
        failAutomaticContextRun(
          store,
          project,
          attempt.run_id,
          reason,
          this.clock,
          tx,
        )
      )
        return;
      // C-56: a dispatched Run is retried with backoff and recovered by
      // dispatch-retry; only escalate failures nobody else will handle.
      const recovering =
        continuation ||
        eventsOfTypes(state.events, [
          "run_preparation_recovered",
          "run_preparation_stalled",
        ]).some((e) => payloadString(e.payload, "run_id") === attempt.run_id) ||
        run?.status === "dispatched" ||
        run?.status === "running" ||
        (run !== undefined && dispatchRecoveryFailed(state, run));
      // A lost acknowledgement (including a crashed sender) cannot certify a
      // failed physical send. Keep attempt-specific evidence for shared review.
      const unconfirmed =
        !attempt.review_wake &&
        !sent &&
        run?.kind === "rework" &&
        (reason === "interrupted_delivery" ||
          (reason === "wake_failed" &&
            failure?.category !== "runtime_queue_timeout"));
      if (failed && !recovering)
        this.escalate(
          tx,
          project,
          notes,
          attempt.assignment_id,
          reason,
          failure,
        );
      else if (((failed && failure) || unconfirmed) && run) {
        // C-68: keep the real cause on the card without alerting anyone.
        const a = state.assignments.find((x) => x.id === attempt.assignment_id);
        if (a)
          deliveryAttemptFailed(tx, state, at, {
            assignment: a,
            run_id: run.id,
            reason,
            error: failure ?? {
              category: "interrupted_delivery",
              message: "Delivery outcome unknown",
            },
            ...(unconfirmed ? { unconfirmed_attempt_id: attempt.id } : {}),
            notification_ids: attempt.notification_ids,
            card_id:
              notes[0]?.card_id ??
              state.work_items.find((w) => w.id === a.work_item_id)?.card_id,
          });
      }
    });
  }
  private schedulePreflightRetry(
    tx: StoreTransactionContext,
    project: ProjectId,
    owner: Assignment,
  ) {
    const failures = (owner.snapshot_retry?.failures ?? 0) + 1;
    if (failures > this.maxRetries) return false;
    const ready_at = new Date(
      Date.parse(this.clock.now()) +
        this.deliveryRetryBaseMs * 2 ** (failures - 1),
    ).toISOString();
    tx.assignments.put(project, {
      ...owner,
      snapshot_retry: { failures, ready_at },
    });
    return true;
  }
  /** Only an explicitly proven pre-send failure may give back a launch reservation. */
  private deferPreflight(job: Job, previous: Run["queue_reason"]) {
    const { store } = this.options,
      { project_id: project } = job.attempt;
    return store.uow.run((tx) => {
      const run = tx.runs.get(project, job.run.id),
        owner = tx.assignments.get(project, job.assignment.id);
      if (
        run?.status !== "queued" ||
        owner?.status !== "active" ||
        owner.external ||
        !sameRef(owner, job.assignment)
      )
        return false;
      if (
        !unfinishedBellAttempts(store.database, project, owner.id).some(
          (a) => a.id === job.attempt.id,
        )
      )
        return true;
      if (!this.closing && !this.schedulePreflightRetry(tx, project, owner))
        return false;
      withdrawBellAttempt(store.database, project, job.attempt.id);
      tx.runs.put(project, {
        ...run,
        queue_reason: previous ?? "runtime_unavailable",
      });
      return true;
    });
  }
  private reject(
    project: ProjectId,
    notes: readonly Notification[],
    a: Assignment,
    reason: string,
    queuedId?: RunId,
    transient = false,
  ) {
    const { store } = this.options;
    return store.uow.run((tx) => {
      let current = store.listNotifications({
        project_id: project,
        ids: notes.map((n) => n.id),
        status: "pending",
      });
      if (reason === "assignment_released" && current.length)
        current = retireCancelledQueueNotes(
          store,
          this.loadState(tx, project),
          a.id,
          current,
          this.clock.now(),
        );
      const queued = queuedId ? tx.runs.get(project, queuedId) : undefined;
      if (
        queuedId &&
        (queued?.status !== "queued" || queued.assignment_id !== a.id)
      )
        return false;
      if (!current.length && !queued) return false;
      if (reason === "snapshot_unavailable") {
        const owner = tx.assignments.get(project, a.id);
        if (
          owner?.status !== "active" ||
          owner.external ||
          !sameRef(owner, a) ||
          owner.snapshot_retry?.ready_at !== a.snapshot_retry?.ready_at ||
          unfinishedBellAttempts(store.database, project, a.id).length > 0
        )
          return false;
        // Another transaction may have started a Run, paused the card or
        // replaced the target while the failed probe was in flight.
        const state = this.loadState(tx, project);
        if (
          this.queued(state, owner)?.id !== queuedId ||
          this.busy(state, owner) ||
          !assignmentDependenciesAllowStart(state, owner) ||
          assignmentCardHeld(owner, state, queued?.trigger_event_id) ||
          !hasRunTarget(owner, state)
        )
          return false;
        if (transient && this.schedulePreflightRetry(tx, project, owner))
          return false;
        if (owner.snapshot_retry) {
          const { snapshot_retry: _retry, ...cleared } = owner;
          tx.assignments.put(project, cleared);
        }
      }
      if (queued) {
        // Removing only queue_reason leaves target/preparation-only candidates runnable.
        persistEffect(
          tx,
          project,
          unwrap(
            abortDispatch(
              this.loadState(tx, project),
              { kind: "system", project_id: project },
              { run_id: queued.id, reason },
              { ids: tx.ids, clock: this.clock },
            ),
          ),
        );
      }
      for (const n of current)
        moveNotification(store.database, {
          project_id: project,
          id: n.id,
          event: "deliver_failed",
          at: this.clock.now(),
        });
      this.escalate(tx, project, current, a.id, reason, undefined, queuedId);
      return true;
    });
  }
  private escalate(
    tx: StoreTransactionContext,
    project: ProjectId,
    notes: readonly Notification[],
    assignment: Assignment["id"],
    reason: string,
    failure?: DeliveryFailure,
    runId?: RunId,
  ) {
    const state = this.loadState(tx, project);
    const a = state.assignments.find((a) => a.id === assignment);
    if (!a) return;
    const launch = runId
      ? state.runs.find((r) => r.id === runId && r.assignment_id === a.id)
      : state.runs.findLast((r) => r.assignment_id === a.id);
    if (
      launch &&
      failAutomaticContextRun(
        this.options.store,
        project,
        launch.id,
        reason,
        this.clock,
        tx,
      )
    )
      return;
    dispatchAlert(tx, this.options.store, state, this.clock.now(), {
      assignment: a,
      type: "bell_delivery_failed",
      reason,
      audience: alertAudience(a, state, this.options.standing, notes),
      card_id:
        notes[0]?.card_id ??
        state.work_items.find((w) => w.id === a.work_item_id)?.card_id,
      notification_ids: notes.map((n) => n.id),
      run_id: runId ?? notes[0]?.run_id,
      ...(failure ? { error: failure } : {}),
    });
  }
  /**
   * C-1115: after two or more consecutive failed bells into this running
   * Run, the next one waits the usual retry delay for one fewer failure,
   * counted from the last failure. One failure alone keeps the old pace.
   */
  private continuationBackoff(project: ProjectId, run: Run): boolean {
    const outcomes = recentBellOutcomes(
      this.options.store.database,
      project,
      run.id,
      this.maxRetries + 2,
    );
    const failed = outcomes.findIndex((o) => o.outcome !== "failed");
    const count = failed === -1 ? outcomes.length : failed;
    const last = outcomes[0];
    if (count < 2 || !last) return false;
    return (
      Date.parse(this.clock.now()) <
      Date.parse(last.finished_at) + this.retryDelay(count - 1)
    );
  }
  private retryDelay(attempts: number) {
    return (
      this.retryBaseMs *
      2 ** Math.max(0, Math.min(attempts - 1, this.maxRetries - 1))
    );
  }
  private maintenance(project: ProjectId) {
    const { store, standing } = this.options;
    // C-244: sub-spans of `route.maintenance`; timing only, no added await.
    const step = <T>(name: string, run: () => T) =>
      profileSpanSync(`route.maintenance.${name}`, run);
    const at = this.clock.now();
    // C-907: each pass below takes the writer lock only when a read snapshot
    // finds something to write; the write transaction re-evaluates as before.
    const attention = (state: CommandState) =>
      listAttentionCandidates(store, project).some(
        (n) =>
          obsoleteDispatchAttention(state, n) ||
          settledHumanActionNeedsYou(state, n),
      );
    const settles = store.uow.optimistic(project, (tx) => {
      const prior = this.loadState(tx, project);
      const ports = { clock: { now: () => at }, ids: tx.ids };
      const actor = { kind: "system" as const, project_id: project };
      return {
        value:
          effectWrites(unwrap(expireMergeSnoozes(prior, actor, ports))) ||
          effectWrites(
            unwrap(
              resolveDispatchAttention(prior, actor, {
                clock: this.clock,
                ids: tx.ids,
              }),
            ),
          ) ||
          attention(prior),
      };
    });
    if (settles)
      store.uow.run((tx) => {
        const prior = this.loadState(tx, project);
        const expired = unwrap(
          expireMergeSnoozes(
            prior,
            { kind: "system", project_id: project },
            { clock: { now: () => at }, ids: tx.ids },
          ),
        );
        persistEffect(tx, project, expired);
        const state = expired.changes.length
          ? this.loadState(tx, project)
          : prior;
        persistEffect(
          tx,
          project,
          unwrap(
            resolveDispatchAttention(
              state,
              { kind: "system", project_id: project },
              { clock: this.clock, ids: tx.ids },
            ),
          ),
        );
        step("obsolete", () => {
          // C-244: acked/resolved rows are never obsolete attention. C-788:
          // nor are rows either predicate rules out by status, Run pin and
          // source event, so the unread backlog is not decoded every pass.
          for (const n of listAttentionCandidates(store, project)) {
            // C-750: owner notices of completed or cancelled human actions.
            if (
              obsoleteDispatchAttention(state, n) ||
              settledHumanActionNeedsYou(state, n)
            )
              moveNotification(store.database, {
                project_id: project,
                id: n.id,
                event: "resolve",
                at,
              });
          }
        });
      });
    // C-1095: needs_attention rows nobody needs any more; long-unhandled ones
    // go to PM Office once. Only escalated rows: nothing that can ring.
    step("stale_attention", () =>
      resolveStaleAttention(
        store,
        project,
        at,
        this.options.staleAttentionMs ?? DEFAULT_STALE_ATTENTION_MS,
        this.loadState,
      ),
    );
    step("review_limit", () =>
      escalateReviewLimitWaits(store, project, at, this.loadState),
    );
    step("merge_stalls", () =>
      escalatePmMergeStalls(store, project, at, {}, this.loadState),
    );
    // Queued-run patrol and inactivity alerts only act on unfinished Runs;
    // bell retries only on rows whose retry time has come.
    const patrols = store.uow.read(
      (tx) =>
        this.loadState(tx, project).runs.some(
          (r) => !["completed", "failed", "cancelled"].includes(r.status),
        ) ||
        store
          .listNotifications({
            project_id: project,
            statuses: ["belled", "delivery_failed"],
          })
          .some((n) => !!n.next_attempt_at && n.next_attempt_at <= at),
    );
    if (!patrols) return;
    store.uow.run((tx) => {
      const state = this.loadState(tx, project);
      const attempts = unfinishedBellAttempts(store.database, project);
      // C-244: this loop writes notifications and alert events only; tokens
      // and Assignments stay as read, so one standing resolution per kind.
      const standingOnce = memoStanding(standing);
      step("queued_patrol", () =>
        this.queuedRunPatrol.sweep(tx, state, at, attempts),
      );
      step("belled", () => {
        for (const n of store.listNotifications({
          project_id: project,
          statuses: ["belled", "delivery_failed"],
        })) {
          if (!n.next_attempt_at || n.next_attempt_at > at) continue;
          const owner = notificationOwner(n, state, standingOnce),
            a = state.assignments.find((a) => a.id === owner);
          if (
            a?.status !== "active" ||
            a.external ||
            !hasRunTarget(a, state) ||
            (n.status === "delivery_failed"
              ? !!n.run_id &&
                !runsOf(state.runs, a.id).some(
                  (r) => r.id === n.run_id && r.status === "running",
                )
              : runsOf(state.runs, a.id).some(unfinishedRun)) ||
            attempts.some(
              (t) =>
                t.assignment_id === a.id || t.notification_ids.includes(n.id),
            )
          )
            continue;
          const exhausted = n.attempts >= this.maxRetries + 1;
          moveNotification(store.database, {
            project_id: project,
            id: n.id,
            event: exhausted ? "needs_attention" : "retry",
            at,
            // C-680: a standing session's ended turn does not own the unread
            // bell (it may have been typed into another Run's turn): it is
            // new inbox work, so the dispatcher queues a fresh Run for it.
            unbind_continuation:
              !exhausted && a.scope === "standing" && n.status === "belled",
          });
          if (exhausted)
            dispatchAlert(tx, store, state, at, {
              assignment: a,
              type: "bell_retry_exhausted",
              reason: "ack_retry_limit",
              audience: alertAudience(a, state, standing, [n]),
              card_id: n.card_id,
              run_id: n.run_id,
              notification_ids: [n.id],
            });
        }
      });
      step("inactive_runs", () => this.inactivityAlerts.tick(tx, state, at));
    });
  }
}
