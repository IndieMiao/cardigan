/**
 * C-1006: why a card detail or card page was built again instead of answered
 * from its worker's cache, for the `web_http` line (`cache`, `cache_miss`).
 * The hit rate is the share of `cache: "hit"` lines per route; the reasons
 * say whether narrowing the cache versions would help:
 * - `absent`: no answer for this exact query (first read, or evicted);
 * - `expired`: nothing was written, but the answer outlived its TTL;
 * - `write_project`: a collection of this project changed;
 * - `write_shared`: only project-less rows (people, employees) changed;
 * - `write_other`: only other projects' collections changed;
 * - `rollback`: no row changed, the connection rolled back a transaction;
 * - `unversioned`: the store keeps no command versions (never cached).
 */
export type CacheMissReason =
  | "absent"
  | "expired"
  | "write_project"
  | "write_shared"
  | "write_other"
  | "rollback"
  | "unversioned";

export type CacheOutcome =
  | { readonly state: "hit" }
  | { readonly state: "miss"; readonly reason: CacheMissReason };

/** One `command_versions` row: `project_id`, `collection`, `version`. */
export type VersionRow = Readonly<Record<string, unknown>>;

/** What a cached answer was built from. */
export interface CacheVersion {
  /** The project's own revision (`snapshotVersion` / `commandVersion`). */
  readonly revision: string | undefined;
  readonly rows: readonly VersionRow[];
}

/** Why a cached answer built at `before` no longer holds at `after`. */
export function versionMissReason(
  project: string,
  before: CacheVersion,
  after: CacheVersion,
): CacheMissReason {
  const keyed = (rows: readonly VersionRow[]) =>
    new Map(
      rows.map((row) => [
        JSON.stringify([row.project_id, row.collection]),
        { project: String(row.project_id), version: row.version },
      ]),
    );
  const old = keyed(before.rows);
  const now = keyed(after.rows);
  const changed = new Set<string>();
  for (const [key, row] of now)
    if (old.get(key)?.version !== row.version) changed.add(row.project);
  for (const [key, row] of old) if (!now.has(key)) changed.add(row.project);
  if (changed.has(project)) return "write_project";
  if (changed.has("")) return "write_shared";
  if (changed.size) return "write_other";
  return before.revision === after.revision ? "expired" : "rollback";
}
