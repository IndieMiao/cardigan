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
import { completionPassed } from "./merge.js";
import { resolveCardTemplate } from "./templates.js";

export const HUMAN_COMPLETION_REASON =
  "卡片模板规定完成申请由人验收，不能交给 PM 代为决定。";
/** A human Decider reviews a version-bound approval in the existing decision flow. */
export function requestHumanCompletionReview(
  d: CommandDraft,
  card: Card,
  delivery: Delivery,
  /** C-954: PM re-raises after the owner answered "其他" in free text. */
  reask?: { readonly note: string; readonly recommended?: string },
): Decision | undefined {
  const template = resolveCardTemplate(d, card);
  if (
    template.completion.mode !== "review" ||
    template.completion.reviewer !== "human"
  )
    return undefined;
  // A replacement request withdraws the old human review, just as verifier targets do.
  for (const old of d.list("decisions")) {
    if (
      old.card_id === card.id &&
      old.trigger === "completion_review" &&
      ["open", "provisional"].includes(old.status)
    )
      d.put("decisions", {
        ...old,
        status: unwrap(transition("decision", old.status, "supersede")),
      });
  }
  const id = d.ids.next(d.state.project_id, "decision");
  // C-954: a design card's review carries its schemes; the choice is the conclusion.
  const design = designReviewOptions(d, card, reask?.recommended);
  const decision: Decision = assignDecision(d, {
    id,
    key: id,
    card_id: card.id,
    raised_by: "system",
    kind: "approve",
    trigger: "completion_review",
    category: "feature_detail",
    target: { delivery_id: delivery.id },
    question: design
      ? `验收 ${card.id} 的完成申请 ${delivery.id}，并选定设计方案`
      : `验收 ${card.id} 的完成申请 ${delivery.id}`,
    context: reask
      ? `PM 重新发起：${reask.note}\n\n${delivery.summary}`
      : delivery.summary,
    ...(delivery.plain_summary
      ? { plain_summary: { ...delivery.plain_summary } }
      : {}),
    options: design?.options ?? [
      { key: "approve", description: "验收通过", impact: "进入合并或完成" },
      { key: "reject", description: "退回修改", impact: "重新提交完成申请" },
    ],
    recommended: design?.recommended ?? "approve",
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
  d.emit("completion_reviewed", card.id, {
    decision_id: decision.id,
    delivery_id: delivery.id,
    verdict: passed ? "pass" : "reject",
    rework_allowed: !passed,
    ...(passed && option !== "approve" ? { option } : {}),
  });
  if (passed)
    completionPassed(
      d,
      recordDesignConclusion(d, card, decision, option),
      delivery,
    );
  else
    d.put("cards", {
      ...card,
      status: unwrap(
        transition("card", card.status, "completion_review_rejected"),
      ),
    });
}
