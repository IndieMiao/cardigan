import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { HttpRejection } from "./http.js";
import {
  fromReadError,
  type HostFactsReader,
  type WorkbenchReadError,
  type WorkbenchReadOp,
  type WorkbenchReadResult,
} from "./read-ops.js";

/**
 * C-644 defaults (configurable, see `workbenchReadOptionsFromEnv`):
 * - 2 workers. A project always reads in the same worker, so its versions stay
 *   stable between polls. C-774: a project's worker is fixed the first time
 *   the pool sees it, on the worker with the fewest projects so far (see
 *   `#laneOf`), not by a hash of the project id; with no more projects than
 *   workers each has its own. C-944: a card list reads the run queue, which
 *   builds every project's command state, so every worker warms (and keeps)
 *   every project, its own first.
 * - 64 waiting reads per worker; the 65th answers 503 at once.
 * - 30 s per read, queue wait included. A read that already started is not
 *   killed when it times out: it finishes and warms the worker's cache, and
 *   only then frees its slot. Killing it would make a cold build never finish.
 *   Only a read still running after four timeouts counts as stuck and restarts
 *   its worker.
 *
 * C-1006: a project's reads still run one at a time in its worker, so one
 * slow card detail (seconds on production's longest cards) held every board,
 * list and count of the project behind it. Card details now read in their own
 * workers (`slowWorkers`, placed per project the same way) with their own,
 * smaller queue (`slowMaxQueue`); the project's worker keeps serving the short
 * reads. 0 slow workers reads details in the project's worker as before. A
 * slow worker warms only its own projects, so it adds about one decoded copy
 * of each project's history, not one of every project.
 */
export const WORKBENCH_READ_DEFAULTS = {
  workers: 2,
  maxQueue: 64,
  timeoutMs: 30_000,
  slowWorkers: 2,
  slowMaxQueue: 16,
} as const;

export interface WorkbenchReadOptions {
  readonly dbPath: string;
  readonly workers?: number;
  readonly maxQueue?: number;
  readonly timeoutMs?: number;
  /** C-1006: workers for card details; 0 reads them in the project's worker. */
  readonly slowWorkers?: number;
  /** C-1006: waiting card details per slow worker. */
  readonly slowMaxQueue?: number;
  /** Tests point at a stub; production uses the built worker beside this file. */
  readonly workerUrl?: URL;
  /**
   * C-774: projects to place and warm at once, busiest first. Their workers
   * start right away and decode the projects' history before reads arrive.
   */
  readonly warmProjects?: readonly string[];
  /** C-944: a worker finished a warm request (`ms` since it was sent). */
  readonly onWarmed?: (event: { worker: number; ms: number }) => void;
  /**
   * C-944: a worker exited or failed while the pool was open; its next read
   * starts (and warms) a fresh one. `reading` is whether a read was running.
   */
  readonly onWorkerExit?: (event: { worker: number; reading: boolean }) => void;
}

/**
 * A read that is still running after this many timeouts (2 min by default) is
 * treated as stuck: its worker is terminated and restarted so the project's
 * later reads are not blocked behind it for good.
 */
const HARD_LIMIT_FACTOR = 4;

/**
 * C-944: how soon a worker that exited unexpectedly is started (and warmed)
 * again; doubled for each exit in a row without an answer, up to the cap.
 */
const RESTART_DELAY_MS = 1_000;
const RESTART_DELAY_MAX_MS = 60_000;

/** How long `close()` lets a worker finish its current read before terminating it. */
const CLOSE_GRACE_MS = 10_000;

/** Busy, timed-out or unavailable reads answer 503, which the SPA retries. */
const RETRY_AFTER = { "Retry-After": "1" } as const;

/** One request waiting for a read; several wait on one job when coalesced. */
interface Waiter {
  readonly host: HostFactsReader | undefined;
  readonly queuedAt: number;
  readonly resolve: (result: WorkbenchReadResult) => void;
  readonly reject: (error: unknown) => void;
  readonly recordTiming: ((stage: string, ms: number) => void) | undefined;
  /** C-1006: joined a read another request had already queued. */
  readonly coalesced: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** C-1006: stops listening to the request's cancellation. */
  release: (() => void) | undefined;
  settled: boolean;
}

