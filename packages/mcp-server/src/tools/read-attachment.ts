import {
  type Attachment,
  type AttachmentId,
  type AttachmentStore,
  referenceReadScope,
} from "@cardigan/domain";
import { z } from "zod";
import { verifyArtifact } from "../artifact-files.js";
import {
  formatAttachmentLimit,
  MAX_STORED_ATTACHMENT_BYTES,
} from "../attachment-limits.js";
import {
  attachmentPreview,
  MAX_ATTACHMENT_PAGE_BYTES,
  resolveAttachmentInlineBytes,
} from "../attachment-preview.js";
import { hashAttachmentFile } from "../attachment-stream.js";
import { openAttachmentFile, sha256 } from "../attachments.js";
import { AUDIO_SNIFF_BYTES, isAudioMime, sniffAudio } from "../audio-format.js";
import { ToolError } from "../errors.js";
import {
  isVideoMime,
  sniffVideo,
  VIDEO_EXTENSIONS,
  VIDEO_SNIFF_BYTES,
} from "../video-format.js";
import {
  auditReferenceRead,
  referenceCard,
  safeReferenceQuery,
} from "./reference-read.js";
import { defineTool, type ToolContext } from "./types.js";

const metadata = z.object({
  sha256: z
    .string()
    .length(64)
    .regex(/^[a-f0-9]{64}$/u),
  size: z.number().int().min(0).max(MAX_STORED_ATTACHMENT_BYTES),
  // MIME is uploader-supplied metadata, not content sniffing. Preserve valid
  // parameters (e.g. text/plain; charset=utf-8), but reject control characters.
  mime: z
    .string()
    .max(1024)
    .refine((value) => !/[^\x20-\x7e]/u.test(value))
    .regex(/^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+(?:;[\x20-\x7e]+)?$/u),
});

export function accessibleAttachment(id: AttachmentId, context: ToolContext) {
  if (!context.identity.actor.allowed_tools.includes("read_attachment"))
    throw ToolError.forbiddenTool("read_attachment");
  const { store, identity } = context;
  const attachment = safeReferenceQuery(() =>
    store.uow.read((tx) => tx.attachments.get(identity.actor.project_id, id)),
  );
  const missing = () => ToolError.notFound("Attachment not found");
  if (!attachment || attachment.streamed_artifact?.expired) throw missing();
  try {
    const read = safeReferenceQuery(() =>
      store.uow.read((tx) => referenceCard(tx, context, attachment.card_id)),
    );
    if (read.access !== "full") throw missing();
    const bound = safeReferenceQuery(() =>
      store.uow.read((tx) => {
        const target = attachment.attach_to;
        if (target.kind === "timeline_entry") {
          const entry = tx.timeline.get(identity.actor.project_id, target.id);
          if (!entry || entry.card_id !== attachment.card_id) return false;
          const project = identity.actor.project_id;
          const scope = referenceReadScope(
            {
              project_id: project,
              cards: tx.cards.list(project),
              work_items: tx.work_items.list(project),
              project_preferences: tx.project_preferences?.list(project) ?? [],
            },
            read.assignment,
          );
          const delivery =
            entry.delivery_id === undefined
              ? undefined
              : tx.deliveries.get(project, entry.delivery_id);
          return (
            (entry.work_item_id === undefined ||
              scope.workItem(entry.work_item_id)) &&
            (entry.delivery_id === undefined ||
              (delivery !== undefined &&
                scope.workItem(delivery.work_item_id))) &&
            (entry.decision_id === undefined ||
              scope.decision(tx.decisions.get(project, entry.decision_id))) &&
            (entry.human_action_id === undefined ||
              scope.humanAction(
                tx.human_actions.get(project, entry.human_action_id),
              ))
          );
        }
        if (target.kind === "decision" || target.kind === "human_action") {
          // C-899: a file uploaded to a decision or human action is readable
          // exactly when that record of the same card is.
          const project = identity.actor.project_id;
          const scope = referenceReadScope(
            {
              project_id: project,
              cards: tx.cards.list(project),
              work_items: tx.work_items.list(project),
              project_preferences: tx.project_preferences?.list(project) ?? [],
            },
            read.assignment,
          );
          if (target.kind === "decision") {
            const q = tx.decisions.get(project, target.id);
            return q?.card_id === attachment.card_id && scope.decision(q);
          }
          const action = tx.human_actions.get(project, target.id);
          return (
            action?.card_id === attachment.card_id && scope.humanAction(action)
          );
        }
        const delivery = tx.deliveries.get(
          identity.actor.project_id,
          target.id,
        );
        return (
          delivery !== undefined &&
          tx.work_items.get(identity.actor.project_id, delivery.work_item_id)
            ?.card_id === attachment.card_id
        );
      }),
    );
    if (!bound) throw missing();
  } catch (error) {
    // Unreadable, foreign and missing attachments are indistinguishable.
    if (error instanceof ToolError && error.code === "not_found")
      throw missing();
    throw error;
  }
  return attachment;
}

