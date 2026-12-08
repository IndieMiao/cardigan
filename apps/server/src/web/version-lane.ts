import type { Machine, ProjectId } from "@cardigan/domain";
import type { Store } from "@cardigan/store";
import { type CardsCacheOptions, readCardsVersion } from "./cards-cache.js";
import {
  NEEDS_PHASE_REFRESH_MS,
  type NeedsVersionInputs,
  needsRevision,
  needsSourceVersion,
  visibleNotices,
} from "./needs-version.js";
import type {
  HostFactsReader,
  WorkbenchReadOp,
  WorkbenchReadResult,
} from "./read-ops.js";

type RecordTiming = (stage: string, ms: number) => void;

export interface VersionLaneOptions {
  /** The Web thread's own connection; version checks only read versions on it. */
  readonly store: Store;
  /** The project's ordinary read (its worker, or inline) for the state part. */
  readonly read: (
    op: WorkbenchReadOp,
    recordTiming?: RecordTiming,
  ) => Promise<WorkbenchReadResult>;
  /**
   * Whether that read would wait behind the project's other reads; absent
   * when reads run inline, where nothing queues.
   */
  readonly busy?: ((project: ProjectId) => boolean) | undefined;
  readonly hostFacts: HostFactsReader;
}

export interface NeedsVersionRequest {
  readonly project: ProjectId;
  readonly context: string;
  readonly now: string;
  readonly readScope: string;
  readonly runtimeUnknownGraceMs?: number | undefined;
}

interface Entry {
  inputs?: NeedsVersionInputs;
  refreshing?: Promise<NeedsVersionInputs> | undefined;
}

/** Before a project's first state read: no notices, no clock phase. */
const NO_INPUTS: NeedsVersionInputs = {
  source: undefined,
  at: Number.NaN,
  phase: null,
  bindings: [],
  tools: [],
};

/** Mirrors MachineChecks.currentBinding's own guard on the record it is given. */
const bound = (machine: Machine | undefined): machine is Machine =>
  !!machine && machine.herdr_machine === machine.id;

/**
 * C-905: the fast lane for version checks. They never join the project's read
 * queue: the source version (`command_versions`, memory) is read on the Web
 * thread, which costs a few small queries. The cards version needs nothing
 * else; it uses the same server-wide epoch as the worker's pages, so both
 * agree on unchanged data.
 *
 * A needs-you revision also needs the project's command state (clock phase,
 * open helper and tools notices). That part comes from the project's worker
 * and is kept here. When the source moved or the phase is older than
 * `NEEDS_PHASE_REFRESH_MS`, the worker is asked again; while it is busy the
 * answer uses the last inputs and the refresh runs behind the queued reads.
 * The source in the revision is always the current one, so every committed
 * write still changes the revision at once and a revision never runs ahead
 * of the data a later full read returns. Only a purely clock-driven change
 * may show one refresh later.
 *
 * Logs (`phases_ms`): `read_fast` is the whole fast-lane time; `read_fast_wait`
 * the part spent waiting for the worker's inputs (inline reads, or the first
 * check of an idle project); `read_fast_inputs_age` how old the inputs were
 * when they were used while a refresh was pending.
 */
export class VersionLane {
  readonly #options: VersionLaneOptions;
  readonly #entries = new Map<string, Entry>();

  constructor(options: VersionLaneOptions) {
    this.#options = options;
  }

  cards(
    project: ProjectId,
    url: URL,
    cache: CardsCacheOptions,
    recordTiming?: RecordTiming,
  ): string {
    const started = performance.now();
    try {
      return JSON.stringify(
        readCardsVersion(this.#options.store, project, url, cache),
      );
    } finally {
      recordTiming?.("read_fast", performance.now() - started);
    }
  }

  async needs(
    request: NeedsVersionRequest,
    recordTiming?: RecordTiming,
  ): Promise<string> {
    const started = performance.now();
    const { store, busy } = this.#options;
    const { project, now } = request;
    const source = store.uow.read(() => needsSourceVersion(store, project));
    const key = JSON.stringify([
      project,
      request.runtimeUnknownGraceMs ?? null,
    ]);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {};
      this.#entries.set(key, entry);
    }
    const at = Date.parse(now);
    let inputs = entry.inputs;
    const fresh =
      inputs !== undefined &&
      source !== undefined &&
      inputs.source === source &&
      at >= inputs.at &&
      at - inputs.at < NEEDS_PHASE_REFRESH_MS;
    if (!fresh) {
      // Inline nothing queues; in a worker only a project with no inputs yet
      // waits, and only while its worker is idle (asked before the refresh
      // itself occupies it).
      const wait = !busy || (inputs === undefined && !busy(project));
      const refresh = this.#refresh(entry, request);
      if (wait) {
        const waited = performance.now();
        inputs = await refresh;
        recordTiming?.("read_fast_wait", performance.now() - waited);
      } else {
        refresh.catch(() => undefined);
        if (inputs)
          recordTiming?.("read_fast_inputs_age", Math.max(0, at - inputs.at));
      }
    }
    const shown = inputs ?? NO_INPUTS;
    const machines = [
      ...new Set([
        ...shown.bindings.flatMap((b) =>
          bound(b.machine) ? [b.machine.id] : [],
        ),
        ...shown.tools.map((t) => t.machine.id),
      ]),
    ].sort();
    const facts = machines.length
      ? await this.#options.hostFacts({
          project,
          machines,
          purpose: "needs_version",
        })
      : {};
    const visible = visibleNotices(
      project,
      shown,
      (_project, machine) =>
        bound(machine) ? (facts[machine.id]?.manual ?? null) : null,
      (_project, machine) => facts[machine.id]?.tools,
    );
    const body = JSON.stringify({
      project_id: project,
      at: now,
      read_scope: request.readScope,
      revision: needsRevision(
        project,
        source,
        request.context,
        visible.bindings,
        visible.tools,
        shown.phase,
      ),
    });
    recordTiming?.("read_fast", performance.now() - started);
    return body;
  }

  /** One refresh per project at a time; later checks share it. */
  #refresh(
    entry: Entry,
    request: NeedsVersionRequest,
  ): Promise<NeedsVersionInputs> {
    entry.refreshing ??= this.#options
      .read({
        kind: "needs_version_inputs",
        project: request.project,
        now: request.now,
        runtimeUnknownGraceMs: request.runtimeUnknownGraceMs,
      })
      .then((result) => {
        const inputs = result.value as NeedsVersionInputs;
        entry.inputs = inputs;
        return inputs;
      })
      .finally(() => {
        entry.refreshing = undefined;
      });
    return entry.refreshing;
  }
}
