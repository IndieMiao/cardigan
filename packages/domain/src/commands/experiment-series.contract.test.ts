import { expect, test } from "vitest";
import type { Card, CardOutcome, Event } from "../entities.js";
import { cardOutcome } from "../experiment-series.js";
import { type CardId, parseEventId } from "../ids.js";
import {
  builtinCardTemplatesForFlow,
  EXPERIMENT_TEMPLATE_ID,
} from "../templates.js";
import type { CommandState } from "./core.js";
import { setExperimentAbandoned } from "./experiment-series.js";
import {
  type CreateCardParams,
  createCard,
  supersedeCard,
  updateCard,
} from "./pm.js";
import { projectSnapshot } from "./queries.js";
import { futurePreferences } from "./system-merge/test-fixtures.js";
import {
  actor,
  apply,
  card,
  fixture,
  human,
  id,
  personAs,
  ports,
  value,
} from "./test-fixtures.js";

// C-1086: KES-C-106's experiment went through four versions (C-107 → C-111 →
// C-112 → C-113). Each later version continues the one before; only the
// latest is the owner's to decide, until it is adopted or given up.
const pm = actor(4, "pm");

function flowFive(): CommandState {
  const base = fixture();
  const future = futurePreferences(base);
  return {
    ...base,
    events: future.events.map((event) =>
      event.type === "project_preferences_updated" &&
      (event.payload as { preference: string }).preference === "flow_version"
        ? {
            ...event,
            payload: { preference: "flow_version", old_value: 2, new_value: 5 },
          }
        : event,
    ),
    card_templates: [...builtinCardTemplatesForFlow(5)],
    project_preferences: (future.project_preferences ?? []).map((p) => ({
      ...p,
      flow_version: 5,
    })),
  };
}

const experimentParams = (title: string): CreateCardParams => ({
  title,
  goal: "试一版做法",
  repo: "example/repo",
  base_branch: "main",
  acceptance_criteria: ["交实验报告"],
  source: { kind: "quote", text: "试试" },
  template_id: EXPERIMENT_TEMPLATE_ID,
});

/** A finished experiment, as the system leaves it after PM acceptance. */
const finished = (state: CommandState, cardId: CardId): CommandState => ({
  ...state,
  cards: state.cards.map((c) =>
    c.id === cardId ? { ...c, status: "done", resolution: "done" } : c,
  ),
});

const cardOf = (state: CommandState, cardId: CardId): Card => {
  const found = state.cards.find((c) => c.id === cardId);
  if (!found) throw new Error(`missing ${cardId}`);
  return found;
};

const outcomes = (state: CommandState) =>
  Object.fromEntries(
    value(projectSnapshot(state, human)).data.cards.map((c) => [
      c.id,
      c.outcome ?? null,
    ]),
  ) as Record<string, CardOutcome | null>;

/** Four versions: each finished before PM opens the next one. */
function series() {
  const io = ports();
  let state = flowFive();
  const ids: CardId[] = [];
  for (const title of ["v1", "v2", "v3", "v4"]) {
    const previous = ids.at(-1);
    const effect = value(
      createCard(
        state,
        pm,
        {
          ...experimentParams(title),
          ...(previous ? { continues: previous } : {}),
        },
        io,
      ),
    );
    state = apply(state, effect);
    ids.push(effect.data.id);
    if (ids.length < 4) state = finished(state, effect.data.id);
  }
  return { state, ids, io };
}

