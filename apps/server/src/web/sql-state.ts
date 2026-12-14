import type { SQLInputValue } from "node:sqlite";
import {
  attachmentRefMatches,
  type CommandState,
  type Decision,
  type Event,
  extractReferences,
  type ProjectId,
  type Run,
  type WorkItem,
} from "@cardigan/domain";
import {
  type EventStreams,
  NON_RESIDENT_EVENT_TYPES,
  type ReadRepositories,
  type Store,
  storedEntity,
} from "@cardigan/store";
import { piecewiseEvents } from "./piecewise-event-index.js";

type Collection =
  | "cards"
  | "work_items"
  | "assignments"
  | "runs"
  | "deliveries"
  | "reviews"
  | "decisions"
  | "human_actions"
  | "attachments"
  | "timeline"
  | "events"
  | "cursors";

/** Only trusted query fragments enter here; all request values are bound parameters. */
export function readDocs<K extends Collection>(
  store: Store,
  project: ProjectId,
  table: K,
  where: string,
  args: readonly SQLInputValue[] = [],
): CommandState[K] {
  return store.database
    .prepare(`SELECT doc FROM ${table} WHERE project_id = ? AND (${where})`)
    .all(project, ...args)
    .map((row) => JSON.parse(String(row.doc))) as CommandState[K];
}

export function emptyState(
  tx: ReadRepositories,
  project_id: ProjectId,
): CommandState {
  return {
    project_id,
    project_preferences: tx.project_preferences.list(project_id),
    card_templates: tx.card_templates.list(project_id),
    employees: tx.employees.list(),
    members: tx.members.list(),
    legacy_human_member_id: tx.members.legacyHuman?.() ?? null,
    cards: [],
    work_items: [],
    assignments: [],
    runs: [],
    deliveries: [],
    reviews: [],
    decisions: [],
    human_actions: [],
    attachments: [],
    timeline: [],
    events: [],
    cursors: [],
    roles: [],
  };
}

export const inIds = (column: string) =>
  `${column} IN (SELECT value FROM json_each(?))`;

/**
 * C-303: load only evidence after pending suggestions' per-card baselines.
 * C-1005: `shown` limits it to the decisions a page shows.
 */
export function withSuggestionProgress(
  store: Store,
  state: CommandState,
  shown?: (decision: Decision) => boolean,
): CommandState {
  const baselines = new Map<string, number>();
  const cardSet = new Set(state.cards.map((c) => c.id));
  for (const q of state.decisions) {
    if (!["open", "provisional", "snoozed", "resolved"].includes(q.status))
      continue;
    if (shown && !shown(q)) continue;
    for (const id of new Set([q.card_id, ...q.affected_cards])) {
      if (!id || !cardSet.has(id)) continue;
      const seq = q.suggestion?.evidence_baseline?.[id];
      if (seq !== undefined)
        baselines.set(id, Math.min(seq, baselines.get(id) ?? seq));
    }
  }
  if (!baselines.size) return state;
  // C-774: CROSS JOIN keeps json_each outside. The database has no ANALYZE
  // statistics, so with a plain JOIN SQLite scanned the project's whole events
  // or timeline index and the json array once per row (0.2-16 s per detail
  // read in production); the index lookups below are per json row instead.
  const events = store.database
    .prepare(`SELECT e.doc FROM json_each(?) b
    CROSS JOIN events e ON e.project_id = ? AND e.stream = b.key AND e.seq > b.value
    WHERE e.type IN ('comment_posted','merge_check_finished','delivery_submitted',
      'review_submitted','completion_reviewed','human_action_completed')`)
    .all(JSON.stringify(Object.fromEntries(baselines)), state.project_id)
    .map((r) => JSON.parse(String(r.doc))) as CommandState["events"];
  // The first card with the id, as `find` took it, without a scan per event.
  const cardById = new Map<string, CommandState["cards"][number]>();
  for (const c of state.cards) if (!cardById.has(c.id)) cardById.set(c.id, c);
  const visible = events.filter(
    (e) => !(e.card_id && cardById.get(e.card_id))?.sensitive,
  );
  const timeline = store.database
    .prepare(`SELECT t.doc FROM json_each(?) e
    CROSS JOIN timeline t ON t.project_id = ? AND t.card_id = json_extract(e.value, '$.card_id')
      AND t.event_seq = json_extract(e.value, '$.seq')`)
    .all(
      JSON.stringify(visible.map((e) => ({ card_id: e.card_id, seq: e.seq }))),
      state.project_id,
    )
    .map((r) => JSON.parse(String(r.doc))) as CommandState["timeline"];
  const authors = events.flatMap((e) =>
    e.actor.kind === "assignment" ? [e.actor.assignment_id] : [],
  );
  return {
    ...state,
    events: unique([...state.events, ...events]),
    timeline: unique([...state.timeline, ...timeline]),
    assignments: unique([
      ...state.assignments,
      ...readDocs(store, state.project_id, "assignments", inIds("id"), [
        JSON.stringify(authors),
      ]),
    ]),
  };
}

