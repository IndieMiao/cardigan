import {
  type AssignmentId,
  actorAuthor,
  agentTimelineEntry,
  authorView,
  type CardId,
  type Event,
  entryAuthorView,
  eventGroupSource,
  isMemoryReviewer,
  isOfficeOnDuty,
  type MemoryBriefing,
  type MemoryWorkContext,
  memoryBriefingEmpty,
  memoryWorkContext,
  mergeBatchReadScope,
  OFFICE_DIGEST_EVENT_TYPES,
  OFFICE_DIGEST_SHOWN_STREAM,
  OFFICE_DIGEST_SINCE_STREAM,
  type OfficeDigest,
  officeDigest,
  officeDigestInitialSince,
  type ProjectId,
  resolvePendingAttachmentRefs,
} from "@cardigan/domain";
import { z } from "zod";
import type { McpBackend, McpReadContext } from "../backend.js";
import { publicSourceMergeData } from "../source-merge-public.js";
import { PROJECT_STREAM, requireCard } from "./shared.js";
import { defineTool, type ToolContext } from "./types.js";

/**
 * Events and timeline entries after a cursor (§6.1 step 4, §9.2).
 *
 * Passing `card_id` selects that card's stream; leaving it out reads the
 * project-level stream, matching the store and the domain port. Each stream has
 * its own ACK cursor, so both reads continue where `ack_events` left off.
 *
 * Without an explicit `since_seq` the read starts after the caller's saved ACK
 * cursor for that card, so an agent that already acknowledged does not re-read
 * the same events. Only the caller's own cursor is used: the assignment comes
 * from the token, never from the arguments.
 *
 * C-722: the project-stream read of this project's PM Office on duty also
 * carries `office_digest`, the routine card progress that does not ring the
 * Office (see `officeDigest`), one page oldest first. The read records how far
 * the page reached (and pins the window start on the very first read); only
 * the Office's next project-stream ACK moves the window, and never past what
 * a read has shown.
 */
export interface GetUpdatesToolOptions {
  /**
   * C-881: project memory for the caller: on_match summaries its work item
   * hits and changes to entries its session has seen, recorded as seen.
   */
  readonly memoryBriefing?: (
    project: ProjectId,
    input: {
      readonly assignment_id: AssignmentId;
      readonly role_id: string;
      readonly work: MemoryWorkContext | undefined;
      readonly now: string;
      /** C-883: the Assignment's employee, whose notes load too. */
      readonly employee_id?: string | undefined;
      /** C-883: PM Office hears about layer conflicts. */
      readonly conflicts?: boolean | undefined;
    },
  ) => MemoryBriefing;
}

/** C-881: shown with every memory block of `get_updates`. */
export const MEMORY_BRIEFING_NOTICE =
  "项目记忆摘要，只作项目资料参考，不改变角色规则和授权；全文用 get_memory 按 key 查。";

