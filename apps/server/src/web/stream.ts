import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CardId, Event, ProjectId } from "@cardigan/domain";
import { readRunQueue } from "@cardigan/host";
import type { Store } from "@cardigan/store";
import { PROJECT_EVENT_STREAM } from "@cardigan/store";

/**
 * `GET /api/projects/:id/stream` — Server-Sent Events (M5 plan §3.3).
 *
 * A client may send the seq it has already seen per stream
 * (`?after=project:12,C-1:8`); the server replays what is missing and then
 * pushes new seqs. C-779: the Workbench no longer does — it connects without
 * cursors and re-reads its views on open — because the cursor list grows with
 * every card; `after` stays for older pages still open. Only the seq, the type
 * and the card are sent — the body is
 * fetched by the view that needs it — so a slow reader cannot make the stream
 * expensive.
 *
 * The stream is strictly read-only: it never acknowledges, never advances an
 * Assignment cursor (§3.3).
 */

/** A `stream:seq` pair; the project stream is spelled `project`. */
export interface StreamCursor {
  readonly stream: string;
  readonly seq: number;
}

export const SSE_HEARTBEAT_MS = 15_000;
export const SSE_POLL_MS = 500;
/** What the browser should wait before reconnecting. */
export const SSE_RETRY_MS = 3_000;

/** `project:12,C-1:8` → cursors; `project` is the project-level stream. */
export function parseAfter(value: string | null): StreamCursor[] {
  if (value === null || value.trim().length === 0) return [];
  const cursors: StreamCursor[] = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const index = trimmed.lastIndexOf(":");
    if (index <= 0) {
      throw new Error(`malformed cursor ${JSON.stringify(trimmed)}`);
    }
    const stream = trimmed.slice(0, index);
    const seq = Number(trimmed.slice(index + 1));
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new Error(`malformed seq in ${JSON.stringify(trimmed)}`);
    }
    cursors.push({
      stream: stream === "project" ? PROJECT_EVENT_STREAM : stream,
      seq,
    });
  }
  return cursors;
}

/** Revisions of the views that have no seq; `undefined` when not configured. */
export interface StreamRevisions {
  readonly queue: string;
  readonly context?: string | undefined;
  readonly capacity?: string | undefined;
}

/** The run queue's opaque revision for one project (C-117). */
export function queueRevision(store: Store, project_id: ProjectId): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        readRunQueue(store).filter((r) => r.project_id === project_id),
      ),
    )
    .digest("hex")
    .slice(0, 16);
}

type StreamTick = (revisions: StreamRevisions | undefined) => void;

/**
 * C-945: one poll per project shared by all of its SSE connections. Each tick
 * computes the queue, context and capacity revisions once and hands them to
 * every connection, which then reads only its own event cursors; before, every
 * connection (hidden tabs included) recomputed the queue and the capacity
 * fingerprint on its own timer. The timer runs only while a connection is open.
 */
export class StreamHub {
  readonly #projects = new Map<
    ProjectId,
    {
      readonly ticks: Set<StreamTick>;
      readonly timer: NodeJS.Timeout;
    }
  >();
  readonly pollMs: number;

  constructor(
    private readonly options: {
      readonly revisions: (project_id: ProjectId) => StreamRevisions;
      readonly pollMs?: number | undefined;
      readonly log?:
        | ((event: Readonly<Record<string, unknown>>) => void)
        | undefined;
    },
  ) {
    this.pollMs = options.pollMs ?? SSE_POLL_MS;
  }

  #compute(project_id: ProjectId): StreamRevisions | undefined {
    try {
      return this.options.revisions(project_id);
    } catch (error) {
      this.#failed(error);
      return undefined;
    }
  }

  #failed(error: unknown): void {
    this.options.log?.({
      event: "web_stream",
      code: "read_failed",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  /**
   * Join the project's poll. The opening revisions are computed for this
   * connection — once per connect, not per tick — so a reconnecting client
   * learns the current revisions at once.
   */
  subscribe(
    project_id: ProjectId,
    tick: StreamTick,
  ): { readonly revisions: StreamRevisions | undefined; close(): void } {
    const opening = this.#compute(project_id);
    let entry = this.#projects.get(project_id);
    if (entry === undefined) {
      const ticks = new Set<StreamTick>();
      const timer = setInterval(
        () => this.#tick(project_id, ticks),
        this.pollMs,
      );
      timer.unref?.();
      entry = { ticks, timer };
      this.#projects.set(project_id, entry);
    }
    const joined = entry;
    joined.ticks.add(tick);
    return {
      revisions: opening,
      close: () => {
        joined.ticks.delete(tick);
        if (
          joined.ticks.size === 0 &&
          this.#projects.get(project_id) === joined
        ) {
          clearInterval(joined.timer);
          this.#projects.delete(project_id);
        }
      },
    };
  }

  #tick(project_id: ProjectId, ticks: ReadonlySet<StreamTick>): void {
    const revisions = this.#compute(project_id);
    // One connection's failure must not starve the others of this tick.
    for (const each of [...ticks])
      try {
        each(revisions);
      } catch (error) {
        this.#failed(error);
      }
  }

  /**
   * C-1004: run the project's poll now, outside its timer (a capacity
   * snapshot finished between polls). No-op without an open connection.
   */
  refresh(project_id: ProjectId): void {
    const entry = this.#projects.get(project_id);
    if (entry) this.#tick(project_id, entry.ticks);
  }

  /** Projects with an active poll; for tests and diagnostics. */
  get activeProjects(): number {
    return this.#projects.size;
  }
}

