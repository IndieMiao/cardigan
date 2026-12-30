import { createHash, randomUUID } from "node:crypto";
import type { ProjectId } from "@cardigan/domain";
import { type RecordReadTiming, timeRead } from "@cardigan/mcp-server";
import { favoritedCardIds, type Store } from "@cardigan/store";
import {
  type CacheMissReason,
  type CacheVersion,
  versionMissReason,
} from "./cache-outcome.js";
import { readCardsPage } from "./cards-page.js";

type Page = ReturnType<typeof withFavorites>;
type Answer = Page & {
  readonly snapshot_version: string;
  readonly read_scope: string | undefined;
};
type Entry = {
  version: string;
  /** C-1006: what `version` hashes, to say why a later read missed. */
  parts: CacheVersion;
  expires: number;
  page: Page;
  /**
   * C-1009: the full answer, one object per entry, so its serialized and
   * compressed forms are kept with it (`read-ops.ts`). An entry belongs to
   * one session and member (both are in its key).
   */
  answer?: Answer;
};
const caches = new WeakMap<Store, Map<string, Entry[]>>();
const epochs = new WeakMap<Store, string>();
export interface CardsCacheOptions {
  readonly ttlMs?: number;
  readonly maxQueries?: number;
  readonly readScope?: string;
  /**
   * C-905: a server-wide epoch. With it the version leaves out this
   * connection's own epoch and rollback count, so the Web thread's fast
   * version check and the read worker's page agree on the same data.
   */
  readonly epoch?: string;
  /** C-982: the member whose favorite marks the page's cards carry. */
  readonly member?: string;
  /** C-988: the viewer's role in the project ("needs me" counts). */
  readonly viewerRole?: "owner" | "member" | "observer";
  /**
   * C-1110: the viewer's granted projects, sorted (absent: every project,
   * the administrator); the other end of a link outside them is a number.
   */
  readonly visible?: readonly string[];
}

/**
 * C-982: every card says whether this member favorited it. Inside the page's
 * read transaction, so the mark and the page's version agree.
 */
function withFavorites(
  store: Store,
  project: ProjectId,
  member: string | undefined,
  page: ReturnType<typeof readCardsPage>,
) {
  const favorites = favoritedCardIds(
    store.database,
    member,
    project,
    page.cards.map((c) => c.id),
  );
  return {
    ...page,
    cards: page.cards.map((c) => ({ ...c, favorited: favorites.has(c.id) })),
  };
}

function cardsQuery(project: ProjectId, url: URL, options: CardsCacheOptions) {
  const ttlMs = options.ttlMs ?? 5_000;
  const maxQueries = options.maxQueries ?? 64;
  if (
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 0 ||
    !Number.isSafeInteger(maxQueries) ||
    maxQueries < 1
  )
    throw new Error("Invalid cards cache options");
  const query = new URL(url);
  const since = query.searchParams.get("since_version");
  query.searchParams.delete("since_version");
  query.searchParams.sort();
  const key = JSON.stringify([
    project,
    query.search,
    ttlMs,
    maxQueries,
    options.readScope,
    options.member ?? null,
    options.viewerRole ?? "owner",
    options.visible ?? null,
  ]);
  return { query, since, key, ttlMs, maxQueries };
}

/** Called inside the same read transaction as the page (or the version probe). */
function cardsVersion(
  store: Store,
  project: ProjectId,
  key: string,
  shared: string | undefined,
): { readonly hash: string; readonly parts: CacheVersion } {
  let epoch = shared ?? epochs.get(store);
  if (!epoch) {
    epoch = randomUUID();
    epochs.set(store, epoch);
  }
  // Read-only workers and the writer roll back without changing any row.
  const revision =
    shared === undefined
      ? store.snapshotVersion(project)
      : store.commandVersion(project);
  const rows =
    revision === undefined
      ? null
      : store.database
          .prepare(
            "SELECT project_id, collection, version FROM command_versions ORDER BY project_id, collection",
          )
          .all();
  return {
    hash: createHash("sha256")
      .update(JSON.stringify([epoch, key, revision ?? randomUUID(), rows]))
      .digest("hex"),
    parts: { revision, rows: rows ?? [] },
  };
}

/** No card projection, cache population or expiry-based rebuild. */
export function readCardsVersion(
  store: Store,
  project: ProjectId,
  url: URL,
  options: CardsCacheOptions = {},
) {
  const { key } = cardsQuery(project, url, options);
  return store.uow.read(() => ({
    project_id: project,
    snapshot_version: cardsVersion(store, project, key, options.epoch).hash,
    read_scope: options.readScope,
  }));
}

/** Human-only read projection; the HTTP session/project checks run BEFORE this.
 * Include all queue dependencies (other projects and bell reservations). Versions
 * are checked inside the same transaction, including rollback generations.
 */
export function readCachedCardsPage(
  store: Store,
  project: ProjectId,
  url: URL,
  options: CardsCacheOptions = {},
  /** C-949: `read_query_version`, `read_query_delta` and the page's segments. */
  recordTiming?: RecordReadTiming,
  /**
   * C-1011: whether the page came from the cache; C-1006: if not, why it was
   * built again.
   */
  onCache?: (hit: boolean, miss?: CacheMissReason) => void,
) {
  const { query, since, key, ttlMs, maxQueries } = cardsQuery(
    project,
    url,
    options,
  );
  let cache = caches.get(store);
  if (!cache) {
    cache = new Map();
    caches.set(store, cache);
  }
  const entries = cache.get(key) ?? [];
  const result = store.uow.read((tx): Entry => {
    const version = timeRead(recordTiming, "read_query_version", () =>
      cardsVersion(store, project, key, options.epoch),
    );
    const current = entries.find(
      (e) => e.version === version.hash && e.expires > Date.now(),
    );
    if (current) {
      onCache?.(true);
      return current;
    }
    const newest = entries[0];
    onCache?.(
      false,
      version.parts.revision === undefined
        ? "unversioned"
        : !newest
          ? "absent"
          : entries.some((e) => e.version === version.hash)
            ? "expired"
            : versionMissReason(project, newest.parts, version.parts),
    );
    return {
      version: version.hash,
      parts: version.parts,
      expires: Date.now() + ttlMs,
      page: withFavorites(
        store,
        project,
        options.member,
        readCardsPage(
          store,
          project,
          query,
          tx,
          recordTiming,
          options.viewerRole,
          options.visible === undefined ? undefined : new Set(options.visible),
        ),
      ),
    };
  });
  // Publish only after the read commits. Retain one prior version for small deltas.
  cache.delete(key);
  cache.set(
    key,
    [result, ...entries.filter((e) => e.version !== result.version)].slice(
      0,
      2,
    ),
  );
  while (cache.size > maxQueries)
    cache.delete(cache.keys().next().value as string);
  const previous = entries.find((e) => e.version === since);
  if (!previous) {
    result.answer ??= {
      ...result.page,
      snapshot_version: result.version,
      read_scope: options.readScope,
    };
    return result.answer;
  }
  return timeRead(recordTiming, "read_query_delta", () => {
    const old = new Map(
      previous.page.cards.map((c) => [c.id, JSON.stringify(c)]),
    );
    return {
      ...result.page,
      snapshot_version: result.version,
      read_scope: options.readScope,
      delta: true,
      card_ids: result.page.cards.map((c) => c.id),
      cards: result.page.cards.filter(
        (c) => old.get(c.id) !== JSON.stringify(c),
      ),
    };
  });
}
