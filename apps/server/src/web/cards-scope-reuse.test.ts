/**
 * C-1009: a board refresh reuses what has not changed since the last read:
 * the scope's entities while their tables are unchanged, the event
 * selectors' rows up to the last read rowid, and each card's indexed piece of
 * the scoped events. Every answer must be the one a fresh read gives.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BATCH_LEVEL_KEY,
  CARD_DEPENDENCY_EVIDENCE_TYPES,
  cardCriticalPathLengths,
  cardDependencyComplete,
  cardDependencyView,
  cardEventsOfType,
  type Event,
  type EventIndexKind,
  eventById,
  eventsAtSeq,
  eventsForCompletion,
  eventsForDecision,
  eventsForHumanAction,
  eventsForWorkItem,
  eventsOfType,
  eventsOfTypes,
  eventsWithKey,
  historyIndex,
  indexKeysOf,
  type ProjectId,
  resumeEventsForItem,
  streamEvents,
} from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { newUlid, Store } from "@cardigan/store";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  FIXTURE_PROJECT,
  generateFixture,
} from "../../test-support/synthetic-fixture.mjs";
import { readCardDependencies } from "./card-dependencies.js";
import { readCardsPage } from "./cards-page.js";
import { isPiecewise, piecewiseEvents } from "./piecewise-event-index.js";
import { MAX_EVENTS_AFTER, scopedCardState } from "./sql-state.js";

const project = FIXTURE_PROJECT as ProjectId;
const options = { cardEventsFromLog: true, cachedEntities: true } as const;
let root: string;
let dbPath: string;
let store: Store;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cards-scope-reuse-test-"));
  await generateFixture({ out: join(root, "data"), profile: "small" });
  dbPath = join(root, "data", "cardigan.db");
  store = Store.open({ dbPath });
  // A few links, so the scope holds more than the asked cards.
  store.uow.run((tx) => {
    for (const c of tx.cards.list(project)) {
      const n = Number(c.id.slice(2));
      if (n >= 6 && n % 3 === 0)
        tx.cards.put(project, { ...c, related_cards: [`C-${n - 1}` as never] });
    }
  });
});
afterAll(async () => {
  store?.close();
  await rm(root, { recursive: true, force: true });
});

const ASKED = ["C-9", "C-12", "C-21", "C-30", "C-44"];
const scoped = (s: Store, ids: readonly string[] = ASKED) =>
  s.uow.read((tx) => scopedCardState(s, tx, project, ids, options));
/** The same read on a new connection: nothing kept from earlier reads. */
function fresh(ids: readonly string[] = ASKED) {
  const other = Store.open({ dbPath, migrate: false });
  try {
    return JSON.stringify(scoped(other, ids));
  } finally {
    other.close();
  }
}
let serial = 0;
function append(stream: string | undefined, type: string, payload: object) {
  store.uow.run((tx) =>
    tx.events.append(project, {
      id: newUlid(Date.now(), new Uint8Array(10).fill(++serial & 255)),
      ...(stream ? { card_id: stream as never } : {}),
      seq: tx.ids.nextEventSequence(project, stream as never),
      type,
      actor: { kind: "system", project_id: project },
      payload,
      created_at: new Date().toISOString(),
    } as Event),
  );
}
/** SQL statements run by `read`, by their first words. */
function statements<T>(read: () => T): { value: T; sql: string[] } {
  const prepare = store.database.prepare.bind(store.database);
  const sql: string[] = [];
  store.database.prepare = ((text: string) => {
    sql.push(text);
    return prepare(text);
  }) as typeof store.database.prepare;
  try {
    return { value: read(), sql };
  } finally {
    store.database.prepare = prepare;
  }
}

