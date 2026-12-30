import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { Actor, CardId, Clock, Event, ProjectId } from "@cardigan/domain";
import {
  canRecheckRecovery,
  checkRecoveryRetryable,
  checkRecoveryRetryDelay,
  DEFAULT_CHECK_RECOVERY_INSPECTION_MS,
  DEFAULT_CHECK_RECOVERY_OCCUPIED_LIMIT_MS,
  DEFAULT_CHECK_RECOVERY_RETRY_CAP_MS,
  sameCheckRecoveryOutcome,
} from "@cardigan/domain";
import {
  type CheckRecoveryBinding,
  type CheckRecoveryResult,
  type ExecutionConfig,
  recoverCheckDirectory,
  validCheckRecoveryBinding,
} from "@cardigan/runtime-herdr";
import type { Store, StoreTransactionContext } from "@cardigan/store";
import {
  assertCheckAdmission,
  CheckAdmissionClosed,
  CheckRecoveryJournal,
  type RecoveryRegistration,
} from "@cardigan/store";
import { mergeCheckAttemptRunningInTransaction } from "./merge-check-capacity.js";
import {
  executorExecution,
  type MergeGateExecutor,
} from "./merge-gate-executors.js";

const targetKey = (executor: MergeGateExecutor) =>
  createHash("sha256").update(JSON.stringify(executor)).digest("hex");
interface Registration {
  attempt_id: string;
  candidate_sha: string;
  executor_key: string;
  binding: CheckRecoveryBinding;
}
/** C-1114: the journal binding of an attempt adopted from reconciliation. */
const adoptedBinding = (value: unknown) =>
  !!value &&
  typeof value === "object" &&
  (value as { adopted?: unknown }).adopted === true;
const duration = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 60 && minutes % 60 === 0
    ? `${minutes / 60} 小时`
    : `${minutes} 分钟`;
};
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const terminal = new Set([
  "passed",
  "failed",
  "timed_out",
  "interrupted",
  "executor_unreachable",
  "environment_failed",
]);

/** Durable host journal, never a candidate-owned recovery marker or an Agent claim. */
export class CheckRecovery {
  constructor(
    private readonly options: {
      store: Store;
      clock: Clock;
      execution: ExecutionConfig;
      executor: (project: ProjectId) => MergeGateExecutor | undefined;
      recover?: typeof recoverCheckDirectory;
      /** Q-618: five minutes by default; trusted host configuration can override. */
      inspectionIntervalMs?: number;
      /** C-1114: retries double from the inspection interval up to this cap. */
      retryCapMs?: number;
      /** C-1114: processes holding a residue this long go to host operations. */
      occupiedLimitMs?: number;
    },
  ) {}

  private get journal() {
    return new CheckRecoveryJournal(this.options.store);
  }
  private audit(
    tx: StoreTransactionContext,
    project: ProjectId,
    card: CardId,
    type: string,
    payload: object,
  ): Event {
    const event: Event = {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(project, card),
      card_id: card,
      type,
      actor: { kind: "system", project_id: project },
      payload: JSON.parse(JSON.stringify(payload)),
      created_at: this.options.clock.now(),
    };
    tx.events.append(project, event);
    return event;
  }
  register(
    project: ProjectId,
    card: CardId,
    attempt: string,
    sha: string,
    binding: CheckRecoveryBinding,
    executedOn: MergeGateExecutor,
  ): void {
    this.options.store.uow.run((tx) => {
      const executor = this.options.executor(project),
        check = this.journal.check(project, card, attempt);
      if (
        !executor ||
        targetKey(executor) !== targetKey(executedOn) ||
        !validCheckRecoveryBinding(binding) ||
        check?.status !== "running" ||
        check.candidate_sha !== sha ||
        this.journal.registered(project, card, attempt)
      )
        throw new Error("Unverified check recovery registration");
      this.audit(tx, project, card, "merge_check_checkout_registered", {
        attempt_id: attempt,
        candidate_sha: sha,
        executor_key: targetKey(executor),
        binding,
      } satisfies Registration);
    });
  }