interface Job {
  readonly id: number;
  /** The newest waiter's op: they differ in `now` at most. */
  op: WorkbenchReadOp;
  /** C-1006: `coalesceKey(op)`; a read with the same key waits for this job. */
  readonly key: string;
  readonly waiters: Waiter[];
  started: boolean;
  /** When the job reached its worker (`performance.now()`). */
  startedAt?: number;
}

interface Warm {
  readonly sent: number;
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

/** C-1006: the project workers, or the slow (card detail) workers. */
interface Group {
  readonly slow: boolean;
  readonly maxQueue: number;
  readonly lanes: Lane[];
  /** C-774: each project's worker in this group, fixed for the pool's lifetime. */
  readonly placed: Map<string, number>;
}

interface Lane {
  readonly group: Group;
  worker: Worker | undefined;
  readonly queue: Job[];
  running: Job | undefined;
  /** Restarts a worker whose read outlives `HARD_LIMIT_FACTOR` timeouts. */
  deadline: ReturnType<typeof setTimeout> | undefined;
  /** C-944: warm requests sent to the current worker and not answered yet. */
  readonly warms: Map<number, Warm>;
  /** C-944: worker exits since a worker of this lane last answered. */
  exits: number;
}

export interface WorkbenchReadStats {
  readonly workers: number;
  readonly running: number;
  readonly queued: number;
  /** C-774: projects placed on each worker, by worker index. */
  readonly projects: readonly (readonly string[])[];
  /** C-1006: the card detail workers, counted apart from the above. */
  readonly slow: {
    readonly workers: number;
    readonly running: number;
    readonly queued: number;
  };
}

/** C-1006: reads that may take seconds and go to the slow workers. */
export function slowRead(op: WorkbenchReadOp): boolean {
  return op.kind === "card";
}

/**
 * C-1006: two reads with this same key answer the same: the same kind,
 * project and parameters, and the same viewer (member, granted projects,
 * session read scope, validators). Only `now`, the request's clock stamp, is
 * left out; a coalesced job reads with the newest one.
 */
export function coalesceKey(op: WorkbenchReadOp): string {
  const { now: _now, ...rest } = op as WorkbenchReadOp & { now?: string };
  return stableJson(rest);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

const unavailable = (message: string) =>
  new HttpRejection(503, "read_unavailable", message, undefined, RETRY_AFTER);

export class WorkbenchReadPool {
  readonly #options: {
    readonly dbPath: string;
    readonly timeoutMs: number;
    readonly workerUrl: URL;
  };
  readonly #onWarmed: WorkbenchReadOptions["onWarmed"];
  readonly #onWorkerExit: WorkbenchReadOptions["onWorkerExit"];
  readonly #home: Group;
  /** C-1006: undefined with 0 slow workers (details read in `#home`). */
  readonly #slow: Group | undefined;
  #serial = 0;
  #closed = false;

  constructor(options: WorkbenchReadOptions) {
    const workers = options.workers ?? WORKBENCH_READ_DEFAULTS.workers;
    const slowWorkers =
      options.slowWorkers ?? WORKBENCH_READ_DEFAULTS.slowWorkers;
    const requestedQueue = options.maxQueue ?? WORKBENCH_READ_DEFAULTS.maxQueue;
    const requestedSlowQueue =
      options.slowMaxQueue ?? WORKBENCH_READ_DEFAULTS.slowMaxQueue;
    const timeoutMs = options.timeoutMs ?? WORKBENCH_READ_DEFAULTS.timeoutMs;
    if (!Number.isSafeInteger(workers) || workers < 1 || workers > 16)
      throw new Error("Workbench read workers must be an integer in 1..16");
    if (
      !Number.isSafeInteger(slowWorkers) ||
      slowWorkers < 0 ||
      slowWorkers > 16
    )
      throw new Error(
        "Workbench slow read workers must be an integer in 0..16",
      );
    if (
      !Number.isSafeInteger(requestedQueue) ||
      !Number.isSafeInteger(requestedSlowQueue)
    )
      throw new Error("Workbench read queue limit must be a whole number");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      throw new Error("Workbench read timeout must be a positive integer");
    this.#options = {
      dbPath: options.dbPath,
      timeoutMs,
      workerUrl:
        options.workerUrl ??
        new URL("../../dist/web/read-worker.js", import.meta.url),
    };
    this.#onWarmed = options.onWarmed;
    this.#onWorkerExit = options.onWorkerExit;
    // At least one waiting slot: with none, even an idle worker would refuse
    // every read, because a read always queues before it reaches its worker.
    // 0 or a negative limit is raised to 1 (C-657).
    this.#home = group(false, workers, Math.max(1, requestedQueue));
    this.#slow = slowWorkers
      ? group(true, slowWorkers, Math.max(1, requestedSlowQueue))
      : undefined;
    if (options.warmProjects) this.warm(options.warmProjects);
  }

