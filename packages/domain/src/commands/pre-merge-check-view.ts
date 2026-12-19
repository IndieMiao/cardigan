import type {
  Card,
  Delivery,
  PreMergeCheck,
  PreMergeCheckedVersion,
  WorkItem,
} from "../entities.js";
import { SCREENSHOT_CHECK_LABEL } from "./screenshot-check.js";

export const INDEPENDENT_REVIEW_CHECK_LABEL = "独立复核";
/**
 * C-1051: PM's conclusion on a passing review that still lists a major
 * problem. Every status binds to the exact current deliveries (ID and SHA)
 * and the check disappears once any of them changes: `passed` lets the
 * automatic merge go on, `pending` or `failed` holds it until the next
 * delivery, which is reviewed afresh.
 */
export const REVIEW_ISSUE_CHECK_LABEL = "审核问题确认";

const numericId = (id: string): number => Number(/(\d+)$/u.exec(id)?.[1] ?? 0);

/**
 * The version a pre-merge conclusion applies to: each producing work item's
 * newest non-superseded delivery (the same candidates the merge will take).
 */
export function currentPreMergeVersions(
  card: Pick<Card, "id">,
  workItems: readonly WorkItem[],
  deliveries: readonly Delivery[],
): readonly PreMergeCheckedVersion[] {
  return workItems
    .filter((w) => w.card_id === card.id && w.kind === "produce")
    .sort((a, b) => numericId(a.id) - numericId(b.id))
    .flatMap((w) => {
      const latest = deliveries
        .filter(
          (d) =>
            d.work_item_id === w.id &&
            d.kind !== "card_completion" &&
            d.status !== "superseded",
        )
        .sort((a, b) => numericId(b.id) - numericId(a.id))[0];
      return latest
        ? [
            {
              work_item_id: w.id,
              delivery_id: latest.id,
              subject: latest.subject.value,
            },
          ]
        : [];
    });
}
/**
 * Labels whose conclusions come only from Review projections: they bind to the
 * delivery ID (like isReviewStale) and do not use an ordinary-check slot. The
 * screenshot check joins them only while the reviewer-browser switch is on.
 */
export const reservedPreMergeCheckLabels = (
  screenshotEnforced: boolean,
): readonly string[] =>
  screenshotEnforced
    ? [INDEPENDENT_REVIEW_CHECK_LABEL, SCREENSHOT_CHECK_LABEL]
    : [INDEPENDENT_REVIEW_CHECK_LABEL];
export const samePreMergeCheckVersions = (
  a: readonly PreMergeCheckedVersion[] | undefined,
  b: readonly PreMergeCheckedVersion[],
  label?: string,
  screenshotEnforced = false,
) =>
  a !== undefined &&
  a.length === b.length &&
  a.every(
    (v, i) =>
      v.work_item_id === b[i]?.work_item_id &&
      v.subject === b[i]?.subject &&
      (label === undefined ||
        (label !== REVIEW_ISSUE_CHECK_LABEL &&
          !reservedPreMergeCheckLabels(screenshotEnforced).includes(label)) ||
        v.delivery_id === b[i]?.delivery_id),
  );

/** The producers the card's live independent review items target. */
function independentReviewTargets(
  card: Pick<Card, "id">,
  workItems: readonly WorkItem[],
): ReadonlySet<string> {
  return new Set(
    workItems.flatMap((w) =>
      w.card_id === card.id &&
      w.kind === "verify" &&
      w.role_id === "independent_reviewer" &&
      w.status !== "cancelled" &&
      !w.replaced_by_work_item_id &&
      w.target_work_item_id
        ? [w.target_work_item_id]
        : [],
    ),
  );
}

/**
 * C-805: the versions an independent review conclusion speaks for. A review
 * covers its target producers; another producer only counts when it brings
 * code the reviewed targets do not already contain (a Git head that is not
 * one of theirs). Non-code outputs such as a signed package never make the
 * conclusion stale. Without any independent review item, every version counts.
 */
