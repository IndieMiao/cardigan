import { expect, test } from "vitest";
import type { CommandState } from "./core.js";
import { type CreateCardParams, createHumanCard } from "./pm.js";
import {
  apply,
  card,
  fixture,
  human,
  id,
  ports,
  value,
} from "./test-fixtures.js";

// C-947: a card opened with related cards is linked from both ends, so a
// story adopting a finished experiment and the experiment jump to each other.
const experiment = id("card", 50);
const params: CreateCardParams = {
  template_id: "story",
  title: "采纳实验 C-50：Example",
  goal: "实验结论",
  source: { kind: "quote", text: "实验结论" },
  related_cards: [experiment],
};
const snapshot = (state: CommandState): CommandState =>
  JSON.parse(JSON.stringify(state));
function state(): CommandState {
  const base = fixture();
  return {
    ...base,
    cards: [
      ...base.cards,
      {
        ...card(50),
        status: "done",
        resolution: "done",
        template: "experiment",
        related_cards: [id("card", 1)],
      },
    ],
  };
}

test("C-947: the new card names the related card and the related card links back", () => {
  const before = state();
  const frozen = snapshot(before);
  const effect = value(createHumanCard(before, human, params, ports()));
  const created = effect.data;
  expect(created.related_cards).toEqual([experiment]);
  const linked = effect.changes.find(
    (c) => c.collection === "cards" && c.entity.id === experiment,
  );
  expect(linked?.entity).toEqual({
    ...before.cards.find((c) => c.id === experiment),
    related_cards: [id("card", 1), created.id],
  });
  // Only the link changes: the finished experiment keeps its status.
  const next = apply(before, effect);
  expect(next.cards.find((c) => c.id === experiment)).toMatchObject({
    status: "done",
    resolution: "done",
    related_cards: [id("card", 1), created.id],
  });
  expect(before).toEqual(frozen);
});

test("C-947: a repeated related card links back once and unrelated cards are untouched", () => {
  const p = ports();
  let current = state();
  const first = value(createHumanCard(current, human, params, p));
  current = apply(current, first);
  const again = value(
    createHumanCard(
      current,
      human,
      { ...params, related_cards: [experiment, experiment] },
      p,
    ),
  );
  current = apply(current, again);
  expect(again.data.related_cards).toEqual([experiment]);
  expect(current.cards.find((c) => c.id === experiment)?.related_cards).toEqual(
    [id("card", 1), first.data.id, again.data.id],
  );
  expect(current.cards.find((c) => c.id === id("card", 1))).toEqual(
    state().cards[0],
  );
  // A card opened without related cards changes no other card.
  const { related_cards: _none, ...unrelated } = params;
  const plain = value(createHumanCard(current, human, unrelated, p));
  expect(
    plain.changes.filter(
      (c) => c.collection === "cards" && c.entity.id !== plain.data.id,
    ),
  ).toEqual([]);
});

test("C-947: an unknown related card rejects the whole creation", () => {
  const before = state();
  const result = createHumanCard(
    before,
    human,
    { ...params, related_cards: [id("card", 99)] },
    ports(),
  );
  expect(result.ok).toBe(false);
  expect(before).toEqual(state());
});
