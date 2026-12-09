import type { Card, Delivery, WorkItem } from "./entities.js";
import type { DeliveryId, WorkItemId } from "./ids.js";

const newest = <T extends { readonly id: string }>(values: readonly T[]) =>
  [...values].sort(
    (a, b) => Number(b.id.replace(/\D/g, "")) - Number(a.id.replace(/\D/g, "")),
  )[0];

interface MergeCandidate {
  readonly delivery_id: DeliveryId;
  readonly work_item_id: WorkItemId;
  readonly sha: string;
}

/**
 * C-949: one pass over both (immutable, see event-index.ts) collections per
 * snapshot instead of a work items × deliveries scan for every card; the
 * critical path asks this for every card of the project on each card page.
 * Same per-card answer: items in id order, each with its newest open
 * delivery (equal numbers keep collection order).
 */
const candidateIndex = new WeakMap<
  readonly WorkItem[],
  WeakMap<readonly Delivery[], ReadonlyMap<string, readonly MergeCandidate[]>>
>();
function candidatesByCard(state: {
  readonly work_items: readonly WorkItem[];
  readonly deliveries: readonly Delivery[];
}): ReadonlyMap<string, readonly MergeCandidate[]> {
  let byDeliveries = candidateIndex.get(state.work_items);
  if (!byDeliveries) {
    byDeliveries = new WeakMap();
    candidateIndex.set(state.work_items, byDeliveries);
  }
  const cached = byDeliveries.get(state.deliveries);
  if (cached) return cached;
  const open = new Map<string, Delivery[]>();
  for (const v of state.deliveries) {
    if (v.kind === "card_completion" || v.status === "superseded") continue;
    const list = open.get(v.work_item_id);
    if (list) list.push(v);
    else open.set(v.work_item_id, [v]);
  }
  const items = new Map<string, WorkItem[]>();
  for (const w of state.work_items) {
    if (w.kind !== "produce") continue;
    const list = items.get(w.card_id);
    if (list) list.push(w);
    else items.set(w.card_id, [w]);
  }
  const index = new Map<string, readonly MergeCandidate[]>();
  for (const [card, produce] of items)
    index.set(
      card,
      candidatesOf(produce, (w) => open.get(w.id) ?? []),
    );
  byDeliveries.set(state.deliveries, index);
  return index;
}

function candidatesOf(
  items: readonly WorkItem[],
  deliveriesOf: (item: WorkItem) => readonly Delivery[],
): MergeCandidate[] {
  return [...items]
    .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
    .flatMap((w) => {
      const delivery = newest(deliveriesOf(w));
      if (
        delivery?.status !== "accepted" ||
        delivery.subject.kind !== "git_head"
      )
        return [];
      return [
        {
          delivery_id: delivery.id,
          work_item_id: w.id,
          sha: delivery.subject.value,
        },
      ];
    });
}

/** The current accepted Git products that actually require publication. */
export function cardMergeCandidates(
  state: {
    readonly work_items: readonly WorkItem[];
    readonly deliveries: readonly Delivery[];
  },
  card: Card,
): MergeCandidate[] {
  return [...(candidatesByCard(state).get(card.id) ?? [])];
}
