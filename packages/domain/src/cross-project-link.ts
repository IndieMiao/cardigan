import { deriveCardStatus } from "./derived.js";
import type {
  Card,
  CrossProjectLink,
  Delivery,
  Event,
  WorkItem,
} from "./entities.js";
import { eventsOfType } from "./event-index.js";
import type { CardId, ProjectId } from "./ids.js";
import type { CardStatus } from "./states.js";

/**
 * C-1107: a card's links to cards of other projects in its project group
 * (`Card.cross_project_links`, the `CrossProjectLink` entity): a link gates
 * nothing, is not a dependency and never enters the critical path. The
 * system writes a notice on the linking card when the other card merges,
 * blocks, closes or is superseded; the PM decides what to do. A link
 * outlives its project leaving the group, but no notice is written while the
 * two projects are not in the same group.
 */
export type { CrossProjectLink } from "./entities.js";

/** Links one card may hold. */
export const CROSS_PROJECT_LINK_LIMIT = 20;

/** Added or removed links (PM, `update_card`). */
export const CROSS_PROJECT_LINKS_UPDATED = "cross_project_links_updated";
/** The other card changed since the last notice (system). */
export const CROSS_PROJECT_LINK_CHANGED = "cross_project_link_changed";

/** `FNKA-C-5`: the full number of the linked card. */
export const crossProjectLinkNumber = (
  link: Pick<CrossProjectLink, "project_code" | "card_id">,
) => `${link.project_code}-${link.card_id}`;

export const crossProjectLinkKey = (
  link: Pick<CrossProjectLink, "project_id" | "card_id">,
) => `${link.project_id}:${link.card_id}`;

export type CrossProjectClosed = "done" | "cancelled" | "superseded";

/** What a link watches on the other card. */
export interface CrossProjectObservation {
  readonly merged: boolean;
  readonly blocked: boolean;
  readonly closed: CrossProjectClosed | null;
}

export const NO_CROSS_PROJECT_OBSERVATION: CrossProjectObservation = {
  merged: false,
  blocked: false,
  closed: null,
};

/** The rows of the other card a link reads; the host loads them. */
export interface CrossProjectCardFacts {
  readonly card: Card;
  readonly work_items: readonly Pick<
    WorkItem,
    "kind" | "status" | "required"
  >[];
  /** The newest completion request of the card, if any. */
  readonly completion?: Pick<Delivery, "kind" | "status">;
  /** A trusted (system, same project) `card_merged` exists for the card. */
  readonly merged: boolean;
}

/** Trusted merge record: system actor of the card's own project. */
export function crossProjectCardMerged(
  events: readonly Event[],
  card: Pick<Card, "id" | "project_id">,
): boolean {
  return eventsOfType(events, "card_merged").some(
    (e) =>
      e.card_id === card.id &&
      e.actor.kind === "system" &&
      e.actor.project_id === card.project_id,
  );
}

function closedAs(card: Card): CrossProjectClosed | null {
  if (card.status !== "done" && card.status !== "cancelled") return null;
  if (card.resolution === "superseded" || card.superseded_by)
    return "superseded";
  if (
    card.status === "done" &&
    (card.resolution === undefined || card.resolution === "done")
  )
    return "done";
  return "cancelled";
}

/**
 * Where the other card stands: merged, blocked (paused, or a work item
 * blocked) and how it closed. Blocking is not read on a closed card.
 */
export function observeCrossProjectCard(
  facts: CrossProjectCardFacts,
): CrossProjectObservation {
  const closed = closedAs(facts.card);
  return {
    merged: facts.merged,
    blocked:
      closed === null &&
      (facts.card.hold !== undefined ||
        facts.work_items.some((w) => w.status === "blocked")),
    closed,
  };
}

/** The status the other card shows on its own board. */
export const crossProjectCardStatus = (
  facts: CrossProjectCardFacts,
): CardStatus =>
  deriveCardStatus(facts.card.status, facts.work_items, facts.completion);