/** Shared by bounded MCP previews and the authenticated binary download. */
export async function readVerifiedAttachment(
  attachment: ReturnType<typeof accessibleAttachment>,
  attachments: Pick<AttachmentStore, "get">,
  context: ToolContext,
) {
  if (!metadata.safeParse(attachment).success)
    throw ToolError.validation(
      `Invalid attachment metadata or size exceeds ${formatAttachmentLimit(MAX_STORED_ATTACHMENT_BYTES)}`,
    );
  let content: Uint8Array | undefined;
  try {
    // Authorization and metadata validation precede all blob IO.
    content = await attachments.get(attachment.sha256);
  } catch {
    throw ToolError.validation(
      "Stored attachment could not be read or verified",
    );
  }
  try {
    context.revalidateToken?.();
  } catch {
    throw new ToolError("unauthorized", "Token 已失效。");
  }
  const assignment = safeReferenceQuery(() =>
    context.store.uow.read((tx) =>
      tx.assignments.get(
        context.identity.actor.project_id,
        context.identity.assignment.id,
      ),
    ),
  );
  if (assignment?.status !== "active")
    throw new ToolError("unauthorized", "Assignment is no longer active");
  const current = accessibleAttachment(attachment.id, {
    ...context,
    identity: { ...context.identity, assignment },
  });
  if (
    current.card_id !== attachment.card_id ||
    current.sha256 !== attachment.sha256 ||
    current.size !== attachment.size ||
    current.mime !== attachment.mime ||
    current.original_filename !== attachment.original_filename ||
    JSON.stringify(current.attach_to) !== JSON.stringify(attachment.attach_to)
  )
    throw ToolError.notFound("Attachment not found");
  if (!content) throw ToolError.notFound("Attachment not found");
  if (
    content.byteLength !== attachment.size ||
    sha256(content) !== attachment.sha256
  )
    throw ToolError.validation("Stored attachment size or checksum mismatch");
  const read = safeReferenceQuery(() =>
    context.store.uow.read((tx) =>
      referenceCard(tx, context, attachment.card_id),
    ),
  );
  auditReferenceRead(context, [attachment.card_id], "read_attachment");
  return { attachment, content, provenance: read.provenance };
}

/** Token and Assignment are still valid after slow IO (same as the blob read). */
export function revalidate(context: ToolContext) {
  try {
    context.revalidateToken?.();
  } catch {
    throw new ToolError("unauthorized", "Token 已失效。");
  }
  const assignment = safeReferenceQuery(() =>
    context.store.uow.read((tx) =>
      tx.assignments.get(
        context.identity.actor.project_id,
        context.identity.assignment.id,
      ),
    ),
  );
  if (assignment?.status !== "active")
    throw new ToolError("unauthorized", "Assignment is no longer active");
  return assignment;
}

/** How an Agent sees frames: on its own worker, never on the host (C-683). */
export const VIDEO_FRAMES_GUIDE =
  'Frames are made on your own worker, never on the host: "${CARDIGAN_NODE:-node}" "$CARDIGAN_AGENT_TOOLS/download-attachment.mjs" <configured Card MCP URL> <attachment id> <new local file> --frames <new directory> [--every <seconds> | --at <s,s,...>] [--max <n>] [--width <px>] saves the verified video and JPEG frames there (default 6 spread over the video). It needs ffmpeg on the worker and says so when it is missing.';

/**
 * C-683: a video never loads into memory and is never decoded on the host.
 * The reply carries what the uploader measured (duration, resolution,
 * codecs), the container its first bytes show, and how to take frames on
 * the Agent's own worker. The bytes themselves are a streamed download.
 */
async function readVideo(
  a: ReturnType<typeof accessibleAttachment>,
  context: ToolContext,
  dataDir: string,
  verify: string | undefined,
) {
  if (verify !== undefined) {
    if (
      verify !== a.sha256 ||
      !(await hashAttachmentFile(dataDir, a.sha256, a.size))
    )
      throw ToolError.validation("Attachment sha256 mismatch");
  }
  // Only the first bytes: enough to name the container, no decoding.
  let container: string | null = null;
  const file = await openAttachmentFile(dataDir, a.sha256, a.size).catch(
    () => undefined,
  );
  if (file) {
    try {
      const head = Buffer.alloc(VIDEO_SNIFF_BYTES);
      const { bytesRead } = await file.read(head, 0, head.length, 0);
      const found = sniffVideo(head.subarray(0, bytesRead));
      container =
        found === "webm"
          ? "webm"
          : found === "iso"
            ? (VIDEO_EXTENSIONS[a.mime.toLowerCase()] ?? "mp4")
            : null;
    } finally {
      await file.close();
    }
  }
  const assignment = revalidate(context);
  accessibleAttachment(a.id, {
    ...context,
    identity: { ...context.identity, assignment },
  });
  const read = context.store.uow.read((tx) =>
    referenceCard(tx, context, a.card_id),
  );
  auditReferenceRead(context, [a.card_id], "read_attachment");
  const {
    poster_sha256: _poster,
    poster_size: _posterSize,
    ...measured
  } = a.video ?? {};
  return {
    ...(verify ? { verified: true } : {}),
    ...read.provenance,
    attachment_id: a.id,
    card_id: a.card_id,
    attach_to: a.attach_to,
    filename: a.original_filename,
    size: a.size,
    mime: a.mime,
    sha256: a.sha256,
    content_mode: "metadata",
    video: {
      container,
      duration_seconds: measured.duration_seconds ?? null,
      width: measured.width ?? null,
      height: measured.height ?? null,
      video_codec: measured.video_codec ?? null,
      audio_codec: measured.audio_codec ?? null,
      has_poster: a.video?.poster_sha256 !== undefined,
    },
    frames: VIDEO_FRAMES_GUIDE,
    download: {
      method: "GET",
      query: { attachment_id: a.id },
      instructions:
        "Stream from the configured MCP URL with this query and the current Bearer. Check the downloaded SHA-256.",
    },
  };
}

