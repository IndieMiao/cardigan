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
 */
export const WORKBENCH_READ_DEFAULTS = {
  workers: 2,
  maxQueue: 64,
  timeoutMs: 30_000,
} as const;

export interface WorkbenchReadOptions {
  readonly dbPath: string;
  readonly workers?: number;
  readonly maxQueue?: number;
  readonly timeoutMs?: number;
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

interface Job {
  readonly id: number;
  readonly op: WorkbenchReadOp;
  readonly host: HostFactsReader | undefined;
  readonly queuedAt: number;
  readonly resolve: (result: WorkbenchReadResult) => void;
  readonly reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  started: boolean;
  settled: boolean;
  /** Queue wait in ms, set when the job reaches its worker. */
  waited?: number;
}

interface Warm {
  readonly sent: number;
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

interface Lane {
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
}

export class WorkbenchReadPool {
  readonly #options: Required<
    Omit<
      WorkbenchReadOptions,
      "workerUrl" | "warmProjects" | "onWarmed" | "onWorkerExit"
    >
  > & {
    workerUrl: URL;
  };
  readonly #onWarmed: WorkbenchReadOptions["onWarmed"];
  readonly #onWorkerExit: WorkbenchReadOptions["onWorkerExit"];
  readonly #lanes: Lane[];
  /** C-774: each project's worker, fixed for the pool's lifetime. */
  readonly #placed = new Map<string, number>();
  #serial = 0;
  #closed = false;