  /** Explicit private host/human operation. It does not grant an Agent new tools. */
  recheck(actor: Actor, project: ProjectId, registration: string): void {
    recheckCheckRecovery(
      this.options.store,
      this.options.clock,
      actor,
      project,
      registration,
    );
  }

  async sweep(project: ProjectId): Promise<void> {
    const configured = this.options.executor(project);
    if (!configured || configured.type === "github") return;
    const executor = { ...configured },
      executorKey = targetKey(executor);
    const now = new Date(this.options.clock.now()).toISOString();
    const rows = this.options.store.uow.read(() =>
      this.journal.due(project, executorKey, now),
    );
    const delay =
      this.options.inspectionIntervalMs ?? DEFAULT_CHECK_RECOVERY_INSPECTION_MS;
    const cap = this.options.retryCapMs ?? DEFAULT_CHECK_RECOVERY_RETRY_CAP_MS;
    const limit =
      this.options.occupiedLimitMs ?? DEFAULT_CHECK_RECOVERY_OCCUPIED_LIMIT_MS;
    for (const value of [delay, cap, limit])
      if (!Number.isSafeInteger(value) || value <= 0)
        throw new Error("Invalid recovery inspection interval");
    for (const row of rows) {
      const { attempt_id, candidate_sha, binding } = row;
      const adopted = adoptedBinding(binding);
      if (!adopted && !validCheckRecoveryBinding(binding)) continue;
      // C-1114: a pending or retryable registration is cleaned again (with
      // backoff); cleaned and manual ones keep the Q-618 presence patrol.
      const patrol =
        row.state !== "pending" && !checkRecoveryRetryable(row.result);
      const next = new Date(
        Date.parse(now) +
          (patrol ? delay : checkRecoveryRetryDelay(delay, row.retries, cap)),
      ).toISOString();
      const eligible = (revision?: number) => {
        const current = this.options.executor(project),
          check = this.journal.check(project, row.card_id, attempt_id);
        return (
          !!current &&
          targetKey(current) === executorKey &&
          executorKey === row.executor_key &&
          !!check &&
          terminal.has(check.status) &&
          check.candidate_sha === candidate_sha &&
          // C-1114: a superseded attempt is terminal before its run stops.
          !mergeCheckAttemptRunningInTransaction(
            this.options.store,
            project,
            attempt_id,
          ) &&
          (revision === undefined ||
            this.journal.get(project, row.registration_id)?.revision ===
              revision)
        );
      };
      const revision = this.options.store.uow.run(() => {
        assertCheckAdmission(this.options.store, project, executor.name);
        return eligible() ? this.journal.claim(project, row, next) : undefined;
      });
      if (revision === undefined) continue;
      let absent = false;
      const inspect = async (
        observeOnly: boolean,
      ): Promise<CheckRecoveryResult> => {
        try {
          this.options.store.uow.read(() => {
            assertCheckAdmission(this.options.store, project, executor.name);
            if (!eligible(revision))
              throw new Error("Recovery ownership changed");
          });
          return await (this.options.recover ?? recoverCheckDirectory)(
            executorExecution(executor, this.options.execution),
            {
              project,
              attempt: attempt_id,
              sha: candidate_sha,
              ...(adopted
                ? { adopted: true as const }
                : { binding: binding as CheckRecoveryBinding }),
              slots: executor.maxConcurrent,
              ...(observeOnly
                ? { observeOnly: true }
                : { clean: true as const }),
              confirmAbsence: () =>
                this.options.store.uow.run(() => {
                  assertCheckAdmission(
                    this.options.store,
                    project,
                    executor.name,
                  );
                  if (!eligible(revision))
                    throw new Error("Recovery ownership changed");
                  absent = true;
                }),
            },
          );
        } catch {
          return {
            status: "manual_attention",
            reason: "transport",
            stage: "transport",
            processes: [],
          };
        }
      };
      let result = await inspect(patrol);
      const evidence = (value: CheckRecoveryResult) =>
        value.evidence ??
        JSON.stringify([value.status, value.reason, value.stage]);
      const observed = evidence(result);
      const unchanged = patrol && observed === row.evidence_key;
      if (unchanged) result = row.result ?? result;
      // A cheap presence observation cannot authorize cleaning or a diagnostic.
      // Changed authenticated evidence reactivates the full exact-identity check.
      if (!unchanged && patrol && result.stage === "presence") {
        absent = false;
        result = await inspect(false);
      }
      this.options.store.uow.run((tx) => {
        if (!eligible(revision)) {
          // A superseding recheck owns its revision. Never publish stale work.
          if (
            this.journal.get(project, row.registration_id)?.revision !==
            revision
          )
            return;
          result = {
            status: "manual_attention",
            reason: "unverified",
            stage: "ownership",
            processes: [],
          };
        }
        try {
          assertCheckAdmission(this.options.store, project, executor.name);
        } catch (error) {
          if (error instanceof CheckAdmissionClosed) return;
          throw error;
        }
        // C-1101: a held slot lock observes nothing about the target. It
        // must not replace an earlier cleaned/manual conclusion and evidence
        // (that flapped cleaned↔busy with a fresh audit pair and notice each
        // round); the claim already scheduled the next inspection. A retry
        // still counts toward its backoff (C-1114).
        if (
          result.status === "busy" &&
          row.result &&
          row.result.status !== "busy"
        ) {
          if (!patrol) this.journal.retried(project, row, revision);
          return;
        }
        if (!unchanged && result.status === "cleaned" && !absent)
          result = {
            status: "manual_attention",
            reason: "unverified",
            stage: "absence",
            processes: [],
          };
        const changed = !sameCheckRecoveryOutcome(row.result, result);
        const cleaned = result.status === "cleaned";
        const holding =
          result.status === "manual_attention" && result.processes.length > 0;
        const occupiedSince = cleaned
          ? null
          : holding
            ? (row.occupied_since ?? now)
            : row.occupied_since;
        // C-1114: only processes that kept holding the residue past the
        // limit go to host operations; the residue itself stays in place.
        const escalate =
          holding &&
          !row.escalated_at &&
          occupiedSince !== null &&
          Date.parse(now) - Date.parse(occupiedSince) >= limit;
        if (
          !this.journal.settle(
            project,
            row,
            revision,
            result,
            evidence(result),
            {
              retries: checkRecoveryRetryable(result) ? row.retries + 1 : 0,
              occupied_since: occupiedSince,
              escalated_at: cleaned ? null : escalate ? now : row.escalated_at,
            },
          )
        )
          return;
        const identity = { attempt_id, registration_id: row.registration_id };
        if (changed) {
          this.audit(
            tx,
            project,
            row.card_id,
            "merge_check_recovery_requested",
            identity,
          );
          if (cleaned)
            this.audit(
              tx,
              project,
              row.card_id,
              "merge_check_recovery_absence_confirmed",
              identity,
            );
          const finished = this.audit(
            tx,
            project,
            row.card_id,
            "merge_check_recovery_finished",
            { ...identity, ...result },
          );
          // Busy and retryable outcomes are retried quietly by the host.
          if (cleaned || !checkRecoveryRetryable(result))
            this.notice(tx, project, row, result, finished);
        }
        if (escalate && occupiedSince !== null) {
          const escalated = this.audit(
            tx,
            project,
            row.card_id,
            "merge_check_recovery_escalated",
            {
              ...identity,
              executor: executor.name,
              occupied_since: occupiedSince,
              processes: result.processes,
            },
          );
          this.notice(tx, project, row, result, escalated, limit);
        }
      });
    }
  }