test("an unchanged scope keeps its entities; any write to one of its tables reads them again", () => {
  const first = scoped(store);
  const again = statements(() => scoped(store));
  // Same entity arrays, and no entity table read again.
  for (const key of [
    "cards",
    "work_items",
    "decisions",
    "human_actions",
    "deliveries",
    "reviews",
    "runs",
    "assignments",
  ] as const)
    expect(again.value[key], key).toBe(first[key]);
  expect(
    again.sql.filter((s) =>
      /FROM (cards|work_items|deliveries|reviews|runs|decisions)\b/.test(s),
    ),
  ).toEqual([]);
  // The same set of cards asked in another order is the same scope.
  expect(scoped(store, [...ASKED].reverse()).cards).toBe(first.cards);
  expect(JSON.stringify(again.value)).toBe(fresh());

  const state = first;
  const pick = <T extends { readonly id: string }>(
    list: readonly T[],
    what: string,
  ) => {
    const row = list.find((r) => !ASKED.includes(r.id)) ?? list[0];
    if (!row) throw new Error(`no ${what} in the scope`);
    return row;
  };
  const writes: [string, () => void][] = [
    [
      "cards",
      () =>
        store.uow.run((tx) =>
          tx.cards.put(project, {
            ...pick(state.cards, "card"),
            title: "Renamed while kept",
          }),
        ),
    ],
    [
      "work_items",
      () =>
        store.uow.run((tx) =>
          tx.work_items.put(project, {
            ...pick(state.work_items, "work item"),
            title: "Retitled item",
          }),
        ),
    ],
    [
      "decisions",
      () =>
        store.uow.run((tx) =>
          tx.decisions.put(project, {
            ...pick(state.decisions, "decision"),
            question: "A new question",
          }),
        ),
    ],
    [
      "deliveries",
      () =>
        store.uow.run((tx) =>
          tx.deliveries.put(project, {
            ...pick(state.deliveries, "delivery"),
            summary: "Another summary",
          }),
        ),
    ],
    [
      "reviews",
      () =>
        store.uow.run((tx) =>
          tx.reviews.put(project, {
            ...pick(state.reviews, "review"),
            summary: "Another review",
          } as never),
        ),
    ],
    [
      "runs",
      () =>
        store.uow.run((tx) =>
          tx.runs.put(project, {
            ...pick(state.runs, "run"),
            summary: "Another run summary",
          } as never),
        ),
    ],
    [
      "assignments",
      () =>
        store.uow.run((tx) =>
          tx.assignments.put(project, {
            ...pick(state.assignments, "assignment"),
            bench_seen_at: new Date().toISOString(),
          } as never),
        ),
    ],
    [
      "a new link",
      () =>
        store.uow.run((tx) => {
          const card = tx.cards.get(project, "C-44" as never);
          if (!card) throw new Error("missing card");
          tx.cards.put(project, {
            ...card,
            related_cards: [...card.related_cards, "C-2" as never],
          });
        }),
    ],
  ];
  if (state.human_actions[0])
    writes.push([
      "human_actions",
      () =>
        store.uow.run((tx) =>
          tx.human_actions.put(project, {
            ...pick(state.human_actions, "human action"),
            instructions: "Other instructions",
          }),
        ),
    ]);
  for (const [what, write] of writes) {
    const before = JSON.stringify(scoped(store));
    write();
    const after = JSON.stringify(scoped(store));
    expect(after, what).not.toBe(before);
    expect(after, what).toBe(fresh());
  }
  expect(scoped(store).cards.some((c) => c.id === "C-2")).toBe(true);
});

test("event selectors read only the rows added since, and match a fresh read", () => {
  const state = scoped(store);
  const decision = state.decisions.find((q) => q.card_id);
  const attachment = state.attachments[0];
  if (!decision || !attachment) throw new Error("fixture without links");
  // A card outside the scope: its stream is not in the log part.
  const outside = store.uow.read((tx) =>
    tx.cards
      .list(project)
      .map((c) => c.id as string)
      .find((id) => !state.cards.some((c) => c.id === id)),
  );
  if (!outside) throw new Error("every card is in the scope");
  append(outside, "fixture_decision_noted", { decision_id: decision.id });
  append(outside, "fixture_attachment_noted", {
    attachment_id: attachment.id,
  });
  // Another project's rows only move the rowid.
  const { value, sql } = statements(() => scoped(store));
  const added = value.events.filter((e) => e.card_id === outside);
  expect(added.map((e) => e.type)).toEqual([
    "fixture_decision_noted",
    "fixture_attachment_noted",
  ]);
  const selectors = sql.filter((s) => /^SELECT doc FROM events/.test(s));
  expect(selectors.length).toBeGreaterThan(0);
  expect(selectors.every((s) => s.includes("NOT INDEXED"))).toBe(true);
  expect(JSON.stringify(value)).toBe(fresh());
  // Nothing new: no selector reads at all, the same rows again.
  const idle = statements(() => scoped(store));
  expect(idle.sql.filter((s) => /^SELECT doc FROM events/.test(s))).toEqual([]);
  expect(JSON.stringify(idle.value)).toBe(JSON.stringify(value));

  // More new rows than an incremental read is worth: the selectors read anew.
  store.uow.run((tx) => {
    for (let i = 0; i <= MAX_EVENTS_AFTER; i++)
      tx.events.append(project, {
        id: newUlid(Date.now(), new Uint8Array(10).fill(++serial & 255)),
        seq: tx.ids.nextEventSequence(project, undefined as never),
        type: "fixture_observed",
        actor: { kind: "system", project_id: project },
        payload: { i },
        created_at: new Date().toISOString(),
      } as Event);
  });
  append(outside, "fixture_decision_noted", { decision_id: decision.id });
  const anew = statements(() => scoped(store));
  const reads = anew.sql.filter((s) => /^SELECT doc FROM events/.test(s));
  expect(reads.some((s) => !s.includes("NOT INDEXED"))).toBe(true);
  expect(
    anew.value.events.filter((e) => e.type === "fixture_decision_noted").length,
  ).toBeGreaterThanOrEqual(2);
  expect(JSON.stringify(anew.value)).toBe(fresh());
});

