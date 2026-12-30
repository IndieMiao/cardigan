import {
  autoAssignProducer,
  autoAssignVerifier,
  beginSystemReviewLimitRaise,
  type Clock,
  type CommandEffect,
  type CommandPorts,
  type CommandState,
  cardCriticalPathLengths,
  cardWatchesPending,
  closedCardWorkPending,
  crossProjectNoticesPending,
  finishSystemReviewLimitRaise,
  flowAtLeast,
  maintainOfficeHandoffs,
  maintainPmCoordination,
  maintainStorySummaries,
  type ProjectId,
  preparationAwaitsDeployment,
  type Result,
  refreshCancelledHumanActions,
  refreshCardDependencies,
  refreshHumanActionFollowUps,
  refreshRequiredVerifiers,
  refreshTestReviewLimits,
  refreshWorkWaits,
  remindDeclaredWaits,
  remindSystemWaits,
  reportUnassignedStalls,
  resumeWorkWaits,
  retryPreparationAfterDeployment,
  type SystemReviewLimitOutcome,
  settleCardWatches,
  settleClosedCardWorkItems,
  settleCrossProjectLinks,
  settleVerifiedDeliveries,
  systemCompleteCard,
  validRoleRulePaths,
  validSystemReviewLimitMax,
  watchedCrossProjectLinks,
} from "@cardigan/domain";
import {
  rotateIdleDeployedRoles,
  systemReviewLimitFailure,
} from "@cardigan/host";
import {
  effectWrites,
  loadCommandState,
  persistEffect,
} from "@cardigan/mcp-server";
import {
  crossProjectTargets,
  latestReadyDeploymentSha,
  type Store,
} from "@cardigan/store";
import type { StateLoader } from "./dispatch-state.js";
import type { MergeGit } from "./git.js";

type SystemStep = (
  state: CommandState,
  ports: CommandPorts,
) => Result<CommandEffect<unknown>> | undefined;

/**
 * C-641: run `steps` in order, each against the state left by the previous
 * one. A run of steps without effect shares one read snapshot and takes no
 * writer lock; each non-empty effect commits alone through `Store.optimistic`
 * (read set revalidated, bounded retries, then the pessimistic fallback) and
 * the next step reads the committed state. A rejected rule throws; the effects
 * already committed by earlier steps stay, like separate system commands.
 */
function runSystemSteps(
  store: Store,
  project: ProjectId,
  clock: Clock,
  loadState: StateLoader,
  steps: readonly SystemStep[],
): void {
  let next = 0;
  while (next < steps.length) {
    const from = next;
    next = store.uow.optimistic(project, (tx) => {
      const state = loadState(tx, project);
      const ports = {
        clock,
        ids: tx.ids,
        ...(tx.platformDeployments
          ? { platform_deployments: tx.platformDeployments }
          : {}),
      };
      for (let index = from; index < steps.length; index++) {
        const result = steps[index]?.(state, ports);
        if (!result) continue;
        if (!result.ok) throw new Error(result.error.message);
        const effect = result.value;
        if (effectWrites(effect))
          return {
            value: index + 1,
            write: (w) => persistEffect(w, project, effect),
          };
      }
      return { value: steps.length };
    });
  }
}

