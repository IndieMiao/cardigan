import { expect, test } from "vitest";
import type { CommandState } from "./commands/core.js";
import { mergeFixture } from "./commands/merge/test-fixtures.js";
import { extractReferences, resolveReferences } from "./references.js";

// C-1005: `resolveReferences` looks work items and assignments up by id from
// one pass instead of a `find` per entity. The answer is unchanged: the first
// row with an id wins, as `find` returned it.

/** The previous implementation, verbatim apart from its name. */
function findReferences(state: CommandState, body: string) {
  const found = new Map<string, { status: string; card_id?: string }>();
  const add = (kind: string, id: string, status: string, card_id?: string) =>
    found.set(`${kind}:${id}`, { status, ...(card_id ? { card_id } : {}) });
  const workCard = (id: string) =>
    state.work_items.find((w) => w.id === id)?.card_id;
  const assignmentCard = (id: string) => {
    const a = state.assignments.find((a) => a.id === id);
    return a?.scope === "work_item" ? workCard(a.work_item_id) : undefined;
  };
  for (const e of state.cards) add("card", e.id, e.status, e.id);
  for (const e of state.work_items) add("work_item", e.id, e.status, e.card_id);
  for (const e of state.assignments)
    add("assignment", e.id, e.status, assignmentCard(e.id));
  for (const e of state.runs)
    add("run", e.id, e.status, assignmentCard(e.assignment_id));
  for (const e of state.deliveries)
    add("delivery", e.id, e.status, workCard(e.work_item_id));
  for (const e of state.reviews)
    add("review", e.id, e.verdict, workCard(e.work_item_id));
  for (const e of state.decisions) add("decision", e.key, e.status, e.card_id);
  for (const e of state.human_actions)
    add("human_action", e.key, e.status, e.card_id);
  for (const e of state.timeline)
    add(
      "timeline_entry",
      e.short_id,
      e.retracted ? "retracted" : "active",
      e.card_id,
    );
  return extractReferences(body).flatMap((ref) => {
    if (ref.kind === "pr") return [];
    const entity = found.get(`${ref.kind}:${ref.id}`);
    return [
      {
        kind: ref.kind,
        id: ref.id,
        exists: entity !== undefined,
        status: entity?.status ?? null,
        ...(entity?.card_id ? { card_id: entity.card_id } : {}),
      },
    ];
  });
}

test("C-1005 references resolve as the first work item and assignment with an id", () => {
  const f = mergeFixture();
  const state = f.state;
  const item = state.work_items[0];
  const assignment = state.assignments.find((a) => a.scope === "work_item");
  if (!item || !assignment) throw new Error("fixture moved");
  const other = "C-77" as typeof item.card_id;
  const body = [
    ...state.cards.map((c) => c.id),
    ...state.work_items.map((w) => w.id),
    ...state.assignments.map((a) => a.id),
    ...state.runs.map((r) => r.id),
    ...state.deliveries.map((d) => d.id),
    ...state.reviews.map((r) => r.id),
    ...state.timeline.map((e) => e.short_id),
    "W-999",
    "A-999",
    "https://example.invalid/o/r/pull/1",
  ].join(" ");
  const variants: CommandState[] = [
    state,
    // A later row with the same id: `find` kept the first one.
    {
      ...state,
      work_items: [...state.work_items, { ...item, card_id: other }],
      assignments: [
        ...state.assignments,
        { ...assignment, work_item_id: "W-999" as typeof item.id },
      ],
    },
    // The first row is the odd one.
    {
      ...state,
      work_items: [{ ...item, card_id: other }, ...state.work_items],
      assignments: [
        { ...assignment, scope: "standing" } as never,
        ...state.assignments,
      ],
    },
    { ...state, work_items: [], assignments: [] },
  ];
  for (const variant of variants) {
    const resolved = resolveReferences(variant, body);
    expect(resolved.length).toBeGreaterThan(8);
    expect(resolved).toEqual(findReferences(variant, body));
  }
  // The variants differ where the first row decides.
  const card = (s: CommandState) =>
    resolveReferences(s, assignment.id)[0]?.card_id;
  const expected = state.work_items.find(
    (w) => w.id === assignment.work_item_id,
  )?.card_id;
  expect(expected).toBeDefined();
  expect(card(variants[0] as CommandState)).toBe(expected);
  expect(card(variants[1] as CommandState)).toBe(expected);
  expect(card(variants[2] as CommandState)).toBeUndefined();
});
