import type {
  Actor,
  MergeCheckView,
  PrecheckCheckFingerprint,
} from "../entities.js";
import { eventsOfTypes } from "../event-index.js";
import type { MergeBatchId } from "../ids.js";
import {
  type MergeBatch,
  mergeBatches,
  passedCardCheck,
} from "../merge-batch.js";
import { validCheckFingerprints } from "../precheck.js";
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
}

const ATTEMPT = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;
const FINGERPRINT = /^[a-f0-9]{64}$/u;

export const CARD_CHECK_REUSE_SUMMARY =
  "单卡批次沿用同一树与基线已通过的卡级合并检查，未重复执行";

/**
 * The passed card check a batch check may reuse, or undefined. Only:
 * - the merge gate with the merge queue, on a `main` batch that is still
 *   checking and has never recorded a batch check (a confirmation rerun,
 *   an interrupted attempt or a bisect probe always runs for real);
 * - a batch of exactly one card whose member is still authorized;
 * - that card's latest passed card check for the member's completion, which
 *   is a real execution (not itself a reused precheck) on exactly the batch
 *   tree and baseline, in full scope, with every recorded step passed (no
 *   skipped or not-run step);
 * - every step the batch would run now is in that result with the same step
 *   fingerprint, and the card check ran on the same executor with the same
 *   executor fingerprint; a GitHub card check also ran the workflow of the
 *   batch baseline.
 */
export function reusableCardCheck(
  state: CommandState,
  batch_id: MergeBatchId,
  input: Pick<
    CardCheckReuseInput,
    "required_checks" | "executor" | "executor_fingerprint"
  >,
): { readonly batch: MergeBatch; readonly check: MergeCheckView } | undefined {
  if (
    !state.project_settings?.merge_gate_enabled ||
    !state.project_settings.merge_queue ||
    !validCheckFingerprints(input.required_checks) ||
    typeof input.executor_fingerprint !== "string" ||
    !FINGERPRINT.test(input.executor_fingerprint)
  )
    return undefined;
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
    return undefined;
  const [member] = batch.members;
  if (!member) return undefined;
  try {
    validateMergeBatchMembers(state, batch);
  } catch {
    return undefined;
  }
  const check = passedCardCheck(
    state.events,
    member.card_id,
    member.completion_id,
  );
  if (
    check?.level !== "card" ||
    check.status !== "passed" ||
    check.reused_precheck ||
    check.recheck_requested ||
    check.tree_sha !== batch.final_tree_sha ||
    check.tree_sha !== member.tree_sha ||
    check.base_sha === undefined ||
    check.base_sha !== batch.base_sha ||
    (check.scope !== undefined &&
      (check.scope.kind !== "full" || check.scope.packages !== undefined)) ||
    !Array.isArray(check.checks) ||
    !check.checks.length ||
    !check.checks.every((c) => c.status === "passed" && c.exit_code === 0) ||
    !validCheckFingerprints(check.check_fingerprints) ||
    check.executor_fingerprint !== input.executor_fingerprint ||
    check.executor?.name !== input.executor?.name ||
    check.executor?.type !== input.executor?.type
  )
    return undefined;
  if (
    check.executor?.type === "github" &&
    check.external_run?.workflow_sha !== batch.base_sha
  )
    return undefined;
  const fingerprints = check.check_fingerprints ?? [];
  const covered = input.required_checks.every(
    (required) =>
      check.checks.some(
        (c) => c.name === required.name && c.status === "passed",
      ) &&
      fingerprints.some(
        (f) =>
          f.name === required.name && f.fingerprint === required.fingerprint,
      ),
  );
  return covered ? { batch, check } : undefined;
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
    const { batch, check } = reuse;
    const member = batch.members[0] as MergeBatch["members"][number];
    const source = {
      card_id: member.card_id,
      attempt_id: check.attempt_id,
      candidate_sha: check.candidate_sha,
      tree_sha: check.tree_sha,
      base_sha: check.base_sha as string,
      executor_fingerprint: check.executor_fingerprint as string,
      check_fingerprints: (check.check_fingerprints ?? []).map((f) => ({
        name: f.name,
        fingerprint: f.fingerprint,
      })),
      ...(check.external_run
        ? { workflow_sha: check.external_run.workflow_sha }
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
      checks: check.checks.map((c) => ({
        name: c.name,
        status: c.status,
        exit_code: 0,
        ...(c.duration_ms !== undefined ? { duration_ms: c.duration_ms } : {}),
      })),
      summary: CARD_CHECK_REUSE_SUMMARY,
      log_ref: `${p.attempt_id}.log`,
      updated_at: d.now,
      reused_card_check: source,
    };
    const copy = () => ({
      ...value,
      scope: { kind: "full" as const },
      checks: value.checks.map((c) => ({ ...c })),
      reused_card_check: {
        ...source,
        check_fingerprints: source.check_fingerprints.map((f) => ({ ...f })),
      },
    });
    d.emit("merge_batch_check_finished", undefined, {
      batch_id: batch.id,
      card_id: member.card_id,
      completion_ids: [member.completion_id],
      check: copy(),
    });
    const steps = source.check_fingerprints
      .map((f) => `${f.name}=${f.fingerprint.slice(0, 12)}`)
      .join("、");
    d.emit(
      "batch_check_reused_card_check",
      member.card_id,
      {
        batch_id: batch.id,
        completion_id: member.completion_id,
        attempt_id: p.attempt_id,
        source_attempt_id: check.attempt_id,
        tree_sha: batch.final_tree_sha,
        base_sha: batch.base_sha,
        executor_fingerprint: source.executor_fingerprint,
        check_fingerprints: source.check_fingerprints.map((f) => ({ ...f })),
        ...(source.workflow_sha ? { workflow_sha: source.workflow_sha } : {}),
      },
      {
        type: "status_change",
        body: `批次 ${batch.id} 检查 passed：沿用卡级合并检查 ${check.attempt_id} 的通过结果，未重复执行；比对一致：树 ${batch.final_tree_sha}、基线 ${batch.base_sha}${source.workflow_sha ? `、工作流 ${source.workflow_sha}` : ""}、执行器指纹 ${source.executor_fingerprint.slice(0, 12)}、步骤指纹 ${steps}；日志：get_check_log(card_id=${member.card_id}, attempt_id=${check.attempt_id})`,
      },
    );
    return value;
  });
}
