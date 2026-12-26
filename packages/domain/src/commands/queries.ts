import {
  cardCriticalPathLengths,
  cardDependenciesAllowStart,
  cardDependencyView,
} from "../card-dependencies.js";
import { type CardDerivedFields, deriveCardFields } from "../card-derived.js";
import {
  CROSS_CARD_REFERENCE_NOTICE,
  cardReadAccess,
  isReferenceCard,
  referenceReadState,
} from "../card-read.js";
import { groupHumanDecisions } from "../decision-groups.js";
import {
  deriveCardStatus,
  deriveReviewMatrix,
  isReviewStale,
} from "../derived.js";
import type {
  Actor,
  Card,
  CardView,
  Decision,
  Delivery,
  HumanAction,
  Review,
  TimelineEntry,
  Timestamp,
  WorkItem,
} from "../entities.js";
import { eventsForDecision, eventsOfType } from "../event-index.js";
import {
  cardMerged,
  cardOutcome,
  isBuiltinExperiment,
} from "../experiment-series.js";
import { cardFlowVersion } from "../flow.js";
import { humanActionHandler } from "../human-action-executor.js";
import { isHumanDecider } from "../human-identity.js";
import type { CardId, WorkItemId } from "../ids.js";
import { effectiveWorkItemRequirements } from "../machine-requirements.js";
import { mergeBatches } from "../merge-batch.js";
import { mergeStage } from "../merge-stage.js";
import { requesterNotificationRecipient } from "../notification.js";
import { ownerRequiredDeclarations } from "../owner-required.js";
import type { Clock } from "../ports.js";
import { prechecks, precheckView } from "../precheck.js";
import { crossCardRead } from "../preferences.js";
import { providerIncidents } from "../provider-start.js";
import { needsYouItemReady, readyConditionLabel } from "../readiness.js";
import { rejectionStreakEpisodes } from "../review-convergence.js";
import { reviewLimitAttention } from "../review-limit-attention.js";
import { isRoleActive, type Role, roleKind } from "../role.js";
import {
  currentStoryProposal,
  storyProposalConfirmable,
} from "../story-discussion.js";
import {
  builtinCardTemplatesForFlow,
  type CardTemplate,
  latestCardTemplate,
  requiresUiStateAndSave,
} from "../templates.js";
import { cardsAwaitingOwnerClose } from "./card-close.js";
import { dependencyState } from "./card-dependencies.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";
import {
  decisionFollowupNeedsHuman,
  openCardIds,
} from "./decision-followup.js";
import {
  decisionPossiblyStale,
  sameCardPendingDecisions,
} from "./decision-siblings.js";
import { suggestionView } from "./decision-suggestion.js";
import { hasActivePmOps, isPmOps } from "./delegation.js";
import { availableWorkItemEmployees } from "./employee-assignment.js";
import { failedConfirmedMergeCheck, latestMergeCheck } from "./merge-check.js";
import { mergeCheckBlockers } from "./merge-check-blockers.js";
import { mergeClassificationView } from "./merge-classification.js";
import {
  currentMergeConfirmations,
  humanMergeBlockers,
  mergeCheckEndedWithoutPass,
  mergeConfirmationWaitingForCheck,
  optionalPendingVerifiers,
  pmFailedMergeCheck,
  pmFailedMergeCheckOptions,
  pmMergeBlockers,
} from "./merge-delegation.js";
import { mergeWindowHoldings } from "./merge-window-hold.js";
import { notices } from "./notices.js";
import { latestPreMergeCheckReminder } from "./pre-merge-checks.js";
import { projectPreferences } from "./preferences.js";
import { resumeAttention } from "./resume-attention.js";
import {
  DEFAULT_RUNTIME_UNKNOWN_GRACE_MS,
  runtimeUnknownDeferred,
} from "./runtime-incident.js";
import { sourceMergeSuggestionView } from "./source-merge.js";
import { systemRuleAttention } from "./system-rules.js";
import { resolveCardTemplate } from "./templates.js";

function affects(d: CommandDraft, q: Decision, id: CardId) {
  return (
    q.card_id === id ||
    q.affected_cards.includes(id) ||
    q.affected_work_items.some((wi) => d.get("work_items", wi).card_id === id)
  );
}
type CommandCardView = Omit<CardView, "waiting_on" | "next_owners" | "why"> &
  CardDerivedFields;
interface CardViewSources {
  readonly items: ReadonlyMap<CardId, readonly WorkItem[]>;
  readonly deliveries: ReadonlyMap<CardId, readonly Delivery[]>;
  /** C-966: reviews of each card's work items (the only ones its matrix reads). */
  readonly reviews: ReadonlyMap<CardId, readonly Review[]>;
  readonly readableCards: readonly Card[];
  readonly dependencies: CommandState;
}
const NO_ITEMS: readonly WorkItem[] = [];
const NO_DELIVERIES: readonly Delivery[] = [];
const NO_REVIEWS: readonly Review[] = [];
/**
 * C-648: card-independent sources, built once per snapshot. Groups keep the
 * draft list order, so every card sees exactly what its own filter returned.
 */
