import { cardDependenciesAllowStart } from "../card-dependencies.js";
import { isDecisionOther } from "../decision-other.js";
import { openDistillation } from "../distillation.js";
import type { Actor, Card, Delivery, Event, WorkItem } from "../entities.js";
import {
  appendEvents,
  eventsForDecision,
  eventsOfType,
  eventsOfTypes,
} from "../event-index.js";
import { flowAtLeast } from "../flow.js";
import type { WorkItemId } from "../ids.js";
import { validSystemReminderPolicy } from "../preferences.js";
import { isCompletionVerifier } from "../templates.js";
import { assignWorkItem } from "./assign-work-item.js";
import { dependencyState } from "./card-dependencies.js";
import { missingIndependentReview } from "./completion-binding.js";
import {
  attempt,
  CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";
import {
  automaticEmployeeSelection,
  noProjectEmployee,
} from "./employee-assignment.js";
import { effectivePreMergeChecks } from "./pre-merge-checks.js";
import { projectPreferences } from "./preferences.js";
import { invalidateReviewReuse } from "./review-reuse.js";
import { screenshotCheckEnforced } from "./screenshot-check.js";
import { invalidateSystemCompletions } from "./system-completion-invalidation.js";
import { resolveCardTemplate } from "./templates.js";
import { canStartWork } from "./workflow.js";

const payload = (e: Event) => e.payload as Record<string, unknown>;
const noAssignment = (d: CommandDraft, w: WorkItem) =>
  !w.assignment_id &&
  !d
    .list("assignments")
    .some((a) => a.scope === "work_item" && a.work_item_id === w.id);
const openItem = (d: CommandDraft, w: WorkItem) => {
  const card = d.get("cards", w.card_id);
  return (
    card &&
    !card.hold &&
    cardDependenciesAllowStart(dependencyState(d), card) &&
    !["backlog", "done", "cancelled"].includes(card.status) &&
    !w.manual_assign &&
    !w.replaced_by_work_item_id &&
    !w.reported_blocker &&
    ![
      "cancelled",
      "passed",
      "accepted",
      "blocked",
      "waiting_decision",
    ].includes(w.status)
  );
};

/** Require the newest live delivery of the correct producer and kind to request this verifier. */
function reviewTarget(d: CommandDraft, w: WorkItem): Delivery | undefined {
  if (w.kind !== "verify") return;
  const card = d.card(w.card_id);
  const template = resolveCardTemplate(d, card);
  const completion = !w.target_work_item_id;
  if (
    completion &&
    (!isCompletionVerifier(template, w) ||
      template.completion.mode !== "review" ||
      template.completion.reviewer === "human")
  )
    return;
  const producer = d
    .list("work_items")
    .find(
      (p) =>
        p.card_id === w.card_id &&
        p.kind === "produce" &&
        (completion
          ? p.template_key === template.primary_work_item_key
          : p.id === w.target_work_item_id),
    );
  if (!producer || producer.status === "cancelled") return;
  const latest = d
    .list("deliveries")
    .filter(
      (v) =>
        v.work_item_id === producer.id &&
        (v.kind === "card_completion") === completion &&
        v.status !== "superseded",
    )
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
  return latest?.requested_verifiers.includes(w.id) ? latest : undefined;
}

export function autoAssignVerifier(
  state: CommandState,
  actor: Actor,
  p: { work_item_id: WorkItemId },
  ports: CommandPorts,
) {
  return command(
    state,
    actor,
    "auto_assign_verifier",
    ports,
    (d) => assignVerifier(d, p.work_item_id),
    invalidateReviewReuse,
  );
}

/**
 * C-1020: PM's own `assign` right after `create_work_item` (or a slot swap)
 * wins; only then does the system pick an owner.
 */
export const ADDED_PRODUCER_GRACE_MS = 5 * 60_000;

/** C-1020: card states in which a newly added or replacement producer waits for work. */
export const ACTIVE_PRODUCER_CARD_STATUSES: readonly Card["status"][] = [
  "in_progress",
  "review",
];

/**
 * Why the system may assign this producer, if at all: a scheduled card's
 * first producer (C-384), or a producer created with `create_work_item` on a
 * card already in progress, including one that took over the primary slot,
 * once PM has had `ADDED_PRODUCER_GRACE_MS` to assign it (C-1020). Never historical ownership: an item that ever had an Assignment
 * is left to PM.
 */
function producerAutoAssignment(
  d: CommandDraft,
  item: WorkItem,
): "first_producer" | "added_producer" | undefined {
  if (item.kind !== "produce") return;
  const card = d.card(item.card_id);
  let why: "first_producer" | "added_producer";
  if (card.status === "todo") {
    if (
      item.template_key !== resolveCardTemplate(d, card).primary_work_item_key
    )
      return;
    why = "first_producer";
  } else if (
    !card.story &&
    ACTIVE_PRODUCER_CARD_STATUSES.includes(card.status) &&
    ["todo", "ready"].includes(item.status)
  ) {
    // Template items (e.g. a release chain's later steps) stay with PM as before.
    const added = addedAt(d, item);
    if (
      !added ||
      Date.parse(d.now) - Date.parse(added) < ADDED_PRODUCER_GRACE_MS
    )
      return;
    why = "added_producer";
  } else return;
  if (
    !openItem(d, item) ||
    !noAssignment(d, item) ||
    !canStartWork({ item, work_items: d.list("work_items") }) ||
    d
      .list("decisions")
      .some(
        (q) =>
          q.blocking &&
          ["open", "provisional"].includes(q.status) &&
          q.affected_work_items.includes(item.id),
      ) ||
    (why === "first_producer" &&
      d
        .list("work_items")
        .some(
          (w) =>
            w.card_id === card.id &&
            w.kind === "produce" &&
            !noAssignment(d, w),
        ))
  )
    return;
  return why;
}

/**
 * C-1020: when PM last created this producer with `create_work_item` or
 * moved the primary slot to it; undefined for template items.
 */
function addedAt(d: CommandDraft, item: WorkItem): string | undefined {
  let at: string | undefined;
  for (const e of eventsOfTypes(d.state.events, [
    "work_item_created",
    "primary_work_item_replaced",
  ]))
    if (
      e.card_id === item.card_id &&
      (e.type === "work_item_created"
        ? payload(e).work_item_id === item.id
        : payload(e).replacement_work_item_id === item.id) &&
      (!at || e.created_at > at)
    )
      at = e.created_at;
  return at;
}

/** C-384 / C-1020: a scheduled card's first producer, or one added to an active card. */
export function autoAssignProducer(
  state: CommandState,
  actor: Actor,
  p: { work_item_id: WorkItemId },
  ports: CommandPorts,
) {
  return command(state, actor, "auto_assign_producer", ports, (d) => {
    ensure(actor.kind === "system", "unauthorized", "只有系统可以自动派工");
    const item = d.work(p.work_item_id);
    const card = d.card(item.card_id);
    const why = producerAutoAssignment(d, item);
    if (!why) return null;
    const selection = automaticEmployeeSelection(d, item);
    const result = attempt(() => {
      ensure(
        selection.employee,
        "invariant_violation",
        noProjectEmployee(item.role_id),
      );
      return assignWorkItem(
        d,
        {
          work_item_id: item.id,
          role_id: item.role_id,
          employee_id: selection.employee.id,
        },
        why,
      );
    });
    if (result.ok) return result.value;
    const candidates = selection.candidates.map((c) => ({
      employee_id: c.employee.id,
      reason: c.reason ?? result.error.message,
    }));
    const reason = [
      result.error.message,
      ...candidates.map((c) => `${c.employee_id}：${c.reason}`),
    ].join("；");
    if (
      !eventsOfType(state.events, "system_assignment_deferred").some(
        (e) =>
          payload(e).work_item_id === item.id &&
          payload(e)[why] === true &&
          payload(e).reason === reason,
      )
    )
      d.emit(
        "system_assignment_deferred",
        card.id,
        {
          rule: "C-225/auto-assign",
          [why]: true,
          work_item_id: item.id,
          reason,
          candidates,
        },
        {
          type: "system",
          body: `${why === "first_producer" ? "首个产出项" : "进行中卡片的新产出项"} ${item.id} 自动指派未完成：${reason}`,
          work_item_id: item.id,
        },
      );
    return null;
  });
}

/** Commands that can make verification work ready opt into the transactional rule. */
export const commandWithReadyVerifiers: typeof command = (
  state,
  actor,
  tool,
  ports,
  operation,
) =>
  command(state, actor, tool, ports, operation, (d) => {
    assignReadyVerifiers(d);
    invalidateReviewReuse(d);
    invalidateSystemCompletions(d);
  });

/** Final command effects and system assignments are committed by the same unit of work. */
export function assignReadyVerifiers(d: CommandDraft): void {
  if (
    !d.list("cards").some((card) => flowAtLeast(card, 5)) &&
    d.list("project_preferences").find((p) => p.id === d.state.project_id)
      ?.system_auto_assign_verifiers !== true
  )
    return;
  const ready = d.changes
    .flatMap((c) =>
      c.collection === "work_items" &&
      c.entity.kind === "verify" &&
      c.entity.status === "ready" &&
      !c.entity.assignment_id &&
      !c.entity.manual_assign
        ? [c.entity.id]
        : [],
    )
    .sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)));
  if (!ready.length) return;
  // Keep the triggering actor on its events; only these derived actions use system authority.
  const system = new CommandDraft(
    { ...d.state, events: appendEvents(d.state.events, d.events) },
    { kind: "system", project_id: d.state.project_id },
    "auto_assign_verifier",
    d.ports,
  );
  for (const c of d.changes) system.put(c.collection, c.entity);
  for (const id of ready) assignVerifier(system, id);
  for (const c of system.changes) d.put(c.collection, c.entity);
  d.events.push(...system.events);
  d.timeline.push(...system.timeline);
  d.token_requests.push(...system.token_requests);
}

