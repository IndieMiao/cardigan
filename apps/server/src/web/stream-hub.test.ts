/**
 * C-945: the queue and capacity revisions behind SSE are computed once per
 * project per poll, however many tabs keep a stream open; every connection
 * still sees a change within one poll.
 */
import { request as httpRequest } from "node:http";
import { afterEach, expect, test, vi } from "vitest";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";
import { SSE_POLL_MS } from "./stream.js";

const counts = vi.hoisted(() => ({
  queue: 0,
  capacityInputs: 0,
  rows: [] as unknown[],
}));
vi.mock(import("@cardigan/host"), async (original) => ({
  ...(await original()),
  readRunQueue: (() => {
    counts.queue += 1;
    return counts.rows;
  }) as never,
}));
vi.mock(import("./execution-capacity.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    executionCapacityInputs: (...args) => {
      counts.capacityInputs += 1;
      return actual.executionCapacityInputs(...args);
    },
  };
});

const PASSWORD = "correct horse battery";
let harness: WebHarness | undefined;

afterEach(async () => {
  vi.useRealTimers();
  counts.rows = [];
  await harness?.close();
  harness = undefined;
});

interface Opened {
  /** Resolves with the next revision of `event` (queue or capacity). */
  next(event: "queue" | "capacity"): Promise<string>;
  close(): void;
}

function openStream(port: number, cookie: string): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const frames = { queue: [] as string[], capacity: [] as string[] };
    const waiting = {
      queue: [] as ((revision: string) => void)[],
      capacity: [] as ((revision: string) => void)[],
    };
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: `/api/projects/${project_id}/stream`,
        agent: false,
        headers: { cookie, accept: "text/event-stream" },
      },
      (res) => {
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let index = buffer.indexOf("\n\n");
          while (index >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            for (const event of ["queue", "capacity"] as const) {
              if (!frame.startsWith(`event: ${event}\n`)) continue;
              const { revision } = JSON.parse(
                frame.slice(frame.indexOf("data: ") + 6),
              ) as { revision: string };
              const done = waiting[event].shift();
              if (done) done(revision);
              else frames[event].push(revision);
            }
            index = buffer.indexOf("\n\n");
          }
        });
        resolve({
          next: (event) => {
            const ready = frames[event].shift();
            return ready !== undefined
              ? Promise.resolve(ready)
              : new Promise((done) => waiting[event].push(done));
          },
          close: () => req.destroy(),
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Open `n` streams and wait for each one's opening revisions. */
async function openMany(n: number, cookie: string): Promise<Opened[]> {
  const port = harness?.port;
  if (port === undefined) throw new Error("no harness");
  const streams = await Promise.all(
    Array.from({ length: n }, () => openStream(port, cookie)),
  );
  await Promise.all(
    streams.map(async (stream) => {
      await stream.next("queue");
      await stream.next("capacity");
    }),
  );
  return streams;
}

/** Calls of the shared revision reads over `ticks` polls with `n` streams open. */
async function callsPerPolls(n: number, ticks: number) {
  const pollMs = 50;
  harness = await webHarness({
    password: PASSWORD,
    stream: { pollMs, heartbeatMs: 60_000 },
  });
  seedWebProject(harness.store, harness.dataDir);
  const cookie = await harness.login(PASSWORD);
  // Only the poll timers are faked; sockets and the opening reads stay real.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const streams = await openMany(n, cookie);
  counts.queue = 0;
  counts.capacityInputs = 0;
  vi.advanceTimersByTime(pollMs * ticks);
  const result = { queue: counts.queue, capacity: counts.capacityInputs };
  for (const stream of streams) stream.close();
  vi.useRealTimers();
  return result;
}

test("each poll reads the run queue and the capacity fingerprint once, for 1 or 10 streams", async () => {
  const one = await callsPerPolls(1, 5);
  await harness?.close();
  harness = undefined;
  const ten = await callsPerPolls(10, 5);
  expect(one).toEqual({ queue: 5, capacity: 5 });
  expect(ten).toEqual(one);
});

test("with the default poll, all ten streams see a queue or capacity change within a second", async () => {
  harness = await webHarness({
    password: PASSWORD,
    stream: { heartbeatMs: 60_000 },
  });
  seedWebProject(harness.store, harness.dataDir);
  const cookie = await harness.login(PASSWORD);
  const streams = await openMany(10, cookie);
  try {
    const within = async (event: "queue" | "capacity") => {
      const started = performance.now();
      const revisions = await Promise.all(streams.map((s) => s.next(event)));
      expect(performance.now() - started).toBeLessThan(2 * SSE_POLL_MS);
      expect(new Set(revisions).size).toBe(1);
      return revisions[0];
    };
    counts.rows = [{ project_id, run_id: "R-9", ahead: 1 }];
    expect(await within("queue")).toMatch(/^[0-9a-f]{16}$/u);

    const saved = await call(
      harness.port,
      `/api/projects/${project_id}/execution/capacity`,
      {
        cookie,
        method: "POST",
        body: JSON.stringify({ machine_id: "local", limit: 6 }),
        headers: {
          origin: `http://${harness.hostHeader}`,
          "idempotency-key": "hub-capacity",
          "content-type": "application/json",
        },
      },
    );
    expect(saved.status).toBe(200);
    expect(await within("capacity")).toMatch(/^[0-9a-f]{16}$/u);
  } finally {
    for (const stream of streams) stream.close();
  }
});