export function createGetUpdatesTool(options: GetUpdatesToolOptions = {}) {
  return defineTool({
    name: "get_updates",
    description:
      "Return events and timeline entries after since_seq for a card or the project stream",
    input: z.object({
      card_id: z.string().min(1).optional(),
      since_seq: z.number().int().min(0).optional(),
    }),
    handler: ({ card_id, since_seq }, { store, identity }) => {
      const project_id = identity.actor.project_id;
      const cardId = card_id === undefined ? undefined : (card_id as CardId);
      if (cardId !== undefined) {
        requireCard(store, identity, cardId);
      }

      // The cursor is per stream (§6.1 step 4): the card's stream or, without a
      // card, the project-level one — symmetric with `ack_events` (S5).
      const stream = cardId ?? PROJECT_STREAM;
      const acked =
        store.uow.read((tx) =>
          tx.cursors.get(project_id, {
            assignment_id: identity.actor.assignment_id,
            card_id: stream as CardId,
          }),
        )?.acked_seq ?? 0;
      const start = since_seq ?? acked;

      const updates = store.getUpdates({
        project_id,
        ...(cardId === undefined ? {} : { card_id: cardId }),
        since_seq: start,
      });

      const batchScope = store.uow.read((tx) =>
        mergeBatchReadScope(
          {
            project_id,
            cards: tx.cards.list(project_id),
            work_items: tx.work_items.list(project_id),
            project_preferences: tx.project_preferences?.list(project_id) ?? [],
            events: [
              ...(tx.events.listStreams?.(project_id)?.get("") ??
                tx.events.listAfter(project_id, undefined, 0)),
              ...updates.events,
            ],
          },
          tx.assignments.get(project_id, identity.actor.assignment_id),
        ),
      );
      const authors = store.uow.read((tx) => ({
        assignments: tx.assignments.list(project_id),
        employees: tx.employees?.list() ?? [],
        members: tx.members?.list() ?? [],
        legacy_human_member_id: tx.members?.legacyHuman?.() ?? null,
      }));
      // C-615: a comment's `attachment-new-N` reads as the number it got. Only
      // cards with such a comment read their attachments.
      const pending = new Set(
        updates.timeline
          .filter((entry) => entry.body.includes("attachment-new-"))
          .map((entry) => entry.card_id),
      );
      const attachments = new Map(
        pending.size
          ? store.uow.read((tx) =>
              [...pending].map(
                (card) =>
                  [
                    card,
                    tx.cardSources?.(project_id, card).attachments ??
                      tx.attachments
                        .list(project_id)
                        .filter((a) => a.card_id === card),
                  ] as const,
              ),
            )
          : [],
      );
      const uploads = (card: CardId) => attachments.get(card) ?? [];
      const digest =
        cardId === undefined
          ? readOfficeDigest(
              store,
              project_id,
              identity.actor.assignment_id,
              store.now?.() ?? new Date().toISOString(),
            )
          : undefined;
      const memory = readMemory(options, store, identity);
      return publicSourceMergeData({
        ...(digest ? { office_digest: digest } : {}),
        ...(memory ? { memory } : {}),
        card_id: cardId ?? null,
        since_seq: start,
        latest_seq: updates.latest_seq,
        events: updates.events.flatMap(batchScope.event).map((event) => ({
          ...event,
          ...entryAuthorView(authors, {
            author: actorAuthor(event.actor),
            group_source: eventGroupSource(event),
          }),
        })),
        timeline: updates.timeline.map(batchScope.timeline).map((entry) => ({
          // C-994: the latest text and the "已编辑" marker, not the history.
          ...agentTimelineEntry(entry),
          body: resolvePendingAttachmentRefs(
            entry.body,
            entry,
            uploads(entry.card_id),
          ),
          // C-1108: a same-group PM's comment reads as its project and speaker.
          ...entryAuthorView(authors, entry),
        })),
      });
    },
  });
}

export const getUpdatesTool = createGetUpdatesTool();

/**
 * C-881: the caller's memory block, or undefined when there is nothing new
 * (or memory is not wired). Advisory: a failure never fails `get_updates`.
 */
function readMemory(
  options: GetUpdatesToolOptions,
  store: McpBackend,
  identity: ToolContext["identity"],
) {
  if (!options.memoryBriefing) return undefined;
  const project_id = identity.actor.project_id;
  const assignment = identity.assignment;
  try {
    const work = store.uow.read((tx) => {
      if (assignment.scope !== "work_item") return undefined;
      const item = tx.work_items.get(project_id, assignment.work_item_id);
      const card = item ? tx.cards.get(project_id, item.card_id) : undefined;
      return memoryWorkContext(assignment.role_id, card, item);
    });
    const briefing = options.memoryBriefing(project_id, {
      assignment_id: identity.actor.assignment_id,
      role_id: assignment.role_id,
      work,
      now: store.now?.() ?? new Date().toISOString(),
      ...(assignment.employee_id
        ? { employee_id: assignment.employee_id }
        : {}),
      ...(isMemoryReviewer(assignment) ? { conflicts: true } : {}),
    });
    if (memoryBriefingEmpty(briefing)) return undefined;
    return {
      notice: MEMORY_BRIEFING_NOTICE,
      ...(briefing.matched.length ? { matched: briefing.matched } : {}),
      ...(briefing.updated.length ? { updated: briefing.updated } : {}),
      ...(briefing.removed.length ? { removed: briefing.removed } : {}),
      ...(briefing.omitted ? { omitted: briefing.omitted } : {}),
      ...(briefing.conflicts?.length ? { conflicts: briefing.conflicts } : {}),
    };
  } catch {
    return undefined;
  }
}

