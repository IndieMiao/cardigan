import type { Card, ReadyCondition, WorkItem } from "../entities.js";
import type { CardId } from "../ids.js";
import { cardTemplate } from "../templates.js";
import type { CommandDraft } from "./core.js";

/**
 * C-965: whether the card ever merges. A no-merge template (test, experiment,
 * release) or a card without a repository only ends, so a follow-up deferred
 * to its merge would wait out all the work it is needed for. An unknown
 * template keeps the merge default.
 */
export function cardMerges(
  d: CommandDraft,
  card: Pick<Card, "template" | "template_version" | "repo" | "base_branch">,
): boolean {
  if (!card.repo || !card.base_branch) return false;
  const template = cardTemplate(card, [
    ...(d.ports?.templates ?? []),
    ...d.list("card_templates"),
  ]);
  return template?.merge !== "none";
}

/**
 * C-965: the default condition for a non-blocking follow-up of `card_id`:
 * shown after the card merges, or now when the card never merges.
 */
export function postMergeReadyWhen(
  d: CommandDraft,
  card_id: CardId,
): Extract<ReadyCondition, { kind: "card_merged" }> | undefined {
  return cardMerges(d, d.card(card_id))
    ? { kind: "card_merged", card_id }
    : undefined;
}

/**
 * C-965: a producer already in progress asks for something it needs now
 * (e.g. a signing item waiting for the operator to approve its candidate),
 * not a post-merge follow-up. Checked when the action is requested; a hold
 * later lifted into a follow-up keeps the merge default.
 */
export function producerUnderway(
  items: readonly Pick<WorkItem, "kind" | "status">[],
): boolean {
  return items.some((w) => w.kind === "produce" && w.status === "in_progress");
}
