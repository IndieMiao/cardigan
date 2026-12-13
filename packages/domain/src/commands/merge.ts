import { autoRiskMergeReason } from "../auto-risk.js";
import { categoryDelegated } from "../decision-authorization.js";
import { isDecisionOther } from "../decision-other.js";
import { isReviewStale } from "../derived.js";
import type {
  Actor,
  Card,
  Decision,
  Delivery,
  HumanAction,
} from "../entities.js";
import type { Result } from "../errors.js";
import { appendEvents } from "../event-index.js";
import { flowAtLeast } from "../flow.js";
import { isMergePrerequisite } from "../human-action.js";
import type { CardId } from "../ids.js";
import { cardMergeCandidates as candidates } from "../merge-candidates.js";
import { autoMergePaused } from "../preferences.js";
import { transition } from "../transitions.js";
import {
  type AdminOnlyState,
  adminOnlyMessage,
  decisionAdminOnlyReason,
  humanEvidenceFor,
  humanMayHandle,
} from "./admin-only.js";
import { requireCardDependencies } from "./card-dependencies.js";
import { systemCompletionCurrent } from "./completion-binding.js";
import {
  attempt,
  CommandDraft,
  type CommandEffect,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  unwrap,
} from "./core.js";
import { deliveryDecisionAttachments } from "./decision-attachments.js";
import {
  assignDecision,
  handoffDecision,
  mergeNeedsHuman,
  mergeRequiresHuman,
  riskTagAutoMergeAllowed,
} from "./delegation.js";
import { systemMergeBlockers } from "./merge-blockers.js";
import {
  acceptedCompletion as completion,
  mergeContext,
} from "./merge-context.js";

export { mergeContext } from "./merge-context.js";

import { reopenMerge } from "./merge-rework.js";
import { promptOfficePreMergeChecks } from "./office-pre-merge-prompt.js";
import { roleRuleConfirmationRequired } from "./role-rule-implementation.js";
import { screenshotCheckBlocker } from "./screenshot-check.js";
import {
  DISABLED_MERGE_GATE_REASON,
  systemMergeAuthority,
  systemMergeEnabled,
  systemMergeHumanReason,
} from "./system-merge-policy.js";
import { invalidTestReviewPasses } from "./test-review.js";

const newest = <T extends { readonly id: string }>(values: readonly T[]) =>
  [...values].sort(
    (a, b) => Number(b.id.replace(/\D/g, "")) - Number(a.id.replace(/\D/g, "")),
  )[0];
export interface MergePlan {
  readonly card_id: CardId;
  readonly title: string;
  readonly base_branch: string;
  readonly completion_id: Delivery["id"];
  readonly deliveries: readonly {
    readonly delivery_id: Delivery["id"];
    readonly work_item_id: Delivery["work_item_id"];
    readonly sha: string;
  }[];
}
/** C-65: a sensitive card needs a confirmation whatever its template says. */
function confirmsMerge(
  card: Card,
  state: Pick<CommandState, "project_id" | "project_preferences">,
) {
  return (
    systemMergeEnabled(state, card) ||
    !!card.sensitive ||
    (card.merge_policy ?? "confirm") === "confirm"
  );
}
/**
 * C-987/C-988 (plan appendix C.1): a person answered personally (Workbench or
 * local CLI). A merge confirmation with an administrator-only reason
 * (sensitive card, five-category content) takes only the administrator's
 * answer; an ordinary one a member's too. The reason is read from the current
 * cards, so a card flagged sensitive after a member's answer voids it.
 */
function answeredByHuman(q: Decision, state: AdminOnlyState) {
  return (
    humanEvidenceFor(
      state,
      q.resolution?.resolved_by,
      decisionAdminOnlyReason(state, q),
    ) && q.resolution?.via === "needs_you"
  );
}
function confirmation(
  decisions: readonly Decision[],
  card: Card,
  target: Delivery,
) {
  return newest(
    decisions.filter(
      (q) =>
        q.trigger === "merge_confirmation" &&
        q.card_id === card.id &&
        q.kind === "approve" &&
        "delivery_id" in q.target &&
        q.target.delivery_id === target.id,
    ),
  );
}
/**
 * Explicit holds include legacy records without a prerequisite until they are
 * reclassified. Work-item links extend their card scope; implicit field
 * follow-ups and read-only escalations do not hold a merge.
 */
