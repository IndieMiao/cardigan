import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type {
  CardId,
  CommandState,
  Machine,
  MemberId,
  NeedsYouSection,
  ProjectId,
} from "@cardigan/domain";
import {
  distillationOfMemoryRevision,
  distillationsAwaitingOwner,
  eventsOfTypes,
  stalledSystemMerges,
  workerAgentToolsAction,
  workerHelperAction,
} from "@cardigan/domain";
import type { ProjectMergeGate } from "@cardigan/host";
import {
  type CommandStateTiming,
  measureCommandState,
} from "@cardigan/mcp-server";
import { cardFavorite, type Store } from "@cardigan/store";
import type { CacheMissReason } from "./cache-outcome.js";
import { readCardDetailCached } from "./card-detail-cache.js";
import { cardSectionPayload } from "./card-sections.js";
import {
  type CardsCacheOptions,
  readCachedCardsPage,
  readCardsVersion,
} from "./cards-cache.js";
import { crossProjectLinkResolver } from "./cross-project-links.js";
import {
  buildCapacityView,
  type CapacityMachineConfig,
  type CapacityMergeGate,
} from "./execution-capacity.js";
import {
  declaredCapabilities,
  readExecution,
  readExecutionRuns,
} from "./execution-state.js";
import { HttpRejection } from "./http.js";
import { memoryConfirmations } from "./memory.js";
import { readNeedsState } from "./needs-state.js";
import { needsVersionInputs } from "./needs-version.js";
import {
  type NeedsViewer,
  type ViewerActionable,
  viewerActionable,
  viewerCounts,
} from "./needs-viewer.js";
import { qualifiedReferenceResolver } from "./qualified-refs.js";
import {
  decisionAttachmentViews,
  type ExecutionContexts,
  InvalidQuery,
  needsYou,
  needsYouCounts,
  noticePage,
  projectState,
} from "./read.js";
import { readPagedCard, timelineLookupEntries } from "./timeline-state.js";

/**
 * C-644: the Workbench's heavy reads, as plain data. The same code runs in the
 * read worker (production) and inline on the Web thread (tests, in-memory
 * stores), so moving a route off the event loop never forks its behavior.
 * Every field must survive structured clone: no functions, no class instances.
 */