function cardViewSources(d: CommandDraft): CardViewSources {
  const items = new Map<CardId, WorkItem[]>();
  const owner = new Map<WorkItemId, CardId>();
  for (const w of d.list("work_items")) {
    owner.set(w.id, w.card_id);
    const list = items.get(w.card_id);
    if (list) list.push(w);
    else items.set(w.card_id, [w]);
  }
  const deliveries = new Map<CardId, Delivery[]>();
  for (const v of d.list("deliveries")) {
    const card = owner.get(v.work_item_id);
    if (card === undefined) continue;
    const list = deliveries.get(card);
    if (list) list.push(v);
    else deliveries.set(card, [v]);
  }
  const reviews = new Map<CardId, Review[]>();
  for (const r of d.list("reviews")) {
    const card = owner.get(r.work_item_id);
    if (card === undefined) continue;
    const list = reviews.get(card);
    if (list) list.push(r);
    else reviews.set(card, [r]);
  }
  const assignment = d.assignment;
  const readableCards =
    assignment?.scope === "work_item"
      ? d.state.cards.filter(
          (c) =>
            cardReadAccess({
              project_id: d.state.project_id,
              assignment,
              card: c,
              work_items: d.state.work_items,
              preferences: projectPreferences(d.state),
            }) !== "none",
        )
      : d.state.cards;
  // One state object: dependency path lengths are cached by its collections.
  return {
    items,
    deliveries,
    reviews,
    readableCards,
    dependencies: { ...d.state, cards: readableCards },
  };
}
function cardView(
  d: CommandDraft,
  id: CardId,
  reference: boolean,
  sources: CardViewSources,
): CommandCardView {
  const card = reference ? d.get("cards", id) : d.card(id);
  const items = sources.items.get(id) ?? NO_ITEMS;
  const deliveries = sources.deliveries.get(id) ?? NO_DELIVERIES;
  const decisions = d
    .list("decisions")
    .filter(
      (q) =>
        (q.review_pause ||
          ["open", "provisional", "snoozed"].includes(q.status)) &&
        affects(d, q, id),
    );
  const open = decisions.filter((q) =>
    ["open", "provisional", "snoozed"].includes(q.status),
  );
  const actions = d
    .list("human_actions")
    .filter(
      (h) =>
        h.status === "open" &&
        (h.card_id === id ||
          h.blocked_work_items.some((wi) => items.some((w) => w.id === wi))),
    );
  const completion = deliveries
    .filter((v) => v.kind === "card_completion" && v.status !== "superseded")
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
  const status = deriveCardStatus(card.status, items, completion);
  const template = resolveCardTemplate(d, card);
  const merge_check = completion
    ? latestMergeCheck(d.state.events, id, completion.id)
    : undefined;
  const blockers = mergeCheckBlockers(d.state, id);
  const fields = deriveCardFields({
    card,
    template,
    work_items: items,
    assignments: d.list("assignments"),
    runs: d.list("runs"),
    events: d.state.events,
    deliveries,
    reviews: d.list("reviews"),
    decisions,
    human_actions: actions,
    status,
  });
  const outcome = cardOutcome(
    { ...card, status },
    {
      experiment: isBuiltinExperiment(card, template),
      merged: status === "done" && cardMerged(d.state.events, card),
    },
  );
  const classification = mergeClassificationView(d.state, card);
  const merge_stage = mergeStage(d.state, card);
  const dependency =
    card.depends_on_cards?.length ||
    sources.readableCards.some((c) => c.depends_on_cards?.includes(card.id))
      ? cardDependencyView(sources.dependencies, card)
      : undefined;
  return {
    ...card,
    ...(dependency ? { dependency } : {}),
    prechecks: prechecks(d.state.events, card.id).map(precheckView),
    flow_version: cardFlowVersion(card),
    ...(classification ? { merge_classification: classification } : {}),
    status,
    open_decisions: open.map((q) => q.id),
    review_matrix: deriveReviewMatrix(
      deliveries,
      items,
      sources.reviews.get(id) ?? NO_REVIEWS,
    ),
    ...(merge_check ? { merge_check } : {}),
    ...(merge_stage ? { merge_stage } : {}),
    ...(blockers.length ? { merge_check_blockers: blockers } : {}),
    ...(outcome ? { outcome } : {}),
    ...fields,
  };
}
export function projectSnapshot(
  state: CommandState,
  actor: Actor,
  /** C-753: end of the owner-required window; defaults to the last event. */
  now?: Timestamp,
) {
  return command(state, actor, "project_snapshot", undefined, (d) => {
    d.pm();
    d.projectAccess();
    return {
      project_id: state.project_id,
      merge_batches: mergeBatches(state.events),
      owner_required_decisions: ownerRequiredDeclarations(
        state.decisions,
        now ?? state.events.at(-1)?.created_at,
      ),
      // C-610 metric: compare counts before and after the deployment time.
      review_convergence: {
        rejection_streak_episodes: rejectionStreakEpisodes(state),
      },
      system_rules: {
        system_review_limit_raise:
          projectPreferences(state).system_review_limit_raise === true,
        system_review_limit_max_raises:
          projectPreferences(state).system_review_limit_max_raises ?? null,
        role_rule_paths: projectPreferences(state).role_rule_paths ?? null,
        system_merge_shadow:
          projectPreferences(state).system_merge_shadow === true,
        system_auto_assign_verifiers:
          projectPreferences(state).system_auto_assign_verifiers === true,
        system_reminders: projectPreferences(state).system_reminders === true,
      },
      available_employees: availableWorkItemEmployees(state)
        .filter(
          (employee) =>
            employee.role_id !== "host_ops" &&
            isRoleActive(state.roles, employee.role_id),
        )
        .map(({ id, name, title, role_id }) => ({ id, name, title, role_id })),
      cards: snapshotCards(d),
    };
  });
}

/** The snapshot's cards in its order; `only` keeps just those cards' views. */
function snapshotCards(d: CommandDraft, only?: ReadonlySet<string>) {
  const ordered = d.state.cards.some((c) => c.depends_on_cards?.length);
  const lengths = ordered ? cardCriticalPathLengths(d.state) : undefined;
  const sources = cardViewSources(d);
  return [...d.list("cards")]
    .sort((a, b) =>
      lengths
        ? b.priority - a.priority ||
          (lengths.get(b.id) ?? 0) - (lengths.get(a.id) ?? 0)
        : 0,
    )
    .filter((c) => !only || only.has(c.id))
    .map((c) => cardView(d, c.id, false, sources));
}

/**
 * C-960: `projectSnapshot(...).cards` of only the given cards, under the same
 * access checks. A card page loads its cards' related, parent and dependency
 * cards so their views are right, but shows only its own; each card's view
 * reads the state, never another card's view, so it is the snapshot's view.
 */
