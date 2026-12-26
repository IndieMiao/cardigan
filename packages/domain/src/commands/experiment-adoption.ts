import type {
  Card,
  CardPromotion,
  Delivery,
  ExperimentAdoptionMode,
  WorkItem,
} from "../entities.js";
import type { CardId } from "../ids.js";
import { isFullCommitSha } from "../start-point.js";
import type { CardTemplate } from "../templates.js";
import { isExperimentCard } from "../templates.js";
import { type CommandDraft, ensure } from "./core.js";
import { experimentEvidence, experimentRef } from "./experiment.js";

/**
 * C-1087: adopting a finished experiment when a card is opened. `redo`
 * (C-948's rule) starts the new card from its baseline; `promote` continues
 * the experiment's pinned commit on a normal merge card.
 */
export interface AdoptExperimentInput {
  readonly card_id: CardId;
  readonly mode: ExperimentAdoptionMode;
}

export interface PreparedAdoption {
  readonly experiment: Card;
  readonly mode: ExperimentAdoptionMode;
  /** Present for `promote`: everything but this card's producer id. */
  readonly promotion?: Omit<CardPromotion, "producer_work_item_id">;
  /** The new card's template key whose work item starts at the experiment. */
  readonly producer_key?: string;
}

const ADOPTION_MODES: readonly ExperimentAdoptionMode[] = ["redo", "promote"];

/** The latest accepted report of the experiment producer that pinned a commit. */
function pinnedReport(
  d: CommandDraft,
  experiment: Card,
):
  | {
      readonly item: WorkItem;
      readonly delivery: Delivery;
      readonly pinned: NonNullable<ReturnType<typeof experimentEvidence>>;
    }
  | undefined {
  const producers = d
    .list("work_items")
    .filter(
      (w) =>
        w.card_id === experiment.id &&
        w.kind === "produce" &&
        w.status !== "cancelled",
    );
  const deliveries = d.list("deliveries");
  for (let i = deliveries.length - 1; i >= 0; i--) {
    const delivery = deliveries[i] as Delivery;
    if (delivery.status !== "accepted" || delivery.kind === "card_completion")
      continue;
    const item = producers.find((w) => w.id === delivery.work_item_id);
    if (!item) continue;
    const pinned = experimentEvidence(delivery);
    if (
      pinned?.ref &&
      pinned.commits > 0 &&
      pinned.ref === experimentRef(experiment.id, item.id) &&
      isFullCommitSha(pinned.head_sha) &&
      isFullCommitSha(pinned.start_sha)
    )
      return { item, delivery, pinned };
  }
  return undefined;
}

/** The new card's producer that continues the experiment commit. */
function promotedProducerKey(template: CardTemplate): string | undefined {
  const primary = template.work_items.find(
    (w) => w.key === template.primary_work_item_key && w.kind === "produce",
  );
  return (primary ?? template.work_items.find((w) => w.kind === "produce"))
    ?.key;
}

/** Validate an adoption before any id is allocated. */
export function prepareExperimentAdoption(
  d: CommandDraft,
  input: AdoptExperimentInput,
  target: {
    readonly template: CardTemplate;
    readonly repo: string | undefined;
  },
): PreparedAdoption {
  ensure(
    input &&
      typeof input === "object" &&
      ADOPTION_MODES.includes(input.mode as ExperimentAdoptionMode),
    "validation_failed",
    "采纳方式（adopt_experiment.mode）只接受 redo（从主线重做）或 promote（直接转正）",
  );
  const experiment = d.card(input.card_id);
  ensure(
    isExperimentCard(experiment) && experiment.merge_policy === "none",
    "validation_failed",
    `${experiment.id} 不是实验卡，不能按实验采纳`,
  );
  ensure(
    experiment.status === "done",
    "validation_failed",
    `实验卡 ${experiment.id} 还没完成，完成后才能采纳`,
  );
  if (input.mode === "redo") return { experiment, mode: "redo" };
  const { template } = target;
  ensure(
    template.merge !== "none",
    "validation_failed",
    "直接转正要开会合并的卡（例如开发卡），不合并的模板请用重做",
  );
  const producer_key = promotedProducerKey(template);
  ensure(
    producer_key !== undefined,
    "validation_failed",
    "直接转正的模板需要一个产出项来接手实验提交",
  );
  ensure(
    target.repo !== undefined && target.repo === experiment.repo,
    "validation_failed",
    `直接转正的卡要用实验卡的仓库 ${experiment.repo ?? "（未登记）"}`,
  );
  const report = pinnedReport(d, experiment);
  ensure(
    report !== undefined,
    "validation_failed",
    `实验卡 ${experiment.id} 没有已验收且固定了实验提交的报告，不能直接转正，请改用重做`,
  );
  const { item, delivery, pinned } = report;
  return {
    experiment,
    mode: "promote",
    producer_key,
    promotion: {
      card_id: experiment.id,
      work_item_id: item.id,
      delivery_id: delivery.id,
      head_sha: pinned.head_sha,
      start_sha: pinned.start_sha,
      ref: pinned.ref as string,
    },
  };
}

/** Inside the creation draft, after the new card and its items exist. */
export function recordExperimentAdoption(
  d: CommandDraft,
  card: Card,
  adoption: PreparedAdoption,
): void {
  const experiment = d.card(adoption.experiment.id);
  d.put("cards", {
    ...experiment,
    adoption: {
      card_id: card.id,
      mode: adoption.mode,
      by: d.author,
      at: d.now,
    },
    related_cards: experiment.related_cards.includes(card.id)
      ? experiment.related_cards
      : [...experiment.related_cards, card.id],
  });
  const promoted = card.promoted_from;
  const way = adoption.mode === "promote" ? "直接转正" : "从主线重做";
  d.emit(
    "experiment_adopted",
    experiment.id,
    {
      card_id: experiment.id,
      adopted_by: card.id,
      mode: adoption.mode,
      ...(promoted
        ? { head_sha: promoted.head_sha, delivery_id: promoted.delivery_id }
        : {}),
    },
    {
      type: "status_change",
      body: `已采纳→${card.id}（${way}）`,
    },
  );
  if (promoted)
    d.emit(
      "experiment_promotion_started",
      card.id,
      {
        card_id: card.id,
        experiment_card_id: promoted.card_id,
        head_sha: promoted.head_sha,
        start_sha: promoted.start_sha,
        producer_work_item_id: promoted.producer_work_item_id,
      },
      {
        type: "system",
        body: `转正自实验卡 ${promoted.card_id}：${promoted.producer_work_item_id} 的分支从实验提交 ${promoted.head_sha} 开始，作者变基到最新 ${card.base_branch ?? "基线"} 后照常预检、审核和合并检查；审核看相对主线的完整差异。`,
      },
    );
}