export type WorkbenchReadOp =
  | {
      readonly kind: "cards";
      readonly project: ProjectId;
      readonly url: string;
      readonly version: boolean;
      readonly cache: CardsCacheOptions;
      /** C-1009: the client accepts a gzip-encoded body. */
      readonly acceptGzip?: boolean | undefined;
    }
  | {
      readonly kind: "card";
      readonly project: ProjectId;
      readonly card: CardId;
      readonly url: string;
      readonly mergeGateStatus: ProjectMergeGate["status"];
      readonly now: string;
      /** C-982: the member whose favorite mark the detail carries. */
      readonly member?: string | undefined;
      /**
       * C-988 (ADR 0013 §6.1): the viewer's granted projects, sorted; full
       * numbers of any other project resolve as nonexistent. Absent: every
       * project (the administrator).
       */
      readonly visible?: readonly string[] | undefined;
      /** C-688: the client's `If-None-Match`; a match answers `notModified`. */
      readonly ifNoneMatch?: string | undefined;
      /** C-688: the client accepts a gzip-encoded body. */
      readonly acceptGzip?: boolean | undefined;
    }
  | {
      /** C-905: the state part of a needs-you revision (`version-lane.ts`). */
      readonly kind: "needs_version_inputs";
      readonly project: ProjectId;
      readonly now: string;
      readonly runtimeUnknownGraceMs?: number | undefined;
    }
  | {
      readonly kind: "needs";
      readonly project: ProjectId;
      readonly counts: boolean;
      readonly section?: NeedsYouSection | undefined;
      readonly now: string;
      readonly mergeGateStatus?: ProjectMergeGate["status"] | undefined;
      readonly projectSettings?: CommandState["project_settings"] | undefined;
      readonly hostOpsPatrolIntervalMs?: number | undefined;
      readonly hcSession?: string | undefined;
      readonly runtimeUnknownGraceMs?: number | undefined;
      /** C-988 (ADR 0013 §8): whose read marks the notices carry. */
      readonly member?: string | undefined;
      /**
       * C-1008: counts only; a member's or observer's attention counts only
       * what that person can act on (`needs-viewer.ts`). Absent: owner.
       */
      readonly viewer?: NeedsViewer | undefined;
    }
  | {
      readonly kind: "notices";
      readonly project: ProjectId;
      readonly before?: string | undefined;
      /** C-988: whose read marks the notices carry. */
      readonly member?: string | undefined;
    }
  | {
      readonly kind: "execution";
      readonly project: ProjectId;
      readonly url: string;
      readonly now: string;
      readonly queueWarningMinutes: number;
      readonly contexts?: ExecutionContexts | undefined;
      readonly capabilityCatalog?:
        | readonly { readonly key: string; readonly os: readonly string[] }[]
        | undefined;
    }
  | {
      readonly kind: "execution_runs";
      readonly project: ProjectId;
      readonly assignment: string;
      readonly before?: string | undefined;
    }
  | {
      readonly kind: "precheck_attempt";
      readonly project: ProjectId;
      readonly attempt: string;
    }
  | {
      readonly kind: "merge_check_attempt";
      readonly project: ProjectId;
      readonly attempt: string;
    }
  | {
      /**
       * C-1004: the shared capacity view. `project` only names "本项目" and
       * picks the worker; machine configuration is asked from the Web thread
       * (`purpose: "capacity"`).
       */
      readonly kind: "capacity";
      readonly project: ProjectId;
      readonly now: string;
      /** C-988: the viewer's granted projects, sorted; absent: every project. */
      readonly visible?: readonly string[] | undefined;
      readonly mergeGates: Readonly<Record<string, CapacityMergeGate>>;
    };

/** Smaller JSON bodies are not worth a compression pass (as the detail's). */
export const JSON_GZIP_MIN_BYTES = 1024;
const gzipAsync = promisify(gzip);
/**
 * C-1009: a card page answer's body and, once a client accepting gzip asked,
 * its compression, kept with the answer object. A full answer is one object
 * per cache entry, and an entry is one session's and member's (`cards-cache`),
 * so a body or its compression never reaches another session. The
 * compression runs on the thread pool, off the thread that called the read.
 */
const cardsAnswers = new WeakMap<
  object,
  { readonly body: string; gzip?: Promise<Uint8Array> | undefined }
>();

/** JSON routes answer `body` (already serialized); log lookups answer `value`. */
export interface WorkbenchReadResult {
  readonly body?: string;
  readonly value?: unknown;
  /** C-688: card detail validator; `notModified` answers carry no body. */
  readonly etag?: string;
  readonly notModified?: boolean;
  /** C-688: the body gzip-encoded (instead of `body`) for a client that accepts it. */
  readonly gzip?: Uint8Array;
  /** C-1011: the answer came from the worker's cache (card detail, card page). */
  readonly cacheHit?: boolean;
  readonly timings: Readonly<Record<string, number>>;
  /** C-1006: why it was not answered from the cache (with `cacheHit: false`). */
  readonly cacheMiss?: CacheMissReason;
  /** C-1006: this request waited for an identical read queued before it. */
  readonly coalesced?: boolean;
}

/**
 * Host-side facts the Web thread owns (runtime worker files, release material,
 * check jobs). Only machines named by open helper or tools notices are asked.
 */
