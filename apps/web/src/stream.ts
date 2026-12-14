export type StreamStatus = "connecting" | "live" | "retrying";
export interface ProjectChange {
  readonly stream: string;
  readonly seq: number;
  readonly type: string;
}
export interface StreamCallbacks {
  readonly change: (event: ProjectChange) => void;
  readonly ready: () => void;
  readonly status: (status: StreamStatus) => void;
  /**
   * C-232: the host's in-memory context samples changed (first sample, new
   * reading, unknown or expired). Only the execution view needs to re-read.
   */
  readonly context?: () => void;
  readonly capacity?: () => void;
  /**
   * C-1008: whether the reads already on screen cover the window before this
   * first connection began (`opened` carries the mark its cursors start from
   * and its opening capacity revision). Only asked on a first connection;
   * absent, or answering false, keeps the re-read on open.
   */
  readonly covered?: (opening: StreamOpening) => Promise<boolean>;
}
/** C-1008: the server's first frame on a connection that starts at "now". */
export interface StreamOpening {
  /** The project's event mark the connection's cursors start from. */
  readonly mark: string;
  /** The connection's opening run queue revision. */
  readonly queue?: string;
  /** The connection's opening capacity revision, when capacity is shared. */
  readonly capacity?: string;
}
export interface EventConnection {
  addEventListener(type: string, listener: EventListener): void;
  close(): void;
}
export type StreamFactory = (url: string) => EventConnection;
export const browserStream: StreamFactory = (url) => new EventSource(url);

/**
 * One project subscription with monotonic per-stream dedupe.
 *
 * C-779: every connection, a reconnect included, opens without `after` and so
 * starts at the server's current seqs; `ready()` on open re-reads the views on
 * screen, which covers whatever changed while the page was away. Sending the
 * seen cursors back made the URL grow with every card (431 past ~16 KB) and a
 * page that had seen only a few streams replayed the whole history once.
 */
