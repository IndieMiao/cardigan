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
  // C-1077: "reask" is gone; after "其他" PM Office carries out the words.
  ensure(
    !("reask" in input),
    "validation_failed",
    "选“其他”后不再重新发起验收拍板：请 PM Office 按所有者原话用 record_decision 的 other_reading 落实",
  );
  ensure(
    input.followups !== undefined || input.options !== undefined,
    "validation_failed",
    "design_outcome 至少填写 followups 或 options 之一",
  );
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