export interface HostFactsRequest {
  readonly project: ProjectId;
  readonly machines: readonly string[];
  readonly purpose: "needs" | "needs_version" | "capacity";
}
export interface HostMachineFacts {
  /** `currentBinding(project, machine)`; needs only. */
  readonly binding?: string | null;
  /** `currentUpgradeCommand(project, machine, binding)`; needs only. */
  readonly upgrade?: string | undefined;
  /** `currentBinding(project, machine, "manual-upgrade")`; version only. */
  readonly manual?: string | null;
  /** `currentToolsCommand(project, machine)`. */
  readonly tools?: string | undefined;
  /** C-1004: trusted capacity configuration; capacity only. */
  readonly capacity?: CapacityMachineConfig | undefined;
}
export type HostFacts = Readonly<Record<string, HostMachineFacts>>;
export type HostFactsReader = (request: HostFactsRequest) => Promise<HostFacts>;

/** Serializable rejection; the Web thread rethrows it as an HttpRejection. */
export interface WorkbenchReadError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export function toReadError(error: unknown): WorkbenchReadError | undefined {
  if (error instanceof HttpRejection)
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
      headers: error.headers,
    };
  if (error instanceof InvalidQuery)
    return { status: 400, code: "validation_failed", message: error.message };
  return undefined;
}

export function fromReadError(error: WorkbenchReadError): HttpRejection {
  return new HttpRejection(
    error.status,
    error.code,
    error.message,
    error.details,
    error.headers ?? {},
  );
}

/** Machines a needs-you read may ask host facts for (a superset is harmless). */
export function hostFactMachines(state: CommandState): string[] {
  const ids = new Set<string>();
  for (const action of state.human_actions) {
    if (action.status !== "open" || !action.terminal) continue;
    if (action.helper_upgrade?.machine_id)
      ids.add(action.helper_upgrade.machine_id);
    if (action.requested_by !== "system" || action.card_id) continue;
    const helper = workerHelperAction(state, action);
    if (helper?.machine_id) ids.add(helper.machine_id);
    const tools = workerAgentToolsAction(state, action);
    if (tools?.machine_id) ids.add(tools.machine_id);
  }
  return [...ids].sort();
}

async function hostFacts(
  state: CommandState,
  project: ProjectId,
  purpose: HostFactsRequest["purpose"],
  host: HostFactsReader | undefined,
): Promise<HostFacts> {
  const machines = hostFactMachines(state);
  if (!host || !machines.length) return {};
  return host({ project, machines, purpose });
}

/**
 * C-1008: a member's actionable counts need the full Needs You body. Keep the
 * answer per command-state snapshot (a new write gives a new snapshot) and per
 * everything else the body's counted rows depend on (`key`: request options,
 * viewer, host facts and the stalled system merges, the one clock-driven row
 * set), so repeated counts of an unchanged project do not rebuild it.
 */
const memberCounts = new WeakMap<CommandState, Map<string, ViewerActionable>>();
const MEMBER_COUNTS_PER_SNAPSHOT = 32;
function memberActionable(
  snapshot: CommandState,
  key: string,
  compute: () => ViewerActionable,
): ViewerActionable {
  let entries = memberCounts.get(snapshot);
  if (!entries) {
    entries = new Map();
    memberCounts.set(snapshot, entries);
  }
  const known = entries.get(key);
  if (known) return known;
  const value = compute();
  if (entries.size >= MEMBER_COUNTS_PER_SNAPSHOT) entries.clear();
  entries.set(key, value);
  return value;
}

/** Mirrors MachineChecks.currentBinding's own guard on the record it is given. */
const bound = (machine: Machine | undefined): machine is Machine =>
  !!machine && machine.herdr_machine === machine.id;

/**
 * C-774: every read reports three segments besides its own stages (the pool
 * adds `read_queue`, the queue wait): `read_state` is the time spent loading
 * command state, `read_state_rebuild` the part of it that rebuilt the cached
 * state after a write, and `read_query` everything else (SQL, assembly,
 * serialization). `read_state + read_query` is the read's whole run time.
 */
