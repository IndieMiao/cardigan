import { cardDependenciesAllowStart } from "../card-dependencies.js";
import type { Actor, Card, Event, Run, WorkItem } from "../entities.js";
import { eventsOfType, streamEvents } from "../event-index.js";
import type { AssignmentId, CardId } from "../ids.js";
import { dependencyState } from "./card-dependencies.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";
import { canStartWork } from "./workflow.js";

/** C-1020: how long dispatchable work may sit without an owner or a Run. */
export const DEFAULT_UNASSIGNED_STALL_MS = 30 * 60_000;
/** The same event type the host dispatch patrol uses; `kind` tells them apart. */
export const DISPATCH_STALL_ATTENTION = "dispatch_stall_attention";
export const UNASSIGNED_PRODUCER_STALL = "unassigned_producer";
export const PROJECT_IDLE_STALL = "project_idle";

const payload = (e: Event) => e.payload as Record<string, unknown>;
/** Card states whose required producers are expected to be worked on. */
const ACTIVE_CARD = new Set<Card["status"]>(["in_progress", "review"]);
const EXECUTING_RUN = new Set<Run["status"]>([
  "dispatched",
  "acked",
  "running",
]);
/** Card-level events after which an unchanged item starts waiting anew. */
const CARD_RESTARTS = new Set([
  "card_created",
  "card_hold_released",
  "card_dependencies_released",
  "card_dependencies_ready",
]);
const minutes = (ms: number) => Math.floor(ms / 60_000);

interface Waiting {
  readonly item: WorkItem;
  /** The released owner the item last had, if any; part of the cause. */
  readonly previous?: AssignmentId;
  readonly since: string;
}

/**
 * Required producers on an active, unpaused card that could start now but
 * have no active owner. `manual_assign` items are PM's on purpose and skipped.
 */
function waitingProducers(d: CommandDraft): Waiting[] {
  const items = d.list("work_items");
  const assignments = new Map(d.list("assignments").map((a) => [a.id, a]));
  // Items with an owner that is still active or suspended.
  const owned = new Set(
    d
      .list("assignments")
      .flatMap((a) =>
        a.scope === "work_item" && a.status !== "released"
          ? [a.work_item_id]
          : [],
      ),
  );
  const blocked = new Set(
    d
      .list("decisions")
      .filter((q) => q.blocking && ["open", "provisional"].includes(q.status))
      .flatMap((q) => q.affected_work_items),
  );
  let deps: ReturnType<typeof dependencyState> | undefined;
  const all = new Map(d.list("cards").map((c) => [c.id, c]));
  const cards = new Map<CardId, Card | null>();
  const open = (id: CardId) => {
    let card = cards.get(id);
    if (card === undefined) {
      const found = all.get(id);
      const active =
        !!found && !found.hold && !found.story && ACTIVE_CARD.has(found.status);
      if (active) deps ??= dependencyState(d);
      card =
        found && active && deps && cardDependenciesAllowStart(deps, found)
          ? found
          : null;
      cards.set(id, card);
    }
    return card;
  };
  const found: Waiting[] = [];
  for (const item of items) {
    if (
      item.kind !== "produce" ||
      !item.required ||
      !["todo", "ready"].includes(item.status) ||
      item.manual_assign ||
      item.replaced_by_work_item_id ||
      item.reported_blocker ||
      blocked.has(item.id)
    )
      continue;
    const card = open(item.card_id);
    if (
      !card ||
      owned.has(item.id) ||
      !canStartWork({ item, work_items: items })
    )
      continue;
    const owner = item.assignment_id
      ? assignments.get(item.assignment_id)
      : undefined;
    found.push({
      item,
      ...(owner ? { previous: owner.id } : {}),
      since: waitingSince(d, card, item, owner?.id),
    });
  }
  return found;
}

/** The latest change that could have made this item wait for an owner again. */
function waitingSince(
  d: CommandDraft,
  card: Card,
  item: WorkItem,
  previous: AssignmentId | undefined,
) {
  const related = new Set<string>([item.id, ...item.depends_on]);
  let since = card.created_at;
  for (const e of streamEvents(d.state.events, card.id)) {
    const p = payload(e);
    if (
      CARD_RESTARTS.has(e.type) ||
      related.has(p.work_item_id as string) ||
      p.replacement_work_item_id === item.id ||
      (previous !== undefined && p.assignment_id === previous)
    )
      if (e.created_at > since) since = e.created_at;
  }
  return since;
}

/**
 * C-1020 patrol. Tells PM Ops (and the card timeline) once per cause when
 * ② a required producer on an active card has waited `stallMs` with its
 * dependencies met but nobody assigned, and ③ the project has dispatchable
 * work but no Run has started, finished or reported for `stallMs`. Changes
 * no work item; events are the durable notice ledger.
 */
