import type {
  Actor,
  MergeCheckView,
  Precheck,
  PrecheckCheckFingerprint,
} from "../entities.js";
import { eventsOfType, eventsOfTypes } from "../event-index.js";
import type { CardId, MergeBatchId } from "../ids.js";
import {
  type MergeBatch,
  mergeBatches,
  passedCardCheck,
} from "../merge-batch.js";
import { prechecks, validCheckFingerprints } from "../precheck.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";
import { validateMergeBatchMembers } from "./merge-batch.js";

/**
 * C-893: the batch check of a single-card batch may reuse that card's passed
 * card check when both checked exactly the same thing. Every condition is
 * re-derived from the event log; the host only supplies what the batch check
 * would run now (each step with its fingerprint) and its executor identity.
 */
export interface CardCheckReuseInput {
  readonly batch_id: MergeBatchId;
  /** New batch-check attempt; its log only points at the card check log. */
  readonly attempt_id: string;
  /** Every step the batch check would request now, with its fingerprint. */
  readonly required_checks: readonly PrecheckCheckFingerprint[];
  /** The configured executor now; absent for the host's default execution. */
  readonly executor?: MergeCheckView["executor"];
  readonly executor_fingerprint: string;
  /**
   * C-915: the host switch that lets a card check which itself reused an
   * author precheck lead back to that precheck. Absent or false keeps the
   * C-893 behavior: such a card check is never reused.
   */
  readonly follow_precheck?: boolean;
}

const ATTEMPT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;
const FINGERPRINT = /^[a-f0-9]{64}$/u;

export const CARD_CHECK_REUSE_SUMMARY =
  "单卡批次沿用同一树与基线已通过的卡级合并检查，未重复执行";
/** C-915: the batch reuses the author precheck the card check reused. */
export const PRECHECK_BATCH_REUSE_SUMMARY =
  "单卡批次沿用同一树与基线已通过的作者预检，未重复执行";

/** C-915: every item compared before a reuse, in the order it is checked. */
export const CARD_CHECK_REUSE_ITEMS = [
  "tree",
  "base",
  "workflow",
  "executor",
  "scope",
  "steps",
] as const;

/**
 * C-915: why a fresh single-card batch did not reuse an earlier result. The
 * `CARD_CHECK_REUSE_ITEMS` reasons name the first compared item that differs.
 */
export type CardCheckReuseDecline =
  | "member_invalid"
  | "no_card_check"
  | "precheck_missing"
  | "no_fingerprints"
  | "tree"
  | "base"
  | "workflow"
  | "executor"
  | "scope"
  | "skipped_step"
  | "steps";

export const CARD_CHECK_REUSE_DECLINE_TEXT: Readonly<
  Record<CardCheckReuseDecline, string>
> = {
  member_invalid: "成员的合并授权已失效",
  no_card_check: "没有可用的卡级合并检查通过结果",
  precheck_missing: "找不到卡级检查沿用的原始作者预检，或它不是最新的通过结果",
  no_fingerprints: "来源结果没有记录步骤或执行器指纹",
  tree: "代码树不一致",
  base: "基线不一致",
  workflow: "工作流版本不一致",
  executor: "执行器不一致",
  scope: "来源检查不是全量范围",
  skipped_step: "来源检查有跳过、未执行或未通过的步骤",
  steps: "步骤缺失或步骤配置已变化",
};

/** The result a batch reuses: the card check, and its precheck when chained. */
export interface CardCheckReuse {
  readonly batch: MergeBatch;
  readonly check: MergeCheckView;
  /** C-915: the original author precheck the card check had reused. */
  readonly precheck?: Precheck;
}

/**
 * C-915: the decision for one batch. `eligible` is false when the batch is not
 * a fresh single-card batch (or the switches are off); such a batch always
 * runs for real and no decline reason is recorded for it.
 */
