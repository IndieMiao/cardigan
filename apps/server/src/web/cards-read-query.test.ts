import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cardDependencyView,
  cardTemplate,
  deriveCardStatus,
  deriveNextOwners,
  deriveWaitingOn,
  type Event,
  eventsOfTypes,
  type ProjectId,
  waitsOnOwner,
} from "@cardigan/domain";
import {
  type ReadRepositories,
  readCardDependencyEvents,
  Store,
} from "@cardigan/store";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  FIXTURE_NOW,
  FIXTURE_PROJECT,
  generateFixture,
} from "../../test-support/synthetic-fixture.mjs";
import { readCardDependencies } from "./card-dependencies.js";
import { cardSelectors } from "./card-selectors.js";
import { CARDS_QUERY_SEGMENTS, readCardsPage } from "./cards-page.js";
import { runWorkbenchRead } from "./read-ops.js";
import { scopedCardState } from "./sql-state.js";

const project = FIXTURE_PROJECT as ProjectId;
let root: string;
let store: Store;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cards-read-query-test-"));
  await generateFixture({ out: join(root, "data"), profile: "small" });
  store = Store.open({ dbPath: join(root, "data", "cardigan.db") });
  let seq = 0;
  const append = (card: string, type: string) =>
    store.uow.run((tx) =>
      tx.events.append(project, {
        id: `c949-${++seq}` as never,
        card_id: card as never,
        seq: tx.ids.nextEventSequence(project, card as never),
        type,
        actor: { kind: "system", project_id: project },
        payload: { delivery_id: "D-1" },
        created_at: FIXTURE_NOW,
      } as Event),
    );
  // Edges of the SQL filter (`run_%` and `bell_%` are LIKE patterns) and a
  // type the decoded log never keeps.
  for (const type of [
    "run",
    "runs",
    "runtime_observed",
    "bell",
    "bellx",
    "rung",
    "cross_card_read",
    "comment_added",
  ])
    append("C-4", type);
  // Dependencies, so card pages read the completion evidence.
  store.uow.run((tx) => {
    for (const [id, before] of [
      ["C-9", "C-8"],
      ["C-12", "C-27"],
    ] as const) {
      const card = tx.cards.get(project, id as never);
      if (!card) throw new Error("missing fixture card");
      tx.cards.put(project, { ...card, depends_on_cards: [before as never] });
    }
  });
});
afterAll(async () => {
  store?.close();
  await rm(root, { recursive: true, force: true });
});

/** The scan-per-card selectors before C-949 (same rows, same order). */
function referenceSelectors(tx: ReadRepositories, of: ProjectId) {
  const items = tx.work_items.list(of);
  const deliveries = tx.deliveries.list(of);
  const reviews = tx.reviews.list(of);
  const decisions = tx.decisions.list(of);
  const actions = tx.human_actions.list(of);
  const templates = tx.card_templates.list(of);
  return tx.cards
    .list(of)
    .filter((c) => !["done", "cancelled"].includes(c.status))
    .map((card) => {
      const work_items = items.filter((w) => w.card_id === card.id);
      const ids = new Set(work_items.map((w) => w.id));
      const ownDeliveries = deliveries.filter((d) => ids.has(d.work_item_id));
      const completion = ownDeliveries
        .filter(
          (d) => d.kind === "card_completion" && d.status !== "superseded",
        )
        .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
      const status = deriveCardStatus(card.status, work_items, completion);
      const template = cardTemplate(card, templates);
      const input = {
        card,
        status,
        work_items,
        deliveries: ownDeliveries,
        reviews: reviews.filter((r) => ids.has(r.work_item_id)),
        decisions: decisions.filter(
          (q) => q.card_id === card.id || q.affected_cards.includes(card.id),
        ),
        human_actions: actions.filter(
          (h) =>
            h.card_id === card.id ||
            h.blocked_work_items.some((id) => ids.has(id)),
        ),
        ...(template ? { template } : {}),
      };
      return { input, owners: deriveNextOwners(input) };
    })
    .map(({ input, owners }) => {
      const waiting = deriveWaitingOn(input);
      return {
        id: input.card.id,
        status: input.status,
        held: Number(Boolean(input.card.hold)),
        needs_me: Number(
          !input.card.hold && owners.some((o) => o.kind === "human"),
        ),
        agent: Number(
          !input.card.hold &&
            owners.some((o) => o.kind === "role" || o.kind === "assignment"),
        ),
        human: Number(
          owners.some((o) => o.kind === "human") || waiting.some(waitsOnOwner),
        ),
        blocked: Number(
          waiting.some((w) => ["blocked", "review"].includes(w.kind)),
        ),
      };
    });
}

test("C-949 card selectors bucket by card with the per-card scan's answers", () => {
  store.uow.read((tx) => {
    const selectors = cardSelectors(tx, project);
    expect(selectors.length).toBeGreaterThan(10);
    // C-988: `needs_member` (cards a member may act on) is a subset.
    expect(
      selectors.map(({ needs_member, ...rest }) => {
        expect(needs_member).toBeLessThanOrEqual(rest.needs_me);
        return rest;
      }),
    ).toEqual(referenceSelectors(tx, project));
  });
});

