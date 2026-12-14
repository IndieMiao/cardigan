/**
 * C-1008: a first stream connection skips its re-read on open only when the
 * reads on screen prove they already cover the window before it: every
 * project read carried an event mark at or past the stream's opening mark
 * (and the capacity view the stream's opening capacity revision). Anything
 * else — a write in between, a failed or unmarked read, a timeout, an older
 * server — keeps the re-read, and every reconnect re-reads as before.
 */
import { afterEach, expect, test, vi } from "vitest";
import { HttpCardiganClient } from "./api.js";
import {
  type StreamCallbacks,
  type StreamFactory,
  type StreamOpening,
  subscribeProject,
} from "./stream.js";

class Connection extends EventTarget {
  closed = false;
  constructor(readonly url: string) {
    super();
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data?: unknown) {
    this.dispatchEvent(
      data === undefined
        ? new Event(type)
        : new MessageEvent(type, { data: JSON.stringify(data) }),
    );
  }
}
function pool() {
  const all: Connection[] = [];
  const create: StreamFactory = (url) => {
    const c = new Connection(url);
    all.push(c);
    return c;
  };
  return {
    create,
    get last() {
      const c = all.at(-1);
      if (!c) throw new Error("No stream");
      return c;
    },
  };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
function callbacks(covered?: StreamCallbacks["covered"]) {
  return {
    change: vi.fn(),
    ready: vi.fn(),
    status: vi.fn(),
    context: vi.fn(),
    capacity: vi.fn(),
    ...(covered ? { covered: vi.fn(covered) } : {}),
  };
}
/** The frames a C-1008 server sends on a connection that starts at "now". */
function open(c: Connection, opening: StreamOpening = { mark: "5" }) {
  c.emit("open");
  c.emit("opened", opening);
  c.emit("queue", { revision: opening.queue ?? "q1" });
  c.emit("context", { revision: "x1" });
  if (opening.capacity) c.emit("capacity", { revision: opening.capacity });
}

afterEach(() => {
  vi.useRealTimers();
});

test("C-1008: a proven first connection does not re-read; a reconnect always does", async () => {
  const p = pool();
  const c = callbacks(async () => true);
  const stop = subscribeProject("p-1", c, p.create, 1);
  open(p.last, { mark: "7", capacity: "c1" });
  await flush();
  expect(c.covered).toHaveBeenCalledWith({ mark: "7", capacity: "c1" });
  expect(c.ready).not.toHaveBeenCalled();
  // The proof (here a stub; see the client tests below) compared the
  // opening mark, queue and capacity: their first frames need no re-read.
  expect(c.capacity).not.toHaveBeenCalled();
  // Context samples carry no mark: their first revision is reported.
  expect(c.context).toHaveBeenCalledTimes(1);
  // Later changes still arrive as usual.
  p.last.emit("queue", { revision: "q2" });
  expect(c.ready).toHaveBeenCalledTimes(1);

  // A disconnect: the reconnect re-reads on open and never asks for proof.
  p.last.emit("error");
  await new Promise((resolve) => setTimeout(resolve, 5));
  open(p.last, { mark: "9" });
  await flush();
  expect(c.ready).toHaveBeenCalledTimes(2);
  expect(c.covered).toHaveBeenCalledTimes(1);
  stop();
});

test("C-1008: an unproven first connection re-reads once, as before", async () => {
  const p = pool();
  const c = callbacks(async () => false);
  const stop = subscribeProject("p-1", c, p.create);
  open(p.last, { mark: "7", capacity: "c1" });
  await flush();
  expect(c.ready).toHaveBeenCalledTimes(1);
  // The re-read covers the opening revisions, context included.
  expect(c.capacity).not.toHaveBeenCalled();
  expect(c.context).not.toHaveBeenCalled();
  p.last.emit("context", { revision: "x2" });
  expect(c.context).toHaveBeenCalledTimes(1);
  stop();
});

test("C-1008: a failed proof, a malformed frame or an older server re-read on open", async () => {
  for (const variant of ["rejects", "malformed", "older"] as const) {
    const p = pool();
    const c = callbacks(async () => {
      if (variant === "rejects") throw new Error("lost");
      return true;
    });
    const stop = subscribeProject("p-1", c, p.create);
    p.last.emit("open");
    if (variant === "rejects") p.last.emit("opened", { mark: "1" });
    if (variant === "malformed") p.last.emit("opened", { mark: 1 });
    // An older server's first frame after the headers is the queue revision.
    p.last.emit("queue", { revision: "q1" });
    await flush();
    expect(c.ready, variant).toHaveBeenCalledTimes(1);
    if (variant !== "rejects")
      expect(c.covered, variant).not.toHaveBeenCalled();
    stop();
  }
});

test("C-1008: callers without a proof keep the old open behaviour", () => {
  const p = pool();
  const c = callbacks();
  const stop = subscribeProject("p-1", c, p.create);
  p.last.emit("open");
  expect(c.ready).toHaveBeenCalledTimes(1);
  p.last.emit("opened", { mark: "1" });
  p.last.emit("queue", { revision: "q1" });
  expect(c.ready).toHaveBeenCalledTimes(1);
  stop();
});

// ---- The client's proof: marks the server put on each project read ----

function server() {
  let mark = 5;
  let capacity = "c1";
  let queue = "q1";
  const pending: (() => void)[] = [];
  const calls: string[] = [];
  let hold = false;
  let fail: string | undefined;
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    // The mark is taken when the server begins the read.
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "X-Cardigan-Stream-Mark": String(mark),
    };
    if (path.endsWith("/execution/capacity"))
      headers["X-Cardigan-Capacity-Revision"] = capacity;
    // Reads that show queued runs carry the queue revision they began at.
    if (/\/api\/projects\/[^/]+\/(?:cards|execution)(?:\/|\?|$)/u.test(path))
      headers["X-Cardigan-Queue-Revision"] = queue;
    if (hold) await new Promise<void>((resolve) => pending.push(resolve));
    if (fail && path.endsWith(fail))
      return new Response(
        JSON.stringify({ error: { code: "internal", message: "x" } }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    return new Response(JSON.stringify({ agents: [] }), {
      status: 200,
      headers,
    });
  });
  return {
    fetch: fetch as unknown as typeof globalThis.fetch,
    calls,
    write() {
      mark += 1;
    },
    set queue(value: string) {
      queue = value;
    },
    set capacity(value: string) {
      capacity = value;
    },
    set hold(value: boolean) {
      hold = value;
    },
    set fail(value: string | undefined) {
      fail = value;
    },
    release() {
      for (const resolve of pending.splice(0)) resolve();
    },
    get mark() {
      return String(mark);
    },
  };
}
const noRetry = { delaysMs: [], readOverloadDelaysMs: [] };