export function projectCardViews(
  state: CommandState,
  actor: Actor,
  only: ReadonlySet<string>,
) {
  return command(state, actor, "project_snapshot", undefined, (d) => {
    d.pm();
    d.projectAccess();
    return snapshotCards(d, only);
  });
}

/** Agent reference view; writes and the human project view retain their own gates. */
export function referenceProjectSnapshot(
  state: CommandState,
  actor: Actor,
  /** C-753: end of the owner-required window; defaults to the last event. */
  now?: Timestamp,
) {
  const assignment =
    actor.kind === "assignment"
      ? state.assignments.find((a) => a.id === actor.assignment_id)
      : undefined;
  const visibleState = assignment
    ? referenceReadState(state, assignment)
    : state;
  return command(visibleState, actor, "project_snapshot", undefined, (d) => {
    ensure(
      assignment && actor.kind === "assignment",
      "unauthorized",
      "Assignment required",
    );
    ensure(
      assignment.scope === "standing" ||
        state.work_items.some(
          (w) =>
            w.id === assignment.work_item_id &&
            w.assignment_id === assignment.id &&
            w.status !== "cancelled",
        ),
      "unauthorized",
      "Assignment is no longer current",
    );
    if (!crossCardRead(projectPreferences(state))) {
      d.pm();
      d.projectAccess();
    }
    const sources = cardViewSources(d);
    const cards = state.cards.flatMap((card) => {
      const access = cardReadAccess({
        project_id: state.project_id,
        assignment,
        card,
        work_items: state.work_items,
        preferences: projectPreferences(state),
      });
      if (access === "none") return [];
      const provenance = isReferenceCard(assignment, card, state.work_items)
        ? {
            source_card_id: card.id,
            reference_notice: CROSS_CARD_REFERENCE_NOTICE,
          }
        : {};
      return [
        {
          ...provenance,
          ...(access === "summary"
            ? { id: card.id, title: card.title, status: card.status }
            : cardView(d, card.id, true, sources)),
        },
      ];
    });
    const ordered = state.cards.some((c) => c.depends_on_cards?.length);
    const lengths = ordered ? cardCriticalPathLengths(visibleState) : undefined;
    // First match, as `find` returned for legacy duplicate ids.
    const priority = new Map<string, number>();
    for (const c of state.cards)
      if (!priority.has(c.id)) priority.set(c.id, c.priority);
    return {
      project_id: state.project_id,
      cards: cards.sort((a, b) =>
        lengths
          ? (priority.get(b.id) ?? 0) - (priority.get(a.id) ?? 0) ||
            (lengths.get(b.id) ?? 0) - (lengths.get(a.id) ?? 0)
          : 0,
      ),
      owner_required_decisions: ownerRequiredDeclarations(
        visibleState.decisions,
        now ?? state.events.at(-1)?.created_at,
      ),
      // C-610 metric: compare counts before and after the deployment time.
      review_convergence: {
        rejection_streak_episodes: rejectionStreakEpisodes(visibleState).filter(
          (e) => cards.some((v) => v.id === e.card_id),
        ),
      },
      system_rules: {
        system_review_limit_raise:
          projectPreferences(state).system_review_limit_raise === true,
        system_review_limit_max_raises:
          projectPreferences(state).system_review_limit_max_raises ?? null,
        role_rule_paths: projectPreferences(state).role_rule_paths ?? null,
        system_merge_shadow:
          projectPreferences(state).system_merge_shadow === true,
        system_auto_assign_verifiers:
          projectPreferences(state).system_auto_assign_verifiers === true,
        system_reminders: projectPreferences(state).system_reminders === true,
      },
      available_employees: availableWorkItemEmployees(state)
        .filter(
          (e) =>
            e.role_id !== "host_ops" && isRoleActive(state.roles, e.role_id),
        )
        .map(({ id, name, title, role_id }) => ({ id, name, title, role_id })),
    };
  });
}

/** One template as `list_templates` shows it: enough for a PM to pick one. */
function templateSummary(template: CardTemplate) {
  return {
    id: template.id,
    version: template.version,
    title: template.title,
    description: template.description,
    builtin: template.builtin,
    requires_repo: template.requires_repo,
    ...(requiresUiStateAndSave(template)
      ? { requires_state_and_save: true }
      : {}),
    merge: template.merge,
    primary_work_item_key: template.primary_work_item_key,
    work_items: template.work_items.map((item) => ({
      key: item.key,
      title: item.title,
      role_id: item.role_id,
      kind: item.kind,
      required: item.required,
      ...(item.requirements === undefined
        ? {}
        : { requirements: item.requirements }),
      ...(item.completion_criteria === undefined
        ? {}
        : { completion_criteria: item.completion_criteria }),
    })),
  };
}

/**
 * V12b: the latest active version of every card template this project can
 * use (host-provided, project-stored, builtin). Read-only; standing PM only.
 */
export function listTemplates(state: CommandState, actor: Actor) {
  return command(state, actor, "list_templates", undefined, (d) => {
    d.pm();
    d.projectAccess();
    const all = [
      ...(d.ports?.templates ?? []),
      ...d.list("card_templates"),
      ...builtinCardTemplatesForFlow(
        state.project_preferences?.find((p) => p.id === state.project_id)
          ?.flow_version,
      ),
    ];
    const templates = [...new Set(all.map((t) => t.id))]
      .sort()
      .flatMap((id) => {
        const latest = latestCardTemplate(all, id);
        return latest?.status === "active" ? [templateSummary(latest)] : [];
      });
    return { project_id: state.project_id, templates };
  });
}

/**
 * Stored role documents are full `Role`s; pre-M2 rows may only carry the
 * `RoleReference` fields, so every descriptive field is optional here.
 */
type StoredRole = CommandState["roles"][number] &
  Partial<Pick<Role, "display_name" | "kind" | "worktree" | "abilities">>;

/**
 * V12b: the latest active version of every role in this project. Prompts
 * (`core_prompt`, `instructions`) and launch policy are deliberately omitted.
 */
