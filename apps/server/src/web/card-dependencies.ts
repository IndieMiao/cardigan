import {
  CARD_DEPENDENCY_EVIDENCE_TYPES,
  type Card,
  type CardDependencyRef,
  type CardDependencyState,
  type CardId,
  cardDependencyComplete,
  deriveCardStatus,
  type Event,
  eventsOfTypes,
  type ProjectId,
} from "@cardigan/domain";
import { loadCommandState } from "@cardigan/mcp-server";
import {
  type ReadRepositories,
  readCardDependencyEvents,
  type Store,
} from "@cardigan/store";

/**
 * C-1009: the project's completion evidence, as the same array while it holds
 * the same events. The command state's history is a new array after any event
 * (a run heartbeat, a comment), but dependency reads look only at evidence
 * (`CARD_DEPENDENCY_EVIDENCE_TYPES`), and their per-state caches (critical
 * path lengths, completed predecessors) are keyed by the events array: kept,
 * a board refresh no longer recomputes every card's completion.
 */
const evidence = new WeakMap<Store, Map<ProjectId, readonly Event[]>>();
function sameEvidence(
  store: Store,
  project: ProjectId,
  events: readonly Event[],
): readonly Event[] {
  let projects = evidence.get(store);
  if (!projects) {
    projects = new Map();
    evidence.set(store, projects);
  }
  const kept = projects.get(project);
  if (
    kept &&
    kept.length === events.length &&
    kept.every((event, i) => event === events[i])
  )
    return kept;
  // A copy: the history index's own answer is not ours to keep.
  const copy = [...events];
  projects.set(project, copy);
  return copy;
}

/** Page-local cards are insufficient for DAG evidence and successor lengths. */
export function readCardDependencies(
  store: Store,
  tx: ReadRepositories,
  project: ProjectId,
  detailCards?: ReadonlySet<CardId>,
  /**
   * C-949: answer the evidence from the project's command state instead of
   * reading and parsing every delivery, review and merge event of the project
   * on each read. Domain code reads `events` only through `eventsOfTypes`
   * (the completion evidence types), which the command state's history index
   * answers over the complete history, closed cards included. Its cache is
   * warm in a read worker, which a card page loads anyway for the run queue.
   */
  fromCommandState = false,
): CardDependencyState | undefined {
  const cards = tx.cards.list(project);
  if (
    !cards.some(
      (c) =>
        c.depends_on_cards?.length &&
        (!detailCards ||
          detailCards.has(c.id) ||
          c.depends_on_cards.some((id) => detailCards.has(id))),
    )
  )
    return undefined;
  return {
    cards,
    events:
      fromCommandState && tx.events.listStreams
        ? sameEvidence(
            store,
            project,
            eventsOfTypes(
              loadCommandState(tx, project).events,
              CARD_DEPENDENCY_EVIDENCE_TYPES,
            ),
          )
        : readCardDependencyEvents(store.database, project),
    card_templates: tx.card_templates.list(project),
    work_items: tx.work_items.list(project),
    deliveries: tx.deliveries.list(project),
  };
}

export interface CardDependencyGraph {
  readonly nodes: readonly CardDependencyRef[];
  /** `from` must finish before `to` (`to.depends_on_cards` contains `from`). */
  readonly edges: readonly { readonly from: CardId; readonly to: CardId }[];
}

const cardNumber = (id: string) => Number(id.replace(/^\D+/, "")) || 0;

/** The status the card's own detail shows, not the stored column. */
function displayStatus(state: CardDependencyState, card: Card) {
  const items = state.work_items.filter((w) => w.card_id === card.id);
  const itemIds = new Set(items.map((w) => w.id));
  const completion = state.deliveries
    .filter(
      (d) =>
        itemIds.has(d.work_item_id) &&
        d.kind === "card_completion" &&
        d.status !== "superseded",
    )
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
  return deriveCardStatus(card.status, items, completion);
}

/**
 * Every transitive prerequisite and dependent of one card, with the edges
 * among them, so the detail graph needs no per-card reads (C-487).
 */
export function cardDependencyGraph(
  state: CardDependencyState,
  card: Card,
): CardDependencyGraph {
  const cards = new Map(
    state.cards
      .filter((c) => c.project_id === card.project_id)
      .map((c) => [c.id, c]),
  );
  cards.set(card.id, card);
  const successors = new Map<CardId, CardId[]>();
  for (const c of cards.values())
    for (const id of new Set(c.depends_on_cards ?? []))
      successors.set(id, [...(successors.get(id) ?? []), c.id]);
  const walk = (next: (id: CardId) => readonly CardId[]) => {
    const seen = new Set<CardId>([card.id]);
    for (const id of seen) for (const n of next(id)) seen.add(n);
    return seen;
  };
  const ids = new Set([
    ...walk((id) => cards.get(id)?.depends_on_cards ?? []),
    ...walk((id) => successors.get(id) ?? []),
  ]);
  const nodes = [...ids]
    .sort((a, b) => cardNumber(a) - cardNumber(b) || a.localeCompare(b))
    .map((id): CardDependencyRef => {
      const c = cards.get(id);
      return c
        ? {
            id: c.id,
            title: c.title,
            status: displayStatus(state, c),
            ...(c.resolution ? { resolution: c.resolution } : {}),
            satisfied: cardDependencyComplete(state, c),
          }
        : { id, title: id, status: "unknown", satisfied: false };
    });
  const edges = nodes.flatMap(({ id }) =>
    [...new Set(cards.get(id)?.depends_on_cards ?? [])]
      .filter((from) => ids.has(from))
      .map((from) => ({ from, to: id })),
  );
  return { nodes, edges };
}
