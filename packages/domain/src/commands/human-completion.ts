import { isDecisionOther } from "../decision-other.js";
import type { Card, Decision, Delivery } from "../entities.js";
import { transition } from "../transitions.js";
import { systemCompletionCurrent } from "./completion-binding.js";
import { type CommandDraft, ensure, unwrap } from "./core.js";
import { deliveryDecisionAttachments } from "./decision-attachments.js";
import { assignDecision } from "./delegation.js";
import {
  designReviewOptions,
  recordDesignConclusion,
} from "./design-review.js";
import {
  experimentReviewOptions,
  recordExperimentConclusion,
} from "./experiment.js";
import { completionPassed } from "./merge.js";
import { resolveCardTemplate } from "./templates.js";

export const HUMAN_COMPLETION_REASON =
  "卡片模板规定完成申请由人验收，不能交给 PM 代为决定。";

const PENDING = ["open", "provisional", "snoozed"];

/** C-1077: what the owner is asked; equal means a re-raise would repeat it. */
const reviewShape = (
  q: Pick<
    Decision,
    "question" | "options" | "recommended" | "experiment_review"
  >,
) =>
  JSON.stringify([
    q.question,
    q.options.map((o) => [o.key, o.description, o.impact]),
    q.recommended,
    // C-1111: a new PM recommendation or change list updates the review.
    ...(q.experiment_review ? [q.experiment_review] : []),
  ]);