export function withAuthors(
  store: Store,
  state: CommandState,
  authors: readonly string[],
): CommandState {
  const ids = authors
    .filter((a) => a.startsWith("assignment:"))
    .map((a) => a.slice(11));
  return {
    ...state,
    assignments: readDocs(store, state.project_id, "assignments", inIds("id"), [
      JSON.stringify(ids),
    ]),
  };
}

const unique = <T extends { readonly id: string }>(
  values: readonly T[],
): T[] => [...new Map(values.map((v) => [v.id, v])).values()];

/** Compile-time constants: the event types the decoded log leaves out. */
const NON_RESIDENT = [...NON_RESIDENT_EVENT_TYPES]
  .map((type) => {
    if (!/^[a-z][a-z0-9_]*$/u.test(type))
      throw new Error("C-964: invalid non-resident event type");
    return `'${type}'`;
  })
  .join(", ");
/**
 * The card events a scoped state keeps (`events.type` is never NULL). SQL
 * LIKE ignores case and `_` matches any one character, so `run_%` is "starts
 * with run, at least four characters" (it also drops e.g. `runtime_*`).
 */
const SCOPED_EVENT_TYPES = `type NOT IN ('comment_posted', 'comment_added', 'comment_edited') AND type NOT LIKE 'run_%' AND type NOT LIKE 'bell_%'`;
const likePrefix = (type: string, prefix: string) =>
  type.length > prefix.length &&
  type.slice(0, prefix.length).toLowerCase() === prefix;
/** `SCOPED_EVENT_TYPES` in JS, for events taken from the decoded log. */
export const scopedEventType = (type: string) =>
  type !== "comment_posted" &&
  type !== "comment_added" &&
  type !== "comment_edited" &&
  !likePrefix(type, "run") &&
  !likePrefix(type, "bell");

export interface ScopedCardStateOptions {
  /**
   * C-949: take the selected cards' own events from the transaction's decoded
   * event log (`listStreams`) instead of reading and parsing their rows
   * again. A read worker keeps every project's log decoded, so a card page
   * no longer parses tens of thousands of event documents per read. The log
   * leaves out only `NON_RESIDENT_EVENT_TYPES` (read-audit rows no card view
   * reads). Without `listStreams` the rows are read from SQL as before.
   */
  readonly cardEventsFromLog?: boolean;
  /**
   * C-960: use the transaction's cached, decoded collections where only their
   * contents matter. The cards a scope ends up with are found from the cached
   * cards, work items, decisions and human actions first (a board's scope
   * used to run every query again for each round of linked cards it pulled
   * in, six rounds on production's busiest board), and the deliveries,
   * reviews and runs SQL selects are kept for which rows and in what order
   * but no longer parse those documents again (production deliveries are
   * ~29 KB each). Every document is the same as the row's JSON.
   */
  readonly cachedEntities?: boolean;
}

type Identified = { readonly id: string };
const indexes = new WeakMap<readonly Identified[], Map<string, Identified>>();
/** A cached collection by id; the list is immutable, so built once per list. */
function byId<T extends Identified>(
  list: readonly T[],
): ReadonlyMap<string, T> {
  let index = indexes.get(list);
  if (!index) {
    index = new Map(list.map((row) => [row.id, row]));
    indexes.set(list, index);
  }
  return index as unknown as ReadonlyMap<string, T>;
}
const itemGroups = new WeakMap<
  readonly WorkItem[],
  Map<string, readonly WorkItem[]>
>();
function itemsByCard(
  list: readonly WorkItem[],
): ReadonlyMap<string, readonly WorkItem[]> {
  let groups = itemGroups.get(list);
  if (!groups) {
    const built = new Map<string, WorkItem[]>();
    for (const item of list) {
      const group = built.get(item.card_id);
      if (group) group.push(item);
      else built.set(item.card_id, [item]);
    }
    groups = built;
    itemGroups.set(list, groups);
  }
  return groups;
}

type Linking = { readonly ready_when?: { kind: string; card_id?: string } };
const linkIndexes = new WeakMap<
  readonly object[],
  {
    byCard: ReadonlyMap<string, readonly object[]>;
    byItem: ReadonlyMap<string, readonly object[]>;
  }
>();
/** Decisions or human actions by the cards and work items they touch. */
function linksOf<T extends object>(
  list: readonly T[],
  cardsOf: (row: T) => readonly (string | null | undefined)[],
  itemsOf: (row: T) => readonly string[] | undefined,
): {
  byCard: ReadonlyMap<string, readonly T[]>;
  byItem: ReadonlyMap<string, readonly T[]>;
} {
  let index = linkIndexes.get(list);
  if (!index) {
    const byCard = new Map<string, T[]>();
    const byItem = new Map<string, T[]>();
    const add = (map: Map<string, T[]>, key: string, row: T) => {
      const rows = map.get(key);
      if (!rows) map.set(key, [row]);
      else if (rows.at(-1) !== row) rows.push(row);
    };
    for (const row of list) {
      for (const card of cardsOf(row))
        if (typeof card === "string") add(byCard, card, row);
      for (const item of itemsOf(row) ?? []) add(byItem, item, row);
    }
    index = { byCard, byItem };
    linkIndexes.set(list, index);
  }
  return index as {
    byCard: ReadonlyMap<string, readonly T[]>;
    byItem: ReadonlyMap<string, readonly T[]>;
  };
}