export async function runWorkbenchRead(
  store: Store,
  op: WorkbenchReadOp,
  host?: HostFactsReader,
): Promise<WorkbenchReadResult> {
  const timings: Record<string, number> = {};
  const started = performance.now();
  let state: CommandStateTiming = { state_ms: 0, rebuild_ms: 0 };
  const result = await measureCommandState(
    () => readOp(store, op, timings, host),
    (timing) => {
      state = timing;
    },
  );
  const total = performance.now() - started;
  timings.read_state = state.state_ms;
  timings.read_state_rebuild = state.rebuild_ms;
  timings.read_query = Math.max(0, total - state.state_ms);
  return result;
}

async function readOp(
  store: Store,
  op: WorkbenchReadOp,
  timings: Record<string, number>,
  host: HostFactsReader | undefined,
): Promise<WorkbenchReadResult> {
  const json = (body: unknown): WorkbenchReadResult => ({
    body: JSON.stringify(body),
    timings,
  });
  switch (op.kind) {
    case "cards": {
      const url = new URL(op.url);
      if (op.version)
        return json(readCardsVersion(store, op.project, url, op.cache));
      let cacheHit = false;
      let cacheMiss: CacheMissReason | undefined;
      const page = readCachedCardsPage(
        store,
        op.project,
        url,
        op.cache,
        (stage, ms) => {
          timings[stage] = ms;
        },
        (hit, miss) => {
          cacheHit = hit;
          cacheMiss = miss;
        },
      );
      // C-949: the last part of `read_query`.
      const started = performance.now();
      let answer = cardsAnswers.get(page);
      if (!answer) {
        answer = { body: JSON.stringify(page) };
        cardsAnswers.set(page, answer);
      }
      timings.read_query_serialize = performance.now() - started;
      const cache = {
        cacheHit,
        ...(cacheMiss === undefined ? {} : { cacheMiss }),
      };
      if (!op.acceptGzip || answer.body.length < JSON_GZIP_MIN_BYTES)
        return { body: answer.body, ...cache, timings };
      const zipping = performance.now();
      try {
        answer.gzip ??= gzipAsync(answer.body);
        const gzip = await answer.gzip;
        timings.read_query_gzip = performance.now() - zipping;
        return { gzip, ...cache, timings };
      } catch {
        answer.gzip = undefined;
        return { body: answer.body, ...cache, timings };
      }
    }
    case "card": {
      const url = new URL(op.url);
      const at = url.searchParams.get("at");
      const recordTiming = (stage: string, ms: number) => {
        timings[stage] = ms;
      };
      const answer = readCardDetailCached(
        store,
        op,
        () => {
          const detail = readPagedCard(store, op.project, op.card, url, {
            recordTiming,
            mergeGateStatus: op.mergeGateStatus,
            now: op.now,
            qualifiedReferences: qualifiedReferenceResolver(
              store,
              op.visible === undefined ? undefined : new Set(op.visible),
            ),
            // C-1107: the other end of a link in an ungranted project is a number.
            crossProjectLinks: crossProjectLinkResolver(
              store,
              op.visible === undefined ? undefined : new Set(op.visible),
            ),
            ...(at ? { timelineAnchor: at } : {}),
          });
          if (detail === undefined)
            throw new HttpRejection(
              404,
              "not_found",
              `card ${op.card} not found`,
            );
          const section = url.searchParams.get("section");
          return {
            project_id: op.project,
            ...cardSectionPayload(detail, section, {
              timelineEntries:
                timelineLookupEntries(url.searchParams) !== undefined,
            }),
            // C-982: this member's favorite mark, outside the card itself,
            // with the card's head (the full detail and its overview).
            ...(section === null || section === "overview"
              ? {
                  favorited:
                    op.member !== undefined &&
                    cardFavorite(store.database, {
                      member_id: op.member,
                      project_id: op.project,
                      card_id: op.card,
                    }).favorited,
                }
              : {}),
          };
        },
        { recordTiming },
      );
      return {
        ...(answer.body === undefined ? {} : { body: answer.body }),
        ...(answer.gzip === undefined ? {} : { gzip: answer.gzip }),
        etag: answer.etag,
        notModified: answer.notModified,
        cacheHit: answer.cacheHit,
        ...(answer.cacheMiss === undefined
          ? {}
          : { cacheMiss: answer.cacheMiss }),
        timings,
      };
    }
    case "needs_version_inputs":
      return {
        value: needsVersionInputs(
          store,
          op.project,
          op.now,
          op.runtimeUnknownGraceMs,
        ),
        timings,
      };
    case "needs": {
      const source = readNeedsState(store, op.project);
      const state = op.projectSettings
        ? { ...source, project_settings: op.projectSettings }
        : source;
      // C-880: memory proposals waiting for the owner (outside CommandState).
      // C-958: those a distillation draft names say so; the draft itself is
      // listed once under distillation_confirmations.
      const memory = memoryConfirmations(store, op.project).map((item) => {
        const distillation = distillationOfMemoryRevision(
          state.cards,
          item.key,
          item.revision,
        );
        return distillation ? { ...item, distillation } : item;
      });
      // C-959: drafts are owner decisions; the 待拍板 tab lists and counts
      // them (only that tab's section carries them), with their images.
      const distillations = distillationsAwaitingOwner(state.cards).map(
        (item) => ({
          ...item,
          image_attachments: decisionAttachmentViews(state, {
            attachment_ids: item.draft.images,
          }),
        }),
      );
      const fullBody = (
        facts: HostFacts,
        section: NeedsYouSection | undefined,
      ) => ({
        project_id: op.project,
        ...needsYou(
          state,
          op.now,
          op.mergeGateStatus,
          op.hostOpsPatrolIntervalMs,
          op.hcSession,
          op.runtimeUnknownGraceMs,
          section,
          (_project, machine, binding) => {
            const known = facts[machine.id];
            return bound(machine) && known?.binding === binding
              ? known.upgrade
              : undefined;
          },
          (_project, machine) => facts[machine.id]?.tools,
          op.member as MemberId | undefined,
        ),
        memory_confirmations: memory,
        distillation_confirmations:
          section === undefined || section === "decisions" ? distillations : [],
      });
      if (op.counts) {
        const counts = needsYouCounts(
          state,
          op.now,
          op.mergeGateStatus,
          op.runtimeUnknownGraceMs,
          op.member as MemberId | undefined,
        );
        const extra = distillations.length;
        const body = {
          project_id: op.project,
          ...counts,
          total_pending: counts.total_pending + extra,
          tabs: {
            ...counts.tabs,
            decisions: {
              count: counts.tabs.decisions.count + extra,
              attention: counts.tabs.decisions.attention + extra,
            },
          },
          memory_confirmations: memory.length,
          distillation_confirmations: distillations.length,
        };
        const viewer = op.viewer;
        if (!viewer || viewer.role === "owner") return json(body);
        // C-988: what a member can act on comes from the full body's rows;
        // C-1008: an observer acts on nothing, and a member's answer is kept
        // per snapshot (see `memberActionable`).
        if (viewer.role !== "member")
          return json(
            viewerCounts(body, viewerActionable(undefined, viewer), viewer),
          );
        const facts = await hostFacts(state, op.project, "needs", host);
        const actionable = memberActionable(
          source,
          JSON.stringify([
            op.projectSettings ?? null,
            op.mergeGateStatus ?? null,
            op.hostOpsPatrolIntervalMs ?? null,
            op.hcSession ?? null,
            op.runtimeUnknownGraceMs ?? null,
            op.member ?? null,
            viewer,
            facts,
            // The only clock-driven membership among the counted tabs.
            stalledSystemMerges(state, op.now).map((q) => q.id),
          ]),
          () => viewerActionable(fullBody(facts, undefined), viewer),
        );
        return json(viewerCounts(body, actionable, viewer));
      }
      const facts = await hostFacts(state, op.project, "needs", host);
      return json(fullBody(facts, op.section));
    }
    case "notices":
      return json(
        noticePage(
          readNeedsState(store, op.project),
          op.before,
          op.member as MemberId | undefined,
        ),
      );
    case "execution":
      return json(
        readExecution(
          store,
          op.project,
          new URL(op.url),
          op.now,
          op.queueWarningMinutes,
          op.contexts,
          declaredCapabilities(
            op.capabilityCatalog ? () => op.capabilityCatalog ?? [] : undefined,
          ),
        ),
      );
    case "execution_runs": {
      const page = readExecutionRuns(
        store,
        op.project,
        op.assignment,
        op.before,
      );
      if (!page) throw new HttpRejection(404, "not_found", "Assignment 不存在");
      return json({ project_id: op.project, ...page });
    }
    case "precheck_attempt":
      return { value: precheckHeader(store, op.project, op.attempt), timings };
    case "merge_check_attempt":
      return {
        value: hasMergeCheckAttempt(store, op.project, op.attempt),
        timings,
      };
    case "capacity": {
      const ask = host;
      const body = await buildCapacityView(
        store,
        op,
        ask
          ? async (machines) => {
              const facts = await ask({
                project: op.project,
                machines,
                purpose: "capacity",
              });
              const configs: Record<string, CapacityMachineConfig> = {};
              for (const machine of machines) {
                const config = Object.hasOwn(facts, machine)
                  ? facts[machine]?.capacity
                  : undefined;
                if (config) configs[machine] = config;
              }
              return configs;
            }
          : undefined,
      );
      return { body, timings };
    }
  }
}

