import type { DatabaseSync } from "node:sqlite";
import type { CommandState, ProjectId } from "@cardigan/domain";
import { decodeEntity } from "./decode-entity.js";
import {
  compareSortKeys,
  type RowOrder,
  rowOrder,
  type SortKey,
} from "./snapshot-order.js";
import { prepare } from "./statements.js";

type Cached<T> = { version: string; value: T };
type Entry = { readonly sort?: SortKey; readonly value: unknown };
type Rows = {
  entities: Entities;
  /** C-906: present when `list` follows `order`; `sorts[i]` is `list[i]`'s key. */
  ordered?: { order: RowOrder; sorts: readonly SortKey[] };
  list: readonly unknown[];
};

/**
 * Entity key → entry, shared between snapshots without copying: each rebuild
 * layers its changes over the previous base (a deleted key maps to null) and
 * flattens once the layer outgrows a few times √n, so copies stay amortized
 * O(1) per change. Never mutated after construction (rollback keeps the old).
 */
class Entities {
  private constructor(
    private readonly base: ReadonlyMap<string, Entry>,
    private readonly overlay: ReadonlyMap<string, Entry | null>,
  ) {}

  static of(entries: ReadonlyMap<string, Entry>): Entities {
    return new Entities(entries, new Map());
  }

  get(key: string): Entry | undefined {
    const layered = this.overlay.get(key);
    return layered === undefined ? this.base.get(key) : (layered ?? undefined);
  }

  with(changes: ReadonlyMap<string, Entry | null>): Entities {
    const overlay = new Map(this.overlay);
    for (const [key, entry] of changes) overlay.set(key, entry);
    if (overlay.size <= Math.max(256, 4 * Math.sqrt(this.base.size)))
      return new Entities(this.base, overlay);
    const base = new Map(this.base);
    for (const [key, entry] of overlay)
      if (entry) base.set(key, entry);
      else base.delete(key);
    return Entities.of(base);
  }
}

/** A Store owns the committed cache. Transaction-local copies never escape rollback. */
export class CommandSnapshots {
  private readonly committed = new Map<string, Cached<unknown>>();
  constructor(private readonly db: DatabaseSync) {}

  /**
   * C-1046: drop everything cached for a deleted project. Its revisions are
   * gone with it and would restart from zero, so a cached revision could
   * match again and serve the old rows.
   */
  forget(project: ProjectId): void {
    for (const key of [...this.committed.keys()])
      if (
        key === `state:${project}` ||
        key.startsWith("global:") ||
        (key.startsWith("rows:") && key.endsWith(`:${project}`))
      )
        this.committed.delete(key);
  }

  version(project: ProjectId): string {
    // The empty project contains global identities and employee activity only.
    // Active assignment load spans projects, so assignment revisions also invalidate it.
    // Inbox, token, idempotency and other projects' ordinary writes do not invalidate it;
    // the inbox change feed collections (C-244, migration 0023) are excluded.
    // C-982: so are a person's card favorites, which no Agent reads.
    return JSON.stringify(
      prepare(
        this.db,
        `SELECT project_id, collection, version
      FROM command_versions WHERE (project_id IN ('', ?) OR collection = 'assignments')
        AND collection NOT IN ('notifications', 'bell_attempts', 'card_favorites')
      ORDER BY project_id, collection`,
      ).all(project),
    );
  }

  transaction(): SnapshotTransaction {
    const db = this.db;
    const pending = new Map<string, Cached<unknown>>();
    const memo = <T>(
      key: string,
      version: string,
      build: (previous?: Cached<T>) => T,
    ): T => {
      const previous = (pending.get(key) ?? this.committed.get(key)) as
        | Cached<T>
        | undefined;
      if (previous?.version === version) return previous.value;
      const value = build(previous);
      pending.set(key, { version, value });
      return value;
    };
    const revision = (table: string, project: string) =>
      table === "assignments" && project === ""
        ? String(
            prepare(
              db,
              "SELECT COALESCE(SUM(version), 0) AS version FROM command_versions WHERE collection = 'assignments'",
            ).get()?.version ?? 0,
          )
        : String(
            prepare(
              db,
              "SELECT version FROM command_versions WHERE project_id = ? AND collection = ?",
            ).get(project, table)?.version ?? 0,
          );
    return {
      state: (project, build) =>
        memo(`state:${project}`, this.version(project), () => build()),
      global: (tables, build) =>
        memo(
          `global:${JSON.stringify(tables)}`,
          (typeof tables === "string" ? [tables] : tables)
            .map((t) => revision(t, ""))
            .join(":"),
          () => build(),
        ),
      list: <T>(
        table: string,
        keys: readonly string[],
        project: ProjectId,
      ): readonly T[] => {
        const key = `rows:${table}:${project}`;
        const version = revision(table, project);
        const snapshot = memo<Rows>(key, version, (previous) =>
          buildRows(db, table, keys, project, previous),
        );
        return snapshot.list as readonly T[];
      },
      commit: () => {
        for (const [key, value] of pending) this.committed.set(key, value);
      },
    };
  }
}