  get #groups(): Group[] {
    return this.#slow ? [this.#home, this.#slow] : [this.#home];
  }

  get #lanes(): Lane[] {
    return this.#groups.flatMap((g) => g.lanes);
  }

  /**
   * C-774: place these projects (busiest first) and start their workers now,
   * so each decodes the projects' history before reads arrive. The Web server
   * calls this once it listens, never for a server that failed to bind.
   * C-944: every worker warms every placed project, its own first; a worker
   * already running is sent the list too. C-1006: a slow worker warms only
   * its own projects.
   */
  warm(projects: readonly string[]): void {
    if (this.#closed) return;
    for (const g of this.#groups)
      for (const project of projects) this.#laneOf(g, project);
    if (!this.#home.placed.size) return;
    for (const lane of this.#lanes)
      if (lane.worker) this.#sendWarm(lane, lane.worker);
      else
        try {
          this.#start(lane);
        } catch {
          // The lane's first read starts (and warms) its worker instead.
        }
  }

  /**
   * C-944: resolves once every warm request sent so far is answered, or its
   * worker is gone (exited, restarted or closed). A warm that fails part-way
   * still answers: the first read builds what is left.
   */
  warmed(): Promise<void> {
    return Promise.all(
      this.#lanes.flatMap((lane) =>
        [...lane.warms.values()].map((w) => w.done),
      ),
    ).then(() => undefined);
  }

  #warmSerial = 0;
  /** Every placed project, the lane's own first (busiest first within each). */
  #sendWarm(lane: Lane, worker: Worker): void {
    const index = lane.group.lanes.indexOf(lane);
    const own: string[] = [];
    const others: string[] = [];
    for (const [project, at] of lane.group.placed)
      if (at === index) own.push(project);
      else if (!lane.group.slow) others.push(project);
    if (!own.length && !others.length) return;
    const id = ++this.#warmSerial;
    const { promise, resolve } = Promise.withResolvers<void>();
    lane.warms.set(id, { sent: performance.now(), done: promise, resolve });
    worker.postMessage({
      kind: "warm",
      id,
      projects: [...own, ...others],
      // C-1006: a slow worker reads card details only, never a card page.
      pages: lane.group.slow ? [] : own,
    });
  }

  /** A worker answered warm request `id`. */
  #answerWarm(lane: Lane, id: unknown): void {
    if (typeof id !== "number") return;
    const warm = lane.warms.get(id);
    if (!warm) return;
    lane.warms.delete(id);
    warm.resolve();
    this.#onWarmed?.({
      worker: this.#lanes.indexOf(lane),
      ms: performance.now() - warm.sent,
    });
  }

  /** The worker is gone: nobody will answer its warm requests. */
  #settleWarms(lane: Lane): void {
    const waiting = [...lane.warms.values()];
    lane.warms.clear();
    for (const warm of waiting) warm.resolve();
  }

  stats(): WorkbenchReadStats {
    const count = (lanes: readonly Lane[]) => ({
      workers: lanes.filter((lane) => lane.worker).length,
      running: lanes.filter((lane) => lane.running).length,
      queued: lanes.reduce((n, lane) => n + lane.queue.length, 0),
    });
    const projects = this.#home.lanes.map((): string[] => []);
    for (const [project, at] of this.#home.placed) projects[at]?.push(project);
    return {
      ...count(this.#home.lanes),
      projects: projects.map((ids) => ids.sort()),
      slow: count(this.#slow?.lanes ?? []),
    };
  }

  /**
   * C-905: whether a read of this project would wait: its worker is reading
   * or has reads queued, or is not running yet (its first read starts it and
   * may build the project's state cold).
   */
  busy(project: string): boolean {
    if (this.#closed) return true;
    const lane = this.#home.lanes[this.laneOf(project)];
    return !lane?.worker || !!lane.running || lane.queue.length > 0;
  }

  /** The worker index the project's reads go to (tests, diagnostics). */
  laneOf(project: string): number {
    return this.#home.placed.get(project) ?? placement(this.#home, project);
  }

  /**
   * C-1011: the worker a read runs in, for its `web_http` line. C-1006: the
   * slow workers are numbered after the project workers.
   */
  workerOf(op: WorkbenchReadOp): number {
    const g = this.#slow && slowRead(op) ? this.#slow : this.#home;
    const at = g.placed.get(op.project) ?? placement(g, op.project);
    return g === this.#home ? at : this.#home.lanes.length + at;
  }

  /**
   * C-774: the first time the pool sees a project (warm list at start, or its
   * first read) it goes to the worker with the fewest projects; ties take the
   * stable hash lane, then the lowest index. It never moves afterwards, so
   * all its reads run in one worker, in order, against one cache and one
   * per-connection version epoch (`cards-cache.ts`), and a move never costs a
   * cold build on another worker. With no more projects than workers, each
   * project has a worker of its own. C-1006: the slow workers place projects
   * the same way, apart.
   */
  #laneOf(g: Group, project: string): Lane {
    let at = g.placed.get(project);
    if (at === undefined) {
      at = placement(g, project);
      g.placed.set(project, at);
    }
    return g.lanes[at] as Lane;
  }

  /**
   * Queue one read in its project's worker. Rejections are HttpRejections the
   * route sends as they are; nothing here runs the read on the Web thread.
   *
   * C-1006: a read that matches one still waiting in the queue (same
   * `coalesceKey`) waits for that one instead of reading again; it started
   * after both arrived, so it is as fresh as a read of its own. A cancelled
   * read (`signal`, the client went away) that has not started leaves the
   * queue, and so does its job once no one waits for it; a started one
   * finishes and warms the cache, as a timed-out one does.
   */
  read(
    op: WorkbenchReadOp,
    host?: HostFactsReader,
    recordTiming?: (stage: string, ms: number) => void,
    signal?: AbortSignal,
  ): Promise<WorkbenchReadResult> {
    if (this.#closed) return Promise.reject(unavailable("服务正在关闭"));
    if (signal?.aborted) return Promise.reject(cancelled());
    const queuedAt = performance.now();
    const g = this.#slow && slowRead(op) ? this.#slow : this.#home;
    const lane = this.#laneOf(g, op.project);
    const key = coalesceKey(op);
    const shared = lane.queue.find((job) => job.key === key);
    if (!shared && lane.queue.length >= g.maxQueue)
      return Promise.reject(
        new HttpRejection(
          503,
          "read_busy",
          "读取排队已满，请稍后重试",
          undefined,
          RETRY_AFTER,
        ),
      );
    return new Promise<WorkbenchReadResult>((resolve, reject) => {
      const job: Job = shared ?? {
        id: ++this.#serial,
        op,
        key,
        waiters: [],
        started: false,
      };
      // The newest clock stamp; nothing else differs between the waiters.
      job.op = op;
      const waiter: Waiter = {
        host,
        queuedAt,
        resolve: (result) => {
          for (const [stage, ms] of Object.entries(result.timings))
            recordTiming?.(stage, ms);
          resolve(result);
        },
        reject,
        recordTiming,
        coalesced: shared !== undefined,
        timer: undefined,
        release: undefined,
        settled: false,
      };
      waiter.timer = setTimeout(() => {
        waiter.timer = undefined;
        // C-774: a timed-out read still says where its time went.
        const now = performance.now();
        const startedAt = job.started ? job.startedAt : undefined;
        recordTiming?.("read_queue", (startedAt ?? now) - waiter.queuedAt);
        if (startedAt !== undefined)
          recordTiming?.("read_running", now - startedAt);
        this.#leave(
          lane,
          job,
          waiter,
          new HttpRejection(
            503,
            "read_timeout",
            "读取超时，请稍后重试",
            undefined,
            RETRY_AFTER,
          ),
        );
      }, this.#options.timeoutMs);
      waiter.timer.unref?.();
      if (signal) {
        const abort = () => {
          // A started read finishes for the cache; only a waiting one leaves.
          if (!job.started) this.#leave(lane, job, waiter, cancelled());
        };
        signal.addEventListener("abort", abort, { once: true });
        waiter.release = () => signal.removeEventListener("abort", abort);
      }
      job.waiters.push(waiter);
      if (!shared) {
        lane.queue.push(job);
        this.#pump(lane);
      }
    });
  }

  /** A waiter gives up; a job no one waits for any more leaves the queue unread. */
  #leave(lane: Lane, job: Job, waiter: Waiter, error: Error): void {
    this.#settle(waiter, error);
    if (job.started || job.waiters.some((w) => !w.settled)) return;
    const at = lane.queue.indexOf(job);
    if (at >= 0) lane.queue.splice(at, 1);
  }

  async close(): Promise<void> {
    this.#closed = true;
    const workers: Worker[] = [];
    for (const lane of this.#lanes) {
      for (const job of lane.queue.splice(0))
        this.#settleJob(job, unavailable("服务正在关闭"));
      if (lane.running)
        this.#settleJob(lane.running, unavailable("服务正在关闭"));
      lane.running = undefined;
      clearLaneDeadline(lane);
      this.#settleWarms(lane);
      if (lane.worker) workers.push(lane.worker);
      lane.worker = undefined;
    }
    for (const g of this.#groups) g.placed.clear();
    await Promise.all(
      workers.map(
        (worker) =>
          new Promise<void>((resolve) => {
            // A worker finishes its current read, then exits; never wait forever.
            const kill = setTimeout(
              () => void worker.terminate(),
              CLOSE_GRACE_MS,
            );
            kill.unref?.();
            worker.once("exit", () => {
              clearTimeout(kill);
              resolve();
            });
            worker.postMessage({ kind: "close" });
          }),
      ),
    );
  }

  #settle(waiter: Waiter, outcome: WorkbenchReadResult | Error): void {
    if (waiter.settled) return;
    waiter.settled = true;
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.timer = undefined;
    waiter.release?.();
    waiter.release = undefined;
    if (outcome instanceof Error) waiter.reject(outcome);
    else waiter.resolve(outcome);
  }

  #settleJob(job: Job, outcome: WorkbenchReadResult | Error): void {
    for (const waiter of job.waiters)
      this.#settle(
        waiter,
        outcome instanceof Error
          ? outcome
          : {
              ...outcome,
              timings: {
                ...outcome.timings,
                read_queue:
                  (job.startedAt ?? waiter.queuedAt) - waiter.queuedAt,
              },
              ...(waiter.coalesced ? { coalesced: true } : {}),
            },
      );
  }

  #pump(lane: Lane): void {
    if (this.#closed || lane.running) return;
    const job = lane.queue.shift();
    if (!job) return;
    let worker: Worker;
    try {
      worker = this.#start(lane);
    } catch {
      this.#settleJob(job, unavailable("读取服务不可用"));
      this.#pump(lane);
      return;
    }
    job.started = true;
    job.startedAt = performance.now();
    lane.running = job;
    try {
      worker.postMessage({ kind: "read", id: job.id, op: job.op });
      lane.deadline = setTimeout(() => {
        lane.deadline = undefined;
        if (lane.running === job && lane.worker === worker)
          void worker.terminate();
      }, this.#options.timeoutMs * HARD_LIMIT_FACTOR);
      lane.deadline.unref?.();
    } catch (error) {
      // An op that cannot be cloned is a programming error: fail only it.
      lane.running = undefined;
      this.#settleJob(
        job,
        error instanceof Error ? error : new Error("Workbench read failed"),
      );
      this.#pump(lane);
    }
  }

  #start(lane: Lane): Worker {
    if (lane.worker) return lane.worker;
    const worker = new Worker(this.#options.workerUrl, {
      workerData: { dbPath: this.#options.dbPath },
    });
    lane.worker = worker;
    // C-774: a new or restarted worker warms its projects between reads.
    this.#sendWarm(lane, worker);
    const failed = () => {
      if (lane.worker !== worker) return;
      lane.worker = undefined;
      const running = lane.running;
      lane.running = undefined;
      clearLaneDeadline(lane);
      this.#settleWarms(lane);
      this.#onWorkerExit?.({
        worker: this.#lanes.indexOf(lane),
        reading: running !== undefined,
      });
      if (running) this.#settleJob(running, unavailable("读取服务不可用"));
      void worker.terminate();
      // The next queued read starts a fresh worker.
      this.#pump(lane);
      // C-944: otherwise start (and warm) it shortly, so the next read does
      // not find it cold. A worker that keeps failing backs off.
      const restart = setTimeout(
        () => {
          if (this.#closed || lane.worker) return;
          try {
            this.#start(lane);
          } catch {
            // The lane's next read tries again.
          }
        },
        Math.min(RESTART_DELAY_MS * 2 ** lane.exits, RESTART_DELAY_MAX_MS),
      );
      restart.unref?.();
      lane.exits = Math.min(lane.exits + 1, 16);
    };
    worker.on("error", failed);
    worker.on("exit", failed);
    worker.on("message", (message) => {
      if (lane.worker !== worker) return;
      const job = lane.running;
      if (message.kind === "host") {
        // A timed-out read still finishes (to warm the cache) but no longer
        // needs host facts; never spend Web-thread time on it.
        const host = job?.waiters.find((w) => !w.settled && w.host)?.host;
        const ask = host
          ? host(message.request).catch(() => ({}))
          : Promise.resolve({});
        void ask.then((facts) => {
          if (lane.worker === worker)
            worker.postMessage({ kind: "host", id: message.id, facts });
        });
        return;
      }
      lane.exits = 0;
      if (message.kind === "warmed") {
        this.#answerWarm(lane, message.id);
        return;
      }
      if (message.kind !== "done" || !job || job.id !== message.id) return;
      lane.running = undefined;
      clearLaneDeadline(lane);
      this.#settleJob(
        job,
        message.result
          ? (message.result as WorkbenchReadResult)
          : message.error
            ? fromReadError(message.error as WorkbenchReadError)
            : new Error("Workbench read failed"),
      );
      this.#pump(lane);
    });
    return worker;
  }
}

