import {
  attachEventIndex,
  type Event,
  type EventIndexKind,
  type HistoryIndex,
  historyIndex,
  indexKeysOf,
} from "@cardigan/domain";

/**
 * C-1009: lookups on an array that is the concatenation of immutable pieces,
 * one per stream (`card_id ?? ""`), answered from each piece's own lazy
 * index. A board's scoped events are its cards' log streams laid end to end
 * (`logScopedEvents`); a card's piece is the same array until the card gets a
 * new event, so a refresh after one write indexes that card's piece again,
 * not the board's ~100k events (every lookup kind used to rebuild over the
 * whole array on each read).
 *
 * Every answer is what the domain's lookup returns on the flat array: a
 * filter of it in array order, which is each piece's filter in piece order.
 * Stream lookups read only that stream's piece, so every event of a stream
 * must be in its piece (`piecewiseEvents` checks). Like any array with an
 * attached index (the Store's histories), it is never a derived array the
 * domain's telemetry guard (C-655) checks.
 */
const NO_EVENTS: readonly Event[] = Object.freeze([]);
type Keys = Map<unknown, Event[]>;
interface PieceIndex {
  readonly keys: Map<EventIndexKind, Keys>;
  readonly keyed: Map<EventIndexKind, readonly Event[]>;
  readonly types: Map<string, readonly Event[]>;
  seqs?: Map<number, Event[]>;
}
const pieceIndexes = new WeakMap<readonly Event[], PieceIndex>();
function pieceIndex(piece: readonly Event[]): PieceIndex {
  let index = pieceIndexes.get(piece);
  if (!index) {
    index = { keys: new Map(), keyed: new Map(), types: new Map() };
    pieceIndexes.set(piece, index);
  }
  return index;
}

/**
 * A piece's events by `indexKeysOf`, once per key value (an event whose key
 * repeats is listed again, as the domain's keyed index lists it).
 */
function keysOf(piece: readonly Event[], kind: EventIndexKind): Keys {
  const index = pieceIndex(piece);
  let keys = index.keys.get(kind);
  if (!keys) {
    keys = new Map();
    for (const event of piece)
      for (const key of indexKeysOf(event, kind)) {
        const list = keys.get(key);
        if (list) list.push(event);
        else keys.set(key, [event]);
      }
    index.keys.set(kind, keys);
  }
  return keys;
}

class PiecewiseIndex implements HistoryIndex {
  readonly #memo = new Map<string, Map<unknown, readonly Event[]>>();
  #ids: Map<string, Event> | undefined;

  constructor(
    private readonly pieces: readonly (readonly Event[])[],
    private readonly streams: ReadonlyMap<string, readonly Event[]>,
  ) {}

