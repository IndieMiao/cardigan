import {
  type Card,
  type CardId,
  type CardStatus,
  type CrossProjectLink,
  crossProjectCardStatus,
  crossProjectLinkNumber,
  observeCrossProjectCard,
  type ProjectId,
} from "@cardigan/domain";
import type { CrossProjectBacklink, Store } from "@cardigan/store";

/**
 * C-1107: one end of a cross-project link as the Workbench shows it. A
 * project the viewer has no grant for reads as the full number and
 * `access: "forbidden"` only: no title, status, project or group fact, and
 * its rows are never read. `missing`: the viewer may see the project, but
 * the card (or project) is gone.
 */
export type CrossProjectLinkWebView =
  | { readonly id: string; readonly access: "forbidden" }
  | {
      readonly id: string;
      readonly access: "missing";
      readonly same_group: boolean;
    }
  | {
      readonly id: string;
      readonly access: "granted";
      readonly same_group: boolean;
      readonly project_id: ProjectId;
      readonly local_id: CardId;
      readonly title: string;
      readonly status: CardStatus;
      readonly merged: boolean;
      /** C-1110: paused, or a work item blocked (never on a closed card). */
      readonly blocked: boolean;
    };

export interface CrossProjectLinksWeb {
  /** This card's links to cards of other projects. */
  readonly links: readonly CrossProjectLinkWebView[];
  /** Cards of other projects that link to this card. */
  readonly linked_by: readonly CrossProjectLinkWebView[];
}

export type CrossProjectLinkResolver = (
  card: Pick<Card, "id" | "project_id" | "cross_project_links">,
) => CrossProjectLinksWeb;

/**
 * One viewer's view of other projects' cards, each read at most once.
 * `visible` is the viewer's granted projects (undefined: every project, the
 * administrator), the same rule as full numbers in bodies (C-988).
 */
function linkEndViews(
  store: Store,
  own: ProjectId,
  visible: ReadonlySet<string> | undefined,
) {
  const group = store.projectGroupOf(own)?.projects ?? [];
  const sameGroup = (other: ProjectId) =>
    other !== own && group.includes(own) && group.includes(other);
  const seen = new Map<string, CrossProjectLinkWebView>();
  return (
    project: ProjectId,
    local: CardId,
    id: string,
  ): CrossProjectLinkWebView => {
    if (visible !== undefined && !visible.has(project))
      return { id, access: "forbidden" };
    const key = `${project}:${local}`;
    const known = seen.get(key);
    if (known) return { ...known, id };
    const facts = store.getProject(project)
      ? store.crossProjectCard(project, local)
      : undefined;
    const same_group = sameGroup(project);
    const view: CrossProjectLinkWebView = facts
      ? {
          id,
          access: "granted",
          same_group,
          project_id: project,
          local_id: local,
          title: facts.card.title,
          status: crossProjectCardStatus(facts),
          merged: facts.merged,
          blocked: observeCrossProjectCard(facts).blocked,
        }
      : { id, access: "missing", same_group };
    seen.set(key, view);
    return view;
  };
}

const backlinkNumber = (b: CrossProjectBacklink) =>
  `${b.project_code ?? b.project_id}-${b.card_id}`;

/** Both ends of a card's cross-project links for one viewer. */
export function crossProjectLinkResolver(
  store: Store,
  visible?: ReadonlySet<string>,
): CrossProjectLinkResolver {
  return (card) => {
    const backlinks = store.crossProjectBacklinks(card.project_id, card.id);
    const links = card.cross_project_links ?? [];
    if (!links.length && !backlinks.length) return { links: [], linked_by: [] };
    const view = linkEndViews(store, card.project_id, visible);
    return {
      links: links.map((link: CrossProjectLink) =>
        view(link.project_id, link.card_id, crossProjectLinkNumber(link)),
      ),
      linked_by: backlinks.map((b) =>
        view(b.project_id, b.card_id, backlinkNumber(b)),
      ),
    };
  };
}

/** C-1110: the other end is blocked or cancelled (only a granted end tells). */
export const crossProjectTrouble = (end: CrossProjectLinkWebView) =>
  end.access === "granted" && (end.blocked || end.status === "cancelled");

/**
 * C-1110: the links of a whole card page for one viewer. Every card of the
 * project with a link or a backlink is known (for the 关联 filter); the other
 * ends are read only for the cards asked about. `column`: the project is in
 * a group or holds a link, so the page shows the 跨项目 column and filter.
 */
export function crossProjectPageLinks(
  store: Store,
  project: ProjectId,
  visible: ReadonlySet<string> | undefined,
) {
  const outgoing = new Map<CardId, CrossProjectLink[]>();
  for (const row of store.database
    .prepare(
      `SELECT c.id AS id, l.value AS link FROM cards c
         JOIN json_each(c.doc, '$.cross_project_links') l
        WHERE c.project_id = ? AND instr(c.doc, '"cross_project_links"') > 0`,
    )
    .all(project)) {
    const id = String(row.id) as CardId;
    const list = outgoing.get(id) ?? [];
    list.push(JSON.parse(String(row.link)) as CrossProjectLink);
    outgoing.set(id, list);
  }
  const incoming = store.crossProjectBacklinksInto(project);
  const view = linkEndViews(store, project, visible);
  const linked = new Set<CardId>([...outgoing.keys(), ...incoming.keys()]);
  const of = (id: CardId): CrossProjectLinksWeb | undefined =>
    linked.has(id)
      ? {
          links: (outgoing.get(id) ?? []).map((link) =>
            view(link.project_id, link.card_id, crossProjectLinkNumber(link)),
          ),
          linked_by: (incoming.get(id) ?? []).map((b) =>
            view(b.project_id, b.card_id, backlinkNumber(b)),
          ),
        }
      : undefined;
  return {
    column: linked.size > 0 || store.projectGroupOf(project) !== undefined,
    linked,
    of,
    /** Cards with a blocked or cancelled other end the viewer may see. */
    troubled: () =>
      new Set(
        [...linked].filter((id) => {
          const ends = of(id);
          return (
            !!ends &&
            [...ends.links, ...ends.linked_by].some(crossProjectTrouble)
          );
        }),
      ),
  };
}

/**
 * A card for the Workbench without the stored link rows (they name the
 * other project); `cross_project_link_count` is what the board shows.
 */
export function withoutCrossProjectLinks<
  T extends { readonly cross_project_links?: readonly unknown[] },
>(
  card: T,
): Omit<T, "cross_project_links"> & {
  readonly cross_project_link_count?: number;
} {
  const { cross_project_links: links, ...rest } = card;
  return links?.length
    ? { ...rest, cross_project_link_count: links.length }
    : rest;
}