/** Run before routing: successful assignment sends the delivery straight to its owner. */
export function runSystemRules(
  store: Store,
  project: ProjectId,
  clock: Clock,
  loadState: StateLoader = loadCommandState,
  baseline?: { branch: string; sha: string },
  {
    mergeGateEnabled,
    baselineConflictMaxResumes: conflictMaxResumes,
    authorPrecheckFailureLimit,
    frameworkWaitReminderMs,
    storySummaryHandoffMs,
    officeHandoffMs,
    workDependencyStallMs,
    declaredWaitStallMs,
    unassignedStallMs,
    branchBaselines,
  }: {
    mergeGateEnabled?: (project: ProjectId) => boolean;
    baselineConflictMaxResumes?: number;
    authorPrecheckFailureLimit?: number;
    frameworkWaitReminderMs?: number;
    storySummaryHandoffMs?: number;
    /** C-999: how long an external Office may leave an item before PM Ops gets it. */
    officeHandoffMs?: number;
    workDependencyStallMs?: number;
    /** C-978: how long a merged prerequisite declared only in a comment may sit unanswered. */
    declaredWaitStallMs?: number;
    /** C-1020: how long dispatchable work may sit without an owner or any Run. */
    unassignedStallMs?: number;
    /** C-978: tips of the card baseline branches other than the project's. */
    branchBaselines?: readonly { branch: string; sha: string }[];
  } = {},
) {
  rotateIdleDeployedRoles(store, project, loadState);
  const actor = { kind: "system" as const, project_id: project };
  const run = (steps: readonly SystemStep[]) =>
    runSystemSteps(store, project, clock, loadState, steps);
  const read = () => store.uow.read((tx) => loadState(tx, project));
  run([
    (state, ports) =>
      refreshCardDependencies(state, actor, ports, frameworkWaitReminderMs),
    // C-763: one bell per settled PM watch; never changes either card.
    (state, ports) =>
      cardWatchesPending(state)
        ? settleCardWatches(state, actor, ports)
        : undefined,
    // C-1107: one notice per changed link to a same-group card; gates nothing.
    (state, ports) => {
      const watched = watchedCrossProjectLinks(state);
      if (!watched.length) return undefined;
      const targets = crossProjectTargets(
        store.database,
        project,
        watched.map((w) => w.link),
      );
      return crossProjectNoticesPending(state, targets)
        ? settleCrossProjectLinks(state, actor, targets, ports)
        : undefined;
    },
    (state, ports) => {
      const cancelledCards = new Set(
        state.cards.filter((c) => c.status === "cancelled").map((c) => c.id),
      );
      return state.human_actions.some(
        (h) =>
          h.status === "open" && h.card_id && cancelledCards.has(h.card_id),
      )
        ? refreshCancelledHumanActions(state, actor, ports)
        : undefined;
    },
    // C-1021: work items left open on cards closed before they were settled.
    (state, ports) =>
      closedCardWorkPending(state)
        ? settleClosedCardWorkItems(state, actor, ports)
        : undefined,
    (state, ports) =>
      resumeWorkWaits(
        state,
        actor,
        {
          ...(baseline ? { baseline } : {}),
          ...(branchBaselines?.length
            ? { branch_baselines: branchBaselines }
            : {}),
          ...(authorPrecheckFailureLimit !== undefined
            ? { precheck_failure_limit: authorPrecheckFailureLimit }
            : {}),
          ...(conflictMaxResumes !== undefined
            ? { conflict_max_resumes: conflictMaxResumes }
            : {}),
        },
        ports,
      ),
    (state, ports) => maintainPmCoordination(state, actor, ports),
    // C-762: external Office summary waits; cheap when no story settled.
    (state, ports) =>
      state.cards.some((c) => c.story && !c.story.summary_entry_id)
        ? maintainStorySummaries(state, actor, ports, storySummaryHandoffMs)
        : undefined,
    // C-999: items an external Office left unhandled go to PM Ops once.
    (state, ports) =>
      maintainOfficeHandoffs(state, actor, ports, officeHandoffMs),
    // C-738: once per ready deployment, retry preparation failures from before it.
    (state, ports) => {
      if (!preparationAwaitsDeployment(state, clock.now())) return undefined;
      const sha = latestReadyDeploymentSha(store.database);
      return sha
        ? retryPreparationAfterDeployment(state, actor, { sha }, ports)
        : undefined;
    },
  ]);
  // Order and candidates come from the state at the start of each loop; every
  // command rechecks its item against the state it actually runs on.
  let state = read();
  const lengths = cardCriticalPathLengths(state);
  const priorities = new Map(state.cards.map((c) => [c.id, c.priority]));
  run(
    [...state.work_items]
      .sort(
        (a, b) =>
          (priorities.get(b.card_id) ?? 0) - (priorities.get(a.card_id) ?? 0) ||
          (lengths.get(b.card_id) ?? 0) - (lengths.get(a.card_id) ?? 0),
      )
      .filter(
        (item) =>
          item.kind === "produce" && !item.assignment_id && !item.manual_assign,
      )
      .map(
        (item): SystemStep =>
          (current, ports) =>
            autoAssignProducer(
              current,
              actor,
              { work_item_id: item.id },
              ports,
            ),
      ),
  );
  run([
    (current, ports) =>
      current.human_actions.some(
        (h) =>
          h.status === "open" &&
          h.blocked_work_items.length &&
          h.blocks_merge === undefined,
      )
        ? refreshHumanActionFollowUps(current, actor, ports)
        : undefined,
    (current, ports) =>
      current.deliveries.length &&
      current.work_items.some(
        (w) =>
          w.kind === "verify" &&
          w.required &&
          w.target_work_item_id &&
          w.status === "todo",
      )
        ? refreshRequiredVerifiers(current, actor, ports)
        : undefined,
    // C-864: deliveries left waiting on a cancelled or now optional verifier.
    (current, ports) =>
      current.deliveries.some(
        (v) => v.status === "submitted" && v.kind !== "card_completion",
      )
        ? settleVerifiedDeliveries(current, actor, ports)
        : undefined,
    (current, ports) =>
      current.deliveries.length &&
      current.work_items.some(
        (w) =>
          w.kind === "verify" &&
          ["ready", "waiting_decision"].includes(w.status),
      )
        ? refreshTestReviewLimits(current, actor, ports)
        : undefined,
  ]);
  state = read();
  run(
    state.cards
      .filter(
        (card) =>
          flowAtLeast(card, 5) &&
          !["backlog", "todo", "done", "cancelled"].includes(card.status),
      )
      .map(
        (card): SystemStep =>
          (current, ports) =>
            systemCompleteCard(
              mergeGateEnabled
                ? {
                    ...current,
                    project_settings: {
                      ...current.project_settings,
                      merge_gate_enabled: mergeGateEnabled(project),
                    },
                  }
                : current,
              actor,
              { card_id: card.id },
              ports,
            ),
      ),
  );
  state = read();
  if (
    state.cards.some((card) => flowAtLeast(card, 5)) ||
    state.project_preferences?.find((p) => p.id === project)
      ?.system_auto_assign_verifiers === true
  )
    run(
      [...state.work_items]
        .sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
        .filter(
          (item) =>
            item.kind === "verify" &&
            !item.assignment_id &&
            !item.manual_assign,
        )
        .map(
          (item): SystemStep =>
            (current, ports) =>
              autoAssignVerifier(
                current,
                actor,
                { work_item_id: item.id },
                ports,
              ),
        ),
    );
  run([
    (current, ports) => remindSystemWaits(current, actor, ports),
    // C-851: wait cycles and long dependency waits; one notice per cycle/assignment.
    (current, ports) =>
      refreshWorkWaits(current, actor, ports, workDependencyStallMs),
    // C-978: a prerequisite declared only in a comment merged; nobody moved.
    (current, ports) =>
      remindDeclaredWaits(current, actor, ports, declaredWaitStallMs),
    // C-1020: required producers nobody was assigned to; a project with work but no Run.
    (current, ports) =>
      reportUnassignedStalls(current, actor, ports, unassignedStallMs),
  ]);
}