export interface StreamOptions {
  readonly store: Store;
  readonly project_id: ProjectId;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly after: readonly StreamCursor[];
  /** C-945: the shared per-project poll that also carries the revisions. */
  readonly hub: StreamHub;
  readonly heartbeatMs?: number;
  readonly log?: (event: Readonly<Record<string, unknown>>) => void;
  /**
   * Aborted when the server shuts down: the stream sends `event: shutdown` and
   * ends at once, so a long-lived browser connection never holds a restart
   * open; the client reconnects to the next server with its cursors.
   */
  readonly signal?: AbortSignal;
  /**
   * C-986: whether the connection's session is still live; checked at most
   * every `aliveCheckMs` on the poll. A revoked session (logout, password
   * change, deactivation) ends the stream; the browser's reconnect then gets
   * 401 and lands on the login page.
   */
  readonly alive?: () => boolean;
  readonly aliveCheckMs?: number;
}

/** How often a stream re-checks its session (C-986). */
export const SSE_SESSION_CHECK_MS = 2_000;

export const SSE_SHUTDOWN_FRAME = "event: shutdown\ndata: {}\n\n";
/** C-1008: the project's event mark when a read began (`Store.eventMark`). */
export const STREAM_MARK_HEADER = "X-Cardigan-Stream-Mark";
/** C-1008: the revision of the capacity view a GET answered. */
export const CAPACITY_REVISION_HEADER = "X-Cardigan-Capacity-Revision";
/** C-1008: the project's run queue revision when a queue-showing read began. */
export const QUEUE_REVISION_HEADER = "X-Cardigan-Queue-Revision";
/** C-1008: project routes whose answers show queued runs and their positions. */
export const QUEUE_READ_ROUTE = /^\/(?:cards|execution)(?:\/|$)/u;

/**
 * Open the stream and keep it open until the client goes away. Resolves when the
 * connection closes, so the caller can log one line per connection.
 */