export type CardCheckReuseDecision =
  | ({ readonly ok: true } & CardCheckReuse)
  | {
      readonly ok: false;
      readonly eligible: false;
    }
  | {
      readonly ok: false;
      readonly eligible: true;
      readonly batch: MergeBatch;
      readonly reason: CardCheckReuseDecline;
      readonly check?: MergeCheckView;
      readonly precheck_attempt_id?: string;
    };

/** The executed evidence one source result carries for the comparison. */
interface ReuseEvidence {
  readonly tree_sha?: string;
  readonly base_sha?: string;
  readonly scope?: MergeCheckView["scope"];
  readonly checks?: MergeCheckView["checks"];
  readonly check_fingerprints?: readonly PrecheckCheckFingerprint[];
  readonly executor_fingerprint?: string;
  readonly executor?: MergeCheckView["executor"];
  readonly external_run?: MergeCheckView["external_run"];
}

function compareEvidence(
  source: ReuseEvidence,
  batch: MergeBatch,
  tree: string,
  input: Pick<
    CardCheckReuseInput,
    "required_checks" | "executor" | "executor_fingerprint"
  >,
): CardCheckReuseDecline | undefined {
  if (source.tree_sha !== batch.final_tree_sha || source.tree_sha !== tree)
    return "tree";
  if (source.base_sha === undefined || source.base_sha !== batch.base_sha)
    return "base";
  if (
    source.executor?.type === "github" &&
    source.external_run?.workflow_sha !== batch.base_sha
  )
    return "workflow";
  if (!validCheckFingerprints(source.check_fingerprints))
    return "no_fingerprints";
  if (
    typeof source.executor_fingerprint !== "string" ||
    !FINGERPRINT.test(source.executor_fingerprint)
  )
    return "no_fingerprints";
  if (
    source.executor_fingerprint !== input.executor_fingerprint ||
    source.executor?.name !== input.executor?.name ||
    source.executor?.type !== input.executor?.type
  )
    return "executor";
  if (
    source.scope !== undefined &&
    (source.scope.kind !== "full" || source.scope.packages !== undefined)
  )
    return "scope";
  if (
    !Array.isArray(source.checks) ||
    !source.checks.length ||
    !source.checks.every((c) => c.status === "passed" && c.exit_code === 0)
  )
    return "skipped_step";
  const checks = source.checks;
  const fingerprints = source.check_fingerprints ?? [];
  const covered = input.required_checks.every(
    (required) =>
      checks.some((c) => c.name === required.name && c.status === "passed") &&
      fingerprints.some(
        (f) =>
          f.name === required.name && f.fingerprint === required.fingerprint,
      ),
  );
  return covered ? undefined : "steps";
}

/**
 * C-915: the author precheck a passed card check reused, only while it is
 * still this project's system-recorded `passed` result of that exact attempt,
 * producer and head, and no later attempt on the same head replaced it.
 */
function sourcePrecheck(
  state: CommandState,
  card_id: CardId,
  check: MergeCheckView,
): Precheck | undefined {
  const source = check.reused_precheck;
  if (!source || typeof source.attempt_id !== "string") return undefined;
  const attempts = prechecks(state.events, card_id);
  const precheck = attempts.find((p) => p.attempt_id === source.attempt_id);
  if (
    !precheck ||
    precheck.status !== "passed" ||
    precheck.card_id !== card_id ||
    precheck.work_item_id !== source.work_item_id ||
    precheck.head_sha !== source.head_sha ||
    precheck.tree_sha !== check.tree_sha ||
    precheck.base_sha !== check.base_sha ||
    precheck.candidate_sha !== check.candidate_sha
  )
    return undefined;
  const latest = attempts.findLast(
    (p) =>
      p.work_item_id === precheck.work_item_id &&
      p.head_sha === precheck.head_sha,
  );
  if (latest !== precheck) return undefined;
  const recorded = eventsOfType(state.events, "precheck_finished").some(
    (e) =>
      (e.payload as unknown) === precheck &&
      e.card_id === card_id &&
      e.actor.kind === "system" &&
      e.actor.project_id === state.project_id,
  );
  return recorded ? precheck : undefined;
}

