/**
 * C-1022: replay the dispatch stall patrol (`reportUnassignedStalls`) over a
 * past window of a production snapshot copy, read-only, and print every
 * notice it would have sent. Build the workspace first (`pnpm build`), then:
 *
 *   node apps/server/test-support/quiet-card-replay.mjs --db COPY/cardigan.db \
 *     --project sensen-godot --from 2026-12-09T00:00:00Z \
 *     --to 2026-12-16T16:00:00Z [--step-min 5] \
 *     [--expect C-876@2026-12-16T12:47:00Z] \
 *     [--explain C-876@2026-12-16T13:00:00Z]
 *
 * The store keeps only the current entities, so each instant is rebuilt
 * from them: events and timeline up to the instant; Runs and Assignments by
 * their own timestamps; deliveries, reviews, decisions, human actions, card
 * holds, `manual_assign` and cancellations by the events that recorded them;
 * card and work item status derived from those. Approximations (listed in
 * docs/plans/C-1022.md): a blocker or standby wait that was cleared before
 * the snapshot is not seen, and a status the events do not record falls back
 * to the current one. Every hit therefore still needs a look at the card.
 *
 * C-1023: a work item's `required` flag is rebuilt too (cancelling an item
 * clears it, and SEN-C-876's tester item was made optional before it was
 * cancelled); a card counts as closed from the event that closed it, or its
 * last change when no event names the closure (cancelled through
 * `update_card`, done without a merge).
 *
 * Output: one JSON line per notice, then the notices the patrol actually
 * recorded in the window (`recorded`, with any closed card they list), then
 * a summary line; with `--expect` the process exits 1 unless that card got a
 * manual-item notice by then.
 */
import { parseArgs } from "node:util";
import {
  DISPATCH_STALL_ATTENTION,
  isCardChange,
  MANUAL_ITEM_STALL,
  PROJECT_IDLE_STALL,
  reportUnassignedStalls,
} from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import { Store } from "@cardigan/store";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    db: { type: "string" },
    project: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    "step-min": { type: "string", default: "5" },
    expect: { type: "string" },
    explain: { type: "string", multiple: true },
  },
});
for (const key of ["db", "project", "from", "to"])
  if (!values[key]) throw new Error(`--${key} is required`);
const project = values.project;
const from = Date.parse(values.from);
const to = Date.parse(values.to);
const step = Number(values["step-min"]) * 60_000;
if (!(from < to) || !(step > 0)) throw new Error("Invalid window or step");

const store = Store.open({ dbPath: values.db, migrate: false });
store.database.exec("PRAGMA query_only = ON");
const current = store.uow.read((tx) => loadCommandState(tx, project));
const rows = (table) =>
  store.database
    .prepare(`SELECT doc FROM ${table} WHERE project_id = ?`)
    .all(project)
    .map((r) => JSON.parse(r.doc));
// Events of one command share a timestamp; their sequence keeps the order.
const byTime = (a, b) =>
  a.created_at < b.created_at
    ? -1
    : a.created_at > b.created_at
      ? 1
      : (a.seq ?? 0) - (b.seq ?? 0);
const NOTICE_KINDS = new Set([MANUAL_ITEM_STALL, PROJECT_IDLE_STALL]);
const isNotice = (e) =>
  e.type === DISPATCH_STALL_ATTENTION &&
  e.actor?.kind === "system" &&
  NOTICE_KINDS.has(e.payload?.kind);
const logged = rows("events").sort(byTime);
// The replay sends its own notices; the recorded ones are compared after.
const allEvents = logged.filter((e) => !isNotice(e));
const recordedNotices = logged.filter(
  (e) =>
    isNotice(e) &&
    e.created_at >= new Date(from).toISOString() &&
    e.created_at <= new Date(to).toISOString(),
);
const allTimeline = rows("timeline").sort(byTime);
store.close();