/**
 * C-960: the ids `scopedCardState` is finally called with when asked for
 * `ids`, following its rounds over the transaction's cached collections:
 * each round adds the related, parent and source-decision cards of the
 * requested ones, then the existing cards their decisions, human actions
 * and work item links point at, until no card is missing. The final call
 * then finds nothing missing and loads once; were this ever to stop short,
 * that call would still pull the rest in itself, only more slowly.
 *
 * C-973: the same rounds, but each one only follows the cards and work
 * items it adds (through per-list indexes of the decisions and human actions
 * that touch them) instead of filtering every decision and human action
 * again for the whole set: a board took 27 rounds (~25 ms) here. Each round
 * requests the same set of cards as before; `scopedCardState` reads those
 * cards by id, so only the set matters (SQL returns them in id order).
 */
export function scopeCardIds(
  tx: ReadRepositories,
  project: ProjectId,
  ids: readonly string[],
): readonly string[] {
  const cards = byId(tx.cards.list(project));
  const decisions = tx.decisions.list(project);
  const decisionById = byId(decisions);
  const decisionLinks = linksOf(
    decisions,
    (q) => [q.card_id, ...(q.affected_cards ?? [])],
    (q) => q.affected_work_items,
  );
  const items = tx.work_items.list(project);
  const itemById = byId(items);
  const cardItems = itemsByCard(items);
  const actionLinks = linksOf(
    tx.human_actions.list(project),
    (h) => [h.card_id],
    (h) => h.blocked_work_items,
  );
  // The round's sets, grown as cards and work items join them.
  const found = new Set<string>();
  const cardSet = new Set<string>();
  const itemSet = new Set<string>();
  const linked = new Set<object>();
  // Existing cards the links point at that are not in `cardSet` yet.
  const missing = new Set<string>();
  const point = (card: string | null | undefined) => {
    if (typeof card === "string" && cards.has(card) && !cardSet.has(card))
      missing.add(card);
  };
  const pointItem = (id: string) => point(itemById.get(id)?.card_id);
  const ready = (row: Linking) => {
    if (row.ready_when && row.ready_when.kind !== "manual")
      point(row.ready_when.card_id);
  };
  const decision = (q: (typeof decisions)[number]) => {
    if (linked.has(q)) return;
    linked.add(q);
    for (const id of q.affected_work_items ?? []) pointItem(id);
    for (const card of q.affected_cards ?? []) point(card);
    ready(q as Linking);
  };
  const action = (h: ReturnType<typeof tx.human_actions.list>[number]) => {
    if (linked.has(h)) return;
    linked.add(h);
    for (const id of h.blocked_work_items ?? []) pointItem(id);
    ready(h as Linking);
  };
  const item = (w: WorkItem) => {
    if (itemSet.has(w.id)) return;
    itemSet.add(w.id);
    for (const id of w.depends_on ?? []) pointItem(id);
    for (const q of decisionLinks.byItem.get(w.id) ?? []) decision(q);
    for (const h of actionLinks.byItem.get(w.id) ?? []) action(h);
  };
  const card = (id: string) => {
    if (cardSet.has(id) || !cards.has(id)) return;
    cardSet.add(id);
    missing.delete(id);
    for (const w of cardItems.get(id) ?? []) item(w);
    for (const q of decisionLinks.byCard.get(id) ?? []) decision(q);
    for (const h of actionLinks.byCard.get(id) ?? []) action(h);
  };
  const request = (id: string) => {
    const c = cards.get(id);
    if (!c || found.has(id)) return;
    found.add(id);
    card(id);
    for (const related of c.related_cards) card(related);
    if (c.parent_card_id) card(c.parent_card_id);
    const source =
      c.source.kind === "decision"
        ? decisionById.get(c.source.decision_id)
        : undefined;
    if (source) {
      decision(source);
      if (source.card_id) card(source.card_id);
    }
  };
  let requested = ids;
  for (;;) {
    for (const id of requested) request(id);
    if (!missing.size) return requested;
    requested = [...cardSet, ...missing];
  }
}

/**
 * C-960: the rows `sql` selects (by `id`, in its order) as the transaction's
 * decoded entities, or `undefined` if one is missing from `list`.
 */
function cachedRows<T extends Identified>(
  store: Store,
  list: readonly T[],
  sql: string,
  args: readonly SQLInputValue[],
): T[] | undefined {
  const index = byId(list);
  const rows: T[] = [];
  for (const row of store.database.prepare(sql).all(...args)) {
    const entity = index.get(String(row.id));
    if (!entity) return undefined;
    rows.push(entity);
  }
  return rows;
}

const runGroups = new WeakMap<readonly Run[], Map<string, readonly Run[]>>();
function runsByAssignment(
  list: readonly Run[],
): ReadonlyMap<string, readonly Run[]> {
  let groups = runGroups.get(list);
  if (!groups) {
    const built = new Map<string, Run[]>();
    for (const run of list) {
      const group = built.get(run.assignment_id);
      if (group) group.push(run);
      else built.set(run.assignment_id, [run]);
    }
    groups = built;
    runGroups.set(list, groups);
  }
  return groups;
}
const FINISHED_RUNS: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