/**
 * C-967: what the uploader recorded about an audio file (duration, sample
 * rate, channels) and the format its first bytes show. The host never
 * decodes audio; a field the uploader did not record is null.
 */
function audioFacts(
  a: Pick<Attachment, "audio">,
  content: Uint8Array,
): {
  readonly format: string | null;
  readonly duration_seconds: number | null;
  readonly sample_rate: number | null;
  readonly channels: number | null;
} {
  return {
    format: sniffAudio(content.subarray(0, AUDIO_SNIFF_BYTES)) ?? null,
    duration_seconds: a.audio?.duration_seconds ?? null,
    sample_rate: a.audio?.sample_rate ?? null,
    channels: a.audio?.channels ?? null,
  };
}

export function readAttachmentTool(
  attachments: Pick<AttachmentStore, "get">,
  inlineBytes?: number,
  dataDir?: string,
) {
  const threshold = resolveAttachmentInlineBytes(inlineBytes);
  return defineTool({
    name: "read_attachment",
    description:
      "Read verified attachment metadata. Binary files and text above the host inline threshold (default 64 KiB) omit content and include authenticated download instructions. Small UTF-8 text retains base64 file. Explicit byte offset/limit pages UTF-8 text (max 65536 bytes); follow next_offset. For a streamed artifact supply verify_sha256 to rehash stored bytes. A video returns the duration, resolution and codecs its uploader measured and how to take frames on your own worker (never on the host); audio (wav, ogg, mp3) returns the duration, sample rate and channels its uploader recorded. Metadata alone is not evidence review.",
    input: z.object({
      attachment_id: z.string().min(1),
      verify_sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .optional(),
      offset: z
        .number()
        .int()
        .min(0)
        .max(MAX_STORED_ATTACHMENT_BYTES)
        .optional()
        .describe(
          "UTF-8 byte offset at a character boundary; omitted means zero when paging.",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_ATTACHMENT_PAGE_BYTES)
        .optional()
        .describe("Maximum bytes in a text page (default/max 65536)."),
    }),
    handler: async (
      { attachment_id, offset, limit, verify_sha256 },
      context,
    ) => {
      const a = accessibleAttachment(attachment_id as AttachmentId, context);
      if (!a.streamed_artifact && isVideoMime(a.mime)) {
        if (offset !== undefined || limit !== undefined)
          throw ToolError.validation("Videos do not support text pages");
        return readVideo(
          a,
          context,
          dataDir ?? process.env.CARDIGAN_DATA_DIR ?? ".data",
          verify_sha256,
        );
      }
      if (a.streamed_artifact) {
        if (offset !== undefined || limit !== undefined)
          throw ToolError.validation(
            "Streamed artifacts do not support text pages",
          );
        if (verify_sha256) {
          await verifyArtifact(dataDir, a, verify_sha256);
          accessibleAttachment(a.id, context);
        }
        const read = context.store.uow.read((tx) =>
          referenceCard(tx, context, a.card_id),
        );
        auditReferenceRead(context, [a.card_id], "read_attachment");
        return {
          ...read.provenance,
          attachment_id: a.id,
          card_id: a.card_id,
          run_id: a.streamed_artifact.run_id,
          attach_to: a.attach_to,
          filename: a.original_filename,
          size: a.size,
          mime: a.mime,
          sha256: a.sha256,
          verified: !!verify_sha256,
          content_mode: "metadata",
          download: {
            method: "GET",
            query: { attachment_id: a.id },
            instructions:
              "Stream from the configured MCP URL with this query and the current Bearer. Check the downloaded SHA-256.",
          },
        };
      }

      const { attachment, content, provenance } = await readVerifiedAttachment(
        a,
        attachments,
        context,
      );
      if (verify_sha256 && verify_sha256 !== attachment.sha256)
        throw ToolError.validation("Attachment sha256 mismatch");
      return {
        ...(verify_sha256 ? { verified: true } : {}),
        ...provenance,
        ...attachmentPreview(attachment, content, threshold, { offset, limit }),
        ...(isAudioMime(attachment.mime)
          ? { audio: audioFacts(attachment, content) }
          : {}),
      };
    },
  });
}
