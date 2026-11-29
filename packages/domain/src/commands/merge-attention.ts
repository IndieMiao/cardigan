import type { Event } from "../entities.js";
import type { CardId, DeliveryId } from "../ids.js";
import { activeMergeFamilies } from "../merge-batch.js";
import type { CommandState } from "./core.js";
import { mergePlan } from "./merge.js";
import { mergeBatchBranch } from "./merge-batch.js";
import { latestMergeCheck } from "./merge-check-view.js";
import { currentMergeExecutionFailure } from "./merge-noop.js";
import { heldByMergeWindow } from "./merge-window.js";
import { SYSTEM_MERGE_STALLED_MS } from "./queries.js";

/**
 * C-854: one awaiting-merge card host_ops should look at, with the entry to
 * use next. Read-only: listing it authorizes nothing.
 */
export interface MergeAttention {
  readonly card_id: CardId;
  readonly completion_id: DeliveryId;
  /** `merge_failed`: the last merge execution failed and nothing followed. */
  readonly kind: "merge_failed" | "not_progressing";
  readonly since: string;
  readonly waited_ms: number;
  readonly reason?: string;
  readonly next_step: string;
}

const MERGE_FAILED_NEXT =
  "用 host_ops_recheck_merge 重新执行合并（沿用原交付、审核和合并检查，发布前仍须通过合并检查）；要合入新基线时作者直接重新交付（submit_delivery），不用先退回产出项";
const NOT_PROGRESSING_NEXT =
  "合并步骤到限时（CARDIGAN_MERGE_STEP_TIMEOUT_MS，默认 10 分钟）会自动中止并记合并失败，之后用 host_ops_recheck_merge 重新执行；超过限时仍无记录时请主机操作员查看主机日志里的合并步骤";

const payload = (e: Event) =>
  (e.payload ?? {}) as { batch_id?: unknown; completion_id?: unknown };

/**
 * Awaiting-merge cards whose merge execution failed, or whose merge could
 * proceed (confirmed, not held, latest check passed or none yet, not in a
 * checking batch nor waiting for another batch on its branch) but nothing
 * about it was recorded for `thresholdMs`.
 */
export function mergeAttention(
  state: CommandState,
  now: string,
  thresholdMs = SYSTEM_MERGE_STALLED_MS,
): readonly MergeAttention[] {
  const at = Date.parse(now);
  if (!Number.isFinite(at)) return [];
  const families = activeMergeFamilies(state.events);
  const out: MergeAttention[] = [];
  for (const card of state.cards) {
    if (card.status !== "awaiting_merge") continue;
    const plan = mergePlan(state, card.id);
    // An unconfirmed, held or invalid plan waits for someone on purpose.
    const ready = plan.ok ? plan.value : undefined;
    const completion =
      ready?.completion_id ?? currentCompletion(state, card.id);
    if (!completion) continue;
    const failure = currentMergeExecutionFailure(
      state.events,
      card.id,
      completion,
    );
    if (failure) {
      const reason = (
        failure.payload as { result?: { reason?: unknown } } | null
      )?.result?.reason;
      out.push({
        card_id: card.id,
        completion_id: completion,
        kind: "merge_failed",
        since: failure.created_at,
        waited_ms: Math.max(0, at - Date.parse(failure.created_at)),
        ...(typeof reason === "string" ? { reason } : {}),
        next_step: MERGE_FAILED_NEXT,
      });
      continue;
    }
    if (!ready || heldByMergeWindow(state, card.id)) continue;
    // Read from the events only: diagnostics may not know the gate settings.
    // Queued and running checks have their own deadline; a check that ended
    // without passing has its own entries (recheck, system return).
    const check = latestMergeCheck(state.events, card.id, completion);
    if (check && check.status !== "passed") continue;
    const family = families.find((b) =>
      b.members.some((m) => m.card_id === card.id),
    );
    // A checking batch has its own deadline; a publication does not. A card
    // outside any batch may be waiting for its branch's batch to finish.
    if (
      family
        ? family.status !== "publishing"
        : families.some((b) => mergeBatchBranch(state, b) === ready.base_branch)
    )
      continue;
    const anchor = latestActivity(state.events, card.id, family?.id);
    if (!anchor) continue;
    const waited = at - Date.parse(anchor);
    if (!(waited >= thresholdMs)) continue;
    out.push({
      card_id: card.id,
      completion_id: completion,
      kind: "not_progressing",
      since: anchor,
      waited_ms: waited,
      next_step: NOT_PROGRESSING_NEXT,
    });
  }
  return out;
}

/** The completion a failure can belong to even when the plan is not ready. */
function currentCompletion(
  state: CommandState,
  card: CardId,
): DeliveryId | undefined {
  const producers = new Set(
    state.work_items.filter((w) => w.card_id === card).map((w) => w.id),
  );
  return state.deliveries
    .filter(
      (v) =>
        v.kind === "card_completion" &&
        v.status === "accepted" &&
        producers.has(v.work_item_id),
    )
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0]?.id;
}

/** Newest fact about the card (or its batch family); a comment counts too. */
function latestActivity(
  events: readonly Event[],
  card: CardId,
  batch: string | undefined,
): string | undefined {
  let latest: string | undefined;
  for (const e of events)
    if (
      (e.card_id === card ||
        (batch !== undefined && payload(e).batch_id === batch)) &&
      (latest === undefined || e.created_at > latest)
    )
      latest = e.created_at;
  return latest;
}
