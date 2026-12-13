import type { Actor, WorkItem } from "../entities.js";
import type { Result } from "../errors.js";
import { isAdminActor } from "../human-identity.js";
import type { CardId, WorkItemId } from "../ids.js";
import { transition } from "../transitions.js";
import {
  type CommandDraft,
  type CommandEffect,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  unwrap,
} from "./core.js";
import { isPmOps } from "./delegation.js";
import { supersedeDelivery } from "./delivery-invalidation.js";
import { invalidateReviewReuse } from "./review-reuse.js";
import { requestPlanConfirmation } from "./review-strategy.js";
import { isSystemIndependentReview } from "./system-verifiers.js";
import { resolveCardTemplate } from "./templates.js";
import { settleVerifiedDelivery } from "./verifier-settlement.js";
import { requireNoWaitCycle } from "./work-wait-cycles.js";

export interface ReplaceVerificationWorkItemParams {
  readonly work_item_id: WorkItemId;
  /** Expected scope and template identity, checked against the fresh snapshot. */
  readonly card_id: CardId;
  readonly template_key: string;
  readonly reason: string;
  /**
   * C-996: register an existing required independent review on the same card
   * and target as the replacement instead of creating a new item.
   */
  readonly replacement_work_item_id?: WorkItemId;
}

export function replaceVerificationWorkItem(
  state: CommandState,
  actor: Actor,
  p: ReplaceVerificationWorkItemParams,
  ports: CommandPorts,
): Result<CommandEffect<WorkItem>> {
  return command(state, actor, "replace_verification_work_item", ports, (d) => {
    ensure(
      isAdminActor(actor) || isPmOps(d),
      "forbidden_tool",
      "只有常驻 PM Ops 或人可以替换验证项",
    );
    const old = d.list("work_items").find((w) => w.id === p.work_item_id);
    ensure(old, "not_found", "原验证项不存在");
    ensure(
      old.kind === "verify",
      "validation_failed",
      "只能替换验证项，不能替换产出项",
    );
    ensure(
      old.card_id === p.card_id,
      "validation_failed",
      "新旧验证项必须属于同一卡片",
    );
    const card = d.card(old.card_id);
    ensure(
      !["done", "cancelled", "awaiting_merge"].includes(card.status),
      "illegal_transition",
      "卡片已关闭或待合并；待合并时须先按现有流程退回修改",
    );
    ensure(
      !old.replaced_by_work_item_id,
      "illegal_transition",
      "原验证项已经被替换",
    );
    ensure(
      typeof p.reason === "string" && p.reason.trim(),
      "validation_failed",
      "替换原因不能为空",
    );
    const template = resolveCardTemplate(d, card);
    const definition = template.work_items.find(
      (w) => w.key === old.template_key,
    );
    // C-996: the system-added independent review has no template definition;
    // its slot is fixed by role and target instead.
    const system = isSystemIndependentReview(template, old);
    ensure(
      old.template_key &&
        old.template_key === p.template_key &&
        (system ||
          (definition?.kind === "verify" &&
            definition.role_id === old.role_id)),
      "validation_failed",
      "新旧验证项必须使用卡片固定模板中的同一验证项 key 和角色，或是系统补充的独立复核项",
    );
    const target = old.target_work_item_id
      ? d.work(old.target_work_item_id)
      : undefined;
    ensure(
      system
        ? target?.kind === "produce" && target.card_id === card.id
        : definition?.target_work_item_key
          ? target?.kind === "produce" &&
            target.card_id === card.id &&
            target.template_key === definition.target_work_item_key
          : target === undefined,
      "validation_failed",
      system
        ? "系统补充的独立复核项必须指向本卡的产出项"
        : "原验证目标与卡片模板不一致",
    );
    const assignment = old.assignment_id
      ? d.list("assignments").find((a) => a.id === old.assignment_id)
      : undefined;
    ensure(
      old.status === "cancelled" ||
        (assignment?.scope === "work_item" &&
          assignment.work_item_id === old.id &&
          assignment.status === "released"),
      "illegal_transition",
      "原验证项须已取消，或其 Assignment 已释放",
    );

    const existing =
      p.replacement_work_item_id === undefined
        ? undefined
        : adoptable(d, old, p.replacement_work_item_id);

    // Never repoint an Assignment. The replacement starts without any identity,
    // review or blocker; historical records remain attached to the original.
    // An adopted existing item keeps its own Assignment and reviews, and takes
    // over the template key so it can no longer be made optional or cancelled.
    const replacement: WorkItem = existing
      ? { ...existing, template_key: old.template_key }
      : {
          id: d.ids.next(state.project_id, "work_item"),
          card_id: old.card_id,
          kind: "verify",
          title: old.title,
          role_id: old.role_id,
          template_key: old.template_key,
          // The system's independent review is never optional (C-790, C-996).
          required: system || old.required,
          depends_on: [...old.depends_on],
          completion_criteria: [...old.completion_criteria],
          ...(old.requirements === undefined
            ? {}
            : { requirements: old.requirements }),
          max_review_rounds: old.max_review_rounds,
          ...(old.target_work_item_id
            ? { target_work_item_id: old.target_work_item_id }
            : {}),
          ...(old.review_plan_target
            ? { review_plan_target: old.review_plan_target }
            : {}),
          status: "todo",
        };
    // Withdraw version-bound approvals rather than editing requested_verifiers.
    // A targeted product must be delivered again; completion always needs a new request.
    const invalidated = d
      .list("deliveries")
      .filter(
        (v) =>
          v.status !== "superseded" &&
          d.work(v.work_item_id).card_id === card.id &&
          (v.kind === "card_completion" ||
            (v.requested_verifiers.includes(old.id) &&
              !v.requested_verifiers.includes(replacement.id))),
      );
    for (const delivery of invalidated) {
      supersedeDelivery(d, card, delivery);
      for (const decision of d.list("decisions"))
        if (
          decision.trigger === "completion_review" &&
          decision.kind === "approve" &&
          "delivery_id" in decision.target &&
          decision.target.delivery_id === delivery.id &&
          decision.status === "open"
        )
          d.put("decisions", {
            ...decision,
            status: unwrap(
              transition("decision", decision.status, "supersede"),
            ),
          });
      for (const id of delivery.requested_verifiers) {
        const verifier = d.work(id);
        if (
          ["ready", "in_progress", "failed", "passed"].includes(verifier.status)
        )
          d.put("work_items", d.move(verifier, "target_withdrawn"));
      }
    }
    let retired = d.work(old.id);
    if (retired.status === "passed")
      retired = d.move(retired, "target_withdrawn");
    if (retired.status !== "cancelled") retired = d.move(retired, "cancel");
    const { review_plan_target, ...historical } = retired;
    d.put("work_items", {
      ...historical,
      required: false,
      replaced_by_work_item_id: replacement.id,
    });
    d.put(
      "work_items",
      existing
        ? { ...d.work(existing.id), template_key: old.template_key }
        : replacement,
    );
    // Dependencies keep referring to the active obligation, not a cancelled predecessor.
    let rewired = false;
    for (const item of d.list("work_items"))
      if (
        item.card_id === card.id &&
        !item.replaced_by_work_item_id &&
        item.depends_on.includes(old.id)
      ) {
        d.put("work_items", {
          ...item,
          depends_on: [
            ...new Set(
              item.depends_on.flatMap((id) =>
                id !== old.id
                  ? [id]
                  : item.id === replacement.id
                    ? []
                    : [replacement.id],
              ),
            ),
          ],
        });
        rewired = true;
      }
    // A fresh item has no dependents of its own; an adopted one might.
    if (existing && rewired)
      requireNoWaitCycle(
        d.list("work_items").filter((w) => w.card_id === card.id),
        replacement.id,
      );
    d.emit(
      "work_item_replaced",
      card.id,
      {
        work_item_id: old.id,
        replacement_work_item_id: replacement.id,
        template_key: old.template_key,
        target_work_item_id: old.target_work_item_id ?? null,
        reason: p.reason.trim(),
        existing_replacement: existing !== undefined,
        superseded_deliveries: invalidated.map((v) => v.id),
      },
      {
        type: "status_change",
        work_item_id: replacement.id,
        body: existing
          ? `验证项 ${old.id} 已登记由已有的 ${replacement.id} 替换：${p.reason.trim()}。${invalidated.length ? `已作废 ${invalidated.map((v) => v.id).join("、")}，请重新提交受影响交付及完成申请。` : ""}`
          : `验证项 ${old.id} 已由 ${replacement.id} 替换：${p.reason.trim()}。请指派新项，并重新提交受影响交付及完成申请。`,
        refs: [
          { kind: "work_item", id: old.id },
          { kind: "work_item", id: replacement.id },
        ],
      },
    );
    if (review_plan_target) {
      const proposal = d.get("decisions", review_plan_target)
        .review_intervention?.proposal;
      if (proposal)
        requestPlanConfirmation(d, replacement, review_plan_target, proposal);
    }
    invalidateReviewReuse(d);
    // The retired item no longer counts: when the adopted review has already
    // passed the current product delivery, it is accepted as on cancel (C-864).
    if (existing && old.target_work_item_id)
      settleVerifiedDelivery(d, old.target_work_item_id, {
        cancelled_work_item_id: old.id,
      });
    return d.work(replacement.id);
  });
}

