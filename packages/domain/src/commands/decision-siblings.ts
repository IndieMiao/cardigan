import type { Decision, Timestamp } from "../entities.js";
import { cardEventsOfType, eventsForDecision } from "../event-index.js";
import { isHumanDecider } from "../human-identity.js";
import type { CardId, DecisionId } from "../ids.js";
import { needsYouItemReady } from "../readiness.js";
import type { CommandState } from "./core.js";
import { currentMergeConfirmations } from "./merge-delegation.js";

/**
 * C-917: several questions for the owner on one card read alike; the owner
 * answers one and takes the next for the same one. These read models say
 * how many wait on one card and which of them an answer may have outdated.
 */
const PENDING = ["open", "provisional", "snoozed"];

const decisionNumber = (q: Pick<Decision, "id">) =>
  Number(q.id.replace(/^\D+/u, "")) || 0;

/**
 * Every decision of `card` that waits on the owner and is shown to them now:
 * the owner decides it, it is still pending, its ready condition holds, and a
 * merge confirmation is the card's current one. Oldest first.
 */
export function ownerPendingDecisions(
  state: CommandState,
  card: CardId,
): readonly Decision[] {
  let merges: readonly Decision[] | undefined;
  const current = (q: Decision) => {
    merges ??= currentMergeConfirmations(state, card);
    return merges.some((m) => m.id === q.id);
  };
  return state.decisions
    .filter(
      (q) =>
        q.card_id === card &&
        isHumanDecider(q.decider) &&
        PENDING.includes(q.status) &&
        needsYouItemReady(state, q) &&
        (q.trigger !== "merge_confirmation" || current(q)),
    )
    .sort((a, b) => decisionNumber(a) - decisionNumber(b));
}

/** The other decisions of `q`'s own card that wait on the owner. */
export function sameCardPendingDecisions(
  state: CommandState,
  q: Decision,
): readonly Decision[] {
  return q.card_id
    ? ownerPendingDecisions(state, q.card_id).filter((o) => o.id !== q.id)
    : [];
}

export interface DecisionStaleness {
  /** The same-card decision the owner answered after this one was raised. */
  readonly decision_id: DecisionId;
  readonly at: Timestamp;
}

const decisionIdOf = (payload: unknown) =>
  typeof payload === "object" &&
  payload !== null &&
  "decision_id" in payload &&
  typeof payload.decision_id === "string"
    ? payload.decision_id
    : undefined;

/**
 * Only an Assignment's question can be revised by its raiser (`request_decision`
 * with `revises`); system questions (merge confirmations, completion reviews)
 * follow their own deliveries instead.
 */
export function decisionRevisable(q: Decision): boolean {
  return (
    q.raised_by.startsWith("assignment:") &&
    ["open", "snoozed"].includes(q.status) &&
    !q.trigger &&
    !q.review_limit_group &&
    !q.review_intervention &&
    !q.review_pause &&
    !q.rework_target &&
    !q.role_rule_basis &&
    !q.source_unrelated_suggestion &&
    q.category !== "publish"
  );
}

/**
 * C-917: the owner answered another decision of the same card (any option,
 * “其他” included) after this pending one was raised or last revised by its
 * raiser. The mark never blocks answering; it clears when the raiser revises
 * the question.
 */
export function decisionPossiblyStale(
  state: Pick<CommandState, "decisions" | "events">,
  q: Decision,
): DecisionStaleness | undefined {
  const card = q.card_id;
  if (
    !card ||
    !isHumanDecider(q.decider) ||
    !PENDING.includes(q.status) ||
    !decisionRevisable(q)
  )
    return undefined;
  const own = eventsForDecision(state.events, q.id).filter(
    (e) => e.card_id === card && decisionIdOf(e.payload) === q.id,
  );
  const raised = own.find((e) => e.type === "decision_requested");
  if (!raised) return undefined;
  const since = Math.max(
    raised.seq,
    ...own.filter((e) => e.type === "decision_revised").map((e) => e.seq),
  );
  const answer = cardEventsOfType(state.events, card, "decision_resolved")
    .filter((e) => {
      if (e.seq <= since || e.actor.kind !== "human") return false;
      const id = decisionIdOf(e.payload);
      return (
        id !== undefined &&
        id !== q.id &&
        state.decisions.find((r) => r.id === id)?.card_id === card
      );
    })
    .at(-1);
  const id = answer && decisionIdOf(answer.payload);
  return answer && id
    ? { decision_id: id as DecisionId, at: answer.created_at }
    : undefined;
}
