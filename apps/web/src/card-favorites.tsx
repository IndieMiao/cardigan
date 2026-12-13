import {
  createContext,
  type ReactNode,
  useContext,
  useSyncExternalStore,
} from "react";
import type { CardiganClient } from "./api.js";

/**
 * C-983: the signed-in member's favorite marks as this tab last wrote them.
 *
 * The board, the card detail and the favorites page each read the mark with
 * their own data. A star click shows the new state at once and sends one
 * request; the server's answer then holds in every view until a read that
 * started after that answer arrived, which is the server's word again. A
 * failed write restores what was shown before the click.
 */
interface Mark {
  readonly favorited: boolean;
  readonly pending: boolean;
  /** Logical time the server answered; 0 while none has. */
  readonly settled: number;
}

export interface FavoriteShown {
  /** Undefined when the data carries no mark (an older server). */
  readonly favorited: boolean | undefined;
  readonly pending: boolean;
}

/** Anything a view read from the server that carries a favorite mark. */
export interface FavoriteSource {
  readonly favorited?: boolean | undefined;
}

export class FavoriteMarks {
  private clock = 0;
  private readonly marks = new Map<string, Mark>();
  private readonly reads = new WeakMap<object, number>();
  private readonly listeners = new Set<() => void>();
  /** Changes whenever a mark does; the external store's snapshot. */
  version = 0;

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private changed() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  /** Call before a read; pass the result to `noteRead` with its answer. */
  readStarted(): number {
    this.clock += 1;
    return this.clock;
  }

  /** The objects of a read that started at `startedAt` (from `readStarted`). */
  noteRead(sources: readonly object[], startedAt: number) {
    for (const source of sources)
      if ((this.reads.get(source) ?? 0) < startedAt)
        this.reads.set(source, startedAt);
  }

  shown(
    projectId: string,
    cardId: string,
    source: FavoriteSource,
  ): FavoriteShown {
    // An older server sends no mark: nothing to show or toggle.
    if (source.favorited === undefined)
      return { favorited: undefined, pending: false };
    const mark = this.marks.get(key(projectId, cardId));
    if (mark && (mark.pending || mark.settled > (this.reads.get(source) ?? 0)))
      return { favorited: mark.favorited, pending: mark.pending };
    return { favorited: source.favorited, pending: false };
  }

  /**
   * One click, one request: shows `!current` until the server answers. While
   * a write of the card is pending, another one is refused (returns
   * undefined). Resolves with the state the server stored; rejects after
   * restoring the earlier state.
   */
  async toggle(
    client: CardiganClient,
    projectId: string,
    cardId: string,
    current: boolean,
  ): Promise<boolean | undefined> {
    const id = key(projectId, cardId);
    const before = this.marks.get(id);
    if (before?.pending || !client.setCardFavorite) return undefined;
    this.marks.set(id, {
      favorited: !current,
      pending: true,
      settled: before?.settled ?? 0,
    });
    this.changed();
    try {
      const state = await client.setCardFavorite(projectId, cardId, !current);
      this.clock += 1;
      this.marks.set(id, {
        favorited: state.favorited,
        pending: false,
        settled: this.clock,
      });
      this.changed();
      return state.favorited;
    } catch (error) {
      if (before) this.marks.set(id, before);
      else this.marks.delete(id);
      this.changed();
      throw error;
    }
  }
}

const key = (projectId: string, cardId: string) =>
  JSON.stringify([projectId, cardId]);

const stores = new WeakMap<CardiganClient, FavoriteMarks>();

/** One set of marks per client, shared by every view of the tab. */
export function favoriteMarks(client: CardiganClient): FavoriteMarks {
  let marks = stores.get(client);
  if (!marks) {
    marks = new FavoriteMarks();
    stores.set(client, marks);
  }
  return marks;
}

const FavoritesClient = createContext<CardiganClient | null>(null);

/** Gives the star buttons below the client that writes favorites. */
export function CardFavoritesProvider({
  client,
  children,
}: {
  readonly client: CardiganClient;
  readonly children: ReactNode;
}) {
  return (
    <FavoritesClient.Provider value={client}>
      {children}
    </FavoritesClient.Provider>
  );
}

const noStore = () => () => {};

/**
 * The client and marks when favorites can be written here, plus the state
 * to show for one card; re-renders when any mark changes.
 */
export function useCardFavorite(
  projectId: string,
  cardId: string,
  source: FavoriteSource,
) {
  const client = useContext(FavoritesClient);
  const marks = client?.setCardFavorite ? favoriteMarks(client) : undefined;
  useSyncExternalStore(marks?.subscribe ?? noStore, () => marks?.version ?? 0);
  return {
    client,
    marks,
    shown: marks
      ? marks.shown(projectId, cardId, source)
      : { favorited: undefined, pending: false },
  };
}

/** Re-renders on every mark change; for lists that filter by marks. */
export function useFavoriteMarks(client: CardiganClient) {
  const marks = favoriteMarks(client);
  useSyncExternalStore(marks.subscribe, () => marks.version);
  return marks;
}