  /**
   * C-1114: take over reconciliation findings of an ended attempt's residue on
   * this project's executor. An attempt that never registered is adopted into
   * the journal; one whose run still holds check capacity is withheld as
   * active. A finding stays (for PM) only when the attempt is unknown, not
   * ended, or its residue needs a person. Never touches the executor.
   */
  residue<T extends { readonly kind: string; readonly path?: string }>(
    project: ProjectId,
    findings: readonly T[],
  ): T[] {
    const executor = this.options.executor(project);
    if (!executor || executor.type === "github") return [...findings];
    const prefix = `${executor.name}:${posix.join(executor.agentRoot, "checks", project)}/`;
    return findings.filter((finding) => {
      if (
        !["orphan_worktree", "stale_registration"].includes(finding.kind) ||
        !finding.path?.startsWith(prefix)
      )
        return true;
      const attempt = /^([A-Za-z0-9][A-Za-z0-9_-]{0,79})\/worktree$/u.exec(
        finding.path.slice(prefix.length),
      )?.[1];
      return attempt === undefined || !this.take(project, attempt, executor);
    });
  }
  private take(
    project: ProjectId,
    attempt: string,
    executor: MergeGateExecutor,
  ): boolean {
    return this.options.store.uow.run((tx) => {
      const key = targetKey(executor),
        known = this.journal.attempt(project, attempt);
      if (!known) return false;
      // A superseded precheck is terminal while its run still finishes: it
      // is active, not residue. It is adopted once its capacity is released.
      if (
        mergeCheckAttemptRunningInTransaction(
          this.options.store,
          project,
          attempt,
        )
      )
        return true;
      if (
        !terminal.has(known.check.status) ||
        typeof known.check.candidate_sha !== "string" ||
        !SHA.test(known.check.candidate_sha)
      )
        return false;
      const existing = this.journal.registration(project, attempt);
      if (existing)
        return (
          existing.executor_key === key &&
          (existing.state !== "manual_attention" ||
            checkRecoveryRetryable(existing.result))
        );
      this.audit(tx, project, known.card_id, "merge_check_residue_adopted", {
        attempt_id: attempt,
        candidate_sha: known.check.candidate_sha,
        executor_key: key,
      });
      return true;
    });
  }

