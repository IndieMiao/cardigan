import type {
  Card,
  DesignFollowup,
  DesignOutcome,
  WorkItem,
} from "./entities.js";
import type { CardTemplate } from "./templates.js";

/**
 * C-954 (SEN-C-533): design cards must say where their result goes before
 * they close, and the scheme the owner picks in the completion review is the
 * card's conclusion. A free-text "其他" is no conclusion.
 */

/** Roles whose `artifact` cards count as design cards. */
export const DESIGN_PRODUCER_ROLES: readonly string[] = [
  "ui_ux_designer",
  "designer",
];

/** Option keys the system adds to a design completion review. */
export const DESIGN_KEEP_CURRENT_OPTION = "keep_current";
export const DESIGN_REJECT_OPTION = "reject";
export const DESIGN_RESERVED_OPTION_KEYS: readonly string[] = [
  DESIGN_KEEP_CURRENT_OPTION,
  DESIGN_REJECT_OPTION,
  "approve",
  "_other",
];

export const DESIGN_FOLLOWUP_KINDS = [
  "implementation_card",
  "memory",
  "doc",
  "none",
] as const satisfies readonly DesignFollowup["kind"][];

export const DESIGN_FOLLOWUP_LABELS: Readonly<
  Record<DesignFollowup["kind"], string>
> = {
  implementation_card: "实现卡",
  memory: "项目记忆",
  doc: "设计文档",
  none: "不做",
};

/** The `design` template, or an `artifact` card produced by a design role. */
export function isDesignCard(
  template: Pick<CardTemplate, "id" | "primary_work_item_key">,
  items: readonly Pick<WorkItem, "template_key" | "role_id" | "status">[],
): boolean {
  if (template.id === "design") return true;
  if (template.id !== "artifact") return false;
  return items.some(
    (w) =>
      w.template_key === template.primary_work_item_key &&
      w.status !== "cancelled" &&
      DESIGN_PRODUCER_ROLES.includes(w.role_id),
  );
}

export const DESIGN_FOLLOWUP_MISSING =
  "设计卡完成前要写明后续去向，至少一项：实现卡编号、项目记忆条目或设计文档、“不做”加理由。本卡还没写，请 PM 用 update_card 的 design_outcome.followups 补上";

/** Why the card cannot complete for lack of follow-ups, or undefined. */
export function designFollowupGap(
  outcome: DesignOutcome | undefined,
): string | undefined {
  return outcome?.followups.length ? undefined : DESIGN_FOLLOWUP_MISSING;
}

export function hasImplementationCard(outcome: DesignOutcome | undefined) {
  return !!outcome?.followups.some((f) => f.kind === "implementation_card");
}

export type DesignFollowupStatus =
  | { readonly status: "decided" }
  | {
      readonly status: "undecided";
      readonly reason: "missing" | "other" | "needs_implementation_card";
    };

/** How a design card's follow-up reads now; boards and detail pages use it. */
export function designFollowupStatus(
  card: Pick<Card, "design_outcome">,
): DesignFollowupStatus {
  const outcome = card.design_outcome;
  if (outcome?.undecided)
    return { status: "undecided", reason: outcome.undecided.reason };
  if (!outcome?.followups.length)
    return { status: "undecided", reason: "missing" };
  return { status: "decided" };
}

/** One line per follow-up, for timelines and prompts. */
export function describeDesignFollowup(f: DesignFollowup): string {
  switch (f.kind) {
    case "implementation_card":
      return `${DESIGN_FOLLOWUP_LABELS[f.kind]} ${f.card_id}`;
    case "none":
      return `${DESIGN_FOLLOWUP_LABELS[f.kind]}：${f.reason}`;
    default:
      return `${DESIGN_FOLLOWUP_LABELS[f.kind]} ${f.ref}`;
  }
}
