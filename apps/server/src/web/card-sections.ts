import { attachmentReferenceIdsIn } from "@cardigan/domain";
import { HttpRejection } from "./http.js";
import type { readPagedCard } from "./timeline-state.js";

type Detail = NonNullable<ReturnType<typeof readPagedCard>>;

/** C-1007: decisions someone can still act on; the overview keeps them whole. */
const ACTIONABLE_DECISION = new Set(["open", "provisional", "snoozed"]);

/** The unqualified route remains the original full DTO. Section responses do
 * not overload a missing collection with the meaning 'this card has none'. */
export function cardSectionPayload(
  detail: Detail,
  section: string | null,
  options: {
    /**
     * C-1007: `section=timeline&entries=…`; the detail's timeline holds those
     * entries and the answer is only what they show.
     */
    readonly timelineEntries?: boolean;
  } = {},
) {
  const {
    work_items,
    deliveries,
    reviews,
    review_matrix,
    attachments,
    ...head
  } = detail;
  switch (section) {
    case null:
      return detail;
    case "overview": {
      // C-1007: a long card's decision history was most of its overview
      // (452 KB of C-298's 531 KB). The overview keeps the decisions one can
      // act on and those it shows itself; the rest are summarised in
      // `relations.decisions` and come with the timeline entries naming them.
      const shown = new Set([
        ...head.recent_conclusions.flatMap((e) =>
          e.decision_id ? [e.decision_id] : [],
        ),
        ...head.card.waiting_on.flatMap((w) =>
          w.kind === "decision" ? [w.ref] : [],
        ),
      ]);
      return {
        ...head,
        decisions: head.decisions.filter(
          (q) => ACTIONABLE_DECISION.has(q.status) || shown.has(q.id),
        ),
        overview: {
          work_count: work_items.length,
          completed_work_count: work_items.filter((w) =>
            ["accepted", "passed"].includes(w.status),
          ).length,
          verifiers: work_items
            .filter((w) => w.kind === "verify")
            .map(({ id, title, role_id, completion_criteria }) => ({
              id,
              title,
              role_id,
              completion_criteria,
              verdict:
                review_matrix.findLast((row) => row.work_item_id === id)
                  ?.verdict ?? null,
            })),
          attachment_count: attachments.length,
          completion_id: deliveries.findLast(
            (d) => d.kind === "card_completion" && d.status === "accepted",
          )?.id,
          waiting_delivery: work_items
            .filter(
              (w) => w.verification_activity?.status === "waiting_delivery",
            )
            .map((w) => w.id),
          conclusion_reviews: head.recent_conclusions.flatMap((e) => {
            const r = reviews.find((r) => r.id === e.review_id);
            if (!r) return [];
            const d = deliveries.find((d) => d.id === r.delivery_id);
            return [
              {
                id: r.id,
                verdict: r.verdict,
                delivery_id: r.delivery_id,
                work_title: work_items.find((w) => w.id === r.work_item_id)
                  ?.title,
                delivery_kind: d?.kind,
                delivery_status: d?.status,
              },
            ];
          }),
        },
      };
    }
    case "work":
      return {
        work_items,
        work_delivery_links: deliveries.map(({ id, work_item_id, status }) => ({
          id,
          work_item_id,
          status,
        })),
      };
    case "records":
      return { deliveries, reviews, review_matrix };
    case "attachments":
      return { attachments };
    case "timeline":
      if (options.timelineEntries)
        return timelineLookups(detail.timeline, {
          work_items,
          deliveries,
          reviews,
          decisions: head.decisions,
          attachments,
        });
      // Clients before C-1007 fetch every lookup once, independently of the
      // paging cursor, and read the decisions from the overview they replace.
      return {
        work_items,
        deliveries,
        reviews,
        attachments,
        decisions: head.decisions,
      };
    default:
      throw new HttpRejection(400, "validation_failed", "未知卡片区块");
  }
}

type Lookups = Pick<
  Detail,
  "work_items" | "deliveries" | "reviews" | "decisions" | "attachments"
>;

/**
 * C-1007: what the given timeline entries render (structured deliveries,
 * reviews and decisions with their work items, the files attached to them and
 * the card's own attachments their bodies name), out of the card's lookups.
 * C-298's whole set was 7 MB for a panel that shows 20 entries.
 */
export function timelineLookups(
  entries: Detail["timeline"],
  all: Lookups,
): Lookups & { readonly lookup_entries: readonly string[] } {
  const entryIds = new Set<string>(entries.map((e) => e.id));
  const deliveryIds = new Set<string>();
  const reviewIds = new Set<string>();
  const decisionIds = new Set<string>();
  const workIds = new Set<string>();
  // A delivery's files show beside its own entry, not beside its reviews.
  const deliveryEntries = new Set<string>(
    entries.flatMap((e) =>
      e.type === "delivery" && e.delivery_id ? [e.delivery_id] : [],
    ),
  );
  const attachmentIds = new Set(
    // Each body on its own (V-3068), every version of an edited comment.
    attachmentReferenceIdsIn(
      entries.flatMap((e) => [
        e.body,
        ...(e.revisions ?? []).map((r) => r.body),
      ]),
    ),
  );
  for (const e of entries) {
    if (e.delivery_id) deliveryIds.add(e.delivery_id);
    if (e.review_id) reviewIds.add(e.review_id);
    if (e.decision_id) decisionIds.add(e.decision_id);
    if (e.work_item_id) workIds.add(e.work_item_id);
    if (e.attachment_id) attachmentIds.add(e.attachment_id);
    for (const id of e.attachment_ids ?? []) attachmentIds.add(id);
  }
  const reviews = all.reviews.filter((r) => reviewIds.has(r.id));
  for (const r of reviews) {
    deliveryIds.add(r.delivery_id);
    workIds.add(r.work_item_id);
  }
  const deliveries = all.deliveries.filter((d) => deliveryIds.has(d.id));
  for (const d of deliveries) workIds.add(d.work_item_id);
  return {
    lookup_entries: [...entryIds],
    work_items: all.work_items.filter((w) => workIds.has(w.id)),
    deliveries,
    reviews,
    decisions: all.decisions.filter((q) => decisionIds.has(q.id)),
    attachments: all.attachments.filter(
      (a) =>
        attachmentIds.has(a.id) ||
        (a.attach_to.kind === "timeline_entry" &&
          entryIds.has(a.attach_to.id)) ||
        (a.attach_to.kind === "delivery" &&
          deliveryEntries.has(a.attach_to.id)),
    ),
  };
}
