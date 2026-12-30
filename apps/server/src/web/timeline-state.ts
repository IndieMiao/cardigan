import type { SQLInputValue } from "node:sqlite";
import type { CardId, ProjectId, TimelineEntry } from "@cardigan/domain";
import { storyProgress } from "@cardigan/domain";
import { timeRead } from "@cardigan/mcp-server";
import type { Store } from "@cardigan/store";
import {
  missingPrecheckTargets,
  readPrecheckAttempts,
} from "./card-checking.js";
import { readCardDependencies } from "./card-dependencies.js";
import { crossProjectLinkResolver } from "./cross-project-links.js";
import { HttpRejection } from "./http.js";
import { readMergeQueueState } from "./merge-queue-state.js";
import { decodeCursor, encodeCursor, pageLimit } from "./pagination.js";
import { qualifiedReferenceResolver } from "./qualified-refs.js";
import { cardDetail } from "./read.js";
import {
  inIds,
  readDocs,
  type ScopedCardStateOptions,
  scopedCardState,
  withReferences,
  withSuggestionProgress,
} from "./sql-state.js";

/** C-1007: entries one `section=timeline&entries=…` read may name. */
export const MAX_TIMELINE_LOOKUP_ENTRIES = 100;

/**
 * C-1007: the entry numbers a timeline lookup read names; undefined when the
 * read names none (the paged window and older clients' whole lookups).
 */
export function timelineLookupEntries(
  params: URLSearchParams,
): readonly string[] | undefined {
  const raw = params.get("entries");
  if (raw === null || params.get("section") !== "timeline") return undefined;
  const ids = [...new Set(raw.split(",").filter(Boolean))];
  if (
    !ids.length ||
    ids.length > MAX_TIMELINE_LOOKUP_ENTRIES ||
    ids.some((id) => id.length > 200)
  )
    throw new HttpRejection(400, "validation_failed", "时间线条目编号无效");
  return ids;
}

/** C-1005: how the detail reads its scope; the board's cached path by default. */
const DETAIL_SCOPE: ScopedCardStateOptions = {
  cardEventsFromLog: true,
  cachedEntities: true,
};

