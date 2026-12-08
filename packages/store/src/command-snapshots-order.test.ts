import { type DatabaseSync, StatementSync } from "node:sqlite";
import type { ProjectId } from "@cardigan/domain";
import { afterEach, expect, test, vi } from "vitest";
import { decodeEntity } from "./decode-entity.js";
import { snapshotTables } from "./snapshot-migration.js";
import { rowOrder } from "./snapshot-order.js";
import { Store } from "./store.js";
import { project_id, withTempStore } from "./test-support.js";

afterEach(() => vi.restoreAllMocks());

/** Real databases and hundreds of commits; generous for slow CI workers. */
const slow = { timeout: 30_000 };

/** Tables whose list() is served by snapshots (events keep their own path). */
const tables = Object.keys(snapshotTables).filter(
  (t) => t !== "events" && t !== "project_preferences",
);
const otherProject = "p-other" as ProjectId;

/** Deterministic PRNG so a failure reproduces. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)] as T,
    chance: (p: number) => next() < p,
  };
}
type Rng = ReturnType<typeof random>;

// Sort columns deliberately collide (rowid tie-breaks), mix code points whose
// UTF-16 and UTF-8 orders differ, and include NULLs.
const groups = [
  "c-1",
  "c-10",
  "c-9",
  "c-\u00E9",
  "c-\uFFFF",
  "c-\u{1F600}",
  "C-2",
];
const parentCards = ["C-p1", "C-p2", "C-p3"];
const parentAssignments = ["A-p1", "A-p2", "A-p3"];

/** Non-key columns per table, freshly drawn. */
function fields(
  table: string,
  rng: Rng,
  serial: number,
): Record<string, unknown> {
  switch (table) {
    case "work_items":
      return { card_id: rng.pick(groups) };
    case "assignments":
      return {
        machine_id: "local",
        mcp_token_id: `tok-${serial}`,
        last_mcp_activity_at: rng.chance(0.3)
          ? null
          : `2026-01-0${1 + rng.int(3)}T00:00:00Z`,
      };
    case "runs":
      return {
        assignment_id: rng.pick(parentAssignments),
        trigger_event_id: `ev-${serial}`,
      };
    case "timeline":
      return { card_id: rng.pick(parentCards), event_seq: rng.int(4) };
    case "deliveries":
      return { work_item_id: rng.pick(groups) };
    case "reviews":
      return { delivery_id: rng.pick(groups) };
    case "attachments":
      return { sha256: rng.pick(groups) };
    case "cursors":
      return { acked_seq: rng.int(10) };
    default:
      return {};
  }
}

function keyValues(table: string, rng: Rng): Record<string, unknown> {
  const keys = snapshotTables[table] ?? [];
  const id = `${rng.pick(["X-", "x-", "X-\u{1F600}", "X-\uFFFF"])}${rng.int(40)}`;
  switch (table) {
    case "roles":
      return { role_id: rng.pick(groups), role_version: rng.int(5) };
    case "card_templates":
      return { template_id: rng.pick(groups), version: 1 + rng.int(5) };
    case "cursors":
      return {
        assignment_id: rng.pick(parentAssignments),
        card_id: rng.chance(0.2) ? "" : rng.pick(groups),
      };
    default:
      return Object.fromEntries(keys.map((k) => [k, id]));
  }
}

