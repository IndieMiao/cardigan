export type { CrossProjectLinkPort } from "../cross-project-link.js";

import {
  CROSS_PROJECT_LINK_CHANGED,
  CROSS_PROJECT_LINK_LIMIT,
  CROSS_PROJECT_LINKS_UPDATED,
  type CrossProjectCardFacts,
  type CrossProjectChange,
  type CrossProjectLink,
  type CrossProjectLinkPort,
  type CrossProjectObservation,
  crossProjectChanges,
  crossProjectLinkKey,
  crossProjectLinkNumber,
  crossProjectNotice,
  lastCrossProjectObservation,
  NO_CROSS_PROJECT_OBSERVATION,
  observeCrossProjectCard,
} from "../cross-project-link.js";
import type { Actor, Card } from "../entities.js";
import { isAdminActor } from "../human-identity.js";
import type { CardId } from "../ids.js";
import { localInputKind, splitQualifiedInput } from "../project-code.js";
import { holdsGroupReadTools } from "../project-group.js";
import {
  type CommandDraft,
  type CommandPorts,
  type CommandState,
  command,
  ensure,
} from "./core.js";

/** `update_card({card_id, cross_project_links: {add, remove}})`; full numbers. */
export interface CrossProjectLinksInput {
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
}

const NOT_IN_GROUP = (value: string) =>
  `只能关联同组其它项目的卡：${value} 不是本项目组里其它项目的完整卡号`;

const linkTarget = (link: CrossProjectLink) => ({
  project_id: link.project_id,
  project_code: link.project_code,
  card_id: link.card_id,
});

/**
 * Add or remove a card's cross-project links. Only the standing PM Office or
 * PM Ops (the roles that read same-group cards) or the owner registers them,
 * and only cards of the other projects in this project's group; anything else
 * is refused before any other project is looked at. Removing needs no group:
 * a link kept after its project left the group can still be removed.
 */
export function applyCrossProjectLinks(
  d: CommandDraft,
  card: Card,
  input: CrossProjectLinksInput,
  port: CrossProjectLinkPort | undefined,
): Card {
  ensure(
    isAdminActor(d.actor) || holdsGroupReadTools(d.assignment),
    "forbidden_tool",
    "只有常驻 PM Office、PM Ops 或所有者能登记跨项目关联",
  );
  ensure(
    input !== null &&
      typeof input === "object" &&
      Object.keys(input).every((k) => k === "add" || k === "remove"),
    "validation_failed",
    "跨项目关联只接受 add 和 remove",
  );
  const add = [...new Set(input.add ?? [])];
  const remove = [...new Set(input.remove ?? [])];
  ensure(
    add.length + remove.length > 0,
    "validation_failed",
    "跨项目关联请填写 add 或 remove",
  );
  ensure(
    !add.some((value) => remove.includes(value)),
    "validation_failed",
    "同一张卡不能同时新增和移除关联",
  );
  const current = card.cross_project_links ?? [];
  const removed = current.filter((link) =>
    remove.includes(crossProjectLinkNumber(link)),
  );
  const unknown = remove.filter(
    (value) => !current.some((link) => crossProjectLinkNumber(link) === value),
  );
  ensure(
    unknown.length === 0,
    "validation_failed",
    `本卡没有关联 ${unknown.join("、")}`,
  );
  const added: (CrossProjectLink & { observed: CrossProjectObservation })[] =
    [];
  for (const value of add) {
    const split = splitQualifiedInput(value);
    ensure(
      split !== undefined && localInputKind(split.id) === "card",
      "validation_failed",
      `跨项目关联要写同组项目的完整卡号，例如 FNKA-C-5：${value}`,
    );
    const peer = port?.peers.find((p) => p.code === split.code);
    ensure(
      peer !== undefined && peer.id !== d.state.project_id,
      "validation_failed",
      NOT_IN_GROUP(value),
    );
    const id = split.id as CardId;
    if (current.some((l) => l.project_id === peer.id && l.card_id === id))
      continue;
    const facts = port?.card(peer.id, id);
    ensure(
      facts !== undefined &&
        facts.card.project_id === peer.id &&
        facts.card.id === id,
      "validation_failed",
      `${value} 不存在`,
    );
    added.push({
      project_id: peer.id,
      project_code: peer.code,
      card_id: id,
      linked_by: d.author,
      linked_at: d.now,
      observed: observeCrossProjectCard(facts),
    });
  }
  if (!added.length && !removed.length) return card;
  const next: CrossProjectLink[] = [
    ...current.filter((link) => !removed.includes(link)),
    ...added.map(({ observed: _observed, ...link }) => link),
  ];
  ensure(
    next.length <= CROSS_PROJECT_LINK_LIMIT,
    "validation_failed",
    `一张卡最多关联 ${CROSS_PROJECT_LINK_LIMIT} 张其它项目的卡`,
  );
  const { cross_project_links: _previous, ...rest } = card;
  const result: Card = {
    ...rest,
    ...(next.length ? { cross_project_links: next } : {}),
  };
  d.put("cards", result);
  const parts = [
    added.length
      ? `新增 ${added.map((l) => crossProjectLinkNumber(l)).join("、")}`
      : "",
    removed.length
      ? `移除 ${removed.map((l) => crossProjectLinkNumber(l)).join("、")}`
      : "",
  ].filter(Boolean);
  const notice = `跨项目关联：${parts.join("；")}。只通知，不挡调度。`;
  d.emit(
    CROSS_PROJECT_LINKS_UPDATED,
    card.id,
    {
      card_id: card.id,
      added: added.map((link) => ({
        ...linkTarget(link),
        observed: { ...link.observed },
      })),
      removed: removed.map(linkTarget),
      notice,
    },
    { type: "status_change", body: notice },
  );
  return result;
}