/** Every lookup on `events` equals the same lookup on a plain copy. */
function expectSameLookups(events: readonly Event[]) {
  const plain = [...events];
  expect(historyIndex(plain)).toBeUndefined();
  const same = (actual: readonly Event[], expected: readonly Event[]) => {
    expect(actual.length).toBe(expected.length);
    actual.forEach((e, i) => {
      expect(e).toBe(expected[i]);
    });
  };
  const types = [...new Set(plain.map((e) => e.type)), "no_such_type"];
  for (const type of types)
    same(eventsOfType(events, type), eventsOfType(plain, type));
  for (let i = 0; i + 1 < types.length; i++) {
    const pair = [
      types[i] as string,
      types[i + 1] as string,
      types[i] as string,
    ];
    same(eventsOfTypes(events, pair), eventsOfTypes(plain, pair));
  }
  const payloadKeys = (field: string) => [
    ...new Set(
      plain.flatMap((e) => {
        const v = (e.payload as Record<string, unknown> | null)?.[field];
        return Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
      }),
    ),
    "no-such-key",
  ];
  for (const [field, lookup] of [
    ["decision_id", eventsForDecision],
    ["human_action_id", eventsForHumanAction],
    ["completion_id", eventsForCompletion],
    ["work_item_id", eventsForWorkItem],
    ["resume_work_items", resumeEventsForItem],
  ] as const)
    for (const key of payloadKeys(field))
      same(lookup(events, String(key)), lookup(plain, String(key)));
  const index = historyIndex(events);
  const kinds: EventIndexKind[] = [
    "type",
    "decision_id",
    "human_action_id",
    "completion_id",
    "work_item_id",
    "resume_work_items",
    "batch",
  ];
  for (const kind of kinds) {
    same(eventsWithKey(events, kind), eventsWithKey(plain, kind));
    if (!index) continue;
    const keys = new Set(plain.flatMap((e) => indexKeysOf(e, kind)));
    for (const key of [...keys, "no-such-key"])
      same(
        index.query(kind, key),
        plain.flatMap((e) =>
          indexKeysOf(e, kind)
            .filter((k) => k === key)
            .map(() => e),
        ),
      );
  }
  const streams = [...new Set(plain.map((e) => e.card_id))];
  for (const stream of [...streams, "C-404"]) {
    same(streamEvents(events, stream), streamEvents(plain, stream));
    for (const type of types)
      if (stream)
        same(
          cardEventsOfType(events, stream, type),
          cardEventsOfType(plain, stream, type),
        );
  }
  for (const e of plain) {
    expect(eventById(events, e.id)).toBe(eventById(plain, e.id));
    same(
      eventsAtSeq(events, e.card_id, e.seq),
      eventsAtSeq(plain, e.card_id, e.seq),
    );
  }
  expect(eventById(events, "no-such-event")).toBeUndefined();
}

test("a board's scoped events answer every lookup piece by piece, as the flat array would", () => {
  const ids = store.uow.read((tx) =>
    readCardsPage(
      store,
      project,
      new URL("http://x/?filter=all&view=summary&mode=board&limit=10"),
      tx,
    ).cards.map((c) => c.id),
  );
  const events = scoped(store, ids).events;
  expect(isPiecewise(events)).toBe(true);
  expectSameLookups(events);
  // A new event on one card: that card's piece is new, the others are kept.
  const target = ids[0] as string;
  append(target, "fixture_observed", { completion_id: "D-1" });
  const next = scoped(store, ids).events;
  expect(next.filter((e) => e.card_id === target).at(-1)?.type).toBe(
    "fixture_observed",
  );
  expectSameLookups(next);
});

