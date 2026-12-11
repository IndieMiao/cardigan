import type { CardiganClient, UploadAttachmentInput } from "./api.js";
import {
  isAudioType,
  isVideoType,
  toBase64,
  uploadFilename,
} from "./attachment-refs.js";
import { measureAudio } from "./audio-probe.js";
import { type MeasuredVideo, measureVideo } from "./video-probe.js";

/** A chosen file on its way to the attachment endpoint. */
export interface UploadableFile {
  readonly file: File;
  readonly mime: string;
  /** C-683: what the browser measured and drew, kept for a retry. */
  readonly measured?: MeasuredVideo;
  /** C-683: the video's resumable upload; a retry continues it. */
  readonly uploadId?: string;
}

/** What an upload learned on the way, for the form to keep for a retry. */
export type UploadProgress = Partial<
  Pick<UploadableFile, "measured" | "uploadId">
> & {
  /** C-683: bytes of the video the server has, while it is being sent. */
  readonly sent?: number;
};

/**
 * One chosen file sent to `POST /cards/:card/attachments` (C-615, C-683):
 * a video is measured and its cover drawn once, then sent in chunks (a retry
 * resumes it); an audio file (C-967) is measured and goes inline like any
 * other file. The comment box and the decision
 * and human action forms (C-900) share it; only where it attaches differs.
 */
export async function uploadChosenFile(
  client: CardiganClient,
  projectId: string,
  cardId: string,
  pending: UploadableFile,
  target: Pick<UploadAttachmentInput, "attach_to" | "ref_slot" | "note">,
  idempotencyKey: string,
  update: (progress: UploadProgress) => void,
): Promise<string> {
  const filename = uploadFilename(pending.file.name);
  const video = isVideoType(pending.mime);
  const measured = video
    ? (pending.measured ?? (await measureVideo(pending.file, pending.mime)))
    : undefined;
  if (measured && !pending.measured) update({ measured });
  // C-967: an audio file's duration, sample rate and channels.
  const audio = isAudioType(pending.mime)
    ? await measureAudio(pending.file, pending.mime)
    : undefined;
  const uploadId =
    video && client.uploadVideo
      ? await client.uploadVideo(projectId, pending.file, pending.mime, {
          uploadId: pending.uploadId,
          onStarted: (id) => update({ uploadId: id }),
          onProgress: (received) => update({ sent: received }),
        })
      : undefined;
  const receipt = await client.uploadAttachment(
    projectId,
    cardId,
    {
      ...(uploadId
        ? { upload_id: uploadId }
        : { file: await toBase64(pending.file) }),
      ...(measured && Object.keys(measured.video).length
        ? { video: measured.video }
        : {}),
      ...(measured?.poster ? { poster: measured.poster } : {}),
      ...(audio && Object.keys(audio).length ? { audio } : {}),
      ...(filename ? { original_filename: filename } : {}),
      ...(target.note?.trim() ? { note: target.note } : {}),
      mime: pending.mime,
      kind: "evidence",
      attach_to: target.attach_to,
      ...(target.ref_slot !== undefined ? { ref_slot: target.ref_slot } : {}),
    },
    idempotencyKey,
  );
  return receipt.id;
}