/**
 * C-964: the runs `scopedCardState` selects (by id, or unfinished on one of
 * the assignments), chosen from the transaction's cached runs instead of
 * evaluating `json_extract(doc, '$.status')` on every run of those
 * assignments in SQL (~25 ms for a production board). The order is still
 * SQL's `ORDER BY assignment_id, trigger_event_id`, which is unique per
 * project. `undefined` if a run is missing from the cache.
 */
function cachedRuns(
  store: Store,
  tx: ReadRepositories,
  project: ProjectId,
  ids: readonly (string | undefined)[],
  assignments: readonly string[],
): Run[] | undefined {
  const list = tx.runs.list(project);
  const wanted = new Set<string>();
  for (const id of ids) if (typeof id === "string") wanted.add(id);
  const byAssignment = runsByAssignment(list);
  // SQL's `NOT IN` is not true for a missing status either.
  for (const assignment of new Set(assignments))
    for (const run of byAssignment.get(assignment) ?? [])
      if (typeof run.status === "string" && !FINISHED_RUNS.has(run.status))
        wanted.add(run.id);
  return cachedRows(
    store,
    list,
    `SELECT id FROM runs WHERE rowid IN (SELECT rowid FROM runs WHERE project_id = ? AND ${inIds("id")}) ORDER BY assignment_id, trigger_event_id`,
    [project, JSON.stringify([...wanted])],
  );
}

/** Domain presentation still receives all dependencies of the selected cards. */
export function scopedCardState(
  store: Store,
  tx: ReadRepositories,
  project: ProjectId,
  ids: readonly string[],
  options: ScopedCardStateOptions = {},
): CommandState {
  const scope = options.cachedEntities ? scopeCardIds(tx, project, ids) : ids;
  const load = () => scopedEntities(store, tx, project, scope, options);
  return withScopedEvents(
    store,
    tx,
    project,
    options.cachedEntities && tx.cachedCommandState
      ? sameScopedEntities(tx, project, scope, load)
      : load(),
    options,
  );
}

/** The scope's entities: everything but its attachments and events. */
type ScopedEntities = Pick<
  CommandState,
  | "cards"
  | "work_items"
  | "assignments"
  | "deliveries"
  | "reviews"
  | "decisions"
  | "human_actions"
  | "runs"
>;

/**
 * C-1009: a scope's entities come from these project collections only (their
 * cached lists, or SQL over the same tables). A cached list is the same object
 * until a write to its table replaces it (`CommandSnapshots.list`), so the
 * entities of the same requested cards are kept per set of lists: a board
 * refresh after a write to other tables (an event, a notification) selects
 * and filters them again no more (most of a board's scope time on the
 * synthetic production-sized fixture, `cards-read-bench.mjs`).
 */
const SCOPE_LISTS = [
  "work_items",
  "decisions",
  "human_actions",
  "deliveries",
  "reviews",
  "runs",
  "assignments",
] as const;
const MAX_SCOPES_PER_LIST = 16;
const sameScopes = new WeakMap<object, Map<string, ScopedEntities>>();
const scopeListSerials = new WeakMap<object, number>();
let lastScopeListSerial = 0;
function scopeListSerial(list: object): number {
  let serial = scopeListSerials.get(list);
  if (serial === undefined) {
    serial = ++lastScopeListSerial;
    scopeListSerials.set(list, serial);
  }
  return serial;
}
function sameScopedEntities(
  tx: ReadRepositories,
  project: ProjectId,
  ids: readonly string[],
  load: () => ScopedEntities,
): ScopedEntities {
  const cards = tx.cards.list(project);
  let memo = sameScopes.get(cards);
  if (!memo) {
    memo = new Map();
    sameScopes.set(cards, memo);
  }
  // Only the set of cards matters (`scopedEntities` reads them by id).
  const key = JSON.stringify([
    SCOPE_LISTS.map((table) => scopeListSerial(tx[table].list(project))),
    [...new Set(ids)].sort(),
  ]);
  const kept = memo.get(key);
  if (kept) return kept;
  const value = load();
  for (const old of memo.keys()) {
    if (memo.size < MAX_SCOPES_PER_LIST) break;
    memo.delete(old);
  }
  memo.set(key, value);
  return value;
}

/**
 * C-1009: the events table is append-only (rows are only ever inserted, and
 * a row's rowid is above every row committed before it, as the Store's own
 * event log relies on), so a selector's rows up to the table's last rowid
 * stay its rows: a later read with the same selector only reads the rows
 * added since. The order of these rows does not matter to a scoped state
 * (`logScopedEvents` and `byCardThenSeq` order them by card and seq).
 */
const MAX_EVENT_SELECTORS = 12;
/** More new rows than this (every project's) and the selector reads anew. */
export const MAX_EVENTS_AFTER = 2_000;
const eventSelectors = new WeakMap<
  object,
  Map<string, { readonly through: number; readonly rows: readonly Event[] }>
