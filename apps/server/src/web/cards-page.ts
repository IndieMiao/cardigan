import type { SQLInputValue } from "node:sqlite";
import {
  type CardId,
  cardTemplate,
  EXPERIMENT_TEMPLATE_ID,
  type ProjectId,
  storyOpenQuestions,
} from "@cardigan/domain";
import type { RecordReadTiming } from "@cardigan/mcp-server";
import type { ReadRepositories, Store } from "@cardigan/store";
import {
  missingPrecheckTargets,
  readPrecheckAttempts,
} from "./card-checking.js";
import { readCardDependencies } from "./card-dependencies.js";
import { cardSelectors } from "./card-selectors.js";
import {
  type CrossProjectLinksWeb,
  crossProjectPageLinks,
} from "./cross-project-links.js";
import { HttpRejection } from "./http.js";
import { readMergeQueueState } from "./merge-queue-state.js";
import {
  decodeCursor,
  encodeCursor,
  pageLimit,
  READ_LIMITS,
} from "./pagination.js";
import { readWorkbenchQueue } from "./queue-state.js";
import { type CardListView, cardListViews, parseCardFilter } from "./read.js";
import { inIds, scopedCardState } from "./sql-state.js";

const statuses = [
  "backlog",
  "todo",
  "in_progress",
  "review",
  "awaiting_merge",
  "done",
  "cancelled",
];
/**
 * C-869: unfinished story cards form their own board lane and list group, so
 * the execution lanes, their counts and pages hold only cards doing the work.
 * The card's own status is unchanged; finished stories return to done/cancelled.
 */
export const STORY_LANE = "story";
const cardLanes = [STORY_LANE, ...statuses];

/** C-816: every custom, copied or unresolved template is one filter value.
 * Template ids never start with "_", so it cannot collide with a real id. */
export const CUSTOM_TEMPLATE_FILTER = "_custom";
/** One `template@version` key per stored pair; a missing version binds v1. */
const templateKeySql =
  "COALESCE(json_extract(c.doc, '$.template'), '') || '@' || COALESCE(json_extract(c.doc, '$.template_version'), 1)";

/**
 * C-966: a page's project-wide aggregates (template options, lane totals,
 * roles, story progress) are SQL over the project's cards or work items. The
 * transaction's cached command list of a table is the same object until a
 * write to that table replaces it, and these statements read nothing else, so
 * their rows are kept per list (and per statement and arguments). Without the
 * command cache every call runs the statement.
 */
const sameRows = new WeakMap<object, Map<string, unknown>>();
function perLists<T>(
  tx: ReadRepositories,
  lists: () => readonly (readonly unknown[])[],
  key: unknown,
  read: () => T,
): T {
  if (!tx.cachedCommandState) return read();
  const [first, ...rest] = lists();
  if (!first) return read();
  let memo = sameRows.get(first);
  if (!memo) {
    memo = new Map();
    sameRows.set(first, memo);
  }
  // Later lists are part of the key by identity: a per-list serial number.
  const id = JSON.stringify([rest.map(listSerial), key]);
  if (memo.has(id)) return memo.get(id) as T;
  const value = read();
  // Bounded: keys with other selectors or filters pile up between writes.
  for (const old of memo.keys()) {
    if (memo.size < MAX_ROWS_PER_LIST) break;
    memo.delete(old);
  }
  memo.set(id, value);
  return value;
}
const MAX_ROWS_PER_LIST = 64;
const listSerials = new WeakMap<object, number>();
let lastListSerial = 0;
function listSerial(list: object): number {
  let serial = listSerials.get(list);
  if (serial === undefined) {
    serial = ++lastListSerial;
    listSerials.set(list, serial);
  }
  return serial;
}

/**
 * C-816: the card-type filter mirrors TemplateMarker. A card resolving to a
 * builtin template is filtered by that template id and named by its title;
 * everything else (project templates, unknown ids, no template) is "custom".
 */