  #remember(space: string, key: unknown, build: () => readonly Event[]) {
    let memo = this.#memo.get(space);
    if (!memo) {
      memo = new Map();
      this.#memo.set(space, memo);
    }
    let found = memo.get(key);
    if (!found) {
      found = build();
      memo.set(key, found);
    }
    return found;
  }

  #concat(each: (piece: readonly Event[]) => readonly Event[] | undefined) {
    let out: Event[] | undefined;
    let only: readonly Event[] | undefined;
    for (const piece of this.pieces) {
      const found = each(piece);
      if (!found?.length) continue;
      if (only === undefined) only = found;
      else {
        out ??= [...only];
        for (const event of found) out.push(event);
      }
    }
    return out ?? only ?? NO_EVENTS;
  }

  query(kind: EventIndexKind, key: unknown): readonly Event[] {
    // Types are few per piece: per asked type. Payload keys are many and
    // sparse: one pass over the pieces' keys builds every key's answer.
    if (kind === "type")
      return this.#remember(kind, key, () =>
        this.#concat((piece) => keysOf(piece, kind).get(key)),
      );
    let all = this.#memo.get(kind);
    if (!all) {
      const merged = new Map<unknown, Event[]>();
      for (const piece of this.pieces)
        for (const [value, events] of keysOf(piece, kind)) {
          const list = merged.get(value);
          if (list) for (const event of events) list.push(event);
          else merged.set(value, [...events]);
        }
      all = merged;
      this.#memo.set(kind, all);
    }
    return all.get(key) ?? NO_EVENTS;
  }

  card(card: string, type: string): readonly Event[] {
    // The domain's card lookup keys events by a non-empty `card_id` only.
    const piece = card ? this.streams.get(card) : undefined;
    return (piece && keysOf(piece, "type").get(type)) || NO_EVENTS;
  }

  byId(id: string): Event | undefined {
    if (!this.#ids) {
      // The first event with the id, as the domain's id index keeps.
      const ids = new Map<string, Event>();
      for (const piece of this.pieces)
        for (const event of piece)
          if (!ids.has(event.id)) ids.set(event.id, event);
      this.#ids = ids;
    }
    return this.#ids.get(id);
  }

  ofTypes(types: readonly string[]): readonly Event[] {
    const unique = [...new Set(types)];
    const key = unique.join("\u0000");
    return this.#remember("types", key, () =>
      this.#concat((piece) => {
        const index = pieceIndex(piece);
        let found = index.types.get(key);
        if (!found) {
          const wanted = new Set(unique);
          found = piece.filter((e) => wanted.has(e.type));
          index.types.set(key, found);
        }
        return found;
      }),
    );
  }

  stream(stream: string): readonly Event[] {
    // Every event of the piece is on its stream.
    const piece = this.streams.get(stream);
    return piece?.length ? piece : NO_EVENTS;
  }

  atSeq(stream: string, seq: number): readonly Event[] {
    const piece = this.streams.get(stream);
    if (!piece) return NO_EVENTS;
    const index = pieceIndex(piece);
    if (!index.seqs) {
      const seqs = new Map<number, Event[]>();
      for (const event of piece) {
        const list = seqs.get(event.seq);
        if (list) list.push(event);
        else seqs.set(event.seq, [event]);
      }
      index.seqs = seqs;
    }
    return index.seqs.get(seq) ?? NO_EVENTS;
  }

  keyed(kind: EventIndexKind): readonly Event[] {
    return this.#remember("keyed", kind, () =>
      this.#concat((piece) => {
        const index = pieceIndex(piece);
        let found = index.keyed.get(kind);
        if (!found) {
          found = piece.filter((e) => indexKeysOf(e, kind).length > 0);
          index.keyed.set(kind, found);
        }
        return found;
      }),
    );
  }
}

/** Pieces whose every event is on the piece's stream, checked once. */
const onStream = new WeakMap<readonly Event[], string>();
function allOnStream(piece: readonly Event[], stream: string) {
  if (onStream.get(piece) === stream) return true;
  for (const event of piece) if ((event.card_id ?? "") !== stream) return false;
  onStream.set(piece, stream);
  return true;
}

/**
 * The pieces laid end to end, with an index over the pieces when each one
 * holds one stream's events (`[stream, piece]`, streams distinct); otherwise
 * the plain array, which the domain indexes lazily as before.
 */
export function piecewiseEvents(
  pieces: readonly (readonly [string, readonly Event[]])[],
): Event[] {
  const events: Event[] = [];
  for (const [, piece] of pieces) for (const event of piece) events.push(event);
  const streams = new Map<string, readonly Event[]>();
  for (const [stream, piece] of pieces) {
    if (streams.has(stream) || !allOnStream(piece, stream)) return events;
    streams.set(stream, piece);
  }
  attachEventIndex(
    events,
    new PiecewiseIndex(
      pieces.map(([, piece]) => piece),
      streams,
    ),
  );
  return events;
}

/** Whether `events` answers lookups piece by piece. */
export const isPiecewise = (events: readonly Event[]) =>
  historyIndex(events) instanceof PiecewiseIndex;