export function mergeBlockingHumanActions(
  state: Pick<CommandState, "human_actions" | "work_items">,
  card_id: CardId,
): HumanAction[] {
  return state.human_actions.filter(
    (action) =>
      action.status === "open" &&
      isMergePrerequisite(action) &&
      (action.card_id === card_id ||
        action.blocked_work_items.some((id) =>
          state.work_items.some((w) => w.id === id && w.card_id === card_id),
        )),
  );
}
/** No Git IO: the caller checks these SHAs against the pinned delivery refs. */
export function mergePlan(state: CommandState, card_id: CardId) {
  return planFor(state, card_id, true);
}
/** Candidate preparation may precede confirmation; publication still uses mergePlan. */
export function prepareMergePlan(state: CommandState, card_id: CardId) {
  return planFor(state, card_id, false);
}
/** Shared with the observation path; confirmation only gates publication. */
export function mergeBlockingDecisions(
  state: CommandState,
  card_id: CardId,
  completion_id: Delivery["id"],
  confirmed: boolean,
) {
  return state.decisions.filter(
    (q) =>
      !(
        !confirmed &&
        q.trigger === "merge_confirmation" &&
        q.kind === "approve" &&
        "delivery_id" in q.target &&
        q.target.delivery_id === completion_id
      ) &&
      q.blocking &&
      ["open", "provisional", "snoozed"].includes(q.status) &&
      (q.card_id === card_id ||
        q.affected_cards.includes(card_id) ||
        q.affected_work_items.some((id) =>
          state.work_items.some((w) => w.id === id && w.card_id === card_id),
        )),
  );
}
function planFor(state: CommandState, card_id: CardId, confirmed: boolean) {
  return attempt((): MergePlan => {
    const { card, target } = mergeContext(state, card_id);
    requireCardDependencies(
      new CommandDraft(
        state,
        { kind: "system", project_id: state.project_id },
        "system_complete_card",
      ),
      card,
    );
    if (confirmed)
      ensure(!card.hold, "illegal_transition", "卡片已暂停，请先解除暂停");
    ensure(
      systemCompletionCurrent(
        new CommandDraft(
          state,
          { kind: "system", project_id: state.project_id },
          "system_complete_card",
        ),
        card,
        target,
      ),
      "stale_target",
      "系统完成申请的产出或审核依据已失效",
    );
    ensure(
      card.repo && card.base_branch && card.merge_policy !== "none",
      "invariant_violation",
      "Git 合并需要仓库、基线和合并策略",
    );
    const deliveries = candidates(state, card);
    ensure(
      deliveries.length > 0,
      "invariant_violation",
      "No accepted Git delivery to merge",
    );
    ensure(
      !invalidTestReviewPasses(
        state,
        state.deliveries.filter((v) =>
          deliveries.some((d) => d.delivery_id === v.id),
        ),
      ).length,
      "stale_target",
      "增量复核的隔离证据已失效，请重新交付并完整复核",
    );
    // Recheck inherited proof at publication, including a previously human-confirmed merge.
    const selected = new Set([
      target.id,
      ...deliveries.map((v) => v.delivery_id),
    ]);
    ensure(
      !state.deliveries.some(
        (v) =>
          selected.has(v.id) &&
          v.reused_reviews?.some((id) => {
            const review = state.reviews.find((r) => r.id === id);
            return !review || isReviewStale(review, v);
          }),
      ),
      "stale_target",
      "沿用的审核已失效，请重新交付并审核",
    );
    if (
      confirmed &&
      (confirmsMerge(card, state) ||
        confirmation(state.decisions, card, target)?.decider === "system" ||
        mergeNeedsHuman(
          state.decisions,
          state.cards,
          card.id,
          state.project_preferences?.find((p) => p.id === state.project_id),
          state.events,
          state.members,
        ) ||
        autoRiskMergeReason(state, card.id) ||
        roleRuleConfirmationRequired(state, card.id) ||
        (flowAtLeast(card, 2) &&
          confirmation(state.decisions, card, target)?.human_required_reason))
    ) {
      const q = confirmation(state.decisions, card, target);
      ensure(
        q?.status === "resolved" && q.resolution?.option === "merge",
        "illegal_transition",
        "Merge confirmation has not been granted for this completion",
      );
      if (
        (systemMergeEnabled(state, card) || q.decider === "system") &&
        !answeredByHuman(q, state)
      ) {
        ensure(
          q.decider === "system" &&
            q.resolution?.via === "system_rule" &&
            q.resolution.resolved_by === "system",
          "illegal_transition",
          "新版卡片须由系统或人亲自确认合并",
        );
        const humanReason = systemMergeHumanReason(state, q);
        ensure(
          !humanReason,
          "illegal_transition",
          humanReason ?? "系统合并资格已失效",
        );
        ensure(
          q.resolution.proxy_authority === systemMergeAuthority(state),
          "illegal_transition",
          "系统合并授权已失效",
        );
        ensure(
          !autoMergePaused(
            state.project_preferences?.find((p) => p.id === state.project_id),
          ),
          "illegal_transition",
          "自动合并已暂停",
        );
        const blockers = systemMergeBlockers(state, q);
        ensure(!blockers.length, "illegal_transition", blockers.join("；"));
      }
      // C-65: checked again at publication, so an earlier PM, Office or
      // timeout answer cannot outlive a flag set before the merge lands.
      ensure(
        !card.sensitive ||
          answeredByHuman(q, state) ||
          categoryDelegated(
            state.project_preferences?.find((p) => p.id === state.project_id),
            state.events,
            "sensitive",
          ),
        "illegal_transition",
        "敏感卡片的合并须由人亲自确认",
      );
      ensure(
        answeredByHuman(q, state) || riskTagAutoMergeAllowed(state, q),
        "illegal_transition",
        "风险标签卡已不满足独立复核条件，旧代理确认不能用于合并，须由人重新确认",
      );
      ensure(
        answeredByHuman(q, state) || !mergeRequiresHuman(state, q),
        "illegal_transition",
        "拍板对应依据或合并授权已失效，须重新确认合并",
      );
      // Q-336 (a): re-checked at publication, so a PM or timeout answer
      // cannot outlive a screenshot projection reset or redelivery.
      const screenshot = answeredByHuman(q, state)
        ? undefined
        : screenshotCheckBlocker(state, card);
      ensure(
        !screenshot,
        "illegal_transition",
        `${screenshot}，旧代理确认不能用于合并`,
      );
    }
    const decision = mergeBlockingDecisions(
      state,
      card.id,
      target.id,
      confirmed,
    )[0];
    // C-112: the message names the blocker so `merge status` and the loops'
    // skip logs can say which item holds the merge.
    ensure(
      !decision,
      "illegal_transition",
      `合并被未解决的阻塞拍板 ${decision?.id} 挡住`,
      { merge_blocker: true, completion_id: target.id },
    );
    const action = mergeBlockingHumanActions(state, card.id)[0];
    ensure(
      !action,
      "illegal_transition",
      `合并被待执行的人工事项 ${action?.id} 挡住`,
      { merge_blocker: true, completion_id: target.id },
    );
    return {
      card_id,
      title: card.title,
      base_branch: card.base_branch,
      completion_id: target.id,
      deliveries,
    };
  });
}
/**
 * C-95: the human sees the completion request's own card attachments
 * (screenshots, designs) on the merge confirmation, up to the shared limit.
 */