function assignVerifier(d: CommandDraft, workItemId: WorkItemId) {
  const item = d.work(workItemId);
  if (
    !flowAtLeast(d.card(item.card_id), 5) &&
    d.list("project_preferences").find((p) => p.id === d.state.project_id)
      ?.system_auto_assign_verifiers !== true
  )
    return null;
  if (item.kind !== "verify" || !openItem(d, item) || !noAssignment(d, item))
    return null;
  const target = reviewTarget(d, item);
  if (!target) return null;
  const selection = automaticEmployeeSelection(d, item);
  // All shared assign checks precede writes. Failure keeps the ready item for PM Ops.
  const selected = attempt(() => {
    ensure(
      selection.employee,
      "invariant_violation",
      noProjectEmployee(item.role_id),
    );
    return assignWorkItem(
      d,
      {
        work_item_id: item.id,
        role_id: item.role_id,
        employee_id: selection.employee.id,
      },
      target.id,
    );
  });
  if (selected.ok) return selected.value;
  const candidates = selection.candidates.map((c) => ({
    employee_id: c.employee.id,
    reason: c.reason ?? selected.error.message,
  }));
  const reason = [
    selected.error.message,
    ...candidates.map((c) => `${c.employee_id}：${c.reason}`),
  ].join("；");
  if (
    !appendEvents(d.state.events, d.events).some(
      (e) =>
        e.type === "system_assignment_deferred" &&
        payload(e).work_item_id === item.id &&
        payload(e).delivery_id === target.id &&
        payload(e).reason === reason,
    )
  )
    d.emit(
      "system_assignment_deferred",
      item.card_id,
      {
        rule: "C-225/auto-assign",
        work_item_id: item.id,
        delivery_id: target.id,
        reason,
        candidates,
      },
      {
        type: "system",
        body: `系统未能指派 ${item.id}：${reason}`,
        work_item_id: item.id,
      },
    );
  return null;
}

