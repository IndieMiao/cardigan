import { isDecisionOther } from "../decision-other.js";
import type {
  Assignment,
  Attachment,
  Card,
  Decision,
  Delivery,
  DeliveryEvidence,
  ExperimentChangeSummary,
  ExperimentFileChange,
  ExperimentRecommendation,
  ExperimentReviewFacts,
  Review,
  WorkItem,
} from "../entities.js";
import type { Result } from "../errors.js";
import type { GitFileChange } from "../git-port.js";
import type { AttachmentId, DecisionId, DeliveryId, ReviewId } from "../ids.js";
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
/** C-1111: at most this many changed files are kept on a report. */
export const EXPERIMENT_CHANGE_LIST_LIMIT = 500;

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
  origin: string | undefined,
): string | undefined {
  if (!fullSha(c.start_sha) || !fullSha(c.head_sha))
    return "实验提交不是完整的提交号";
  const start = origin ?? assignment.base_sha;
  if (start && c.start_sha !== start) return "实验起点与工作区登记的起点不一致";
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
  if (c.changes !== undefined) {
    const { file_count, files } = c.changes;
    if (
      !Number.isSafeInteger(file_count) ||
      !Array.isArray(files) ||
      files.length > EXPERIMENT_CHANGE_LIST_LIMIT ||
      files.length !== Math.min(file_count, EXPERIMENT_CHANGE_LIST_LIMIT) ||
      (!fresh && file_count !== 0) ||
      !files.every(
        (f) =>
          typeof f.path === "string" &&
          f.path.length > 0 &&
          Object.hasOwn(GIT_STATUS, f.status) &&
          typeof f.binary === "boolean",
      ) ||
      new Set(files.map((f) => f.path)).size !== files.length
    )
      return "实验改动清单不合法";
  }
  return undefined;
}

const GIT_STATUS: Readonly<
  Record<GitFileChange["status"], ExperimentFileChange["status"]>