export function independentReviewVersions(
  card: Pick<Card, "id">,
  workItems: readonly WorkItem[],
  deliveries: readonly Delivery[],
  versions: readonly PreMergeCheckedVersion[],
): readonly PreMergeCheckedVersion[] {
  const targets = independentReviewTargets(card, workItems);
  if (!targets.size) return versions;
  const reviewed = new Set(
    versions.filter((v) => targets.has(v.work_item_id)).map((v) => v.subject),
  );
  return versions.filter((v) => {
    if (targets.has(v.work_item_id)) return true;
    // An unknown delivery cannot be proved non-code; keep it.
    const kind = deliveries.find((d) => d.id === v.delivery_id)?.subject.kind;
    return (kind ?? "git_head") === "git_head" && !reviewed.has(v.subject);
  });
}

/**
 * C-1019: whether an independent review conclusion still holds. A reviewed
 * target stays bound to its delivery ID and full SHA (same-SHA redeliveries of
 * the target are rebound only by reuseIndependentReviewCheck). The review did
 * not judge another producer's delivery, only the code it adds, so a
 * non-target version is the same while its full SHA is unchanged.
 */
function sameIndependentReviewVersions(
  card: Pick<Card, "id">,
  workItems: readonly WorkItem[],
  deliveries: readonly Delivery[],
  checked: readonly PreMergeCheckedVersion[] | undefined,
  current: readonly PreMergeCheckedVersion[],
): boolean {
  const targets = independentReviewTargets(card, workItems);
  if (!targets.size || checked === undefined)
    return samePreMergeCheckVersions(
      checked,
      current,
      INDEPENDENT_REVIEW_CHECK_LABEL,
    );
  const a = independentReviewVersions(card, workItems, deliveries, checked);
  const b = independentReviewVersions(card, workItems, deliveries, current);
  return (
    a.length === b.length &&
    a.every(
      (v, i) =>
        v.work_item_id === b[i]?.work_item_id &&
        v.subject === b[i]?.subject &&
        (!targets.has(v.work_item_id) || v.delivery_id === b[i]?.delivery_id),
    )
  );
}

export interface EffectivePreMergeCheck extends PreMergeCheck {
  /** A passed/failed conclusion reached on an older version; reads as pending. */
  readonly stale: boolean;
}
/**
 * C-160: a passed/failed conclusion only holds for the version it was reached
 * on. Independent reviews also bind to the delivery ID, like isReviewStale;
 * reuse explicitly rebinds the projection while preserving its source Review.
 * C-1051: a review issue conclusion on other deliveries no longer applies.
 */
export function effectivePreMergeChecks(
  card: Pick<Card, "id" | "pre_merge_checks">,
  workItems: readonly WorkItem[],
  deliveries: readonly Delivery[],
  /** Q-336 (a): pass `screenshotCheckEnforced(state)` from the caller. */
  screenshotEnforced = false,
): readonly EffectivePreMergeCheck[] {
  const current = currentPreMergeVersions(card, workItems, deliveries);
  return (card.pre_merge_checks ?? []).flatMap((c) => {
    if (c.label === REVIEW_ISSUE_CHECK_LABEL)
      return samePreMergeCheckVersions(c.checked_versions, current, c.label)
        ? [{ ...c, stale: false }]
        : [];
    const same =
      c.label === INDEPENDENT_REVIEW_CHECK_LABEL
        ? sameIndependentReviewVersions(
            card,
            workItems,
            deliveries,
            c.checked_versions,
            current,
          )
        : samePreMergeCheckVersions(
            c.checked_versions,
            current,
            c.label,
            screenshotEnforced,
          );
    return c.status !== "pending" && !same
      ? { ...c, status: "pending", stale: true }
      : { ...c, stale: false };
  });
}
/** The checks still standing between the human and a clean merge. */
export function openPreMergeChecks(
  card: Pick<Card, "id" | "pre_merge_checks">,
  workItems: readonly WorkItem[],
  deliveries: readonly Delivery[],
  screenshotEnforced = false,
): readonly EffectivePreMergeCheck[] {
  return effectivePreMergeChecks(
    card,
    workItems,
    deliveries,
    screenshotEnforced,
  ).filter((c) => c.status !== "passed");
}
