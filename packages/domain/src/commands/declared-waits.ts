import type { Actor, Card, Event, WorkItem } from "../entities.js";
import { eventsOfType } from "../event-index.js";
import type { AssignmentId, CardId } from "../ids.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";

/**
 * C-978: a producer said in a comment that it waits for another card to
 * merge, but registered nothing the system can act on. Once that card has
 * merged and nothing moved for this long, PM Ops hears once.
 */
export const DEFAULT_DECLARED_WAIT_STALL_MS = 60 * 60_000;
export const DECLARED_WAIT_STALLED = "declared_wait_stalled";

/** "等 C-705 合入后再交"、"C-705 合并之后继续"、"待 C-705 落地". */
const WAIT_PHRASE =
  /[等待].{0,40}?(?:合入|合并|合进|落地|进\s*(?:main|基线))|(?:合入|合并|合进|落地)\s*(?:后|之后|以后)/u;

/** Whether a comment body reads as a declared wait on a merge. */
export function declaresMergeWait(body: string): boolean {
  return WAIT_PHRASE.test(body);
}

const payload = (e: Event) => e.payload as Record<string, unknown>;
const ENDED_RUN = new Set(["completed", "failed", "cancelled"]);
/** The system already owns these waits; they are not comment-only. */
const registered = (item: WorkItem) =>
  !!item.reported_blocker || !!item.standby_wait;

const minutes = (ms: number) => Math.round(ms / 60_000);

/**
 * C-978 patrol: for every open producer whose owner declared in a comment
 * that it waits for another same-project card to merge, without a blocker,
 * standby or Run wait, tell PM Ops once per (work item, card) when that card
 * merged after the comment and, `stallMs` later, the owner has had no new
 * Run and the item no new delivery. Changes no work item.
 */
export function remindDeclaredWaits(
  state: CommandState,
  actor: Actor,
  ports: CommandPorts,
  stallMs = DEFAULT_DECLARED_WAIT_STALL_MS,
) {
  return command(state, actor, "remind_declared_waits", ports, (d) => {
    ensure(
      Number.isSafeInteger(stallMs) && stallMs > 0,
      "validation_failed",
      "评论声明等待的提醒时限须为正整数毫秒",
    );
    const now = Date.parse(d.now);
    // The latest trusted merge of each card, old enough to remind about.
    const merged = new Map<CardId, Event>();
    for (const e of eventsOfType(d.state.events, "card_merged"))
      if (
        e.card_id &&
        e.actor.kind === "system" &&
        e.actor.project_id === d.state.project_id
      )
        merged.set(e.card_id, e);
    for (const [id, e] of merged)
      if (!(now - Date.parse(e.created_at) >= stallMs)) merged.delete(id);
    if (!merged.size) return null;
    const cards = new Map<CardId, Card>(d.list("cards").map((c) => [c.id, c]));
    const open = (id: CardId) => {
      const card = cards.get(id);
      return (
        !!card && !card.hold && !["done", "cancelled"].includes(card.status)
      );
    };
    const owners = new Map<AssignmentId, WorkItem>();
    for (const item of d.list("work_items"))
      if (
        item.kind === "produce" &&
        item.assignment_id &&
        !item.replaced_by_work_item_id &&
        ["in_progress", "delivered", "accepted"].includes(item.status) &&
        !registered(item) &&
        open(item.card_id)
      )
        owners.set(item.assignment_id, item);
    if (!owners.size) return null;
    const runs = d.list("runs");
    const assignments = d.list("assignments");
    const reported = new Set(
      eventsOfType(d.state.events, DECLARED_WAIT_STALLED)
        .filter((e) => e.actor.kind === "system")
        .map((e) => `${payload(e).work_item_id}\u0000${payload(e).target}`),
    );
    const timeline = d.state.timeline;
    for (const entry of timeline) {
      if (
        entry.type !== "comment" ||
        entry.retracted ||
        !entry.author.startsWith("assignment:")
      )
        continue;
      const ownerId = entry.author.slice("assignment:".length) as AssignmentId;
      const item = owners.get(ownerId);
      if (!item || item.card_id !== entry.card_id) continue;
      const targets = entry.refs.flatMap((r) =>
        r.kind === "card" && r.id !== item.card_id && merged.has(r.id as CardId)
          ? [r.id as CardId]
          : [],
      );
      if (!targets.length || !declaresMergeWait(entry.body)) continue;
      const owner = assignments.find((a) => a.id === ownerId);
      if (owner?.status !== "active") continue;
      const own = runs.filter((r) => r.assignment_id === ownerId);
      // A Run in progress or queued is already handling it.
      if (own.some((r) => !ENDED_RUN.has(r.status))) continue;
      // A Run that ended blocked with a wait leaves it to the system.
      const last = own.toSorted(
        (a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)),
      )[0];
      if (last?.wait_for && !last.wait_for.resumed_by) continue;
      for (const target of targets) {
        const key = `${item.id}\u0000${target}`;
        if (reported.has(key)) continue;
        const merge = merged.get(target);
        if (!merge || merge.created_at <= entry.created_at) continue;
        const since = merge.created_at;
        if (own.some((r) => (r.started_at ?? "") >= since)) continue;
        if (
          timeline.some(
            (t) =>
              t.type === "delivery" &&
              t.work_item_id === item.id &&
              t.created_at >= since,
          )
        )
          continue;
        const waited = now - Date.parse(since);
        const notice = `${item.id}（${item.status}）的负责人 ${ownerId} 在 ${entry.id} 说明要等 ${target} 合入后再继续，但没有登记等待；${target} 已合入 ${minutes(waited)} 分钟，负责人一直没有新的 Run 或交付。请点名 ${ownerId} 继续，并提醒其以后用 report_blocker.resume_when 或 finish_run.wait_for 登记 card_merged。`;
        d.emit(
          DECLARED_WAIT_STALLED,
          item.card_id,
          {
            work_item_id: item.id,
            assignment_id: ownerId,
            target,
            comment_id: entry.id,
            merged_event_id: merge.id,
            merged_at: since,
            waited_ms: waited,
            notice,
          },
          {
            type: "system",
            author: "system",
            body: notice,
            work_item_id: item.id,
            refs: [{ kind: "card", id: target }],
          },
        );
        reported.add(key);
      }
    }
    return null;
  });
}
