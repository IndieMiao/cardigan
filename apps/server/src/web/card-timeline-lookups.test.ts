import { gzipSync } from "node:zlib";
import type { CardId, ProjectId, TimelineEntry } from "@cardigan/domain";
import { Store } from "@cardigan/store";
import { afterAll, beforeAll, expect, test } from "vitest";
import { HttpRejection } from "./http.js";
import { runWorkbenchRead } from "./read-ops.js";

// C-1007: a long card's timeline panel reads only what its loaded entries
// show, and its overview only the decisions one can still act on. The card
// below has C-298's shape (C-998 report): 1,288 timeline entries, 36
// deliveries, 70 reviews, 36 decisions and 610 attachments.

const project = "p-lookups" as ProjectId;
const CARD = "C-1" as CardId;
const OTHER = "C-2" as CardId;
const NOW = "2026-12-01T00:00:00.000Z";
const ENTRIES = 1288;
const DELIVERIES = 36;
const REVIEWS = 70;
const DECISIONS = 36;
const ATTACHMENTS = 610;
const long = (label: string, bytes: number) =>
  `${label} ${"证据与说明，".repeat(Math.ceil(bytes / 18))}`.slice(0, bytes);

let store: Store;
/** Entry kinds by entry number, as written. */
const written = new Map<
  string,
  {
    delivery?: string;
    review?: string;
    decision?: string;
    attachments: string[];
  }
>();

