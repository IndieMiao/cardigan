import {
  cardTemplate,
  decisionAdminOnlyReason,
  deriveCardStatus,
  deriveNextOwners,
  deriveWaitingOn,
  humanActionAdminOnlyReason,
  isHumanDecider,
  type ProjectId,
  waitsOnOwner,
} from "@cardigan/domain";
import type { ReadRepositories } from "@cardigan/store";

/** Only workflow facts needed by filters/counts. No events, runs, prose views,
 * attachment ownership, author identities, review matrices or merge checks.
 * Keep the domain's current-target and fixed-template rules in one place.
 */
export function cardSelectors(tx: ReadRepositories, project: ProjectId) {
  const items = tx.work_items.list(project);
  const templates = tx.card_templates.list(project);
  // C-949: bucket every collection by card once, in its list order, instead
  // of filtering each whole collection again for every open card (that was
  // most of a board read's time). Same rows, same order per card.
  const bucket = <T>() => new Map<string, T[]>();
  const add = <T>(map: Map<string, T[]>, card: string, value: T) => {
    const list = map.get(card);
    if (list) list.push(value);
    else map.set(card, [value]);
  };
  const itemsByCard = bucket<(typeof items)[number]>();
  const itemCard = new Map<string, string>();
  for (const item of items) {
    add(itemsByCard, item.card_id, item);
    itemCard.set(item.id, item.card_id);
  }
  const deliveries = bucket<ReturnType<typeof tx.deliveries.list>[number]>();
  for (const delivery of tx.deliveries.list(project)) {
    const card = itemCard.get(delivery.work_item_id);
    if (card !== undefined) add(deliveries, card, delivery);
  }
  const reviews = bucket<ReturnType<typeof tx.reviews.list>[number]>();
  for (const review of tx.reviews.list(project)) {
    const card = itemCard.get(review.work_item_id);
    if (card !== undefined) add(reviews, card, review);
  }
  const decisions = bucket<ReturnType<typeof tx.decisions.list>[number]>();
  for (const decision of tx.decisions.list(project))
    for (const card of new Set([
      ...(decision.card_id != null ? [decision.card_id] : []),
      ...decision.affected_cards,
    ]))
      add(decisions, card, decision);
  const actions = bucket<ReturnType<typeof tx.human_actions.list>[number]>();
  for (const action of tx.human_actions.list(project)) {
    const cards = new Set<string>();
    if (action.card_id != null) cards.add(action.card_id);
    for (const id of action.blocked_work_items) {
      const card = itemCard.get(id);
      if (card !== undefined) cards.add(card);
    }
    for (const card of cards) add(actions, card, action);
  }
  return tx.cards
    .list(project)
    .filter((c) => !["done", "cancelled"].includes(c.status))
    .map((card) => {
      const work_items = itemsByCard.get(card.id) ?? [];
      const ownDeliveries = deliveries.get(card.id) ?? [];
      const completion = ownDeliveries
        .filter(
          (d) => d.kind === "card_completion" && d.status !== "superseded",
        )
        .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
      const status = deriveCardStatus(card.status, work_items, completion);
      const template = cardTemplate(card, templates);
      const input = {
        card,
        status,
        work_items,
        deliveries: ownDeliveries,
        reviews: reviews.get(card.id) ?? [],
        decisions: decisions.get(card.id) ?? [],
        human_actions: actions.get(card.id) ?? [],
        ...(template ? { template } : {}),
      };
      const owners = deriveNextOwners(input);
      const waiting = deriveWaitingOn(input);
      const needsMe = !card.hold && owners.some((o) => o.kind === "human");
      // C-988 (ADR 0013 §8): "needs me" for a member counts only cards with
      // an open item a member may handle (no administrator-only reason).
      const reasons = { cards: [card], decisions: input.decisions };
      const memberItem =
        input.decisions.some(
          (q) =>
            q.status === "open" &&
            isHumanDecider(q.decider) &&
            decisionAdminOnlyReason(reasons, q) === undefined,
        ) ||
        input.human_actions.some(
          (a) =>
            a.status === "open" &&
            humanActionAdminOnlyReason(reasons, a) === undefined,
        );
      return {
        id: card.id,
        status,
        held: Number(Boolean(card.hold)),
        needs_me: Number(needsMe),
        needs_member: Number(needsMe && memberItem),
        agent: Number(
          !card.hold &&
            owners.some((o) => o.kind === "role" || o.kind === "assignment"),
        ),
        human: Number(
          owners.some((o) => o.kind === "human") || waiting.some(waitsOnOwner),
        ),
        blocked: Number(
          waiting.some((w) => ["blocked", "review"].includes(w.kind)),
        ),
      };
    });
}
