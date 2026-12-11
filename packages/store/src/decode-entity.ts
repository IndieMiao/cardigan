/**
 * C-973: the parsed document behind a decoded card that got the read default
 * below, so a reader that must pass the stored card through unchanged can
 * use the cached card. Only those cards are kept here (the decoded card
 * shares every value with it; only the top-level object is extra).
 */
const storedCards = new WeakMap<object, unknown>();

/** Read compatibility only: never rewrite historical card JSON on startup. */
export function decodeEntity(table: string, doc: string): unknown {
  const entity = JSON.parse(doc);
  if (table !== "cards") return entity;
  const card = { ...entity, flow_version: entity.flow_version ?? 1 };
  if (entity.flow_version == null) storedCards.set(card, entity);
  return card;
}

/**
 * C-973: a cached entity as its document parses (`JSON.parse(doc)`): the
 * entity itself, except a card that `decodeEntity` gave `flow_version: 1`,
 * which comes back without that default (same keys, same order as stored).
 */
export function storedEntity<T extends object>(entity: T): T {
  return (storedCards.get(entity) as T | undefined) ?? entity;
}