beforeAll(() => {
  store = Store.open({ dbPath: ":memory:" });
  store.createProject({ id: project, name: "Long card" });
  store.uow.run((tx) => {
    const card = (id: CardId) => ({
      id,
      project_id: project,
      title: `Card ${id}`,
      goal: "A long-running card",
      acceptance_criteria: ["tests pass"],
      source: { kind: "quote" as const, text: "fixture" },
      out_of_scope: [],
      related_cards: [],
      repo: "example/repo",
      base_branch: "main",
      priority: 1,
      status: "in_progress" as const,
      template: "dev",
      created_by: "human" as const,
      created_at: NOW,
    });
    tx.cards.put(project, card(CARD));
    tx.cards.put(project, card(OTHER));
    for (const [id, kind] of [
      ["W-1", "produce"],
      ["W-2", "verify"],
      ["W-3", "verify"],
    ] as const)
      tx.work_items.put(project, {
        id,
        card_id: CARD,
        title: `Work ${id}`,
        kind,
        role_id: kind === "produce" ? "coder" : "reviewer",
        required: true,
        depends_on: [],
        completion_criteria: [],
        status: "in_progress",
        ...(kind === "verify" ? { target_work_item_id: "W-1" } : {}),
      } as never);
    for (let n = 1; n <= DELIVERIES; n++)
      tx.deliveries.put(project, {
        id: `V-${n}`,
        work_item_id: "W-1",
        run_id: `R-${n}`,
        kind: "code",
        summary: long(`delivery ${n}`, 300),
        subject: { kind: "git_head", value: `${n}`.padStart(40, "a") },
        requested_verifiers: ["W-2"],
        test_results: [{ command: "pnpm test", result: long("ok", 2400) }],
        known_gaps: [],
        status: n === DELIVERIES ? "submitted" : "superseded",
      } as never);
    for (let n = 1; n <= REVIEWS; n++)
      tx.reviews.put(project, {
        id: `RV-${n}`,
        delivery_id: `V-${Math.ceil(n / 2)}`,
        work_item_id: n % 2 ? "W-2" : "W-3",
        run_id: `R-review-${n}`,
        target_sha: `${Math.ceil(n / 2)}`.padStart(40, "a"),
        kind: "code",
        issues: [
          {
            severity: "major",
            must_fix: true,
            description: long(`issue ${n}`, 9000),
          },
        ],
        verdict: "changes_requested",
        blocking: true,
        recheck_required: true,
      } as never);
    for (let n = 1; n <= DECISIONS; n++)
      tx.decisions.put(project, {
        id: `Q-${n}`,
        key: `Q-${n}`,
        card_id: CARD,
        raised_by: "assignment:A-1",
        category: "general",
        question: `请你确认：第 ${n} 个问题`,
        context: long(`context ${n}`, 11000),
        options: [
          { key: "a", description: "Option A", impact: "A" },
          { key: "b", description: "Option B", impact: "B" },
        ],
        recommended: "a",
        affected_cards: n === 7 ? [OTHER] : [],
        affected_work_items: [],
        blocking: false,
        decider: "human",
        doc_refs: [],
        kind: "choose",
        // The newest is still open; the rest are history.
        status: n === DECISIONS ? "open" : "resolved",
      } as never);
    let seq = 0;
    let delivery = 0;
    let review = 0;
    let decision = 0;
    let attachment = 0;
    for (let n = 1; n <= ENTRIES; n++) {
      const id = `${CARD}#${n}` as TimelineEntry["id"];
      seq += 1;
      const facts: {
        delivery?: string;
        review?: string;
        decision?: string;
        attachments: string[];
      } = { attachments: [] };
      // Every 36th entry a delivery, every 18th a review, every 36th (offset)
      // a decision; the newest page holds one of each.
      const kind =
        n === ENTRIES - 2 ||
        (n % 36 === 0 && delivery < DELIVERIES - 1 && n < ENTRIES - 20)
          ? "delivery"
          : n === ENTRIES - 5 ||
              (n % 18 === 9 && review < REVIEWS - 1 && n < ENTRIES - 20)
            ? "review"
            : n === ENTRIES - 8 ||
                (n % 36 === 20 && decision < DECISIONS - 1 && n < ENTRIES - 20)
              ? "decision_request"
              : "comment";
      const extra: Record<string, unknown> = {};
      let payload: Record<string, unknown> = {};
      if (kind === "delivery") {
        delivery += 1;
        facts.delivery = `V-${delivery}`;
        Object.assign(extra, {
          delivery_id: facts.delivery,
          work_item_id: "W-1",
        });
        payload = { delivery_id: facts.delivery };
      } else if (kind === "review") {
        review += 1;
        facts.review = `RV-${review}`;
        Object.assign(extra, {
          delivery_id: `V-${Math.ceil(review / 2)}`,
          work_item_id: review % 2 ? "W-2" : "W-3",
          run_id: `R-review-${review}`,
        });
        payload = { review_id: facts.review };
      } else if (kind === "decision_request") {
        decision += 1;
        facts.decision = `Q-${decision}`;
        Object.assign(extra, { decision_id: facts.decision });
        payload = { decision_id: facts.decision };
      }
      tx.events.append(project, {
        id: `evt-${n}` as never,
        card_id: CARD,
        seq,
        type:
          kind === "delivery"
            ? "delivery_submitted"
            : kind === "review"
              ? "review_submitted"
              : kind === "decision_request"
                ? "decision_requested"
                : "comment_added",
        actor: { kind: "system", project_id: project },
        payload,
        created_at: NOW,
      } as never);
      // About one file per two entries, attached to the entry; a delivery's
      // file is attached to the delivery.
      const files = n % 2 === 0 && attachment < ATTACHMENTS ? 1 : 0;
      for (let f = 0; f < files; f++) {
        attachment += 1;
        const aid = `attachment-${attachment}`;
        facts.attachments.push(aid);
        tx.attachments.put(project, {
          id: aid,
          sha256: `${attachment}`.padStart(64, "0"),
          mime: "image/png",
          size: 1000 + attachment,
          card_id: CARD,
          uploaded_by: "assignment:A-1",
          original_filename: `screenshot-${attachment}.png`,
          storage_path: `attachments/${attachment}`,
          attach_to: facts.delivery
            ? { kind: "delivery", id: facts.delivery }
            : { kind: "timeline_entry", id },
          kind: "evidence",
        } as never);
      }
      written.set(id, facts);
      tx.timeline.put(project, {
        id,
        short_id: id,
        card_id: CARD,
        event_seq: seq,
        type: kind,
        author: "assignment:A-1",
        refs: [],
        retracted: false,
        // The newest comment names an old file by number.
        body:
          n === ENTRIES - 1
            ? "见 attachment-3 和 attachment-999999"
            : long(`entry ${n}`, 600),
        mentions: [],
        created_at: NOW,
        ...extra,
      } as never);
    }
    // Another card's entry and file must not answer for this card.
    tx.events.append(project, {
      id: "evt-other" as never,
      card_id: OTHER,
      seq: 1,
      type: "comment_added",
      actor: { kind: "system", project_id: project },
      payload: {},
      created_at: NOW,
    } as never);
    tx.timeline.put(project, {
      id: `${OTHER}#1`,
      short_id: `${OTHER}#1`,
      card_id: OTHER,
      event_seq: 1,
      type: "comment",
      author: "human",
      refs: [],
      retracted: false,
      body: "other card",
      mentions: [],
      created_at: NOW,
    } as never);
  });
});