export interface SnapshotTransaction {
  state(project: ProjectId, build: () => CommandState): CommandState;
  global<T>(table: string | readonly string[], build: () => T): T;
  list<T>(
    table: string,
    keys: readonly string[],
    project: ProjectId,
  ): readonly T[];
  commit(): void;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Rebuild one table's project rows after its revision moved. C-906: read only
 * the rows `command_rows` marks as changed and keep the list in the order the
 * plain project scan returns, maintained from the planner's index keys
 * instead of rescanning the table. When that order cannot be reproduced
 * exactly, fall back to reading the scan order from SQLite.
 */
function buildRows(
  db: DatabaseSync,
  table: string,
  keys: readonly string[],
  project: ProjectId,
  cached: Cached<Rows> | undefined,
): Rows {
  const previous = cached?.value;
  const entityKey = `json_array(${keys.map((k) => `t.${k}`).join(",")})`;
  // The order source: touch doc without transferring/decoding it so SQLite
  // uses the same non-covering plan as the repository's SELECT doc.
  const scan = `SELECT ${entityKey} AS entity_key, typeof(doc) FROM ${table} t WHERE project_id = ?`;
  const order = rowOrder(db, scan, project);
  if (order) {
    const sortColumns = [
      "t.rowid AS sort_rowid",
      ...order.columns.map((c, i) => `t.${quote(c)} AS sort_${i}`),
    ].join(", ");
    const sortKey = (row: Record<string, unknown>): SortKey => [
      ...order.columns.map((_, i) => row[`sort_${i}`]),
      row.sort_rowid,
    ];
    const merged =
      previous?.ordered?.order.signature === order.signature
        ? mergeChanged(
            db,
            table,
            keys,
            project,
            cached?.version ?? "0",
            previous,
            previous.ordered.sorts,
            order,
            sortColumns,
            sortKey,
          )
        : undefined;
    if (merged) return merged;
    const full = readOrdered(
      db,
      table,
      entityKey,
      project,
      order,
      sortColumns,
      sortKey,
    );
    if (full) return full;
  }
  return rescan(db, table, keys, project, cached, scan, entityKey);
}

function changedRows(
  db: DatabaseSync,
  table: string,
  keys: readonly string[],
  project: ProjectId,
  since: string,
  sortColumns?: string,
) {
  const match = keys
    .map((k, i) => `t.${k} = json_extract(c.entity_key, '$[${i}]')`)
    .join(" AND ");
  return prepare(
    db,
    `SELECT c.entity_key, ${sortColumns ? `${sortColumns}, ` : ""}t.doc FROM command_rows c
    LEFT JOIN ${table} t ON t.project_id = c.project_id AND ${match}
    WHERE c.project_id = ? AND c.collection = ? AND c.version > ?`,
  ).all(project, table, since);
}

/** First build in index order; `undefined` if SQLite's order disagrees with ours. */
function readOrdered(
  db: DatabaseSync,
  table: string,
  entityKey: string,
  project: ProjectId,
  order: RowOrder,
  sortColumns: string,
  sortKey: (row: Record<string, unknown>) => SortKey,
): Rows | undefined {
  const entities = new Map<string, Entry>();
  const sorts: SortKey[] = [];
  const list: unknown[] = [];
  for (const row of prepare(
    db,
    `SELECT ${entityKey} AS entity_key, ${sortColumns}, doc FROM ${table} t WHERE project_id = ?`,
  ).all(project)) {
    const sort = sortKey(row);
    const last = sorts.at(-1);
    if (last && compareSortKeys(order, last, sort) >= 0) return undefined;
    const value = decodeEntity(table, String(row.doc));
    entities.set(String(row.entity_key), { sort, value });
    sorts.push(sort);
    list.push(value);
  }
  return { entities: Entities.of(entities), ordered: { order, sorts }, list };
}

/** First index whose key is not below `sort`. */
function lowerBound(
  order: RowOrder,
  sorts: readonly SortKey[],
  sort: SortKey,
): number {
  let low = 0;
  let high = sorts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareSortKeys(order, sorts[middle] ?? [], sort) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}

function flatten<T>(parts: readonly (readonly T[])[]): T[] {
  let out: T[] = [];
  for (let i = 0; i < parts.length; i += 1024)
    out = out.concat(...parts.slice(i, i + 1024));
  return out;
}

/**
 * Merge only the changed rows into the previous order: binary-search where
 * each old row sat and where each new one goes, then copy the untouched runs.
 * Keys end with the rowid, so they are unique; an updated row whose key did
 * not move lands exactly where its old self is dropped.
 */
function mergeChanged(
  db: DatabaseSync,
  table: string,
  keys: readonly string[],
  project: ProjectId,
  since: string,
  previous: Rows,
  sorts: readonly SortKey[],
  order: RowOrder,
  sortColumns: string,
  sortKey: (row: Record<string, unknown>) => SortKey,
): Rows | undefined {
  const changes = new Map<string, Entry | null>();
  const removals: number[] = [];
  const added: Required<Entry>[] = [];
  for (const row of changedRows(db, table, keys, project, since, sortColumns)) {
    const key = String(row.entity_key);
    const old = previous.entities.get(key);
    if (old?.sort) {
      const at = lowerBound(order, sorts, old.sort);
      const found = sorts[at];
      // Not where we kept it: rebuild this table from scratch instead.
      if (!found || compareSortKeys(order, found, old.sort) !== 0)
        return undefined;
      removals.push(at);
    }
    if (row.doc === null) {
      changes.set(key, null);
      continue;
    }
    const entry = {
      sort: sortKey(row),
      value: decodeEntity(table, String(row.doc)),
    };
    changes.set(key, entry);
    added.push(entry);
  }
  removals.sort((a, b) => a - b);
  added.sort((a, b) => compareSortKeys(order, a.sort, b.sort));
  const inserts = added.map((entry) => ({
    entry,
    at: lowerBound(order, sorts, entry.sort),
  }));
  const sortParts: (readonly SortKey[])[] = [];
  const listParts: (readonly unknown[])[] = [];
  let cursor = 0;
  const copy = (until: number) => {
    if (until <= cursor) return;
    sortParts.push(sorts.slice(cursor, until));
    listParts.push(previous.list.slice(cursor, until));
  };
  let r = 0;
  let a = 0;
  while (r < removals.length || a < inserts.length) {
    const removal = removals[r] ?? Number.POSITIVE_INFINITY;
    const insert = inserts[a];
    if (insert && insert.at <= removal) {
      copy(insert.at);
      cursor = Math.max(cursor, insert.at);
      sortParts.push([insert.entry.sort]);
      listParts.push([insert.entry.value]);
      a++;
    } else {
      copy(removal);
      cursor = removal + 1;
      r++;
    }
  }
  copy(sorts.length);
  return {
    entities: previous.entities.with(changes),
    ordered: { order, sorts: flatten(sortParts) },
    list: flatten(listParts),
  };
}

/** Pre-C-906 path: decode changed rows, read the order with a project scan. */
function rescan(
  db: DatabaseSync,
  table: string,
  keys: readonly string[],
  project: ProjectId,
  cached: Cached<Rows> | undefined,
  scan: string,
  entityKey: string,
): Rows {
  if (!cached) {
    const entities = new Map<string, Entry>();
    for (const row of prepare(
      db,
      `SELECT ${entityKey} AS entity_key, doc FROM ${table} t WHERE project_id = ?`,
    ).all(project))
      entities.set(String(row.entity_key), {
        value: decodeEntity(table, String(row.doc)),
      });
    return {
      entities: Entities.of(entities),
      list: [...entities.values()].map((e) => e.value),
    };
  }
  const changes = new Map<string, Entry | null>();
  for (const row of changedRows(db, table, keys, project, cached.version))
    changes.set(
      String(row.entity_key),
      row.doc === null ? null : { value: decodeEntity(table, String(row.doc)) },
    );
  const entities = cached.value.entities.with(changes);
  const list = prepare(db, scan)
    .all(project)
    .map((row) => entities.get(String(row.entity_key))?.value);
  return { entities, list };
}