export function reportUnassignedStalls(
  state: CommandState,
  actor: Actor,
  ports: CommandPorts,
  stallMs = DEFAULT_UNASSIGNED_STALL_MS,
) {
  return command(state, actor, "report_unassigned_stalls", ports, (d) => {
    ensure(
      Number.isSafeInteger(stallMs) && stallMs > 0,
      "validation_failed",
      "派工停滞提醒时限须为正整数毫秒",
    );
    const now = Date.parse(d.now);
    const sent = new Set(
      eventsOfType(d.state.events, DISPATCH_STALL_ATTENTION)
        .filter((e) => e.actor.kind === "system")
        .map((e) => payload(e).cause_id),
    );
    const waiting = waitingProducers(d);
    for (const { item, previous, since } of waiting) {
      const cause = JSON.stringify([
        UNASSIGNED_PRODUCER_STALL,
        item.id,
        previous ?? null,
      ]);
      const waited = now - Date.parse(since);
      if (sent.has(cause) || !(waited >= stallMs)) continue;
      const notice = `${item.card_id} 的必需产出项 ${item.id}「${item.title}」（${item.role_id}，${item.status}）依赖已满足，${previous ? `原负责人 ${previous} 已释放，` : ""}已 ${minutes(waited)} 分钟没有指派，没有人在做。请 PM Ops 指派，或确认要暂缓时设置 manual_assign。`;
      d.emit(
        DISPATCH_STALL_ATTENTION,
        item.card_id,
        {
          kind: UNASSIGNED_PRODUCER_STALL,
          cause_id: cause,
          card_id: item.card_id,
          work_item_id: item.id,
          role_id: item.role_id,
          ...(previous ? { previous_assignment_id: previous } : {}),
          since,
          waited_ms: waited,
          notice,
        },
        {
          type: "system",
          author: "system",
          body: notice,
          work_item_id: item.id,
        },
      );
      sent.add(cause);
    }
    reportProjectIdle(d, waiting, sent, now, stallMs);
    return null;
  });
}

/**
 * ③: dispatchable work, yet no work-item Run active for the whole threshold.
 * Once per idle stretch, keyed by the last work-item Run activity.
 */
function reportProjectIdle(
  d: CommandDraft,
  waiting: readonly Waiting[],
  sent: ReadonlySet<unknown>,
  now: number,
  stallMs: number,
) {
  const assignments = new Map(d.list("assignments").map((a) => [a.id, a]));
  // Only work-item Runs count: a standing PM session answering this notice
  // neither hides the idle project nor starts a new idle stretch.
  const runs = d.list("runs").filter((r) => {
    const owner = assignments.get(r.assignment_id);
    return owner?.scope === "work_item" && !owner.external;
  });
  if (runs.some((r) => EXECUTING_RUN.has(r.status))) return;
  const items = new Map(d.list("work_items").map((w) => [w.id, w]));
  const cards = new Map(d.list("cards").map((c) => [c.id, c]));
  let deps: ReturnType<typeof dependencyState> | undefined;
  const depsAllow = (card: Card) => {
    deps ??= dependencyState(d);
    return cardDependenciesAllowStart(deps, card);
  };
  let queuedAt: Map<string, string> | undefined;
  const queued = runs.flatMap((r) => {
    if (r.status !== "queued") return [];
    // Held on purpose until the preparation backoff ends.
    if (r.preparation_retry && r.preparation_retry.ready_at > d.now) return [];
    const owner = assignments.get(r.assignment_id);
    if (owner?.scope !== "work_item" || owner.status !== "active") return [];
    const item = items.get(owner.work_item_id);
    const card = item ? cards.get(item.card_id) : undefined;
    if (
      !card ||
      card.hold ||
      ["backlog", "done", "cancelled"].includes(card.status) ||
      !depsAllow(card)
    )
      return [];
    if (!r.queue_entered_at && !queuedAt) {
      queuedAt = new Map();
      for (const e of eventsOfType(d.state.events, "run_queued")) {
        const id = payload(e).run_id;
        if (typeof id === "string" && !queuedAt.has(id))
          queuedAt.set(id, e.created_at);
      }
    }
    const at = r.queue_entered_at ?? queuedAt?.get(r.id);
    return at ? [{ run: r, since: at }] : [];
  });
  const work = [
    ...waiting.map((w) => ({ label: w.item.id, since: w.since })),
    ...queued.map((q) => ({
      label: `${q.run.id}（排队）`,
      since: q.since,
    })),
  ];
  if (!work.length) return;
  let last: string | undefined;
  for (const r of runs)
    for (const at of [r.started_at, r.finished_at, r.heartbeat_at])
      if (at && (!last || at > last)) last = at;
  // Idle since the later of the last Run activity and the oldest waiting work.
  const oldest = work.map((w) => w.since).sort()[0] ?? d.now;
  const idleSince = last && last > oldest ? last : oldest;
  const idle = now - Date.parse(idleSince);
  const cause = JSON.stringify([PROJECT_IDLE_STALL, last ?? null]);
  if (sent.has(cause) || !(idle >= stallMs)) return;
  const shown = work
    .sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0))
    .slice(0, 10)
    .map((w) => w.label);
  const notice = `项目已 ${minutes(idle)} 分钟没有任何工作项的 Run 在运行，但有可派的工作：${shown.join("、")}${work.length > shown.length ? ` 等 ${work.length} 项` : ""}。请 PM Ops 核对派工和机器状态。`;
  d.emit(DISPATCH_STALL_ATTENTION, undefined, {
    kind: PROJECT_IDLE_STALL,
    cause_id: cause,
    ...(last ? { last_run_activity_at: last } : {}),
    idle_since: idleSince,
    idle_ms: idle,
    work_items: waiting.map((w) => w.item.id),
    queued_runs: queued.map((q) => q.run.id),
    notice,
  });
}