export function subscribeProject(
  project: string,
  callbacks: StreamCallbacks,
  create: StreamFactory = browserStream,
  retryMs = 3000,
): () => void {
  const seen = new Map<string, number>();
  // Last run-queue revision the server announced. The queue has no seq, so
  // this tells a real change from a repeated revision on one connection.
  let queueRevision: string | undefined;
  // C-232: the same for the host's context samples.
  let contextRevision: string | undefined;
  let capacityRevision: string | undefined;
  let source: EventConnection | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    stopped = false;
  const reconnect = () => {
    if (stopped || timer !== undefined) return;
    callbacks.status("retrying");
    timer = setTimeout(() => {
      timer = undefined;
      connect(true);
    }, retryMs);
  };
  function connect(retry: boolean) {
    if (stopped) return;
    // Context revisions changed while away are not covered by `ready()`, so
    // a reconnect still reports a context revision it had not seen.
    const resumed = retry;
    // The queue's opening revision is always covered by the re-read on open.
    let queueOpened = false;
    // C-802: so is the capacity's. The server sends it with the headers on
    // every connection, and the views that show capacity re-read on
    // `ready()` as well, so reporting it again read capacity twice per
    // reconnect.
    let capacityOpened = false;
    // C-1008: a first connection waits for the server's `opened` frame to
    // learn whether its re-read is needed at all; until it is settled, the
    // first context revision is held back (it is reported only when the
    // re-read on open is skipped). A server without the frame sends the
    // queue revision first, which settles it the old way.
    let firstOpen: "none" | "waiting" | "checking" = "none";
    let heldContext = false;
    // The proof compares capacity only when `opened` carried a revision (the
    // server may have none built yet); otherwise the first capacity revision
    // is not covered and is reported (held while the proof runs).
    let capacityProven = false;
    let heldCapacity = false;
    // Set once the proof held: nothing re-reads on open on this connection.
    let skipped = false;
    const reread = () => {
      firstOpen = "none";
      heldContext = false;
      heldCapacity = false;
      callbacks.ready();
    };
    const url = `/api/projects/${encodeURIComponent(project)}/stream`;
    callbacks.status("connecting");
    let connection: EventConnection;
    try {
      connection = create(url);
    } catch {
      reconnect();
      return;
    }
    source = connection;
    const current = () => !stopped && source === connection;
    connection.addEventListener("open", () => {
      if (!current()) return;
      callbacks.status("live");
      // The stream starts at "now": re-read to cover the window before it,
      // after every reconnect, and on the first connection unless the reads
      // on screen prove they already cover it (C-1008).
      if (retry || !callbacks.covered) callbacks.ready();
      else firstOpen = "waiting";
    });
    connection.addEventListener("opened", (event) => {
      if (!current() || firstOpen !== "waiting") return;
      let frame: Partial<StreamOpening> | null;
      try {
        frame = JSON.parse(
          (event as MessageEvent<string>).data,
        ) as Partial<StreamOpening> | null;
      } catch {
        frame = null;
      }
      const covered = callbacks.covered;
      if (
        !covered ||
        typeof frame?.mark !== "string" ||
        (frame.queue !== undefined && typeof frame.queue !== "string") ||
        (frame.capacity !== undefined && typeof frame.capacity !== "string")
      ) {
        reread();
        return;
      }
      firstOpen = "checking";
      capacityProven = frame.capacity !== undefined;
      covered({
        mark: frame.mark,
        ...(frame.queue === undefined ? {} : { queue: frame.queue }),
        ...(frame.capacity === undefined ? {} : { capacity: frame.capacity }),
      }).then(
        (proven) => {
          if (!current() || firstOpen !== "checking") return;
          if (!proven) {
            reread();
            return;
          }
          firstOpen = "none";
          skipped = true;
          // Context samples have no mark; their first revision is reported.
          if (heldContext) {
            heldContext = false;
            callbacks.context?.();
          }
          if (heldCapacity) {
            heldCapacity = false;
            callbacks.capacity?.();
          }
        },
        () => {
          if (current() && firstOpen === "checking") reread();
        },
      );
    });
    connection.addEventListener("queue", (event) => {
      if (!current()) return;
      // An older server sends no `opened` frame: re-read as before.
      if (firstOpen === "waiting") reread();
      let revision: unknown;
      try {
        revision = (
          JSON.parse((event as MessageEvent<string>).data) as {
            revision?: unknown;
          }
        ).revision;
      } catch {
        revision = undefined;
      }
      if (typeof revision !== "string") {
        // No revision to compare (older server): always refresh.
        callbacks.ready();
        return;
      }
      const known = queueRevision;
      queueRevision = revision;
      const opening = !queueOpened;
      queueOpened = true;
      if (known === revision) return;
      // Each connection's first revision is covered by the re-read on open.
      if (!opening) callbacks.ready();
    });
    connection.addEventListener("context", (event) => {
      if (!current()) return;
      let revision: unknown;
      try {
        revision = (
          JSON.parse((event as MessageEvent<string>).data) as {
            revision?: unknown;
          }
        ).revision;
      } catch {
        revision = undefined;
      }
      if (typeof revision !== "string") {
        callbacks.context?.();
        return;
      }
      const known = contextRevision;
      contextRevision = revision;
      if (known === revision) return;
      // As with the queue: the first connection's first revision is covered
      // by the re-read on open, if there is one (C-1008).
      if (known !== undefined || resumed || skipped) callbacks.context?.();
      else if (firstOpen !== "none") heldContext = true;
    });
    connection.addEventListener("capacity", (event) => {
      if (!current()) return;
      let revision: unknown;
      try {
        revision = JSON.parse((event as MessageEvent<string>).data)?.revision;
      } catch {
        return;
      }
      if (typeof revision !== "string") return;
      const known = capacityRevision;
      capacityRevision = revision;
      const opening = !capacityOpened;
      capacityOpened = true;
      if (known === revision) return;
      if (!opening) {
        callbacks.capacity?.();
        return;
      }
      // C-1008: an opening revision the proof did not compare is reported
      // once the re-read on open is known to be skipped.
      if (capacityProven) return;
      if (skipped) callbacks.capacity?.();
      else if (firstOpen !== "none") heldCapacity = true;
    });
    connection.addEventListener("change", (event) => {
      if (!current()) return;
      let change: Partial<ProjectChange>;
      try {
        change = JSON.parse(
          (event as MessageEvent<string>).data,
        ) as Partial<ProjectChange>;
      } catch {
        return;
      }
      if (
        !change ||
        typeof change.stream !== "string" ||
        !/^(project|C-[1-9][0-9]*)$/u.test(change.stream) ||
        typeof change.seq !== "number" ||
        !Number.isSafeInteger(change.seq) ||
        change.seq <= 0 ||
        typeof change.type !== "string"
      )
        return;
      if (change.seq <= (seen.get(change.stream) ?? 0)) return;
      seen.set(change.stream, change.seq);
      callbacks.change({
        stream: change.stream,
        seq: change.seq,
        type: change.type,
      });
    });
    const lost = () => {
      if (!current()) return;
      source = undefined;
      connection.close();
      reconnect();
    };
    connection.addEventListener("error", lost);
    // The server is restarting: drop this connection now and reconnect to the
    // next server, without a page reload.
    connection.addEventListener("shutdown", lost);
  }
  connect(false);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    source?.close();
    source = undefined;
  };
}