> = {
  A: "added",
  M: "modified",
  D: "deleted",
  T: "type_changed",
};
const FILE_STATUSES = new Set(Object.values(GIT_STATUS));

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
  /** C-1088: the previous report's commit, which this one must continue. */
  previous?: string,
  /** C-1088: the first report's start, the base of every version's patch. */
  origin?: string,
): Promise<Result<PreparedExperiment | undefined>> {
  if (!verifier.captureExperiment)
    return failed("本主机不能读取实验工作区，实验报告暂时无法交付");
  let captured: Result<ExperimentCapture | undefined>;
  try {
    captured = await verifier.captureExperiment({
      assignment,
      card_id: card.id,
      work_item_id: item.id,
      ...(previous ? { previous_head_sha: previous } : {}),
      ...(origin ? { origin_sha: origin } : {}),
    });
  } catch {
    return failed("读取实验工作区的提交失败，请稍后重新提交");
  }
  if (!captured.ok) return captured;
  const c = captured.value;
  if (c === undefined) return { ok: true, value: undefined };
  const ref = experimentRef(card.id, item.id);
  const invalid = checkCapture(c, assignment, ref, origin);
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
        ...(previous ? { previous_head_sha: previous } : {}),
        ...(c.changes
          ? {
              changes: {
                file_count: c.changes.file_count,
                files: c.changes.files.map((f) => ({
                  path: f.path,
                  status: GIT_STATUS[f.status],
                  ...(f.binary ? { binary: true } : {}),
                })),
              },
            }
          : {}),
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
    ? `系统已固定实验提交 ${pinned.head_sha}（起点 ${pinned.start_sha} 之后 ${pinned.commits} 个提交${
        pinned.previous_head_sha && pinned.previous_head_sha !== pinned.head_sha
          ? `，接着上一版 ${pinned.previous_head_sha}`
          : ""
      }）到 ${pinned.ref}；${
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
      /** C-1088: the previous report's commit this one continued. */
      readonly previous_head_sha?: string;
      /** C-1111: the files start..head changes, as the host listed them. */
      readonly changes?: PinnedChanges;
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
    ) {
      const changes = pinnedChanges(v.changes);
      return {
        start_sha: v.start_sha,
        head_sha: v.head_sha,
        commits: v.commits,
        ref: v.ref as string | null,
        ...(fullSha(v.previous_head_sha)
          ? { previous_head_sha: v.previous_head_sha }
          : {}),
        ...(changes ? { changes } : {}),
      };
    }
  }
  return undefined;
}

interface PinnedChanges {
  readonly file_count: number;
  readonly files: readonly {
    readonly path: string;
    readonly status: ExperimentFileChange["status"];
    readonly binary?: true;
  }[];
}
function pinnedChanges(value: unknown): PinnedChanges | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const { file_count, files } = value as Record<string, unknown>;
  if (
    typeof file_count !== "number" ||
    !Number.isSafeInteger(file_count) ||
    file_count < 0 ||
    !Array.isArray(files)
  )
    return undefined;
  const listed: PinnedChanges["files"][number][] = [];
  for (const f of files) {
    if (!f || typeof f !== "object") return undefined;
    const { path, status, binary } = f as Record<string, unknown>;
    if (
      typeof path !== "string" ||
      !FILE_STATUSES.has(status as ExperimentFileChange["status"])
    )
      return undefined;
    listed.push({
      path,
      status: status as ExperimentFileChange["status"],
      ...(binary === true ? { binary: true as const } : {}),
    });
  }
  return { file_count, files: listed };
}

/**
 * C-1111: assets by extension, besides every file Git reads as binary:
 * audio, images, video, 3D models and fonts that are made, not written.
 */
const ASSET_EXTENSIONS = new Set(
  [
    ...[
      "wav",
      "mp3",
      "ogg",
      "oga",
      "flac",
      "aac",
      "m4a",
      "opus",
      "mid",
      "midi",
    ],
    ...["png", "jpg", "jpeg", "gif", "webp", "bmp", "tga", "tif", "tiff"],
    ...["psd", "svg", "ico", "exr", "hdr", "ktx", "ktx2", "dds", "avif"],
    ...["mp4", "mov", "webm", "m4v", "avi", "mkv"],
    ...["fbx", "obj", "gltf", "glb", "blend", "dae", "3ds", "stl", "usdz"],
    ...["ttf", "otf", "woff", "woff2"],
  ].map((e) => `.${e}`),
);
const assetPath = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 && ASSET_EXTENSIONS.has(name.slice(dot));
};

/**
 * C-1111: what an experiment report changed against its start. Without a
 * pinned commit, or with none after the start, nothing changed; a commit
 * whose files the host did not list still counts as a change.
 */
export function experimentChangeSummary(
  delivery: Pick<Delivery, "evidence">,
): ExperimentChangeSummary {
  const pinned = experimentEvidence(delivery);
  if (!pinned || pinned.head_sha === pinned.start_sha)
    return { code_changed: false, file_count: 0, files: [], assets: [] };
  if (!pinned.changes) return { code_changed: true };
  const files = pinned.changes.files.map(
    (f): ExperimentFileChange => ({
      path: f.path,
      status: f.status,
      ...(f.binary || assetPath(f.path) ? { asset: true as const } : {}),
    }),
  );
  return {
    code_changed: pinned.changes.file_count > 0,
    file_count: pinned.changes.file_count,
    files,
    assets: files.filter((f) => f.asset && f.status !== "deleted"),
  };
}

const byNumber = (a: { id: string }, b: { id: string }) =>
  Number(a.id.replace(/^\D+/u, "")) - Number(b.id.replace(/^\D+/u, ""));

/**
 * C-1088: the commit of this work item's latest report. The next version
 * continues from it, whatever happened to that report.
 */
export function latestExperimentHead(
  deliveries: readonly Delivery[],
  work_item_id: WorkItem["id"],
): string | undefined {
  return deliveries
    .filter(
      (v) => v.work_item_id === work_item_id && v.kind !== "card_completion",
    )
    .sort(byNumber)
    .map((v) => experimentEvidence(v)?.head_sha)
    .findLast((sha) => sha !== undefined);
}

/**
 * C-1088: the start of this work item's first report. Every version's commit
 * count and patch run from it, so a version holds the whole experiment even
 * when a new producer continued from the previous version's commit.
 */
export function experimentOrigin(
  deliveries: readonly Delivery[],
  work_item_id: WorkItem["id"],
): string | undefined {
  return deliveries
    .filter(
      (v) => v.work_item_id === work_item_id && v.kind !== "card_completion",
    )
    .sort(byNumber)
    .map((v) => experimentEvidence(v)?.start_sha)
    .find((sha) => sha !== undefined);
}

/** C-1088: the owner's answers on an experiment version. */
export const EXPERIMENT_ADOPT_REDO = "adopt_redo";
export const EXPERIMENT_ADOPT_PROMOTE = "adopt_promote";
export const EXPERIMENT_ABANDON = "abandon";
/** Returns the version to its producer (`resolveHumanCompletionReview`). */
export const EXPERIMENT_ITERATE = "reject";
export const EXPERIMENT_REVIEW_OPTIONS: Decision["options"] = [
  {
    key: EXPERIMENT_ADOPT_REDO,
    description: "采纳：从主线重做",
    impact:
      "不合并这一版，按结论重新做：验收通过，实验卡完成；PM 按实验开需求，从主线重新做",
  },
  {
    key: EXPERIMENT_ADOPT_PROMOTE,
    description: "采纳：直接转正",
    impact:
      "会合并这一版的代码：验收通过，实验卡完成；PM 开开发卡，从这一版的提交继续，变基到最新主线后照常审核合并",
  },
  {
    key: EXPERIMENT_ITERATE,
    description: "再改一版",
    impact: "退回产出方，在这一版的提交上继续改；修改意见写在说明里",
  },
  {
    key: EXPERIMENT_ABANDON,
    description: "不采纳，结束实验",
    impact: "不合并；附件和产物保留，实验卡结束",
  },
];
/** C-1111: a PM recommendation's reason stays one sentence. */
export const EXPERIMENT_RECOMMENDATION_REASON_MAX = 200;

/** The records an experiment's versions are read from. */
export interface ExperimentRecords {
  readonly work_items: readonly WorkItem[];
  readonly deliveries: readonly Delivery[];
  readonly reviews: readonly Review[];
  readonly decisions: readonly Decision[];
  readonly attachments: readonly Attachment[];
}

/** C-1088: one report of an experiment card, as the owner reviews it. */
export interface ExperimentVersion {
  /** 1-based, in submission order. */
  readonly version: number;
  readonly delivery_id: DeliveryId;
  readonly summary: string;
  readonly status: Delivery["status"];
  readonly head_sha?: string;
  readonly previous_head_sha?: string;
  readonly commits?: number;
  /** The files the report lists, then those uploaded onto it (C-809). */
  readonly attachment_ids: readonly AttachmentId[];
  /** The latest review of the report (PM acceptance). */
  readonly review?: {
    readonly id: ReviewId;
    readonly verdict: Review["verdict"];
  };
  /** The owner's completion review of this version. */
  readonly owner?: {
    readonly decision_id: DecisionId;
    readonly status: Decision["status"];
    readonly option?: string;
    readonly choice?: string;
    readonly words?: string;
  };
}
export interface ExperimentVersions {
  readonly versions: readonly ExperimentVersion[];
  /** The owner's passing answer that ended the card, if any. */
  readonly conclusion?: {
    readonly option: string;
    readonly choice: string;
    readonly decision_id: DecisionId;
  };
}

/**
 * C-1088: the versions of an experiment card, v1…vN. A version is a report
 * that was reviewed or summed up for the owner, or the newest report; a
 * report replaced before anyone looked at it is no version.
 */
export function experimentVersions(
  records: ExperimentRecords,
  card: Pick<Card, "id">,
): ExperimentVersions {
  const items = records.work_items.filter((w) => w.card_id === card.id);
  const producers = new Set(
    items.filter((w) => w.kind === "produce").map((w) => w.id),
  );
  const own = new Set(items.map((w) => w.id));
  const completions = records.deliveries.filter(
    (v) => v.kind === "card_completion" && own.has(v.work_item_id),
  );
  const summed = new Map<string, Delivery[]>();
  for (const c of completions)
    for (const p of c.system_completion?.products ?? [])
      summed.set(p.delivery_id, [...(summed.get(p.delivery_id) ?? []), c]);
  const reviewed = new Set(records.reviews.map((r) => r.delivery_id));
  const reports = records.deliveries
    .filter(
      (v) => producers.has(v.work_item_id) && v.kind !== "card_completion",
    )
    .sort(byNumber);
  const kept = reports.filter(
    (v, i) =>
      i === reports.length - 1 || reviewed.has(v.id) || summed.has(v.id),
  );
  const live = records.attachments.filter(
    (a) => a.card_id === card.id && !a.streamed_artifact?.expired,
  );
  const liveIds = new Set(live.map((a) => a.id));
  const reviewsOf = (ids: ReadonlySet<string>) =>
    records.decisions
      .filter(
        (q) =>
          q.trigger === "completion_review" &&
          q.card_id === card.id &&
          q.kind === "approve" &&
          "delivery_id" in q.target &&
          ids.has(q.target.delivery_id),
      )
      .sort(byNumber);
  // C-1077: PM Office's reading of "其他" is the answer it carried out.
  const answerOf = (q: Decision) =>
    q.other_reading?.option ?? q.resolution?.option;
  const choiceOf = (q: Decision, option: string) =>
    isDecisionOther(option)
      ? "其他"
      : (q.options.find((o) => o.key === option)?.description ?? option);
  const versions = kept.map((v, i): ExperimentVersion => {
    const pinned = experimentEvidence(v);
    const review = records.reviews
      .filter((r) => r.delivery_id === v.id)
      .sort(byNumber)
      .at(-1);
    const asked = reviewsOf(new Set((summed.get(v.id) ?? []).map((c) => c.id)));
    const owner =
      asked.findLast((q) => q.status !== "superseded") ?? asked.at(-1);
    const option = owner && answerOf(owner);
    const words = [owner?.resolution?.raw_quote, owner?.resolution?.rationale]
      .map((w) => w?.trim())
      .find((w) => w);
    return {
      version: i + 1,
      delivery_id: v.id,
      summary: v.summary,
      status: v.status,
      ...(pinned
        ? {
            head_sha: pinned.head_sha,
            commits: pinned.commits,
            ...(pinned.previous_head_sha
              ? { previous_head_sha: pinned.previous_head_sha }
              : {}),
          }
        : {}),
      attachment_ids: [
        ...new Set([
          ...v.attachments,
          ...live
            .filter(
              (a) => a.attach_to.kind === "delivery" && a.attach_to.id === v.id,
            )
            .map((a) => a.id),
        ]),
      ].filter((id) => liveIds.has(id)),
      ...(review ? { review: { id: review.id, verdict: review.verdict } } : {}),
      ...(owner
        ? {
            owner: {
              decision_id: owner.id,
              status: owner.status,
              ...(option ? { option, choice: choiceOf(owner, option) } : {}),
              ...(words ? { words } : {}),
            },
          }
        : {}),
    };
  });
  const last = reviewsOf(new Set(completions.map((c) => c.id))).findLast(
    (q) => {
      const answer = answerOf(q);
      return (
        q.status === "resolved" &&
        !!answer &&
        answer !== EXPERIMENT_ITERATE &&
        !isDecisionOther(answer)
      );
    },
  );
  const option = last && answerOf(last);
  return {
    versions,
    ...(last && option
      ? {
          conclusion: {
            option,
            choice: choiceOf(last, option),
            decision_id: last.id,
          },
        }
      : {}),
  };
}

/** The version number of the report a completion request sums up. */
export function experimentVersionOf(
  records: ExperimentRecords,
  card: Pick<Card, "id">,
  completion: Pick<Delivery, "system_completion">,
): number | undefined {
  const products = new Set(
    completion.system_completion?.products.map((p) => p.delivery_id) ?? [],
  );
  return experimentVersions(records, card).versions.findLast((v) =>
    products.has(v.delivery_id),
  )?.version;
}

const draftRecords = (d: CommandDraft): ExperimentRecords => ({
  work_items: d.list("work_items"),
  deliveries: d.list("deliveries"),
  reviews: d.list("reviews"),
  decisions: d.list("decisions"),
  attachments: d.list("attachments"),
});

/**
 * C-1111: the option an experiment version's review recommends. PM's
 * acceptance review names it; otherwise a version that changed nothing is
 * not adopted and one that changed code is redone from mainline.
 */
export function experimentRecommendation(
  reviews: readonly Review[],
  product: Pick<Delivery, "id">,
  changes: ExperimentChangeSummary,
): ExperimentRecommendation {
  const pm = reviews
    .filter(
      (r) =>
        r.delivery_id === product.id &&
        !r.withdrawn &&
        r.experiment_recommendation,
    )
    .sort(byNumber)
    .at(-1);
  if (
    pm?.experiment_recommendation &&
    EXPERIMENT_REVIEW_OPTIONS.some(
      (o) => o.key === pm.experiment_recommendation?.option,
    )
  )
    return {
      option: pm.experiment_recommendation.option,
      reason: pm.experiment_recommendation.reason,
      source: "pm",
      review_id: pm.id,
    };
  if (!changes.code_changed)
    return {
      option: EXPERIMENT_ABANDON,
      reason: "这一版相对起点没有代码改动，没有可采纳的代码",
      source: "system",
    };
  return {
    option: EXPERIMENT_ADOPT_REDO,
    reason:
      changes.file_count === undefined
        ? "这一版有代码提交，实验代码默认从主线重做"
        : `这一版改了 ${changes.file_count} 个文件，实验代码默认从主线重做`,
    source: "system",
  };
}

/** C-1088: what the owner is asked about an experiment version. */
export function experimentReviewOptions(
  d: CommandDraft,
  card: Card,
  completion: Delivery,
):
  | {
      readonly question: string;
      readonly options: Decision["options"];
      readonly recommended: string;
      /** C-1111: absent when the completion sums up no report. */
      readonly experiment_review?: ExperimentReviewFacts;
    }
  | undefined {
  if (!isExperimentCard(card)) return undefined;
  const records = draftRecords(d);
  const version = experimentVersions(records, card).versions.findLast((v) =>
    completion.system_completion?.products.some(
      (p) => p.delivery_id === v.delivery_id,
    ),
  );
  const product = version && d.get("deliveries", version.delivery_id);
  const changes = product && experimentChangeSummary(product);
  const recommendation =
    product && changes
      ? experimentRecommendation(records.reviews, product, changes)
      : undefined;
  const n = version?.version;
  return {
    question: `验收 ${card.id} 的实验${n ? `第 ${n} 版` : ""}（完成申请 ${completion.id}）`,
    options: EXPERIMENT_REVIEW_OPTIONS,
    recommended: recommendation?.option ?? EXPERIMENT_ADOPT_REDO,
    ...(product && changes && recommendation
      ? {
          experiment_review: {
            delivery_id: product.id,
            changes,
            recommendation,
          },
        }
      : {}),
  };
}

/**
 * C-1088: the owner passed an experiment version. Say on the timeline what
 * happens next and ring PM Office (adopting needs a follow-up card); an
 * abandoned experiment ends as not done.
 */
export function recordExperimentConclusion(
  d: CommandDraft,
  card: Card,
  decision: Decision,
  option: string,
): void {
  if (!isExperimentCard(card)) return;
  const chosen = EXPERIMENT_REVIEW_OPTIONS.find((o) => o.key === option);
  if (!chosen) return;
  const n =
    decision.kind === "approve" && "delivery_id" in decision.target
      ? experimentVersionOf(
          draftRecords(d),
          card,
          d.get("deliveries", decision.target.delivery_id),
        )
      : undefined;
  d.emit(
    "experiment_concluded",
    card.id,
    { card_id: card.id, decision_id: decision.id, option, version: n ?? null },
    {
      type: "status_change",
      decision_id: decision.id,
      body: `实验结论（${decision.id}${n ? `，第 ${n} 版` : ""}）：${chosen.description}。${chosen.impact}。`,
    },
  );
  const after = d.card(card.id);
  if (option === EXPERIMENT_ABANDON && after.status === "done")
    d.put("cards", { ...after, resolution: "wontdo" });
}