/** The log header for a known author precheck, or `null` when unknown here. */
function precheckHeader(
  store: Store,
  project: ProjectId,
  attempt: string,
): string | null {
  // C-671: from the type index, so a closed card's precheck still shows.
  const event = eventsOfTypes(projectState(store, project).events, [
    "precheck_queued",
    "precheck_started",
    "precheck_finished",
  ])
    .filter((event) => {
      const payload = event.payload;
      return (
        event.card_id &&
        event.actor.kind === "system" &&
        event.actor.project_id === project &&
        payload !== null &&
        typeof payload === "object" &&
        "attempt_id" in payload &&
        payload.attempt_id === attempt &&
        "card_id" in payload &&
        payload.card_id === event.card_id &&
        "head_sha" in payload &&
        typeof payload.head_sha === "string" &&
        /^[a-f0-9]{40}$/u.test(payload.head_sha)
      );
    })
    .sort((a, b) => b.seq - a.seq)[0];
  if (!event) return null;
  const payload = event.payload as { head_sha: string };
  return `作者预检查\n被检提交：${payload.head_sha}\n更新时间：${event.created_at}\n\n`;
}

function hasMergeCheckAttempt(
  store: Store,
  project: ProjectId,
  attempt: string,
): boolean {
  const events = projectState(store, project).events;
  return (
    events.some(
      (event) =>
        !event.card_id &&
        event.actor.kind === "system" &&
        event.type.startsWith("merge_batch_check_") &&
        (event.payload as { check?: { attempt_id?: string } } | null)?.check
          ?.attempt_id === attempt,
    ) ||
    // C-671: card checks from the type index, closed cards included.
    eventsOfTypes(events, [
      "merge_check_queued",
      "merge_check_started",
      "merge_check_finished",
      "merge_check_requeued",
    ]).some((event) => {
      const payload = event.payload;
      return (
        !!event.card_id &&
        event.actor.project_id === project &&
        payload !== null &&
        typeof payload === "object" &&
        "attempt_id" in payload &&
        payload.attempt_id === attempt
      );
    })
  );
}