/** Neither a system return nor explicit human rework releases a human handoff. */
export function returnedHumanConfirmation(d: CommandDraft, card: Card) {
  const returned = appendEvents(d.state.events, d.events)
    .filter(
      (e) => e.card_id === card.id && e.type === "merge_changes_requested",
    )
    .sort((a, b) => b.seq - a.seq)[0];
  const p = returned?.payload as {
    via?: string;
    rule?: string;
    decision_id?: string;
    completion_id?: string;
    previous_confirmation_id?: string;
    previous_completion_id?: string;
  } | null;
  if (
    !(
      returned?.actor.kind === "system" &&
      p?.via === "system_rule" &&
      p.rule === "flow-v2/A1" &&
      flowAtLeast(card, 2)
    ) &&
    !(returned?.actor.kind === "human" && p?.via === "human_delivery_rework")
  )
    return undefined;
  return d
    .list("decisions")
    .find(
      (q) =>
        q.id === (p.previous_confirmation_id ?? p.decision_id) &&
        q.card_id === card.id &&
        q.trigger === "merge_confirmation" &&
        q.kind === "approve" &&
        "delivery_id" in q.target &&
        q.target.delivery_id ===
          (p.previous_completion_id ?? p.completion_id) &&
        q.status === "superseded" &&
        !!q.human_required_reason,
    );
}
function requestConfirmation(
  d: CommandDraft,
  card: Card,
  target: Delivery,
  forcedReason?: string,
) {
  const old = confirmation(d.list("decisions"), card, target);
  const inherited =
    old?.source_unrelated_human_required ||
    (flowAtLeast(card, 2) && old?.human_required_reason)
      ? old
      : returnedHumanConfirmation(d, card);
  const amends = old?.id ?? inherited?.id;
  if (old)
    d.put("decisions", {
      ...old,
      status: unwrap(transition("decision", old.status, "supersede")),
    });
  const id = d.ids.next(d.state.project_id, "decision");
  const autoRiskReason = autoRiskMergeReason(
    {
      cards: d.list("cards"),
      work_items: d.list("work_items"),
      deliveries: d.list("deliveries"),
    },
    card.id,
  );
  const humanRequiredReason =
    forcedReason ?? inherited?.human_required_reason ?? autoRiskReason;
  const sensitive =
    humanRequiredReason ??
    mergeNeedsHuman(
      d.list("decisions"),
      d.list("cards"),
      card.id,
      d.list("project_preferences").find((p) => p.id === d.state.project_id),
      appendEvents(d.state.events, d.events),
      d.state.members,
    );
  const draft: Decision = {
    id,
    key: id,
    card_id: card.id,
    raised_by: "system",
    trigger: "merge_confirmation",
    kind: "approve",
    target: { delivery_id: target.id },
    category: "general",
    question: `将 ${card.id} 合并到 ${card.base_branch}？`,
    context: sensitive ? `${target.summary}\n\n${sensitive}` : target.summary,
    // C-202: the producer's plain change note; absent on older completions.
    ...(target.plain_summary
      ? { plain_summary: { ...target.plain_summary } }
      : {}),
    options: [
      {
        key: "merge",
        description: "合并已通过验收的交付",
        impact: "更新中心仓库的基线分支",
      },
      {
        key: "hold",
        description: "暂缓合并",
        impact: "卡片继续等待合并",
      },
      {
        key: "request_changes",
        description: "退回修改",
        impact: "退回产出方修改，重新交付并审核",
      },
    ],
    recommended: "merge",
    affected_cards: [card.id],
    affected_work_items: [],
    ...deliveryDecisionAttachments(d, card, target),
    blocking: true,
    decider: "human",
    ...(humanRequiredReason
      ? { human_required_reason: humanRequiredReason }
      : {}),
    doc_refs: [],
    status: "open",
    ...(amends ? { amends } : {}),
    ...(inherited?.source_unrelated_human_required
      ? { source_unrelated_human_required: true as const }
      : {}),
  };
  // Flow Lite uses system authority; legacy PM preference and personal risk still apply.
  const reason = systemMergeEnabled(draftState(d), card)
    ? systemMergeHumanReason(draftState(d), draft)
    : undefined;
  const sourceId =
    card.source.kind === "decision" ? card.source.decision_id : undefined;
  // Attribute only a system-derived source-only cause. Existing handoffs and
  // unknown/legacy reasons remain human-required after a source exclusion.
  const sourceOnly =
    reason &&
    sourceId &&
    !humanRequiredReason &&
    !systemMergeHumanReason(
      {
        ...draftState(d),
        decisions: d.list("decisions").filter((q) => q.id !== sourceId),
      },
      draft,
    );
  const q = systemMergeEnabled(draftState(d), card)
    ? {
        ...draft,
        decider: reason ? ("human" as const) : ("system" as const),
        ...(reason
          ? {
              human_required_reason: reason,
              ...(sourceOnly
                ? { source_human_reason: { decision_id: sourceId, reason } }
                : {}),
              context: `${draft.context}\n\n${reason}`,
            }
          : {}),
      }
    : assignDecision(d, draft);
  d.put("decisions", q);
  d.emit(
    q.decider === "system" ? "system_merge_pending" : "decision_requested",
    card.id,
    { decision_id: id, affected_work_items: [] },
    { type: "decision_request", decision_id: id, body: q.question },
  );
  return q;
}
export function requestMergeChanges(
  d: CommandDraft,
  decision: Decision,
  reason: string,
  raw_quote: string,
  /** PM Ops returning after a failed check (§7.4): notice for Needs You. */
  delegated?: { readonly notice: string; readonly proxy_authority: string },
  /** C-192: the human returned with one click on the suggestion. */
  viaSuggestion = false,
) {
  ensure(
    decision.card_id &&
      decision.kind === "approve" &&
      "delivery_id" in decision.target,
    "invariant_violation",
    "Merge confirmation must target a completion request",
  );
  const card = d.card(decision.card_id);
  const target = completion(
    { work_items: d.list("work_items"), deliveries: d.list("deliveries") },
    card,
  );
  ensure(
    target.id === decision.target.delivery_id &&
      confirmation(d.list("decisions"), card, target)?.id === decision.id,
    "stale_target",
    "Merge confirmation belongs to an older completion request",
  );
  reopenMerge(d, card, target, target.work_item_id, "request_changes");
  d.emit(
    "merge_changes_requested",
    card.id,
    {
      decision_id: decision.id,
      completion_id: target.id,
      work_item_id: target.work_item_id,
      run_kind: "fix",
      reason,
      raw_quote,
      ...(delegated
        ? {
            via: "delegated",
            notice: delegated.notice,
            proxy_authority: delegated.proxy_authority,
          }
        : {}),
      ...(viaSuggestion ? { via_suggestion: true } : {}),
    },
    {
      type: "status_change",
      body: `${viaSuggestion ? "按建议处理，退回修改" : "退回修改"}：${reason}`,
      decision_id: decision.id,
      work_item_id: target.work_item_id,
    },
  );
}
export function completionPassed(
  d: CommandDraft,
  card: Card,
  target: Delivery,
) {
  requireCardDependencies(d, card);
  let next = {
    ...card,
    status: unwrap(transition("card", card.status, "completion_review_passed")),
  };
  if (
    candidates(
      { work_items: d.list("work_items"), deliveries: d.list("deliveries") },
      card,
    ).length === 0
  )
    next = {
      ...next,
      status: unwrap(transition("card", next.status, "merge_not_required")),
      resolution: "done",
    };
  else if (
    confirmsMerge(card, draftState(d)) ||
    mergeNeedsHuman(
      d.list("decisions"),
      d.list("cards"),
      card.id,
      d.list("project_preferences").find((p) => p.id === d.state.project_id),
      appendEvents(d.state.events, d.events),
      d.state.members,
    ) ||
    returnedHumanConfirmation(d, card) ||
    autoRiskMergeReason(
      {
        cards: d.list("cards"),
        work_items: d.list("work_items"),
        deliveries: d.list("deliveries"),
      },
      card.id,
    ) ||
    roleRuleConfirmationRequired(
      {
        ...d.state,
        work_items: d.list("work_items"),
        deliveries: d.list("deliveries"),
      },
      card.id,
    )
  )
    requestConfirmation(d, card, target);
  d.put("cards", next);
  // C-744: reviews and acceptance passed; the Office finishes its checks now.
  if (next.status === "awaiting_merge")
    promptOfficePreMergeChecks(d, next, "accepted", target.id);
}
/**
 * C-65: after the sensitive flag changes on a card awaiting merge, make the
 * current completion's confirmation match it. Marking supersedes a merge not
 * answered by the human personally (PM Ops, Office, timeout; the record is
 * kept) and asks the human again; an auto-policy card gets its first
 * confirmation. Unmarking an auto-policy card withdraws the unanswered one,
 * so the template's auto merge applies again. PM-held open confirmations are
 * handed over by the caller.
 */
