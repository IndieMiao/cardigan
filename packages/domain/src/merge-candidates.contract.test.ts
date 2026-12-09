import { expect, test } from "vitest";
import {
  type CardDependencyState,
  cardDependencyComplete,
} from "./card-dependencies.js";
import { card } from "./commands/test-fixtures.js";
import type { Card, Delivery, Event, WorkItem } from "./entities.js";
import { cardMergeCandidates } from "./merge-candidates.js";

/** C-949: the scan-per-card answers the per-snapshot indexes replace. */
function referenceCandidates(
  state: {
    readonly work_items: readonly WorkItem[];
    readonly deliveries: readonly Delivery[];
  },
  of: Card,
) {
  const newest = (values: readonly Delivery[]) =>
    [...values].sort(
      (a, b) =>
        Number(b.id.replace(/\D/g, "")) - Number(a.id.replace(/\D/g, "")),
    )[0];
  return state.work_items
    .filter((w) => w.card_id === of.id && w.kind === "produce")
    .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
    .flatMap((w) => {
      const delivery = newest(
        state.deliveries.filter(
          (v) =>
            v.work_item_id === w.id &&
            v.kind !== "card_completion" &&
            v.status !== "superseded",
        ),
      );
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

/** Original review branch: accepted completions of the card's own items. */
function referenceReviewed(state: CardDependencyState, of: Card) {
  const owners = new Set(
    state.work_items.filter((w) => w.card_id === of.id).map((w) => w.id),
  );
  return state.deliveries.some(
    (v) =>
      v.kind === "card_completion" &&
      v.status === "accepted" &&
      owners.has(v.work_item_id) &&
      state.events.some(
        (e) =>
          e.card_id === of.id &&
          e.type === "review_submitted" &&
          (e.payload as { delivery_id?: string } | null)?.delivery_id ===
            v.id &&
          (e.payload as { verdict?: string }).verdict === "pass",
      ),
  );
}

function random(seed: number) {
  let x = seed;
  return (n: number) => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    // High bits: an LCG's low bits repeat with a short period.
    return (x >>> 16) % n;
  };
}

function snapshot(seed: number) {
  const pick = random(seed);
  const cards: Card[] = Array.from({ length: 12 }, (_, i) => ({
    ...card(i + 1),
    status: "done",
    resolution: "done",
    // Both complete by review; `artifact` publishes nothing.
    ...(pick(2) ? { template: "artifact", merge_policy: "none" } : {}),
  }));
  const work_items = Array.from(
    { length: 40 },
    (_, i) =>
      ({
        id: `W-${(i * 7) % 40}${i}`,
        card_id: cards[pick(cards.length)]?.id,
        kind: pick(3) ? "produce" : "verify",
      }) as unknown as WorkItem,
  );
  const deliveries = Array.from({ length: 120 }, (_, i) => {
    const item = work_items[pick(work_items.length)] as WorkItem;
    return {
      // Repeated numbers: equal ids must keep the collection order.
      id: `D-${pick(60)}`,
      work_item_id: pick(9) ? item.id : "W-missing",
      kind: ["code", "card_completion", "doc"][pick(3)],
      status: ["accepted", "superseded", "submitted", "accepted"][pick(4)],
      subject: pick(4)
        ? { kind: "git_head", value: `sha-${i}` }
        : { kind: "doc_version", value: `v-${i}` },
    } as unknown as Delivery;
  });
  const events = deliveries.flatMap((v, i): Event[] => {
    const owner = work_items.find((w) => w.id === v.work_item_id);
    return owner && pick(2)
      ? [
          {
            id: `event-${i}` as never,
            seq: i + 1,
            card_id: owner.card_id,
            type: "review_submitted",
            actor: { kind: "system", project_id: card().project_id },
            payload: { delivery_id: v.id, verdict: pick(3) ? "pass" : "fail" },
            created_at: "2026-01-01T00:00:00.000Z",
          } as Event,
        ]
      : [];
  });
  return { cards, work_items, deliveries, events };
}

test("C-949 merge candidates and review completions match the per-card scans on every card", () => {
  for (let seed = 1; seed <= 40; seed++) {
    const state = snapshot(seed);
    for (const c of state.cards) {
      expect(cardMergeCandidates(state, c)).toEqual(
        referenceCandidates(state, c),
      );
      // Without a merge event: Git products block, else review evidence decides.
      expect(cardDependencyComplete(state, c)).toBe(
        !referenceCandidates(state, c).length && referenceReviewed(state, c),
      );
    }
  }
});

test("C-949 indexes follow each snapshot's collections and never leak a result", () => {
  const state = snapshot(7);
  const target = state.cards.find(
    (c) => referenceCandidates(state, c).length > 0,
  ) as Card;
  const first = cardMergeCandidates(state, target);
  first.length = 0;
  expect(cardMergeCandidates(state, target)).toEqual(
    referenceCandidates(state, target),
  );
  // A newer snapshot (new arrays) supersedes the candidates; the old one keeps its answer.
  const next = {
    ...state,
    deliveries: state.deliveries.map((v) => ({
      ...v,
      status: "superseded" as const,
    })),
  };
  expect(cardMergeCandidates(next, target)).toEqual([]);
  expect(cardMergeCandidates(state, target)).toEqual(
    referenceCandidates(state, target),
  );
});
