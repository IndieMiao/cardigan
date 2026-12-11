import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event, ProjectId as Project, Run } from "@cardigan/domain";
import {
  type EventStreams,
  newUlid,
  type ReadRepositories,
  Store,
} from "@cardigan/store";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  FIXTURE_PROJECT,
  generateFixture,
} from "../../test-support/synthetic-fixture.mjs";
import {
  missingPrecheckTargets,
  readPrecheckAttempts,
} from "./card-checking.js";
import { readCardDependencies } from "./card-dependencies.js";
import { readCardsPage } from "./cards-page.js";
import { readMergeQueueState } from "./merge-queue-state.js";
import { readWorkbenchQueue } from "./queue-state.js";
import { cardListViews } from "./read.js";
import {
  byCardThenSeq,
  inIds,
  logScopedEvents,
  scopeCardIds,
  scopedCardState,
  scopedEventType,
} from "./sql-state.js";

// C-960: an unfiltered board pulls its cards' linked cards into its scope,
// round after round. The cached-collection path must load the same state.

const project = FIXTURE_PROJECT as Project;
let root: string;
let store: Store;
const card = (n: number) => `C-${n}`;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cards-scope-test-"));
  await generateFixture({ out: join(root, "data"), profile: "small" });
  store = Store.open({ dbPath: join(root, "data", "cardigan.db") });
  // Link the small fixture the way a long-running project is linked.
  store.uow.run((tx) => {
    const cards = tx.cards.list(project);
    const items = tx.work_items.list(project);
    const itemOf = (id: string) => {
      const item = items.find((w) => w.card_id === id);
      if (!item) throw new Error(`no work item on ${id}`);
      return item;
    };
    for (const c of cards) {
      const n = Number(c.id.slice(2));
      if (n < 6) continue;
      tx.cards.put(project, {
        ...c,
        // A chain back through history: each round adds one more hop.
        related_cards: n % 3 === 0 ? [card(n - 1) as never] : c.related_cards,
        ...(n >= 33 && n <= 36 ? { parent_card_id: card(32) as never } : {}),
        ...(n === 32 || n === 40 ? { story: {} } : {}),
      });
    }
    const decisions = tx.decisions.list(project);
    decisions.slice(0, 40).forEach((q, k) => {
      const n = Number(q.card_id?.slice(2) ?? 0);
      if (n < 8) return;
      tx.decisions.put(project, {
        ...q,
        ...(k % 4 === 0
          ? { affected_cards: [...q.affected_cards, card(n - 5) as never] }
          : {}),
        ...(k % 4 === 1
          ? {
              affected_work_items: [
                ...q.affected_work_items,
                itemOf(card(n - 4)).id,
              ],
            }
          : {}),
        ...(k % 4 === 2
          ? { ready_when: { kind: "card_merged", card_id: card(n - 7) } }
          : {}),
      } as never);
    });
    const later = itemOf(card(44));
    tx.work_items.put(project, {
      ...later,
      depends_on: [itemOf(card(12)).id],
    });
    const action = tx.human_actions.list(project)[0];
    if (action)
      tx.human_actions.put(project, {
        ...action,
        ready_when: { kind: "card_merged", card_id: card(21) },
      } as never);
  });
  // C-964: the attachment and decision events production's cards carry.
  store.uow.run((tx) => {
    let serial = 0;
    const append = (
      stream: string | undefined,
      type: string,
      payload: object,
    ) =>
      tx.events.append(project, {
        id: newUlid(
          Date.parse("2026-06-16T00:00:00.000Z") + serial,
          new Uint8Array(10).fill(serial++ & 255),
        ),
        ...(stream ? { card_id: stream as never } : {}),
        seq: tx.ids.nextEventSequence(project, stream as never),
        type,
        actor: { kind: "system", project_id: project },
        payload,
        created_at: new Date(
          Date.parse("2026-06-16T00:00:00.000Z") + serial,
        ).toISOString(),
      } as Event);
    const attachments = tx.attachments.list(project);
    const far = attachments.find((a) => a.card_id === card(3));
    const near = attachments.find((a) => a.card_id === card(44));
    if (!far || !near) throw new Error("fixture attachments moved");
    // Every attachment's upload event, on its card's stream.
    for (const a of attachments)
      if (a.card_id)
        append(a.card_id, "attachment_uploaded", { attachment_id: a.id });
    // A decision on a board card names a far card's attachment: that
    // attachment's event sits on a stream outside the scope.
    const decision = tx.decisions
      .list(project)
      .find((q) => q.card_id === card(47));
    if (!decision) throw new Error("fixture decisions moved");
    tx.decisions.put(project, {
      ...decision,
      attachment_ids: [...(decision.attachment_ids ?? []), far.id],
    } as never);
    // One row both selectors find (by decision and by attachment).
    append(card(3), "fixture_decision_noted", {
      decision_id: decision.id,
      attachment_id: far.id,
    });
    // A read audit row (never kept in the decoded log) on a scope card.
    append(card(44), "cross_card_read", { attachment_id: near.id });
    // Decision follow-ups, on the decision's card and on the project stream.
    for (const q of tx.decisions.list(project).slice(0, 30)) {
      append(q.card_id ?? undefined, "fixture_decision_noted", {
        decision_id: q.id,
      });
      append(undefined, "fixture_decision_noted", { decision_id: q.id });
    }
  });
  // C-973: stored cards as old as production's: no flow_version (the cached
  // card gets the decoding default 1) and a stored null.
  store.database
    .prepare(
      `UPDATE cards SET doc = CASE id WHEN ? THEN json_remove(doc, '$.flow_version') ELSE json_set(doc, '$.flow_version', json('null')) END WHERE project_id = ? AND ${inIds("id")}`,
    )
    .run(card(44), project, JSON.stringify([card(44), card(47), card(9)]));
  store.database
    .prepare(
      `UPDATE cards SET doc = json_remove(doc, '$.flow_version') WHERE project_id = ? AND ${inIds("id")}`,
    )
    .run(project, JSON.stringify([card(9), card(30), card(35)]));
  // C-973: a card raised from a project-level decision that points at a
  // far card (only that source decision leads there).
  store.uow.run((tx) => {
    const source = tx.decisions
      .list(project)
      .find((q) => q.card_id === card(13));
    const raised = tx.cards.get(project, card(46) as never);
    if (!source || !raised) throw new Error("fixture decisions moved");
    // A card nothing else links to.
    const far = tx.cards.get(project, card(2) as never);
    if (!far) throw new Error("fixture cards moved");
    const { parent_card_id: _parent, ...unlinked } = far;
    tx.cards.put(project, {
      ...unlinked,
      id: card(900),
      related_cards: [],
      source: { kind: "manual" },
    } as never);
    const { card_id: _onCard, ...projectLevel } = source;
    tx.decisions.put(project, {
      ...projectLevel,
      affected_cards: [card(900) as never],
    } as never);
    tx.cards.put(project, {
      ...raised,
      source: { kind: "decision", decision_id: source.id },
    } as never);
  });
  // C-973: unfinished runs whose trigger event ids are not ASCII. UTF-16
  // code units put U+1F600 (a surrogate pair) before U+FF5E; SQLite's BINARY
  // collation (UTF-8 bytes) puts it after, so these keep the SQL order.
  store.uow.run((tx) => {
    const scope = scopedCardState(store, tx, project, [card(44)]);
    const run = scope.runs[0];
    if (!run) throw new Error("fixture runs moved");
    for (const [id, trigger] of [
      ["R-99998", "\u{1f600}"],
      ["R-99999", "\uff5e"],
    ])
      tx.runs.put(project, {
        ...run,
        id,
        trigger_event_id: trigger,
        status: "queued",
      } as Run);
  });
});
afterAll(async () => {
  store?.close();
  await rm(root, { recursive: true, force: true });
});

