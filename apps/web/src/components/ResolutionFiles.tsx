import { MAX_RESOLUTION_ATTACHMENTS } from "@cardigan/domain";
import { type ReactNode, useRef, useState } from "react";
import { type CardiganClient, describeWriteError } from "../api.js";
import {
  attachmentRefKind,
  checkUpload,
  type FileProblem,
  fileDropPlaceholder,
  fileLabel,
  formatBytes,
  UPLOAD_ACCEPT,
} from "../attachment-refs.js";
import { type UploadableFile, uploadChosenFile } from "../attachment-upload.js";
import { uploadPercent } from "./CommentBox.js";
import { LargeFileRoute } from "./LargeFileRoute.js";
import { FileChip, FileChipList, FileProblems } from "./ui/file-chip.js";
import { FilePicker } from "./ui/file-picker.js";

/** C-900: the record a file is uploaded to before the answer names it. */
export interface ResolutionTarget {
  readonly kind: "decision" | "human_action";
  readonly id: string;
}

interface ChosenFile extends UploadableFile {
  /** Local, stable across retries: part of the answer's idempotency input. */
  readonly id: string;
  readonly name: string;
  readonly idempotencyKey: string;
  /** The attachment this file became; a retry skips it. */
  readonly uploaded?: string;
  /** Queued or being sent. */
  readonly sending?: boolean;
  /** C-683: bytes of a video the server has, while it is being sent. */
  readonly sent?: number | undefined;
  /** Why the last attempt failed; the next submit retries it. */
  readonly failed?: string | undefined;
}

/** A file the answer could not take because its upload failed. */
export class ResolutionUploadError extends Error {
  override name = "ResolutionUploadError";
}

export interface ResolutionFiles {
  /** Local ids of the chosen files, in order (for idempotency inputs). */
  readonly key: readonly string[];
  /** Some file is still queued or being sent: the answer waits. */
  readonly uploading: boolean;
  /**
   * Waits for the uploads in flight, retries the failed ones (same keys, so
   * nothing is stored twice) and resolves to the attachment ids in order;
   * rejects with the failure when a file still could not be uploaded.
   */
  ensure(): Promise<readonly string[]>;
  /** After the answer was recorded: start over with no files. */
  reset(): void;
  /** Upload button, chosen files and refusals; null without a card. */
  readonly node: ReactNode;
  /**
   * C-941: the answer's text box takes pasted images and dropped files as the
   * upload button does, and says so in its placeholder; none without a card.
   */
  readonly onFiles: ((files: File[]) => void) | undefined;
  readonly placeholder: string | undefined;
}

/**
 * C-900: files given with a decision answer or a human action completion
 * (C-899). A chosen file is uploaded right away to the decision or action
 * (`attach_to`), one at a time, through the comment box's upload; the answer
 * then names the uploaded ids. Nothing is kept across a reload: leaving drops
 * the choice. A failure stays on the file for the next submit to retry.
 */
