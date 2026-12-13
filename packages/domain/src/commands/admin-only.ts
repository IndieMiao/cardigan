import type { Actor, Card, Decision, Event, HumanAction } from "../entities.js";
import { adminAuthored, isHumanAuthor } from "../human-identity.js";
import type { CardId } from "../ids.js";
import type { Member } from "../member.js";
import { highRiskCategories } from "../preferences.js";
import { mergeContentDecisions } from "./merge-content.js";

/**
 * C-988 (ADR 0013 §7.2): why a decision, human action or merge confirmation
 * belongs to the administrator alone. Anything else a member with a member
 * role in the project may handle; an observer handles nothing.
 *
 * - `high_risk_category`: spending, account, credential, data deletion or
 *   publishing (the five categories that go to the person by default);
 * - `sensitive_card`: its card or an affected card is marked sensitive;
 * - `owner_required`: a decision declared owner-only (C-753);
 * - `credential_prerequisite`: an action with a credential or external
 *   account prerequisite;
 * - `high_risk_merge`: a merge confirmation whose card carries a decision in
 *   one of the five categories (the merge classification of C-65).
 *
 * Delegation to PM Ops does not change the answer: it authorizes the PM, not
 * other people.
 */
export type AdminOnlyReason =
  | "high_risk_category"
  | "sensitive_card"
  | "owner_required"
  | "credential_prerequisite"
  | "high_risk_merge";

/** Short hover text for a disabled button (no explanatory captions). */
export const ADMIN_ONLY_REASON_TEXT: Readonly<Record<AdminOnlyReason, string>> =
  {
    high_risk_category:
      "花钱、凭据和账号、删除真实数据、对外发布只能由管理员处理",
    sensitive_card: "敏感卡上的事项只能由管理员处理",
    owner_required: "这条拍板已声明只能由管理员决定",
    credential_prerequisite: "凭据或外部账号前置只能由管理员处理",
    high_risk_merge: "这张卡涉及高风险事项，合并只能由管理员确认",
  };

export interface AdminOnlyState {
  readonly cards: readonly Pick<Card, "id" | "source" | "sensitive">[];
  readonly decisions: readonly Decision[];
  readonly events?: readonly Event[] | undefined;
  readonly members?: readonly Member[] | undefined;
}

const highRisk = (category: string | undefined | null) =>
  !!category && (highRiskCategories as readonly string[]).includes(category);

function sensitiveCard(
  state: AdminOnlyState,
  ids: readonly (CardId | undefined)[],
): boolean {
  return ids.some(
    (id) => id !== undefined && state.cards.find((c) => c.id === id)?.sensitive,
  );
}

/** A merge confirmation of this card is the administrator's (§7.2 items 2, 5). */
export function mergeAdminOnlyReason(
  state: AdminOnlyState,
  card_id: CardId | undefined,
): AdminOnlyReason | undefined {
  const card = state.cards.find((c) => c.id === card_id);
  if (!card) return undefined;
  if (card.sensitive) return "sensitive_card";
  return mergeContentDecisions(
    state.decisions,
    card,
    state.events ?? [],
    state.members ?? [],
  ).some((q) => highRisk(q.category))
    ? "high_risk_merge"
    : undefined;
}

/** ADR 0013 §7.2 for a decision (merge confirmations included). */
export function decisionAdminOnlyReason(
  state: AdminOnlyState,
  q: Pick<
    Decision,
    "category" | "card_id" | "affected_cards" | "trigger" | "owner_required"
  >,
): AdminOnlyReason | undefined {
  if (highRisk(q.category)) return "high_risk_category";
  if (q.owner_required) return "owner_required";
  if (sensitiveCard(state, [q.card_id, ...q.affected_cards]))
    return "sensitive_card";
  if (q.trigger === "merge_confirmation")
    return mergeAdminOnlyReason(state, q.card_id);
  return undefined;
}

/** ADR 0013 §7.2 for a human action. */
export function humanActionAdminOnlyReason(
  state: AdminOnlyState,
  action: Pick<HumanAction, "category" | "card_id" | "prerequisite">,
): AdminOnlyReason | undefined {
  if (highRisk(action.category)) return "high_risk_category";
  if (action.prerequisite) return "credential_prerequisite";
  if (sensitiveCard(state, [action.card_id])) return "sensitive_card";
  return undefined;
}

/**
 * Whether this actor may handle an item with this reason. Only people are
 * graded here (Agents follow their own tool and role rules): the
 * administrator handles everything, a member only items without a reason, an
 * observer nothing.
 */
export function humanMayHandle(
  actor: Actor,
  reason: AdminOnlyReason | undefined,
): boolean {
  if (actor.kind !== "human") return true;
  if (actor.project_role === "owner") return true;
  return actor.project_role === "member" && reason === undefined;
}

/** The refusal message for `humanMayHandle` returning false. */
export function adminOnlyMessage(reason: AdminOnlyReason | undefined): string {
  return reason ? ADMIN_ONLY_REASON_TEXT[reason] : "观察者只能查看，不能处理";
}

/**
 * C-988 (plan appendix C.1, "按 adminOnlyReason" rows): a person's answer,
 * hold or declaration used as evidence. For an administrator-only item only
 * the administrator's (or a pre-migration bare `human`) counts; otherwise any
 * person's counts, since only a member or owner of the project could write it.
 */
export function humanEvidenceFor(
  state: { readonly members?: readonly Member[] | undefined },
  author: string | null | undefined,
  reason: AdminOnlyReason | undefined,
): boolean {
  return reason ? adminAuthored(state, author) : isHumanAuthor(author);
}
