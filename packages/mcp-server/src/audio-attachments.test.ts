import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attachment } from "@cardigan/domain";
import { STANDING_ROLE_TOOLS } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  mp3Bytes,
  oggVorbisBytes,
  wavBytes,
} from "../test-support/audio-fixtures.js";
import { type RunningServer, startMcpServer } from "./server.js";
import {
  acceptingVerifierFor,
  card_id,
  NOW,
  project_id,
  seedProject,
} from "./test-support.js";

/**
 * C-967: Agents upload wav, ogg and mp3 as ordinary base64 attachments and
 * read back what the uploader recorded about them.
 */
let store: Store, server: RunningServer, client: Client;
let dataDir: string, bearer: string, sequence: number;
const target = {
  card_id,
  kind: "evidence",
  attach_to: { kind: "timeline_entry", id: "C-1#1" },
};
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const call = (name: string, args: object, key = `audio-${++sequence}`) =>
  client.callTool({ name, arguments: { idempotency_key: key, ...args } });
const read = (args: object) =>
  client.callTool({ name: "read_attachment", arguments: args });
const errorOf = (result: Awaited<ReturnType<typeof call>>) =>
  (result.structuredContent as { error?: { code: string; message: string } })
    .error;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "cardigan-audio-mcp-"));
  store = Store.open({ dbPath: ":memory:" });
  sequence = 0;
  const { assignment } = seedProject(store, {
    allowed_tools: STANDING_ROLE_TOOLS,
  });
  store.uow.run((tx) =>
    tx.runs.put(project_id, {
      id: tx.ids.next(project_id, "run"),
      assignment_id: assignment.id,
      trigger_event_id: tx.ids.nextEventId(),
      kind: "initial",
      status: "running",
      role_version: 1,
      model: "fixture-model",
      agent_cli_version: "1",
      outcome: null,
      summary: "",
    }),
  );
  server = await startMcpServer({
    store,
    deliveryVerifier: acceptingVerifierFor,
    dataDir,
    clock: { now: () => NOW },
    log: () => undefined,
  });
  const issued = store.issueToken({
    id: assignment.mcp_token_id,
    project_id,
    assignment_id: assignment.id,
    role: { role_version: 1, allowed_tools: STANDING_ROLE_TOOLS },
  });
  bearer = issued.token;
  client = new Client({ name: "audio-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    }),
  );
});
afterEach(async () => {
  await client.close();
  await server.close();
  store.close();
  await rm(dataDir, { recursive: true, force: true });
});

test("C-967: audio uploads as base64 with its measurements; read_attachment returns them as metadata", async () => {
  const wav = wavBytes(0.5, 22050, 1);
  const ok = await call("upload_attachment", {
    ...target,
    mime: "audio/wav",
    original_filename: "hit.wav",
    file: wav.toString("base64"),
    audio: { duration_seconds: 0.5, sample_rate: 22050, channels: 1 },
  });
  expect(ok.isError).not.toBe(true);
  const id = (ok.structuredContent as { id: string }).id;
  const recorded = store.uow.read((tx) =>
    tx.attachments.get(project_id, id as Attachment["id"]),
  );
  expect(recorded?.audio).toEqual({
    duration_seconds: 0.5,
    sample_rate: 22050,
    channels: 1,
  });
  const result = await read({ attachment_id: id });
  expect(result.isError).not.toBe(true);
  const reply = result.structuredContent as Record<string, unknown>;
  expect(reply).toMatchObject({
    attachment_id: id,
    mime: "audio/wav",
    size: wav.length,
    sha256: sha(wav),
    content_mode: "metadata",
    audio: {
      format: "wav",
      duration_seconds: 0.5,
      sample_rate: 22050,
      channels: 1,
    },
  });
  expect(reply).not.toHaveProperty("file");
  // Without measurements (e.g. an Agent with no ffprobe): nulls, same shape.
  const ogg = oggVorbisBytes();
  const bare = await call("upload_attachment", {
    ...target,
    mime: "audio/ogg",
    file: ogg.toString("base64"),
  });
  const bareId = (bare.structuredContent as { id: string }).id;
  expect(
    (await read({ attachment_id: bareId })).structuredContent,
  ).toMatchObject({
    audio: {
      format: "ogg",
      duration_seconds: null,
      sample_rate: null,
      channels: null,
    },
  });
});

test("C-967: audio whose content is not its type, or metadata on another type, is refused", async () => {
  const wrong = await call("upload_attachment", {
    ...target,
    mime: "audio/mpeg",
    file: wavBytes(0.01).toString("base64"),
  });
  expect(errorOf(wrong)).toMatchObject({
    code: "validation_failed",
    message:
      "File content is not mp3 audio; the extension or type does not match the content",
  });
  const misplaced = await call("upload_attachment", {
    ...target,
    mime: "image/png",
    file: Buffer.from("png bytes").toString("base64"),
    audio: { channels: 2 },
  });
  expect(errorOf(misplaced)).toMatchObject({ code: "validation_failed" });
  const mp3 = await call("upload_attachment", {
    ...target,
    mime: "audio/mpeg",
    file: mp3Bytes(44100, false, 32).toString("base64"),
    audio: { channels: 2, sample_rate: 44100 },
  });
  expect(mp3.isError).not.toBe(true);
  expect(mp3.structuredContent).toMatchObject({ mime: "audio/mpeg" });
});
