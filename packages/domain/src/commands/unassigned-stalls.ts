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
import { type QuietCard, quietCards } from "./quiet-cards.js";
import { canStartWork } from "./workflow.js";

/** C-1020: how long dispatchable work may sit without an owner or a Run. */
export const DEFAULT_UNASSIGNED_STALL_MS = 30 * 60_000;
/** The same event type the host dispatch patrol uses; `kind` tells them apart. */
export const DISPATCH_STALL_ATTENTION = "dispatch_stall_attention";
export const UNASSIGNED_PRODUCER_STALL = "unassigned_producer";
export const PROJECT_IDLE_STALL = "project_idle";
/** C-1022: a quiet card whose next step is a `manual_assign` item. */
export const MANUAL_ITEM_STALL = "manual_item";
/** C-1022: the same quiet-card state is repeated at most this often. */
export const DEFAULT_MANUAL_ITEM_REPEAT_MS = 2 * 60 * 60_000;
/** C-1022: a project with only quiet cards and no Run for this long is idle. */
export const DEFAULT_PROJECT_IDLE_MS = 60 * 60_000;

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
  {
    idleMs = DEFAULT_PROJECT_IDLE_MS,
    repeatMs = DEFAULT_MANUAL_ITEM_REPEAT_MS,
  }: { readonly idleMs?: number; readonly repeatMs?: number } = {},
) {
  return command(state, actor, "report_unassigned_stalls", ports, (d) => {
    for (const ms of [stallMs, idleMs, repeatMs])
      ensure(
        Number.isSafeInteger(ms) && ms > 0,
        "validation_failed",
        "派工停滞提醒时限须为正整数毫秒",
      );
    const now = Date.parse(d.now);
    // Latest notice per cause: most causes are reported once, a quiet card's
    // manual step again after `repeatMs`.
    const sent = new Map<unknown, string>();
    for (const e of eventsOfType(d.state.events, DISPATCH_STALL_ATTENTION))
      if (e.actor.kind === "system") {
        const cause = payload(e).cause_id;
        const prior = sent.get(cause);
        if (!prior || e.created_at > prior) sent.set(cause, e.created_at);
      }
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
      sent.set(cause, d.now);
    }
    const quiet = quietCards(d);
    reportManualItems(d, quiet, sent, now, stallMs, repeatMs);
    reportProjectIdle(d, waiting, quiet, sent, now, stallMs, idleMs);
    return null;
  });
}

/**
 * C-1022 ①: a quiet card whose next step is a `manual_assign` item nobody
 * holds (SEN-C-876: the tester item waited on PM Ops, noted only in a
 * comment). Reported `stallMs` after the card's last change, then at most
 * every `repeatMs` while that state lasts; any change starts a new state.
 */
function reportManualItems(
  d: CommandDraft,
  quiet: ReadonlyMap<CardId, QuietCard>,
  sent: Map<unknown, string>,
  now: number,
  stallMs: number,
  repeatMs: number,
) {
  for (const { card, since, manual } of quiet.values()) {
    if (!manual.length) continue;
    const waited = now - Date.parse(since);
    const cause = JSON.stringify([MANUAL_ITEM_STALL, card.id, since]);
    const last = sent.get(cause);
    if (
      !(waited >= stallMs) ||
      (last !== undefined && !(now - Date.parse(last) >= repeatMs))
    )
      continue;
    const items = manual.map(({ item, delivery }) =>
      delivery
        ? `${item.id}「${item.title}」（${item.role_id}，待审交付 ${delivery.id}）`
        : `${item.id}「${item.title}」（${item.role_id}）`,
    );
    const deliveries = [
      ...new Set(manual.flatMap((m) => (m.delivery ? [m.delivery.id] : []))),
    ];
    const notice = `${card.id} 已 ${minutes(waited)} 分钟没有变化：没有 Run 在跑或排队，也没有在等人工待办、拍板或登记的等待，下一步是手动安排的必需工作项 ${items.join("、")}，目前没有人负责。请 PM Ops 指派、调整或取消这些工作项。`;
    d.emit(
      DISPATCH_STALL_ATTENTION,
      card.id,
      {
        kind: MANUAL_ITEM_STALL,
        cause_id: cause,
        card_id: card.id,
        work_item_ids: manual.map((m) => m.item.id),
        ...(deliveries.length ? { delivery_ids: deliveries } : {}),
        since,
        waited_ms: waited,
        ...(last ? { repeat_of: last } : {}),
        notice,
      },
      {
        type: "system",
        author: "system",
        body: notice,
        ...(manual.length === 1 && manual[0]
          ? { work_item_id: manual[0].item.id }
          : {}),
      },
    );
    sent.set(cause, d.now);
  }
}