test("C-1086: each later version records the one it continues and supersedes it", () => {
  const { state, ids } = series();
  const [v1, v2, v3, v4] = ids as [CardId, CardId, CardId, CardId];
  expect(cardOf(state, v1)).toMatchObject({
    status: "done",
    resolution: "superseded",
    superseded_by: v2,
    related_cards: [v2],
  });
  expect(cardOf(state, v2)).toMatchObject({
    continues: v1,
    superseded_by: v3,
    resolution: "superseded",
    related_cards: [v1, v3],
  });
  expect(cardOf(state, v4)).toMatchObject({
    continues: v3,
    related_cards: [v3],
    status: "todo",
  });
  expect(cardOf(state, v4).superseded_by).toBeUndefined();
  // Both ends are on the timeline: the replaced version and the new one.
  const types = (cardId: CardId) =>
    state.events.filter((e) => e.card_id === cardId).map((e) => e.type);
  expect(types(v1)).toContain("card_superseded");
  expect(types(v4)).toEqual(["card_created", "experiment_continued"]);
  expect(
    state.timeline.filter((t) => t.card_id === v3).map((t) => t.body),
  ).toContain(`已被 ${v4} 取代`);

  // Older versions read “已被 C-n 取代”; the latest waits once it is done.
  expect(outcomes(state)).toMatchObject({
    [v1]: { kind: "experiment_superseded", card_id: v2 },
    [v2]: { kind: "experiment_superseded", card_id: v3 },
    [v3]: { kind: "experiment_superseded", card_id: v4 },
    [v4]: null,
  });
  const done = finished(state, v4);
  expect(outcomes(done)[v4]).toEqual({ kind: "experiment_pending" });
  // Only one card of the series is undecided.
  expect(
    Object.values(outcomes(done)).filter(
      (o) => o?.kind === "experiment_pending",
    ),
  ).toHaveLength(1);
});

test("C-1086: continuing is checked before anything is written", () => {
  const { state, ids, io } = series();
  const [v1, , v3, v4] = ids as [CardId, CardId, CardId, CardId];
  const rejects = (p: CreateCardParams, message: RegExp) => {
    const result = createCard(state, pm, p, io);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toMatch(message);
  };
  // A version that is already replaced cannot be continued a second time.
  rejects({ ...experimentParams("fork"), continues: v1 }, /已被 .* 取代/);
  // The previous version must have ended.
  rejects({ ...experimentParams("early"), continues: v4 }, /结束后才能接续/);
  // Only an experiment continues an experiment.
  rejects(
    {
      ...experimentParams("dev"),
      template_id: "dev",
      continues: v3,
    },
    /只有实验卡能接续/,
  );
  rejects(
    { ...experimentParams("not an experiment"), continues: id("card", 1) },
    /不是实验卡/,
  );
});

test("C-1086: PM links existing versions afterwards; a link once set stays and cycles are refused", () => {
  const io = ports();
  let state = flowFive();
  const created: CardId[] = [];
  for (const title of ["old", "new"]) {
    const effect = value(createCard(state, pm, experimentParams(title), io));
    state = finished(apply(state, effect), effect.data.id);
    created.push(effect.data.id);
  }
  const [older, newer] = created as [CardId, CardId];
  const linked = value(
    updateCard(state, pm, { card_id: newer, continues: older }, io),
  );
  state = apply(state, linked);
  expect(cardOf(state, newer).continues).toBe(older);
  expect(outcomes(state)[older]).toEqual({
    kind: "experiment_superseded",
    card_id: newer,
  });
  expect(outcomes(state)[newer]).toEqual({ kind: "experiment_pending" });
  // Same link again is a no-op; a different one or a loop is refused.
  const again = value(
    updateCard(state, pm, { card_id: newer, continues: older }, io),
  );
  expect(again.events).toEqual([]);
  const loop = updateCard(state, pm, { card_id: older, continues: newer }, io);
  expect(loop.ok).toBe(false);
  const mixed = updateCard(
    state,
    pm,
    { card_id: newer, continues: older, title: "x" },
    io,
  );
  expect(mixed.ok).toBe(false);
});

