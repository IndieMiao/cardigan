import type {
  Assignment,
  Attachment,
  Card,
  Delivery,
  DeliveryEvidence,
  WorkItem,
} from "../entities.js";
import type { Result } from "../errors.js";
import type { AttachmentId } from "../ids.js";
import type {
  AttachmentStore,
  DeliveryVerifier,
  ExperimentCapture,
} from "../ports.js";
import { isExperimentCard } from "../templates.js";
import { prepareAttachment, type StoredAttachment } from "./attachments.js";
import type { CommandDraft } from "./core.js";

/**
 * C-946: experiment commits are pinned in the central repository below this
 * prefix, one ref per producer work item, and kept for
 * {@link EXPERIMENT_REF_RETENTION_DAYS} days after the card ended.
 */
export const EXPERIMENT_REF_PREFIX = "refs/cardigan/experiments/";
export const EXPERIMENT_REF_RETENTION_DAYS = 90;
export const EXPERIMENT_PATCH_MIME = "text/x-diff";

export function experimentRef(card_id: string, work_item_id: string): string {
  return `${EXPERIMENT_REF_PREFIX}${card_id}/${work_item_id}`;
}

/** What a verified experiment report adds to its delivery. */
export interface PreparedExperiment {
  readonly evidence: DeliveryEvidence;
  readonly patch?: StoredAttachment;
  readonly filename: string;
}

const fullSha = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);
const failed = (message: string): Result<never> => ({
  ok: false,
  error: { code: "validation_failed", message },
});

/** Whether this delivery is an experiment producer's report. */
export function experimentDelivery(
  card: Pick<Card, "template" | "merge_policy">,
  item: Pick<WorkItem, "kind">,
  completion: boolean,
): boolean {
  return (
    isExperimentCard(card) &&
    card.merge_policy === "none" &&
    item.kind === "produce" &&
    !completion
  );
}

function checkCapture(
  c: ExperimentCapture,
  assignment: Assignment,
  ref: string,
): string | undefined {
  if (!fullSha(c.start_sha) || !fullSha(c.head_sha))
    return "实验提交不是完整的提交号";
  if (assignment.base_sha && c.start_sha !== assignment.base_sha)
    return "实验起点与工作区登记的起点不一致";
  if (!Number.isSafeInteger(c.commits) || c.commits < 0)
    return "实验提交数不合法";
  const fresh = c.head_sha !== c.start_sha;
  if (fresh !== c.commits > 0) return "实验提交数与提交号不一致";
  if (fresh ? c.ref !== ref : c.ref !== undefined || c.patch !== undefined)
    return "实验提交引用不合法";
  if (c.patch && (!/^[a-f0-9]{64}$/u.test(c.patch.sha256) || !fresh))
    return "实验补丁不合法";
  if (
    c.patch_omitted !== undefined &&
    (c.patch || c.patch_omitted !== "too_large")
  )
    return "实验补丁不合法";
  return undefined;
}

/**
 * Adapter preflight, before the delivery transaction: let the host read and
 * pin the producer worktree's commit, and store the start..commit patch.
 * Undefined when the Assignment has no worktree to read.
 */
export async function prepareExperiment(
  card: Pick<Card, "id">,
  item: Pick<WorkItem, "id">,
  assignment: Assignment,
  verifier: DeliveryVerifier,
  store: AttachmentStore | undefined,
): Promise<Result<PreparedExperiment | undefined>> {
  if (!verifier.captureExperiment)
    return failed("本主机不能读取实验工作区，实验报告暂时无法交付");
  let captured: Result<ExperimentCapture | undefined>;
  try {
    captured = await verifier.captureExperiment({
      assignment,
      card_id: card.id,
      work_item_id: item.id,
    });
  } catch {
    return failed("读取实验工作区的提交失败，请稍后重新提交");
  }
  if (!captured.ok) return captured;
  const c = captured.value;
  if (c === undefined) return { ok: true, value: undefined };
  const ref = experimentRef(card.id, item.id);
  const invalid = checkCapture(c, assignment, ref);
  if (invalid) return failed(invalid);
  let patch: StoredAttachment | undefined;
  if (c.patch) {
    if (!store) return failed("本主机没有附件存储，实验补丁无法保存");
    const stored = await prepareAttachment(
      c.patch.sha256,
      c.patch.content,
      store,
    );
    if (!stored.ok) return stored;
    patch = stored.value;
  }
  const evidence: DeliveryEvidence = {
    kind: "commit",
    details: {
      experiment: {
        version: 1,
        start_sha: c.start_sha,
        head_sha: c.head_sha,
        commits: c.commits,
        ref: c.ref ?? null,
        uncommitted_changes: c.uncommitted_changes === true,
        patch_sha256: patch?.sha256 ?? null,
        ...(c.patch_omitted ? { patch_omitted: c.patch_omitted } : {}),
      },
    },
  };
  return {
    ok: true,
    value: {
      evidence,
      ...(patch ? { patch } : {}),
      filename: `${card.id}-${item.id}-${c.head_sha.slice(0, 12)}.patch`,
    },
  };
}