/**
 * The passed result a batch check may reuse, with the reason when it may not.
 * Only:
 * - the merge gate with the merge queue, on a `main` batch that is still
 *   checking and has never recorded a batch check (a confirmation rerun,
 *   an interrupted attempt or a bisect probe always runs for real);
 * - a batch of exactly one card whose member is still authorized;
 * - that card's latest passed card check for the member's completion. A real
 *   execution is compared itself (C-893). A card check that reused an author
 *   precheck (C-781) is followed back to that precheck only with
 *   `follow_precheck` (C-915), and the precheck is compared instead;
 * - the compared result ran on exactly the batch tree and baseline, in full
 *   scope, with every recorded step passed (no skipped or not-run step);
 * - every step the batch would run now is in that result with the same step
 *   fingerprint, and it ran on the same executor with the same executor
 *   fingerprint; a GitHub result also ran the workflow of the batch baseline.
 */
export function cardCheckReuseDecision(
  state: CommandState,
  batch_id: MergeBatchId,
  input: Pick<
    CardCheckReuseInput,
    "required_checks" | "executor" | "executor_fingerprint" | "follow_precheck"
  >,
): CardCheckReuseDecision {
  const ineligible = { ok: false, eligible: false } as const;
  if (
    !state.project_settings?.merge_gate_enabled ||
    !state.project_settings.merge_queue ||
    !validCheckFingerprints(input.required_checks) ||
    typeof input.executor_fingerprint !== "string" ||
    !FINGERPRINT.test(input.executor_fingerprint)
  )
    return ineligible;
  const batch = mergeBatches(state.events).find((b) => b.id === batch_id);
  if (
    batch?.purpose !== "main" ||
    batch.status !== "checking" ||
    batch.check ||
    batch.members.length !== 1 ||
    // A batch whose check was ever recorded (and then requeued) runs again.
    eventsOfTypes(state.events, [
      "merge_batch_check_queued",
      "merge_batch_check_started",
      "merge_batch_check_finished",
      "merge_batch_requeued",
    ]).some(
      (e) =>
        !e.card_id &&
        (e.payload as { batch_id?: unknown } | null)?.batch_id === batch.id,
    )
  )
    return ineligible;
  const [member] = batch.members;
  if (!member) return ineligible;
  const decline = (
    reason: CardCheckReuseDecline,
    check?: MergeCheckView,
    precheck_attempt_id?: string,
  ): CardCheckReuseDecision => ({
    ok: false,
    eligible: true,
    batch,
    reason,
    ...(check ? { check } : {}),
    ...(precheck_attempt_id ? { precheck_attempt_id } : {}),
  });
  try {
    validateMergeBatchMembers(state, batch);
  } catch {
    return decline("member_invalid");
  }
  const check = passedCardCheck(
    state.events,
    member.card_id,
    member.completion_id,
  );
  if (
    check?.level !== "card" ||
    check.status !== "passed" ||
    check.recheck_requested
  )
    return decline("no_card_check", check);
  if (check.reused_precheck) {
    // C-893 behavior without the C-915 switch: a reuse is never reused.
    if (!input.follow_precheck) return ineligible;
    const precheck = sourcePrecheck(state, member.card_id, check);
    if (!precheck)
      return decline(
        "precheck_missing",
        check,
        check.reused_precheck.attempt_id,
      );
    // A precheck always requests every configured step: full scope.
    const reason = compareEvidence(precheck, batch, member.tree_sha, input);
    return reason
      ? decline(reason, check, precheck.attempt_id)
      : { ok: true, batch, check, precheck };
  }
  const reason = compareEvidence(check, batch, member.tree_sha, input);
  return reason ? decline(reason, check) : { ok: true, batch, check };
}

/** The passed result a batch check may reuse, or undefined (C-893). */
export function reusableCardCheck(
  state: CommandState,
  batch_id: MergeBatchId,
  input: Pick<
    CardCheckReuseInput,
    "required_checks" | "executor" | "executor_fingerprint" | "follow_precheck"
  >,
): CardCheckReuse | undefined {
  const decision = cardCheckReuseDecision(state, batch_id, input);
  if (!decision.ok) return undefined;
  const { ok: _ok, ...reuse } = decision;
  return reuse;
}

