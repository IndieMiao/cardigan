import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import {
  compareSortKeys,
  compareSqlValues,
  rowOrder,
} from "./snapshot-order.js";

const scan = (table: string) =>
  `SELECT json_array(t.id) AS entity_key, typeof(doc) FROM ${table} t WHERE project_id = ?`;

function table(db: DatabaseSync, name: string, suffix = "") {
  db.exec(`CREATE TABLE ${name} (project_id TEXT NOT NULL, id TEXT NOT NULL,
    grp TEXT, n INTEGER, doc TEXT NOT NULL, PRIMARY KEY (project_id, id))${suffix}`);
}

test("C-906 row order follows the index the planner picks", () => {
  const db = new DatabaseSync(":memory:");
  table(db, "plain");
  expect(rowOrder(db, scan("plain"), "p")).toMatchObject({
    columns: ["id"],
    descending: [false, false],
  });
  db.exec("CREATE INDEX plain_by_group ON plain (project_id, grp, n DESC)");
  const grouped = rowOrder(db, scan("plain"), "p");
  expect(grouped).toMatchObject({
    columns: ["grp", "n"],
    descending: [false, true, false],
  });
  expect(grouped?.signature).toContain("plain_by_group");
});

test("C-906 row order is unavailable when it cannot be reproduced exactly", () => {
  const db = new DatabaseSync(":memory:");
  table(db, "expression");
  db.exec(
    "CREATE INDEX expression_lower ON expression (project_id, lower(id))",
  );
  expect(rowOrder(db, scan("expression"), "p")).toBeUndefined();
  table(db, "nocase");
  db.exec("CREATE INDEX nocase_id ON nocase (project_id, id COLLATE NOCASE)");
  expect(rowOrder(db, scan("nocase"), "p")).toBeUndefined();
  table(db, "clustered", " WITHOUT ROWID");
  expect(rowOrder(db, scan("clustered"), "p")).toBeUndefined();
  db.exec(
    "CREATE TABLE unindexed (project_id TEXT NOT NULL, id TEXT NOT NULL, doc TEXT NOT NULL)",
  );
  expect(rowOrder(db, scan("unindexed"), "p")).toBeUndefined();
});

test("C-906 value comparison matches SQLite ORDER BY across storage classes and code points", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE v (x)");
  const values: unknown[] = [
    null,
    -3,
    0,
    1.5,
    2,
    10,
    "",
    "A",
    "a",
    "ab",
    "b",
    "\u00E9",
    "\u4E2D",
    "\uE000",
    "\uFFFF",
    "\u{1F600}",
    "\u{20000}",
    "a\u{1F600}",
    "a\uFFFF",
    "C-10",
    "C-9",
    new Uint8Array([0]),
    new Uint8Array([0, 1]),
    new Uint8Array([2]),
  ];
  const insert = db.prepare("INSERT INTO v VALUES (?)");
  for (const value of values)
    insert.run(value as Parameters<typeof insert.run>[0]);
  const sqlite = db
    .prepare("SELECT x FROM v ORDER BY x")
    .all()
    .map((row) => row.x);
  const ours = [...values].sort(compareSqlValues);
  expect(ours.map((v) => (v instanceof Uint8Array ? [...v] : v))).toEqual(
    sqlite.map((v) => (v instanceof Uint8Array ? [...v] : v)),
  );
  const order = { signature: "", columns: ["x"], descending: [true, false] };
  expect(compareSortKeys(order, ["a", 1], ["b", 0])).toBeGreaterThan(0);
  expect(compareSortKeys(order, ["a", 1], ["a", 2])).toBeLessThan(0);
});