  private notice(
    tx: StoreTransactionContext,
    project: ProjectId,
    row: RecoveryRegistration,
    result: CheckRecoveryResult,
    finished: Event,
    escalatedAfterMs?: number,
  ): void {
    const pids = result.processes
      .map((p) => ` PID ${p.pid}，状态 ${p.state}，等待位置 ${p.wchan}。`)
      .join("");
    const entry = tx.ids.nextTimelineEntryId(project, row.card_id);
    tx.timeline.put(project, {
      id: entry,
      short_id: entry,
      card_id: row.card_id,
      event_seq: finished.seq,
      type: "system",
      author: "system",
      refs: [],
      mentions: [],
      retracted: false,
      created_at: finished.created_at,
      body:
        escalatedAfterMs !== undefined
          ? `检查 ${row.attempt_id} 的残留目录被进程占用已超过 ${duration(escalatedAfterMs)}，已交主机运维处理，残留保留。${pids}`
          : result.status === "cleaned"
            ? result.removed
              ? `检查 ${row.attempt_id} 的残留目录、别名及 Git 登记已自动清理。`
              : `检查 ${row.attempt_id} 的目录及 Git 登记已不存在，记录已核销。`
            : `检查 ${row.attempt_id} 的残留目录待人工处理；占用或身份尚未确认，已保留现场。${pids}`,
    });
  }
}

/** Human CLI and private host entry share one transaction and authorization check. */
export function recheckCheckRecovery(
  store: Store,
  clock: Clock,
  actor: Actor,
  project: ProjectId,
  registration: string,
): void {
  if (!canRecheckRecovery(actor, project))
    throw new Error("Unauthorized recovery recheck");
  store.uow.run((tx) => {
    const journal = new CheckRecoveryJournal(store),
      row = journal.get(project, registration);
    if (!row) throw new Error("Unknown recovery registration");
    journal.recheck(actor, project, registration);
    tx.events.append(project, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(project, row.card_id),
      card_id: row.card_id,
      type: "merge_check_recovery_recheck_requested",
      actor,
      payload: { attempt_id: row.attempt_id, registration_id: registration },
      created_at: clock.now(),
    });
  });
}