test("C-1086: a card that adopts the latest version marks it adopted", () => {
  const { ids, io, state: running } = series();
  const v4 = ids[3] as CardId;
  const state = finished(running, v4);
  const story = value(
    createCard(
      state,
      human,
      {
        template_id: "story",
        title: `采纳实验 ${v4}：v4`,
        goal: "实验结论",
        source: { kind: "quote", text: "采纳" },
        related_cards: [v4],
        adopt_experiment: { card_id: v4, mode: "redo" },
      },
      io,
    ),
  );
  const adopted = apply(state, story);
  expect(cardOf(adopted, v4)).toMatchObject({
    adoption: { card_id: story.data.id, mode: "redo" },
    related_cards: [ids[2], story.data.id],
  });
  expect(cardOf(adopted, story.data.id).related_cards).toEqual([v4]);
  expect(outcomes(adopted)[v4]).toEqual({
    kind: "experiment_adopted",
    card_id: story.data.id,
  });
  // Decided: it is no longer undecided, cannot be given up or continued.
  expect(
    Object.values(outcomes(adopted)).some(
      (o) => o?.kind === "experiment_pending",
    ),
  ).toBe(false);
  expect(
    setExperimentAbandoned(adopted, human, { card_id: v4, abandoned: true }, io)
      .ok,
  ).toBe(false);
  expect(
    createCard(adopted, pm, { ...experimentParams("v5"), continues: v4 }, io)
      .ok,
  ).toBe(false);
  // An unfinished version cannot be adopted; a card does not both continue
  // and adopt.
  const storyParams: CreateCardParams = {
    template_id: "story",
    title: "再采纳",
    goal: "g",
    source: { kind: "quote", text: "q" },
  };
  expect(
    createCard(
      running,
      human,
      { ...storyParams, adopt_experiment: { card_id: v4, mode: "redo" } },
      io,
    ).ok,
  ).toBe(false);
  const both = createCard(
    state,
    pm,
    {
      ...experimentParams("both"),
      continues: v4,
      adopt_experiment: { card_id: v4, mode: "redo" },
    },
    io,
  );
  expect(both.ok).toBe(false);
  if (!both.ok) expect(both.error.message).toMatch(/不能同时设置/);
});

test("C-1086: the owner gives up an experiment and can take that back; nobody else can", () => {
  const { ids, io, state: running } = series();
  const v4 = ids[3] as CardId;
  const state = finished(running, v4);
  const given = value(
    setExperimentAbandoned(state, human, { card_id: v4, abandoned: true }, io),
  );
  const abandoned = apply(state, given);
  expect(cardOf(abandoned, v4).abandoned).toEqual({
    by: "human:M-1",
    at: "2026-01-01T00:00:00.000Z",
  });
  expect(outcomes(abandoned)[v4]).toEqual({ kind: "experiment_abandoned" });
  expect(
    Object.values(outcomes(abandoned)).some(
      (o) => o?.kind === "experiment_pending",
    ),
  ).toBe(false);
  // Repeating is a no-op; taking it back makes it undecided again.
  expect(
    value(
      setExperimentAbandoned(
        abandoned,
        human,
        { card_id: v4, abandoned: true },
        io,
      ),
    ).events,
  ).toEqual([]);
  const restored = apply(
    abandoned,
    value(
      setExperimentAbandoned(
        abandoned,
        human,
        { card_id: v4, abandoned: false },
        io,
      ),
    ),
  );
  expect(cardOf(restored, v4).abandoned).toBeUndefined();
  expect(outcomes(restored)[v4]).toEqual({ kind: "experiment_pending" });

  const refused = (s: CommandState, who: typeof human, cardId: CardId) =>
    setExperimentAbandoned(s, who, { card_id: cardId, abandoned: true }, io);
  expect(refused(state, pm, v4)).toMatchObject({
    ok: false,
    error: { code: "forbidden_tool" },
  });
  expect(refused(state, personAs("member"), v4)).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
  // A replaced version, an unfinished one or another template is not offered.
  expect(refused(state, human, ids[0] as CardId).ok).toBe(false);
  expect(refused(running, human, v4).ok).toBe(false);
  expect(refused(state, human, id("card", 1)).ok).toBe(false);
});

const merged = (cardId: CardId, kind: "system" | "human"): Event => ({
  id: value(parseEventId("00000000000000000000099999")),
  card_id: cardId,
  seq: 99,
  type: "card_merged",
  actor:
    kind === "system"
      ? { kind: "system", project_id: human.project_id }
      : human,
  payload: { card_id: cardId },
  created_at: "2026-01-01T00:00:00Z",
});