export function syncSensitiveMerge(d: CommandDraft, card: Card) {
  if (card.status !== "awaiting_merge" || card.merge_policy === "none") return;
  const state = {
    work_items: d.list("work_items"),
    deliveries: d.list("deliveries"),
  };
  const target = attempt(() => completion(state, card));
  if (!target.ok || candidates(state, card).length === 0) return;
  const q = confirmation(d.list("decisions"), card, target.value);
  if (q && !["open", "provisional", "snoozed", "resolved"].includes(q.status))
    return;
  if (
    card.sensitive &&
    !categoryDelegated(
      d.list("project_preferences").find((p) => p.id === d.state.project_id),
      appendEvents(d.state.events, d.events),
      "sensitive",
    )
  ) {
    if (
      !q ||
      (q.status === "resolved" &&
        q.resolution?.option === "merge" &&
        !answeredByHuman(q, draftState(d)))
    )
      requestConfirmation(d, card, target.value);
    return;
  }
  if (
    q &&
    ["open", "snoozed"].includes(q.status) &&
    !confirmsMerge(card, draftState(d)) &&
    !autoRiskMergeReason(
      {
        cards: d.list("cards"),
        work_items: d.list("work_items"),
        deliveries: d.list("deliveries"),
      },
      card.id,
    ) &&
    !roleRuleConfirmationRequired(
      {
        ...d.state,
        work_items: d.list("work_items"),
        deliveries: d.list("deliveries"),
      },
      card.id,
    )
  ) {
    d.put("decisions", {
      ...q,
      status: unwrap(transition("decision", q.status, "supersede")),
    });
    d.emit(
      "decision_superseded",
      card.id,
      { decision_id: q.id, reason: "card_not_sensitive" },
      {
        type: "status_change",
        decision_id: q.id,
        body: `${q.id} 已作废：卡片不再敏感，按模板自动合并。`,
      },
    );
  }
}

