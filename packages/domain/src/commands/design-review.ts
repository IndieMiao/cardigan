import {
  DESIGN_KEEP_CURRENT_OPTION,
  DESIGN_REJECT_OPTION,
  describeDesignFollowup,
  designFollowupGap,
  hasImplementationCard,
  isDesignCard,
} from "../design-outcome.js";
import type {
  Card,
  Decision,
  DesignOutcome,
  DesignUndecided,
} from "../entities.js";
import { appendEvents } from "../event-index.js";
import { type CommandDraft, ensure } from "./core.js";
import { resolveCardTemplate } from "./templates.js";

/**
 * C-954: the design-card parts of completion. The follow-up gate, the scheme
 * options of the human completion review, the conclusion it records, and
 * "其他" leaving the follow-up undecided until PM Office carries it out.
 */

/** Whether this card is a design card under its fixed template. */
export function designCard(d: CommandDraft, card: Card): boolean {
  return isDesignCard(
    resolveCardTemplate(d, card),
    d.list("work_items").filter((w) => w.card_id === card.id),
  );
}

/** A completion request or manual completion of a design card needs a follow-up. */
export function requireDesignFollowups(d: CommandDraft, card: Card): void {
  if (!designCard(d, card)) return;
  const gap = designFollowupGap(card.design_outcome);
  ensure(!gap, "invariant_violation", gap ?? "", {
    completion_precondition: true,
    design_followups_missing: true,
  });
}

/**
 * The system cannot aggregate a design card's completion yet: say so once
 * per product set, on the timeline and to PM, instead of waiting silently.
 */
export function deferDesignCompletion(
  d: CommandDraft,
  card: Card,
  productIds: readonly string[],
): boolean {
  if (!designCard(d, card)) return false;
  const gap = designFollowupGap(card.design_outcome);
  if (!gap) return false;
  const key = JSON.stringify([...productIds].sort());
  if (
    !appendEvents(d.state.events, d.events).some(
      (e) =>
        e.type === "design_followups_missing" &&
        e.card_id === card.id &&
        (e.payload as Record<string, unknown>).key === key,
    )
  )
    d.emit(
      "design_followups_missing",
      card.id,
      { key, reason: gap },
      { type: "system", body: `系统未生成完成申请：${gap}。` },
    );
  return true;
}

export interface DesignReviewOptions {
  readonly options: Decision["options"];
  readonly recommended: string;
}

/** Options of a design card's human completion review, when it offers schemes. */
export function designReviewOptions(
  d: CommandDraft,
  card: Card,
): DesignReviewOptions | undefined {
  const schemes = card.design_outcome?.options;
  if (!schemes?.length || !designCard(d, card)) return undefined;
  const options: Decision["options"] = [
    ...schemes.map((o) => ({
      key: o.key,
      description: o.description,
      impact: o.requires_implementation
        ? "验收通过，选定此方案；需要改代码，按此方案开实现卡"
        : "验收通过，选定此方案；不需要改代码",
    })),
    {
      key: DESIGN_KEEP_CURRENT_OPTION,
      description: "维持现状",
      impact: "验收通过，不改现有设计",
    },
    {
      key: DESIGN_REJECT_OPTION,
      description: "需要修改",
      impact: "退回设计，重新提交完成申请",
    },
  ];
  return {
    options,
    recommended: schemes[0]?.key ?? DESIGN_KEEP_CURRENT_OPTION,
  };
}

function putOutcome(d: CommandDraft, card: Card, outcome: DesignOutcome) {
  const next: Card = { ...card, design_outcome: outcome };
  d.put("cards", next);
  return next;
}

function withoutUndecided(outcome: DesignOutcome): DesignOutcome {
  const { undecided: _, ...rest } = outcome;
  return rest;
}