export function listRoles(state: CommandState, actor: Actor) {
  return command(state, actor, "list_roles", undefined, (d) => {
    d.pm();
    d.projectAccess();
    const stored = state.roles as readonly StoredRole[];
    const roles = [...new Set(stored.map((r) => r.role_id))]
      .sort()
      .flatMap((id) => {
        if (!isRoleActive(stored, id)) return [];
        const role = stored
          .filter((r) => r.role_id === id)
          .sort((a, b) => b.role_version - a.role_version)[0];
        if (role === undefined) return [];
        return [
          {
            role_id: role.role_id,
            version: role.role_version,
            ...(role.display_name === undefined
              ? {}
              : { display_name: role.display_name }),
            ...(role.kind === undefined
              ? {}
              : {
                  kind: roleKind({
                    kind: role.kind,
                    allowed_tools: role.allowed_tools,
                    capabilities: role.capabilities,
                  }),
                }),
            capabilities: [...role.capabilities],
            ...(role.required_capabilities === undefined
              ? {}
              : { required_capabilities: [...role.required_capabilities] }),
            ...(role.required_machine_tags === undefined
              ? {}
              : { required_machine_tags: [...role.required_machine_tags] }),
            ...(role.worktree === undefined ? {} : { worktree: role.worktree }),
            ...(role.abilities === undefined
              ? {}
              : { abilities: [...role.abilities] }),
          },
        ];
      });
    return { project_id: state.project_id, roles };
  });
}

const numericId = (id: string): number => {
  const digits = /(\d+)\)?$/.exec(id)?.[1];
  return digits === undefined ? 0 : Number(digits);
};
const newest = <T extends { readonly id: string }>(
  values: readonly T[],
): T | undefined =>
  [...values].sort(
    (left, right) => numericId(right.id) - numericId(left.id),
  )[0];

/** Every card a decision names, with the title the Needs You page shows. */
function relatedCards(
  cards: readonly Card[],
  decision: Decision,
): readonly { readonly id: string; readonly title: string }[] {
  const ids = [
    ...new Set([
      ...(decision.card_id === undefined ? [] : [decision.card_id]),
      ...decision.affected_cards,
    ]),
  ];
  return ids.flatMap((id) => {
    const card = cards.find((candidate) => candidate.id === id);
    return card === undefined ? [] : [{ id: card.id, title: card.title }];
  });
}

/**
 * What a merge confirmation will merge.
 *
 * Candidate deliveries follow `mergePlan`: each producing work item's newest
 * non-superseded Git delivery that is accepted. Reviews are the latest current
 * conclusion per verifier; the completion's known gaps travel with it so the
 * human can decide before the merge.
 */
function mergeConfirmation(
  state: CommandState,
  decision: Decision,
  items: readonly WorkItem[],
  deliveries: readonly Delivery[],
  reviews: readonly Review[],
) {
  if (decision.trigger !== "merge_confirmation") return null;
  const cardItems = items.filter((item) => item.card_id === decision.card_id);
  const products = cardItems
    .filter((item) => item.kind === "produce")
    .sort((left, right) => numericId(left.id) - numericId(right.id));
  const candidates = products.flatMap((item) => {
    const delivery = newest(
      deliveries.filter(
        (candidate) =>
          candidate.work_item_id === item.id &&
          candidate.kind !== "card_completion" &&
          candidate.status !== "superseded",
      ),
    );
    if (delivery?.status !== "accepted" || delivery.subject.kind !== "git_head")
      return [];
    return [
      {
        id: delivery.id,
        work_item_id: item.id,
        work_item_title: item.title,
        subject: delivery.subject,
        summary: delivery.summary,
      },
    ];
  });
  let completionTarget: Delivery["id"] | undefined;
  if (decision.kind === "approve") {
    const target = decision.target;
    if ("delivery_id" in target) completionTarget = target.delivery_id;
  }
  const completion =
    (completionTarget === undefined
      ? undefined
      : deliveries.find((delivery) => delivery.id === completionTarget)) ??
    newest(
      deliveries.filter(
        (delivery) =>
          delivery.kind === "card_completion" &&
          delivery.status !== "superseded" &&
          cardItems.some((item) => item.id === delivery.work_item_id),
      ),
    );
  const current = new Map<string, Delivery>();
  for (const candidate of candidates) {
    const delivery = deliveries.find((entry) => entry.id === candidate.id);
    if (delivery !== undefined) current.set(delivery.id, delivery);
  }
  if (completion !== undefined) current.set(completion.id, completion);
  const latest = new Map<string, Review>();
  for (const review of reviews) {
    const delivery = [...current.values()].find(
      (v) => !isReviewStale(review, v),
    );
    if (delivery === undefined || isReviewStale(review, delivery)) continue;
    const previous = latest.get(review.work_item_id);
    if (previous === undefined || numericId(review.id) > numericId(previous.id))
      latest.set(review.work_item_id, review);
  }
  const reviewRows = [...latest.values()]
    .sort(
      (left, right) =>
        numericId(left.work_item_id) - numericId(right.work_item_id),
    )
    .map((review) => {
      const item = items.find((entry) => entry.id === review.work_item_id);
      return {
        id: review.id,
        delivery_id: review.delivery_id,
        work_item_id: review.work_item_id,
        work_item_title: item?.title ?? null,
        role_id: item?.role_id ?? null,
        kind: review.kind,
        verdict: review.verdict,
        ...(review.followup_card_id
          ? { followup_card_id: review.followup_card_id }
          : {}),
        target_sha: review.target_sha,
        issues: review.issues,
      };
    });
  return {
    blockers: humanMergeBlockers(state, decision),
    // C-768: optional verifiers still open; confirming merge waives them.
    optional_pending: optionalPendingVerifiers(state, decision),
    decision_evidence_required: [],
    completion:
      completion === undefined
        ? null
        : {
            id: completion.id,
            work_item_id: completion.work_item_id,
            summary: completion.summary,
            subject: completion.subject,
          },
    deliveries: candidates,
    reviews: reviewRows,
    known_gaps: completion?.known_gaps ?? [],
  };
}