const p = (e) => e.payload ?? {};
/** First event time per (type pattern, payload key value). */
function firstBy(types, key) {
  const found = new Map();
  for (const e of allEvents) {
    if (!types.test(e.type)) continue;
    const ids = [p(e)[key]].flat();
    for (const id of ids)
      if (typeof id === "string" && !found.has(id)) found.set(id, e.created_at);
  }
  return found;
}
const submitted = firstBy(/^delivery_submitted$/, "delivery_id");
const accepted = firstBy(/^delivery_accepted$/, "delivery_id");
const rejected = firstBy(/^delivery_rejected$/, "delivery_id");
const reviewed = firstBy(/^review_submitted$/, "review_id");
// C-1023: a merge confirmation is raised by `system_merge_pending`, not
// `decision_requested`; the first event naming a decision raised it.
const asked = firstBy(/./, "decision_id");
const settled = firstBy(
  /^decision_(resolved|superseded|withdrawn|revoked)$/,
  "decision_id",
);
const requested = firstBy(/^human_action_requested$/, "human_action_id");
const closedAction = firstBy(
  /^human_action_(completed|cancelled)$/,
  "human_action_id",
);
const created = firstBy(/^work_item_created$/, "work_item_id");
const cancelled = firstBy(
  /^(primary_)?work_item_(cancelled|replaced)$|^card_work_items_closed$/,
  "work_item_id",
);
const queuedAt = firstBy(/^run_queued$/, "run_id");
const eventTime = new Map(allEvents.map((e) => [e.id, e.created_at]));
const cardEvents = new Map();
for (const e of allEvents)
  if (e.card_id) {
    const list = cardEvents.get(e.card_id) ?? [];
    list.push(e);
    cardEvents.set(e.card_id, list);
  }
const firstOnCard = (card, types) =>
  (cardEvents.get(card) ?? []).find((e) => types.test(e.type))?.created_at;
const lastChange = (card) =>
  (cardEvents.get(card) ?? []).findLast(isCardChange)?.created_at;
/** Accepted deliveries mostly carry no event: the last passing review accepted them. */
function acceptedAt(v) {
  const at = accepted.get(v.id);
  if (at || v.status !== "accepted") return at;
  const times = current.reviews
    .filter((r) => r.delivery_id === v.id && r.verdict === "pass")
    .flatMap((r) => {
      const t = reviewed.get(r.id);
      return t ? [t] : [];
    })
    .sort();
  return times.at(-1) ?? submitted.get(v.id);
}
const itemCard = new Map(current.work_items.map((w) => [w.id, w.card_id]));
/** When the card's latest completion request was accepted. */
function completedAt(card) {
  const latest = current.deliveries
    .filter(
      (v) =>
        v.kind === "card_completion" && itemCard.get(v.work_item_id) === card,
    )
    .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
    .at(-1);
  return latest ? acceptedAt(latest) : undefined;
}
const CLOSING = /^card_(merged|closed|marked_done|cancelled|superseded)$/;
/** When a now closed card closed: its closing event, else its completion or last change. */
function closedAt(c) {
  if (!["done", "cancelled"].includes(c.status)) return;
  const explicit = (cardEvents.get(c.id) ?? []).find(
    (e) =>
      CLOSING.test(e.type) ||
      (e.type === "card_updated" &&
        ["done", "cancelled"].includes(p(e).status)),
  )?.created_at;
  return (
    explicit ??
    (c.status === "done" ? completedAt(c.id) : undefined) ??
    lastChange(c.id) ??
    c.created_at
  );
}
const merged = new Set(
  allEvents.flatMap((e) =>
    e.type === "card_merged" && e.card_id ? [e.card_id] : [],
  ),
);
function cardStatusAt(c, at) {
  const until = (t) => t !== undefined && t <= at;
  if (until(closedAt(c))) return c.status;
  const started = firstOnCard(c.id, /^(work_item_assigned|run_queued)$/);
  if (!until(started)) return c.status === "backlog" ? "backlog" : "todo";
  // Waiting for the merge since the completion was accepted.
  if (
    (c.status === "awaiting_merge" ||
      (c.status === "done" && merged.has(c.id))) &&
    until(completedAt(c.id))
  )
    return "awaiting_merge";
  return c.status === "review" ? "review" : "in_progress";
}
/**
 * `required` per work item over time. Updates now record it; an older update
 * did not, so a later optional item may have been made optional by one.
 */
