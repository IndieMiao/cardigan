import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Actor,
  type CardId,
  type CommandEffect,
  type CommandPorts,
  type CommandState,
  type Delivery,
  deriveCardStatus,
  type Event,
  type ProjectId,
  postComment,
  type Result,
  requestDecision,
  type WorkItem,
} from "@cardigan/domain";
import { loadCommandState, persistEffect, unwrap } from "@cardigan/mcp-server";
import { newUlid, Store } from "@cardigan/store";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  FIXTURE_NOW,
  FIXTURE_PROJECT,
  generateFixture,
} from "../../test-support/synthetic-fixture.mjs";
import { cardSectionPayload } from "./card-sections.js";
import { relatedCardViews } from "./read.js";
import { scopeCardIds } from "./sql-state.js";
import { readPagedCard } from "./timeline-state.js";

// C-1005: a card detail reads its scope the board's way (cached collections,
// one round, the decoded log) and only the suggestions it shows. Every tab,
// filter and anchor must answer exactly what the SQL-only read answered.

const project = FIXTURE_PROJECT as ProjectId;
const HEAVY = "C-40";
let root: string;
let dbPath: string;
let closedCard: string;
const human: Actor = {
  kind: "human",
  project_id: project,
  member_id: "M-1" as never,
  project_role: "owner",
  via: "cli",
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "card-detail-scope-"));
  await generateFixture({ out: join(root, "data"), profile: "small" });
  dbPath = join(root, "data", "cardigan.db");
  const store = Store.open({ dbPath });
  try {
    store.uow.run((tx) => {
      // A chain of decisions back through history, as on a long-running
      // project: the heavy card's scope pulls most of the project in.
      const decisions = tx.decisions.list(project);
      for (let n = 9; n <= 40; n++) {
        const q = decisions.find((d) => d.card_id === `C-${n}`);
        const card = tx.cards.get(project, `C-${n}` as CardId);
        if (!card) throw new Error("fixture cards moved");
        if (q)
          tx.decisions.put(project, {
            ...q,
            affected_cards: [...q.affected_cards, `C-${n - 1}` as CardId],
          });
        else
          tx.cards.put(project, {
            ...card,
            related_cards: [...card.related_cards, `C-${n - 1}` as CardId],
          });
      }
      const closed = tx.cards
        .list(project)
        .find((c) => c.status === "done" && Number(c.id.slice(2)) < 38 && c.id);
      if (!closed) throw new Error("fixture has no closed card");
      closedCard = closed.id;
      const heavy = tx.cards.get(project, HEAVY as CardId);
      if (!heavy) throw new Error("fixture cards moved");
      tx.cards.put(project, {
        ...heavy,
        // The sensitive card, a closed one and the previous one.
        related_cards: [
          ...new Set([
            ...heavy.related_cards,
            "C-14",
            closed.id,
            "C-39",
          ] as CardId[]),
        ],
        depends_on_cards: ["C-39" as CardId],
        goal: `${heavy.goal}\n见 ${closed.id}、C-14、Q-1、D-1、attachment-1 和 C-2#1。`,
      });
    });
    let at = FIXTURE_NOW;
    const tick = () => {
      at = new Date(Date.parse(at) + 1000).toISOString();
    };
    const command = <T>(
      reduce: (s: CommandState, p: CommandPorts) => Result<CommandEffect<T>>,
    ) =>
      store.uow.run((tx) => {
        tick();
        const effect = unwrap(
          reduce(loadCommandState(tx, project), {
            clock: { now: () => at },
            ids: tx.ids,
          }),
        );
        persistEffect(tx, project, effect);
        return effect.data;
      });
    const decide = (card: string, affected: string[]) =>
      command((s, p) =>
        requestDecision(
          s,
          human,
          {
            card_id: card as CardId,
            affected_cards: affected as CardId[],
            affected_work_items: [],
            kind: "choose",
            category: "general",
            question: `核对 ${card} 的新证据`,
            context: "合成数据",
            decider: "human",
            blocking: false,
            options: [{ key: "yes", description: "继续", impact: "继续" }],
            recommended: "yes",
            suggestion: { option: "yes", rationale: "已核对原证据" },
            plain_summary: { changed: "合成", impact: "合成", risk: "无" },
          },
          p,
        ),
      );
    // Shown on the heavy card, and one only on other scope cards.
    decide(HEAVY, [HEAVY, closedCard, "C-14"]);
    decide("C-30", ["C-30", "C-14", "C-20"]);
    const comment = (card: string, body: string) =>
      command((s, p) =>
        postComment(s, human, { card_id: card as CardId, body }, p),
      );
    for (const card of [HEAVY, closedCard, "C-14", "C-20", "C-30"])
      comment(card, `${card} 的新证据，见 C-2、D-2 和 attachment-2`);
    for (let i = 0; i < 25; i++) comment(HEAVY, `第 ${i} 条，见 C-${i + 1}`);
    // Read audit rows (never kept in the decoded log) on scope cards.
    store.uow.run((tx) => {
      for (const card of [HEAVY, closedCard]) {
        tick();
        tx.events.append(project, {
          id: newUlid(Date.parse(at), new Uint8Array(10).fill(card.length)),
          card_id: card as CardId,
          seq: tx.ids.nextEventSequence(project, card as CardId),
          type: "cross_card_read",
          actor: { kind: "system", project_id: project },
          payload: { attachment_id: "attachment-1" },
          created_at: at,
        } as Event);
      }
    });
  } finally {
    store.close();
  }
}, 60_000);
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const queries = (first: { timeline_next_cursor?: string | null }) => [
  ["", null],
  ["limit=20&section=overview", "overview"],
  ["limit=20&section=timeline", "timeline"],
  ["section=work", "work"],
  ["section=records", "records"],
  ["section=attachments", "attachments"],
  ["limit=5&type=comment", null],
  ["limit=5&type=system", null],
  ["limit=5&author=human", null],
  ["limit=5&author=agent", null],
  ...(first.timeline_next_cursor
    ? [
        [
          `limit=5&before=${encodeURIComponent(first.timeline_next_cursor)}`,
          null,
        ] as const,
      ]
    : []),
];

