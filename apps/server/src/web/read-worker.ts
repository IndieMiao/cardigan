import { parentPort, workerData } from "node:worker_threads";
import type { ProjectId } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { readCardsPage } from "./cards-page.js";
import { readNeedsState } from "./needs-state.js";
import {
  type HostFacts,
  type HostFactsRequest,
  runWorkbenchRead,
  toReadError,
  type WorkbenchReadOp,
} from "./read-ops.js";

/**
 * C-644: one Workbench read worker. It owns a private, query-only connection
 * and its own caches; it never writes and never sees a session token. The pool
 * sends it one read at a time, so its queue lives on the Web thread.
 */
const port = parentPort;
if (!port) throw new Error("Workbench read worker requires its parent port");
const { dbPath } = workerData as { dbPath: string };
const store = Store.open({ dbPath, migrate: false });
store.database.exec("PRAGMA query_only = ON");
const asks = new Map<number, (facts: HostFacts) => void>();
let serial = 0;
let closing = false;
let current: Promise<void> | undefined;

function askHost(request: HostFactsRequest): Promise<HostFacts> {
  if (closing) return Promise.resolve({});
  const id = ++serial;
  return new Promise((resolve) => {
    asks.set(id, resolve);
    port?.postMessage({ kind: "host", id, request });
  });
}

async function read(id: number, op: WorkbenchReadOp) {
  const started = performance.now();
  try {
    const result = await runWorkbenchRead(store, op, askHost);
    if (!closing)
      port?.postMessage({
        kind: "done",
        id,
        result: {
          ...result,
          timings: {
            ...result.timings,
            read_worker: performance.now() - started,
          },
        },
      });
  } catch (error) {
    if (!closing)
      port?.postMessage({
        kind: "done",
        id,
        error: toReadError(error) ?? null,
      });
  }
}

/**
 * C-774: a fresh worker decodes its projects' history in slices of this many
 * events, then builds their command state once, so the first reads after a
 * restart do not each wait for a cold build. A read that arrives meanwhile
 * runs between slices (it reads the database itself, never a partial view).
 *
 * C-944: the pool sends every project, its own first: a card list reads the
 * run queue, which loads every project's command state, so warming only a
 * worker's own projects left the other projects to the first card list
 * (6 s in production, at any time after start). Projects this worker serves
 * (`pages`) also read one card page, so the queue and page indexes are warm
 * too. A marker after each request answers `warmed` once all before it are
 * done.
 */
const WARM_SLICE_ROWS = 5_000;
type WarmStep =
  | { readonly project: ProjectId; readonly page: boolean }
  | { readonly marker: number; readonly started: number };
const warming: WarmStep[] = [];
let warmScheduled = false;

function scheduleWarm() {
  if (warmScheduled || closing || !warming.length) return;
  warmScheduled = true;
  setImmediate(warmStep);
}

function warmStep() {
  warmScheduled = false;
  // Reads go first; the finished read schedules the next slice.
  if (closing || current) return;
  const step = warming[0];
  if (step === undefined) return;
  if ("marker" in step) {
    warming.shift();
    port?.postMessage({
      kind: "warmed",
      id: step.marker,
      ms: performance.now() - step.started,
    });
    scheduleWarm();
    return;
  }
  try {
    if (store.warmCommandEvents(step.project, WARM_SLICE_ROWS)) {
      readNeedsState(store, step.project);
      if (step.page) readCardsPage(store, step.project, WARM_PAGE);
      warming.shift();
    }
  } catch {
    // Best effort: the project's first read builds whatever is left.
    warming.shift();
  }
  scheduleWarm();
}

/** Any card page reads the run queue and every list it derives from. */
const WARM_PAGE = new URL("http://workbench.invalid/?view=summary&mode=board");

port.on("message", (message) => {
  if (message.kind === "warm") {
    const pages = new Set<string>(message.pages ?? []);
    for (const project of message.projects as string[])
      if (
        !warming.some((step) => "project" in step && step.project === project)
      )
        warming.push({
          project: project as ProjectId,
          page: pages.has(project),
        });
    warming.push({ marker: message.id, started: performance.now() });
    scheduleWarm();
    return;
  }
  if (message.kind === "host") {
    asks.get(message.id)?.(message.facts ?? {});
    asks.delete(message.id);
    return;
  }
  if (message.kind === "close") {
    closing = true;
    for (const resolve of asks.values()) resolve({});
    asks.clear();
    void Promise.resolve(current).finally(() => {
      store.close();
      port.close();
    });
    return;
  }
  if (message.kind !== "read" || closing) return;
  const request = read(message.id, message.op).finally(() => {
    if (current === request) current = undefined;
    scheduleWarm();
  });
  current = request;
});