function templateFilterIndex(
  store: Store,
  tx: ReadRepositories,
  project: ProjectId,
) {
  const templates = tx.card_templates.list(project);
  const kinds = new Map<string, { value: string; label: string }>();
  const keys = new Map<string, string[]>();
  for (const row of store.database
    .prepare(
      `SELECT DISTINCT json_extract(c.doc, '$.template') AS template, json_extract(c.doc, '$.template_version') AS version, ${templateKeySql} AS key FROM cards c WHERE c.project_id = ?`,
    )
    .all(project)) {
    const id = typeof row.template === "string" ? row.template : undefined;
    const version = typeof row.version === "number" ? row.version : undefined;
    const resolved = id
      ? cardTemplate(
          {
            template: id,
            ...(version === undefined ? {} : { template_version: version }),
          },
          templates,
        )
      : undefined;
    const option =
      id && resolved?.builtin
        ? { value: id, label: resolved.title }
        : { value: CUSTOM_TEMPLATE_FILTER, label: "自定义或未知模板" };
    if (!kinds.has(option.value)) kinds.set(option.value, option);
    keys.set(option.value, [
      ...(keys.get(option.value) ?? []),
      String(row.key),
    ]);
  }
  return {
    // Same order as the web fallback: by name, the shared custom option last.
    options: [...kinds.values()].sort(
      (a, b) =>
        Number(a.value === CUSTOM_TEMPLATE_FILTER) -
          Number(b.value === CUSTOM_TEMPLATE_FILTER) ||
        a.label.localeCompare(b.label, "zh-Hans-CN") ||
        a.value.localeCompare(b.value),
    ),
    keys,
  };
}

/** C-869: finished (done or cancelled) children of a story card, out of all. */
export interface StoryListProgress {
  readonly finished: number;
  readonly total: number;
}

/** Explicit allowlist: new detail/check fields must not silently grow list rows. */
export function cardSummary(
  card: CardListView & {
    readonly story_progress?: StoryListProgress;
    readonly cross_project?: CrossProjectLinksWeb;
  },
) {
  const {
    id,
    title,
    template,
    template_version,
    template_info,
    status,
    resolution,
    superseded_by,
    outcome,
    sensitive,
    risk_tags,
    priority,
    hold,
    why,
    waiting_on,
    next_owners,
    queued_runs,
    produce_owners,
    participants,
    work_items,
    attachment_count,
    progress,
    updated_at,
    roles,
    parent_card_id,
    dependency,
    early_start,
    merge_stage,
    merge_solo,
    checking,
  } = card;
  // C-937: the board marks a story whose checklist still waits for answers.
  const openQuestions = storyOpenQuestions(card.story);
  // C-955: and a finished design card whose result has nowhere to go yet.
  const designUndecided =
    card.design_followup?.status === "undecided" &&
    status === "done" &&
    (resolution ?? "done") === "done";
  return {
    id,
    title,
    template,
    template_version,
    template_info,
    status,
    resolution,
    superseded_by,
    sensitive,
    risk_tags,
    priority,
    hold,
    why,
    waiting_on,
    next_owners,
    queued_runs,
    produce_owners,
    participants,
    work_items,
    attachment_count,
    progress,
    updated_at,
    roles,
    ...(outcome ? { outcome } : {}),
    ...(parent_card_id ? { parent_card_id } : {}),
    ...(dependency ? { dependency } : {}),
    ...(early_start ? { early_start } : {}),
    ...(merge_stage ? { merge_stage } : {}),
    ...(merge_solo !== undefined ? { merge_solo } : {}),
    ...(checking ? { checking } : {}),
    ...(card.story_progress ? { story_progress: card.story_progress } : {}),
    ...(card.cross_project ? { cross_project: card.cross_project } : {}),
    ...(openQuestions ? { open_questions: openQuestions } : {}),
    ...(designUndecided ? { design_undecided: true } : {}),
  };
}
/**
 * C-949: the parts of a card page's `read_query`, each wall time (any command
 * state loaded inside also counts in `read_state`). Names are fixed; no card
 * content, query values or ids are recorded.
 */
