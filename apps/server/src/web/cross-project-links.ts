import {
  type Card,
  type CardId,
  type CardStatus,
  type CrossProjectLink,
  crossProjectCardStatus,
  crossProjectLinkNumber,
  type ProjectId,
} from "@cardigan/domain";
import type { Store } from "@cardigan/store";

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
 * Both ends of a card's cross-project links for one viewer. `visible` is the
 * viewer's granted projects (undefined: every project, the administrator),
 * the same rule as full numbers in bodies (C-988).
 */
export function crossProjectLinkResolver(
  store: Store,
  visible?: ReadonlySet<string>,
): CrossProjectLinkResolver {
  return (card) => {
    const backlinks = store.crossProjectBacklinks(card.project_id, card.id);
    const links = card.cross_project_links ?? [];
    if (!links.length && !backlinks.length) return { links: [], linked_by: [] };
    const group = store.projectGroupOf(card.project_id)?.projects ?? [];
    const sameGroup = (other: ProjectId) =>
      other !== card.project_id &&
      group.includes(card.project_id) &&
      group.includes(other);
    const view = (
      project: ProjectId,
      local: CardId,
      id: string,
    ): CrossProjectLinkWebView => {
      if (visible !== undefined && !visible.has(project))
        return { id, access: "forbidden" };
      const facts = store.getProject(project)
        ? store.crossProjectCard(project, local)
        : undefined;
      const same_group = sameGroup(project);
      if (!facts) return { id, access: "missing", same_group };
      return {
        id,
        access: "granted",
        same_group,
        project_id: project,
        local_id: local,
        title: facts.card.title,
        status: crossProjectCardStatus(facts),
        merged: facts.merged,
      };
    };
    return {
      links: links.map((link: CrossProjectLink) =>
        view(link.project_id, link.card_id, crossProjectLinkNumber(link)),
      ),
      linked_by: backlinks.map((b) =>
        view(
          b.project_id,
          b.card_id,
          `${b.project_code ?? b.project_id}-${b.card_id}`,
        ),
      ),
    };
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