>();
function appendOnlyEvents(
  store: Store,
  project: ProjectId,
  where: string,
  args: readonly SQLInputValue[],
): readonly Event[] {
  const db = store.database;
  const through = Number(
    db.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM events").get()?.n ?? 0,
  );
  let memo = eventSelectors.get(db);
  if (!memo) {
    memo = new Map();
    eventSelectors.set(db, memo);
  }
  const key = JSON.stringify([project, where, args]);
  const kept = memo.get(key);
  let rows: readonly Event[];
  if (kept && kept.through === through) rows = kept.rows;
  else if (
    kept &&
    kept.through < through &&
    through - kept.through <= MAX_EVENTS_AFTER
  ) {
    // By rowid, as the Store's own log reads what it has not decoded yet:
    // with the selector's expression index SQLite would seek every id again.
    const added = db
      .prepare(
        `SELECT doc FROM events NOT INDEXED WHERE rowid > ? AND rowid <= ? AND project_id = ? AND (${where})`,
      )
      .all(kept.through, through, project, ...args)
      .map((row) => JSON.parse(String(row.doc)) as Event);
    rows = added.length ? [...kept.rows, ...added] : kept.rows;
  } else
    rows = readDocs(store, project, "events", `(${where}) AND rowid <= ?`, [
      ...args,
      through,
    ]);
  memo.delete(key);
  memo.set(key, { through, rows });
  while (memo.size > MAX_EVENT_SELECTORS)
    memo.delete(memo.keys().next().value as string);
  return rows;
}

function scopedEntities(
  store: Store,
  tx: ReadRepositories,
  project: ProjectId,
  ids: readonly string[],
  options: ScopedCardStateOptions,
): ScopedEntities {
  const query = <K extends Collection>(
    table: K,
    where: string,
    args: readonly SQLInputValue[] = [],
  ) => readDocs(store, project, table, where, args);
  // C-964: with cached entities, the same work item rows in the same order
  // without reading and parsing their documents again (813 per production
  // board read).
  const workItems = (where: string, args: readonly SQLInputValue[]) =>
    (options.cachedEntities
      ? cachedRows(
          store,
          tx.work_items.list(project),
          `SELECT id FROM work_items WHERE project_id = ? AND (${where})`,
          [project, ...args],
        )
      : undefined) ?? query("work_items", where, args);
  // C-973: cards too (447 rows, ~1.2 MB of JSON per production board read).
  // Card views pass the stored card through, so a cached card that got the
  // decoding default `flow_version: 1` (decode-entity.ts) is taken as its
  // document parses, without that default.
  const cardRows = (ids: readonly string[]) =>
    (options.cachedEntities
      ? cachedRows(
          store,
          tx.cards.list(project),
          `SELECT id FROM cards WHERE project_id = ? AND (${inIds("id")})`,
          [project, JSON.stringify(ids)],
        )?.map(storedEntity)
      : undefined) ?? query("cards", inIds("id"), [JSON.stringify(ids)]);
  let cards = cardRows(ids);
  const sourceIds = cards.flatMap((c) =>
    c.source.kind === "decision" ? [c.source.decision_id] : [],
  );
  const sourceDecisions = query("decisions", inIds("id"), [
    JSON.stringify(sourceIds),
  ]);
  const related = cards
    .flatMap((c) =>
      c.parent_card_id
        ? [...c.related_cards, c.parent_card_id]
        : c.related_cards,
    )
    .concat(sourceDecisions.flatMap((q) => (q.card_id ? [q.card_id] : [])));
  cards = unique([...cards, ...cardRows(related)]);
  const cardIds = JSON.stringify(cards.map((c) => c.id));
  const cardSet = new Set(cards.map((c) => c.id));
  let work_items = workItems(inIds("card_id"), [cardIds]);
  const itemIds = JSON.stringify(work_items.map((w) => w.id));
  const itemSet = new Set(work_items.map((w) => w.id));
  // C-688: array membership and OR across keys cannot seek an index, so SQL
  // parsed every decision, human action, assignment and attachment document
  // of the project on each read. Filter the transaction's cached collections
  // instead: same rows, same (primary/activity index) order, and only changed
  // rows are decoded again.
  const decisions = unique([
    ...sourceDecisions,
    ...tx.decisions
      .list(project)
      .filter(
        (q) =>
          (q.card_id != null && cardSet.has(q.card_id)) ||
          (q.affected_cards ?? []).some((id) => cardSet.has(id)) ||
          (q.affected_work_items ?? []).some((id) => itemSet.has(id)),
      ),
  ]);
  const human_actions = tx.human_actions
    .list(project)
    .filter(
      (h) =>
        (h.card_id != null && cardSet.has(h.card_id)) ||
        (h.blocked_work_items ?? []).some((id) => itemSet.has(id)),
    );
  // affects() resolves every explicitly affected work item, even on another card.
  work_items = unique([
    ...work_items,
    ...workItems(inIds("id"), [
      JSON.stringify([
        ...decisions.flatMap((q) => q.affected_work_items),
        ...work_items.flatMap((w) => w.depends_on),
        ...human_actions.flatMap((h) => h.blocked_work_items),
      ]),
    ]),
  ]);
  const dependencies = [
    ...decisions.flatMap((q) => q.affected_cards),
    ...work_items.map((w) => w.card_id),
    ...[...decisions, ...human_actions].flatMap((item) =>
      item.ready_when && item.ready_when.kind !== "manual"
        ? [item.ready_when.card_id]
        : [],
    ),
  ];
  // C-973: by the set, not a scan of every card per dependency (~13 ms for
  // a board's 1.5k work items and 500 cards).
  const missing = dependencies.filter((id) => !cardSet.has(id));
  if (missing.length) {
    const existing = cardRows(missing);
    if (existing.length)
      return scopedEntities(
        store,
        tx,
        project,
        [...new Set([...cards.map((c) => c.id), ...existing.map((c) => c.id)])],
        options,
      );
  }
  const cached = <K extends "deliveries" | "reviews" | "runs">(
    table: K,
    sql: string,
    args: readonly SQLInputValue[],
  ): CommandState[K] | undefined =>
    options.cachedEntities
      ? (cachedRows(
          store,
          tx[table].list(project) as readonly Identified[],
          sql,
          args,
        ) as CommandState[K] | undefined)
      : undefined;
  const deliveries =
    cached(
      "deliveries",
      `SELECT id FROM deliveries WHERE project_id = ? AND (${inIds("work_item_id")})`,
      [project, itemIds],
    ) ?? query("deliveries", inIds("work_item_id"), [itemIds]);
  // Seek each alternative independently. Factoring project_id around OR makes
  // SQLite scan the project's history instead of seeking both object keys.
  // Union rowids (not JSON documents) to deduplicate cheap identities, retaining
  // the previous delivery/assignment index order for downstream tie handling.
  const alternatives = <K extends "reviews" | "runs">(
    table: K,
    selectors: readonly [string, readonly SQLInputValue[]][],
    order: string,
  ): CommandState[K] => {
    const select = (column: string) =>
      `SELECT ${column} FROM ${table} WHERE rowid IN (${selectors
        .map(
          ([where]) =>
            `SELECT rowid FROM ${table} WHERE project_id = ? AND (${where})`,
        )
        .join(" UNION ")}) ORDER BY ${order}`;
    const args = selectors.flatMap(([, args]) => [project, ...args]);
    return (
      cached(table, select("id"), args) ??
      (store.database
        .prepare(select("doc"))
        .all(...args)
        .map((row) => JSON.parse(String(row.doc))) as CommandState[K])
    );
  };
  const reviews = alternatives(
    "reviews",
    [
      [inIds("delivery_id"), [JSON.stringify(deliveries.map((d) => d.id))]],
      [inIds("json_extract(doc, '$.work_item_id')"), [itemIds]],
    ],
    "delivery_id, rowid",
  );
  const runIds = [
    ...deliveries.map((d) => d.run_id),
    ...reviews.map((r) => r.run_id),
  ];
  const runAssignments = work_items.flatMap((w) =>
    w.assignment_id ? [w.assignment_id] : [],
  );
  const runs =
    (options.cachedEntities
      ? cachedRuns(store, tx, project, runIds, runAssignments)
      : undefined) ??
    alternatives(
      "runs",
      [
        [inIds("id"), [JSON.stringify(runIds)]],
        [
          `${inIds("assignment_id")} AND json_extract(doc, '$.status') NOT IN ('completed','failed','cancelled')`,
          [JSON.stringify(runAssignments)],
        ],
      ],
      "assignment_id, trigger_event_id",
    );
  const authors = [
    ...decisions.map((q) => q.raised_by),
    ...human_actions.map((h) => h.requested_by),
  ].flatMap((a) => (a?.startsWith("assignment:") ? [a.slice(11)] : []));
  const assignmentItems = new Set(work_items.map((w) => w.id));
  const assignmentIds = new Set([
    ...runs.map((r) => r.assignment_id),
    ...authors,
  ]);
  const assignments = tx.assignments
    .list(project)
    .filter(
      (a) =>
        (a.work_item_id != null && assignmentItems.has(a.work_item_id)) ||
        assignmentIds.has(a.id) ||
        (a.scope === "standing" && a.status === "active"),
    );
  return {
    cards,
    work_items,
    assignments,
    deliveries,
    reviews,
    decisions,
    human_actions,
    runs,
  };
}

