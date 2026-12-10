/**
 * C-960: a project's data shape as counts and distributions only, to compare
 * a synthetic fixture with production. Opens the database read-only and
 * prints one JSON object; no document body, title or id is printed.
 *
 *   node data-shape.mjs --db cardigan.db --project sensen-godot [--project cardigan]
 *
 * Besides table counts it follows what an unfiltered board page loads
 * (`scopedCardState`): the newest ten cards of every lane, then their
 * related, parent and source-decision cards, the cards their decisions,
 * human actions and work item dependencies point at, round by round, and
 * reports how many cards, work items, deliveries, reviews and card events
 * that scope holds. Only node:sqlite is needed (no build, no dependencies).
 */
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    db: { type: "string" },
    project: { type: "string", multiple: true },
    limit: { type: "string" },
  },
});
if (!values.db || !values.project?.length)
  throw new Error("Expected --db cardigan.db and at least one --project");
const db = new DatabaseSync(values.db, { readOnly: true });
const laneLimit = Number(values.limit ?? 10);

const one = (sql, ...args) => {
  const row = db.prepare(sql).get(...args) ?? {};
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, v === null ? 0 : Number(v)]),
  );
};
const quantiles = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  const at = (q) =>
    sorted.length
      ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]
      : 0;
  return {
    n: sorted.length,
    p50: at(0.5),
    p90: at(0.9),
    p99: at(0.99),
    max: sorted.at(-1) ?? 0,
  };
};
const KEPT = `type NOT IN ('comment_posted','comment_added') AND type NOT LIKE 'run_%' AND type NOT LIKE 'bell_%'`;
const json = (sql, ...args) =>
  db
    .prepare(sql)
    .all(...args)
    .map((r) => JSON.parse(String(r.doc)));
const inIds = (column) => `${column} IN (SELECT value FROM json_each(?))`;

/** The board's first page: newest `laneLimit` cards of every lane (stored status). */
function boardPage(project) {
  const lane = `CASE WHEN json_type(doc,'$.story')='object' AND json_extract(doc,'$.status') NOT IN ('done','cancelled') THEN 'story' ELSE json_extract(doc,'$.status') END`;
  const updated = `COALESCE((SELECT MAX(json_extract(e.doc,'$.created_at')) FROM events e WHERE e.project_id = c.project_id AND e.card_id = c.id), json_extract(c.doc,'$.created_at'))`;
  return db
    .prepare(
      `SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY lane ORDER BY u DESC, n DESC) AS r FROM (
        SELECT c.id AS id, ${lane} AS lane, ${updated} AS u, CAST(substr(c.id,3) AS INTEGER) AS n FROM cards c WHERE c.project_id = ?
      )) WHERE r <= ?`,
    )
    .all(project, laneLimit)
    .map((r) => String(r.id));
}

