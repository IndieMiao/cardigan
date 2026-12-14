import type { Actor, Assignment, Event } from "../entities.js";
import { eventsOfType, eventsOfTypes } from "../event-index.js";
import type { CardId, TimelineEntryId } from "../ids.js";
import { officeForEmployeeMention } from "../mentions.js";
import { officeOnDuty } from "../office-changes.js";
import { type CommandPorts, type CommandState, command } from "./core.js";

/**
 * C-999: an external PM Office has no system Run reading its inbox; whether it
 * picks up a new story card, a comment naming it or an Office wait depends on
 * its own listener. When it has not handled such an item this long after it
 * arrived, the system hands that item to PM Ops once.
 */
export const DEFAULT_OFFICE_HANDOFF_MS = 5 * 60_000;
/** Project-level marker: items that arrived before it are never handed off. */
export const OFFICE_HANDOFF_STARTED = "office_handoff_started";
export const OFFICE_HANDED_TO_OPS = "office_handed_to_ops";

const field = (e: Event, key: string): unknown =>
  e.payload && typeof e.payload === "object" && !Array.isArray(e.payload)
    ? (e.payload as Record<string, unknown>)[key]
    : undefined;
const text = (e: Event, key: string): string | undefined => {
  const value = field(e, key);
  return typeof value === "string" ? value : undefined;
};

const systemEvents = (events: readonly Event[], type: string) =>
  eventsOfType(events, type).filter((e) => e.actor.kind === "system");

/** One item the Office is expected to handle on a card. */
interface OfficeItem {
  readonly key: string;
  readonly card_id: CardId;
  /** Seq in the card's own stream; the Office's card cursor is compared to it. */
  readonly seq: number;
  readonly at: string;
  readonly what: string;
  readonly entry_id?: TimelineEntryId;
}

/** The planning event that asked the Office to decompose each story card (mirrors the Router). */
function storyRequests(state: CommandState) {
  const latest = new Map<CardId, Event>();
  const stories = new Set(state.cards.filter((c) => c.story).map((c) => c.id));
  if (!stories.size) return latest;
  const previous = new Map<CardId, Event>();
  const planning = eventsOfTypes(state.events, ["card_created", "card_updated"])
    .filter((e) => e.card_id && stories.has(e.card_id))
    .sort((a, b) => a.seq - b.seq);
  for (const e of planning) {
    if (!e.card_id) continue;
    const before = previous.get(e.card_id);
    previous.set(e.card_id, e);
    if (
      e.type === "card_created" ||
      (text(e, "status") === "todo" &&
        before !== undefined &&
        text(before, "status") === "backlog")
    )
      latest.set(e.card_id, e);
  }
  return latest;
}

function officeNamed(
  state: CommandState,
  office: Assignment,
  card_id: CardId,
  mentions: readonly string[],
) {
  return mentions.some((mention) => {
    const name = mention.replace(/^@/u, "");
    return (
      name === office.id ||
      officeForEmployeeMention(mention, card_id, state)?.id === office.id
    );
  });
}

/**
 * C-999 system tick, only while the project's Office on duty is external and
 * a PM Ops is active (an internal Office is woken by its own Runs):
 * - the first tick records `office_handoff_started`; earlier items, such as an
 *   old backlog of unread Office notifications, are never replayed;
 * - a story card waiting for decomposition, a comment naming the Office, or an
 *   open Office wait that is still unhandled `handoffMs` after it arrived is
 *   handed to PM Ops once (`office_handed_to_ops`, rung by the Router).
 * Handled means the Office posted on that card afterwards, or its ACK cursor on
 * that card reached the item. A handed item is never handed again.
 */