test("C-1086: a done card with a trusted merge record reads merged; others have no outcome", () => {
  const base = fixture();
  const doneCard = { ...card(2), status: "done" as const };
  const state = (events: Event[]): CommandState => ({
    ...base,
    cards: [card(), doneCard],
    events,
  });
  const c2 = doneCard.id;
  expect(outcomes(state([merged(c2, "system")]))[c2]).toEqual({
    kind: "merged",
  });
  expect(outcomes(state([]))[c2]).toBeNull();
  expect(outcomes(state([merged(c2, "human")]))[c2]).toBeNull();
  // A card still running has no outcome even with an old merge record.
  expect(outcomes(state([merged(card().id, "system")]))[card().id]).toBeNull();
});

test("C-1086: the outcome order — adopted, replaced, given up, closed as duplicate, undecided", () => {
  const done = { status: "done" as const };
  const experiment = { experiment: true, merged: false };
  expect(
    cardOutcome(
      {
        ...done,
        adoption: {
          card_id: "C-9" as Card["id"],
          mode: "redo",
          by: "human",
          at: "2026-01-01T00:00:00Z",
        },
        resolution: "superseded",
        superseded_by: "C-8" as Card["id"],
      },
      experiment,
    ),
  ).toEqual({ kind: "experiment_adopted", card_id: "C-9" });
  // C-1088: the owner's “放弃” answer closes it as 不再做; 重复 is no ending.
  expect(cardOutcome({ ...done, resolution: "wontdo" }, experiment)).toEqual({
    kind: "experiment_abandoned",
  });
  expect(
    cardOutcome({ ...done, resolution: "duplicate" }, experiment),
  ).toBeUndefined();
  expect(
    cardOutcome(
      { ...done, abandoned: { by: "human", at: "2026-01-01T00:00:00Z" } },
      experiment,
    ),
  ).toEqual({ kind: "experiment_abandoned" });
  expect(cardOutcome(done, experiment)).toEqual({ kind: "experiment_pending" });
  // An experiment never merges: a stray merge record does not change it.
  expect(cardOutcome(done, { experiment: true, merged: true })).toEqual({
    kind: "experiment_pending",
  });
  expect(
    cardOutcome({ status: "cancelled" }, { experiment: true, merged: false }),
  ).toBeUndefined();
});

test("C-1086: the owner's own supersede on an experiment reads as replaced too", () => {
  const io = ports();
  let state = flowFive();
  const created: CardId[] = [];
  for (const title of ["a", "b"]) {
    const effect = value(createCard(state, pm, experimentParams(title), io));
    state = finished(apply(state, effect), effect.data.id);
    created.push(effect.data.id);
  }
  const [a, b] = created as [CardId, CardId];
  state = apply(
    state,
    value(supersedeCard(state, human, { card_id: a, superseded_by: b }, io)),
  );
  expect(outcomes(state)[a]).toEqual({
    kind: "experiment_superseded",
    card_id: b,
  });
});

test("C-1086: links made by the owner's supersede count too; a continued version keeps its successor", () => {
  const io = ports();
  let state = flowFive();
  const created: CardId[] = [];
  for (const title of ["a", "b", "c"]) {
    const effect = value(createCard(state, pm, experimentParams(title), io));
    state = finished(apply(state, effect), effect.data.id);
    created.push(effect.data.id);
  }
  const [a, b, c] = created as [CardId, CardId, CardId];
  // The owner marked a as replaced by b: a cannot continue b the other way.
  state = apply(
    state,
    value(supersedeCard(state, human, { card_id: a, superseded_by: b }, io)),
  );
  expect(updateCard(state, pm, { card_id: a, continues: b }, io)).toMatchObject(
    { ok: false, error: { message: "接续关系不能成环" } },
  );
  // c continues b; the owner cannot then point b at another card.
  state = apply(
    state,
    value(updateCard(state, pm, { card_id: c, continues: b }, io)),
  );
  expect(
    supersedeCard(state, human, { card_id: b, superseded_by: a }, io),
  ).toMatchObject({ ok: false, error: { code: "illegal_transition" } });
  expect(cardOf(state, b).superseded_by).toBe(c);
});