const requiredChanges = new Map();
for (const e of allEvents) {
  const q = p(e);
  const id = q.work_item_id;
  if (typeof id !== "string") continue;
  let change;
  if (e.type === "work_item_updated")
    change =
      typeof q.previous_required === "boolean"
        ? { at: e.created_at, before: q.previous_required }
        : { at: e.created_at, legacy: true };
  else if (
    e.type === "work_item_cancelled" &&
    typeof q.previous_required === "boolean"
  )
    change = { at: e.created_at, before: q.previous_required };
  else if (/^(primary_)?work_item_replaced$/.test(e.type))
    change = { at: e.created_at, before: true };
  if (!change) continue;
  const list = requiredChanges.get(id) ?? [];
  list.push(change);
  requiredChanges.set(id, list);
}
function requiredAt(w, at) {
  const list = requiredChanges.get(w.id) ?? [];
  const next = list.find((c) => c.at > at && !c.legacy);
  const value = next ? next.before : w.required;
  if (
    !value &&
    list.some((c) => c.legacy && c.at > at && (!next || c.at <= next.at))
  )
    return { value: true, inferred: true };
  return { value };
}
const manualChanges = allEvents.filter(
  (e) =>
    e.type === "work_item_updated" &&
    typeof p(e).manual_assign === "boolean" &&
    typeof p(e).work_item_id === "string",
);