interface Wait {
  key: string;
  since: string;
  card_id: WorkItem["card_id"];
  work_item_id?: WorkItemId;
  assignment_id?: WorkItem["assignment_id"];
  delivery_id?: Delivery["id"];
  label?: string;
  after_minutes: number;
  body: string;
}

/** Persistent wait cycles: process restarts, repeated ticks and config edits cannot reset the count. */
export function remindSystemWaits(
  state: CommandState,
  actor: Actor,
  ports: CommandPorts,
) {
  return command(state, actor, "remind_system_waits", ports, (d) => {
    const policy = projectPreferences(state).system_reminder_policy;
    const waits = systemWaits(d, d.now);
    const starts = new Map<string, Event>();
    const closed = new Set(
      eventsOfType(state.events, "system_wait_closed").map(
        (e) => payload(e).wait_id,
      ),
    );
    for (const e of eventsOfType(state.events, "system_wait_started"))
      if (typeof payload(e).key === "string" && !closed.has(e.id))
        starts.set(payload(e).key as string, e);
    for (const [key, e] of starts)
      if (!waits.some((w) => w.key === key))
        d.emit("system_wait_closed", e.card_id, { wait_id: e.id });
    for (const wait of waits) {
      if (!policy) continue;
      let start = starts.get(wait.key);
      if (!start)
        start = d.emit("system_wait_started", wait.card_id, {
          key: wait.key,
          since: eventsOfType(state.events, "system_wait_started").some(
            (e) => payload(e).key === wait.key,
          )
            ? d.now
            : wait.since,
          rule: "C-225/reminder",
          ...(wait.work_item_id ? { work_item_id: wait.work_item_id } : {}),
          ...(wait.label ? { label: wait.label } : {}),
        });
      const sent = eventsOfType(state.events, "system_wait_reminded").filter(
        (e) => payload(e).wait_id === start.id,
      );
      const deferred =
        wait.delivery_id &&
        eventsOfType(state.events, "system_assignment_deferred").some(
          (e) =>
            payload(e).work_item_id === wait.work_item_id &&
            payload(e).delivery_id === wait.delivery_id,
        );
      // Auto-assignment fallback already notified Ops for this delivery; no second timer notice.
      if (
        deferred ||
        (sent.length && !policy.repeat) ||
        sent.length >= policy.max_reminders
      )
        continue;
      const from =
        sent.at(-1)?.created_at ??
        (typeof payload(start).since === "string"
          ? (payload(start).since as string)
          : start.created_at);
      const minutes = sent.length
        ? policy.repeat_interval_minutes
        : wait.after_minutes;
      if (
        minutes === null ||
        !Number.isFinite(Date.parse(d.now)) ||
        !Number.isFinite(Date.parse(from)) ||
        Date.parse(d.now) - Date.parse(from) < minutes * 60_000
      )
        continue;
      d.emit(
        "system_wait_reminded",
        wait.card_id,
        {
          rule: "C-225/reminder",
          wait_id: start.id,
          key: wait.key,
          count: sent.length + 1,
          body: wait.body,
          ...(wait.work_item_id ? { work_item_id: wait.work_item_id } : {}),
          ...(wait.assignment_id ? { assignment_id: wait.assignment_id } : {}),
        },
        {
          type: "system",
          body: wait.body,
          ...(wait.work_item_id ? { work_item_id: wait.work_item_id } : {}),
        },
      );
    }
    return null;
  });
}

