import type {
  Actor,
  Card,
  JsonValue,
  TimelineEntry,
  WorkItem,
} from "../entities.js";
import type { CardId, ProjectId } from "../ids.js";

/**
 * The draft operations used here. Structural, because `core.ts` calls
 * `closeCardWorkItems` and must not be imported back (no cycles).
 */
interface ClosingDraft {
  readonly state: { readonly project_id: ProjectId };
  get(collection: "cards", id: string): Card;
  list(collection: "work_items"): readonly WorkItem[];
  put(collection: "work_items", entity: WorkItem): void;
  move(item: WorkItem, event: string): WorkItem;
  emit(
    type: string,
    card_id: CardId,
    payload: JsonValue,
    entry: Pick<TimelineEntry, "type" | "body" | "refs"> & {
      readonly author: "system";
    },
    actor: Actor,
  ): unknown;
}

/** C-1021: the only statuses a work item of a closed card may keep. */
export const workItemSettled = (item: Pick<WorkItem, "kind" | "status">) =>
  item.status === "cancelled" ||
  (item.kind === "produce"
    ? item.status === "accepted"
    : item.status === "passed");

export const cardClosedStatus = (status: Card["status"]) =>
  status === "done" || status === "cancelled";

const STATUS_LABEL: Readonly<Record<string, string>> = {
  todo: "待开始",
  ready: "待开始",
  in_progress: "进行中",
  delivered: "已交付待审",
  changes_requested: "待修改",
  blocked: "受阻",
  waiting_decision: "等拍板",
  failed: "已驳回",
};

/**
 * C-1021: a done or cancelled card leaves no work item open. Every item that
 * is not accepted, passed or cancelled is recorded as cancelled together with
 * the card. Only the item status changes: deliveries, reviews, merge records,
 * assignments and Runs are left as they are (closed-card cleanup releases the
 * assignments; a closed card never dispatches). Returns the settled ids.
 */
export function closeCardWorkItems(d: ClosingDraft, cardId: CardId): string[] {
  const card = d.get("cards", cardId);
  if (!cardClosedStatus(card.status)) return [];
  const open = d
    .list("work_items")
    .filter((w) => w.card_id === cardId && !workItemSettled(w));
  if (!open.length) return [];
  for (const item of open) d.put("work_items", d.move(item, "cancel"));
  const closed = card.status === "done" ? "已完成" : "已取消";
  d.emit(
    "card_work_items_closed",
    cardId,
    {
      card_id: cardId,
      card_status: card.status,
      work_items: open.map((w) => ({
        work_item_id: w.id,
        previous_status: w.status,
      })),
    },
    {
      type: "system",
      author: "system",
      body: `卡片${closed}，名下未结束的工作项随卡结束，记为取消：${open
        .map((w) => `${w.id}（原为${STATUS_LABEL[w.status] ?? w.status}）`)
        .join("、")}。交付、审核和合并记录不变。`,
      refs: open.map((w) => ({ kind: "work_item" as const, id: w.id })),
    },
    { kind: "system", project_id: d.state.project_id },
  );
  return open.map((w) => w.id);
}

/** C-1021: cheap guard for the system sweep over existing data. */
export function closedCardWorkPending(state: {
  readonly cards: readonly Pick<Card, "id" | "status">[];
  readonly work_items: readonly Pick<WorkItem, "card_id" | "kind" | "status">[];
}): boolean {
  const closed = new Set(
    state.cards.filter((c) => cardClosedStatus(c.status)).map((c) => c.id),
  );
  return state.work_items.some(
    (w) => closed.has(w.card_id) && !workItemSettled(w),
  );
}