afterAll(() => store?.close());

let stamp = 0;
async function read(query: string) {
  const result = await runWorkbenchRead(store, {
    kind: "card",
    project,
    card: CARD,
    // A fresh query per read: the answer cache keeps one answer per URL.
    url: `http://fixture/cards/${CARD}${query}&_=${stamp++}`,
    mergeGateStatus: "disabled",
    now: NOW,
  });
  const body = String(result.body);
  return { body, json: JSON.parse(body) };
}
const size = (value: unknown) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return {
    bytes: Buffer.byteLength(text),
    gzip: gzipSync(text).length,
  };
};
type Json = Record<string, never>;
const ids = (items: readonly { id: string }[]) => items.map((i) => i.id).sort();

test("C-1007: the timeline panel reads only its page's records, well under 200 KB", async () => {
  const head = await read("?limit=20&section=overview");
  const page: { id: string }[] = head.json.timeline;
  expect(page).toHaveLength(20);
  const legacy = await read("?section=timeline");
  const scoped = await read(
    `?section=timeline&entries=${page.map((e) => encodeURIComponent(e.id)).join(",")}`,
  );
  // What the panel transferred before C-1007 (it carried no decisions).
  const { decisions: _added, ...before } = legacy.json;
  const measured = {
    before: size(before),
    legacy_with_decisions: size(legacy.body),
    after: size(scoped.body),
  };
  console.info("C-1007 timeline panel bytes", JSON.stringify(measured));
  expect(legacy.json.attachments).toHaveLength(ATTACHMENTS);
  expect(legacy.json.reviews).toHaveLength(REVIEWS);
  expect(legacy.json.decisions).toHaveLength(DECISIONS);
  expect(measured.before.bytes).toBeGreaterThan(1_000_000);
  expect(measured.after.bytes).toBeLessThan(200_000);

  // Exactly what the page's entries show, nothing else.
  const expected = {
    deliveries: new Set<string>(),
    reviews: new Set<string>(),
  };
  const decisions = new Set<string>();
  const attachments = new Set<string>(["attachment-3"]);
  for (const entry of page) {
    const facts = written.get(entry.id);
    if (!facts) throw new Error(`unknown entry ${entry.id}`);
    if (facts.delivery) expected.deliveries.add(facts.delivery);
    if (facts.review) expected.reviews.add(facts.review);
    if (facts.decision) decisions.add(facts.decision);
    for (const a of facts.attachments) attachments.add(a);
  }
  const reviews = legacy.json.reviews.filter((r: { id: string }) =>
    expected.reviews.has(r.id),
  );
  for (const r of reviews) expected.deliveries.add(r.delivery_id);
  expect(expected.deliveries.size).toBeGreaterThan(0);
  expect(expected.reviews.size).toBeGreaterThan(0);
  expect(decisions.size).toBeGreaterThan(0);
  expect(scoped.json.lookup_entries.sort()).toEqual(
    page.map((e) => e.id).sort(),
  );
  expect(ids(scoped.json.deliveries)).toEqual([...expected.deliveries].sort());
  expect(ids(scoped.json.reviews)).toEqual([...expected.reviews].sort());
  expect(ids(scoped.json.decisions)).toEqual([...decisions].sort());
  expect(ids(scoped.json.attachments)).toEqual([...attachments].sort());
  expect(ids(scoped.json.work_items)).toEqual(
    [
      ...new Set([
        ...scoped.json.deliveries.map((d: Json) => d.work_item_id),
        ...scoped.json.reviews.map((r: Json) => r.work_item_id),
      ]),
    ].sort(),
  );
  // The same views as the whole set, not slimmer copies.
  const byId = (list: { id: string }[]) => new Map(list.map((x) => [x.id, x]));
  for (const key of [
    "work_items",
    "deliveries",
    "reviews",
    "decisions",
    "attachments",
  ] as const) {
    const all = byId(legacy.json[key]);
    for (const item of scoped.json[key]) expect(item).toEqual(all.get(item.id));
  }
});