export function maintainOfficeHandoffs(
  state: CommandState,
  actor: Actor,
  ports: CommandPorts,
  handoffMs = DEFAULT_OFFICE_HANDOFF_MS,
) {
  return command(state, actor, "maintain_office_handoffs", ports, (d) => {
    const office = officeOnDuty(state.assignments);
    const ops = state.assignments.find(
      (a) =>
        a.scope === "standing" &&
        a.role_id === "pm" &&
        a.standing_mode === "ops" &&
        a.status === "active",
    );
    if (office?.external !== true || !ops) return null;
    const start = systemEvents(state.events, OFFICE_HANDOFF_STARTED).at(0);
    if (!start) {
      d.emit(OFFICE_HANDOFF_STARTED, undefined, {
        office_assignment_id: office.id,
      });
      return null;
    }
    const now = Date.parse(d.now);
    if (!Number.isFinite(now)) return null;
    const handed = new Set(
      systemEvents(state.events, OFFICE_HANDED_TO_OPS).map((e) =>
        text(e, "source_key"),
      ),
    );
    const closedWaits = new Set(
      systemEvents(state.events, "office_wait_closed").map(
        (e) => text(e, "wait_key") ?? text(e, "source_entry_id"),
      ),
    );
    const cards = new Map(state.cards.map((c) => [c.id, c]));
    const officeAuthor = `assignment:${office.id}`;
    const cursors = new Map(
      state.cursors
        .filter((c) => c.assignment_id === office.id)
        .map((c) => [c.card_id, c.acked_seq]),
    );
    const officePosts = new Map<CardId, number>();
    for (const t of state.timeline)
      if (t.author === officeAuthor)
        officePosts.set(
          t.card_id,
          Math.max(officePosts.get(t.card_id) ?? -1, t.event_seq),
        );

    const items = new Map<string, OfficeItem>();
    const add = (item: OfficeItem) => {
      if (item.at <= start.created_at || items.has(item.key)) return;
      items.set(item.key, item);
    };
    for (const [card_id, e] of storyRequests(state)) {
      const card = cards.get(card_id);
      if (
        !card?.story ||
        (e.actor.kind === "assignment" && e.actor.assignment_id === office.id)
      )
        continue;
      add({
        key: `story:${e.id}`,
        card_id,
        seq: e.seq,
        at: e.created_at,
        what: `需求卡 ${card_id} 的拆解`,
      });
    }
    for (const entry of state.timeline) {
      if (
        entry.type !== "comment" ||
        entry.retracted ||
        entry.created_at <= start.created_at ||
        entry.author === officeAuthor ||
        // PM Ops' requests to the Office are covered by Office waits.
        entry.author === `assignment:${ops.id}` ||
        !officeNamed(state, office, entry.card_id, entry.mentions)
      )
        continue;
      add({
        key: `entry:${entry.id}`,
        card_id: entry.card_id,
        seq: entry.event_seq,
        at: entry.created_at,
        what: `点名 PM Office 的评论 ${entry.id}`,
        entry_id: entry.id,
      });
    }
    for (const e of systemEvents(state.events, "office_wait_started")) {
      if (!e.card_id) continue;
      const entryId = text(e, "source_entry_id");
      const waitKey = text(e, "wait_key");
      const entry = entryId
        ? state.timeline.find((t) => t.id === entryId)
        : undefined;
      if (entryId && !entry) continue;
      add({
        key: waitKey ? `wait:${waitKey}` : `entry:${entryId}`,
        card_id: entry?.card_id ?? e.card_id,
        seq: entry?.event_seq ?? e.seq,
        at: entry?.created_at ?? text(e, "since") ?? e.created_at,
        what: entry
          ? `等待 PM Office 处理的评论 ${entry.id}`
          : `等待 PM Office 处理的外接操作 ${text(e, "source_action_id") ?? ""}`.trim(),
        ...(entry ? { entry_id: entry.id } : {}),
      });
    }

    const minutes = Math.round((handoffMs / 60_000) * 10) / 10;
    for (const item of items.values()) {
      const card = cards.get(item.card_id);
      if (
        handed.has(item.key) ||
        !card ||
        ["done", "cancelled"].includes(card.status) ||
        (item.key.startsWith("story:") && card.status === "backlog") ||
        now - Date.parse(item.at) < handoffMs ||
        (officePosts.get(item.card_id) ?? -1) > item.seq ||
        (cursors.get(item.card_id) ?? -1) >= item.seq
      )
        continue;
      const waitKey = item.key.startsWith("wait:")
        ? item.key.slice("wait:".length)
        : item.entry_id;
      if (waitKey && closedWaits.has(waitKey)) continue;
      const notice = `PM Office ${office.id} 超过 ${minutes} 分钟未处理${item.what}，转 PM Ops 处理：请按你现有的权限接手，例如先在卡上回复。`;
      d.emit(
        OFFICE_HANDED_TO_OPS,
        item.card_id,
        {
          source_key: item.key,
          office_assignment_id: office.id,
          since: item.at,
          handoff_after_ms: handoffMs,
          ...(item.entry_id ? { source_entry_id: item.entry_id } : {}),
          notice,
        },
        {
          type: "system",
          body: `PM Office 未响应，转 PM Ops 处理：${item.what}。`,
          refs: item.entry_id
            ? [{ kind: "timeline_entry", id: item.entry_id }]
            : [],
        },
      );
    }
    return null;
  });
}