/** When a decision was raised; project decisions have no card timeline. */
function decisionOpenedAt(
  state: CommandState,
  q: Decision,
): string | undefined {
  // Project decisions have no card timeline; their request event is the creation fact.
  return (
    eventsForDecision(state.events, q.id)
      .filter(
        (e) =>
          e.type === "decision_requested" &&
          typeof e.payload === "object" &&
          e.payload !== null &&
          "decision_id" in e.payload &&
          e.payload.decision_id === q.id,
      )
      .sort((a, b) => a.created_at.localeCompare(b.created_at))[0]
      ?.created_at ?? firstDecisionEntries(state.timeline).get(q.id)?.created_at
  );
}

/**
 * C-1018: each decision's earliest timeline entry (lowest `event_seq`, the
 * first one on ties, as a stable sort picks it), per immutable timeline.
 * Stalled system merges ask it on every Needs You read and count.
 */
const firstEntries = new WeakMap<
  readonly TimelineEntry[],
  ReadonlyMap<string, TimelineEntry>
>();
function firstDecisionEntries(
  timeline: readonly TimelineEntry[],
): ReadonlyMap<string, TimelineEntry> {
  let index = firstEntries.get(timeline);
  if (!index) {
    const first = new Map<string, TimelineEntry>();
    for (const entry of timeline) {
      if (entry.decision_id === undefined) continue;
      const known = first.get(entry.decision_id);
      if (!known || entry.event_seq < known.event_seq)
        first.set(entry.decision_id, entry);
    }
    index = first;
    firstEntries.set(timeline, index);
  }
  return index;
}

/** C-777: an open system merge confirmation is offered to the human after this. */
export const SYSTEM_MERGE_STALLED_MS = 30 * 60_000;

/**
 * C-777: system-held merge confirmations still open past the threshold on an
 * awaiting-merge card. Listing them only offers the human's existing answer
 * (the same recordDecision the CLI uses); it grants nothing to anyone else.
 */
export function stalledSystemMerges(
  state: CommandState,
  now: string | undefined,
  thresholdMs = SYSTEM_MERGE_STALLED_MS,
): readonly Decision[] {
  if (!now) return [];
  const awaiting = new Set(
    state.cards.filter((c) => c.status === "awaiting_merge").map((c) => c.id),
  );
  return state.decisions.filter((q) => {
    if (
      q.decider !== "system" ||
      q.trigger !== "merge_confirmation" ||
      q.status !== "open" ||
      !q.card_id ||
      !awaiting.has(q.card_id)
    )
      return false;
    const opened = decisionOpenedAt(state, q);
    const waited = opened ? Date.parse(now) - Date.parse(opened) : Number.NaN;
    return Number.isFinite(waited) && waited >= thresholdMs;
  });
}

/** Shared decision presentation for the task list and actionable card details. */
export function decisionActionView(
  state: CommandState,
  q: Decision & { grouped_decisions?: readonly Decision[] },
  now?: string,
) {
  const why = (text: string) => [...text].slice(0, 40).join("");
  const failedConfirmation = failedConfirmedMergeCheck(state, q);
  const followup = !failedConfirmation && decisionFollowupNeedsHuman(state, q);
  const opened = decisionOpenedAt(state, q);
  const elapsed =
    opened && now ? Date.parse(now) - Date.parse(opened) : Number.NaN;
  // C-154: still with the human after the PM handed it over (pause, release
  // or withdrawn delegation); Needs You labels it "由 PM 转交".
  const handoff = isHumanDecider(q.decider)
    ? eventsForDecision(state.events, q.id).findLast(
        (e) =>
          e.type === "decision_requested" &&
          typeof e.payload === "object" &&
          e.payload !== null &&
          "decision_id" in e.payload &&
          e.payload.decision_id === q.id &&
          "previous_decider" in e.payload &&
          e.payload.previous_decider === "role:pm",
      )
    : undefined;
  // C-192: expose the suggestion with `stale`, never its stored fingerprint.
  const suggestion = suggestionView(state, q);
  const {
    suggestion: _stored,
    source_unrelated_suggestion: _source,
    ...decision
  } = q;
  return {
    ...decision,
    ...(suggestion ? { suggestion } : {}),
    ...(q.source_unrelated_suggestion
      ? { source_unrelated_suggestion: sourceMergeSuggestionView(state, q) }
      : {}),
    handed_over_from_pm: handoff
      ? {
          at: handoff.created_at,
          reason: String(
            (handoff.payload as { reason?: unknown }).reason ?? "",
          ),
        }
      : null,
    ...(failedConfirmation
      ? {
          options: q.options.filter((o) => o.key === "request_changes"),
          recommended: "request_changes",
        }
      : {}),
    ...(followup
      ? {
          followup_notice:
            "拍板已完成，尚无落实结果；当前无 PM Ops 接手，请安排跟进。",
        }
      : {}),
    // C-917: the other questions of this card waiting on the owner, and
    // whether an answer to one of them may have outdated this one.
    same_card_pending: sameCardPendingDecisions(state, q).map((o) => o.id),
    possibly_stale: decisionPossiblyStale(state, q) ?? null,
    why: why(
      failedConfirmation
        ? "合并检查失败或超时，可退回修改或重新检查"
        : q.question,
    ),
    opened_at: opened ?? null,
    waited_ms: Number.isFinite(elapsed) ? Math.max(0, elapsed) : null,
    related_cards: relatedCards(state.cards, q),
    merge_confirmation: mergeConfirmation(
      state,
      q,
      state.work_items,
      state.deliveries,
      state.reviews,
    ),
  };
}

export function listNeedsYou(
  state: CommandState,
  actor: Actor,
  clock?: Clock,
  options: NeedsYouOptions = {},
) {
  return command(state, actor, "list_needs_you", undefined, (d) => {
    d.pm();
    d.projectAccess();
    return needsYouView(d, clock?.now(), options);
  });
}