const allIds = () =>
  store.database
    .prepare("SELECT id FROM cards WHERE project_id = ? ORDER BY id")
    .all(project)
    .map((r) => String(r.id));
const boardIds = (query = "") =>
  readCardsPage(
    store,
    project,
    new URL(`http://fixture/cards?mode=board&limit=4&sort=updated${query}`),
  ).cards.map((c) => c.id);
const idSets = () => [
  [card(47)],
  [card(44)],
  [card(30), card(9)],
  [card(44), card(35), "C-999"],
  boardIds(),
  boardIds("&q=合成"),
  allIds(),
];

test("C-960 the linked fixture pulls cards in over several rounds", () => {
  store.uow.read((tx) => {
    const widest = allIds()
      .map((id) => scopeCardIds(tx, project, [id]))
      .reduce((a, b) => (b.length > a.length ? b : a));
    // One card's final request holds far more than the card and its links.
    expect(widest.length).toBeGreaterThan(8);
    // It is the fixed point: asking again pulls nothing more in.
    expect(scopeCardIds(tx, project, widest)).toEqual(widest);
    const ids = scopeCardIds(tx, project, [card(44)]);
    expect(ids.length).toBeGreaterThan(3);
    expect(scopeCardIds(tx, project, ids)).toEqual(ids);
  });
});

