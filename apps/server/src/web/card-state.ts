import type {
  CardId,
  CommandState,
  ProjectId,
  TimelineEntry,
} from "@cardigan/domain";
import {
  extractReferences,
  fullEventHistory,
  streamEventsBy,
} from "@cardigan/domain";
import { readRunQueue } from "@cardigan/host";
import { loadCommandState } from "@cardigan/mcp-server";
import type { ReadRepositories, Store } from "@cardigan/store";
import {
  missingPrecheckTargets,
  readPrecheckAttempts,
} from "./card-checking.js";
import { readCardDependencies } from "./card-dependencies.js";
import { crossProjectLinkResolver } from "./cross-project-links.js";
import { qualifiedReferenceResolver } from "./qualified-refs.js";
import { cardDetail, cardListViews } from "./read.js";
import { withSuggestionProgress } from "./sql-state.js";

/** Only collections used by card views; command-only activity/cursors stay out. */
function cardState(
  tx: ReadRepositories,
  project_id: ProjectId,
  card_id?: CardId,
): CommandState {
  const config = streamEventsBy(tx.events, project_id, undefined, "type", [
    "merge_queue_configured",
  ]).at(-1);
  if (config) {
    const state = loadCommandState(
      tx,
      project_id,
      {
        merge_gate_enabled: true,
        ...(config.payload
          ? {
              merge_queue: config.payload as unknown as NonNullable<
                NonNullable<CommandState["project_settings"]>["merge_queue"]
              >,
            }
          : {}),
      },
      // C-639: a closed card's own detail keeps its whole history.
      { targets: card_id ? [card_id] : [] },
    );
    // C-643: card views show the complete history, telemetry included.
    return { ...state, events: fullEventHistory(state.events) };
  }
  return {
    project_id,
    project_preferences: tx.project_preferences.list(project_id),
    cards: tx.cards.list(project_id),
    card_templates: tx.card_templates.list(project_id),
    employees: tx.employees.list(),
    members: tx.members.list(),
    legacy_human_member_id: tx.members.legacyHuman?.() ?? null,
    work_items: tx.work_items.list(project_id),
    assignments: tx.assignments.list(project_id),
    deliveries: tx.deliveries.list(project_id),
    reviews: tx.reviews.list(project_id),
    decisions: tx.decisions.list(project_id),
    human_actions: tx.human_actions.list(project_id),
    roles: [],
    runs: [],
    attachments: [],
    cursors: [],
    timeline: [],
    events: [],
  };
}

export function readCardList(store: Store, project_id: ProjectId) {
  return store.uow.read((tx) => {
    const state = cardState(tx, project_id);
    const attachments = tx.attachments.list(project_id);
    // The board counts legacy attachments via their entry when no card is set.
    const entryIds = new Set(
      attachments.flatMap((attachment) =>
        !attachment.card_id && attachment.attach_to.kind === "timeline_entry"
          ? [attachment.attach_to.id]
          : [],
      ),
    );
    const timeline = [...entryIds].flatMap((id) => {
      const entry = tx.timeline.get(project_id, id);
      return entry ? [entry] : [];
    });
    // Current card views also expose merge-check state; retain only those facts.
    const events = store.database
      .prepare(
        "SELECT doc FROM events WHERE project_id = ? AND type IN " +
          "('run_started', 'delivery_submitted', 'precheck_queued', 'precheck_started', 'precheck_finished', 'merge_check_queued', 'merge_check_started', 'merge_check_finished', 'merge_check_requeued')",
      )
      .all(project_id)
      .map(
        (row) =>
          JSON.parse(row.doc as string) as CommandState["events"][number],
      );
    // Aggregate update timestamps in SQLite instead of transferring and parsing
    // every event payload (including delivery evidence).
    const rows = store.database
      .prepare(
        "SELECT card_id, MAX(json_extract(doc, '$.created_at')) AS updated_at " +
          "FROM events WHERE project_id = ? AND card_id IS NOT NULL GROUP BY card_id",
      )
      .all(project_id) as { card_id: string; updated_at: string }[];
    return cardListViews(
      {
        ...state,
        runs: tx.runs.list(project_id),
        attachments,
        timeline,
        events: state.events.length ? state.events : events,
      },
      new Map(rows.map((row) => [row.card_id, row.updated_at])),
      readRunQueue(store, tx),
      readCardDependencies(store, tx, project_id),
    );
  });
}

export function readCardDetail(
  store: Store,
  project_id: ProjectId,
  card_id: CardId,
  options: Parameters<typeof cardDetail>[2] = {},
) {
  return store.uow.read((tx) => {
    const state = cardState(tx, project_id, card_id);
    const card = state.cards.find((c) => c.id === card_id);
    if (!card) return undefined;
    const timeline = store.database
      .prepare(
        "SELECT doc FROM timeline WHERE project_id = ? AND card_id = ? ORDER BY event_seq",
      )
      .all(project_id, card_id)
      .map((row) => JSON.parse(row.doc as string) as TimelineEntry);
    // Preserve cross-card entry links without loading every timeline body.
    const references = extractReferences(
      [
        card.title,
        card.goal,
        ...card.acceptance_criteria,
        ...card.out_of_scope,
        ...timeline.map((entry) => entry.body),
      ].join("\n"),
    );
    const entryIds = new Set(timeline.map((entry) => entry.id));
    for (const ref of references) {
      if (ref.kind !== "timeline_entry" || entryIds.has(ref.id)) continue;
      const entry = tx.timeline.get(project_id, ref.id);
      if (entry) timeline.push(entry);
    }
    const events = tx.events.listAfter(project_id, card_id, 0);
    // Preserve upload dates and auto-merge schedules for cross-card relations.
    const relatedEvents = store.database
      .prepare(
        "SELECT doc FROM events WHERE project_id = ? AND (type IN " +
          "('attachment_uploaded', 'decision_requested', 'decision_resolved', 'decision_provisionally_resolved') OR " +
          "(json_extract(doc, '$.payload.decision_id') = ? AND type GLOB 'decision_*')) AND stream <> ? ORDER BY stream, seq",
      )
      .all(
        project_id,
        card.source.kind === "decision" ? card.source.decision_id : null,
        card_id,
      )
      .map(
        (row) =>
          JSON.parse(row.doc as string) as CommandState["events"][number],
      );
    const detailState = withSuggestionProgress(store, {
      ...state,
      runs: tx.runs.list(project_id),
      attachments: tx.attachments.list(project_id),
      timeline,
      events: state.events.length
        ? state.events
        : [...events, ...relatedEvents],
    });
    return cardDetail(detailState, card_id, {
      qualifiedReferences: qualifiedReferenceResolver(store),
      crossProjectLinks: crossProjectLinkResolver(store),
      ...options,
      dependencyState: readCardDependencies(store, tx, project_id),
      precheckEvents: readPrecheckAttempts(
        store,
        project_id,
        missingPrecheckTargets(detailState),
      ),
    });
  });
}