export function useResolutionFiles({
  client,
  projectId,
  cardId,
  target,
  disabled = false,
}: {
  readonly client: CardiganClient;
  readonly projectId: string;
  /** A project-level decision or action has no card and takes no files. */
  readonly cardId: string | null | undefined;
  readonly target: ResolutionTarget;
  /** The answer is being sent: no new files, none removed. */
  readonly disabled?: boolean;
}): ResolutionFiles {
  // Files belong to the record they were uploaded to: when the form moves on
  // to another decision or action, its files are not offered there.
  const owner = JSON.stringify([projectId, cardId, target.kind, target.id]);
  const latest = useRef(new Map<string, readonly ChosenFile[]>());
  const [, rendered] = useState(0);
  const [problemsOf, setProblems] = useState<{
    readonly owner: string;
    readonly list: readonly FileProblem[];
  }>();
  const queue = useRef<Promise<void>>(Promise.resolve());
  const listOf = (of: string) => latest.current.get(of) ?? [];
  const files = listOf(owner);
  const problems = problemsOf?.owner === owner ? problemsOf.list : [];
  const commit = (
    of: string,
    next: (current: readonly ChosenFile[]) => ChosenFile[],
  ) => {
    const list = next(listOf(of));
    if (list.length) latest.current.set(of, list);
    else latest.current.delete(of);
    rendered((count) => count + 1);
  };
  const patch = (of: string, id: string, change: Partial<ChosenFile>) =>
    commit(of, (current) =>
      current.map((file) => (file.id === id ? { ...file, ...change } : file)),
    );

  const send = async (id: string) => {
    const of = owner;
    const file = listOf(of).find((item) => item.id === id);
    if (!file || file.uploaded || !cardId) return;
    patch(of, id, { sending: true, failed: undefined });
    try {
      const uploaded = await uploadChosenFile(
        client,
        projectId,
        cardId,
        file,
        { attach_to: { kind: target.kind, id: target.id } },
        file.idempotencyKey,
        (progress) => patch(of, id, progress),
      );
      patch(of, id, { uploaded, sending: false, sent: undefined });
    } catch (cause) {
      patch(of, id, {
        sending: false,
        sent: undefined,
        failed: describeWriteError(
          cause,
          "上传可能已经成功，重试不会重复上传。",
        ),
      });
    }
  };
  const enqueue = (ids: readonly string[]) => {
    const run = queue.current.then(async () => {
      for (const id of ids) await send(id);
    });
    queue.current = run;
    return run;
  };

  const add = (chosen: readonly File[]) => {
    if (disabled) return;
    const accepted: ChosenFile[] = [];
    const rejected: FileProblem[] = [];
    let room = MAX_RESOLUTION_ATTACHMENTS - files.length;
    for (const file of chosen) {
      const checked = checkUpload(file, {
        maxBytes: client.attachmentMaxBytes?.() ?? null,
        videoMaxBytes: client.videoMaxBytes?.() ?? null,
        video: !!client.uploadVideo,
      });
      if (checked.mime === undefined)
        rejected.push({
          name: fileLabel(file),
          reason: checked.reason,
          ...(checked.oversize ? { oversize: true } : {}),
        });
      else if (room <= 0)
        rejected.push({
          name: fileLabel(file),
          reason: `一次最多带 ${MAX_RESOLUTION_ATTACHMENTS} 个附件`,
        });
      else {
        room -= 1;
        accepted.push({
          id: crypto.randomUUID(),
          idempotencyKey: crypto.randomUUID(),
          name: fileLabel(file),
          mime: checked.mime,
          file,
          sending: true,
        });
      }
    }
    setProblems({ owner, list: rejected });
    if (!accepted.length) return;
    commit(owner, (current) => [...current, ...accepted]);
    void enqueue(accepted.map((file) => file.id));
  };

  const ensure = async () => {
    await queue.current;
    await enqueue(
      listOf(owner)
        .filter((file) => !file.uploaded)
        .map((file) => file.id),
    );
    const now = listOf(owner);
    const failed = now.find((file) => !file.uploaded);
    if (failed)
      throw new ResolutionUploadError(
        `附件 ${failed.name} 上传失败：${failed.failed ?? "未上传"}`,
      );
    return now.flatMap((file) => (file.uploaded ? [file.uploaded] : []));
  };

  const reset = () => {
    commit(owner, () => []);
    setProblems(undefined);
  };

  const failures = files.flatMap((file) =>
    file.failed ? [{ name: file.name, reason: file.failed }] : [],
  );
  const node = cardId ? (
    <div className="ui-file-attach">
      <FilePicker
        label="上传附件"
        name={`上传附件 ${target.id}`}
        accept={UPLOAD_ACCEPT}
        disabled={disabled || files.length >= MAX_RESOLUTION_ATTACHMENTS}
        onFiles={add}
      />
      {files.length > 0 && (
        <FileChipList label={`${target.id} 的附件`}>
          {files.map((file) => (
            <FileChip
              key={file.id}
              name={file.name}
              size={chipSize(file)}
              kind={attachmentRefKind(file.mime)}
              removeDisabled={disabled || !!file.sending}
              onRemove={() =>
                commit(owner, (current) =>
                  current.filter((item) => item.id !== file.id),
                )
              }
            />
          ))}
        </FileChipList>
      )}
      <FileProblems
        problems={[...problems, ...failures]}
        oversize={<LargeFileRoute projectId={projectId} />}
      />
    </div>
  ) : null;

  return {
    key: files.map((file) => file.id),
    uploading: files.some((file) => file.sending),
    ensure,
    reset,
    node,
    onFiles: cardId ? add : undefined,
    placeholder: cardId
      ? fileDropPlaceholder(client.attachmentMaxBytes?.())
      : undefined,
  };
}

function chipSize(file: ChosenFile) {
  const size = formatBytes(file.file.size);
  if (file.sending)
    return file.sent !== undefined
      ? `${size} · ${uploadPercent(file.sent, file.file.size)}%`
      : `${size} · 上传中`;
  return file.failed ? `${size} · 未上传` : size;
}