/** The scope's attachments and events, read again on every read. */
function withScopedEvents(
  store: Store,
  tx: ReadRepositories,
  project: ProjectId,
  entities: ScopedEntities,
  options: ScopedCardStateOptions,
): CommandState {
  const query = <K extends Collection>(
    table: K,
    where: string,
    args: readonly SQLInputValue[] = [],
  ) => readDocs(store, project, table, where, args);
  const { cards, decisions, runs } = entities;
  const cardIds = JSON.stringify(cards.map((c) => c.id));
  const cardSet = new Set(cards.map((c) => c.id));
  const attachmentIds = new Set(
    decisions.flatMap((q) => q.attachment_ids ?? []),
  );
  const projectAttachments = tx.attachments.list(project);
  // Legacy attachments have no card_id: they belong to a card through the
  // timeline entry they are attached to.
  const legacyEntries = projectAttachments.flatMap((a) =>
    a.card_id == null && a.attach_to.kind === "timeline_entry"
      ? [a.attach_to.id]
      : [],
  );
  const legacyOwned = new Set(
    legacyEntries.length
      ? store.database
          .prepare(
            `SELECT id FROM timeline WHERE project_id = ? AND ${inIds("id")} AND ${inIds("card_id")}`,
          )
          .all(project, JSON.stringify(legacyEntries), cardIds)
          .map((row) => String(row.id))
      : [],
  );
  const attachments = projectAttachments.filter((a) =>
    a.card_id == null
      ? attachmentIds.has(a.id) ||
        (a.attach_to.kind === "timeline_entry" &&
          legacyOwned.has(a.attach_to.id))
      : cardSet.has(a.card_id) || attachmentIds.has(a.id),
  );
  // Separate object selectors let SQLite seek each index by project AND object.
  // A single OR across these keys otherwise scans all events in the project.
  const streams = options.cardEventsFromLog
    ? tx.events.listStreams?.(project)
    : undefined;
  // C-964: the selected cards' own streams come from the log, so the SQL
  // selectors below only need the rows on other streams (and the rows the
  // log never keeps). Production's board read parsed ~6,200 rows (4 MB) of
  // its own cards' attachment and decision events here again per refresh.
  const elsewhere = streams
    ? ` AND (card_id IS NULL OR card_id NOT IN (SELECT value FROM json_each(?)) OR type IN (${NON_RESIDENT}))`
    : "";
  // C-1009: a board reads its selectors again on every refresh.
  const events = (where: string, args: readonly SQLInputValue[]) =>
    options.cachedEntities
      ? appendOnlyEvents(store, project, where, args)
      : query("events", where, args);
  const selected = (
    [
      ...(streams ? [] : ([["card_id", cardIds]] as const)),
      [
        "json_extract(doc, '$.payload.decision_id')",
        JSON.stringify(decisions.map((q) => q.id)),
      ],
      [
        "json_extract(doc, '$.payload.attachment_id')",
        JSON.stringify(attachments.map((a) => a.id)),
      ],
    ] as const
  ).flatMap(([column, ids]) =>
    events(
      `${inIds(column)} AND ${SCOPED_EVENT_TYPES}${elsewhere}`,
      streams ? [ids, cardIds] : [ids],
    ),
  );
  const activeRunIds = runs
    .filter((r) => ["acked", "running", "unknown"].includes(r.status))
    .map((r) => r.id);
  const starts = activeRunIds.length
    ? events(
        `type = 'run_started' AND ${inIds("json_extract(doc, '$.payload.run_id')")}`,
        [JSON.stringify(activeRunIds)],
      )
    : [];
  // The log's rows of the selected cards are distinct, and neither the SQL
  // rows (other streams or types the log leaves out) nor the run starts
  // (`run_*`, which `scopedEventType` drops) can repeat them: only those
  // few need de-duplicating.
  const scoped = streams
    ? logScopedEvents(
        streams,
        cards.map((c) => c.id),
        unique([...selected, ...starts]),
      )
    : byCardThenSeq(unique([...unique(selected), ...starts]));
  return {
    ...emptyState(tx, project),
    ...entities,
    attachments,
    events: scoped,
  };
}