/** Recheck pending/unpublished delegated confirmations after eligibility changes. */
export function syncRiskTagMerge(d: CommandDraft, card: Card) {
  if (card.status !== "awaiting_merge") return;
  const state = {
    project_id: d.state.project_id,
    project_preferences: d.list("project_preferences"),
    cards: d.list("cards"),
    decisions: d.list("decisions"),
    work_items: d.list("work_items"),
    deliveries: d.list("deliveries"),
    reviews: d.list("reviews"),
    events: appendEvents(d.state.events, d.events),
  };
  const target = attempt(() => completion(state, card));
  if (!target.ok) return;
  const q = confirmation(state.decisions, card, target.value);
  if (!q || riskTagAutoMergeAllowed(state, q)) return;
  const reason =
    "风险标签或独立复核资格已变化，当前不满足代确认条件，合并转交给人确认。";
  if (
    q.decider === "role:pm" &&
    ["open", "provisional", "snoozed"].includes(q.status)
  ) {
    handoffDecision(d, q, reason);
  } else if (
    q.status === "resolved" &&
    q.resolution?.option === "merge" &&
    !answeredByHuman(q, draftState(d))
  ) {
    // Keep the old resolution/authority as history; never resurrect it when
    // eligibility returns. The new confirmation has its own decision ID.
    const next = requestConfirmation(
      d,
      card,
      target.value,
      flowAtLeast(card, 4) ? reason : undefined,
    );
    d.put("decisions", { ...next, context: `${next.context}\n\n${reason}` });
    d.emit(
      "decision_superseded",
      card.id,
      {
        decision_id: q.id,
        reason: "risk_tag_merge_ineligible",
        replacement_decision_id: next.id,
      },
      {
        type: "status_change",
        decision_id: q.id,
        body: `${q.id} 的旧代理合并确认已作废：${reason}`,
      },
    );
  }
}
/** Compatibility hook: recheck current policy after a content decision changes. */
export function syncHumanDecidedMerges(d: CommandDraft) {
  for (const card of d.list("cards")) {
    syncSystemMerge(d, card);
    syncRiskTagMerge(d, card);
  }
}