test("C-960 scope from cached collections is the SQL scope, row for row", () => {
  for (const ids of idSets())
    store.uow.read((tx) => {
      const sql = scopedCardState(store, tx, project, ids, {
        cardEventsFromLog: true,
      });
      const cached = scopedCardState(store, tx, project, ids, {
        cardEventsFromLog: true,
        cachedEntities: true,
      });
      expect(cached.cards.length).toBeGreaterThanOrEqual(
        ids.filter((id) => id !== "C-999").length,
      );
      expect(JSON.stringify(cached)).toBe(JSON.stringify(sql));
    });
});

test("C-960 a linked board loads its scope in one round", () => {
  const ids = boardIds();
  const rounds = (options: Parameters<typeof scopedCardState>[4]) => {
    const prepare = store.database.prepare.bind(store.database);
    let reads = 0;
    store.database.prepare = ((sql: string) => {
      // C-964: with cached entities the work items are selected by id.
      if (/^SELECT (doc|id) FROM work_items/.test(sql)) reads++;
      return prepare(sql);
    }) as typeof store.database.prepare;
    try {
      store.uow.read((tx) => scopedCardState(store, tx, project, ids, options));
    } finally {
      store.database.prepare = prepare;
    }
    // Each round reads the work items twice (by card, then linked ones).
    return reads / 2;
  };
  expect(rounds({ cardEventsFromLog: true })).toBeGreaterThan(2);
  expect(rounds({ cardEventsFromLog: true, cachedEntities: true })).toBe(1);
});

test("C-960 a cached collection missing a row falls back to SQL", () => {
  const ids = boardIds();
  store.uow.read((tx) => {
    const sql = scopedCardState(store, tx, project, ids, {
      cardEventsFromLog: true,
    });
    for (const table of [
      "cards",
      "deliveries",
      "reviews",
      "runs",
      "work_items",
    ] as const) {
      const stale = {
        ...tx,
        [table]: { ...tx[table], list: () => [] },
      } as ReadRepositories;
      const cached = scopedCardState(store, stale, project, ids, {
        cardEventsFromLog: true,
        cachedEntities: true,
      });
      expect(sql[table].length).toBeGreaterThan(0);
      expect(JSON.stringify(cached)).toBe(JSON.stringify(sql));
    }
  });
});