function group(slow: boolean, workers: number, maxQueue: number): Group {
  const g: Group = { slow, maxQueue, lanes: [], placed: new Map() };
  for (let i = 0; i < workers; i++)
    g.lanes.push({
      group: g,
      worker: undefined,
      queue: [],
      running: undefined,
      deadline: undefined,
      warms: new Map(),
      exits: 0,
    });
  return g;
}

function placement(g: Group, project: string): number {
  const count = g.lanes.map(() => 0);
  for (const at of g.placed.values()) count[at] = (count[at] ?? 0) + 1;
  let lane = laneFor(project, g.lanes.length);
  for (let i = 0; i < count.length; i++)
    if ((count[i] ?? 0) < (count[lane] ?? 0)) lane = i;
  return lane;
}

/** C-1006: the client went away before its read started. */
function cancelled(): HttpRejection {
  return new HttpRejection(503, "read_cancelled", "读取已取消");
}

function clearLaneDeadline(lane: Lane): void {
  if (lane.deadline) clearTimeout(lane.deadline);
  lane.deadline = undefined;
}

/** A project's worker when every worker is equally busy (C-774: tie-break only). */
export function laneFor(project: string, lanes: number): number {
  if (lanes <= 1) return 0;
  return createHash("sha256").update(project).digest().readUInt32BE(0) % lanes;
}