export interface NeedsYouOptions {
  /**
   * C-228: grace period before a failures-only `unknown` runtime reaches the
   * human. Applies to human readers only; PM and host_ops see every incident.
   */
  readonly runtimeUnknownGraceMs?: number;
  /** Read-only Web grouping; omitted retains the complete Agent query. */
  readonly section?: NeedsYouSection;
}

export type NeedsYouSection =
  | "decisions"
  | "merges"
  | "actions"
  | "later"
  | "notices";

function decisionSection(state: CommandState, q: Decision): NeedsYouSection {
  return q.trigger === "merge_confirmation" &&
    (failedConfirmedMergeCheck(state, q) ||
      !decisionFollowupNeedsHuman(state, q))
    ? "merges"
    : "decisions";
}

/** Count the same eligible items without building decision bodies or merge evidence. */
export function listNeedsYouCounts(
  state: CommandState,
  actor: Actor,
  clock?: Clock,
  options: NeedsYouOptions = {},
) {
  return command(state, actor, "list_needs_you", undefined, (d) => {
    d.pm();
    d.projectAccess();
    const { section: _section, ...allSections } = options;
    const data = selectNeedsYou(
      d,
      clock?.now(),
      allSections,
      (q) => decisionSection(state, q),
      false,
    );
    const decisionsOnly = data.decisions.filter(
      (s) => s === "decisions",
    ).length;
    // Story proposals count with decisions and never against merges.
    const decisionCount = decisionsOnly + data.story_proposals.length;
    const mergeCount = data.decisions.length - decisionsOnly;
    // C-742/C-822: only the owner's actions count; 张良's, PM triage and
    // host actions are listed apart.
    const humanActions = data.human_actions.filter(
      (h) => h.handler === "owner",
    ).length;
    const attention = data.incidents.length + data.attention.length;
    const toClose = data.cards_to_close.length;
    const noticeList = notices(
      state,
      actor.kind === "human" ? actor.member_id : undefined,
    );
    const unread = noticeList.filter((n) => !n.read).length;
    // C-822: the header and the sidebar badge are the sum of what the three
    // working tabs count as the owner's.
    return {
      total_pending:
        data.decisions.length +
        data.story_proposals.length +
        humanActions +
        toClose +
        attention +
        data.system_rule_attention.length,
      tabs: {
        decisions: { count: decisionCount, attention: decisionCount },
        merges: {
          count:
            mergeCount +
            data.pm_held_merges.length +
            data.stalled_system_merges.length,
          attention: mergeCount,
        },
        actions: {
          count:
            data.human_actions.length +
            toClose +
            attention +
            data.system_rule_attention.length,
          attention:
            humanActions +
            toClose +
            attention +
            data.system_rule_attention.length,
        },
        later: { count: data.later.length, attention: 0 },
        notices: { count: noticeList.length, attention: unread },
      },
    };
  });
}

/** Shared read model; callers enforce their own entry-point authorization. */
export function needsYouView(
  d: CommandDraft,
  now?: string,
  options: NeedsYouOptions = {},
) {
  return selectNeedsYou(d, now, options, (q) =>
    decisionActionView(d.state, q, now),
  );
}

/** Canonical group membership, without rendering bodies, reminders or merge evidence. */
export function selectNeedsYouDecisions(
  d: CommandDraft,
  section?: NeedsYouSection,
  includeDetails = false,
) {
  const { state, actor } = d;
  return groupHumanDecisions(
    d
      .list("decisions")
      .filter((q) => !section || section === decisionSection(state, q))
      .filter(
        (q) =>
          (isHumanDecider(q.decider) &&
            ["open", "provisional", "snoozed"].includes(q.status)) ||
          (failedConfirmedMergeCheck(state, q) &&
            // PM Ops handles it and syncs a notice (P2a-1 §2.6).
            !(
              hasActivePmOps(d, "resolve_delegated_decision") &&
              pmFailedMergeCheck(state, q)
            )) ||
          decisionFollowupNeedsHuman(state, q),
      )
      .filter(
        (q) =>
          !["open", "provisional", "snoozed"].includes(q.status) ||
          needsYouItemReady(state, q),
      )
      .filter((q) =>
        actor.kind === "human"
          ? q.trigger !== "merge_confirmation" ||
            (!!q.card_id &&
              currentMergeConfirmations(state, q.card_id).some(
                (current) => current.id === q.id,
              ))
          : q.status === "snoozed" ||
            !mergeConfirmationWaitingForCheck(state, q) ||
            !!mergeCheckEndedWithoutPass(state, q),
      ),
    { details: includeDetails },
  );
}

