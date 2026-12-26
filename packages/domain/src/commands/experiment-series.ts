import type { Actor, Card } from "../entities.js";
import { isBuiltinExperiment } from "../experiment-series.js";
import type { CardId } from "../ids.js";
import { type CardTemplate, cardTemplate } from "../templates.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";

/**
 * C-1086: an experiment series and its ending. The next version of an
 * experiment names the one it `continues`, which is then superseded by it; a
 * card that `adopts` a finished experiment marks it adopted; the owner may
 * give up a finished experiment. Only the latest version of a series that is
 * neither adopted nor given up waits for the owner (`cardOutcome`).
 */
export interface ExperimentLinkInput {
  readonly continues?: CardId;
  readonly adopts?: CardId;
}

function experiment(d: CommandDraft, card: Card): boolean {
  return isBuiltinExperiment(
    card,
    cardTemplate(card, [
      ...(d.ports?.templates ?? []),
      ...d.list("card_templates"),
    ]),
  );
}

const linked = (card: Card, other: CardId): Card =>
  card.related_cards.includes(other)
    ? card
    : { ...card, related_cards: [...card.related_cards, other] };

function checkContinues(
  d: CommandDraft,
  successor: { readonly id?: CardId; readonly experiment: boolean },
  previousId: CardId,
): Card {
  ensure(
    successor.experiment,
    "validation_failed",
    "只有实验卡能接续上一版实验",
  );
  ensure(previousId !== successor.id, "validation_failed", "实验不能接续自己");
  const previous = d.card(previousId);
  ensure(
    experiment(d, previous),
    "validation_failed",
    `${previous.id} 不是实验卡，不能作为上一版`,
  );
  ensure(
    previous.status === "done" || previous.status === "cancelled",
    "illegal_transition",
    `上一版实验 ${previous.id} 结束后才能接续`,
  );
  ensure(
    !previous.superseded_by || previous.superseded_by === successor.id,
    "illegal_transition",
    `上一版实验 ${previous.id} 已被 ${previous.superseded_by} 取代`,
  );
  ensure(
    !previous.adopted_by,
    "illegal_transition",
    `上一版实验 ${previous.id} 已被 ${previous.adopted_by} 采纳`,
  );
  // An earlier version cannot become a later one: follow what replaced the
  // successor (by `continues` or the owner's supersede) forward.
  const seen = new Set<CardId>();
  const after = successor.id
    ? d.get("cards", successor.id).superseded_by
    : undefined;
  for (let id = after; id && !seen.has(id); ) {
    ensure(id !== previous.id, "validation_failed", "接续关系不能成环");
    seen.add(id);
    id = d.get("cards", id).superseded_by;
  }
  return previous;
}

function checkAdopts(
  d: CommandDraft,
  adopter: { readonly id?: CardId; readonly experiment: boolean },
  experimentId: CardId,
): Card {
  ensure(
    !adopter.experiment,
    "validation_failed",
    "实验卡接续上一版请用 continues；采纳实验请开需求或开发卡",
  );
  const target = d.card(experimentId);
  ensure(
    experiment(d, target),
    "validation_failed",
    `${target.id} 不是实验卡，不能采纳`,
  );
  ensure(
    target.status === "done" && (target.resolution ?? "done") === "done",
    "illegal_transition",
    `只能采纳正常完成的实验；${target.id} 尚未完成或已被取代`,
  );
  ensure(
    !target.adopted_by || target.adopted_by === adopter.id,
    "illegal_transition",
    `实验 ${target.id} 已被 ${target.adopted_by} 采纳`,
  );
  return target;
}

/** Validate a new card's links before any id is allocated. */
export function checkNewCardExperimentLinks(
  d: CommandDraft,
  template: CardTemplate,
  p: ExperimentLinkInput,
): void {
  const isExperiment = isBuiltinExperiment({ template: template.id }, template);
  if (p.continues !== undefined)
    checkContinues(d, { experiment: isExperiment }, p.continues);
  if (p.adopts !== undefined)
    checkAdopts(d, { experiment: isExperiment }, p.adopts);
}