test("C-1008: reads at or past the stream's mark cover it; a write in between does not", async () => {
  const s = server();
  const client = new HttpCardiganClient(s.fetch, undefined, noRetry);
  await client.preferences("p-1");
  await client.executionCapacity("p-1");
  // Nothing happened between the reads and the stream's cursors.
  expect(
    await client.streamCovered("p-1", {
      mark: s.mark,
      queue: "q1",
      capacity: "c1",
    }),
  ).toBe(true);
  // An event appended after the reads began, before the stream opened.
  s.write();
  expect(await client.streamCovered("p-1", { mark: s.mark, queue: "q1" })).toBe(
    false,
  );
  // Reading again past the event covers it again.
  await client.preferences("p-1");
  await client.executionCapacity("p-1");
  expect(await client.streamCovered("p-1", { mark: s.mark, queue: "q1" })).toBe(
    true,
  );
  // Another project's reads are not this project's proof.
  expect(await client.streamCovered("p-2", { mark: "0" })).toBe(true);
});

test("C-1008: a different capacity, a failed read or a read without a mark keeps the re-read", async () => {
  const s = server();
  const client = new HttpCardiganClient(s.fetch, undefined, noRetry);
  await client.executionCapacity("p-1");
  s.capacity = "c2";
  // The stream opened on a newer capacity than the one on screen.
  expect(
    await client.streamCovered("p-1", {
      mark: s.mark,
      queue: "q1",
      capacity: "c2",
    }),
  ).toBe(false);
  await client.executionCapacity("p-1");
  expect(
    await client.streamCovered("p-1", {
      mark: s.mark,
      queue: "q1",
      capacity: "c2",
    }),
  ).toBe(true);

  s.fail = "/preferences";
  await expect(client.preferences("p-1")).rejects.toThrow();
  expect(await client.streamCovered("p-1", { mark: s.mark, queue: "q1" })).toBe(
    false,
  );
  s.fail = undefined;
  await client.preferences("p-1");
  expect(await client.streamCovered("p-1", { mark: s.mark, queue: "q1" })).toBe(
    true,
  );
  expect(await client.streamCovered("p-1", { mark: "not a number" })).toBe(
    false,
  );
});