/** C-996: an existing item may take over only the same independent review obligation. */
function adoptable(d: CommandDraft, old: WorkItem, id: WorkItemId): WorkItem {
  ensure(
    old.role_id === "independent_reviewer" && old.target_work_item_id,
    "validation_failed",
    "只有指向产出项的独立复核项可以登记已有工作项为替换",
  );
  const item = d.list("work_items").find((w) => w.id === id);
  ensure(item, "not_found", `替换项 ${id} 不存在`);
  ensure(
    item.id !== old.id &&
      item.card_id === old.card_id &&
      item.kind === "verify" &&
      item.role_id === "independent_reviewer" &&
      item.target_work_item_id === old.target_work_item_id,
    "validation_failed",
    "替换项必须是同卡、指向同一产出项的另一个独立复核项",
  );
  ensure(item.required, "validation_failed", `替换项 ${item.id} 必须是必需项`);
  ensure(
    item.status !== "cancelled" && !item.replaced_by_work_item_id,
    "illegal_transition",
    `替换项 ${item.id} 已取消或已被替换`,
  );
  ensure(
    item.template_key === undefined || item.template_key === old.template_key,
    "validation_failed",
    `替换项 ${item.id} 已属于模板验证项 ${item.template_key}`,
  );
  ensure(
    !old.review_plan_target,
    "illegal_transition",
    `${old.id} 有待确认的审核方案，请改为替换成新验证项`,
  );
  return item;
}