/** Wait from persisted readiness facts; enabling the timer starts observation, never backfills old alerts. */
function waitSince(
  d: CommandDraft,
  at: string,
  times: readonly (string | undefined)[],
) {
  const enabled = eventsOfType(d.state.events, "project_preferences_updated")
    .filter(
      (e) =>
        payload(e).preference === "system_reminders" &&
        payload(e).new_value === true,
    )
    .at(-1)?.created_at;
  const valid = [...times, enabled].filter(
    (s): s is string =>
      !!s && Number.isFinite(Date.parse(s)) && Date.parse(s) <= Date.parse(at),
  );
  return valid.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? at;
}

/** Review events identify a Review and Delivery, not a work item. */
function reviewConcernsDependency(
  state: CommandState,
  item: WorkItem,
  event: Event,
) {
  if (event.type !== "review_submitted") return false;
  const review = state.reviews.find(
    (r) =>
      r.id === payload(event).review_id &&
      r.delivery_id === payload(event).delivery_id,
  );
  const delivery = state.deliveries.find((v) => v.id === review?.delivery_id);
  return (
    !!review &&
    !!delivery &&
    (item.depends_on.includes(review.work_item_id) ||
      (delivery.kind !== "card_completion" &&
        item.depends_on.includes(delivery.work_item_id)))
  );
}

