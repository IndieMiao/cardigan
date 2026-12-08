import type { DatabaseSync } from "node:sqlite";
import { prepare } from "./statements.js";

/**
 * C-906: the order SQLite iterates `SELECT … FROM <table> t WHERE project_id = ?`
 * in, expressed as sort keys a snapshot can maintain without rescanning the
 * table. SQLite walks the index the planner chose, so rows come back ordered
 * by that index's key columns and then by rowid (every index entry ends with
 * the rowid). `undefined` means the order cannot be reproduced exactly here
 * (unrecognized plan, expression or non-BINARY key, WITHOUT ROWID table); the
 * caller then keeps reading the order from SQLite.
 */
export interface RowOrder {
  /** Changes whenever the planner picks a different index or the schema changes. */
  readonly signature: string;
  /** Plain table columns after `project_id`, in index order. */
  readonly columns: readonly string[];
  /** Per sort key (columns, then rowid). */
  readonly descending: readonly boolean[];
}

export type SortKey = readonly unknown[];

export function rowOrder(
  db: DatabaseSync,
  scan: string,
  project: string,
): RowOrder | undefined {
  const plan = prepare(db, `EXPLAIN QUERY PLAN ${scan}`).all(project);
  const detail = plan.length === 1 ? String(plan[0]?.detail) : "";
  const index =
    /^SEARCH t USING (?:COVERING )?INDEX (\S+) \(project_id=\?\)$/.exec(
      detail,
    )?.[1];
  if (!index) return undefined;
  const info = prepare(
    db,
    "SELECT cid, name, desc, coll, key FROM pragma_index_xinfo(?) ORDER BY seqno",
  ).all(index);
  const keys = info.filter((c) => Number(c.key) === 1);
  const auxiliary = info.filter((c) => Number(c.key) !== 1);
  // Only a rowid table's index ends with exactly the rowid (cid -1).
  if (auxiliary.length !== 1 || Number(auxiliary[0]?.cid) !== -1)
    return undefined;
  if (keys[0]?.name !== "project_id") return undefined;
  const rest = keys.slice(1);
  if (
    rest.some(
      (c) =>
        Number(c.cid) < 0 ||
        typeof c.name !== "string" ||
        String(c.coll).toUpperCase() !== "BINARY",
    )
  )
    return undefined;
  const columns = rest.map((c) => String(c.name));
  const descending = [...rest.map((c) => Number(c.desc) === 1), false];
  // Any schema change starts over: an index added or dropped, a table rebuilt
  // by a migration, or VACUUM (renumbers rowids without firing triggers).
  const schema = prepare(db, "PRAGMA schema_version").get()?.schema_version;
  return {
    signature: JSON.stringify([schema, index, columns, descending]),
    columns,
    descending,
  };
}

/** SQLite's storage-class order: NULL, numbers, TEXT (BINARY), BLOB. */
function storageClass(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number" || typeof value === "bigint") return 1;
  if (typeof value === "string") return 2;
  return 3;
}

/**
 * BINARY compares UTF-8 bytes, i.e. code points. JavaScript compares UTF-16
 * units, which puts U+E000–U+FFFF after supplementary characters; remap so
 * surrogates sort last.
 */
function unitWeight(unit: number): number {
  if (unit < 0xd800) return unit;
  return unit < 0xe000 ? unit + 0x2000 : unit - 0x800;
}

function compareText(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return unitWeight(x) - unitWeight(y);
  }
  return a.length - b.length;
}

export function compareSqlValues(a: unknown, b: unknown): number {
  const ca = storageClass(a);
  const cb = storageClass(b);
  if (ca !== cb) return ca - cb;
  switch (ca) {
    case 0:
      return 0;
    case 1:
      return (a as number) < (b as number)
        ? -1
        : (a as number) > (b as number)
          ? 1
          : 0;
    case 2:
      return compareText(a as string, b as string);
    default:
      return Buffer.compare(a as Uint8Array, b as Uint8Array);
  }
}

export function compareSortKeys(
  order: RowOrder,
  a: SortKey,
  b: SortKey,
): number {
  for (let i = 0; i < order.descending.length; i++) {
    const c = compareSqlValues(a[i], b[i]);
    if (c !== 0) return order.descending[i] ? -c : c;
  }
  return 0;
}