export const CARDS_QUERY_SEGMENTS = [
  "read_query_selectors",
  "read_query_queue",
  "read_query_lanes",
  "read_query_scope",
  "read_query_views",
  "read_query_extras",
] as const;

export function readCardsPage(
  store: Store,
  project: ProjectId,
  url: URL,
  transaction?: ReadRepositories,
  recordTiming?: RecordReadTiming,
  /**
   * C-988 (ADR 0013 §8): whose "needs me" the filter and count mean. A
   * member counts cards with an item it may handle; an observer none.
   */
  viewerRole: "owner" | "member" | "observer" = "owner",
  /**
   * C-1110: the viewer's granted projects (undefined: every project, the
   * administrator); an ungranted other end of a link is its number only.
   */
  visible?: ReadonlySet<string>,
) {
  const needsKey =
    viewerRole === "owner"
      ? "needs_me"
      : viewerRole === "member"
        ? "needs_member"
        : null;
  // One segment may cover several stretches; each is reported once, summed.
  const spent = new Map<string, number>();
  const time = <T>(
    stage: (typeof CARDS_QUERY_SEGMENTS)[number],
    read: () => T,
  ): T => {
    if (!recordTiming) return read();
    const start = performance.now();
    try {
      return read();
    } finally {
      spent.set(stage, (spent.get(stage) ?? 0) + performance.now() - start);
    }
  };
  const params = url.searchParams;
  const filter = parseCardFilter(params.get("filter"));
  const board = params.get("mode") === "board";
  const limit = pageLimit(params.get("limit"), board ? "board" : "cards");
  const sort = params.get("sort") || "id";
  if (!["id", "priority", "updated"].includes(sort))
    throw new HttpRejection(400, "validation_failed", "卡片排序无效");
  const selectedStatuses = (params.get("status") || "")
    .split(",")
    .filter(Boolean);
  if (selectedStatuses.some((s) => !cardLanes.includes(s)))
    throw new HttpRejection(400, "validation_failed", "卡片状态无效");
  const requestedPage = Number(params.get("page") || 1);
  if (!Number.isSafeInteger(requestedPage) || requestedPage < 1)
    throw new HttpRejection(400, "validation_failed", "页码无效");
  const makeScope = (laneStatuses: string[]) =>
    JSON.stringify([
      project,
      "cards",
      filter,
      sort,
      laneStatuses,
      params.get("q") || "",
      params.get("role") || "",
      params.get("next") || "",
      params.get("overview") || "",
      params.get("template") || "",
      params.get("parent") || "",
      params.get("experiment") || "",
      params.get("link") || "",
    ]);
  const scope = makeScope(selectedStatuses);
  const cursor = decodeCursor(params.get("cursor"), scope);
  if (cursor && (cursor.length !== 2 || typeof cursor[1] !== "number"))
    throw new HttpRejection(400, "validation_failed", "卡片游标无效");
  const read = (tx: ReadRepositories) => {
    const active = time("read_query_selectors", () =>
      cardSelectors(tx, project),
    );
    const derived = JSON.stringify(active);
    // TEXT affinity lets SQLite index this materialized lookup instead of scanning
    // every derived row for every card (including each board lane).
    const withDerived = `WITH derived AS MATERIALIZED (
      SELECT CAST(json_extract(value, '$.id') AS TEXT) AS id, value FROM json_each(?)
    ) `;
    const fromCards = "cards c LEFT JOIN derived ON derived.id = c.id";
    const effectiveStatus =
      "COALESCE(json_extract(derived.value, '$.status'), json_extract(c.doc, '$.status'))";
    // The lane a card is filtered, counted and paged by (C-869).
    const cardLane = `CASE WHEN json_type(c.doc, '$.story') = 'object' AND ${effectiveStatus} NOT IN ('done','cancelled') THEN '${STORY_LANE}' ELSE ${effectiveStatus} END`;
    const queue = time("read_query_queue", () => readWorkbenchQueue(store, tx));
    const where = ["c.project_id = ?"];
    const args: SQLInputValue[] = [project];
    if (selectedStatuses.length) {
      where.push(inIds(cardLane));
      args.push(JSON.stringify(selectedStatuses));
    }
    const q = (params.get("q") || "").trim().toLowerCase();
    if (q) {
      where.push(
        "instr(lower(c.id || ' ' || json_extract(c.doc, '$.title')), ?) > 0",
      );
      args.push(q);
    }
    const cardsList = () => [tx.cards.list(project)];
    const templateIndex = time("read_query_lanes", () =>
      perLists(
        tx,
        () => [tx.cards.list(project), tx.card_templates.list(project)],
        ["templates", project],
        () => templateFilterIndex(store, tx, project),
      ),
    );
    const template = params.get("template") || "";
    if (template) {
      where.push(inIds(templateKeySql));
      args.push(JSON.stringify(templateIndex.keys.get(template) ?? []));
    }
    // C-1086: done builtin experiments by ending, as `cardOutcome` reads them.
    const doc = (path: string) => `json_extract(c.doc, '$.${path}')`;
    const finishedExperiment = `(${effectiveStatus} = 'done' AND ${inIds(templateKeySql)})`;
    const notAdopted = `json_type(c.doc, '$.adoption') IS NULL`;
    const normallyDone = `COALESCE(${doc("resolution")}, 'done') = 'done'`;
    const supersededExperiment = `(${finishedExperiment} AND ${notAdopted} AND ${doc("resolution")} = 'superseded' AND ${doc("superseded_by")} IS NOT NULL)`;
    const experimentOutcomes: Record<string, string> = {
      pending: `(${finishedExperiment} AND ${notAdopted} AND ${normallyDone} AND json_type(c.doc, '$.abandoned') IS NULL)`,
      adopted: `(${finishedExperiment} AND json_type(c.doc, '$.adoption') = 'object')`,
      abandoned: `(${finishedExperiment} AND ${notAdopted} AND ((${normallyDone} AND json_type(c.doc, '$.abandoned') = 'object') OR ${doc("resolution")} = 'wontdo'))`,
      superseded: supersededExperiment,
    };
    const experimentKeys = JSON.stringify(
      templateIndex.keys.get(EXPERIMENT_TEMPLATE_ID) ?? [],
    );
    const experiment = params.get("experiment") || "";
    if (experiment) {
      const condition = experimentOutcomes[experiment];
      if (!condition)
        throw new HttpRejection(400, "validation_failed", "实验筛选条件无效");
      where.push(condition);
      args.push(experimentKeys);
    }
    // C-1110: cards with a cross-project link (either way), or with a blocked
    // or cancelled other end this viewer may see.
    const crossProject = time("read_query_scope", () =>
      crossProjectPageLinks(store, project, visible),
    );
    const link = params.get("link") || "";
    if (link) {
      if (link !== "any" && link !== "trouble")
        throw new HttpRejection(400, "validation_failed", "关联筛选条件无效");
      where.push(inIds("c.id"));
      args.push(
        JSON.stringify([
          ...(link === "any" ? crossProject.linked : crossProject.troubled()),
        ]),
      );
    }
    const role = params.get("role");
    if (role) {
      where.push(
        "EXISTS (SELECT 1 FROM work_items w WHERE w.project_id = c.project_id AND w.card_id = c.id AND json_extract(w.doc, '$.role_id') = ?)",
      );
      args.push(role);
    }
    // C-879: one story card and its children (stories are two levels deep).
    const parent = params.get("parent") || "";
    if (parent) {
      where.push("(c.id = ? OR json_extract(c.doc, '$.parent_card_id') = ?)");
      args.push(parent, parent);
    }
    const next = params.get("next") || "";
    const overview = params.get("overview") || "";
    if (
      (next && !["human", "agent", "none"].includes(next)) ||
      (overview &&
        !["human", "agent", "progress", "review", "blocked"].includes(overview))
    )
      throw new HttpRejection(400, "validation_failed", "卡片筛选条件无效");
    if (filter !== "all" || next || overview) {
      const eligible = active.filter(
        (c) =>
          (filter === "all" ||
            (filter === "needs_me"
              ? needsKey !== null && Boolean(c[needsKey])
              : Boolean(c.agent))) &&
          (!next ||
            (c.human ? "human" : c.agent ? "agent" : "none") === next) &&
          (!overview ||
            (overview === "human"
              ? Boolean(c.human)
              : overview === "agent"
                ? Boolean(c.agent)
                : overview === "progress"
                  ? !c.held && c.status === "in_progress"
                  : overview === "review"
                    ? !c.held && ["review", "awaiting_merge"].includes(c.status)
                    : Boolean(c.blocked))),
      );
      where.push(
        `(${inIds("c.id")}${filter === "all" && next === "none" && !overview ? " OR json_extract(c.doc, '$.status') IN ('done','cancelled')" : ""})`,
      );
      args.push(JSON.stringify(eligible.map((c) => c.id)));
    }
    const updated =
      "COALESCE((SELECT MAX(json_extract(e.doc, '$.created_at')) FROM events e WHERE e.project_id = c.project_id AND e.card_id = c.id), json_extract(c.doc, '$.created_at'))";
    const numericId = "CAST(substr(c.id, 3) AS INTEGER)";
    const key =
      sort === "id"
        ? numericId
        : sort === "priority"
          ? "json_extract(c.doc, '$.priority')"
          : updated;
    const order =
      sort === "id"
        ? `${key} ASC`
        : sort === "priority"
          ? `${key} DESC, ${numericId} ASC`
          : `${key} DESC, ${numericId} DESC`;
    const countSql = `${withDerived}SELECT count(*) AS total,
      COALESCE(sum(json_extract(derived.value, '$.${needsKey ?? "none"}')), 0) AS needs_me,
      COALESCE(sum(json_extract(derived.value, '$.agent')), 0) AS agent
      FROM ${fromCards} WHERE c.project_id = ?`;
    const countRow = time("read_query_lanes", () =>
      perLists(tx, cardsList, [countSql, derived, project], () =>
        store.database.prepare(countSql).get(derived, project),
      ),
    );
    const counts = {
      total: Number(countRow?.total ?? 0),
      needs_me: Number(countRow?.needs_me ?? 0),
      agent: Number(countRow?.agent ?? 0),
    };
    const predicate = where.join(" AND ");
    // C-1086: the board folds replaced experiment versions (not held ones).
    const totalsSql = `${withDerived}SELECT ${cardLane} AS status, count(*) AS n, sum(CASE WHEN json_type(c.doc, '$.hold') = 'object' THEN 1 ELSE 0 END) AS held, sum(CASE WHEN json_type(c.doc, '$.hold') IS NOT 'object' AND ${supersededExperiment} THEN 1 ELSE 0 END) AS superseded FROM ${fromCards} WHERE ${predicate} GROUP BY ${cardLane}`;
    // The role filter reads work items too.
    const totals = time("read_query_lanes", () =>
      perLists(
        tx,
        () => [tx.cards.list(project), tx.work_items.list(project)],
        [totalsSql, derived, experimentKeys, args],
        () =>
          store.database
            .prepare(totalsSql)
            .all(derived, experimentKeys, ...args),
      ),
    );
    const total = totals.reduce((n, r) => n + Number(r.n), 0);
    const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / limit)));
    const lanes: Record<
      string,
      {
        total: number;
        held_total: number;
        superseded_total: number;
        next_cursor: string | null;
      }
    > = {};
    const selected: {
      id: string;
      updated_at: string;
      key: string | number;
      number: number;
    }[] = [];
    const requestedIds = params.get("ids")?.split(",").filter(Boolean);
    if (requestedIds && requestedIds.length > READ_LIMITS.changedCards)
      throw new HttpRejection(
        400,
        "validation_failed",
        "变化卡片过多，请刷新当前页",
      );
    const load = (lane?: string) => {
      const conditions = [...where];
      const bound = [...args];
      if (lane) {
        conditions.push(`${cardLane} = ?`);
        bound.push(lane);
      }
      if (requestedIds) {
        conditions.push(inIds("c.id"));
        bound.push(JSON.stringify(requestedIds));
      }
      if (cursor) {
        if (sort === "id") {
          conditions.push(`${numericId} > ?`);
          bound.push(cursor[1] as number);
        } else {
          conditions.push(
            `(${key} < ? OR (${key} = ? AND ${numericId} ${sort === "priority" ? ">" : "<"} ?))`,
          );
          bound.push(
            cursor[0] as SQLInputValue,
            cursor[0] as SQLInputValue,
            cursor[1] as number,
          );
        }
      }
      const rows = store.database
        .prepare(
          `${withDerived}SELECT c.id, ${updated} AS updated_at, ${key} AS key, ${numericId} AS number FROM ${fromCards} WHERE ${conditions.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`,
        )
        .all(
          derived,
          ...bound,
          requestedIds ? READ_LIMITS.changedCards : limit + 1,
          board || cursor || requestedIds ? 0 : (page - 1) * limit,
        ) as typeof selected;
      publish(rows, lane);
    };
    const publish = (rows: typeof selected, lane?: string) => {
      const visible = requestedIds ? rows : rows.slice(0, limit);
      selected.push(...visible);
      const last = visible.at(-1);
      if (lane)
        lanes[lane] = {
          total: Number(totals.find((r) => r.status === lane)?.n ?? 0),
          held_total: Number(totals.find((r) => r.status === lane)?.held ?? 0),
          superseded_total: Number(
            totals.find((r) => r.status === lane)?.superseded ?? 0,
          ),
          next_cursor:
            rows.length > limit && last
              ? encodeCursor(makeScope([lane]), [last.key, last.number])
              : null,
        };
    };
    /**
     * C-949: a board's first page of every lane in one statement. Each lane
     * query above evaluates the lane of every card of the project again (with
     * the derived JSON), which made the lanes most of the SQL time; a window
     * per lane returns the same rows in the same order.
     */
    const loadBoard = (wanted: readonly string[]) => {
      const rank =
        sort === "id"
          ? "number ASC"
          : sort === "priority"
            ? "key DESC, number ASC"
            : "key DESC, number DESC";
      const rows = store.database
        .prepare(
          `${withDerived}SELECT id, updated_at, key, number, lane FROM (
            SELECT *, ROW_NUMBER() OVER (PARTITION BY lane ORDER BY ${rank}) AS rank FROM (
              SELECT c.id AS id, ${updated} AS updated_at, ${key} AS key, ${numericId} AS number, ${cardLane} AS lane
              FROM ${fromCards} WHERE ${where.join(" AND ")}
            ) WHERE ${inIds("lane")}
          ) WHERE rank <= ? ORDER BY lane, rank`,
        )
        .all(
          derived,
          ...args,
          JSON.stringify(wanted),
          limit + 1,
        ) as ((typeof selected)[number] & { lane: string })[];
      const byLane = new Map<string, typeof selected>();
      for (const { lane, ...row } of rows) {
        const list = byLane.get(lane);
        if (list) list.push(row);
        else byLane.set(lane, [row]);
      }
      for (const lane of wanted) publish(byLane.get(lane) ?? [], lane);
    };
    time("read_query_lanes", () => {
      const wanted = selectedStatuses.length ? selectedStatuses : cardLanes;
      if (board && !cursor && !requestedIds) loadBoard(wanted);
      else if (board) for (const lane of wanted) load(lane);
      else load();
    });
    const ids = selected.map((r) => r.id);
    let state = time("read_query_scope", () =>
      scopedCardState(store, tx, project, ids, {
        cardEventsFromLog: true,
        cachedEntities: true,
      }),
    );
    const timestamps = new Map(selected.map((r) => [r.id, r.updated_at]));
    // Legacy timeline attachments need their entry solely to establish ownership.
    const legacy = state.attachments.flatMap((a) =>
      !a.card_id && a.attach_to.kind === "timeline_entry"
        ? [a.attach_to.id]
        : [],
    );
    if (legacy.length)
      state = time("read_query_scope", () => ({
        ...state,
        timeline: store.database
          .prepare(
            `SELECT doc FROM timeline WHERE project_id = ? AND ${inIds("id")}`,
          )
          .all(project, JSON.stringify(legacy))
          .map((r) => JSON.parse(String(r.doc))),
      }));
    const views = time(
      "read_query_views",
      () =>
        new Map<string, CardListView>(
          cardListViews(
            state,
            timestamps,
            queue,
            readCardDependencies(store, tx, project, undefined, true),
            readMergeQueueState(tx, project),
            readPrecheckAttempts(store, project, missingPrecheckTargets(state)),
            new Set(ids),
          ).map((c) => [c.id, c]),
        ),
    );
    return time("read_query_extras", () => {
      // Same counting as the story detail: children by their stored status.
      // C-960: one pass over the project's cards for all of the page's
      // stories (two correlated scans per story made this grow with stories
      // × cards); a story without children still counts 0 of 0.
      const storyProgress = perLists(
        tx,
        cardsList,
        ["story_progress", project, ids],
        () => {
          const stories = store.database
            .prepare(
              `SELECT id FROM cards WHERE project_id = ? AND ${inIds("id")} AND json_type(doc, '$.story') = 'object'`,
            )
            .all(project, JSON.stringify(ids))
            .map((r) => String(r.id));
          const progress = new Map<string, StoryListProgress>(
            stories.map((id) => [id, { finished: 0, total: 0 }]),
          );
          if (stories.length)
            for (const r of store.database
              .prepare(
                `SELECT json_extract(doc, '$.parent_card_id') AS parent, count(*) AS total,
                  sum(json_extract(doc, '$.status') IN ('done','cancelled')) AS finished
                FROM cards WHERE project_id = ? AND json_extract(doc, '$.parent_card_id') IN (SELECT value FROM json_each(?))
                GROUP BY parent`,
              )
              .all(project, JSON.stringify(stories)))
              progress.set(String(r.parent), {
                finished: Number(r.finished),
                total: Number(r.total),
              });
          return progress as ReadonlyMap<string, StoryListProgress>;
        },
      );
      const cards = ids.flatMap((id) => {
        const c = views.get(id);
        if (!c) return [];
        const progress = storyProgress.get(id);
        const links = crossProject.of(id as CardId);
        return [
          {
            ...c,
            ...(progress ? { story_progress: progress } : {}),
            ...(links ? { cross_project: links } : {}),
          },
        ];
      });
      return {
        project_id: project,
        filter,
        counts,
        cards:
          params.get("view") === "summary" ? cards.map(cardSummary) : cards,
        server_filtered: true,
        // C-1110: the project is in a group or holds a link.
        ...(crossProject.column ? { cross_project_column: true } : {}),
        total_filtered: total,
        page,
        page_size: limit,
        lanes,
        roles: perLists(
          tx,
          () => [tx.work_items.list(project)],
          ["roles", project],
          () =>
            store.database
              .prepare(
                "SELECT DISTINCT json_extract(doc, '$.role_id') AS role FROM work_items WHERE project_id = ? ORDER BY role",
              )
              .all(project)
              .map((r) => String(r.role)),
        ),
        templates: templateIndex.options,
      };
    });
  };
  try {
    return transaction ? read(transaction) : store.uow.read(read);
  } finally {
    for (const [stage, ms] of spent) recordTiming?.(stage, ms);
  }
}
