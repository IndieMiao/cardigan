import { cardDependenciesAllowStart } from "../card-dependencies.js";
import type { Card, Delivery, Event, Run, WorkItem } from "../entities.js";
import { streamEvents } from "../event-index.js";
import type { CardId } from "../ids.js";
import { dependencyState } from "./card-dependencies.js";
import type { CommandDraft } from "./core.js";
import { canStartWork } from "./workflow.js";

/**
 * C-1022: an active card nobody is working on and nobody outside the work
 * is expected to act on. `since` is the card's last state change; `manual`
 * lists the `manual_assign` items PM has to place before the card can move.
 */
export interface QuietCard {
  readonly card: Card;
  readonly since: string;
  readonly manual: readonly ManualWaiting[];
}
export interface ManualWaiting {
  readonly item: WorkItem;
  /** The delivery a manual verifier is the next step for. */
  readonly delivery?: Delivery;
}

const ACTIVE_CARD = new Set<Card["status"]>(["in_progress", "review"]);
const ENDED_RUN = new Set<Run["status"]>(["completed", "failed", "cancelled"]);
const OPEN_DECISION = new Set(["open", "provisional", "snoozed"]);
const CLOSED_CARD = new Set<Card["status"]>(["done", "cancelled"]);
/**
 * Card-stream events that report on the card without changing it: stall
 * notices (including this patrol's own), reminders, bells and read receipts.
 */
const NOT_A_CHANGE =
  /attention|stall|remind|nudge|overdue|escalat|^bell_|_due$|notices_read|cross_card_read/;
/**
 * C-1023: session and worker housekeeping recorded on the card stream. SEN-C-876
 * waited from 12:16Z, but session maintenance at 12:17Z, 12:40Z and 13:17Z kept
 * restarting the 30-minute clock.
 */
const HOUSEKEEPING =
  /^(session_|idle_session_|standing_session_|context_|upstream_|remote_worker_|worker_|mcp_session_)/;

/**
 * Whether an event on a card's stream moved the card. Notices, reminders,
 * session housekeeping and host operations' patrol records (anything a
 * `host_ops` assignment wrote) report on the card without moving it.
 */
export function isCardChange(e: Event): boolean {
  if (NOT_A_CHANGE.test(e.type) || HOUSEKEEPING.test(e.type)) return false;
  return !(e.actor.kind === "assignment" && e.actor.role_id === "host_ops");
}

const number = (id: string) => Number(/\d+$/.exec(id)?.[0] ?? 0);
const resumes = (w: { auto_resume_disabled?: boolean } & object) =>
  !w.auto_resume_disabled;

/**
 * Whether something other than the card's own (absent) work is expected to
 * move it: an open human action, a blocking decision, or a wait the system
 * resumes by itself (blocker or standby with a condition, a Run wait).
 */
function waitsOnOthers(
  card: Card,
  items: readonly WorkItem[],
  runs: readonly Run[],
  waited: ReadonlySet<string>,
): boolean {
  if (waited.has(card.id) || items.some((w) => waited.has(w.id))) return true;
  for (const item of items) {
    if (["cancelled", "passed", "accepted"].includes(item.status)) continue;
    const blocker = item.reported_blocker;
    if (
      blocker &&
      (blocker.needs === "human" || (blocker.resume_when && resumes(blocker)))
    )
      return true;
    if (item.standby_wait?.condition && resumes(item.standby_wait)) return true;
  }
  // The latest Run of each owner carries its registered wait.
  const latest = new Map<string, Run>();
  for (const r of runs) {
    const seen = latest.get(r.assignment_id);
    if (!seen || number(r.id) > number(seen.id)) latest.set(r.assignment_id, r);
  }
  for (const r of latest.values()) {
    const wait = r.wait_for ?? r.pending_finish?.wait_for;
    if (wait && !wait.resumed_by) return true;
  }
  return false;
}

/** The latest event on the card's stream that changed something. */
function lastChange(d: CommandDraft, card: Card) {
  let since = card.created_at;
  for (const e of streamEvents(d.state.events, card.id))
    if (isCardChange(e) && e.created_at > since) since = e.created_at;
  return since;
}