/** Compatibility hook: role mappings no longer add a personal-consent gate. */
export function syncRoleRuleMerge(d: CommandDraft, card: Card) {
  syncSystemMerge(d, card);
}

/**
 * Q-336 (a): when the screenshot check stops qualifying (reset, withdrawn,
 * switch turned on after a delegated answer), an unpublished non-human merge
 * authorization is superseded and a new confirmation goes to the human, who
 * may merge or return it. The old resolution stays as history and is never
 * resurrected; human answers and open PM-held confirmations are untouched
 * (the latter stay blocked by systemMergeBlockers).
 */
export function syncScreenshotMerge(d: CommandDraft, card: Card) {
  if (card.status !== "awaiting_merge") return;
  const blocker = screenshotCheckBlocker(
    {
      project_id: d.state.project_id,
      project_preferences: d.list("project_preferences"),
      assignments: d.list("assignments"),
      work_items: d.list("work_items"),
      deliveries: d.list("deliveries"),
    },
    card,
  );
  if (!blocker) return;
  const decisions = d.list("decisions");
  const target = attempt(() =>
    completion(
      { work_items: d.list("work_items"), deliveries: d.list("deliveries") },
      card,
    ),
  );
  if (!target.ok) return;
  const q = confirmation(decisions, card, target.value);
  if (
    q?.status !== "resolved" ||
    q.resolution?.option !== "merge" ||
    answeredByHuman(q, draftState(d))
  )
    return;
  const reason = `截图核对资格已变化（${blocker}），旧代理合并确认作废，合并转交给人确认。`;
  const next = requestConfirmation(d, card, target.value);
  d.put("decisions", {
    ...next,
    decider: "human",
    context: `${next.context}\n\n${reason}`,
    human_required_reason: reason,
  });
  d.emit(
    "decision_superseded",
    card.id,
    {
      decision_id: q.id,
      reason: "screenshot_check_ineligible",
      replacement_decision_id: next.id,
    },
    {
      type: "status_change",
      decision_id: q.id,
      body: `${q.id} 的旧代理合并确认已作废：${reason}`,
    },
  );
}
export function requestMerge(
  state: CommandState,
  actor: Actor,
  p: { card_id: CardId },
  ports: CommandPorts,
): Result<CommandEffect<Decision>> {
  return command(state, actor, "request_merge", ports, (d) => {
    ensure(
      actor.kind === "human" ||
        (d.assignment?.scope === "standing" &&
          actor.kind === "assignment" &&
          actor.role_id === "pm" &&
          !actor.allowed_tools.includes("record_decision")),
      "unauthorized",
      "Only the human or PM Ops can request a merge",
    );
    const card = d.card(p.card_id);
    ensure(
      card.status === "awaiting_merge",
      "illegal_transition",
      "Card is not awaiting merge",
    );
    const target = completion(state, card);
    const q = confirmation(state.decisions, card, target);
    // C-682: after the human answered "其他", PM may ask again once handled.
    ensure(
      q?.status === "resolved" &&
        (q.resolution?.option === "hold" ||
          isDecisionOther(q.resolution?.option)),
      "illegal_transition",
      "Only a held merge can be requested again",
    );
    // C-988 (ADR 0013 §7.2): a member re-asks only ordinary merges.
    const reason = decisionAdminOnlyReason(state, q);
    ensure(
      humanMayHandle(actor, reason),
      "unauthorized",
      adminOnlyMessage(reason),
    );
    return requestConfirmation(d, card, target);
  });
}