function insert(
  db: DatabaseSync,
  table: string,
  project: string,
  row: Record<string, unknown>,
  mode: "OR IGNORE" | "OR REPLACE",
) {
  const columns = ["project_id", ...Object.keys(row)];
  db.prepare(
    `INSERT ${mode} INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  ).run(project, ...(Object.values(row) as never[]));
}

function existing(db: DatabaseSync, table: string, project: string, rng: Rng) {
  const keys = snapshotTables[table] ?? [];
  const rows = db
    .prepare(
      `SELECT ${keys.join(", ")} FROM ${table} WHERE project_id = ? ORDER BY rowid`,
    )
    .all(project);
  // Parents referenced by foreign keys stay put.
  const free = rows.filter(
    (row) =>
      !(table === "cards" && parentCards.includes(String(row.id))) &&
      !(table === "assignments" && parentAssignments.includes(String(row.id))),
  );
  return free.length ? rng.pick(free) : undefined;
}

let serial = 0;
/** One random write: insert, doc-only update, sort-column move, replace (new rowid) or delete. */
function mutate(
  db: DatabaseSync,
  rng: Rng,
  project: string,
  table = rng.pick(tables),
) {
  const keys = snapshotTables[table] ?? [];
  serial++;
  const doc = (key: Record<string, unknown>) =>
    JSON.stringify({
      key,
      serial,
      id: String(Object.values(key)[0]),
      machine_id: "local",
    });
  // Template versions are append-only: no in-place updates.
  const op = table === "card_templates" ? rng.pick([0, 3, 4]) : rng.int(5);
  const target = op === 0 ? undefined : existing(db, table, project, rng);
  if (!target) {
    const key = keyValues(table, rng);
    insert(
      db,
      table,
      project,
      { ...key, ...fields(table, rng, serial), doc: doc(key) },
      "OR IGNORE",
    );
    return;
  }
  const key = Object.fromEntries(keys.map((k) => [k, target[k]]));
  const where = `project_id = ? AND ${keys.map((k) => `${k} = ?`).join(" AND ")}`;
  const args = [project, ...keys.map((k) => target[k])] as never[];
  if (op === 1)
    db.prepare(`UPDATE ${table} SET doc = ? WHERE ${where}`).run(
      doc(key),
      ...args,
    );
  else if (op === 2) {
    const moved = fields(table, rng, serial);
    delete moved.mcp_token_id;
    delete moved.trigger_event_id;
    const sets = [...Object.keys(moved), "doc"]
      .map((c) => `${c} = ?`)
      .join(", ");
    db.prepare(`UPDATE ${table} SET ${sets} WHERE ${where}`).run(
      ...(Object.values(moved) as never[]),
      doc(key),
      ...args,
    );
  } else if (op === 3)
    insert(
      db,
      table,
      project,
      { ...key, ...fields(table, rng, serial), doc: doc(key) },
      "OR REPLACE",
    );
  else db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...args);
}

/** The full rebuild: what the repository's plain project scan returns. */
function scanned(db: DatabaseSync, table: string, project: string) {
  return db
    .prepare(`SELECT doc FROM ${table} WHERE project_id = ?`)
    .all(project)
    .map((row) => decodeEntity(table, String(row.doc)));
}

function listOf(tx: unknown, table: string, project: ProjectId) {
  return (
    (tx as Record<string, { list(p: ProjectId): unknown[] }>)[table]?.list(
      project,
    ) ?? []
  );
}

function snapshot(store: Store, table: string, project: ProjectId) {
  return store.uow.read((tx) => listOf(tx, table, project));
}

function seedParents(db: DatabaseSync) {
  for (const project of [project_id, otherProject]) {
    for (const id of parentCards)
      insert(
        db,
        "cards",
        project,
        { id, doc: JSON.stringify({ id }) },
        "OR IGNORE",
      );
    for (const id of parentAssignments)
      insert(
        db,
        "assignments",
        project,
        {
          id,
          machine_id: "local",
          mcp_token_id: `tok-${id}`,
          doc: JSON.stringify({ id, machine_id: "local" }),
        },
        "OR IGNORE",
      );
  }
}

/** Every incremental snapshot equals the full rebuild, item by item and in order. */
function expectAllMatch(store: Store, db: DatabaseSync) {
  for (const project of [project_id, otherProject])
    for (const table of tables)
      expect(snapshot(store, table, project), `${table} ${project}`).toEqual(
        scanned(db, table, project),
      );
}

test(
  "C-906 every snapshot table keeps its order through the index path, not the fallback",
  slow,
  () => {
    withTempStore((store) => {
      for (const table of tables) {
        const key = `json_array(${(snapshotTables[table] ?? []).map((k) => `t.${k}`).join(",")})`;
        expect(
          rowOrder(
            store.database,
            `SELECT ${key} AS entity_key, typeof(doc) FROM ${table} t WHERE project_id = ?`,
            project_id,
          ),
          table,
        ).toBeDefined();
      }
    });
  },
);

test(
  "C-906 incremental snapshots match the full rebuild through inserts, updates, moves, replaces, deletes and rollbacks",
  slow,
  () => {
    withTempStore((store, dataDir) => {
      const writer = Store.open({ dataDir });
      try {
        const db = writer.database;
        seedParents(db);
        const rng = random(906);
        expectAllMatch(store, store.database);
        for (let round = 0; round < 120; round++) {
          // Several writes accumulate between reads; rows arrive out of order.
          const writes = 1 + rng.int(6);
          db.exec("BEGIN");
          for (let i = 0; i < writes; i++)
            mutate(db, rng, rng.chance(0.85) ? project_id : otherProject);
          db.exec("COMMIT");
          if (rng.chance(0.15)) {
            // A rolled-back local write must not leak into the committed order.
            expect(() =>
              store.uow.run((tx) => {
                mutate(store.database, rng, project_id);
                for (const table of tables)
                  expect(listOf(tx, table, project_id)).toEqual(
                    scanned(store.database, table, project_id),
                  );
                throw new Error("rollback");
              }),
            ).toThrow("rollback");
          }
          if (rng.chance(0.7)) expectAllMatch(store, store.database);
        }
        expectAllMatch(store, store.database);
        // A fresh full rebuild agrees with the incrementally maintained one.
        const fresh = Store.open({ dataDir });
        try {
          for (const table of tables)
            expect(snapshot(fresh, table, project_id)).toEqual(
              snapshot(store, table, project_id),
            );
        } finally {
          fresh.close();
        }
      } finally {
        writer.close();
      }
    });
  },
);

test(
  "C-906 incremental rebuilds read only changed rows, never the whole project",
  slow,
  () => {
    withTempStore((store, dataDir) => {
      const writer = Store.open({ dataDir });
      try {
        seedParents(writer.database);
        const rng = random(7);
        for (let i = 0; i < 200; i++) mutate(writer.database, rng, project_id);
        for (const table of tables) snapshot(store, table, project_id);
        const executed: string[] = [];
        const all = StatementSync.prototype.all;
        vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (
          this: StatementSync,
          ...args
        ) {
          executed.push(this.sourceSQL);
          return all.apply(this, args);
        });
        const parse = vi.spyOn(JSON, "parse");
        writer.database
          .prepare(
            "UPDATE timeline SET event_seq = event_seq + 1, doc = ? WHERE rowid = (SELECT MAX(rowid) FROM timeline)",
          )
          .run(JSON.stringify({ moved: true }));
        parse.mockClear();
        expect(snapshot(store, "timeline", project_id)).toEqual(
          scanned(store.database, "timeline", project_id),
        );
        const reads = executed.filter((sql) =>
          /\bFROM timeline t WHERE project_id = \?/.test(sql),
        );
        expect(reads.filter((sql) => !sql.startsWith("EXPLAIN"))).toEqual([]);
        expect(
          executed.some((sql) => sql.includes("FROM command_rows c")),
        ).toBe(true);
        // One changed row decoded by the snapshot (the comparison scan parses the rest).
        expect(
          parse.mock.calls.filter(([text]) => String(text).includes('"moved"')),
        ).toHaveLength(2);
      } finally {
        writer.close();
      }
    });
  },
);

/** Snapshots follow revisions: an index change alone does not move one. */
function touch(db: DatabaseSync) {
  for (const table of ["work_items", "timeline"])
    db.exec(
      `UPDATE ${table} SET doc = doc WHERE rowid = (SELECT MIN(rowid) FROM ${table} WHERE project_id = '${project_id}')`,
    );
}

test(
  "C-906 a planner switch to another index, or to an order we cannot reproduce, still matches the full rebuild",
  slow,
  () => {
    withTempStore((store, dataDir) => {
      const writer = Store.open({ dataDir });
      try {
        const db = writer.database;
        seedParents(db);
        const rng = random(42);
        for (let i = 0; i < 150; i++) mutate(db, rng, project_id);
        expectAllMatch(store, store.database);
        // The newest index wins without statistics: first a reproducible one…
        db.exec(
          "CREATE INDEX test_work_items_desc ON work_items (project_id, card_id DESC, id)",
        );
        touch(db);
        for (let i = 0; i < 30; i++) mutate(db, rng, project_id);
        expectAllMatch(store, store.database);
        // …then an expression order, served by the scan fallback.
        db.exec(
          "CREATE INDEX test_work_items_lower ON work_items (project_id, lower(card_id))",
        );
        db.exec(
          "CREATE INDEX test_timeline_lower ON timeline (project_id, lower(card_id))",
        );
        touch(db);
        for (let i = 0; i < 30; i++) mutate(db, rng, project_id);
        expectAllMatch(store, store.database);
        // Dropping them returns to the original indexes.
        db.exec(
          "DROP INDEX test_work_items_desc; DROP INDEX test_work_items_lower; DROP INDEX test_timeline_lower",
        );
        touch(db);
        for (let i = 0; i < 30; i++) mutate(db, rng, project_id);
        expectAllMatch(store, store.database);
        // VACUUM renumbers rowids (the tie-breaker) without firing triggers.
        db.exec("VACUUM");
        touch(db);
        expectAllMatch(store, store.database);
      } finally {
        writer.close();
      }
    });
  },
);

test(
  "C-906 long chains of single-row rebuilds stay equal to the full rebuild across layer flattening",
  slow,
  () => {
    withTempStore((store, dataDir) => {
      const writer = Store.open({ dataDir });
      try {
        const db = writer.database;
        seedParents(db);
        const rng = random(2026);
        // Hundreds of tiny commits: skip fsync on this test-only connection.
        db.exec("PRAGMA synchronous = OFF");
        const add = db.prepare(
          "INSERT INTO timeline (project_id, id, card_id, event_seq, doc) VALUES (?, ?, ?, ?, ?)",
        );
        const drop = db.prepare(
          "DELETE FROM timeline WHERE project_id = ? AND id = ?",
        );
        const check = () =>
          expect(snapshot(store, "timeline", project_id)).toEqual(
            scanned(db, "timeline", project_id),
          );
        check();
        // Far more distinct single-row rebuilds than the 256-entry change layer holds.
        const ids: string[] = [];
        for (let round = 0; round < 700; round++) {
          if (round % 3 === 2) {
            const [id] = ids.splice(rng.int(ids.length), 1);
            drop.run(project_id, id ?? "");
          } else {
            const id = `T-${rng.int(1_000_000)}-${round}`;
            ids.push(id);
            add.run(
              project_id,
              id,
              rng.pick(parentCards),
              rng.int(5),
              JSON.stringify({ id, round }),
            );
          }
          if (round % 50 === 0) check();
          else snapshot(store, "timeline", project_id);
        }
        check();
      } finally {
        writer.close();
      }
    });
  },
);
