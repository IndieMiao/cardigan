import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectId } from "@cardigan/domain";
import { type ReadRepositories, Store } from "@cardigan/store";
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
import { inIds, scopeCardIds, scopedCardState } from "./sql-state.js";

// C-960: an unfiltered board pulls its cards' linked cards into its scope,
// round after round. The cached-collection path must load the same state.

const project = FIXTURE_PROJECT as ProjectId;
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
      if (sql.startsWith("SELECT doc FROM work_items")) reads++;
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
    for (const table of ["deliveries", "reviews", "runs"] as const) {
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