/**
 * Records the batch check of a single-card batch as an explicit reuse of the
 * card's passed card check (invariant 14: a bound reuse, not a new
 * execution). The record binds the batch's own candidate, tree and baseline,
 * carries no executor or external run (no GitHub run is ever rebound, C-328)
 * and names its source check, the compared SHAs and fingerprints on the card
 * timeline. Publication still re-validates every member and the baseline.
 */
export function reuseCardCheckForBatch(
  state: CommandState,
  actor: Actor,
  p: CardCheckReuseInput,
  ports: CommandPorts,
) {
  return command(state, actor, "manage_merge_batch", ports, (d) => {
    ensure(
      typeof p.attempt_id === "string" && ATTEMPT.test(p.attempt_id),
      "validation_failed",
      "Invalid card check reuse",
    );
    const reuse = reusableCardCheck(state, p.batch_id, p);
    ensure(reuse, "illegal_transition", "该批次不能沿用卡级合并检查");
    ensure(
      !eventsOfTypes(state.events, [
        "merge_check_queued",
        "merge_check_started",
        "merge_check_finished",
        "merge_check_requeued",
        "merge_batch_check_queued",
        "merge_batch_check_started",
        "merge_batch_check_finished",
      ]).some((e) => {
        const payload = e.payload as {
          attempt_id?: unknown;
          check?: { attempt_id?: unknown };
        } | null;
        return (
          payload?.attempt_id === p.attempt_id ||
          payload?.check?.attempt_id === p.attempt_id
        );
      }),
      "validation_failed",
      "Check attempt identifiers cannot be reused",
    );
    const { batch, check, precheck } = reuse;
    const member = batch.members[0] as MergeBatch["members"][number];
    // C-915: a chained reuse compared the precheck; its evidence is recorded.
    const evidence: ReuseEvidence = precheck ?? check;
    const source = {
      card_id: member.card_id,
      attempt_id: check.attempt_id,
      candidate_sha: check.candidate_sha,
      tree_sha: check.tree_sha,
      base_sha: check.base_sha as string,
      executor_fingerprint: evidence.executor_fingerprint as string,
      check_fingerprints: (evidence.check_fingerprints ?? []).map((f) => ({
        name: f.name,
        fingerprint: f.fingerprint,
      })),
      ...(evidence.external_run
        ? { workflow_sha: evidence.external_run.workflow_sha }
        : {}),
      ...(precheck
        ? {
            precheck: {
              attempt_id: precheck.attempt_id,
              work_item_id: precheck.work_item_id,
              head_sha: precheck.head_sha,
            },
          }
        : {}),
    };
    const value: MergeCheckView = {
      level: "batch",
      batch_id: batch.id,
      attempt_id: p.attempt_id,
      completion_id: member.completion_id,
      candidate_sha: batch.final_sha,
      tree_sha: batch.final_tree_sha,
      base_sha: batch.base_sha,
      scope: { kind: "full" },
      status: "passed",
      checks: (evidence.checks ?? []).map((c) => ({
        name: c.name,
        status: c.status,
        exit_code: 0,
        ...(c.duration_ms !== undefined ? { duration_ms: c.duration_ms } : {}),
      })),
      summary: precheck
        ? PRECHECK_BATCH_REUSE_SUMMARY
        : CARD_CHECK_REUSE_SUMMARY,
      log_ref: `${p.attempt_id}.log`,
      updated_at: d.now,
      reused_card_check: source,
    };
    const copySource = () => ({
      ...source,
      check_fingerprints: source.check_fingerprints.map((f) => ({ ...f })),
      ...(source.precheck ? { precheck: { ...source.precheck } } : {}),
    });
    d.emit("merge_batch_check_finished", undefined, {
      batch_id: batch.id,
      card_id: member.card_id,
      completion_ids: [member.completion_id],
      check: {
        ...value,
        scope: { kind: "full" as const },
        checks: value.checks.map((c) => ({ ...c })),
        reused_card_check: copySource(),
      },
    });
    const steps = source.check_fingerprints
      .map((f) => `${f.name}=${f.fingerprint.slice(0, 12)}`)
      .join("、");
    const log = precheck ?? check;
    const origin = precheck
      ? `作者预检 ${precheck.attempt_id}（提交 ${precheck.head_sha}，经卡级合并检查 ${check.attempt_id} 沿用）`
      : `卡级合并检查 ${check.attempt_id}`;
    d.emit(
      "batch_check_reused_card_check",
      member.card_id,
      {
        batch_id: batch.id,
        completion_id: member.completion_id,
        attempt_id: p.attempt_id,
        source_attempt_id: check.attempt_id,
        ...(precheck
          ? {
              source_precheck_attempt_id: precheck.attempt_id,
              source_head_sha: precheck.head_sha,
            }
          : {}),
        tree_sha: batch.final_tree_sha,
        base_sha: batch.base_sha,
        executor_fingerprint: source.executor_fingerprint,
        check_fingerprints: source.check_fingerprints.map((f) => ({ ...f })),
        ...(source.workflow_sha ? { workflow_sha: source.workflow_sha } : {}),
        checked: [...CARD_CHECK_REUSE_ITEMS],
      },
      {
        type: "status_change",
        body: `批次 ${batch.id} 检查 passed：沿用${origin}的通过结果，未重复执行；比对一致：树 ${batch.final_tree_sha}、基线 ${batch.base_sha}${source.workflow_sha ? `、工作流 ${source.workflow_sha}` : ""}、执行器指纹 ${source.executor_fingerprint.slice(0, 12)}、范围 全量且无跳过步骤、步骤指纹 ${steps}；日志：get_check_log(card_id=${member.card_id}, attempt_id=${log.attempt_id})`,
      },
    );
    return value;
  });
}

