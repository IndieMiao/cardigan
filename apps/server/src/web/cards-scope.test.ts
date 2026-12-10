import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event, ProjectId as Project } from "@cardigan/domain";
import { newUlid, type ReadRepositories, Store } from "@cardigan/store";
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
  scopeCardIds,
  scopedCardState,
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
