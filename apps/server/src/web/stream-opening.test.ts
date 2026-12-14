/**
 * C-1008: the proof a first stream connection uses to skip its re-read on
 * open. Every project read carries the event mark taken as it began; a
 * connection that starts at "now" sends, before anything else, the mark its
 * cursors start from (and its opening capacity revision). Any event appended
 * between a read and the connection moves the connection's mark past the
 * read's, so the client re-reads.
 */
import { request as httpRequest } from "node:http";
import { expect, test } from "vitest";
import { call, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";

const PASSWORD = "stream-opening-password";

/** Open the stream and return its frames (event and data) as they arrive. */
function frames(
  port: number,
  cookie: string,
  query = "",
): Promise<{
  readonly list: { event: string; data: unknown }[];
  close(): void;
}> {
  return new Promise((resolve, reject) => {
    const list: { event: string; data: unknown }[] = [];
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: `/api/projects/${project_id}/stream${query}`,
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
            const event = /^event: (.+)$/mu.exec(frame)?.[1];
            const data = /^data: (.+)$/mu.exec(frame)?.[1];
            if (event)
              list.push({ event, data: data ? JSON.parse(data) : undefined });
            index = buffer.indexOf("\n\n");
          }
        });
        resolve({ list, close: () => req.destroy() });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++)
    await new Promise((done) => setTimeout(done, 5));
  expect(check()).toBe(true);
};

function comment(
  harness: Awaited<ReturnType<typeof webHarness>>,
  card_id: string,
) {
  harness.store.uow.run((tx) => {
    tx.events.append(project_id, {
      id: tx.ids.nextEventId(),
      card_id: card_id as never,
      seq: tx.ids.nextEventSequence(project_id, card_id as never),
      type: "comment_posted",
      actor: {
        kind: "human" as const,
        project_id,
        member_id: "M-1",
        project_role: "owner" as const,
        via: "cli" as const,
      },
      payload: {},
      created_at: new Date().toISOString(),
    });
  });
}

test("C-1008: reads and the stream's first frame carry comparable event marks", async () => {
  const harness = await webHarness({
    password: PASSWORD,
    stream: { pollMs: 20, heartbeatMs: 1000 },
  });
  try {
    seedWebProject(harness.store, harness.dataDir);
    const cookie = await harness.login(PASSWORD);
    const markOf = async (path: string) => {
      const read = await call(
        harness.port,
        `/api/projects/${project_id}${path}`,
        { cookie },
      );
      expect(read.status).toBe(200);
      return Number(read.headers["x-cardigan-stream-mark"]);
    };
    const before = await markOf("/needs-you/version");
    expect(Number.isSafeInteger(before)).toBe(true);
    expect(await markOf("/execution/capacity")).toBe(before);

    // Nothing written: the stream opens on the same mark, first of all.
    const first = await frames(harness.port, cookie);
    await until(() => first.list.length >= 2);
    expect(first.list[0]?.event).toBe("opened");
    const opened = first.list[0]?.data as {
      mark: string;
      queue?: string;
      capacity?: string;
    };
    expect(opened.mark).toBe(String(before));
    // Reads that show queued runs carry the queue revision the stream opens
    // on (queue positions also move with other projects' runs, which no
    // event of this project marks); other reads carry none.
    expect(opened.queue).toMatch(/^[0-9a-f]{16}$/u);
    for (const path of ["/cards", "/cards/C-1", "/execution/capacity"]) {
      const read = await call(
        harness.port,
        `/api/projects/${project_id}${path}`,
        { cookie },
      );
      expect(read.headers["x-cardigan-queue-revision"], path).toBe(
        opened.queue,
      );
    }
    expect(first.list.find((frame) => frame.event === "queue")?.data).toEqual({
      revision: opened.queue,
    });
    const version = await call(
      harness.port,
      `/api/projects/${project_id}/needs-you/version`,
      { cookie },
    );
    expect(version.headers["x-cardigan-queue-revision"]).toBeUndefined();
    // Its capacity revision is the one the capacity view answered with.
    const capacity = await call(
      harness.port,
      `/api/projects/${project_id}/execution/capacity`,
      { cookie },
    );
    expect(capacity.headers["x-cardigan-capacity-revision"]).toBe(
      opened.capacity,
    );
    expect(
      first.list.find((frame) => frame.event === "capacity")?.data,
    ).toEqual({ revision: opened.capacity });
    first.close();

    // An event appended after the read began: the next stream's mark is past
    // the read's, and a read begun after it catches up.
    comment(harness, "C-1");
    const second = await frames(harness.port, cookie);
    await until(() => second.list.length >= 1);
    const mark = Number(
      (second.list[0]?.data as { mark: string } | undefined)?.mark,
    );
    expect(mark).toBeGreaterThan(before);
    expect(await markOf("/needs-you/version")).toBe(mark);
    second.close();

    // A client resuming from explicit cursors gets no opening proof.
    const resumed = await frames(harness.port, cookie, "?after=C-1:1");
    await until(() => resumed.list.length >= 1);
    expect(resumed.list.some((frame) => frame.event === "opened")).toBe(false);
    resumed.close();
  } finally {
    await harness.close();
  }
});

test("C-1008: the event mark only grows and equal marks mean no event in between", () => {
  return (async () => {
    const harness = await webHarness({ password: PASSWORD });
    try {
      seedWebProject(harness.store, harness.dataDir);
      const mark = () =>
        harness.store.uow.read(() => harness.store.eventMark(project_id));
      const start = mark();
      expect(mark()).toBe(start);
      comment(harness, "C-1");
      const one = mark();
      expect(one).toBe(start + 1);
      comment(harness, "C-2");
      expect(mark()).toBe(one + 1);
      // Other projects' events never move this project's mark.
      harness.store.createProject({ id: "other-project" as never });
      harness.store.uow.run((tx) => {
        tx.events.append("other-project" as never, {
          id: tx.ids.nextEventId(),
          seq: tx.ids.nextEventSequence("other-project" as never, undefined),
          type: "comment_posted",
          actor: { kind: "system", project_id: "other-project" as never },
          payload: {},
          created_at: new Date().toISOString(),
        });
      });
      expect(mark()).toBe(one + 1);
      expect(
        harness.store.uow.read(() => harness.store.eventMark("nope" as never)),
      ).toBe(0);
    } finally {
      await harness.close();
    }
  })();
});
