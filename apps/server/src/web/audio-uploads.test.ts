import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  mp3Bytes,
  oggOpusBytes,
  wavBytes,
} from "../../../../packages/mcp-server/test-support/audio-fixtures.js";
import { type M4Cross, m4Cross } from "../../test-support/m4-cross.js";
import { resolveWebConfig } from "./config.js";
import { type RunningWebServer, startWebServer } from "./server.js";

/**
 * C-967: the Workbench attaches wav, ogg and mp3 as ordinary files with what
 * the browser measured, refuses content that is not the type, and streams
 * them back inline with ranges for the page's <audio> player.
 */
let s: M4Cross, web: RunningWebServer, cookie: string;
const password = "workbench audio password";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const path = (rest: string) => `/api/projects/${s.project.project_id}${rest}`;
const send = async (
  rest: string,
  init: { method?: string; body?: unknown; raw?: Buffer } = {},
  headers: Record<string, string> = {},
) => {
  const response = await fetch(web.url + path(rest), {
    method: init.method ?? "POST",
    headers: {
      cookie,
      origin: web.url,
      ...(init.raw
        ? { "content-type": "application/octet-stream" }
        : init.body === undefined
          ? {}
          : { "content-type": "application/json" }),
      ...headers,
    },
    ...(init.raw
      ? { body: init.raw }
      : init.body === undefined
        ? {}
        : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Binary responses are checked by the caller through `text`.
  }
  return { status: response.status, body, text, headers: response.headers };
};

beforeEach(async () => {
  s = await m4Cross();
  s.store().setWebPassword(password);
  web = await startWebServer({
    store: s.store(),
    dataDir: s.dataDir,
    config: resolveWebConfig({}, { port: 0, staticDir: s.root }),
  });
  const login = await fetch(`${web.url}/api/login`, {
    method: "POST",
    headers: { origin: web.url, "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] as string;
  await login.body?.cancel();
});
afterEach(async () => {
  await web?.close();
  await s?.close();
}, 30_000);

test("C-967: a Workbench audio file attaches with its measurements and plays back inline with ranges", async () => {
  const comment = await send(`/cards/${s.card.id}/comments`, {
    body: { body: "音效小样" },
  });
  const wav = wavBytes(0.25, 22050, 1);
  const attached = await send(`/cards/${s.card.id}/attachments`, {
    body: {
      file: wav.toString("base64"),
      original_filename: "命中.wav",
      mime: "audio/wav",
      kind: "evidence",
      attach_to: { kind: "timeline_entry", id: comment.body.id },
      audio: { duration_seconds: 0.25, sample_rate: 22050, channels: 1 },
    },
  });
  expect(attached).toMatchObject({
    status: 200,
    body: {
      mime: "audio/wav",
      size: wav.length,
      sha256: sha(wav),
      audio: { duration_seconds: 0.25, sample_rate: 22050, channels: 1 },
    },
  });
  // Without measurements (the browser could not read it) the view still
  // marks it as audio, so the page offers the player.
  const opus = oggOpusBytes();
  const bare = await send(`/cards/${s.card.id}/attachments`, {
    body: {
      file: opus.toString("base64"),
      mime: "audio/ogg",
      kind: "evidence",
      attach_to: { kind: "timeline_entry", id: comment.body.id },
    },
  });
  expect(bare.status).toBe(200);
  const detail = await send(`/cards/${s.card.id}`, { method: "GET" });
  const views = detail.body.attachments as {
    id: string;
    audio?: unknown;
    video?: unknown;
  }[];
  const download = path(`/attachments/${attached.body.id}`);
  expect(views.find((a) => a.id === attached.body.id)).toMatchObject({
    inline: false,
    thumbnail_path: null,
    download_path: download,
    audio: { duration_seconds: 0.25, sample_rate: 22050, channels: 1 },
  });
  expect(views.find((a) => a.id === bare.body.id)).toMatchObject({
    audio: {},
  });
  expect(views.find((a) => a.id === bare.body.id)).not.toHaveProperty("video");
  const whole = await fetch(web.url + download, { headers: { cookie } });
  expect(whole.headers.get("content-type")).toBe("audio/wav");
  expect(whole.headers.get("accept-ranges")).toBe("bytes");
  expect(whole.headers.get("content-disposition")).toMatch(
    /^inline; filename="attachment-\d+\.wav"$/u,
  );
  expect(Buffer.from(await whole.arrayBuffer()).equals(wav)).toBe(true);
  const part = await fetch(web.url + download, {
    headers: { cookie, range: "bytes=44-" },
  });
  expect(part.status).toBe(206);
  expect(Buffer.from(await part.arrayBuffer())).toEqual(wav.subarray(44));
});

test("C-967: Workbench audio uploads refuse content that is not the type and measurements on other files", async () => {
  const comment = await send(`/cards/${s.card.id}/comments`, {
    body: { body: "x" },
  });
  const attach = (body: object) =>
    send(`/cards/${s.card.id}/attachments`, {
      body: {
        kind: "evidence",
        attach_to: { kind: "timeline_entry", id: comment.body.id },
        ...body,
      },
    });
  expect(
    await attach({
      file: wavBytes(0.01).toString("base64"),
      mime: "audio/mpeg",
    }),
  ).toMatchObject({
    status: 400,
    body: {
      error: {
        code: "validation_failed",
        message:
          "File content is not mp3 audio; the extension or type does not match the content",
      },
    },
  });
  expect(
    await attach({
      file: Buffer.from("png").toString("base64"),
      mime: "image/png",
      audio: { channels: 2 },
    }),
  ).toMatchObject({ status: 400 });
  expect(
    await attach({
      file: mp3Bytes().toString("base64"),
      mime: "audio/mpeg",
      audio: { channels: 2, extra: 1 },
    }),
  ).toMatchObject({ status: 400 });
  expect(
    await attach({ file: mp3Bytes().toString("base64"), mime: "audio/mpeg" }),
  ).toMatchObject({ status: 200 });
});
