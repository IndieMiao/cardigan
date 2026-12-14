import type { Card, Delivery, WorkItem } from "../entities.js";
import type { CardId } from "../ids.js";
import { type CommandState, ensure } from "./core.js";

const idNumber = (id: string) => Number(id.replace(/\D/g, ""));

/**
 * C-631: the value with the largest numeric id, first one on ties — the same
 * pick as a stable descending sort, without copying and sorting the input.
 */
export function newestById<T extends { readonly id: string }>(
  values: Iterable<T>,
): T | undefined {
  let best: T | undefined;
  let bestN = 0;
  for (const v of values) {
    const n = idNumber(v.id);
    if (best === undefined || n > bestN) {
      best = v;
      bestN = n;
    }
  }
  return best;
}

// C-1008: snapshot lists are immutable (see merge-stage.ts), so Needs You and
// its counts, which ask this for every merge confirmation, share one pass
// over work items and deliveries per snapshot instead of one per decision.
const completionIndexes = new WeakMap<
  readonly Delivery[],
  WeakMap<readonly WorkItem[], ReadonlyMap<CardId, Delivery>>
>();

/** The newest open completion of every card, as `newestById` picks it per card. */
function newestCompletions(
  state: Pick<CommandState, "work_items" | "deliveries">,
): ReadonlyMap<CardId, Delivery> {
  let byItems = completionIndexes.get(state.deliveries);
  if (!byItems) {
    byItems = new WeakMap();
    completionIndexes.set(state.deliveries, byItems);
  }
  let index = byItems.get(state.work_items);
  if (!index) {
    const owners = new Map<string, Set<CardId>>();
    for (const w of state.work_items) {
      const cards = owners.get(w.id);
      if (cards) cards.add(w.card_id);
      else owners.set(w.id, new Set([w.card_id]));
    }
    const newest = new Map<CardId, { value: Delivery; n: number }>();
    for (const v of state.deliveries) {
      if (v.kind !== "card_completion" || v.status === "superseded") continue;
      const n = idNumber(v.id);
      for (const card of owners.get(v.work_item_id) ?? []) {
        const best = newest.get(card);
        // First one on ties, like newestById over the same order.
        if (!best || n > best.n) newest.set(card, { value: v, n });
      }
    }
    index = new Map([...newest].map(([card, { value }]) => [card, value]));
    byItems.set(state.work_items, index);
  }
  return index;
}

/** C-631: one pass over work items, then one pass over deliveries. */
export function acceptedCompletion(
  state: Pick<CommandState, "work_items" | "deliveries">,
  card: Card,
) {
  const value = newestCompletions(state).get(card.id);
  ensure(
    value?.status === "accepted",
    "invariant_violation",
    "An accepted completion request is required",
  );
  return value;
}

const cardIndexes = new WeakMap<
  readonly Card[],
  { readonly project: string; readonly byId: ReadonlyMap<CardId, Card> }
>();

/** The first card with this id in the project, as `find` would return it. */
function projectCard(state: CommandState, card_id: CardId): Card | undefined {
  let index = cardIndexes.get(state.cards);
  if (index?.project !== state.project_id) {
    const byId = new Map<CardId, Card>();
    for (const c of state.cards)
      if (c.project_id === state.project_id && !byId.has(c.id))
        byId.set(c.id, c);
    index = { project: state.project_id, byId };
    cardIndexes.set(state.cards, index);
  }
  return index.byId.get(card_id);
}

/** Recording a running check must survive unrelated decisions opened after it started. */
export function mergeContext(state: CommandState, card_id: CardId) {
  const card = projectCard(state, card_id);
  ensure(card, "not_found", "Card was not found in this project");
  ensure(
    card.status === "awaiting_merge",
    "illegal_transition",
    "Card is not awaiting merge",
  );
  return { card, target: acceptedCompletion(state, card) };
}

/**
 * C-1018: `mergeContext` without throwing, undefined wherever it rejects.
 * Needs You asks it for every merge confirmation, most of them on cards long
 * merged; a rejection per closed card cost more than the lookup.
 */
export function currentMergeContext(
  state: CommandState,
  card_id: CardId,
): { readonly card: Card; readonly target: Delivery } | undefined {
  const card = projectCard(state, card_id);
  if (card?.status !== "awaiting_merge") return undefined;
  const target = newestCompletions(state).get(card.id);
  return target?.status === "accepted" ? { card, target } : undefined;
}