/** A human Decider reviews a version-bound approval in the existing decision flow. */
export function requestHumanCompletionReview(
  d: CommandDraft,
  card: Card,
  delivery: Delivery,
): Decision | undefined {
  const template = resolveCardTemplate(d, card);
  if (
    template.completion.mode !== "review" ||
    template.completion.reviewer !== "human"
  )
    return undefined;
  // C-954: a design card's review carries its schemes; the choice is the conclusion.
  const design = designReviewOptions(d, card);
  // C-1088: an experiment version is adopted, iterated on or abandoned.
  const experiment = design
    ? undefined
    : experimentReviewOptions(d, card, delivery);
  const question = design
    ? `验收 ${card.id} 的完成申请 ${delivery.id}，并选定设计方案`
    : (experiment?.question ?? `验收 ${card.id} 的完成申请 ${delivery.id}`);
  const options = design?.options ??
    experiment?.options ?? [
      { key: "approve", description: "验收通过", impact: "进入合并或完成" },
      { key: "reject", description: "退回修改", impact: "重新提交完成申请" },
    ];
  const recommended =
    design?.recommended ?? experiment?.recommended ?? "approve";
  const experimentReview = experiment?.experiment_review;
  const shape = reviewShape({
    question,
    options,
    recommended,
    ...(experimentReview ? { experiment_review: experimentReview } : {}),
  });
  const reviews = d
    .list("decisions")
    .filter((q) => q.card_id === card.id && q.trigger === "completion_review");
  const sameDelivery = reviews.filter(
    (q) =>
      q.kind === "approve" &&
      "delivery_id" in q.target &&
      q.target.delivery_id === delivery.id,
  );
  // C-1077: one pending review per delivery; the same question raised again
  // (e.g. two triggers in a row) is the one already pending, not a new push.
  const pending = sameDelivery.find(
    (q) => PENDING.includes(q.status) && reviewShape(q) === shape,
  );
  if (pending) return pending;
  // C-1078: the same delivery's unanswered review takes the new content in
  // place (same number, no new push) instead of being replaced.
  const unanswered = sameDelivery.find((q) =>
    ["open", "snoozed"].includes(q.status),
  );
  if (unanswered) {
    const {
      suggestion,
      attachment_ids: _ids,
      attachments_omitted: _omitted,
      experiment_review: _review,
      ...kept
    } = unanswered;
    const updated: Decision = {
      ...kept,
      question,
      options,
      recommended,
      ...(experimentReview ? { experiment_review: experimentReview } : {}),
      ...deliveryDecisionAttachments(d, card, delivery),
      ...(suggestion && options.some((o) => o.key === suggestion.option)
        ? { suggestion }
        : {}),
    };
    d.put("decisions", updated);
    d.emit(
      "decision_revised",
      card.id,
      { decision_id: updated.id, delivery_id: delivery.id },
      {
        type: "status_change",
        body: `${updated.id} 的选项已更新：${options.map((o) => `${o.key} ${o.description}`).join("；")}`,
        decision_id: updated.id,
      },
    );
    return updated;
  }
  // C-1077: after a free-text "其他" the answer is carried out by PM Office
  // (record_decision other_reading), never by asking the same question again.
  const last = sameDelivery.at(-1);
  ensure(
    !(
      last?.status === "resolved" &&
      isDecisionOther(last.resolution?.option) &&
      !last.other_reading &&
      reviewShape(last) === shape
    ),
    "illegal_transition",
    `所有者已在 ${last?.id ?? ""} 选了“其他”，不能原样重发同一个验收拍板；请 PM Office 按原话用 record_decision 的 other_reading 落实，看不出意图时在卡上用一句话问所有者`,
  );
  // A replacement request withdraws the old human review, just as verifier targets do.
  for (const old of reviews)
    if (PENDING.includes(old.status))
      d.put("decisions", {
        ...old,
        status: unwrap(transition("decision", old.status, "supersede")),
      });
  const id = d.ids.next(d.state.project_id, "decision");
  const decision: Decision = assignDecision(d, {
    id,
    key: id,
    card_id: card.id,
    raised_by: "system",
    kind: "approve",
    trigger: "completion_review",
    category: "feature_detail",
    target: { delivery_id: delivery.id },
    question,
    context: delivery.summary,
    ...(delivery.plain_summary
      ? { plain_summary: { ...delivery.plain_summary } }
      : {}),
    options,
    recommended,
    ...(experimentReview ? { experiment_review: experimentReview } : {}),
    affected_cards: [card.id],
    affected_work_items: [delivery.work_item_id],
    // C-809: what to judge and against what, without leaving the decision.
    ...deliveryDecisionAttachments(d, card, delivery),
    ...(card.acceptance_criteria.length
      ? { acceptance_criteria_snapshot: [...card.acceptance_criteria] }
      : {}),
    blocking: false,
    decider: "human",
    // The template names the human as the completion reviewer: PM Ops never
    // takes it over, whatever the delegation preference says.
    human_required_reason: HUMAN_COMPLETION_REASON,
    doc_refs: [],
    status: "open",
  });
  d.put("decisions", decision);
  d.emit(
    "decision_requested",
    card.id,
    { decision_id: id, affected_work_items: [] },
    { type: "decision_request", decision_id: id, body: decision.question },
  );
  return decision;
}
export function resolveHumanCompletionReview(
  d: CommandDraft,
  decision: Decision,
  option: string,
  /** C-1077: a PM Office reading of "其他" names the words it carries out. */
  reading?: { readonly raw_quote: string },
): void {
  ensure(
    decision.kind === "approve" &&
      "delivery_id" in decision.target &&
      decision.card_id,
    "invariant_violation",
    "完成验收必须绑定交付",
  );
  const delivery = d.get("deliveries", decision.target.delivery_id);
  const card = d.card(decision.card_id);
  ensure(
    systemCompletionCurrent(d, card, delivery),
    "stale_target",
    "系统完成申请的产出或审核依据已失效",
  );
  ensure(
    !d.assignment ||
      (!d
        .list("runs")
        .some(
          (r) =>
            r.id === delivery.run_id && r.assignment_id === d.assignment?.id,
        ) &&
        !d
          .list("assignments")
          .some(
            (a) =>
              a.scope === "work_item" &&
              a.work_item_id === delivery.work_item_id &&
              (a.id === d.assignment?.id ||
                (a.employee_id !== undefined &&
                  a.employee_id === d.assignment?.employee_id)),
          )),
    "unauthorized",
    "The author or employee cannot review their own completion request",
  );
  const template = resolveCardTemplate(d, card);
  ensure(
    template.completion.mode === "review" &&
      template.completion.reviewer === "human" &&
      delivery.kind === "card_completion" &&
      delivery.status === "submitted" &&
      card.status === "review",
    "stale_target",
    "完成申请已失效",
  );
  ensure(
    decision.options.some((o) => o.key === option),
    "validation_failed",
    "完成验收没有这个选项",
  );
  // C-954: every option but "reject" passes; a design scheme is also the conclusion.
  const passed = option !== "reject";
  d.put("deliveries", {
    ...delivery,
    status: unwrap(
      transition("delivery", delivery.status, passed ? "accept" : "reject"),
    ),
  });
  // C-1077: the owner's own words travel with the rework, whichever way
  // the answer was given.
  const words = [
    ...new Set(
      (reading
        ? [reading.raw_quote]
        : [decision.resolution?.raw_quote, decision.resolution?.rationale]
      ).flatMap((w) => (w?.trim() ? [w.trim()] : [])),
    ),
  ].join("\n");
  d.emit("completion_reviewed", card.id, {
    decision_id: decision.id,
    delivery_id: delivery.id,
    verdict: passed ? "pass" : "reject",
    rework_allowed: !passed,
    ...(passed && option !== "approve" ? { option } : {}),
    ...(!passed && words ? { rework_note: words } : {}),
    ...(reading ? { other_reading: true } : {}),
  });
  if (passed) {
    completionPassed(
      d,
      recordDesignConclusion(d, card, decision, option),
      delivery,
    );
    recordExperimentConclusion(d, card, decision, option);
    return;
  }
  d.put("cards", {
    ...card,
    status: unwrap(
      transition("card", card.status, "completion_review_rejected"),
    ),
  });
  returnSystemCompletion(d, delivery);
}

/**
 * C-1077 (FEY-C-69): a returned system completion goes back to its author.
 * The accepted product stays on record, but its item needs a new delivery,
 * so the aggregator cannot rebuild the same completion from the same
 * output (for example after a later card edit) and the rework is woken.
 */
function returnSystemCompletion(d: CommandDraft, delivery: Delivery): void {
  if (!delivery.system_completion) return;
  const producer = d.work(delivery.work_item_id);
  if (producer.kind === "produce" && producer.status === "accepted")
    d.put("work_items", d.move(producer, "request_changes"));
}