function draftState(d: CommandDraft): CommandState {
  return {
    ...d.state,
    cards: d.list("cards"),
    decisions: d.list("decisions"),
    deliveries: d.list("deliveries"),
    work_items: d.list("work_items"),
    reviews: d.list("reviews"),
    project_preferences: d.list("project_preferences"),
    events: appendEvents(d.state.events, d.events),
  };
}
/** Preserve authorization history while adopting the current project and risk policy. */
export function syncSystemMerge(d: CommandDraft, card: Card) {
  if (card.status !== "awaiting_merge") return;
  const state = draftState(d);
  const target = attempt(() => completion(state, card));
  if (!target.ok) return;
  const q = confirmation(state.decisions, card, target.value);
  if (
    state.project_settings?.merge_gate_enabled === false &&
    q?.status === "open" &&
    q.decider === "system"
  ) {
    handoffDecision(d, q, DISABLED_MERGE_GATE_REASON);
    return;
  }
  if (
    systemMergeEnabled(state, card) &&
    q &&
    q.decider !== "system" &&
    (q.status === "open" ||
      (q.status === "resolved" &&
        q.resolution?.option === "merge" &&
        !answeredByHuman(q, draftState(d)))) &&
    !systemMergeHumanReason(state, q)
  ) {
    requestConfirmation(d, card, target.value);
    return;
  }
  if (systemMergeEnabled(state, card) && !q) {
    requestConfirmation(d, card, target.value);
    return;
  }
  // C-591: a PM hold leaves a system-held confirmation snoozed; recheck it too.
  if (
    q?.decider !== "system" ||
    !["open", "snoozed", "resolved"].includes(q.status)
  )
    return;
  const reason =
    (!systemMergeEnabled(state, card)
      ? "自动合并授权已关闭。"
      : systemMergeHumanReason(state, q)) ??
    (q.status === "resolved" &&
    q.resolution?.proxy_authority !== systemMergeAuthority(state)
      ? "系统合并授权已变化，须由人重新确认。"
      : undefined);
  if (!reason) return;
  const next = requestConfirmation(d, card, target.value, reason);
  d.emit(
    "decision_superseded",
    card.id,
    {
      decision_id: q.id,
      replacement_decision_id: next.id,
      reason: "system_merge_ineligible",
    },
    {
      type: "status_change",
      decision_id: q.id,
      body: `${q.id} 的系统合并确认已作废：${reason}`,
    },
  );
}