const cardThenSeq = (a: Event, b: Event) =>
  (a.card_id ?? "").localeCompare(b.card_id ?? "") || a.seq - b.seq;
/**
 * C-964: `events.sort(cardThenSeq)` without comparing every pair of events
 * with `localeCompare` (ICU collation; production runs with a zh-CN
 * collator, ~16 ms for a board's 32k events): group by card, order the
 * cards with the same comparison, and each card's events by seq. A card's
 * events never share a seq (one row per stream and seq), so the order is
 * the same; should two different cards ever collate equal, sort as before.
 */
export function byCardThenSeq(events: Event[]): Event[] {
  const groups = new Map<string, Event[]>();
  for (const event of events) {
    const key = event.card_id ?? "";
    const group = groups.get(key);
    if (group) group.push(event);
    else groups.set(key, [event]);
  }
  const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  for (let i = 1; i < keys.length; i++)
    if ((keys[i - 1] as string).localeCompare(keys[i] as string) === 0)
      return events.sort(cardThenSeq);
  const sorted: Event[] = [];
  for (const key of keys)
    for (const event of (groups.get(key) as Event[]).sort(
      (a, b) => a.seq - b.seq,
    ))
      sorted.push(event);
  return sorted;
}

/** A card's kept log events, seq ascending, per immutable stream array. */
const keptStreams = new WeakMap<readonly Event[], readonly Event[]>();
function keptStream(streams: EventStreams, card: string): readonly Event[] {
  const stream = streams.get(card);
  if (!stream) return [];
  let kept = keptStreams.get(stream);
  if (!kept) {
    // `after(card, 0)`: seq > 0.
    const own = stream.filter((e) => e.seq > 0 && scopedEventType(e.type));
    let ascending = true;
    for (let i = 1; i < own.length && ascending; i++)
      ascending = (own[i - 1] as Event).seq < (own[i] as Event).seq;
    kept = ascending ? own : own.sort((a, b) => a.seq - b.seq);
    keptStreams.set(stream, kept);
  }
  return kept;
}

/**
 * C-973: `byCardThenSeq` of the cards' own kept events from the log
 * (`after(card, 0)`, scoped types, card by card) followed by `extra`, without
 * copying, filtering and regrouping every event on each read: a card's
 * stream array is the same object until the card gets a new event, so its
 * kept events are filtered once per change (a board's ~100k events took
 * ~30 ms here). A card's group is its kept events (seq ascending already),
 * plus the extra rows on that card, ordered by seq as before.
 */