test("C-960 views of only the page's cards are the full views of those cards", () => {
  for (const ids of idSets())
    store.uow.read((tx) => {
      const state = scopedCardState(store, tx, project, ids, {
        cardEventsFromLog: true,
        cachedEntities: true,
      });
      const page = new Set(ids);
      const args = [
        state,
        undefined,
        readWorkbenchQueue(store, tx),
        readCardDependencies(store, tx, project, undefined, true),
        readMergeQueueState(tx, project),
        readPrecheckAttempts(store, project, missingPrecheckTargets(state)),
      ] as const;
      const full = cardListViews(...args).filter((c) => page.has(c.id));
      const only = cardListViews(...args, page);
      expect(state.cards.length).toBeGreaterThanOrEqual(only.length);
      expect(JSON.stringify(only)).toBe(JSON.stringify(full));
    });
});

test("C-960 story progress counts every page story's children in one pass", () => {
  const page = readCardsPage(
    store,
    project,
    new URL("http://fixture/cards?mode=board&limit=50&sort=id"),
  );
  const expected = new Map(
    store.database
      .prepare(
        `SELECT p.id AS id,
          (SELECT count(*) FROM cards k WHERE k.project_id = p.project_id AND json_extract(k.doc, '$.parent_card_id') = p.id) AS total,
          (SELECT count(*) FROM cards k WHERE k.project_id = p.project_id AND json_extract(k.doc, '$.parent_card_id') = p.id AND json_extract(k.doc, '$.status') IN ('done','cancelled')) AS finished
        FROM cards p WHERE p.project_id = ? AND ${inIds("p.id")} AND json_type(p.doc, '$.story') = 'object'`,
      )
      .all(project, JSON.stringify(page.cards.map((c) => c.id)))
      .map((r) => [
        String(r.id),
        { finished: Number(r.finished), total: Number(r.total) },
      ]),
  );
  // Stories with children and one without any.
  expect(expected.get(card(32))?.total).toBe(4);
  expect(expected.get(card(40))).toEqual({ finished: 0, total: 0 });
  const progress = new Map(
    page.cards.flatMap((c) =>
      "story_progress" in c && c.story_progress
        ? [[c.id, c.story_progress] as const]
        : [],
    ),
  );
  expect(progress).toEqual(expected);
});

test("C-964 the board's scope is the SQL-only scope, row for row", () => {
  for (const ids of idSets())
    store.uow.read((tx) => {
      // Every collection from SQL, events by card id (before C-949).
      const sql = scopedCardState(store, tx, project, ids);
      for (const options of [
        { cardEventsFromLog: true },
        { cardEventsFromLog: true, cachedEntities: true },
      ])
        expect(
          JSON.stringify(scopedCardState(store, tx, project, ids, options)),
        ).toBe(JSON.stringify(sql));
    });
});

test("C-964 the scope keeps events on other streams and read audit rows", () => {
  store.uow.read((tx) => {
    const options = { cardEventsFromLog: true, cachedEntities: true };
    const nearCard = scopedCardState(store, tx, project, [card(44)], options);
    expect(
      nearCard.events.some(
        (e) => e.type === "cross_card_read" && e.card_id === card(44),
      ),
    ).toBe(true);
    const board = scopedCardState(store, tx, project, [card(47)], options);
    const scope = new Set(board.cards.map((c) => c.id as string));
    const outside = board.events.filter(
      (e) => e.card_id !== undefined && !scope.has(e.card_id),
    );
    expect(outside.some((e) => e.type === "attachment_uploaded")).toBe(true);
    expect(board.events.some((e) => e.card_id === undefined)).toBe(true);
  });
});

test("C-964 the event selectors leave the scope's own streams to the log", () => {
  for (const ids of idSets()) {
    const prepare = store.database.prepare.bind(store.database);
    const rows: Event[] = [];
    store.database.prepare = ((sql: string) => {
      const statement = prepare(sql);
      if (
        !/^SELECT doc FROM events .*payload\.(decision|attachment)_id/.test(sql)
      )
        return statement;
      const all = statement.all.bind(statement);
      return Object.assign(statement, {
        all: (...args: never[]) => {
          const found = all(...args);
          rows.push(...found.map((r) => JSON.parse(String(r.doc)) as Event));
          return found;
        },
      });
    }) as typeof store.database.prepare;
    try {
      store.uow.read((tx) => {
        const state = scopedCardState(store, tx, project, ids, {
          cardEventsFromLog: true,
          cachedEntities: true,
        });
        const scope = new Set(state.cards.map((c) => c.id as string));
        for (const e of rows)
          expect(
            e.card_id === undefined ||
              !scope.has(e.card_id) ||
              e.type === "cross_card_read",
          ).toBe(true);
      });
    } finally {
      store.database.prepare = prepare;
    }
  }
});