/** Mark the follow-up undecided and tell PM Office and Ops to act this round. */
export function markDesignUndecided(
  d: CommandDraft,
  card: Card,
  undecided: DesignUndecided,
  body: string,
): Card {
  const current = card.design_outcome;
  const next = putOutcome(d, card, {
    followups: current?.followups ?? [],
    ...(current?.options ? { options: current.options } : {}),
    ...(current?.conclusion ? { conclusion: current.conclusion } : {}),
    undecided,
    updated_by: d.author,
    updated_at: d.now,
  });
  d.emit(
    "design_outcome_undecided",
    card.id,
    {
      card_id: card.id,
      reason: undecided.reason,
      decision_id: undecided.decision_id,
      ...(undecided.reason === "other"
        ? { raw_quote: undecided.raw_quote }
        : {}),
    },
    { type: "system", decision_id: undecided.decision_id, body },
  );
  return next;
}

/** The owner passed a design card's completion review: record the conclusion. */
export function recordDesignConclusion(
  d: CommandDraft,
  card: Card,
  decision: Decision,
  option: string,
): Card {
  if (!designCard(d, card)) return card;
  const scheme = card.design_outcome?.options?.find((o) => o.key === option);
  const chosen = decision.options.find((o) => o.key === option);
  const conclusion = {
    option,
    description: scheme?.description ?? chosen?.description ?? option,
    requires_implementation: scheme?.requires_implementation ?? false,
    decision_id: decision.id,
    at: d.now,
  };
  const base = card.design_outcome
    ? withoutUndecided(card.design_outcome)
    : undefined;
  let next = putOutcome(d, card, {
    followups: base?.followups ?? [],
    ...(base?.options ? { options: base.options } : {}),
    conclusion,
    updated_by: d.author,
    updated_at: d.now,
  });
  const followups = next.design_outcome?.followups ?? [];
  d.emit(
    "design_conclusion_recorded",
    card.id,
    {
      card_id: card.id,
      decision_id: decision.id,
      option,
      requires_implementation: conclusion.requires_implementation,
    },
    {
      type: "status_change",
      decision_id: decision.id,
      body: `设计结论（${decision.id}）：${conclusion.description}。后续去向：${followups.map(describeDesignFollowup).join("；") || "未写"}`,
    },
  );
  if (
    conclusion.requires_implementation &&
    !hasImplementationCard(next.design_outcome)
  )
    next = markDesignUndecided(
      d,
      next,
      {
        reason: "needs_implementation_card",
        decision_id: decision.id,
        at: d.now,
      },
      `所选方案“${conclusion.description}”需要改代码，后续去向还没有实现卡，保持未定；请 PM 本轮开实现卡并用 update_card 的 design_outcome.followups 登记。`,
    );
  return next;
}

/**
 * C-954: "其他" with free text on a design card's completion review is no
 * conclusion yet. C-1077: the follow-up stays undecided until PM Office
 * carries out the owner's words (record_decision other_reading); the same
 * review is never raised again.
 */
export function designOtherChosen(d: CommandDraft, decision: Decision): void {
  if (decision.trigger !== "completion_review" || !decision.card_id) return;
  const card = d.card(decision.card_id);
  if (!designCard(d, card)) return;
  const quote = decision.resolution?.raw_quote ?? "";
  markDesignUndecided(
    d,
    card,
    {
      reason: "other",
      decision_id: decision.id,
      raw_quote: quote,
      at: d.now,
    },
    `所有者在 ${decision.id} 选了“其他”：“${quote}”。设计卡的后续去向暂定为未定，等 PM Office 按原话落实，不再原样重发这个拍板。`,
  );
}

/** C-1077: a "其他" read as needs-changes leaves nothing undecided to chase. */
export function clearDesignOther(
  d: CommandDraft,
  card: Card,
  decisionId: Decision["id"],
): void {
  const outcome = card.design_outcome;
  if (
    outcome?.undecided?.reason !== "other" ||
    outcome.undecided.decision_id !== decisionId
  )
    return;
  putOutcome(d, card, {
    ...withoutUndecided(outcome),
    updated_by: d.author,
    updated_at: d.now,
  });
}