/**
 * C-915: records once, on the member's card, why a fresh single-card batch
 * runs its own check instead of reusing an earlier result. Domain re-derives
 * the reason; the host only asks. Ineligible batches (multi-card, rerun,
 * bisect) and a reusable batch are not transitions.
 */
export function declineCardCheckReuse(
  state: CommandState,
  actor: Actor,
  p: Omit<CardCheckReuseInput, "attempt_id">,
  ports: CommandPorts,
) {
  return command(state, actor, "manage_merge_batch", ports, (d) => {
    const decision = cardCheckReuseDecision(state, p.batch_id, p);
    ensure(
      !decision.ok && decision.eligible,
      "illegal_transition",
      "该批次没有可记录的未沿用原因",
    );
    const { batch, reason, check, precheck_attempt_id } = decision;
    ensure(
      !eventsOfType(state.events, "batch_check_reuse_declined").some(
        (e) =>
          e.actor.kind === "system" &&
          (e.payload as { batch_id?: unknown } | null)?.batch_id === batch.id,
      ),
      "illegal_transition",
      "该批次已记录未沿用原因",
    );
    const member = batch.members[0] as MergeBatch["members"][number];
    const text = CARD_CHECK_REUSE_DECLINE_TEXT[reason];
    const origin = precheck_attempt_id
      ? `作者预检 ${precheck_attempt_id}`
      : check
        ? `卡级合并检查 ${check.attempt_id}`
        : "此前的检查";
    d.emit(
      "batch_check_reuse_declined",
      member.card_id,
      {
        batch_id: batch.id,
        completion_id: member.completion_id,
        reason,
        ...(check ? { source_attempt_id: check.attempt_id } : {}),
        ...(precheck_attempt_id
          ? { source_precheck_attempt_id: precheck_attempt_id }
          : {}),
        tree_sha: batch.final_tree_sha,
        base_sha: batch.base_sha,
      },
      {
        type: "status_change",
        body: `批次 ${batch.id} 未沿用${origin}的结果，照常全量检查：${text}`,
      },
    );
    return { batch_id: batch.id, reason };
  });
}
