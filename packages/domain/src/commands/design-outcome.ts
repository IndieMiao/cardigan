import {
  DESIGN_FOLLOWUP_KINDS,
  DESIGN_RESERVED_OPTION_KEYS,
  describeDesignFollowup,
} from "../design-outcome.js";
import type {
  Card,
  DesignFollowup,
  DesignOption,
  DesignOutcome,
} from "../entities.js";
import { type CommandDraft, ensure } from "./core.js";
import { designCard } from "./design-review.js";
import { requestHumanCompletionReview } from "./human-completion.js";

/** C-954: PM's `update_card.design_outcome`; not mixed with other edits. */
export interface DesignOutcomeInput {
  /** Replaces the follow-ups; at least one. */
  readonly followups?: readonly DesignFollowup[];
  /** Replaces the schemes offered in the completion review; null clears them. */
  readonly options?: readonly DesignOption[] | null;
  /** Re-raise the completion review, e.g. after a free-text "其他". */
  readonly reask?: { readonly note: string; readonly recommended?: string };
}

const MAX_FOLLOWUPS = 20;
const MAX_OPTIONS = 8;
const MAX_TEXT = 400;
const OPTION_KEY = /^[A-Za-z0-9_-]{1,32}$/u;

const plain = (value: unknown, label: string): string => {
  ensure(
    typeof value === "string" && value.trim().length > 0,
    "validation_failed",
    `${label}不能为空`,
  );
  const trimmed = value.trim();
  ensure(
    [...trimmed].length <= MAX_TEXT,
    "validation_failed",
    `${label}最多 ${MAX_TEXT} 字`,
  );
  return trimmed;
};

function followupsOf(
  d: CommandDraft,
  card: Card,
  input: readonly DesignFollowup[],
): DesignFollowup[] {
  ensure(
    Array.isArray(input) && input.length > 0 && input.length <= MAX_FOLLOWUPS,
    "validation_failed",
    `后续去向至少写一项、最多 ${MAX_FOLLOWUPS} 项：实现卡编号、项目记忆条目或设计文档、“不做”加理由`,
  );
  const out: DesignFollowup[] = [];
  for (const f of input) {
    ensure(
      !!f && (DESIGN_FOLLOWUP_KINDS as readonly unknown[]).includes(f.kind),
      "validation_failed",
      "后续去向只能是 implementation_card、memory、doc 或 none",
    );
    let next: DesignFollowup;
    if (f.kind === "implementation_card") {
      ensure(
        f.card_id !== card.id &&
          d.list("cards").some((c) => c.id === f.card_id),
        "validation_failed",
        `实现卡须是本项目的另一张卡：${String(f.card_id)}`,
      );
      next = { kind: f.kind, card_id: f.card_id };
    } else if (f.kind === "none")
      next = { kind: f.kind, reason: plain(f.reason, "“不做”的理由") };
    else
      next = {
        kind: f.kind,
        ref: plain(f.ref, f.kind === "memory" ? "记忆条目" : "设计文档位置"),
      };
    const line = describeDesignFollowup(next);
    if (!out.some((o) => describeDesignFollowup(o) === line)) out.push(next);
  }
  return out;
}

function optionsOf(input: readonly DesignOption[]): DesignOption[] {
  ensure(
    Array.isArray(input) && input.length > 0 && input.length <= MAX_OPTIONS,
    "validation_failed",
    `方案选项 1 到 ${MAX_OPTIONS} 个；不提供方案时传 null`,
  );
  const keys = new Set<string>();
  return input.map((o) => {
    ensure(
      typeof o?.key === "string" &&
        OPTION_KEY.test(o.key) &&
        !DESIGN_RESERVED_OPTION_KEYS.includes(o.key) &&
        !keys.has(o.key),
      "validation_failed",
      `方案编号须唯一，只用字母、数字、_ 或 -，且不能是 ${DESIGN_RESERVED_OPTION_KEYS.join("、")}`,
    );
    keys.add(o.key);
    ensure(
      typeof o.requires_implementation === "boolean",
      "validation_failed",
      "每个方案都要写明 requires_implementation（是否需要改代码）",
    );
    return {
      key: o.key,
      description: plain(o.description, "方案说明"),
      requires_implementation: o.requires_implementation,
    };
  });
}

const openCompletionReview = (d: CommandDraft, card: Card) =>
  d
    .list("decisions")
    .find(
      (q) =>
        q.card_id === card.id &&
        q.trigger === "completion_review" &&
        ["open", "provisional", "snoozed"].includes(q.status),
    );

const pendingCompletion = (d: CommandDraft, card: Card) => {
  const items = new Set(
    d
      .list("work_items")
      .filter((w) => w.card_id === card.id)
      .map((w) => w.id),
  );
  return d
    .list("deliveries")
    .find(
      (v) =>
        v.kind === "card_completion" &&
        v.status === "submitted" &&
        items.has(v.work_item_id),
    );
};