/** The project as it stood at `at`, rebuilt from the current entities. */
function asOf(at, emitted, inferred) {
  const until = (t) => t !== undefined && t <= at;
  const events = [...allEvents.filter((e) => e.created_at <= at), ...emitted];
  const timeline = allTimeline.filter((t) => t.created_at <= at);
  const cards = current.cards.flatMap((c) => {
    if (c.created_at > at) return [];
    const status = cardStatusAt(c, at);
    const holds = (cardEvents.get(c.id) ?? []).filter(
      (e) =>
        e.created_at <= at &&
        /^card_(hold_set|held|hold_released)$/.test(e.type),
    );
    const held = holds.length
      ? holds.at(-1).type !== "card_hold_released"
      : false;
    const { hold: _hold, ...rest } = c;
    return [
      {
        ...rest,
        status,
        ...(held
          ? {
              hold: c.hold ?? { reason: "replay", set_by: "human", set_at: at },
            }
          : {}),
      },
    ];
  });
  const cardIds = new Set(cards.map((c) => c.id));
  const assignments = current.assignments.flatMap((a) =>
    a.created_at > at
      ? []
      : [
          {
            ...a,
            status:
              a.released_at && a.released_at <= at
                ? "released"
                : a.status === "released"
                  ? "active"
                  : a.status,
          },
        ],
  );
  const owner = new Map();
  for (const a of assignments)
    if (a.scope === "work_item") {
      const seen = owner.get(a.work_item_id);
      if (!seen || a.created_at >= seen.created_at)
        owner.set(a.work_item_id, a);
    }
  const runs = current.runs.flatMap((r) => {
    const queued = r.queue_entered_at ?? queuedAt.get(r.id);
    if (!until(queued) && !until(r.started_at)) return [];
    const done = until(r.finished_at);
    const wait = r.wait_for;
    return [
      {
        ...r,
        status: done ? r.status : until(r.started_at) ? "running" : "queued",
        ...(done ? {} : { outcome: null, finished_at: undefined }),
        ...(until(r.heartbeat_at) ? {} : { heartbeat_at: undefined }),
        ...(r.started_at && !until(r.started_at)
          ? { started_at: undefined }
          : {}),
        wait_for:
          done && wait
            ? wait.resumed_by && !until(eventTime.get(wait.resumed_by))
              ? { condition: wait.condition }
              : wait
            : undefined,
      },
    ];
  });
  const deliveries = current.deliveries.flatMap((v) => {
    if (!until(submitted.get(v.id))) return [];
    const later = current.deliveries.some(
      (o) =>
        o.id !== v.id &&
        o.work_item_id === v.work_item_id &&
        o.kind === v.kind &&
        (o.supersedes === v.id ||
          Number(o.id.slice(2)) > Number(v.id.slice(2))) &&
        until(submitted.get(o.id)),
    );
    const status = until(acceptedAt(v))
      ? "accepted"
      : until(rejected.get(v.id))
        ? "rejected"
        : later
          ? "superseded"
          : "submitted";
    return [{ ...v, status }];
  });
  const reviews = current.reviews.filter((r) => until(reviewed.get(r.id)));
  const latest = new Map();
  for (const v of deliveries)
    if (v.kind !== "card_completion") {
      const seen = latest.get(v.work_item_id);
      if (!seen || Number(v.id.slice(2)) > Number(seen.id.slice(2)))
        latest.set(v.work_item_id, v);
    }
  const work_items = current.work_items.flatMap((w) => {
    if (
      !cardIds.has(w.card_id) ||
      (created.has(w.id) && !until(created.get(w.id)))
    )
      return [];
    const manual = (() => {
      const changes = manualChanges.filter((e) => p(e).work_item_id === w.id);
      const before = changes.filter((e) => e.created_at <= at).at(-1);
      if (before) return p(before).manual_assign;
      const after = changes.find((e) => e.created_at > at);
      return after ? p(after).previous_manual_assign === true : w.manual_assign;
    })();
    const a = owner.get(w.id);
    let status;
    if (until(cancelled.get(w.id))) status = "cancelled";
    else if (w.kind === "produce") {
      const v = latest.get(w.id);
      status = !v
        ? a
          ? "in_progress"
          : "todo"
        : v.status === "accepted"
          ? "accepted"
          : v.status === "rejected"
            ? "changes_requested"
            : "delivered";
    } else {
      const target = w.target_work_item_id
        ? latest.get(w.target_work_item_id)
        : undefined;
      const verdict = target
        ? reviews
            .filter(
              (r) =>
                r.work_item_id === w.id &&
                r.delivery_id === target.id &&
                !r.withdrawn,
            )
            .at(-1)?.verdict
        : undefined;
      status =
        verdict === "pass"
          ? "passed"
          : a && a.status !== "released"
            ? "in_progress"
            : w.status === "ready"
              ? "ready"
              : "todo";
    }
    const {
      manual_assign: _m,
      assignment_id: _a,
      reported_blocker,
      standby_wait,
      replaced_by_work_item_id,
      required: _r,
      ...rest
    } = w;
    const required = requiredAt(w, at);
    if (required.inferred) inferred.add(w.id);
    return [
      {
        ...rest,
        status,
        required: required.value,
        ...(replaced_by_work_item_id && status === "cancelled"
          ? { replaced_by_work_item_id }
          : {}),
        ...(manual ? { manual_assign: true } : {}),
        ...(a ? { assignment_id: a.id } : {}),
        ...(reported_blocker && reported_blocker.reported_at <= at
          ? { reported_blocker }
          : {}),
        ...(standby_wait && standby_wait.registered_at <= at
          ? { standby_wait }
          : {}),
      },
    ];
  });
  const decisions = current.decisions.flatMap((q) => {
    const raised = asked.get(q.id);
    if (raised !== undefined && raised > at) return [];
    const closed = settled.get(q.id) ?? q.resolution?.at;
    return [{ ...q, status: until(closed) ? q.status : "open" }];
  });
  const human_actions = current.human_actions.flatMap((h) => {
    const raised = requested.get(h.id) ?? h.created_at;
    if (raised !== undefined && raised > at) return [];
    const { ready_released, ...rest } = h;
    return [
      {
        ...rest,
        status: until(closedAction.get(h.id) ?? h.result?.at)
          ? h.status === "open"
            ? "done"
            : h.status
          : "open",
        ...(ready_released && ready_released.at <= at
          ? { ready_released }
          : {}),
      },
    ];
  });
  return {
    ...current,
    cards,
    assignments,
    runs,
    deliveries,
    reviews,
    work_items,
    decisions,
    human_actions,
    events,
    timeline,
  };
}