export function logScopedEvents(
  streams: EventStreams,
  cards: readonly string[],
  extra: readonly Event[],
): Event[] {
  const groups = new Map<string, readonly Event[]>();
  for (const card of cards) {
    const own = keptStream(streams, card);
    if (own.length && !groups.has(card)) groups.set(card, own);
  }
  const mixed = new Map<string, Event[]>();
  for (const event of extra) {
    const key = event.card_id ?? "";
    let group = mixed.get(key);
    if (!group) {
      group = [...(groups.get(key) ?? [])];
      mixed.set(key, group);
      groups.set(key, group);
    }
    group.push(event);
  }
  const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b));
  for (let i = 1; i < keys.length; i++)
    if ((keys[i - 1] as string).localeCompare(keys[i] as string) === 0)
      return byCardThenSeq([
        ...[...new Set(cards)].flatMap((card) => keptStream(streams, card)),
        ...extra,
      ]);
  // C-1009: each card's group is one piece of the answer; lookups on it are
  // answered piece by piece (an unchanged card's piece is the same array).
  return piecewiseEvents(
    keys.map((key) => {
      const group = groups.get(key) as readonly Event[];
      return [
        key,
        mixed.has(key)
          ? (group as Event[]).sort((a, b) => a.seq - b.seq)
          : group,
      ] as const;
    }),
  );
}

/** Resolve explicit references without loading unrelated project collections. */
export function withReferences(
  store: Store,
  state: CommandState,
  text: string,
): CommandState {
  const tables = {
    card: "cards",
    work_item: "work_items",
    assignment: "assignments",
    run: "runs",
    delivery: "deliveries",
    review: "reviews",
    decision: "decisions",
    human_action: "human_actions",
    timeline_entry: "timeline",
  } as const;
  const refs = extractReferences(text);
  const next = { ...state };
  // C-1005: rows already in `rows` are not read and parsed again (a detail's
  // scope already holds most of them: SEN-C-741 read 855 deliveries here).
  // Every collection holds each row's stored document, so `unique` keeps the
  // same rows in the same order either way.
  type Keyed = Exclude<Collection, "cursors">;
  const query = <K extends Keyed>(
    table: K,
    ids: readonly string[],
    rows: readonly { readonly id: string }[] = next[table],
  ): CommandState[K] => {
    const present = new Set(rows.map((r) => r.id));
    const wanted = [...new Set(ids)].filter((id) => !present.has(id));
    return wanted.length
      ? readDocs(store, state.project_id, table, inIds("id"), [
          JSON.stringify(wanted),
        ])
      : ([] as unknown as CommandState[K]);
  };
  for (const [kind, table] of Object.entries(tables)) {
    const ids = refs
      .filter((r) => r.kind === kind && "id" in r)
      .map((r) => ("id" in r ? r.id : ""));
    if (ids.length) {
      const found = query(table, ids, state[table]);
      Object.assign(next, { [table]: unique([...state[table], ...found]) });
    }
  }
  // C-615: `attachment-N` in a body, with the card it belongs to, so its
  // sensitivity can be checked before the browser gets its metadata.
  // `text` joins many bodies, so code is not masked here (one body's open
  // fence would hide the rest): this only loads candidates, and
  // `referencedAttachmentViews` decides per body which ones are references.
  const attachmentIds = [
    ...new Set(
      attachmentRefMatches(text, { literals: false })
        .filter((m) => !m.pending)
        .map((m) => m.token),
    ),
  ];
  if (attachmentIds.length) {
    next.attachments = unique([
      ...next.attachments,
      ...query("attachments", attachmentIds),
    ]);
    next.cards = unique([
      ...next.cards,
      ...query(
        "cards",
        next.attachments.flatMap((a) => (a.card_id ? [a.card_id] : [])),
      ),
    ]);
  }
  next.deliveries = unique([
    ...next.deliveries,
    ...query(
      "deliveries",
      next.reviews.map((r) => r.delivery_id),
    ),
  ]);
  next.assignments = unique([
    ...next.assignments,
    ...query(
      "assignments",
      next.runs.map((r) => r.assignment_id),
    ),
  ]);
  next.work_items = unique([
    ...next.work_items,
    ...query("work_items", [
      ...next.assignments.flatMap((a) =>
        a.work_item_id ? [a.work_item_id] : [],
      ),
      ...next.deliveries.map((d) => d.work_item_id),
      ...next.reviews.map((r) => r.work_item_id),
      ...next.decisions.flatMap((q) => q.affected_work_items),
    ]),
  ]);
  next.cards = unique([
    ...next.cards,
    ...query(
      "cards",
      next.work_items.map((w) => w.card_id),
    ),
  ]);
  const authorIds = [
    ...next.timeline.map((e) => e.author),
    ...next.attachments.map((a) => a.uploaded_by),
  ]
    .filter((a) => a.startsWith("assignment:"))
    .map((a) => a.slice(11));
  next.assignments = unique([
    ...next.assignments,
    ...query("assignments", authorIds),
  ]);
  return next;
}
