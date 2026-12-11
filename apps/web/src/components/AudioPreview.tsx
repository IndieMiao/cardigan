import type { AttachmentView } from "../api.js";
import { attachmentName } from "./AttachmentCaption.js";
import { AudioPlayer } from "./ui/audio-player.js";

/** C-967: an audio attachment (with or without recorded measurements). */
export const isAudio = (a: AttachmentView) => a.audio !== undefined;

/**
 * C-967: an audio file in the attachment tiles (card attachments, comments,
 * decisions): played in place, with its duration. C-971: the same one-row
 * player in a timeline system line (`compact`).
 */
export function AudioPreview({
  attachment,
  compact = false,
}: {
  attachment: AttachmentView;
  compact?: boolean;
}) {
  return (
    <AudioPlayer
      src={attachment.download_path}
      name={attachmentName(attachment)}
      duration={attachment.audio?.duration_seconds}
      compact={compact}
    />
  );
}