const event = (card_id: string | undefined, seq: number) =>
  ({ id: `${card_id}:${seq}`, card_id, seq }) as unknown as Event;
const cardThenSeq = (a: Event, b: Event) =>
  (a.card_id ?? "").localeCompare(b.card_id ?? "") || a.seq - b.seq;

test("C-964 events grouped by card sort as the pairwise comparison does", () => {
  const cards = [undefined, "C-2", "C-10", "C-1", "c-3", "C-100", "C-9"];
  const events = cards.flatMap((c, i) =>
    [5, 1, 3, 2 + i].map((seq) => event(c, seq * 7 + i)),
  );
  // Shuffled deterministically.
  const input = events.map(
    (_e, i) => events[(i * 11) % events.length] as Event,
  );
  expect(new Set(input).size).toBe(events.length);
  expect(byCardThenSeq([...input]).map((e) => e.id)).toEqual(
    [...input].sort(cardThenSeq).map((e) => e.id),
  );
});

test("C-964 cards that collate equal fall back to the pairwise sort", () => {
  // A zero-width space is ignorable: ICU collates these two ids equal.
  const twin = "C-\u200b1";
  expect("C-1".localeCompare(twin)).toBe(0);
  const input = [event("C-1", 2), event(twin, 1), event("C-1", 1)];
  const expected = [...input].sort(cardThenSeq).map((e) => e.id);
  expect(expected).toEqual([`${twin}:1`, "C-1:1", "C-1:2"]);
  expect(byCardThenSeq([...input]).map((e) => e.id)).toEqual(expected);
});

// C-973: the C-960 rounds as they were, each one over the whole set.
function roundScan(
  tx: ReadRepositories,
  ids: readonly string[],
): readonly string[] {
  const cards = new Map(tx.cards.list(project).map((c) => [c.id, c]));
  const decisions = tx.decisions.list(project);
  const decisionById = new Map(decisions.map((q) => [q.id, q]));
  const items = tx.work_items.list(project);
  const itemById = new Map(items.map((w) => [w.id, w]));
  const actions = tx.human_actions.list(project);
  let requested = ids;
  for (;;) {
    const found = requested.flatMap((id) => {
      const c = cards.get(id as never);
      return c ? [c] : [];
    });
    const sources = found.flatMap((c) => {
      const q =
        c.source.kind === "decision"
          ? decisionById.get(c.source.decision_id)
          : undefined;
      return q ? [q] : [];
    });
    const cardSet = new Set(found.map((c) => c.id as string));
    for (const id of [
      ...found.flatMap((c) =>
        c.parent_card_id
          ? [...c.related_cards, c.parent_card_id]
          : c.related_cards,
      ),
      ...sources.flatMap((q) => (q.card_id ? [q.card_id] : [])),
    ])
      if (cards.has(id as never)) cardSet.add(id);
    const own = items.filter((w) => cardSet.has(w.card_id));
    const itemSet = new Set(own.map((w) => w.id as string));
    const linked = [
      ...sources,
      ...decisions.filter(
        (q) =>
          (q.card_id != null && cardSet.has(q.card_id)) ||
          (q.affected_cards ?? []).some((id) => cardSet.has(id)) ||
          (q.affected_work_items ?? []).some((id) => itemSet.has(id)),
      ),
    ];
    const waits = actions.filter(
      (h) =>
        (h.card_id != null && cardSet.has(h.card_id)) ||
        (h.blocked_work_items ?? []).some((id) => itemSet.has(id)),
    );
    const pointed = [
      ...linked.flatMap((q) => q.affected_work_items ?? []),
      ...own.flatMap((w) => w.depends_on),
      ...waits.flatMap((h) => h.blocked_work_items ?? []),
    ].flatMap((id) => {
      const item = itemById.get(id);
      return item ? [item] : [];
    });
    const missing = [
      ...linked.flatMap((q) => q.affected_cards ?? []),
      ...pointed.map((w) => w.card_id),
      ...[...linked, ...waits].flatMap((item) =>
        item.ready_when && item.ready_when.kind !== "manual"
          ? [item.ready_when.card_id]
          : [],
      ),
    ].filter((id) => !cardSet.has(id) && cards.has(id as never));
    if (!missing.length) return requested;
    requested = [...new Set([...cardSet, ...missing])];
  }
}