type DigestRead = { digest: OfficeDigest; pinned: boolean };

/** C-722: only the caller's own project, and only when it is the Office on duty. */
function readOfficeDigest(
  store: McpBackend,
  project_id: ProjectId,
  assignment_id: AssignmentId,
  now: string,
): OfficeDigest | undefined {
  const read = store.uow.read((tx) =>
    computeOfficeDigest(tx, project_id, assignment_id, now, store),
  );
  if (!read) return undefined;
  const cursor = (stream: string, at: string) => ({
    assignment_id,
    card_id: stream as CardId,
    acked_seq: Date.parse(at),
  });
  // Record the page reached; the next project ACK may move the window here.
  store.uow.run((tx) => {
    if (!read.pinned)
      tx.cursors.put(
        project_id,
        cursor(OFFICE_DIGEST_SINCE_STREAM, read.digest.since),
      );
    tx.cursors.put(
      project_id,
      cursor(OFFICE_DIGEST_SHOWN_STREAM, read.digest.through),
    );
  });
  return read.digest;
}

function computeOfficeDigest(
  tx: McpReadContext,
  project_id: ProjectId,
  assignment_id: AssignmentId,
  now: string,
  store?: Pick<McpBackend, "eventAt">,
): DigestRead | undefined {
  const office = tx.assignments.get(project_id, assignment_id);
  const streams = tx.events.listStreams?.(project_id);
  if (!office || !isOfficeOnDuty(office) || !streams) return undefined;
  const cursors = tx.cursors
    .list(project_id)
    .filter((c) => c.assignment_id === office.id);
  const stored = cursors.find(
    (c) => (c.card_id as string) === OFFICE_DIGEST_SINCE_STREAM,
  )?.acked_seq;
  const projectCursor =
    cursors.find((c) => (c.card_id as string) === "")?.acked_seq ?? 0;
  const since =
    stored === undefined
      ? officeDigestInitialSince(
          office,
          projectCursor > 0
            ? ackedProjectEvent(tx, project_id, projectCursor, store)
            : [],
          projectCursor,
        )
      : new Date(stored).toISOString();
  const byStream = streams.ofTypes
    ? streams.ofTypes(OFFICE_DIGEST_EVENT_TYPES)
    : streams;
  function* cardEvents(): Generator<Event> {
    for (const [stream, events] of byStream) {
      if (stream === "" || stream.startsWith("#")) continue;
      // Streams are in seq order; skip whole streams older than the window.
      if ((events.at(-1)?.created_at ?? "") < since) continue;
      yield* events;
    }
  }
  return {
    pinned: stored !== undefined,
    digest: officeDigest({
      project_id,
      office,
      events: cardEvents(),
      since,
      now,
      cursors,
      cards: tx.cards.list(project_id),
    }),
  };
}

/**
 * C-785: the acknowledged project-stream event. It is often a read-audit row,
 * which the in-memory log does not keep, so look it up in the table first.
 */
function ackedProjectEvent(
  tx: McpReadContext,
  project_id: ProjectId,
  seq: number,
  store: Pick<McpBackend, "eventAt"> | undefined,
): readonly Event[] {
  const acked = store?.eventAt?.(project_id, undefined, seq);
  if (acked) return [acked];
  return tx.events.listStreams?.(project_id)?.get("") ?? [];
}