const system = { kind: "system", project_id: project };
const emitted = [];
let n = 0;
const ports = (iso) => ({
  clock: { now: () => iso },
  ids: {
    next: (_p, kind) => `${kind}-replay-${++n}`,
    nextTimelineEntryId: (_p, card) => `${card}#replay-${++n}`,
    nextEventId: () => `replay${String(++n).padStart(20, "0")}`,
    nextEventSequence: () => 1_000_000 + ++n,
    nextAttachmentId: () => `attachment-replay-${++n}`,
  },
});
/**
 * C-1023 `--explain CARD@TIME`: what the rebuilt state holds for one card at
 * one instant, i.e. every input `quietCards` and `manualWaiting` look at, so
 * a missing notice can be traced to the condition that held it back.
 */
function explain(card, at) {
  const s = asOf(at, [], new Set());
  const c = s.cards.find((x) => x.id === card);
  if (!c) return { card, at, exists: false };
  const items = s.work_items.filter((w) => w.card_id === card);
  const ids = new Set(items.map((w) => w.id));
  const owners = s.assignments.filter(
    (a) => a.scope === "work_item" && ids.has(a.work_item_id),
  );
  const ownerIds = new Set(owners.map((a) => a.id));
  const runs = s.runs.filter((r) => ownerIds.has(r.assignment_id));
  const touches = (x) =>
    x.card_id === card ||
    (x.affected_cards ?? []).includes(card) ||
    [...(x.affected_work_items ?? []), ...(x.blocked_work_items ?? [])].some(
      (w) => ids.has(w),
    );
  const delivered = new Map(
    s.deliveries
      .filter((v) => ids.has(v.work_item_id))
      .map((v) => [v.id, v.status]),
  );
  return {
    card,
    at,
    status: c.status,
    hold: !!c.hold,
    story: !!c.story,
    early_start: !!c.early_start,
    depends_on_cards: c.depends_on_cards ?? [],
    open_children: s.cards
      .filter(
        (x) =>
          x.parent_card_id === card &&
          !["done", "cancelled"].includes(x.status),
      )
      .map((x) => x.id),
    last_change: (cardEvents.get(card) ?? [])
      .filter((e) => e.created_at <= at && isCardChange(e))
      .at(-1)?.type,
    // The card's latest events up to the instant and whether each counted
    // as a change (restarting the quiet clock).
    recent_events: (cardEvents.get(card) ?? [])
      .filter((e) => e.created_at <= at)
      .slice(-12)
      .map((e) => ({
        at: e.created_at,
        type: e.type,
        actor: e.actor?.kind === "assignment" ? e.actor.role_id : e.actor?.kind,
        change: isCardChange(e),
      })),
    runs: runs.map((r) => ({
      id: r.id,
      status: r.status,
      wait_for: r.wait_for ?? r.pending_finish?.wait_for ?? null,
    })),
    human_actions: s.human_actions
      .filter((h) => h.status === "open" && touches(h))
      .map((h) => ({
        id: h.id,
        ready_when: !!h.ready_when,
        ready_released: !!h.ready_released,
      })),
    decisions: s.decisions
      .filter((q) => q.blocking && touches(q))
      .map((q) => ({ id: q.id, status: q.status, raised: asked.get(q.id) })),
    work_items: items.map((w) => ({
      id: w.id,
      kind: w.kind,
      status: w.status,
      required: w.required,
      manual_assign: !!w.manual_assign,
      owner: owners.find(
        (a) => a.work_item_id === w.id && a.status !== "released",
      )?.id,
      replaced_by: w.replaced_by_work_item_id,
      reported_blocker: w.reported_blocker
        ? {
            needs: w.reported_blocker.needs,
            resume_when: w.reported_blocker.resume_when?.kind ?? null,
          }
        : undefined,
      standby: w.standby_wait?.condition?.kind,
      target: w.target_work_item_id,
    })),
    deliveries: Object.fromEntries(delivered),
  };
}
for (const spec of values.explain ?? []) {
  const [card, at] = spec.split("@");
  console.log(
    JSON.stringify({
      explain: explain(card, new Date(Date.parse(at)).toISOString()),
    }),
  );
}
const hits = [];
for (let t = from; t <= to; t += step) {
  const iso = new Date(t).toISOString();
  const inferred = new Set();
  const result = reportUnassignedStalls(
    asOf(iso, emitted, inferred),
    system,
    ports(iso),
  );
  if (!result.ok) throw new Error(`${iso}: ${JSON.stringify(result.error)}`);
  for (const e of result.value.events) {
    emitted.push(e);
    const q = e.payload;
    const hit = {
      at: iso,
      kind: q.kind,
      card_id: q.card_id ?? null,
      work_items:
        q.work_item_ids ??
        q.work_items ??
        (q.work_item_id ? [q.work_item_id] : []),
      deliveries: q.delivery_ids ?? [],
      cards: q.cards ?? [],
      queued_runs: q.queued_runs ?? [],
      since: q.since ?? q.idle_since ?? null,
      repeat: !!q.repeat_of,
    };
    // Items whose `required` came from an older update that did not record it.
    const guessed = hit.work_items.filter((w) => inferred.has(w));
    if (guessed.length) hit.inferred_required = guessed;
    hits.push(hit);
    console.log(JSON.stringify(hit));
  }
}
const firstManual = new Map();
for (const h of hits)
  if (h.kind === MANUAL_ITEM_STALL && !firstManual.has(h.card_id))
    firstManual.set(h.card_id, h.at);
