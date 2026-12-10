import { expect, test } from "vitest";
import {
  type Card,
  type CommandState,
  type Delivery,
  type DeliveryStatus,
  projectCardViews,
  projectSnapshot,
  type WorkItem,
} from "../index.js";
import { actor, card, fixture, human, id, subject } from "./test-fixtures.js";

// C-960: a card page asks for its own cards' views out of a state that also
// holds their related, parent and prerequisite cards. Each view must be the
// one the whole project snapshot gives that card, in the snapshot's order.

const item = (n: number, cardId: Card["id"]): WorkItem => ({
  id: id("work_item", n),
  card_id: cardId,
  title: `Build ${n}`,
  kind: "produce",
  role_id: "coder",
  status: "in_progress",
  required: true,
  depends_on: [],
  completion_criteria: ["passes"],
  template_key: "development",
});
const delivery = (
  n: number,
  workItem: WorkItem["id"],
  status: DeliveryStatus,
): Delivery => ({
  id: id("delivery", n),
  work_item_id: workItem,
  run_id: id("run", 1),
  kind: "code",
  summary: `delivery ${n}`,
  subject,
  evidence: [],
  attachments: [],
  known_gaps: [],
  requested_verifiers: [],
  status,
});

function linkedState(): CommandState {
  const base = fixture();
  const cards: Card[] = [1, 2, 3, 4, 5, 6, 7].map((n) => ({
    ...card(n),
    priority: (n % 3) as Card["priority"],
    related_cards: n > 1 ? [id("card", n - 1)] : [],
    ...(n === 7 ? { story: {} } : {}),
    ...(n === 3 || n === 4 ? { parent_card_id: id("card", 7) } : {}),
    ...(n > 2 && n < 6 ? { depends_on_cards: [id("card", n - 2)] } : {}),
    ...(n === 2
      ? { status: "done" as const, resolution: "done" as const }
      : {}),
  }));
  return {
    ...base,
    cards,
    work_items: [
      ...base.work_items,
      item(4, id("card", 2)),
      item(5, id("card", 3)),
      { ...item(6, id("card", 5)), depends_on: [id("work_item", 5)] },
    ],
    deliveries: [
      delivery(7, id("work_item", 1), "submitted"),
      delivery(8, id("work_item", 4), "accepted"),
      delivery(9, id("work_item", 5), "superseded"),
      delivery(10, id("work_item", 5), "submitted"),
    ],
  };
}

test.each([
  ["one card", [3]],
  ["cards whose prerequisites are elsewhere", [5, 4]],
  ["a story and a child", [7, 3]],
  ["every card", [1, 2, 3, 4, 5, 6, 7]],
  ["no card", []],
])(
  "C-960 %s: the views are the project snapshot's, in its order",
  (_label, numbers) => {
    const state = linkedState();
    const only = new Set<string>(numbers.map((n) => id("card", n)));
    const all = projectSnapshot(state, human);
    const some = projectCardViews(state, human, only);
    if (!all.ok || !some.ok) throw new Error("expected snapshots");
    expect(some.value.data).toEqual(
      all.value.data.cards.filter((c) => only.has(c.id)),
    );
    expect(some.value.data).toHaveLength(only.size);
  },
);

test("C-960 an id outside the state selects nothing and the state is untouched", () => {
  const state = linkedState();
  const before = JSON.stringify(state);
  const result = projectCardViews(
    state,
    human,
    new Set([id("card", 99), id("card", 1)]),
  );
  if (!result.ok) throw new Error("expected views");
  expect(result.value.data.map((c) => c.id)).toEqual([id("card", 1)]);
  expect(JSON.stringify(state)).toBe(before);
});

test("C-960 the views keep the project snapshot's access checks", () => {
  const state = linkedState();
  const only = new Set<string>([id("card", 1)]);
  const coder = actor();
  expect(projectSnapshot(state, coder).ok).toBe(false);
  const result = projectCardViews(state, coder, only);
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.error.code).toBe(
      (() => {
        const all = projectSnapshot(state, coder);
        return all.ok ? undefined : all.error.code;
      })(),
    );
});