/** The same expansion rounds as `scopedCardState`, counted. */
function boardScope(project) {
  const page = boardPage(project);
  const decisions = json(
    "SELECT doc FROM decisions WHERE project_id = ?",
    project,
  );
  const actions = json(
    "SELECT doc FROM human_actions WHERE project_id = ?",
    project,
  );
  const rounds = [];
  let ids = page;
  for (;;) {
    let cards = json(
      `SELECT doc FROM cards WHERE project_id = ? AND ${inIds("id")}`,
      project,
      JSON.stringify(ids),
    );
    const sources = new Set(
      cards.flatMap((c) =>
        c.source?.kind === "decision" ? [c.source.decision_id] : [],
      ),
    );
    const related = [
      ...cards.flatMap((c) => [
        ...(c.related_cards ?? []),
        ...(c.parent_card_id ? [c.parent_card_id] : []),
      ]),
      ...decisions.flatMap((q) =>
        sources.has(q.id) && q.card_id ? [q.card_id] : [],
      ),
    ];
    const relatedOnly = new Set(related.filter((id) => !ids.includes(id)));
    cards = [
      ...new Map(
        [
          ...cards,
          ...json(
            `SELECT doc FROM cards WHERE project_id = ? AND ${inIds("id")}`,
            project,
            JSON.stringify(related),
          ),
        ].map((c) => [c.id, c]),
      ).values(),
    ];
    const cardSet = new Set(cards.map((c) => c.id));
    let items = json(
      `SELECT doc FROM work_items WHERE project_id = ? AND ${inIds("card_id")}`,
      project,
      JSON.stringify([...cardSet]),
    );
    const itemSet = new Set(items.map((w) => w.id));
    const qs = decisions.filter(
      (q) =>
        (q.card_id != null && cardSet.has(q.card_id)) ||
        (q.affected_cards ?? []).some((id) => cardSet.has(id)) ||
        (q.affected_work_items ?? []).some((id) => itemSet.has(id)),
    );
    const hs = actions.filter(
      (h) =>
        (h.card_id != null && cardSet.has(h.card_id)) ||
        (h.blocked_work_items ?? []).some((id) => itemSet.has(id)),
    );
    items = [
      ...new Map(
        [
          ...items,
          ...json(
            `SELECT doc FROM work_items WHERE project_id = ? AND ${inIds("id")}`,
            project,
            JSON.stringify([
              ...qs.flatMap((q) => q.affected_work_items ?? []),
              ...items.flatMap((w) => w.depends_on ?? []),
              ...hs.flatMap((h) => h.blocked_work_items ?? []),
            ]),
          ),
        ].map((w) => [w.id, w]),
      ).values(),
    ];
    const pulled = [
      ...qs.flatMap((q) => q.affected_cards ?? []),
      ...items.map((w) => w.card_id),
      ...[...qs, ...hs].flatMap((x) =>
        x.ready_when && x.ready_when.kind !== "manual"
          ? [x.ready_when.card_id]
          : [],
      ),
    ].filter((id) => !cardSet.has(id));
    const existing = pulled.length
      ? db
          .prepare(
            `SELECT id FROM cards WHERE project_id = ? AND ${inIds("id")}`,
          )
          .all(project, JSON.stringify(pulled))
          .map((r) => String(r.id))
      : [];
    const itemIds = JSON.stringify(items.map((w) => w.id));
    const cardIds = JSON.stringify([...cardSet]);
    rounds.push({
      requested: ids.length,
      cards: cardSet.size,
      cards_via_related: relatedOnly.size,
      closed_cards: cards.filter((c) =>
        ["done", "cancelled"].includes(c.status),
      ).length,
      work_items: items.length,
      decisions: qs.length,
      human_actions: hs.length,
      deliveries: one(
        `SELECT count(*) AS n FROM deliveries WHERE project_id = ? AND ${inIds("work_item_id")}`,
        project,
        itemIds,
      ).n,
      reviews: one(
        `SELECT count(*) AS n FROM reviews WHERE project_id = ? AND ${inIds("json_extract(doc,'$.work_item_id')")}`,
        project,
        itemIds,
      ).n,
      card_events_kept: one(
        `SELECT count(*) AS n, sum(length(doc)) AS bytes FROM events WHERE project_id = ? AND ${inIds("card_id")} AND ${KEPT}`,
        project,
        cardIds,
      ),
      pulls_more: existing.length,
    });
    if (!existing.length) break;
    ids = [...new Set([...cardSet, ...existing])];
  }
  return { page_cards: page.length, rounds };
}