export type CrossProjectChange =
  | "merged"
  | "blocked"
  | "unblocked"
  | CrossProjectClosed
  | "reopened";

export const CROSS_PROJECT_CHANGE_LABELS: Readonly<
  Record<CrossProjectChange, string>
> = {
  merged: "已合并",
  blocked: "阻塞",
  unblocked: "阻塞已解除",
  done: "已完成",
  cancelled: "已取消",
  superseded: "已被取代",
  reopened: "已重新打开",
};

/** What changed between two observations, in a fixed order. */
export function crossProjectChanges(
  before: CrossProjectObservation,
  after: CrossProjectObservation,
): CrossProjectChange[] {
  const changes: CrossProjectChange[] = [];
  if (!before.merged && after.merged) changes.push("merged");
  if (!before.blocked && after.blocked) changes.push("blocked");
  if (before.blocked && !after.blocked && after.closed === null)
    changes.push("unblocked");
  if (after.closed !== null && after.closed !== before.closed)
    changes.push(after.closed);
  if (before.closed !== null && after.closed === null) changes.push("reopened");
  return changes;
}

const isObservation = (value: unknown): value is CrossProjectObservation => {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.merged === "boolean" &&
    typeof v.blocked === "boolean" &&
    (v.closed === null ||
      v.closed === "done" ||
      v.closed === "cancelled" ||
      v.closed === "superseded")
  );
};

interface LinkPayloadTarget {
  readonly project_id?: unknown;
  readonly card_id?: unknown;
  readonly observed?: unknown;
}

/**
 * The last observation recorded for this card's link: the one taken when it
 * was linked, or the one of the latest notice. That record is the ledger, so
 * a replayed pass never writes the same change twice.
 */
export function lastCrossProjectObservation(
  events: readonly Event[],
  card: Pick<Card, "id" | "project_id">,
  link: Pick<CrossProjectLink, "project_id" | "card_id">,
): CrossProjectObservation | undefined {
  const same = (t: LinkPayloadTarget | null | undefined) =>
    t?.project_id === link.project_id && t?.card_id === link.card_id;
  let latest: { seq: number; observed: CrossProjectObservation } | undefined;
  for (const type of [CROSS_PROJECT_LINKS_UPDATED, CROSS_PROJECT_LINK_CHANGED])
    for (const e of eventsOfType(events, type)) {
      if (e.card_id !== card.id || e.actor.project_id !== card.project_id)
        continue;
      const p = e.payload as {
        added?: readonly LinkPayloadTarget[];
        target?: LinkPayloadTarget;
        observed?: unknown;
      } | null;
      const observed =
        type === CROSS_PROJECT_LINK_CHANGED
          ? e.actor.kind === "system" && same(p?.target)
            ? p?.observed
            : undefined
          : p?.added?.find(same)?.observed;
      if (isObservation(observed) && (!latest || e.seq > latest.seq))
        latest = { seq: e.seq, observed };
    }
  return latest?.observed;
}

/** One line per change, as written on the linking card and sent to PM Ops. */
export function crossProjectNotice(
  card: Pick<Card, "id">,
  link: Pick<CrossProjectLink, "project_code" | "card_id">,
  changes: readonly CrossProjectChange[],
): string {
  return `跨项目关联 ${crossProjectLinkNumber(link)} ${changes
    .map((c) => CROSS_PROJECT_CHANGE_LABELS[c])
    .join("、")}（${card.id} 关联的卡；不影响本卡调度）。`;
}

/**
 * C-1107: what the host tells a command about the project group. `peers`
 * are the other projects in this project's group (empty when it is in
 * none); `card` reads one of their cards. Supplied by the host, never MCP
 * parameters.
 */
export interface CrossProjectLinkPort {
  readonly peers: readonly {
    readonly id: ProjectId;
    readonly code: string;
  }[];
  card(project: ProjectId, card: CardId): CrossProjectCardFacts | undefined;
}