function recordContinues(d: CommandDraft, card: Card, previous: Card): Card {
  const result = linked({ ...card, continues: previous.id }, previous.id);
  d.put("cards", result);
  d.put("cards", {
    ...linked(previous, card.id),
    resolution: "superseded",
    superseded_by: card.id,
  });
  d.emit(
    "card_superseded",
    previous.id,
    { card_id: previous.id, superseded_by: card.id, continued: true },
    {
      type: "status_change",
      body: `已被 ${card.id} 取代`,
      refs: [{ kind: "card", id: card.id }],
    },
  );
  d.emit(
    "experiment_continued",
    card.id,
    { card_id: card.id, continues: previous.id },
    {
      type: "status_change",
      body: `接续上一版实验 ${previous.id}`,
      refs: [{ kind: "card", id: previous.id }],
    },
  );
  return result;
}

function recordAdopts(d: CommandDraft, card: Card, target: Card): Card {
  const result = linked({ ...card, adopts: target.id }, target.id);
  d.put("cards", result);
  d.put("cards", { ...linked(target, card.id), adopted_by: card.id });
  d.emit(
    "experiment_adopted",
    target.id,
    { card_id: target.id, adopted_by: card.id },
    {
      type: "status_change",
      body: `已被 ${card.id} 采纳`,
      refs: [{ kind: "card", id: card.id }],
    },
  );
  return result;
}

/** After `create_card` stored the card: mark the linked experiments. */
export function recordNewCardExperimentLinks(
  d: CommandDraft,
  card: Card,
  p: ExperimentLinkInput,
): Card {
  let result = card;
  if (p.continues !== undefined)
    result = recordContinues(d, result, d.card(p.continues));
  if (p.adopts !== undefined)
    result = recordAdopts(d, result, d.card(p.adopts));
  return result;
}

/** `update_card`: link an existing card; a link once set does not move. */
export function applyExperimentLink(
  d: CommandDraft,
  card: Card,
  p: ExperimentLinkInput,
): Card {
  const self = { id: card.id, experiment: experiment(d, card) };
  if (p.continues !== undefined) {
    ensure(
      !card.continues || card.continues === p.continues,
      "illegal_transition",
      `本卡已接续 ${card.continues}`,
    );
    const previous = checkContinues(d, self, p.continues);
    if (card.continues !== previous.id)
      card = recordContinues(d, card, previous);
  }
  if (p.adopts !== undefined) {
    ensure(
      !card.adopts || card.adopts === p.adopts,
      "illegal_transition",
      `本卡已采纳 ${card.adopts}`,
    );
    const target = checkAdopts(d, self, p.adopts);
    if (card.adopts !== target.id) card = recordAdopts(d, card, target);
  }
  return card;
}

/**
 * C-1086: the owner gives up a finished experiment, or takes that back. An
 * adopted or replaced experiment is already decided.
 */
export function setExperimentAbandoned(
  state: CommandState,
  actor: Actor,
  p: { readonly card_id: CardId; readonly abandoned: boolean },
  ports?: CommandPorts,
) {
  return command(state, actor, "set_experiment_abandoned", ports, (d) => {
    ensure(
      typeof p.abandoned === "boolean",
      "validation_failed",
      "abandoned 必须是 true 或 false",
    );
    const card = d.card(p.card_id);
    ensure(experiment(d, card), "validation_failed", "只有实验卡能标为放弃");
    ensure(
      card.status === "done" && (card.resolution ?? "done") === "done",
      "illegal_transition",
      "只有正常完成、未被取代的实验能标为放弃",
    );
    ensure(
      !card.adopted_by,
      "illegal_transition",
      `实验已被 ${card.adopted_by} 采纳`,
    );
    if (!!card.abandoned === p.abandoned) return card;
    const { abandoned: _old, ...rest } = card;
    const result: Card = p.abandoned
      ? { ...rest, abandoned: { by: d.author, at: d.now } }
      : rest;
    d.put("cards", result);
    d.emit(
      p.abandoned ? "experiment_abandoned" : "experiment_restored",
      card.id,
      { card_id: card.id },
      {
        type: "status_change",
        body: p.abandoned ? "实验已放弃" : "撤销放弃，实验重新待决定",
      },
    );
    return result;
  });
}