/**
 * Inside the delivery transaction: bind the stored patch to the delivery as
 * a system evidence attachment. Returns its id for the delivery's list.
 */
export function attachExperimentPatch(
  d: CommandDraft,
  card_id: Card["id"],
  delivery_id: Delivery["id"],
  experiment: PreparedExperiment,
): AttachmentId | undefined {
  const patch = experiment.patch;
  if (!patch) return undefined;
  const attachment: Attachment = {
    id: d.ids.nextAttachmentId(d.state.project_id),
    sha256: patch.sha256,
    size: patch.size,
    storage_path: patch.storage_path,
    card_id,
    mime: EXPERIMENT_PATCH_MIME,
    original_filename: experiment.filename,
    note: "系统生成：起点到实验提交的补丁",
    uploaded_by: "system",
    attach_to: { kind: "delivery", id: delivery_id },
    kind: "evidence",
  };
  d.put("attachments", attachment);
  return attachment.id;
}

/** The timeline line a human reads next to the report. */
export function emitExperimentPinned(
  d: CommandDraft,
  card_id: Card["id"],
  delivery: Delivery,
  experiment: PreparedExperiment,
  patch: AttachmentId | undefined,
): void {
  const pinned = experimentEvidence({ evidence: [experiment.evidence] });
  if (!pinned) return;
  const omitted =
    (experiment.evidence.details as { experiment?: { patch_omitted?: string } })
      .experiment?.patch_omitted === "too_large";
  const body = pinned.ref
    ? `系统已固定实验提交 ${pinned.head_sha}（起点 ${pinned.start_sha} 之后 ${pinned.commits} 个提交）到 ${pinned.ref}；${
        patch
          ? `补丁见附件 ${patch}。`
          : omitted
            ? "补丁超过附件上限，未生成附件，可从该引用取出。"
            : "未生成补丁。"
      }本卡不合并。`
    : `实验工作区相对起点 ${pinned.start_sha} 没有新提交，本次只交报告。`;
  d.emit(
    "experiment_pinned",
    card_id,
    {
      delivery_id: delivery.id,
      start_sha: pinned.start_sha,
      head_sha: pinned.head_sha,
      commits: pinned.commits,
      ref: pinned.ref,
      attachment_id: patch ?? null,
    },
    {
      type: "system",
      author: "system",
      delivery_id: delivery.id,
      work_item_id: delivery.work_item_id,
      body,
      ...(patch ? { attachment_ids: [patch] } : {}),
    },
  );
}

/** The pinned experiment of a delivery, read from its host evidence. */
export function experimentEvidence(delivery: Pick<Delivery, "evidence">):
  | {
      readonly start_sha: string;
      readonly head_sha: string;
      readonly commits: number;
      readonly ref: string | null;
    }
  | undefined {
  for (const e of delivery.evidence) {
    if (
      e.kind !== "commit" ||
      !e.details ||
      typeof e.details !== "object" ||
      Array.isArray(e.details)
    )
      continue;
    const x = (e.details as Record<string, unknown>).experiment;
    if (!x || typeof x !== "object" || Array.isArray(x)) continue;
    const v = x as Record<string, unknown>;
    if (
      v.version === 1 &&
      fullSha(v.start_sha) &&
      fullSha(v.head_sha) &&
      typeof v.commits === "number" &&
      (v.ref === null || typeof v.ref === "string")
    )
      return {
        start_sha: v.start_sha,
        head_sha: v.head_sha,
        commits: v.commits,
        ref: v.ref as string | null,
      };
  }
  return undefined;
}