function reaskReview(
  d: CommandDraft,
  card: Card,
  reask: NonNullable<DesignOutcomeInput["reask"]>,
): Card {
  const note = plain(reask.note, "重新发起的说明");
  const recommended =
    reask.recommended === undefined
      ? undefined
      : plain(reask.recommended, "建议选项");
  const delivery = pendingCompletion(d, card);
  ensure(
    card.status === "review" && delivery,
    "illegal_transition",
    "这张设计卡没有待验收的完成申请，不能重新发起验收拍板",
  );
  ensure(
    !openCompletionReview(d, card),
    "illegal_transition",
    "这张设计卡的验收拍板还没结项，不用重新发起",
  );
  const decision = requestHumanCompletionReview(d, card, delivery, {
    note,
    ...(recommended ? { recommended } : {}),
  });
  ensure(
    decision,
    "illegal_transition",
    "只有由人验收的设计卡能重新发起验收拍板",
  );
  ensure(
    recommended === undefined ||
      decision.options.some((o) => o.key === recommended),
    "validation_failed",
    `建议选项须是验收拍板里的选项：${decision.options.map((o) => o.key).join("、")}`,
  );
  const current = d.card(card.id);
  const undecided = current.design_outcome?.undecided;
  let next = current;
  if (current.design_outcome && undecided?.reason === "other") {
    next = {
      ...current,
      design_outcome: {
        ...current.design_outcome,
        undecided: {
          ...undecided,
          pm_mapping: {
            ...(recommended ? { recommended } : {}),
            note,
            decision_id: decision.id,
            by: d.author,
            at: d.now,
          },
        },
        updated_by: d.author,
        updated_at: d.now,
      },
    };
    d.put("cards", next);
  }
  d.emit(
    "design_review_reasked",
    card.id,
    {
      card_id: card.id,
      decision_id: decision.id,
      delivery_id: delivery.id,
      ...(recommended ? { recommended } : {}),
    },
    {
      type: "system",
      decision_id: decision.id,
      body: `PM 重新发起设计卡验收拍板 ${decision.id}：${note}`,
    },
  );
  return next;
}

export function applyDesignOutcome(
  d: CommandDraft,
  card: Card,
  input: DesignOutcomeInput,
): Card {
  ensure(
    designCard(d, card),
    "validation_failed",
    "后续去向和方案选项只用于设计卡（design 模板或由设计角色产出的 artifact 卡）",
  );
  ensure(card.status !== "cancelled", "illegal_transition", "卡片已取消");
  ensure(
    input && typeof input === "object",
    "validation_failed",
    "design_outcome 须是对象",
  );
  const given = (["followups", "options", "reask"] as const).filter(
    (key) => input[key] !== undefined,
  );
  ensure(
    given.length > 0,
    "validation_failed",
    "design_outcome 至少填写 followups、options 或 reask 之一",
  );
  if (input.reask !== undefined) {
    ensure(
      given.length === 1,
      "validation_failed",
      "重新发起验收拍板不能与修改后续去向或方案选项混用",
    );
    return reaskReview(d, card, input.reask);
  }
  const current = card.design_outcome;
  const followups =
    input.followups !== undefined
      ? followupsOf(d, card, input.followups)
      : (current?.followups ?? []);
  let options = current?.options;
  if (input.options !== undefined) {
    ensure(
      card.status !== "done",
      "illegal_transition",
      "卡片已完成，方案选项不能再改",
    );
    options = input.options === null ? undefined : optionsOf(input.options);
  }
  const undecided =
    current?.undecided?.reason === "needs_implementation_card" &&
    followups.some((f) => f.kind === "implementation_card")
      ? undefined
      : current?.undecided;
  const outcome: DesignOutcome = {
    followups,
    ...(options ? { options } : {}),
    ...(current?.conclusion ? { conclusion: current.conclusion } : {}),
    ...(undecided ? { undecided } : {}),
    updated_by: d.author,
    updated_at: d.now,
  };
  const next: Card = { ...card, design_outcome: outcome };
  d.put("cards", next);
  d.emit(
    "design_outcome_updated",
    card.id,
    {
      card_id: card.id,
      followups: followups.map((f) => ({ ...f })),
      options: (options ?? []).map((o) => ({ ...o })),
      ...(current?.undecided && !undecided ? { undecided_cleared: true } : {}),
    },
    {
      type: "system",
      body: [
        `后续去向：${followups.map(describeDesignFollowup).join("；") || "未写"}`,
        ...(input.options !== undefined
          ? [
              `方案选项：${(options ?? []).map((o) => `${o.key} ${o.description}${o.requires_implementation ? "（需改代码）" : ""}`).join("；") || "无"}`,
            ]
          : []),
      ].join("\n"),
    },
  );
  // Schemes changed under an open review: re-raise it with the new options.
  if (
    input.options !== undefined &&
    JSON.stringify(options ?? null) !==
      JSON.stringify(current?.options ?? null) &&
    openCompletionReview(d, next)
  ) {
    const delivery = pendingCompletion(d, next);
    if (delivery) requestHumanCompletionReview(d, next, delivery);
  }
  return d.card(card.id);
}