test("C-949 page events from the decoded log equal the SQL rows except read-audit rows", () => {
  const ids = store.database
    .prepare("SELECT id FROM cards WHERE project_id = ?")
    .all(project)
    .map((r) => String(r.id));
  const ofIds = (events: readonly Event[]) => events.map((e) => e.id);
  store.uow.read((tx) => {
    const sql = scopedCardState(store, tx, project, ids);
    const log = scopedCardState(store, tx, project, ids, {
      cardEventsFromLog: true,
    });
    expect(ofIds(log.events)).toEqual(
      ofIds(sql.events.filter((e) => e.type !== "cross_card_read")),
    );
    expect({ ...log, events: [] }).toEqual({ ...sql, events: [] });
    const types = new Set(
      sql.events.filter((e) => e.card_id === "C-4").map((e) => e.type),
    );
    for (const kept of ["run", "bell"]) expect(types).toContain(kept);
    for (const dropped of [
      "runs",
      "rung",
      "runtime_observed",
      "bellx",
      "comment_added",
    ])
      expect(types).not.toContain(dropped);
  });
});

test("C-949 a board's lanes are the per-lane list pages, for every sort", () => {
  for (const sort of ["updated", "id", "priority"])
    for (const extra of ["", "&q=合成", "&status=todo,done,story"]) {
      const board = readCardsPage(
        store,
        project,
        new URL(`http://fixture/cards?mode=board&limit=3&sort=${sort}${extra}`),
      );
      const lanes = Object.keys(board.lanes);
      expect(lanes.length).toBeGreaterThan(0);
      for (const lane of lanes) {
        const list = readCardsPage(
          store,
          project,
          new URL(
            `http://fixture/cards?limit=3&sort=${sort}${extra.replace(/&status=[^&]*/, "")}&status=${lane}`,
          ),
        );
        const onBoard = board.cards.filter((c) =>
          list.cards.some((l) => l.id === c.id),
        );
        expect(onBoard.map((c) => c.id)).toEqual(list.cards.map((c) => c.id));
        expect(board.lanes[lane]?.total).toBe(list.total_filtered);
        expect(board.lanes[lane]?.next_cursor !== null).toBe(
          (list.total_filtered ?? 0) > 3,
        );
      }
      expect(board.cards).toHaveLength(
        lanes.reduce(
          (n, lane) => n + Math.min(3, board.lanes[lane]?.total ?? 0),
          0,
        ),
      );
    }
});

test("C-949 dependency evidence from command state is the SQL evidence", () => {
  const types = [
    "card_merged",
    "card_marked_done",
    "review_submitted",
    "completion_reviewed",
    "delivery_submitted",
    "review_reused",
  ];
  store.uow.read((tx) => {
    const fromState = readCardDependencies(store, tx, project, undefined, true);
    const fromSql = readCardDependencies(store, tx, project);
    if (!fromState || !fromSql) throw new Error("expected dependencies");
    const ids = (events: readonly Event[]) => events.map((e) => e.id).sort();
    const sql = readCardDependencyEvents(store.database, project);
    expect(sql.length).toBeGreaterThan(0);
    expect(ids(eventsOfTypes(fromState.events, types))).toEqual(ids(sql));
    expect(ids(eventsOfTypes(fromSql.events, types))).toEqual(ids(sql));
  });
  // The page's dependency view is the one the SQL evidence gives.
  const page = readCardsPage(
    store,
    project,
    new URL("http://fixture/cards?ids=C-9,C-12,C-8,C-27"),
  );
  const expected = store.uow.read((tx) => {
    const state = readCardDependencies(store, tx, project);
    if (!state) throw new Error("expected dependencies");
    return page.cards.map((c) => {
      const card = tx.cards.get(project, c.id as never);
      if (!card) throw new Error("missing card");
      return cardDependencyView(state, card);
    });
  });
  expect(page.cards).toHaveLength(4);
  expect(page.cards.map((c) => c.dependency)).toEqual(expected);
});

test("C-949 a card page reports where its read_query went", async () => {
  const result = await runWorkbenchRead(store, {
    kind: "cards",
    project,
    url: "http://fixture/cards?view=summary&mode=board&limit=10&sort=updated",
    version: false,
    cache: { ttlMs: 0 },
  });
  for (const stage of [
    ...CARDS_QUERY_SEGMENTS,
    "read_query_version",
    "read_query_serialize",
  ])
    expect(result.timings[stage]).toEqual(expect.any(Number));
  const segments = Object.entries(result.timings)
    .filter(([key]) => key.startsWith("read_query_"))
    .reduce((sum, [, ms]) => sum + ms, 0);
  // Segments are wall time and may include command state loaded inside them.
  expect(segments).toBeLessThanOrEqual(
    (result.timings.read_query ?? 0) + (result.timings.read_state ?? 0) + 1,
  );
});