test.each(["full", "slim"] as const)(
  "C-1005 every tab of a detail is the SQL-only read's (%s history)",
  (commandState) => {
    const store = Store.open({ dbPath, commandState });
    try {
      const scope = store.uow.read((tx) => scopeCardIds(tx, project, [HEAVY]));
      // The heavy card's scope spans most of the project.
      expect(scope.length).toBeGreaterThan(25);
      const read = (card: string, query: string, before: boolean) =>
        readPagedCard(
          store,
          project,
          card as CardId,
          new URL(`http://fixture/?${query}`),
          {
            now: FIXTURE_NOW,
            ...(before ? { scope: {}, allSuggestions: true } : {}),
          },
        );
      let compared = 0;
      for (const card of [HEAVY, closedCard, "C-14", "C-2", "C-30"]) {
        const first = read(card, "limit=5", false);
        if (!first) throw new Error(`missing ${card}`);
        const entries = first.timeline;
        const anchors = [
          ...entries.slice(0, 3).map((e) => `entry-${e.id}`),
          ...entries.flatMap((e) =>
            e.delivery_id ? [`delivery-${e.delivery_id}`] : [],
          ),
          ...entries.flatMap((e) =>
            e.decision_id ? [`decision-${e.decision_id}`] : [],
          ),
          ...first.reviews.slice(0, 2).map((r) => `review-${r.id}`),
        ];
        for (const [query, section] of [
          ...queries(first),
          ...anchors.map((at) => [`limit=2&at=${at}`, null] as const),
        ]) {
          const now = read(card, query, false);
          const then = read(card, query, true);
          if (!now || !then) throw new Error(`missing ${card} ${query}`);
          expect(cardSectionPayload(now, section), `${card} ${query}`).toEqual(
            cardSectionPayload(then, section),
          );
          compared++;
        }
      }
      expect(compared).toBeGreaterThan(60);
      // The fixture exercises what the narrowing must keep: the shown
      // suggestion's progress across cards, the sensitive card's summary and
      // the related cards' derived status.
      const heavy = read(HEAVY, "", false);
      const shown = heavy?.decisions.find((d) => d.suggestion?.progress);
      expect(shown?.suggestion?.progress?.count).toBeGreaterThan(2);
      expect(JSON.stringify(shown?.suggestion?.progress)).toContain(
        "敏感卡片有新进展",
      );
      expect(heavy?.relations.cards.map((r) => r.id)).toEqual(
        expect.arrayContaining(["C-14", closedCard]),
      );
      expect(heavy?.card.dependency?.graph?.nodes.length).toBeGreaterThan(1);
    } finally {
      store.close();
    }
  },
  60_000,
);

test("C-1005 related card rows are the nested lookups' rows", () => {
  const item = (id: string, card: string, status = "todo") =>
    ({ id, card_id: card, status, kind: "produce" }) as unknown as WorkItem;
  const delivery = (id: string, work: string, kind = "card_completion") =>
    ({
      id,
      work_item_id: work,
      kind,
      status: "accepted",
    }) as unknown as Delivery;
  const card = (id: string, status = "in_progress") =>
    ({ id, title: `title ${id}`, status }) as never;
  const state = {
    cards: [
      card("C-1"),
      card("C-2", "awaiting_merge"),
      card("C-3"),
      card("C-1"),
    ],
    work_items: [
      item("W-1", "C-1", "accepted"),
      item("W-2", "C-2", "accepted"),
      item("W-3", "C-2", "passed"),
      // The same work item id on two cards (never stored, still answered).
      item("W-4", "C-3"),
      item("W-4", "C-1"),
    ],
    deliveries: [
      delivery("D-1", "W-2", "code"),
      delivery("D-2", "W-3"),
      delivery("D-3", "W-2"),
      delivery("D-4", "W-4"),
      delivery("D-5", "W-9"),
    ],
  };
  // The previous implementation, verbatim.
  const nested = (related: readonly string[]) =>
    state.cards
      .filter((other) => related.includes(other.id))
      .map((other) => ({
        id: other.id,
        title: other.title,
        status: deriveCardStatus(
          other.status,
          state.work_items.filter((i) => i.card_id === other.id),
          state.deliveries.find(
            (d) =>
              d.kind === "card_completion" &&
              state.work_items.some(
                (i) => i.card_id === other.id && i.id === d.work_item_id,
              ),
          ),
        ),
      }));
  for (const related of [
    [],
    ["C-1"],
    ["C-2", "C-3"],
    ["C-3", "C-1", "C-2", "C-9"],
  ])
    expect(relatedCardViews(state, related as CardId[])).toEqual(
      nested(related),
    );
});