function shape(project) {
  const cards = one(
    `SELECT count(*) AS cards,
      sum(json_extract(doc,'$.status') NOT IN ('done','cancelled')) AS open,
      sum(json_type(doc,'$.story')='object') AS story,
      sum(json_extract(doc,'$.parent_card_id') IS NOT NULL) AS children,
      sum(json_array_length(COALESCE(json_extract(doc,'$.related_cards'),'[]'))>0) AS with_related,
      sum(json_array_length(COALESCE(json_extract(doc,'$.related_cards'),'[]'))) AS related_links,
      sum(json_array_length(COALESCE(json_extract(doc,'$.depends_on_cards'),'[]'))>0) AS with_depends_on_cards,
      sum(json_extract(doc,'$.source.kind')='decision') AS from_decision,
      round(avg(length(doc))) AS doc_avg_bytes
    FROM cards WHERE project_id = ?`,
    project,
  );
  const statuses = Object.fromEntries(
    db
      .prepare(
        "SELECT json_extract(doc,'$.status') AS s, count(*) AS n FROM cards WHERE project_id = ? GROUP BY s ORDER BY s",
      )
      .all(project)
      .map((r) => [String(r.s), Number(r.n)]),
  );
  const relatedPerCard = quantiles(
    db
      .prepare(
        "SELECT json_array_length(COALESCE(json_extract(doc,'$.related_cards'),'[]')) AS n FROM cards WHERE project_id = ?",
      )
      .all(project)
      .map((r) => Number(r.n)),
  );
  const childrenPerStory = quantiles(
    db
      .prepare(
        "SELECT count(*) AS n FROM cards WHERE project_id = ? AND json_extract(doc,'$.parent_card_id') IS NOT NULL GROUP BY json_extract(doc,'$.parent_card_id')",
      )
      .all(project)
      .map((r) => Number(r.n)),
  );
  const items = one(
    `SELECT count(*) AS work_items,
      sum(json_array_length(COALESCE(json_extract(doc,'$.depends_on'),'[]'))>0) AS with_depends_on
    FROM work_items WHERE project_id = ?`,
    project,
  );
  const itemsPerCard = quantiles(
    db
      .prepare(
        "SELECT count(*) AS n FROM work_items WHERE project_id = ? GROUP BY card_id",
      )
      .all(project)
      .map((r) => Number(r.n)),
  );
  const deliveriesPerCard = quantiles(
    db
      .prepare(
        "SELECT count(*) AS n FROM deliveries d JOIN work_items w ON w.project_id = d.project_id AND w.id = d.work_item_id WHERE d.project_id = ? GROUP BY w.card_id",
      )
      .all(project)
      .map((r) => Number(r.n)),
  );
  const decisions = one(
    `SELECT count(*) AS decisions,
      sum(json_array_length(COALESCE(json_extract(doc,'$.affected_cards'),'[]'))) AS affected_cards,
      max(json_array_length(COALESCE(json_extract(doc,'$.affected_cards'),'[]'))) AS affected_cards_max,
      sum(json_array_length(COALESCE(json_extract(doc,'$.affected_work_items'),'[]'))) AS affected_work_items,
      sum(json_extract(doc,'$.card_id') IS NULL) AS project_wide
    FROM decisions WHERE project_id = ?`,
    project,
  );
  const actions = one(
    `SELECT count(*) AS human_actions,
      sum(json_extract(doc,'$.ready_when.card_id') IS NOT NULL) AS ready_when_card,
      sum(json_array_length(COALESCE(json_extract(doc,'$.blocked_work_items'),'[]'))) AS blocked_work_items
    FROM human_actions WHERE project_id = ?`,
    project,
  );
  const events = one(
    `SELECT count(*) AS events, sum(card_id IS NULL) AS project_events,
      sum(${KEPT}) AS kept_types, round(avg(length(doc))) AS doc_avg_bytes
    FROM events WHERE project_id = ?`,
    project,
  );
  const eventsPerCard = quantiles(
    db
      .prepare(
        `SELECT sum(${KEPT}) AS n FROM events WHERE project_id = ? AND card_id IS NOT NULL GROUP BY card_id`,
      )
      .all(project)
      .map((r) => Number(r.n)),
  );
  const eventTypes = db
    .prepare(
      "SELECT type, count(*) AS n, round(avg(length(doc))) AS avg_bytes FROM events WHERE project_id = ? GROUP BY type ORDER BY n DESC LIMIT 15",
    )
    .all(project)
    .map((r) => ({
      type: String(r.type),
      n: Number(r.n),
      avg_bytes: Number(r.avg_bytes),
    }));
  const count = (table) =>
    one(`SELECT count(*) AS n FROM ${table} WHERE project_id = ?`, project).n;
  return {
    project,
    cards: { ...cards, statuses },
    related_per_card: relatedPerCard,
    children_per_story: childrenPerStory,
    work_items: { ...items, per_card: itemsPerCard },
    deliveries: { n: count("deliveries"), per_card: deliveriesPerCard },
    reviews: count("reviews"),
    decisions,
    human_actions: actions,
    events: { ...events, kept_per_card: eventsPerCard, top_types: eventTypes },
    timeline: count("timeline"),
    attachments: count("attachments"),
    runs: count("runs"),
    assignments: count("assignments"),
    board_scope: boardScope(project),
  };
}

console.log(
  JSON.stringify({
    projects: one("SELECT count(*) AS n FROM projects").n,
    shapes: values.project.map(shape),
  }),
);
db.close();