function selectNeedsYou<T>(
  d: CommandDraft,
  now: string | undefined,
  options: NeedsYouOptions,
  view: (q: Decision) => T,
  includeDetails = true,
) {
  const state = d.state,
    actor = d.actor;
  const includes = (section: NeedsYouSection) =>
    !options.section || options.section === section;
  // C-212: a deferred item is listed under "稍后" until its condition holds.
  // Only the listing moves; merge gates and card waiting_on read the item.
  const ready = (item: Parameters<typeof needsYouItemReady>[1]) =>
    needsYouItemReady(state, item);
  const waiting = d
    .list("decisions")
    .filter(
      (q) =>
        q.trigger === "merge_confirmation" &&
        ((isHumanDecider(q.decider) &&
          ["open", "provisional", "snoozed"].includes(q.status)) ||
          !!failedConfirmedMergeCheck(state, q)) &&
        mergeConfirmationWaitingForCheck(state, q),
    );
  // C-264: humans see each current confirmation and its blockers. Agent
  // queries retain the existing waiting-check summary used by PM workflows.
  const humanWaiting = (actor.kind === "human" ? [] : waiting).filter(
    (q) => q.status !== "snoozed" && !mergeCheckEndedWithoutPass(state, q),
  );
  const why = (text: string) => [...text].slice(0, 40).join("");
  // C-179: a passed pre-merge check may be what an open action waited for.
  // C-1008: counts read only membership and handler, never the reminder.
  const withReminder = <H extends HumanAction>(
    h: H,
  ): H & {
    pre_merge_check_reminder?: ReturnType<typeof latestPreMergeCheckReminder>;
  } => {
    if (!includeDetails) return h;
    const reminder = latestPreMergeCheckReminder(state.events, h);
    return reminder ? { ...h, pre_merge_check_reminder: reminder } : h;
  };
  return {
    attention:
      includes("actions") && now ? reviewLimitAttention(state, now) : [],
    system_rule_attention:
      includes("actions") && now
        ? systemRuleAttention(d, now).filter(
            (f) => isPmOps(d) || (!f.assignment_id && !hasActivePmOps(d)),
          )
        : [],
    ...(isPmOps(d)
      ? {
          pm_queue: {
            deferred_resumes: [...resumeAttention(state).values()],
            waiting_merge_checks: waiting,
            snoozed_merges: d
              .list("decisions")
              .filter((q) => q.decider === "role:pm" && q.status === "snoozed"),
            expired_snoozes: d
              .list("decisions")
              .filter(
                (q) =>
                  q.trigger === "merge_confirmation" && q.status === "open",
              )
              .flatMap((q) => {
                const event = state.events.findLast(
                  (e) =>
                    e.type === "decision_requested" &&
                    e.payload !== null &&
                    typeof e.payload === "object" &&
                    "decision_id" in e.payload &&
                    e.payload.decision_id === q.id,
                );
                const p = event?.payload;
                return p &&
                  typeof p === "object" &&
                  "snooze_expired" in p &&
                  p.snooze_expired === true
                  ? [
                      {
                        decision_id: q.id,
                        card_id: q.card_id,
                        decider: q.decider,
                        at: event.created_at,
                        body: "reason" in p ? p.reason : "暂缓已到期",
                      },
                    ]
                  : [];
              }),
            decisions: d
              .list("decisions")
              .filter(
                (q) =>
                  q.decider === "role:pm" &&
                  ["open", "provisional"].includes(q.status),
              ),
            // §7.4: why PM Ops cannot choose merge yet (empty = allowed).
            merge_decision_evidence_required: Object.fromEntries(
              d
                .list("decisions")
                .filter(
                  (q) =>
                    q.decider === "role:pm" &&
                    q.trigger === "merge_confirmation" &&
                    q.status === "open",
                )
                .map((q) => [q.id, []]),
            ),
            merge_blockers: Object.fromEntries(
              d
                .list("decisions")
                .filter(
                  (q) =>
                    q.decider === "role:pm" &&
                    q.trigger === "merge_confirmation" &&
                    q.status === "open",
                )
                .map((q) => [q.id, pmMergeBlockers(state, q)]),
            ),
            // P2a-1 §2.6: failed or timed-out checks PM Ops may return
            // (request_changes) or recheck, including confirmed merges.
            failed_merge_checks: d.list("decisions").flatMap((q) => {
              const check =
                q.status === "snoozed"
                  ? undefined
                  : pmFailedMergeCheck(state, q);
              return check
                ? [
                    {
                      decision_id: q.id,
                      card_id: q.card_id,
                      confirmation_status: q.status,
                      check,
                      options: pmFailedMergeCheckOptions(state, q),
                    },
                  ]
                : [];
            }),
            human_actions: d
              .list("human_actions")
              .filter((h) => h.status === "open" && h.triage === "pm_ops")
              .map(withReminder),
            // C-803: open merge windows and the cards each holds; PM Ops
            // closes one with set_merge_window, the human with the CLI.
            merge_windows: mergeWindowHoldings(state),
          },
        }
      : {}),
    provider_incidents:
      includeDetails && includes("actions")
        ? [...providerIncidents(state.events)].map(([profile, incident]) => ({
            profile,
            paused: !!incident.retry_at,
          }))
        : [],
    incidents: !includes("actions")
      ? []
      : d
          .list("assignments")
          .filter(
            (a) =>
              a.status === "active" &&
              ["unknown", "lost"].includes(a.runtime_state) &&
              // C-228: the human's queue waits out a short failures-only unknown.
              !(
                actor.kind === "human" &&
                now !== undefined &&
                runtimeUnknownDeferred(
                  state.events,
                  a,
                  now,
                  options.runtimeUnknownGraceMs ??
                    DEFAULT_RUNTIME_UNKNOWN_GRACE_MS,
                )
              ),
          )
          .map((a) => {
            const fact = (type: string) =>
              eventsOfType(state.events, type).findLast(
                (e) =>
                  typeof e.payload === "object" &&
                  e.payload !== null &&
                  "assignment_id" in e.payload &&
                  e.payload.assignment_id === a.id,
              );
            return {
              id: a.id,
              role_id: a.role_id,
              runtime_state: a.runtime_state,
              card_id:
                d.list("work_items").find((w) => w.id === a.work_item_id)
                  ?.card_id ?? null,
              disconnected_at: fact("runtime_disconnected")?.created_at ?? null,
              lost_at: fact("runtime_lost")?.created_at ?? null,
              last_run:
                d
                  .list("runs")
                  .filter((r) => r.assignment_id === a.id)
                  .sort(
                    (x, y) => Number(y.id.slice(2)) - Number(x.id.slice(2)),
                  )[0] ?? null,
            };
          }),
    decisions: selectNeedsYouDecisions(d, options.section, includeDetails).map(
      view,
    ),
    // C-503: the current, unconfirmed proposal of each open story waits on the
    // human's one-click confirmation; no decision or default stands in for it.
    story_proposals: includes("decisions") ? pendingStoryProposals(d) : [],
    // C-750: finished human_mark_done cards waiting for the owner to close.
    cards_to_close: includes("actions") ? cardsAwaitingOwnerClose(d) : [],
    waiting_merge_checks_count: includes("merges") ? humanWaiting.length : 0,
    // C-171: which confirmations the summary counts, so the human can open them.
    waiting_merge_check_items: (includes("merges") ? humanWaiting : []).map(
      (q) => ({
        decision_id: q.id,
        card_id: q.card_id ?? null,
        check_status:
          q.card_id && q.kind === "approve" && "delivery_id" in q.target
            ? (latestMergeCheck(state.events, q.card_id, q.target.delivery_id)
                ?.status ?? null)
            : null,
      }),
    ),
    // C-777: system confirmations stuck past the threshold; the human may
    // take them over. Counted like PM-held merges: listed, not attention.
    stalled_system_merges:
      actor.kind === "human" && includes("merges")
        ? stalledSystemMerges(state, now).map(view)
        : [],
    // §7.4 (C-65): merge confirmations PM Ops still holds. Not counted as
    // waiting on the human, but the human may answer them directly.
    pm_held_merges:
      actor.kind === "human" && includes("merges")
        ? d
            .list("decisions")
            .filter(
              (q) =>
                q.decider === "role:pm" &&
                q.trigger === "merge_confirmation" &&
                ["open", "provisional", "snoozed"].includes(q.status),
            )
            .map(view)
        : [],
    human_actions: !includes("actions")
      ? []
      : d
          .list("human_actions")
          .filter(
            (h) =>
              (h.status === "open" && h.triage !== "pm_ops" && ready(h)) ||
              (h.status === "done" &&
                requesterNotificationRecipient(
                  h.requested_by,
                  state.assignments,
                )?.kind === "needs_you" &&
                (!h.card_id || openCardIds(state.cards).has(h.card_id))),
          )
          .map((h) => ({
            ...h,
            // C-822: an unclaimed completion notice is the owner's to pass on.
            handler: h.status === "done" ? "owner" : humanActionHandler(h),
            why: why(
              h.status === "done"
                ? "已完成，但发起方不可用且无活跃 PM Ops 接手"
                : (h.handoff?.why_human ?? h.why_human),
            ),
            ...(h.status === "done"
              ? { completion_notice: h.result?.text ?? "" }
              : {}),
            ...withReminder(h),
          })),
    // C-212: deferred items, shown only as a folded count with their reason.
    later: !includes("later")
      ? []
      : [
          ...d
            .list("decisions")
            .filter(
              (q) =>
                isHumanDecider(q.decider) &&
                ["open", "provisional", "snoozed"].includes(q.status) &&
                !ready(q),
            )
            .map((q) => ({
              kind: "decision" as const,
              id: q.id,
              card_id: q.card_id ?? null,
              title: q.question,
              waiting_for: readyConditionLabel(
                q.ready_when as NonNullable<typeof q.ready_when>,
              ),
            })),
          ...d
            .list("human_actions")
            .filter(
              (h) => h.status === "open" && h.triage !== "pm_ops" && !ready(h),
            )
            .map((h) => ({
              kind: "human_action" as const,
              id: h.id,
              card_id: h.card_id ?? null,
              title: h.handoff?.title ?? h.instructions,
              triage: h.triage ?? "human",
              waiting_for: readyConditionLabel(
                h.ready_when as NonNullable<typeof h.ready_when>,
              ),
            })),
        ],
  };
}