test("C-1008: a read still on its way is waited for before deciding", async () => {
  const s = server();
  const client = new HttpCardiganClient(s.fetch, undefined, noRetry);
  s.hold = true;
  const read = client.preferences("p-1");
  await flush();
  // The read began before this write; the stream opened after it.
  s.write();
  const proof = client.streamCovered("p-1", { mark: s.mark });
  let answered = false;
  void proof.then(() => {
    answered = true;
  });
  await flush();
  expect(answered).toBe(false);
  s.release();
  await read;
  expect(await proof).toBe(false);
});

test("C-1008: a read that never settles times out to a re-read", async () => {
  vi.useFakeTimers();
  const s = server();
  const client = new HttpCardiganClient(s.fetch, undefined, noRetry);
  s.hold = true;
  void client.preferences("p-1").catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  const proof = client.streamCovered("p-1", { mark: s.mark });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await proof).toBe(false);
  s.release();
});

test("C-1008: the client's own stream skips the first re-read only with proof", async () => {
  const s = server();
  const p = pool();
  const client = new HttpCardiganClient(s.fetch, p.create, noRetry);
  await client.preferences("p-1");
  const c = callbacks();
  const stop = client.subscribe("p-1", c);
  open(p.last, { mark: s.mark });
  await flush();
  expect(c.ready).not.toHaveBeenCalled();
  stop();

  // A change landed between the first reads and the stream: re-read.
  s.write();
  const again = callbacks();
  const stopAgain = client.subscribe("p-1", again);
  open(p.last, { mark: s.mark });
  await flush();
  expect(again.ready).toHaveBeenCalledTimes(1);
  stopAgain();
});

test("C-1008: a queue moved by another project's run keeps the re-read", async () => {
  const s = server();
  const client = new HttpCardiganClient(s.fetch, undefined, noRetry);
  // The capacity view is a queue-showing read (`/execution/...`).
  await client.executionCapacity("p-1");
  await client.preferences("p-1");
  // Same machine, other project: a run there is dispatched. This project's
  // event mark does not move, but its queue positions (and revision) do.
  expect(
    await client.streamCovered("p-1", {
      mark: s.mark,
      queue: "q2",
      capacity: "c1",
    }),
  ).toBe(false);
  // The stream on that queue: the full client re-reads on open.
  const p = pool();
  const streaming = new HttpCardiganClient(s.fetch, p.create, noRetry);
  await streaming.executionCapacity("p-1");
  const c = callbacks();
  const stop = streaming.subscribe("p-1", c);
  open(p.last, { mark: s.mark, queue: "q2", capacity: "c1" });
  await flush();
  expect(c.ready).toHaveBeenCalledTimes(1);
  stop();
  // A read that saw the opening queue is covered.
  s.queue = "q2";
  await client.executionCapacity("p-1");
  expect(
    await client.streamCovered("p-1", {
      mark: s.mark,
      queue: "q2",
      capacity: "c1",
    }),
  ).toBe(true);
  // Reads that show no queue (preferences) never block the proof on it.
  expect(await client.streamCovered("p-1", { mark: s.mark, queue: "q2" })).toBe(
    true,
  );
});

test("C-1008: a capacity revision the opening proof did not compare is reported", async () => {
  // The server had no capacity snapshot yet when the stream opened, so
  // `opened` carries none; the first capacity revision arrives later.
  for (const timing of ["after", "during"] as const) {
    const p = pool();
    let prove: (value: boolean) => void = () => {};
    const c = callbacks(
      () =>
        new Promise<boolean>((resolve) => {
          prove = resolve;
        }),
    );
    const stop = subscribeProject("p-1", c, p.create);
    p.last.emit("open");
    p.last.emit("opened", { mark: "5", queue: "q1" });
    p.last.emit("queue", { revision: "q1" });
    if (timing === "during") p.last.emit("capacity", { revision: "c1" });
    expect(c.capacity, timing).not.toHaveBeenCalled();
    prove(true);
    await flush();
    if (timing === "after") p.last.emit("capacity", { revision: "c1" });
    expect(c.ready, timing).not.toHaveBeenCalled();
    expect(c.capacity, timing).toHaveBeenCalledTimes(1);
    // Repeats of the same revision change nothing.
    p.last.emit("capacity", { revision: "c1" });
    expect(c.capacity, timing).toHaveBeenCalledTimes(1);
    stop();
  }
  // Unproven: the re-read on open covers it, as before.
  const p = pool();
  const c = callbacks(async () => false);
  const stop = subscribeProject("p-1", c, p.create);
  p.last.emit("open");
  p.last.emit("opened", { mark: "5", queue: "q1" });
  p.last.emit("capacity", { revision: "c1" });
  await flush();
  expect(c.ready).toHaveBeenCalledTimes(1);
  expect(c.capacity).not.toHaveBeenCalled();
  stop();
});