function systemWaits(d: CommandDraft, at: string): Wait[] {
  const state = d.state;
  const pref = projectPreferences(d.state),
    policy = pref.system_reminder_policy;
  const epoch = eventsOfType(state.events, "project_preferences_updated")
    .filter(
      (e) =>
        payload(e).preference === "system_reminders" &&
        payload(e).new_value === true,
    )
    .at(-1)?.id;
  const waits: Wait[] = [];
  if (
    pref.system_reminders === true &&
    policy &&
    validSystemReminderPolicy(policy)
  ) {
    if (policy.unassigned_ready_after_minutes !== null)
      for (const item of state.work_items) {
        if (!openItem(d, item) || !noAssignment(d, item)) continue;
        const target = reviewTarget(d, item);
        const card = d.card(item.card_id);
        if (
          item.kind === "verify"
            ? !target
            : !["todo", "in_progress"].includes(card.status) ||
              !canStartWork({ item, work_items: state.work_items })
        )
          continue;
        // Holds and resumptions start a new cycle, including changes between scans.
        const hold =
          state.events
            .filter(
              (e) =>
                e.type === "work_item_updated" &&
                payload(e).work_item_id === item.id &&
                (payload(e).manual_assign !== undefined ||
                  payload(e).reported_blocker_cleared === true ||
                  (Array.isArray(payload(e).resume_work_items) &&
                    (payload(e).resume_work_items as unknown[]).includes(
                      item.id,
                    ))),
            )
            .at(-1)?.id ?? "";
        const facts = state.events.filter(
          (e) =>
            e.card_id === item.card_id &&
            ((e.type === "delivery_submitted" &&
              target?.id === payload(e).delivery_id) ||
              (e.type === "work_item_created" &&
                payload(e).work_item_id === item.id) ||
              (["delivery_accepted", "work_item_updated"].includes(e.type) &&
                item.depends_on.includes(
                  payload(e).work_item_id as WorkItemId,
                )) ||
              reviewConcernsDependency(state, item, e) ||
              (e.type === "card_updated" && payload(e).status === "todo") ||
              e.id === hold),
        );
        const since = waitSince(d, at, [
          card.created_at,
          ...facts.map((e) => e.created_at),
        ]);
        waits.push({
          key: JSON.stringify(["ready", item.id, target?.id, hold, epoch]),
          since,
          card_id: item.card_id,
          work_item_id: item.id,
          ...(target ? { delivery_id: target.id } : {}),
          after_minutes: policy.unassigned_ready_after_minutes,
          body: `${item.id} 已就绪但尚未指派，请安排负责人。`,
        });
      }
    if (policy.pre_merge_check_pending_after_minutes !== null)
      for (const card of state.cards) {
        if (card.hold || card.status !== "awaiting_merge") continue;
        for (const check of effectivePreMergeChecks(
          card,
          state.work_items,
          state.deliveries,
          screenshotCheckEnforced(state),
        )) {
          if (check.status !== "pending") continue;
          const reserved =
            check.label === "独立复核" ||
            (check.label === "截图核对" && screenshotCheckEnforced(state));
          const reviewers = reserved
            ? state.work_items.filter(
                (w) =>
                  w.card_id === card.id &&
                  w.kind === "verify" &&
                  w.role_id === "independent_reviewer" &&
                  w.status !== "cancelled" &&
                  !w.replaced_by_work_item_id,
              )
            : [];
          // Reserved checks are driven by the verifier; unassigned items use the ready timer.
          const recipients = reserved
            ? reviewers.filter(
                (w) =>
                  !w.manual_assign &&
                  w.assignment_id &&
                  state.assignments.some(
                    (a) => a.id === w.assignment_id && a.status === "active",
                  ),
              )
            : [undefined];
          const versions = state.deliveries
            .filter(
              (v) =>
                v.status !== "superseded" &&
                v.kind !== "card_completion" &&
                state.work_items.some(
                  (w) => w.id === v.work_item_id && w.card_id === card.id,
                ),
            )
            .map((v) => v.id)
            .sort();
          const completionIds = state.deliveries
            .filter(
              (v) =>
                v.status !== "superseded" &&
                v.kind === "card_completion" &&
                state.work_items.some(
                  (w) => w.id === v.work_item_id && w.card_id === card.id,
                ),
            )
            .map((v) => v.id);
          const facts = state.events.filter(
            (e) =>
              e.card_id === card.id &&
              ((e.type === "delivery_submitted" &&
                versions.includes(payload(e).delivery_id as Delivery["id"])) ||
                (["review_submitted", "completion_reviewed"].includes(e.type) &&
                  completionIds.includes(
                    payload(e).delivery_id as Delivery["id"],
                  ))),
          );
          for (const reviewer of recipients) {
            const hold = reviewer
              ? eventsOfType(state.events, "work_item_updated").findLast(
                  (e) =>
                    payload(e).work_item_id === reviewer.id &&
                    payload(e).manual_assign !== undefined,
                )
              : undefined;
            const since = waitSince(
              d,
              at,
              facts.length || hold
                ? [
                    check.updated_at,
                    ...facts.map((e) => e.created_at),
                    hold?.created_at,
                  ]
                : [at],
            );
            waits.push({
              key: JSON.stringify([
                "check",
                card.id,
                check.label,
                check.updated_at,
                versions,
                completionIds,
                reviewer?.id,
                hold?.id ?? null,
                epoch,
              ]),
              since,
              card_id: card.id,
              label: check.label,
              ...(reviewer
                ? {
                    work_item_id: reviewer.id,
                    assignment_id: reviewer.assignment_id,
                  }
                : {}),
              after_minutes: policy.pre_merge_check_pending_after_minutes,
              body: `合并前核对「${check.label}」仍待完成，请核对当前交付。`,
            });
          }
        }
      }
  }
  return waits;
}