const ev = (
  card_id: string | undefined,
  seq: number,
  type: string,
  payload: Record<string, unknown> = {},
) =>
  ({
    id: `${card_id ?? ""}:${seq}`,
    ...(card_id ? { card_id } : {}),
    seq,
    type,
    actor: { kind: "system", project_id: project },
    payload,
    created_at: "2026-01-01T00:00:00.000Z",
  }) as Event;

test("pieces with every payload key kind, repeated keys and the project stream", () => {
  const pieces = [
    [
      "",
      [
        ev(undefined, 1, "merge_batch_started", { batch_id: "MB-1" }),
        ev(undefined, 2, "merge_check_finished", { level: "batch" }),
      ],
    ],
    [
      "C-1",
      [
        ev("C-1", 1, "work_item_resumed", {
          resume_work_items: ["W-1", "W-2", "W-1"],
        }),
        ev("C-1", 2, "merge_check_finished", {
          completion_id: "D-1",
          batch_id: "MB-1",
        }),
        ev("C-1", 3, "decision_requested", { decision_id: "Q-1" }),
      ],
    ],
    [
      "C-2",
      [
        ev("C-2", 1, "decision_requested", { decision_id: "Q-1" }),
        ev("C-2", 2, "human_action_requested", {
          human_action_id: "H-1",
          work_item_id: "W-2",
          resume_work_items: ["W-1"],
        }),
        ev("C-2", 3, "merge_check_finished", { completion_id: 7 }),
      ],
    ],
  ] as const;
  const events = piecewiseEvents(pieces);
  expect(isPiecewise(events)).toBe(true);
  expect(events.map((e) => e.id)).toEqual(
    pieces.flatMap(([, piece]) => piece.map((e) => e.id)),
  );
  expectSameLookups(events);
  expect(historyIndex(events)?.query("batch", BATCH_LEVEL_KEY)).toHaveLength(1);
  // A repeated key indexes the event once per repetition, as the domain does.
  expect(resumeEventsForItem(events, "W-1").map((e) => e.id)).toEqual([
    "C-1:1",
    "C-1:1",
    "C-2:2",
  ]);
});

test("pieces that are not one stream each are left to the domain's own index", () => {
  const stray = piecewiseEvents([
    ["C-1", [ev("C-1", 1, "a"), ev("C-2", 1, "a")]],
  ]);
  expect(isPiecewise(stray)).toBe(false);
  expectSameLookups(stray);
  const twice = piecewiseEvents([
    ["C-1", [ev("C-1", 1, "a")]],
    ["C-1", [ev("C-1", 2, "a")]],
  ]);
  expect(isPiecewise(twice)).toBe(false);
  expectSameLookups(twice);
});

test("a board's dependency evidence is the same array until evidence changes, with the same answers", () => {
  // Dependencies, so a board reads the dependency state.
  store.uow.run((tx) => {
    for (const [id, before] of [
      ["C-20", "C-19"],
      ["C-25", "C-20"],
      ["C-30", "C-4"],
    ] as const) {
      const card = tx.cards.get(project, id as never);
      if (!card) throw new Error("missing card");
      tx.cards.put(project, { ...card, depends_on_cards: [before as never] });
    }
  });
  const read = () =>
    store.uow.read((tx) => {
      const kept = readCardDependencies(store, tx, project, undefined, true);
      const full = loadCommandState(tx, project);
      if (!kept) throw new Error("no dependency state");
      return { kept, full: { ...kept, events: full.events } };
    });
  const same = ({ kept, full }: ReturnType<typeof read>) => {
    expect(
      kept.events.every((e) => CARD_DEPENDENCY_EVIDENCE_TYPES.includes(e.type)),
    ).toBe(true);
    for (const card of kept.cards)
      expect(cardDependencyComplete(kept, card), card.id).toBe(
        cardDependencyComplete(full, card),
      );
    expect([...cardCriticalPathLengths(kept)]).toEqual([
      ...cardCriticalPathLengths(full),
    ]);
    for (const card of kept.cards.filter((c) => c.depends_on_cards?.length))
      expect(cardDependencyView(kept, card)).toEqual(
        cardDependencyView(full, card),
      );
  };
  const first = read();
  same(first);
  // Another kind of event: the evidence array is kept.
  append("C-20", "fixture_observed", {});
  const next = read();
  expect(next.kept.events).toBe(first.kept.events);
  same(next);
  // New evidence: a new array that holds it.
  append("C-19", "card_marked_done", {});
  const after = read();
  expect(after.kept.events).not.toBe(first.kept.events);
  expect(
    after.kept.events.filter((e) => e.type === "card_marked_done").length,
  ).toBe(
    first.kept.events.filter((e) => e.type === "card_marked_done").length + 1,
  );
  same(after);
});