test("C-973 scope card ids ask for the cards the round-by-round scan asked for", () => {
  const all = allIds();
  const sets = [
    ...idSets(),
    ...all.map((id) => [id]),
    // Pairs and runs of cards from across the project.
    ...all.map((id, i) => [id, all[(i * 7 + 3) % all.length] as string]),
    ...[0, 5, 11].map((k) => all.filter((_id, i) => i % 13 === k)),
  ];
  // The source decision's far card is only reached through it.
  store.uow.read((tx) =>
    expect(scopeCardIds(tx, project, [card(46)])).toContain(card(900)),
  );
  store.uow.read((tx) => {
    let widened = 0;
    for (const ids of sets) {
      const expected = roundScan(tx, ids);
      const actual = scopeCardIds(tx, project, ids);
      // Only the set matters: the scope reads those cards by id.
      expect([...new Set(actual)].sort()).toEqual(
        [...new Set(expected)].sort(),
      );
      if (expected === ids) expect(actual).toBe(ids);
      else widened++;
    }
    expect(widened).toBeGreaterThan(10);
  });
});

test("C-973 cards the scope reads by id come back in id order whatever the order asked", () => {
  const ids = [card(47), card(9), card(44), card(30), card(35)];
  const read = (order: readonly string[]) =>
    store.uow.read((tx) =>
      JSON.stringify(
        scopedCardState(store, tx, project, order, {
          cardEventsFromLog: true,
          cachedEntities: true,
        }),
      ),
    );
  const expected = read(ids);
  expect(read([...ids].reverse())).toBe(expected);
  expect(read([ids[2], ids[0], ids[4], ids[1], ids[3]] as string[])).toBe(
    expected,
  );
});

test("C-973 cached cards keep the stored document, without the decoding default", () => {
  store.uow.read((tx) => {
    const cached = new Map(tx.cards.list(project).map((c) => [c.id, c]));
    // The cache defaulted these; the stored documents have none or null.
    for (const id of [card(44), card(47), card(9)])
      expect(cached.get(id as never)?.flow_version).toBe(1);
    const state = scopedCardState(store, tx, project, [card(44), card(47)], {
      cardEventsFromLog: true,
      cachedEntities: true,
    });
    const stored = (id: string) =>
      JSON.stringify(state.cards.find((c) => c.id === id));
    expect(stored(card(44))).not.toContain('"flow_version"');
    expect(stored(card(47))).toContain('"flow_version":null');
    const raw = store.database
      .prepare(
        `SELECT id, doc FROM cards WHERE project_id = ? AND ${inIds("id")}`,
      )
      .all(project, JSON.stringify(state.cards.map((c) => c.id)));
    expect(raw.length).toBe(state.cards.length);
    for (const r of raw) expect(stored(String(r.id))).toBe(String(r.doc));
  });
});

test("C-973 a run that is not ASCII-keyed keeps the SQL order", () => {
  store.uow.read((tx) => {
    const sql = scopedCardState(store, tx, project, [card(44)]);
    const cached = scopedCardState(store, tx, project, [card(44)], {
      cardEventsFromLog: true,
      cachedEntities: true,
    });
    const ids = sql.runs.map((r) => r.id as string);
    expect(ids.indexOf("R-99999")).toBe(ids.indexOf("R-99998") - 1);
    expect(cached.runs.map((r) => r.id)).toEqual(sql.runs.map((r) => r.id));
  });
});