/**
 * `CARDIGAN_WORKBENCH_READ_WORKERS=0` keeps every read on the Web thread (the
 * pre-C-644 behavior); other values override the defaults above.
 */
export function workbenchReadOptionsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
):
  | {
      readonly workers: number;
      readonly maxQueue: number;
      readonly timeoutMs: number;
      readonly slowWorkers: number;
      readonly slowMaxQueue: number;
    }
  | undefined {
  const parse = (name: string, fallback: number, min: number) => {
    const text = env[name]?.trim();
    if (!text) return fallback;
    const value = Number(text);
    if (!/^\d+$/u.test(text) || !Number.isSafeInteger(value) || value < min)
      throw new Error(`${name} 必须是不小于 ${min} 的整数`);
    return value;
  };
  const workers = parse(
    "CARDIGAN_WORKBENCH_READ_WORKERS",
    WORKBENCH_READ_DEFAULTS.workers,
    0,
  );
  if (workers > 16)
    throw new Error("CARDIGAN_WORKBENCH_READ_WORKERS 不能超过 16");
  const maxQueue = parseQueue(
    "CARDIGAN_WORKBENCH_READ_QUEUE",
    env.CARDIGAN_WORKBENCH_READ_QUEUE,
    WORKBENCH_READ_DEFAULTS.maxQueue,
  );
  const timeoutMs = parse(
    "CARDIGAN_WORKBENCH_READ_TIMEOUT_MS",
    WORKBENCH_READ_DEFAULTS.timeoutMs,
    1,
  );
  // C-1006: 0 reads card details in the project's worker (before C-1006).
  const slowWorkers = parse(
    "CARDIGAN_WORKBENCH_READ_SLOW_WORKERS",
    WORKBENCH_READ_DEFAULTS.slowWorkers,
    0,
  );
  if (slowWorkers > 16)
    throw new Error("CARDIGAN_WORKBENCH_READ_SLOW_WORKERS 不能超过 16");
  const slowMaxQueue = parseQueue(
    "CARDIGAN_WORKBENCH_READ_SLOW_QUEUE",
    env.CARDIGAN_WORKBENCH_READ_SLOW_QUEUE,
    WORKBENCH_READ_DEFAULTS.slowMaxQueue,
  );
  return workers === 0
    ? undefined
    : { workers, maxQueue, timeoutMs, slowWorkers, slowMaxQueue };
}

/**
 * C-944: how long a starting Web server holds its `ready` line for the read
 * workers to finish warming. Deployment counts downtime until `ready` and
 * gives up after its own ready timeout, so the wait is bounded; past it the
 * server reports ready and the workers keep warming. 0 does not wait.
 */
export const DEFAULT_WORKBENCH_WARM_READY_MS = 20_000;

export function workbenchWarmReadyMsFromEnv(env: {
  readonly CARDIGAN_WORKBENCH_READ_WARM_READY_MS?: string | undefined;
}): number {
  const name = "CARDIGAN_WORKBENCH_READ_WARM_READY_MS";
  const text = env.CARDIGAN_WORKBENCH_READ_WARM_READY_MS?.trim();
  if (!text) return DEFAULT_WORKBENCH_WARM_READY_MS;
  const value = Number(text);
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(value))
    throw new Error(`${name} 必须是不小于 0 的整数`);
  return value;
}

/** 0 or a negative queue limit is read as 1 (C-657); non-integers are refused. */
function parseQueue(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  const text = raw?.trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!/^-?\d+$/u.test(text) || !Number.isSafeInteger(value))
    throw new Error(`${name} 必须是整数`);
  return Math.max(1, value);
}