/**
 * ③: dispatchable work, yet no work-item Run active for the whole threshold.
 * C-1022 ②: quiet cards count as work too, after `idleMs`, so a project whose
 * next step has not been created yet is still reported. Once per idle
 * stretch, keyed by the last work-item Run activity.
 */
function reportProjectIdle(
  d: CommandDraft,
  waiting: readonly Waiting[],
  quiet: ReadonlyMap<CardId, QuietCard>,
  sent: ReadonlyMap<unknown, string>,
  now: number,
  stallMs: number,
  idleMs: number,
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
  const covered = new Set(waiting.map((w) => w.item.card_id));
  const work: {
    kind: "item" | "run" | "card";
    id: string;
    label: string;
    since: string;
    threshold: number;
  }[] = [
    ...waiting.map((w) => ({
      kind: "item" as const,
      id: w.item.id,
      label: w.item.id,
      since: w.since,
      threshold: stallMs,
    })),
    ...queued.map((q) => ({
      kind: "run" as const,
      id: q.run.id,
      label: `${q.run.id}（排队）`,
      since: q.since,
      threshold: stallMs,
    })),
    // C-1022 ②: active cards nobody works on or waits for.
    ...[...quiet.values()]
      .filter((q) => !covered.has(q.card.id))
      .map((q) => ({
        kind: "card" as const,
        id: q.card.id,
        label: q.card.id,
        since: q.since,
        threshold: idleMs,
      })),
  ];
  let last: string | undefined;
  for (const r of runs)
    for (const at of [r.started_at, r.finished_at, r.heartbeat_at])
      if (at && (!last || at > last)) last = at;
  const cause = JSON.stringify([PROJECT_IDLE_STALL, last ?? null]);
  if (sent.has(cause)) return;
  // Each piece of work counts once both it and the project have been idle
  // for its threshold.
  const due = work
    .map((w) => ({ ...w, from: last && last > w.since ? last : w.since }))
    .filter((w) => now - Date.parse(w.from) >= w.threshold)
    .sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
  if (!due.length) return;
  const idleSince = due.map((w) => w.from).sort()[0] ?? d.now;
  const idle = now - Date.parse(idleSince);
  const shown = due.slice(0, 10).map((w) => w.label);
  const notice = `项目已 ${minutes(idle)} 分钟没有任何工作项的 Run 在运行，但有可派的工作或没人推进的进行中卡片：${shown.join("、")}${due.length > shown.length ? ` 等 ${due.length} 项` : ""}。请 PM Ops 核对派工和机器状态。`;
  const ids = (kind: "item" | "run" | "card") =>
    due.flatMap((w) => (w.kind === kind ? [w.id] : []));
  d.emit(DISPATCH_STALL_ATTENTION, undefined, {
    kind: PROJECT_IDLE_STALL,
    cause_id: cause,
    ...(last ? { last_run_activity_at: last } : {}),
    idle_since: idleSince,
    idle_ms: idle,
    work_items: ids("item"),
    queued_runs: ids("run"),
    cards: ids("card"),
    notice,
  });
}
