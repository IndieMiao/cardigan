/**
 * C-1003: a streamed audio artifact (an Agent's raw artifact upload) plays in
 * place like an ordinary audio upload while it is kept: the view marks it as
 * audio everywhere the page shows attachments, and the download streams it
 * inline with ranges and the same headers. An expired one is unchanged.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Attachment, CardId, TimelineEntry } from "@cardigan/domain";
import { afterEach, expect, test } from "vitest";
import {
  oggOpusBytes,
  wavBytes,
} from "../../../../packages/mcp-server/test-support/audio-fixtures.js";
import { call, type WebHarness, webHarness } from "../../test-support/web.js";
import { project_id, seedWebProject } from "../../test-support/web-data.js";

const PASSWORD = "streamed-audio-password";
let h: WebHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
}, 30_000);

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const at = (suffix: string) => `/api/projects/${project_id}${suffix}`;

async function streamed(
  harness: WebHarness,
  id: string,
  mime: string,
  body: Buffer,
  extra: Partial<Attachment> & {
    expired?: boolean;
  } = {},
) {
  const { expired, ...rest } = extra;
  const blob_id = randomUUID();
  await mkdir(join(harness.dataDir, "artifacts"), { recursive: true });
  await writeFile(join(harness.dataDir, "artifacts", blob_id), body);
  harness.store.uow.run((tx) =>
    tx.attachments.put(project_id, {
      id: id as Attachment["id"],
      sha256: sha(body),
      mime,
      size: body.byteLength,
      card_id: "C-1" as CardId,
      uploaded_by: "assignment:A-1",
      storage_path: `artifacts/${blob_id}`,
      attach_to: {
        kind: "timeline_entry",
        id: "C-1#1" as TimelineEntry["id"],
      },
      kind: "artifact",
      streamed_artifact: {
        blob_id,
        run_id: "R-1" as never,
        created_at: "2026-12-01T00:00:00.000Z" as never,
        ...(expired
          ? {
              expired: {
                at: "2026-12-02T00:00:00.000Z" as never,
                reason: "age" as const,
              },
            }
          : {}),
      },
      ...rest,
    }),
  );
}

type View = { id: string; audio?: unknown; inline: boolean };

test("C-1003: a kept streamed audio artifact is audio on the card, decision and Needs You, and plays inline with ranges", async () => {
  h = await webHarness({ password: PASSWORD });
  seedWebProject(h.store, h.dataDir);
  const ogg = oggOpusBytes();
  const wav = wavBytes(0.1, 22050, 1);
  // S-1: an ogg without measurements (as SEN-C-811's Q-1288 files);
  // S-2: a wav with what the Agent measured; S-3: an ordinary upload's
  // twin for header comparison; S-4: declared ogg but not an Ogg file;
  // S-5: an expired ogg.
  await streamed(h, "S-1", "audio/ogg", ogg);
  await streamed(h, "S-2", "audio/wav", wav, {
    audio: { duration_seconds: 0.1, sample_rate: 22050, channels: 1 },
  });
  await streamed(h, "S-4", "audio/ogg", Buffer.from("<html>not ogg</html>"));
  await streamed(h, "S-5", "audio/ogg", ogg, { expired: true });
  h.store.uow.run((tx) => {
    // The ordinary upload the streamed one must match.
    tx.attachments.put(project_id, {
      id: "O-1" as Attachment["id"],
      sha256: sha(ogg),
      mime: "audio/ogg",
      size: ogg.byteLength,
      card_id: "C-1" as CardId,
      uploaded_by: "assignment:A-1",
      storage_path: `attachments/${sha(ogg)}`,
      attach_to: {
        kind: "timeline_entry",
        id: "C-1#1" as TimelineEntry["id"],
      },
      kind: "artifact",
    });
    const q = tx.decisions.get(project_id, "D-1" as never);
    if (!q) throw new Error("Missing seeded decision");
    tx.decisions.put(project_id, {
      ...q,
      attachment_ids: ["S-1", "S-2", "S-4", "S-5"] as Attachment["id"][],
    });
  });
  const blobDir = join(h.dataDir, "attachments");
  await mkdir(blobDir, { recursive: true });
  await writeFile(join(blobDir, sha(ogg)), ogg);
  const cookie = await h.login(PASSWORD);

  const audioOf = (views: readonly View[]) =>
    Object.fromEntries(
      views
        .filter((v) => /^[SO]-/u.test(v.id))
        .map((v) => [v.id, [v.inline, v.audio]]),
    );
  const detail = (await call(h.port, at("/cards/C-1"), { cookie })).json as {
    attachments: View[];
    decisions: { id: string; attachments: View[] }[];
  };
  // The card's attachments (shown on the page and in the timeline entry
  // they are attached to); an expired artifact is not listed.
  expect(audioOf(detail.attachments)).toEqual({
    "S-1": [false, {}],
    "S-2": [false, { duration_seconds: 0.1, sample_rate: 22050, channels: 1 }],
    "S-4": [false, {}],
    "O-1": [false, {}],
  });
  // The decision lists what it references, an expired one without a player.
  const decisionExpected = {
    "S-1": [false, {}],
    "S-2": [false, { duration_seconds: 0.1, sample_rate: 22050, channels: 1 }],
    "S-4": [false, {}],
    "S-5": [false, undefined],
  };
  expect(
    audioOf(detail.decisions.find((q) => q.id === "D-1")?.attachments ?? []),
  ).toEqual(decisionExpected);
  const needs = (await call(h.port, at("/needs-you"), { cookie })).json as {
    decisions: { id: string; attachments: View[] }[];
  };
  expect(
    audioOf(needs.decisions.find((q) => q.id === "D-1")?.attachments ?? []),
  ).toEqual(decisionExpected);

  // The whole file, inline, with the headers an ordinary audio upload gets.
  const whole = await call(h.port, at("/attachments/S-1"), { cookie });
  const ordinary = await call(h.port, at("/attachments/O-1"), { cookie });
  expect(whole.status).toBe(200);
  expect(ordinary.status).toBe(200);
  expect(whole.bytes.equals(ogg)).toBe(true);
  for (const [name, value] of [
    ["content-type", "audio/ogg"],
    ["content-disposition", 'inline; filename="S-1.ogg"'],
    ["cache-control", "private, no-store"],
    ["content-security-policy", "default-src 'none'; media-src 'self'"],
    ["x-content-type-options", "nosniff"],
    ["accept-ranges", "bytes"],
    ["content-length", String(ogg.byteLength)],
  ] as const) {
    expect(whole.headers[name], name).toBe(value);
    expect(ordinary.headers[name], name).toBe(value.replace("S-1", "O-1"));
  }
  // Seeking: one range, an open-ended range, a suffix and an unsatisfiable one.
  const part = await call(h.port, at("/attachments/S-1"), {
    cookie,
    headers: { range: "bytes=4-15" },
  });
  expect(part.status).toBe(206);
  expect(part.headers["content-range"]).toBe(`bytes 4-15/${ogg.byteLength}`);
  expect(part.headers["content-disposition"]).toBe(
    'inline; filename="S-1.ogg"',
  );
  expect(part.bytes.equals(ogg.subarray(4, 16))).toBe(true);
  const tail = await call(h.port, at("/attachments/S-2"), {
    cookie,
    headers: { range: "bytes=44-" },
  });
  expect(tail.status).toBe(206);
  expect(tail.headers["content-type"]).toBe("audio/wav");
  expect(tail.headers["content-range"]).toBe(
    `bytes 44-${wav.byteLength - 1}/${wav.byteLength}`,
  );
  expect(tail.bytes.equals(wav.subarray(44))).toBe(true);
  const suffix = await call(h.port, at("/attachments/S-1"), {
    cookie,
    headers: { range: "bytes=-10" },
  });
  expect(suffix.status).toBe(206);
  expect(suffix.bytes.equals(ogg.subarray(ogg.byteLength - 10))).toBe(true);
  const beyond = await call(h.port, at("/attachments/S-1"), {
    cookie,
    headers: { range: `bytes=${ogg.byteLength}-` },
  });
  expect(beyond.status).toBe(416);
  expect(beyond.headers["content-range"]).toBe(`bytes */${ogg.byteLength}`);

  // Content that is not the declared format stays the sandboxed download.
  const fake = await call(h.port, at("/attachments/S-4"), {
    cookie,
    headers: { range: "bytes=0-3" },
  });
  expect(fake.status).toBe(200);
  expect(fake.headers["content-type"]).toBe("application/octet-stream");
  expect(fake.headers["content-disposition"]).toMatch(/^attachment;/u);
  expect(fake.headers["content-security-policy"]).toBe(
    "default-src 'none'; sandbox",
  );
  expect(fake.headers["content-range"]).toBeUndefined();
  expect(fake.body).toBe("<html>not ogg</html>");

  // An expired artifact keeps its existing result.
  expect((await call(h.port, at("/attachments/S-5"), { cookie })).status).toBe(
    404,
  );
  // Sign-in is still required.
  expect((await call(h.port, at("/attachments/S-1"))).status).toBe(401);
});