/** Read model used by Needs You and PM Ops; stale or handled waits disappear immediately. */
export function systemRuleAttention(d: CommandDraft, now: string) {
  const state = d.state;
  const pref = projectPreferences(state);
  const waits = systemWaits(d, now);
  const latest = new Map<string, Event>();
  // C-1018: sets and a card map instead of a scan per event (production has
  // thousands of reminders and closed waits).
  const waitKeys = new Set(waits.map((w) => w.key));
  // C-649: only these three types matter; the type index keeps history order.
  const closedWaits = new Set(
    eventsOfType(state.events, "system_wait_closed").map(
      (closed) => payload(closed).wait_id,
    ),
  );
  const cards = new Map<string, Card>();
  for (const card of state.cards)
    if (!cards.has(card.id)) cards.set(card.id, card);
  for (const e of eventsOfTypes(state.events, [
    "system_assignment_deferred",
    "system_completion_deferred",
    "system_wait_reminded",
    "design_followups_missing",
    "design_outcome_undecided",
  ])) {
    if (e.actor.kind === "assignment" || !e.card_id) continue;
    // C-954: a design card's missing or undecided follow-up stays listed until fixed.
    if (
      e.type === "design_followups_missing" ||
      e.type === "design_outcome_undecided"
    ) {
      const card = cards.get(e.card_id);
      const outcome = card?.design_outcome;
      if (
        card &&
        card.status !== "cancelled" &&
        (e.type === "design_followups_missing"
          ? card.status !== "done" && !outcome?.followups.length
          : outcome?.undecided?.decision_id === payload(e).decision_id &&
            outcome?.undecided?.reason === payload(e).reason)
      )
        latest.set(`design:${card.id}`, e);
      continue;
    }
    if (e.actor.kind !== "system") continue;
    const p = payload(e);
    if (
      e.type === "system_assignment_deferred" &&
      (p.first_producer === true ||
        p.added_producer === true ||
        pref.system_auto_assign_verifiers === true ||
        state.cards.some((c) => c.id === e.card_id && flowAtLeast(c, 5)))
    ) {
      const item = state.work_items.find((w) => w.id === p.work_item_id);
      if (
        !item ||
        !openItem(d, item) ||
        !noAssignment(d, item) ||
        (p.first_producer === true
          ? item.kind !== "produce" ||
            d.card(item.card_id).status !== "todo" ||
            !canStartWork({ item, work_items: d.list("work_items") })
          : p.added_producer === true
            ? producerAutoAssignment(d, item) !== "added_producer"
            : reviewTarget(d, item)?.id !== p.delivery_id)
      )
        continue;
      latest.set(`assign:${item.id}`, e);
    }
    if (e.type === "system_completion_deferred") {
      const card = cards.get(e.card_id);
      if (
        card &&
        !["done", "cancelled"].includes(card.status) &&
        missingIndependentReview(d, card)
      )
        latest.set(`completion:${card.id}`, e);
    }
    if (
      e.type === "system_wait_reminded" &&
      waitKeys.has(p.key as string) &&
      !closedWaits.has(p.wait_id)
    )
      latest.set(`wait:${p.wait_id}`, e);
  }
  // C-958: a distillation waiting for PM Office's draft or design check.
  const distilling = state.cards.flatMap((card) => {
    const open =
      card.status === "cancelled" ? undefined : openDistillation(card);
    if (!open || open.status === "awaiting_owner") return [];
    return [
      {
        event_id: open.event_id,
        card_id: card.id,
        work_item_id: null,
        assignment_id: null,
        detail:
          open.status === "requested"
            ? `所有者要求提炼成规范（#${open.number}${open.request ? `：${open.request}` : ""}${open.returned ? `；上次退回：${open.returned.note}` : ""}），请 PM Office 起草`
            : `提炼草稿 #${open.number} 是界面类，等设计总监核对后用 distillation.design_check 登记`,
        waited_ms: Math.max(0, Date.parse(now) - Date.parse(open.updated_at)),
      },
    ];
  });
  // C-1077: an owner's "其他" on a completion review waits for PM Office to
  // carry it out; a design card already lists it as its undecided follow-up.
  const unread = state.decisions.flatMap((q) => {
    if (
      q.trigger !== "completion_review" ||
      q.kind !== "approve" ||
      !("delivery_id" in q.target) ||
      !q.card_id ||
      q.status !== "resolved" ||
      !isDecisionOther(q.resolution?.option) ||
      q.other_reading
    )
      return [];
    const card = cards.get(q.card_id);
    const target = q.target.delivery_id;
    const delivery = state.deliveries.find((v) => v.id === target);
    const resolved = eventsForDecision(state.events, q.id).find(
      (e) => e.type === "decision_resolved",
    );
    if (
      card?.status !== "review" ||
      delivery?.status !== "submitted" ||
      card.design_outcome?.undecided?.decision_id === q.id ||
      !resolved ||
      state.decisions.some(
        (n) =>
          n.card_id === q.card_id &&
          n.trigger === "completion_review" &&
          Number(n.id.slice(2)) > Number(q.id.slice(2)),
      )
    )
      return [];
    return [
      {
        event_id: resolved.id,
        card_id: card.id,
        work_item_id: delivery.work_item_id,
        assignment_id: null,
        detail: `验收拍板 ${q.id} 所有者选了“其他”：“${q.resolution?.raw_quote ?? ""}”。请 PM Office 按原话用 record_decision 的 other_reading 落实，不要重发同一个拍板`,
        waited_ms: Math.max(
          0,
          Date.parse(now) - Date.parse(resolved.created_at),
        ),
      },
    ];
  });
  return [...latest.values()]
    .flatMap((e) =>
      e.card_id
        ? [
            {
              event_id: e.id,
              card_id: e.card_id,
              work_item_id:
                typeof payload(e).work_item_id === "string"
                  ? (payload(e).work_item_id as WorkItemId)
                  : null,
              assignment_id:
                typeof payload(e).assignment_id === "string"
                  ? (payload(e).assignment_id as string)
                  : null,
              detail:
                e.type === "system_completion_deferred" ||
                e.type === "design_followups_missing"
                  ? String(payload(e).reason)
                  : e.type === "design_outcome_undecided"
                    ? payload(e).reason === "other"
                      ? `设计卡验收拍板 ${payload(e).decision_id} 所有者选了“其他”，后续去向未定。请 PM Office 按原话用 record_decision 的 other_reading 落实，不要重发同一个拍板`
                      : `设计卡所选方案需要改代码，后续去向还没有实现卡`
                    : e.type === "system_assignment_deferred"
                      ? `系统未能指派 ${payload(e).work_item_id}：${payload(e).reason}`
                      : String(payload(e).body),
              waited_ms: Math.max(
                0,
                Date.parse(now) - Date.parse(e.created_at),
              ),
            },
          ]
        : [],
    )
    .concat(distilling, unread);
}
