import type { AttachmentTargetRef } from "../entities.js";
import type { AttachmentId, CardId } from "../ids.js";
import { type CommandDraft, ensure } from "./core.js";

/**
 * C-899: most files one decision answer or human action completion may give.
 * Adjustable here only; the per-file size and type limits are the ordinary
 * attachment upload limits.
 */
export const MAX_RESOLUTION_ATTACHMENTS = 10;

/** A pending decision or open human action a human may upload a file to first. */
export type ResolutionTarget = Extract<
  AttachmentTargetRef,
  { kind: "decision" | "human_action" }
>;

/**
 * C-899: the files a human gives while answering a decision or completing a
 * human action. Each must be a live attachment of the record's own card; one
 * uploaded to a decision or human action beforehand may only be named by that
 * same record. A project-level record has no card and so takes none.
 */
export function resolutionAttachments(
  d: CommandDraft,
  ids: readonly string[] | undefined,
  target: ResolutionTarget & { readonly card_id: CardId | undefined },
  /** Message kept for callers that already reported other-card files so. */
  otherCardMessage = "附件不属于这张卡片",
): readonly AttachmentId[] {
  if (!ids?.length) return [];
  const noun = target.kind === "decision" ? "拍板" : "待办";
  ensure(
    target.card_id !== undefined,
    "validation_failed",
    `全项目${noun}没有卡片，不能带附件`,
  );
  ensure(
    ids.length <= MAX_RESOLUTION_ATTACHMENTS,
    "validation_failed",
    `一次${noun}最多带 ${MAX_RESOLUTION_ATTACHMENTS} 个附件`,
  );
  ensure(new Set(ids).size === ids.length, "validation_failed", "附件编号重复");
  for (const id of ids) {
    const a = d.get("attachments", id);
    ensure(a.card_id === target.card_id, "validation_failed", otherCardMessage);
    ensure(
      !a.streamed_artifact?.expired,
      "validation_failed",
      `附件 ${id} 已过期清理，不能引用`,
    );
    ensure(
      (a.attach_to.kind !== "decision" &&
        a.attach_to.kind !== "human_action") ||
        (a.attach_to.kind === target.kind && a.attach_to.id === target.id),
      "validation_failed",
      `附件 ${id} 是为另一条拍板或待办上传的，不能在这里引用`,
    );
  }
  return ids as readonly AttachmentId[];
}