/** The newest live delivery a verifier would review. */
function targetDelivery(
  item: WorkItem,
  deliveries: readonly Delivery[],
): Delivery | undefined {
  if (item.kind !== "verify") return;
  const latest = deliveries
    .filter((v) =>
      item.target_work_item_id
        ? v.work_item_id === item.target_work_item_id &&
          v.kind !== "card_completion"
        : v.kind === "card_completion",
    )
    .sort((a, b) => number(a.id) - number(b.id))
    .at(-1);
  return latest?.status === "submitted" ? latest : undefined;
}

/**
 * Required `manual_assign` items with no live owner that are the card's next
 * step: a producer whose dependencies are met, or a verifier whose target has
 * a submitted delivery.
 */
function manualWaiting(
  items: readonly WorkItem[],
  owned: ReadonlySet<string>,
  deliveries: readonly Delivery[],
): ManualWaiting[] {
  const found: ManualWaiting[] = [];
  for (const item of items) {
    if (
      !item.manual_assign ||
      !item.required ||
      !["todo", "ready"].includes(item.status) ||
      item.replaced_by_work_item_id ||
      item.reported_blocker ||
      owned.has(item.id)
    )
      continue;
    if (item.kind === "verify") {
      const delivery = targetDelivery(item, deliveries);
      if (delivery) found.push({ item, delivery });
    } else if (canStartWork({ item, work_items: items })) found.push({ item });
  }
  return found;
}

/**
 * Active, unpaused cards with met card dependencies that are neither stories
 * nor parents of open child cards, with no Run queued or executing and
 * nobody else expected to act (see `waitsOnOthers`).
 */
export function quietCards(d: CommandDraft): Map<CardId, QuietCard> {
  const cards = d.list("cards");
  const parents = new Set(
    cards.flatMap((c) =>
      c.parent_card_id && !CLOSED_CARD.has(c.status) ? [c.parent_card_id] : [],
    ),
  );
  const active = cards.filter(
    (c) =>
      ACTIVE_CARD.has(c.status) && !c.hold && !c.story && !parents.has(c.id),
  );
  const quiet = new Map<CardId, QuietCard>();
  if (!active.length) return quiet;
  const byCard = new Map<CardId, WorkItem[]>();
  for (const w of d.list("work_items")) {
    const list = byCard.get(w.card_id);
    if (list) list.push(w);
    else byCard.set(w.card_id, [w]);
  }
  const itemCard = new Map(d.list("work_items").map((w) => [w.id, w.card_id]));
  const assignments = d.list("assignments");
  const cardOf = new Map<string, CardId>();
  const owned = new Set<string>();
  for (const a of assignments)
    if (a.scope === "work_item") {
      const card = itemCard.get(a.work_item_id);
      if (card) cardOf.set(a.id, card);
      if (a.status !== "released") owned.add(a.work_item_id);
    }
  const runsByCard = new Map<CardId, Run[]>();
  for (const r of d.list("runs")) {
    const card = cardOf.get(r.assignment_id);
    if (!card) continue;
    const list = runsByCard.get(card);
    if (list) list.push(r);
    else runsByCard.set(card, [r]);
  }
  const deliveriesByItem = new Map<string, Delivery[]>();
  for (const v of d.list("deliveries")) {
    const list = deliveriesByItem.get(v.work_item_id);
    if (list) list.push(v);
    else deliveriesByItem.set(v.work_item_id, [v]);
  }
  // Cards and work items an open human action or blocking decision holds.
  const waited = new Set<string>();
  for (const h of d.list("human_actions"))
    if (h.status === "open" && (!h.ready_when || h.ready_released)) {
      if (h.card_id) waited.add(h.card_id);
      for (const w of h.blocked_work_items) waited.add(w);
    }
  for (const q of d.list("decisions"))
    if (q.blocking && OPEN_DECISION.has(q.status)) {
      if (q.card_id) waited.add(q.card_id);
      for (const c of q.affected_cards) waited.add(c);
      for (const w of q.affected_work_items) waited.add(w);
    }
  const deps = dependencyState(d);
  for (const card of active) {
    const items = byCard.get(card.id) ?? [];
    const runs = runsByCard.get(card.id) ?? [];
    if (
      runs.some((r) => !ENDED_RUN.has(r.status)) ||
      !cardDependenciesAllowStart(deps, card) ||
      waitsOnOthers(card, items, runs, waited)
    )
      continue;
    const deliveries = items.flatMap((w) => deliveriesByItem.get(w.id) ?? []);
    quiet.set(card.id, {
      card,
      since: lastChange(d, card),
      manual: manualWaiting(items, owned, deliveries),
    });
  }
  return quiet;
}