export function readPagedCard(
  store: Store,
  project: ProjectId,
  cardId: CardId,
  url: URL,
  readOptions: Parameters<typeof cardDetail>[2] & {
    /**
     * C-1005: the scope read options. Only comparison tests pass `{}` (the
     * SQL-only read every detail used before) to check the default against.
     */
    readonly scope?: ScopedCardStateOptions;
    /**
     * C-1005: load suggestion progress for every decision in the scope (as
     * before), not only for the decisions this card shows. Tests only.
     */
    readonly allSuggestions?: boolean;
  } = {},
) {
  const {
    scope: scopeOptions = DETAIL_SCOPE,
    allSuggestions = false,
    ...options
  } = readOptions;
  const params = url.searchParams;
  const limit = pageLimit(params.get("limit"), "timeline");
  const type = params.get("type") || "";
  const author = params.get("author") || "";
  const scope = JSON.stringify([project, "timeline", cardId, type, author]);
  const lookupEntries = timelineLookupEntries(params);
  const before = decodeCursor(params.get("before"), scope);
  if (
    before &&
    (before.length !== 1 || typeof before[0] !== "number" || before[0] < 1)
  )
    throw new HttpRejection(400, "validation_failed", "时间线游标无效");
  return store.uow.read((tx) => {
    const timed = <T>(stage: string, fn: () => T) =>
      timeRead(options?.recordTiming, stage, fn);
    // C-1005: the board's path (C-960/C-964/C-973): the closure from the
    // cached collections in one round, the cached documents instead of
    // parsing every scope row again, and the cards' own events from the
    // decoded log. A card linked to most of its project used to read and
    // parse its whole closure again for each round (1.3 s in production).
    let state = timed("sql_state", () =>
      scopedCardState(store, tx, project, [cardId], scopeOptions),
    );
    const card = state.cards.find((c) => c.id === cardId);
    if (!card) return undefined;
    const where = ["project_id = ?", "card_id = ?"];
    const args: SQLInputValue[] = [project, cardId];
    if (type) {
      where.push(
        "CASE WHEN json_extract(doc, '$.type') LIKE 'decision_%' THEN 'decision' WHEN json_extract(doc, '$.type') IN ('system','status_change') THEN 'system' ELSE json_extract(doc, '$.type') END = ?",
      );
      args.push(type);
    }
    if (author) {
      where.push(
        // C-987 (plan appendix D): `human:M-n` is a person like the legacy `human`.
        "CASE WHEN json_extract(doc, '$.author') = 'human' OR json_extract(doc, '$.author') LIKE 'human:%' THEN 'human' WHEN json_extract(doc, '$.author') = 'system' THEN 'system' WHEN json_extract(doc, '$.author') IN (SELECT 'assignment:' || id FROM assignments WHERE project_id = ? AND json_extract(doc, '$.role_id') = 'pm') THEN 'pm' ELSE 'agent' END = ?",
      );
      args.push(project, author);
    }
    // C-774: every SQL step of the detail is timed, so a slow read is
    // attributable from the request log alone.
    const timelineStarted = performance.now();
    const total = Number(
      store.database
        .prepare(
          "SELECT count(*) AS n FROM timeline WHERE project_id = ? AND card_id = ?",
        )
        .get(project, cardId)?.n ?? 0,
    );
    if (before) {
      where.push("event_seq < ?");
      args.push(before[0] as number);
    }
    const anchor = params.get("at");
    if (anchor && !before) {
      const queries: [string, string][] = [
        ["entry-", "id"],
        ["delivery-", "json_extract(doc, '$.delivery_id')"],
        ["decision-", "json_extract(doc, '$.decision_id')"],
        ["human-action-", "json_extract(doc, '$.human_action_id')"],
      ];
      let target: { event_seq: number } | undefined;
      for (const [prefix, column] of queries) {
        if (anchor.startsWith(prefix))
          target = store.database
            .prepare(
              `SELECT event_seq FROM timeline WHERE project_id = ? AND card_id = ? AND ${column} = ? ORDER BY event_seq LIMIT 1`,
            )
            .get(project, cardId, anchor.slice(prefix.length)) as typeof target;
      }
      if (anchor.startsWith("review-")) {
        const review = state.reviews.find((r) => r.id === anchor.slice(7));
        if (review)
          target = store.database
            .prepare(
              "SELECT event_seq FROM timeline WHERE project_id = ? AND card_id = ? AND json_extract(doc, '$.type') = 'review' AND json_extract(doc, '$.run_id') = ? AND json_extract(doc, '$.work_item_id') = ? ORDER BY event_seq LIMIT 1",
            )
            .get(
              project,
              cardId,
              review.run_id,
              review.work_item_id,
            ) as typeof target;
      }
      // Anchor windows stay bounded, including a target hidden by a filter.
      if (target) {
        where.splice(2, where.length, "event_seq <= ?");
        args.splice(2, args.length, target.event_seq);
      }
    }
    // C-1007: a lookup read takes exactly the entries it names, this card's.
    const rows = (
      lookupEntries
        ? store.database
            .prepare(
              `SELECT doc FROM timeline WHERE project_id = ? AND card_id = ? AND ${inIds("id")} ORDER BY event_seq DESC`,
            )
            .all(project, cardId, JSON.stringify(lookupEntries))
        : store.database
            .prepare(
              `SELECT doc FROM timeline WHERE ${where.join(" AND ")} ORDER BY event_seq DESC LIMIT ?`,
            )
            .all(...args, limit + 1)
    ).map((r) => JSON.parse(String(r.doc)) as TimelineEntry);
    const entries = lookupEntries ? rows : rows.slice(0, limit);
    const conclusions = store.database
      .prepare(
        "SELECT doc FROM timeline WHERE project_id = ? AND card_id = ? AND json_extract(doc, '$.type') IN ('review', 'decision_resolved') AND json_extract(doc, '$.retracted') = 0 ORDER BY event_seq DESC LIMIT 3",
      )
      .all(project, cardId)
      .map((r) => JSON.parse(String(r.doc)) as TimelineEntry);
    options?.recordTiming?.(
      "timeline_sql",
      performance.now() - timelineStarted,
    );
    state = {
      ...state,
      timeline: [
        ...new Map([...entries, ...conclusions].map((e) => [e.id, e])).values(),
      ],
    };
    const referenced = state;
    state = timed("references_sql", () =>
      withReferences(
        store,
        referenced,
        [
          card.title,
          card.goal,
          ...card.acceptance_criteria,
          ...card.out_of_scope,
          ...referenced.timeline.map((e) => e.body),
        ].join("\n"),
      ),
    );
    const suggested = state;
    // C-1005: only the decisions the detail shows (those that affect this
    // card, its merge confirmations among them) render suggestion progress.
    // The scope's other decisions only added their cards' comments, timeline
    // entries and authors, which nothing on this card reads (3.4k events and
    // 3.4k entries for SEN-C-741's 330-card scope).
    const ownItems = new Set(
      suggested.work_items.flatMap((w) => (w.card_id === cardId ? [w.id] : [])),
    );
    state = timed("suggestion_sql", () =>
      withSuggestionProgress(
        store,
        suggested,
        allSuggestions
          ? undefined
          : (q) =>
              q.card_id === cardId ||
              q.affected_cards.includes(cardId) ||
              q.affected_work_items.some((id) => ownItems.has(id)),
      ),
    );
    const eventsStarted = performance.now();
    const pageEvents = readDocs(
      store,
      project,
      "events",
      `card_id = ? AND ${inIds("seq")}`,
      [
        cardId,
        JSON.stringify(
          state.timeline
            .filter((e) => e.card_id === cardId)
            .map((e) => e.event_seq),
        ),
      ],
    );
    state = {
      ...state,
      events: [
        ...new Map(
          [...state.events, ...pageEvents].map((e) => [e.id, e]),
        ).values(),
      ].sort(
        (a, b) =>
          (a.card_id ?? "").localeCompare(b.card_id ?? "") || a.seq - b.seq,
      ),
    };
    const updatedAt = String(
      store.database
        .prepare(
          "SELECT MAX(json_extract(doc, '$.created_at')) AS at FROM events WHERE project_id = ? AND card_id = ?",
        )
        .get(project, cardId)?.at ?? card.created_at,
    );
    const last = entries.at(-1);
    // Legacy attachments have no card_id. Read only their ownership metadata,
    // independently of the visible timeline window and its filters.
    const attachmentEntryCards = new Map(
      store.database
        .prepare(
          `SELECT id, card_id FROM timeline WHERE project_id = ? AND ${inIds("id")}`,
        )
        .all(
          project,
          JSON.stringify(
            state.attachments.flatMap((a) =>
              !a.card_id && a.attach_to.kind === "timeline_entry"
                ? [a.attach_to.id]
                : [],
            ),
          ),
        )
        .map((row) => [String(row.id), String(row.card_id) as CardId] as const),
    );
    options?.recordTiming?.("events_sql", performance.now() - eventsStarted);
    const dependencyState = timed("dependency_sql", () =>
      readCardDependencies(
        store,
        tx,
        project,
        new Set(state.cards.map((c) => c.id)),
      ),
    );
    const mergeState = timed("merge_queue_sql", () =>
      readMergeQueueState(tx, project, { card, state }),
    );
    const precheckEvents = timed("precheck_sql", () =>
      readPrecheckAttempts(store, project, missingPrecheckTargets(state)),
    );
    return timed("assemble", () =>
      cardDetail(state, cardId, {
        precheckEvents,
        qualifiedReferences: qualifiedReferenceResolver(store),
        crossProjectLinks: crossProjectLinkResolver(store),
        ...(card.story
          ? {
              storyProgress: storyProgress(
                tx.cards
                  .list(project)
                  .filter((c) => c.parent_card_id === card.id),
                card,
              ),
            }
          : {}),
        dependencyState,
        mergeState,
        ...options,
        overviewOnly: params.get("section") === "overview",
        updatedAt,
        attachmentEntryCards,
        timelineEntries: entries,
        conclusionEntries: conclusions,
        timelineTotal: total,
        timelineNextCursor:
          !lookupEntries && rows.length > limit && last
            ? encodeCursor(scope, [last.event_seq])
            : null,
      }),
    );
  });
}