  constructor(options: WorkbenchReadOptions) {
    const workers = options.workers ?? WORKBENCH_READ_DEFAULTS.workers;
    const requestedQueue = options.maxQueue ?? WORKBENCH_READ_DEFAULTS.maxQueue;
    const timeoutMs = options.timeoutMs ?? WORKBENCH_READ_DEFAULTS.timeoutMs;
    if (!Number.isSafeInteger(workers) || workers < 1 || workers > 16)
      throw new Error("Workbench read workers must be an integer in 1..16");
    if (!Number.isSafeInteger(requestedQueue))
      throw new Error("Workbench read queue limit must be a whole number");
    // At least one waiting slot: with none, even an idle worker would refuse
    // every read, because a read always queues before it reaches its worker.
    // 0 or a negative limit is raised to 1 (C-657).
    const maxQueue = Math.max(1, requestedQueue);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      throw new Error("Workbench read timeout must be a positive integer");
    this.#options = {
      dbPath: options.dbPath,
      workers,
      maxQueue,
      timeoutMs,
      workerUrl:
        options.workerUrl ??
        new URL("../../dist/web/read-worker.js", import.meta.url),
    };
    this.#onWarmed = options.onWarmed;
    this.#onWorkerExit = options.onWorkerExit;
    this.#lanes = Array.from({ length: workers }, () => ({
      worker: undefined,
      queue: [],
      running: undefined,
      deadline: undefined,
      warms: new Map(),
      exits: 0,
    }));
    if (options.warmProjects) this.warm(options.warmProjects);
  }

  /**
   * C-774: place these projects (busiest first) and start their workers now,
   * so each decodes the projects' history before reads arrive. The Web server
   * calls this once it listens, never for a server that failed to bind.
   * C-944: every worker warms every placed project, its own first; a worker
   * already running is sent the list too.
   */
  warm(projects: readonly string[]): void {
    if (this.#closed) return;
    for (const project of projects) this.#laneOf(project);
    if (!this.#placed.size) return;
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
    const index = this.#lanes.indexOf(lane);
    const own: string[] = [];
    const others: string[] = [];
    for (const [project, at] of this.#placed)
      (at === index ? own : others).push(project);
    if (!own.length && !others.length) return;
    const id = ++this.#warmSerial;
    const { promise, resolve } = Promise.withResolvers<void>();
    lane.warms.set(id, { sent: performance.now(), done: promise, resolve });
    worker.postMessage({
      kind: "warm",
      id,
      projects: [...own, ...others],
      pages: own,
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
    const projects = this.#lanes.map((): string[] => []);
    for (const [project, at] of this.#placed) projects[at]?.push(project);
    return {
      workers: this.#lanes.filter((lane) => lane.worker).length,
      running: this.#lanes.filter((lane) => lane.running).length,
      queued: this.#lanes.reduce((n, lane) => n + lane.queue.length, 0),
      projects: projects.map((ids) => ids.sort()),
    };
  }

  /**
   * C-905: whether a read of this project would wait: its worker is reading
   * or has reads queued, or is not running yet (its first read starts it and
   * may build the project's state cold).
   */
  busy(project: string): boolean {
    if (this.#closed) return true;
    const lane = this.#lanes[this.laneOf(project)];
    return !lane?.worker || !!lane.running || lane.queue.length > 0;
  }

  /** The worker index the project's reads go to (tests, diagnostics). */
  laneOf(project: string): number {
    return this.#placed.get(project) ?? this.#placement(project);
  }

  /**
   * C-774: the first time the pool sees a project (warm list at start, or its
   * first read) it goes to the worker with the fewest projects; ties take the
   * stable hash lane, then the lowest index. It never moves afterwards, so
   * all its reads run in one worker, in order, against one cache and one
   * per-connection version epoch (`cards-cache.ts`), and a move never costs a
   * cold build on another worker. With no more projects than workers, each
   * project has a worker of its own.
   */
  #laneOf(project: string): number {
    const known = this.#placed.get(project);
    if (known !== undefined) return known;
    const lane = this.#placement(project);
    this.#placed.set(project, lane);
    return lane;
  }

  #placement(project: string): number {
    const count = this.#lanes.map(() => 0);
    for (const at of this.#placed.values()) count[at] = (count[at] ?? 0) + 1;
    let lane = laneFor(project, this.#lanes.length);
    for (let i = 0; i < count.length; i++)
      if ((count[i] ?? 0) < (count[lane] ?? 0)) lane = i;
    return lane;
  }

  /**
   * Queue one read in its project's worker. Rejections are HttpRejections the
   * route sends as they are; nothing here runs the read on the Web thread.
   */
  read(
    op: WorkbenchReadOp,
    host?: HostFactsReader,
    recordTiming?: (stage: string, ms: number) => void,
  ): Promise<WorkbenchReadResult> {
    if (this.#closed)
      return Promise.reject(
        new HttpRejection(
          503,
          "read_unavailable",
          "服务正在关闭",
          undefined,
          RETRY_AFTER,
        ),
      );
    const queuedAt = performance.now();
    const lane = this.#lanes[this.#laneOf(op.project)] as Lane;
    if (lane.queue.length >= this.#options.maxQueue)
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
      const job: Job = {
        id: ++this.#serial,
        op,
        host,
        queuedAt,
        resolve: (result) => {
          for (const [stage, ms] of Object.entries(result.timings))
            recordTiming?.(stage, ms);
          resolve(result);
        },
        reject,
        timer: undefined,
        started: false,
        settled: false,
      };
      job.timer = setTimeout(() => {
        job.timer = undefined;
        if (!job.started) {
          const at = lane.queue.indexOf(job);
          if (at >= 0) lane.queue.splice(at, 1);
        }
        // C-774: a timed-out read still says where its time went.
        const elapsed = performance.now() - job.queuedAt;
        recordTiming?.("read_queue", job.waited ?? elapsed);
        if (job.waited !== undefined)
          recordTiming?.("read_running", elapsed - job.waited);
        this.#settle(
          job,
          new HttpRejection(
            503,
            "read_timeout",
            "读取超时，请稍后重试",
            undefined,
            RETRY_AFTER,
          ),
        );
      }, this.#options.timeoutMs);
      job.timer.unref?.();
      lane.queue.push(job);
      this.#pump(lane);
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#placed.clear();
    const workers: Worker[] = [];
    for (const lane of this.#lanes) {
      for (const job of lane.queue.splice(0))
        this.#settle(
          job,
          new HttpRejection(
            503,
            "read_unavailable",
            "服务正在关闭",
            undefined,
            RETRY_AFTER,
          ),
        );
      if (lane.running)
        this.#settle(
          lane.running,
          new HttpRejection(
            503,
            "read_unavailable",
            "服务正在关闭",
            undefined,
            RETRY_AFTER,
          ),
        );
      lane.running = undefined;
      clearLaneDeadline(lane);
      this.#settleWarms(lane);
      if (lane.worker) workers.push(lane.worker);
      lane.worker = undefined;
    }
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

  #settle(job: Job, outcome: WorkbenchReadResult | Error): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) clearTimeout(job.timer);
    job.timer = undefined;
    if (outcome instanceof Error) job.reject(outcome);
    else job.resolve(outcome);
  }

  #pump(lane: Lane): void {
    if (this.#closed || lane.running) return;
    const job = lane.queue.shift();
    if (!job) return;
    let worker: Worker;
    try {
      worker = this.#start(lane);
    } catch {
      this.#settle(
        job,
        new HttpRejection(
          503,
          "read_unavailable",
          "读取服务不可用",
          undefined,
          RETRY_AFTER,
        ),
      );
      this.#pump(lane);
      return;
    }
    job.started = true;
    job.waited = performance.now() - job.queuedAt;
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
      this.#settle(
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
      if (running)
        this.#settle(
          running,
          new HttpRejection(
            503,
            "read_unavailable",
            "读取服务不可用",
            undefined,
            RETRY_AFTER,
          ),
        );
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
        const ask =
          job && !job.settled && job.host
            ? job.host(message.request).catch(() => ({}))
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
      if (message.result)
        this.#settle(job, {
          ...message.result,
          timings: { ...message.result.timings, read_queue: job.waited ?? 0 },
        });
      else
        this.#settle(
          job,
          message.error
            ? fromReadError(message.error as WorkbenchReadError)
            : new Error("Workbench read failed"),
        );
      this.#pump(lane);
    });
    return worker;
  }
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
  const maxQueue = parseQueue(env.CARDIGAN_WORKBENCH_READ_QUEUE);
  const timeoutMs = parse(
    "CARDIGAN_WORKBENCH_READ_TIMEOUT_MS",
    WORKBENCH_READ_DEFAULTS.timeoutMs,
    1,
  );
  return workers === 0 ? undefined : { workers, maxQueue, timeoutMs };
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
function parseQueue(raw: string | undefined): number {
  const text = raw?.trim();
  if (!text) return WORKBENCH_READ_DEFAULTS.maxQueue;
  const value = Number(text);
  if (!/^-?\d+$/u.test(text) || !Number.isSafeInteger(value))
    throw new Error("CARDIGAN_WORKBENCH_READ_QUEUE 必须是整数");
  return Math.max(1, value);
}