test("C-1007: older pages read their own records; another card's entries and bad lists are refused or ignored", async () => {
  const head = await read("?limit=20&section=overview");
  const older = await read(
    `?limit=20&section=overview&before=${encodeURIComponent(head.json.timeline_next_cursor)}`,
  );
  const second: { id: string }[] = older.json.timeline;
  expect(second).toHaveLength(20);
  const scoped = await read(
    `?section=timeline&entries=${[...second.map((e) => e.id), `${OTHER}#1`, "C-1#999999"].map(encodeURIComponent).join(",")}`,
  );
  // Only this card's entries answer.
  expect(scoped.json.lookup_entries.sort()).toEqual(
    second.map((e) => e.id).sort(),
  );
  expect(scoped.json.timeline_next_cursor).toBeUndefined();
  for (const entry of second) {
    const facts = written.get(entry.id);
    if (facts?.review) expect(ids(scoped.json.reviews)).toContain(facts.review);
    for (const a of facts?.attachments ?? [])
      expect(ids(scoped.json.attachments)).toContain(a);
  }
  // Too many numbers in one read.
  const many = Array.from({ length: 101 }, (_, n) => `C-1%23${n + 1}`);
  await expect(
    read(`?section=timeline&entries=${many.join(",")}`),
  ).rejects.toThrow(HttpRejection);
  await expect(read("?section=timeline&entries=")).rejects.toThrow(
    HttpRejection,
  );
});

test("C-1007: the overview keeps actionable decisions whole and summarises the history; the full route keeps everything", async () => {
  const full = await read("?limit=20");
  const overview = await read("?limit=20&section=overview");
  expect(full.json.decisions).toHaveLength(DECISIONS);
  // The open decision is whole and answerable from the overview.
  expect(ids(overview.json.decisions)).toEqual([`Q-${DECISIONS}`]);
  expect(overview.json.decisions[0]).toEqual(
    full.json.decisions.find((q: Json) => q.id === `Q-${DECISIONS}`),
  );
  expect(overview.json.counts.open_decisions).toBe(1);
  // Every decision keeps its summary.
  expect(overview.json.relations.decisions).toEqual(
    full.json.relations.decisions,
  );
  expect(overview.json.relations.decisions).toHaveLength(DECISIONS);
  const before = size({ ...overview.json, decisions: full.json.decisions });
  const after = size(overview.body);
  console.info("C-1007 overview bytes", JSON.stringify({ before, after }));
  expect(after.bytes).toBeLessThan(before.bytes / 2);
});

test("C-1007: a decision the overview shows as a recent conclusion stays whole", async () => {
  store.uow.run((tx) => {
    const seq = ENTRIES + 1;
    tx.events.append(project, {
      id: "evt-resolved" as never,
      card_id: CARD,
      seq,
      type: "decision_resolved",
      actor: { kind: "system", project_id: project },
      payload: { decision_id: "Q-5", option: "a" },
      created_at: NOW,
    } as never);
    tx.timeline.put(project, {
      id: `${CARD}#${ENTRIES + 1}`,
      short_id: `${CARD}#${ENTRIES + 1}`,
      card_id: CARD,
      event_seq: seq,
      type: "decision_resolved",
      decision_id: "Q-5",
      author: "human",
      refs: [],
      retracted: false,
      body: "选 a",
      mentions: [],
      created_at: NOW,
    } as never);
  });
  const overview = await read("?limit=20&section=overview");
  expect(
    overview.json.recent_conclusions.map((e: Json) => e.decision_id),
  ).toContain("Q-5");
  expect(ids(overview.json.decisions)).toEqual(["Q-36", "Q-5"]);
});
