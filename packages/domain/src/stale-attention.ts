import { humanActionIds } from "./commands/card-close.js";
import type { CommandState } from "./commands/core.js";
import type { Assignment } from "./entities.js";
import { eventById } from "./event-index.js";
import type { Notification } from "./notification.js";
import { NEEDS_YOU_ITEM_READY } from "./readiness.js";

/**
 * C-1095: why a `needs_attention` row no longer needs anyone. Such rows never
 * ring again (§4.4) and nobody ACKs them, so without this they stayed in the
 * host ops diagnostics forever and woke every patrol.
 *
 * - `card_closed`: the row's card is done or cancelled.
 * - `recipient_released`: the recipient Assignment was released.
 * - `recipient_replaced`: the recipient is no longer active and another
 *   active Assignment took over (recovery successor, or the same standing
 *   role and mode).
 * - `recipient_read`: the recipient's ACK cursor on the row's stream has
 *   since passed the row's seq, so it has read the event.
 * - `source_settled`: the decision the source event asked for (a decision
 *   request or its readiness notice) or every human action it was raised for
 *   is no longer open.
 * - `expired`: none of the above, and the row has been `needs_attention`
 *   for at least `expiry_ms`; the caller hands it to PM Office once.
 *
 * Missing data (card, Assignment, event, decision, action) is not proof:
 * such a row only expires.
 */
export type StaleAttentionReason =
  | "card_closed"
  | "recipient_released"
  | "recipient_replaced"
  | "recipient_read"
  | "source_settled"
  | "expired";

/** C-1095: rows still unhandled after this long go to PM Office once. */
export const DEFAULT_STALE_ATTENTION_MS = 3 * 24 * 60 * 60_000;

export interface StaleAttentionInput {
  readonly now: string;
  readonly expiry_ms: number;
}

const OPEN_DECISION_STATUSES: readonly string[] = [
  "open",
  "snoozed",
  "provisional",
];

/** Events that ask for a decision, so its answer settles their rows. */
const DECISION_REQUEST_EVENTS: readonly string[] = [
  "decision_requested",
  NEEDS_YOU_ITEM_READY,
];

const field = (p: unknown, name: string): unknown =>
  p && typeof p === "object" ? (p as Record<string, unknown>)[name] : undefined;

function successor(state: CommandState, a: Assignment): boolean {
  return state.assignments.some(
    (b) =>
      b.id !== a.id &&
      b.status === "active" &&
      (b.recovery?.previous_assignment_id === a.id ||
        (a.scope === "standing" &&
          b.scope === "standing" &&
          b.role_id === a.role_id &&
          b.standing_mode === a.standing_mode)),
  );
}

function sourceSettled(state: CommandState, note: Notification): boolean {
  const event = eventById(state.events, note.event_id);
  if (!event) return false;
  // Only a request's own event: an attention event naming a decision (a
  // review limit stuck after its answer, a merge stall) is not settled by it.
  const decisionId = DECISION_REQUEST_EVENTS.includes(event.type)
    ? field(event.payload, "decision_id")
    : undefined;
  if (typeof decisionId === "string") {
    const decision = state.decisions.find((d) => d.id === decisionId);
    if (decision && !OPEN_DECISION_STATUSES.includes(decision.status))
      return true;
  }
  const actions = humanActionIds(event.payload);
  return (
    actions.length > 0 &&
    actions.every((id) => {
      const action = state.human_actions.find((h) => h.id === id);
      return action !== undefined && action.status !== "open";
    })
  );
}

/** C-1095: the first reason a `needs_attention` row is stale, if any. */
export function staleAttentionReason(
  state: CommandState,
  note: Notification,
  input: StaleAttentionInput,
): StaleAttentionReason | undefined {
  if (note.status !== "needs_attention") return undefined;
  const card =
    note.card_id === undefined
      ? undefined
      : state.cards.find((c) => c.id === note.card_id);
  if (card?.status === "done" || card?.status === "cancelled")
    return "card_closed";
  if (note.recipient.kind === "assignment") {
    const id = note.recipient.assignment_id;
    const a = state.assignments.find((x) => x.id === id);
    if (a?.status === "released") return "recipient_released";
    if (a && a.status !== "active" && successor(state, a))
      return "recipient_replaced";
    const cursor = state.cursors.find(
      (c) =>
        c.assignment_id === id && (c.card_id ?? "") === (note.card_id ?? ""),
    );
    if (cursor && cursor.acked_seq >= note.seq) return "recipient_read";
  }
  if (sourceSettled(state, note)) return "source_settled";
  const since = Date.parse(note.updated_at);
  if (
    Number.isFinite(since) &&
    Date.parse(input.now) - since >= input.expiry_ms
  )
    return "expired";
  return undefined;
}
