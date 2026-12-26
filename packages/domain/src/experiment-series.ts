import type { Card, CardOutcome, Event } from "./entities.js";
import { eventsOfType } from "./event-index.js";
import type { CardId } from "./ids.js";
import { type CardTemplate, isExperimentCard } from "./templates.js";

/**
 * C-1086: a builtin experiment card (C-946). A project template that reuses
 * the id is not one, as the board's “实验” tag (C-947) reads it.
 */
export function isBuiltinExperiment(
  card: Pick<Card, "template">,
  template: Pick<CardTemplate, "builtin"> | undefined,
): boolean {
  return isExperimentCard(card) && template?.builtin === true;
}

/**
 * C-1086: cards with a trusted merge record (system actor, same project), one
 * pass per immutable event snapshot.
 */
const mergedCards = new WeakMap<
  readonly Event[],
  ReadonlyMap<string, ReadonlySet<CardId>>
>();
export function cardMerged(
  events: readonly Event[],
  card: Pick<Card, "id" | "project_id">,
): boolean {
  let byProject = mergedCards.get(events);
  if (!byProject) {
    const built = new Map<string, Set<CardId>>();
    for (const e of eventsOfType(events, "card_merged")) {
      if (!e.card_id || e.actor.kind !== "system") continue;
      const ids = built.get(e.actor.project_id);
      if (ids) ids.add(e.card_id);
      else built.set(e.actor.project_id, new Set([e.card_id]));
    }
    byProject = built;
    mergedCards.set(events, built);
  }
  return byProject.get(card.project_id)?.has(card.id) ?? false;
}

/**
 * C-1086: how a done card ended. A builtin experiment is adopted, replaced by
 * the later version that continues it, given up, or still waits for the
 * owner; only the latest version of a series is undecided. Other cards show
 * their merge record. An experiment closed as 不再做 (C-1088's “放弃”
 * answer) is given up too; closed as 重复 is not an outcome.
 */
export function cardOutcome(
  card: Pick<
    Card,
    "status" | "resolution" | "superseded_by" | "adoption" | "abandoned"
  >,
  facts: { readonly experiment: boolean; readonly merged: boolean },
): CardOutcome | undefined {
  if (card.status !== "done") return undefined;
  if (!facts.experiment) return facts.merged ? { kind: "merged" } : undefined;
  if (card.adoption)
    return { kind: "experiment_adopted", card_id: card.adoption.card_id };
  if (card.resolution === "superseded" && card.superseded_by)
    return { kind: "experiment_superseded", card_id: card.superseded_by };
  if (card.resolution === "wontdo") return { kind: "experiment_abandoned" };
  if ((card.resolution ?? "done") !== "done") return undefined;
  return card.abandoned
    ? { kind: "experiment_abandoned" }
    : { kind: "experiment_pending" };
}