/** Whether the other end can be notified, and where it stands; from the host. */
export interface CrossProjectTarget {
  /** Both projects are in the same group now. */
  readonly same_group: boolean;
  /** Undefined when the card (or its project) no longer exists. */
  readonly observed?: CrossProjectObservation;
}
/** Keyed by `crossProjectLinkKey`. */
export type CrossProjectTargets = ReadonlyMap<string, CrossProjectTarget>;

const closed = (card: Card) =>
  card.status === "done" || card.status === "cancelled";

/** The links the notice pass looks at: those of this project's open cards. */
export function watchedCrossProjectLinks(
  state: Pick<CommandState, "cards" | "project_id">,
): { readonly card: Card; readonly link: CrossProjectLink }[] {
  return state.cards.flatMap((card) =>
    card.project_id === state.project_id &&
    !closed(card) &&
    card.cross_project_links?.length
      ? card.cross_project_links.map((link) => ({ card, link }))
      : [],
  );
}

interface CrossProjectNoticeDue {
  readonly card: Card;
  readonly link: CrossProjectLink;
  readonly previous: CrossProjectObservation;
  readonly observed: CrossProjectObservation;
  readonly changes: readonly CrossProjectChange[];
}

/**
 * Links whose other card changed since their last record. A link whose
 * projects are no longer in one group, or whose card is gone, is skipped
 * and keeps its last record.
 */
export function crossProjectNoticesDue(
  state: CommandState,
  targets: CrossProjectTargets,
): CrossProjectNoticeDue[] {
  return watchedCrossProjectLinks(state).flatMap(({ card, link }) => {
    const target = targets.get(crossProjectLinkKey(link));
    if (!target?.same_group || !target.observed) return [];
    const previous =
      lastCrossProjectObservation(state.events, card, link) ??
      NO_CROSS_PROJECT_OBSERVATION;
    const changes = crossProjectChanges(previous, target.observed);
    return changes.length
      ? [{ card, link, previous, observed: target.observed, changes }]
      : [];
  });
}

export const crossProjectNoticesPending = (
  state: CommandState,
  targets: CrossProjectTargets,
) => crossProjectNoticesDue(state, targets).length > 0;

/**
 * C-1107 system pass: one notice per changed link on the linking card, sent
 * to PM Ops like a settled card watch. Changes no card, work item or Run.
 */
export function settleCrossProjectLinks(
  state: CommandState,
  actor: Actor,
  targets: CrossProjectTargets,
  ports: CommandPorts,
) {
  return command(state, actor, "settle_cross_project_links", ports, (d) => {
    const noticed: string[] = [];
    for (const due of crossProjectNoticesDue(d.state, targets)) {
      const notice = crossProjectNotice(due.card, due.link, due.changes);
      const number = crossProjectLinkNumber(due.link);
      d.emit(
        CROSS_PROJECT_LINK_CHANGED,
        due.card.id,
        {
          card_id: due.card.id,
          target: linkTarget(due.link),
          changes: [...due.changes],
          previous: { ...due.previous },
          observed: { ...due.observed },
          recipient: { kind: "pm_ops" },
          notice,
        },
        { type: "system", author: "system", body: notice },
      );
      noticed.push(`${due.card.id}→${number}`);
    }
    return { noticed };
  });
}