const cardsById = new Map(current.cards.map((c) => [c.id, c]));
const recordedManual = new Map();
const closedListed = new Set();
for (const e of recordedNotices) {
  const q = e.payload;
  const listed = q.cards ?? [];
  // Cards a recorded notice listed although they were closed by then.
  const closed = listed.filter((id) => {
    const c = cardsById.get(id);
    return c && ["done", "cancelled"].includes(cardStatusAt(c, e.created_at));
  });
  for (const id of closed) closedListed.add(id);
  if (q.kind === MANUAL_ITEM_STALL && !recordedManual.has(q.card_id))
    recordedManual.set(q.card_id, e.created_at);
  console.log(
    JSON.stringify({
      recorded: {
        at: e.created_at,
        kind: q.kind,
        card_id: q.card_id ?? null,
        work_items: q.work_item_ids ?? q.work_items ?? [],
        cards: listed,
        closed_cards: closed,
        since: q.since ?? q.idle_since ?? null,
        repeat: !!q.repeat_of,
      },
    }),
  );
}
const only = (a, b) => [...a.keys()].filter((k) => !b.has(k));
const summary = {
  project,
  window: [values.from, values.to],
  step_min: Number(values["step-min"]),
  notices: hits.length,
  manual_item_cards: Object.fromEntries(firstManual),
  project_idle: hits.filter((h) => h.kind === PROJECT_IDLE_STALL).length,
  recorded: {
    notices: recordedNotices.length,
    manual_item_cards: Object.fromEntries(recordedManual),
    project_idle: recordedNotices.filter(
      (e) => e.payload.kind === PROJECT_IDLE_STALL,
    ).length,
    closed_cards_listed: [...closedListed],
    // Manual-item cards only one side reported, for the false/missed review.
    manual_item_only_recorded: only(recordedManual, firstManual),
    manual_item_only_replayed: only(firstManual, recordedManual),
  },
};
let ok = true;
if (values.expect) {
  const [card, by] = values.expect.split("@");
  const at = firstManual.get(card);
  ok = !!at && at <= new Date(Date.parse(by)).toISOString();
  summary.expect = { card, by, first_notice: at ?? null, ok };
}
console.log(JSON.stringify({ summary }));
if (!ok) process.exitCode = 1;
