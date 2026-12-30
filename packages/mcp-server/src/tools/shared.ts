import {
  type Card,
  type CardId,
  type CrossProjectLink,
  crossProjectLinkNumber,
  type WorkItem,
} from "@cardigan/domain";
import type { Identity } from "../auth.js";
import type { CrossProjectBacklink, McpBackend } from "../backend.js";
import { ToolError } from "../errors.js";

/**
 * Stream key of the project-level event stream.
 *
 * The store keys event streams by card id, with `""` for "no card"; `get_updates`
 * and `ack_events` both fall back to it when the caller omits `card_id` (S5).
 * Declared here as a literal so `mcp-server` keeps depending on `domain` only
 * (§20.2); `get-updates-cursor.test.ts` exercises it against a real store.
 */
export const PROJECT_STREAM = "";

/**
 * Read a card within the original notification/cursor scope.
 * The four reference-reading tools use referenceCard instead.
 *
 * §9.1 scopes a token to "its card and work item": a work-item assignment may
 * only read its own card, while a standing assignment (PM) may read any card of
 * the project. A card outside the scope answers `not_found`, so the endpoint
 * does not leak which cards exist.
 */
export function requireCard(
  store: McpBackend,
  identity: Identity,
  card_id: CardId,
): { readonly card: Card; readonly work_items: readonly WorkItem[] } {
  const project_id = identity.actor.project_id;
  const found = store.uow.read((tx) => {
    const card = tx.cards.get(project_id, card_id);
    if (card === undefined) {
      return undefined;
    }
    return {
      card,
      work_items: tx.work_items
        .list(project_id)
        .filter((item) => item.card_id === card_id),
    };
  });

  if (found === undefined) {
    throw ToolError.notFound(`card ${card_id} not found`);
  }
  if (!inScope(identity, found.work_items)) {
    throw ToolError.notFound(`card ${card_id} not found`);
  }
  return found;
}

function inScope(identity: Identity, work_items: readonly WorkItem[]): boolean {
  const { assignment } = identity;
  if (assignment.scope === "standing") {
    return true;
  }
  return work_items.some((item) => item.id === assignment.work_item_id);
}

/**
 * The card as an Agent may see it: host paths stay on the host (§9.2, M5.S S13).
 * An Agent finds its own checkout through `whoami().worktree_path`, never by
 * reading the project's registered repository from the card.
 */
export function agentCard<
  T extends {
    readonly repo?: string;
    readonly cross_project_links?: readonly CrossProjectLink[];
  },
>(card: T): Omit<T, "repo" | "cross_project_links"> & AgentCrossProjectLinks {
  const { repo: _hostPath, cross_project_links: links, ...rest } = card;
  return {
    ...rest,
    ...(links?.length
      ? { cross_project_links: links.map(agentCrossProjectLink) }
      : {}),
  };
}

/**
 * C-1107: a link as an Agent reads it: the full number of the other card
 * (`FNKA-C-5`), never its short number, so it cannot be taken for a card of
 * this project. Titles and statuses of the other project are not included.
 */
export interface AgentCrossProjectLink {
  readonly card_id: string;
  readonly linked_by: string;
  readonly linked_at: string;
}
export interface AgentCrossProjectLinks {
  readonly cross_project_links?: readonly AgentCrossProjectLink[];
}
const agentCrossProjectLink = (
  link: CrossProjectLink,
): AgentCrossProjectLink => ({
  card_id: crossProjectLinkNumber(link),
  linked_by: link.linked_by,
  linked_at: link.linked_at,
});

/**
 * C-1107: `get_card`'s cross-project part: this card's links with whether
 * the other project is still in this project's group, and the cards of other
 * projects linking here (`cross_project_linked_by`). Numbers only.
 */
export function agentCrossProjectView(
  store: Pick<McpBackend, "projectGroupOf">,
  project: Card["project_id"],
  card: Pick<Card, "id" | "cross_project_links">,
  backlinks: readonly CrossProjectBacklink[],
): {
  readonly cross_project_links?: readonly (AgentCrossProjectLink & {
    readonly same_group: boolean;
  })[];
  readonly cross_project_linked_by?: readonly {
    readonly card_id: string;
    readonly same_group: boolean;
    readonly linked_at: string;
  }[];
} {
  const links = card.cross_project_links ?? [];
  if (!links.length && !backlinks.length) return {};
  const group = store.projectGroupOf?.(project)?.projects ?? [];
  const same = (other: Card["project_id"]) =>
    other !== project && group.includes(project) && group.includes(other);
  return {
    ...(links.length
      ? {
          cross_project_links: links.map((link) => ({
            ...agentCrossProjectLink(link),
            same_group: same(link.project_id),
          })),
        }
      : {}),
    ...(backlinks.length
      ? {
          cross_project_linked_by: backlinks.map((b) => ({
            card_id: `${b.project_code ?? b.project_id}-${b.card_id}`,
            same_group: same(b.project_id),
            linked_at: b.linked_at,
          })),
        }
      : {}),
  };
}