const keptFromLog = (
  streams: EventStreams,
  cards: readonly string[],
  extra: readonly Event[],
) =>
  byCardThenSeq([
    ...cards.flatMap((c) =>
      streams.after(c, 0).filter((e) => scopedEventType(e.type)),
    ),
    ...extra,
  ]);

test("C-973 log events grouped once per stream are the old flat sort", () => {
  const extraOf = (cards: readonly string[]) =>
    store.database
      .prepare(
        "SELECT doc FROM events WHERE project_id = ? AND (type = 'cross_card_read' OR card_id IS NULL) ORDER BY rowid DESC LIMIT 40",
      )
      .all(project)
      .map((r) => JSON.parse(String(r.doc)) as Event)
      .filter((e) => e.card_id === undefined || cards.includes(e.card_id));
  for (const ids of idSets()) {
    const cards = store.uow.read((tx) =>
      scopeCardIds(tx, project, ids).filter((id) => id !== "C-999"),
    );
    const extra = extraOf(cards);
    const check = () =>
      store.uow.read((tx) => {
        const streams = tx.events.listStreams?.(project);
        if (!streams) throw new Error("no decoded log");
        const actual = logScopedEvents(streams, cards, extra);
        expect(actual.map((e) => e.id)).toEqual(
          keptFromLog(streams, cards, extra).map((e) => e.id),
        );
        return actual;
      });
    const first = check();
    // Unchanged streams answer from the kept arrays, same events again.
    const again = check();
    expect(again).toEqual(first);
    expect(again.every((e, i) => e === first[i])).toBe(true);
  }
  // A new event on a card's stream is in the next read.
  const target = card(44);
  store.uow.run((tx) =>
    tx.events.append(project, {
      id: newUlid(Date.now(), new Uint8Array(10).fill(7)),
      card_id: target as never,
      seq: tx.ids.nextEventSequence(project, target as never),
      type: "fixture_observed",
      actor: { kind: "system", project_id: project },
      payload: {},
      created_at: new Date().toISOString(),
    } as Event),
  );
  store.uow.read((tx) => {
    const streams = tx.events.listStreams?.(project);
    if (!streams) throw new Error("no decoded log");
    const actual = logScopedEvents(streams, [target], []);
    expect(actual.at(-1)?.type).toBe("fixture_observed");
    expect(actual.map((e) => e.id)).toEqual(
      keptFromLog(streams, [target], []).map((e) => e.id),
    );
  });
});

test("C-973 log events of cards that collate equal fall back to the flat sort", () => {
  const twin = "C-\u200b1";
  const kept = (card_id: string | undefined, seq: number) =>
    ({ ...event(card_id, seq), type: "fixture_observed" }) as Event;
  const own = new Map<string, Event[]>([
    ["C-1", [kept("C-1", 1), kept("C-1", 3)]],
    [twin, [kept(twin, 2)]],
  ]);
  const streams = {
    get: (card: string) => own.get(card),
    after: (card: string, since: number) =>
      (own.get(card) ?? []).filter((e) => e.seq > since),
  } as unknown as EventStreams;
  const extra = [kept("C-1", 2), kept(undefined, 1)];
  const expected = keptFromLog(streams, ["C-1", twin], extra).map((e) => e.id);
  expect(expected).toEqual([
    "undefined:1",
    "C-1:1",
    `${twin}:2`,
    "C-1:2",
    "C-1:3",
  ]);
  expect(
    logScopedEvents(streams, ["C-1", twin], extra).map((e) => e.id),
  ).toEqual(expected);
  // Without the twin, the extra row joins its card's group in seq order.
  expect(logScopedEvents(streams, ["C-1"], extra).map((e) => e.id)).toEqual(
    keptFromLog(streams, ["C-1"], extra).map((e) => e.id),
  );
});
