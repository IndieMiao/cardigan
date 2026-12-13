import type { Card, Decision, Event } from "../entities.js";
import { adminAuthored } from "../human-identity.js";
import type { Member } from "../member.js";
import { sourceMergeConfirmation } from "../source-merge.js";

/** Only the human can declare a business question unrelated to merge content.
 * Source exclusions require separate card-bound human consent.
 */
export function mergeUnrelatedConfirmed(
  q: Pick<Decision, "merge_related" | "raised_by">,
  members: readonly Member[] = [],
): boolean {
  // C-987/C-988 (plan appendix C.1): only the administrator's declaration
  // counts. It stays so after C-988: the declaration is only accepted on a
  // five-category decision (request_decision), so its adminOnlyReason is
  // never empty.
  return q.merge_related === false && adminAuthored({ members }, q.raised_by);
}
export function mergeContentDecisions(
  decisions: readonly Decision[],
  card: Pick<Card, "id" | "source"> & Partial<Pick<Card, "project_id">>,
  events: readonly Event[] = [],
  /** C-987: whose "unrelated to merge" declaration counts (administrator). */
  members: readonly Member[] = [],
) {
  const source =
    card.source.kind === "decision" ? card.source.decision_id : undefined;
  return decisions.filter(
    (q) =>
      q.trigger !== "merge_confirmation" &&
      q.trigger !== "worktree_cleanup" &&
      q.trigger !== "held_assignment_resume" &&
      ((q.id === source && !sourceMergeConfirmation(card, q, events)) ||
        (q.id !== source &&
          !mergeUnrelatedConfirmed(q, members) &&
          q.status !== "withdrawn" &&
          (q.card_id === card.id || q.affected_cards.includes(card.id)))),
  );
}