/**
 * Stories whose latest proposal the human can confirm right now: the same
 * open, scheduled, unpaused and startable conditions `confirm_story_proposal`
 * checks, so the list never offers an action known to fail.
 */
export function pendingStoryProposals(d: CommandDraft) {
  let dependencies: ReturnType<typeof dependencyState> | undefined;
  const startable = (card: Card) => {
    if (!card.depends_on_cards?.length || card.early_start) return true;
    dependencies ??= dependencyState(d);
    return cardDependenciesAllowStart(dependencies, card);
  };
  return d.list("cards").flatMap((card) => {
    const proposal = currentStoryProposal(card.story);
    return card.story &&
      proposal &&
      storyProposalConfirmable(card) &&
      startable(card)
      ? [
          {
            card_id: card.id,
            card_title: card.title,
            version: proposal.version,
            entry_id: proposal.entry_id,
            submitted_at: proposal.submitted_at,
            children: proposal.children.map((c) => ({
              title: c.title,
              template_id: c.template_id,
              owner_role: c.owner_role,
            })),
          },
        ]
      : [];
  });
}

/** Persist the audit and return the item from the same fresh transaction. */
export function getWorkItem(
  state: CommandState,
  actor: Actor,
  id: WorkItemId,
  ports: CommandPorts,
) {
  return command(state, actor, "get_card", ports, (d) => {
    const item = d.get("work_items", id);
    const card = d.get("cards", item.card_id);
    ensure(
      card.project_id === state.project_id &&
        (actor.kind === "human" ||
          cardReadAccess({
            project_id: state.project_id,
            assignment: d.assignment,
            card,
            work_items: state.work_items,
            preferences: projectPreferences(state),
          }) === "full"),
      "unauthorized",
      "工作项不存在或无权读取详情",
    );
    const assignment = state.assignments.find(
      (a) => a.id === item.assignment_id,
    );
    const role = state.roles
      .filter(
        (r) =>
          r.role_id === item.role_id &&
          (assignment === undefined ||
            r.role_version === assignment.role_version),
      )
      .sort((a, b) => b.role_version - a.role_version)[0];
    const effective = effectiveWorkItemRequirements(
      item.requirements,
      role ?? {},
    );
    ensure(
      effective.ok,
      "validation_failed",
      effective.ok ? "" : effective.error.message,
    );
    const reference =
      d.assignment && isReferenceCard(d.assignment, card, state.work_items);
    if (reference && d.assignment)
      d.emit("cross_card_read", undefined, {
        card_id: card.id,
        tool: "get_card",
        assignment_id: d.assignment.id,
        employee_id: d.assignment.employee_id ?? null,
      });
    return {
      ...item,
      effective_requirements: effective.value,
      ...(reference
        ? {
            source_card_id: card.id,
            reference_notice: CROSS_CARD_REFERENCE_NOTICE,
          }
        : {}),
    };
  });
}
