import type { WorkItem } from "../entities.js";
import type { CardTemplate } from "../templates.js";

/** Template key of the independent review the system adds to a high-risk producer (C-790). */
export const SYSTEM_INDEPENDENT_REVIEW_KEY = "independent_review";

/**
 * C-996: a required independent review the system added outside the card's
 * fixed template (auto risk tags, fast-patch upgrade). Its template key keeps
 * it required, so replacement — never cancellation — retires it.
 */
export function isSystemIndependentReview(
  template: CardTemplate,
  item: WorkItem,
): boolean {
  return (
    item.kind === "verify" &&
    item.template_key === SYSTEM_INDEPENDENT_REVIEW_KEY &&
    item.role_id === "independent_reviewer" &&
    item.target_work_item_id !== undefined &&
    !template.work_items.some((w) => w.key === item.template_key)
  );
}