/** Git IO stays outside SQLite; the second transaction repeats all eligibility checks. */
export async function runSystemReviewLimits(
  store: Store,
  project: ProjectId,
  clock: Clock,
  prove: NonNullable<MergeGit["proveReviewLimit"]>,
  loadState: StateLoader = loadCommandState,
) {
  const actor = { kind: "system" as const, project_id: project };
  const decisions = store.uow.read((tx) => {
    const state = loadState(tx, project);
    const pref = state.project_preferences?.find((p) => p.id === project);
    if (
      pref?.system_review_limit_raise !== true ||
      !pref.system_review_limit_max_raises ||
      !validSystemReviewLimitMax(pref.system_review_limit_max_raises) ||
      !pref.role_rule_paths?.length ||
      !validRoleRulePaths(pref.role_rule_paths)
    )
      return [];
    const attempted = new Set(
      state.events
        .filter((e) => e.type === "system_review_limit_attempted")
        .map((e) => (e.payload as Record<string, unknown>).decision_id),
    );
    return state.decisions.filter(
      (q) =>
        q.trigger === "review_limit" &&
        q.status === "open" &&
        q.decider === "role:pm" &&
        !q.resolution &&
        !q.human_required_reason &&
        !attempted.has(q.id),
    );
  });
  for (const decision of decisions) {
    const claimed = store.uow.run((tx) => {
      const result = beginSystemReviewLimitRaise(
        loadState(tx, project),
        actor,
        { decision_id: decision.id },
        { clock, ids: tx.ids },
      );
      if (!result.ok) throw new Error(result.error.message);
      persistEffect(tx, project, result.value);
      return result.value.data;
    });
    if (!claimed) continue;
    let outcome: SystemReviewLimitOutcome;
    try {
      outcome = await prove(project, claimed.candidate);
    } catch (error) {
      // Also covers synchronous throws from a host adapter before it returns a Promise.
      outcome = systemReviewLimitFailure(error, "proof");
    }
    const failure =
      outcome && "failure" in outcome ? outcome.failure : undefined;
    const proof = outcome && "failure" in outcome ? null : outcome;
    store.uow.run((tx) => {
      const result = finishSystemReviewLimitRaise(
        loadState(tx, project),
        actor,
        {
          attempt_id: claimed.attempt_id,
          proof,
          ...(failure === undefined ? {} : { failure }),
        },
        { clock, ids: tx.ids },
      );
      if (!result.ok) throw new Error(result.error.message);
      persistEffect(tx, project, result.value);
    });
  }
}