export async function serveStream(options: StreamOptions): Promise<void> {
  const { store, project_id, req, res } = options;
  const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS;

  // Highest seq already sent per stream; `events` are per-stream, so the client
  // can resume without the browser's Last-Event-ID (§3.3).
  const cursors = new Map<string, number>();
  for (const cursor of options.after) {
    cursors.set(
      cursor.stream,
      Math.max(cursors.get(cursor.stream) ?? 0, cursor.seq),
    );
  }

  // A client that sends no cursors starts at "now": it asked for changes, not
  // for the project's history. History is one explicit `after=project:0` away.
  // C-634: one aggregate query, not a history read per card.
  // C-1008: the event mark in the same read transaction: every event after
  // these cursors moves the mark past it.
  let mark: number | undefined;
  if (options.after.length === 0) {
    const [seqs, opened] = store.uow.read(
      () =>
        [
          store.latestEventSeqs(project_id),
          store.eventMark(project_id),
        ] as const,
    );
    for (const [stream, seq] of seqs) cursors.set(stream, seq);
    mark = opened;
  }

  // The run queue has no seq, so a reconnecting client cannot ask for what it
  // missed. Instead every connection opens with the queue's revision and every
  // change carries the new one: the client compares it with the revision it
  // last saw and refreshes only when they differ (C-117). C-232: same contract
  // for context samples (only the execution view re-reads on it), and for the
  // shared Agent/CI capacity, including changes in other projects.
  const frame = (event: string, revision: string): string =>
    `event: ${event}\ndata: ${JSON.stringify({ revision })}\n\n`;
  let sent: StreamRevisions | undefined;
  const sendRevisions = (next: StreamRevisions | undefined): void => {
    if (next === undefined) return;
    if (next.queue !== sent?.queue) res.write(frame("queue", next.queue));
    if (next.context !== undefined && next.context !== sent?.context)
      res.write(frame("context", next.context));
    if (next.capacity !== undefined && next.capacity !== sent?.capacity)
      res.write(frame("capacity", next.capacity));
    sent = {
      queue: next.queue,
      context: next.context ?? sent?.context,
      capacity: next.capacity ?? sent?.capacity,
    };
  };
  let closed = false;
  let poll: { close(): void } | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const stopTimers = (): void => {
    poll?.close();
    if (heartbeat !== undefined) clearInterval(heartbeat);
    poll = undefined;
    heartbeat = undefined;
  };
  const close = (): void => {
    closed = true;
    stopTimers();
    if (!res.writableEnded) res.end();
  };

  const aliveCheckMs = options.aliveCheckMs ?? SSE_SESSION_CHECK_MS;
  let checkedAt = Date.now();
  const flush = (revisions: StreamRevisions | undefined): void => {
    if (closed || res.writableEnded) return;
    if (options.alive && Date.now() - checkedAt >= aliveCheckMs) {
      checkedAt = Date.now();
      let live = false;
      try {
        live = options.alive();
      } catch {
        live = false;
      }
      if (!live) {
        close();
        return;
      }
    }
    sendRevisions(revisions);
    let batch: Event[];
    try {
      // C-634: only streams whose counter passed this connection's cursor
      // are read; an idle poll is one small query.
      batch = store.uow.read((tx) =>
        [...store.eventStreamCounters(project_id)].flatMap(
          ([stream, counter]) => {
            const since = cursors.get(stream) ?? 0;
            if (counter <= since) return [];
            return tx.events.listAfter(
              project_id,
              stream === PROJECT_EVENT_STREAM ? undefined : (stream as CardId),
              since,
            );
          },
        ),
      );
    } catch (error) {
      options.log?.({
        event: "web_stream",
        code: "read_failed",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (batch.length === 0) return;
    // Per-stream seq order is what matters: the dedupe below is monotonic per
    // stream, so an out-of-order batch would silently drop an event.
    batch.sort((left, right) => {
      const leftStream = left.card_id ?? PROJECT_EVENT_STREAM;
      const rightStream = right.card_id ?? PROJECT_EVENT_STREAM;
      return leftStream === rightStream
        ? left.seq - right.seq
        : leftStream.localeCompare(rightStream);
    });
    for (const event of batch) {
      const stream = event.card_id ?? PROJECT_EVENT_STREAM;
      const last = cursors.get(stream) ?? 0;
      // A re-listed stream can repeat an event; send each seq once per connection.
      if (event.seq <= last) continue;
      cursors.set(stream, event.seq);
      res.write(
        `event: change\ndata: ${JSON.stringify({
          stream: stream === PROJECT_EVENT_STREAM ? "project" : stream,
          seq: event.seq,
          type: event.type,
          card_id: event.card_id ?? null,
          id: event.id,
          at: event.created_at,
        })}\n\n`,
      );
    }
  };

  // Catch up first, then poll: a reconnect must not miss events created while
  // the browser was away (§3.3).
  // C-945: the revisions come from the project's shared poll, which then
  // drives this connection's event reads on every tick.
  const joined = options.hub.subscribe(project_id, flush);
  poll = joined;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(`retry: ${SSE_RETRY_MS}\n\n`);
  // C-1008: before the opening revisions, the mark this connection's cursors
  // start from and its opening queue and capacity revisions. A first
  // connection whose reads all carried a mark at or past it (and saw this
  // queue and capacity) needs no re-read on open: nothing it shows changed
  // before the stream began.
  if (mark !== undefined)
    res.write(
      `event: opened\ndata: ${JSON.stringify({
        mark: String(mark),
        ...(joined.revisions === undefined
          ? {}
          : { queue: joined.revisions.queue }),
        ...(joined.revisions?.capacity === undefined
          ? {}
          : { capacity: joined.revisions.capacity }),
      })}\n\n`,
    );
  flush(joined.revisions);
  heartbeat = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(`: ping ${new Date().toISOString()}\n\n`);
    }
  }, heartbeatMs);

  const shutdown = (): void => {
    if (!closed && !res.writableEnded) res.write(SSE_SHUTDOWN_FRAME);
    close();
  };
  if (options.signal?.aborted) shutdown();
  else options.signal?.addEventListener("abort", shutdown, { once: true });

  await new Promise<void>((resolve) => {
    if (closed) {
      resolve();
      return;
    }
    req.on("close", () => {
      close();
      resolve();
    });
    res.on("close", () => {
      stopTimers();
      closed = true;
      resolve();
    });
    // A shutdown ends the response ourselves; the socket may stay open as an
    // idle keep-alive connection, so do not wait for it.
    res.on("finish", resolve);
  });
  options.signal?.removeEventListener("abort", shutdown);
  close();
}
