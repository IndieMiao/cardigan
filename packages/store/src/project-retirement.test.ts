import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Assignment,
  Card,
  CardId,
  Event,
  ProjectId,
} from "@cardigan/domain";
import { afterEach, beforeEach, expect, test } from "vitest";
import { defaultMigrationsDir, listMigrations } from "./migrate.js";
import {
  countProjectRows,
  deleteProjectRows,
  projectScopedTables,
} from "./project-retirement.js";
import { Store, type StoreTransactionContext } from "./store.js";

const NOW = "2026-12-19T00:00:00.000Z";
const doomed = "p-doomed" as ProjectId;
const kept = "p-kept" as ProjectId;
let dataDir: string;
let store: Store;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "cardigan-retire-"));
  store = Store.open({ dataDir });
  for (const id of [doomed, kept])
    expect(store.createProject({ id, name: id }).ok).toBe(true);
  seed(store, doomed);
  seed(store, kept);
});
afterEach(() => {
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const fictionalCard = (project: ProjectId, id: CardId) =>
  ({
    id,
    project_id: project,
    title: "Fictional card",
    goal: "Prove deletion",
    acceptance_criteria: [],
    source: { kind: "quote", text: "fictional" },
    out_of_scope: [],
    related_cards: [],
    repo: "example/repo",
    base_branch: "main",
    priority: 1,
    status: "todo",
    template: "dev",
    created_by: "human",
    created_at: NOW,
  }) as Card;

function seed(target: Store, project: ProjectId) {
  target.uow.run((tx) => {
    const card = fictionalCard(project, tx.ids.next(project, "card"));
    tx.cards.put(project, card);
    tx.assignments.put(project, {
      id: tx.ids.next(project, "assignment"),
      scope: "standing",
      role_id: "pm",
      role_version: 1,
      status: "active",
      runtime_state: "idle",
      machine_id: "local",
      runtime_ref: null,
      mcp_token_id: `${project}:pm`,
      created_at: NOW,
    } as Assignment);
    append(tx, project, card.id);
    tx.global_events.append({
      id: tx.global_ids.nextEventId(),
      seq: tx.global_ids.nextEventSequence(),
      type: "fictional_global",
      actor: { kind: "system" },
      payload: { project },
      created_at: NOW,
    });
  });
  target.issueToken({
    project_id: project,
    assignment_id: "A-1" as Assignment["id"],
    role: { role_version: 1, allowed_tools: ["whoami"] },
  });
}

function append(
  tx: StoreTransactionContext,
  project: ProjectId,
  card: CardId,
  seq = tx.ids.nextEventSequence(project, card),
) {
  const event: Event = {
    id: tx.ids.nextEventId(),
    seq,
    card_id: card,
    type: "comment_added",
    actor: { kind: "system", project_id: project },
    payload: {},
    created_at: NOW,
  };
  tx.events.append(project, event);
}

const remove = (target: Store, project: ProjectId) =>
  target.uow.run(() => deleteProjectRows(target.database, project, NOW));

const globalEvents = (target: Store) =>
  Number(
    target.database.prepare("SELECT COUNT(*) AS n FROM global_events").get()?.n,
  );

test("deleting a project removes every row naming it and nothing else", () => {
  const before = countProjectRows(store.database, kept);
  const audit = globalEvents(store);
  expect(countProjectRows(store.database, doomed).length).toBeGreaterThan(5);

  const result = remove(store, doomed);

  expect(result.deleted.map((d) => d.table)).toEqual(
    expect.arrayContaining(["cards", "assignments", "events", "tokens"]),
  );
  expect(countProjectRows(store.database, doomed)).toEqual([]);
  expect(store.getProject(doomed)).toBeUndefined();
  expect(countProjectRows(store.database, kept)).toEqual(before);
  expect(globalEvents(store)).toBe(audit);
  // Every column a project can be named by is covered.
  for (const { table, columns } of projectScopedTables(store.database))
    for (const column of columns)
      expect(
        store.database
          .prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${column}" = ?`)
          .get(doomed)?.n,
        `${table}.${column}`,
      ).toBe(0);
});

test("a server still holding the project forgets it and cannot write it back", () => {
  // The running server: its own connection, caches warmed on the project.
  const server = Store.open({ dataDir });
  try {
    const warmed = server.uow.read((tx) => ({
      cards: tx.cards.list(doomed).length,
      events: tx.events.listAfter(doomed, "C-1" as CardId, 0).length,
    }));
    expect(warmed).toEqual({ cards: 1, events: 1 });

    remove(store, doomed);

    expect(
      server.uow.read((tx) => ({
        cards: tx.cards.list(doomed).length,
        events: tx.events.listAfter(doomed, "C-1" as CardId, 0).length,
      })),
    ).toEqual({ cards: 0, events: 0 });
    // Late writes from the old in-memory view leave nothing behind; a new
    // number cannot even be allocated for the deleted project.
    expect(() => seed(server, doomed)).toThrow();
    server.uow.run((tx) => {
      tx.cards.put(doomed, fictionalCard(doomed, "C-9" as CardId));
      append(tx, doomed, "C-9" as CardId, 9);
    });
    expect(countProjectRows(store.database, doomed)).toEqual([]);
    expect(countProjectRows(server.database, kept).length).toBeGreaterThan(5);
    seed(server, kept);
    expect(
      server.uow.read((tx) => tx.cards.list(kept).map((c) => c.id)),
    ).toEqual(["C-1", "C-2"]);
  } finally {
    server.close();
  }
});

test("a project created again with the same id starts empty and writes normally", () => {
  remove(store, doomed);
  expect(store.createProject({ id: doomed, name: "again" }).ok).toBe(true);
  seed(store, doomed);
  expect(
    store.uow.read((tx) => tx.cards.list(doomed).map((c) => c.id)),
  ).toEqual(["C-1"]);
});

test("archiving keeps the data and hides the project from the list until restored", () => {
  expect(store.setProjectArchived(doomed, NOW)).toMatchObject({
    ok: true,
    value: { id: doomed, archived_at: NOW },
  });
  expect(store.listProjects().map((p) => p.id)).toEqual([kept]);
  expect(
    store.listProjects({ includeArchived: true }).map((p) => p.id),
  ).toEqual([doomed, kept]);
  expect(store.getProject(doomed)?.archived_at).toBe(NOW);
  expect(countProjectRows(store.database, doomed).length).toBeGreaterThan(5);

  expect(store.setProjectArchived(doomed, null).ok).toBe(true);
  expect(store.listProjects().map((p) => p.id)).toEqual([doomed, kept]);
  expect(store.getProject(doomed)).not.toHaveProperty("archived_at");
  expect(store.setProjectArchived("p-none" as ProjectId, NOW).ok).toBe(false);
});

test("revoking a project's Tokens leaves other projects' Tokens alone", () => {
  expect(store.revokeProjectTokens(doomed)).toBe(1);
  expect(store.revokeProjectTokens(doomed)).toBe(0);
  expect(
    store.database
      .prepare(
        "SELECT project_id FROM tokens WHERE revoked_at IS NULL ORDER BY project_id",
      )
      .all()
      .map((row) => row.project_id),
  ).toEqual([kept]);
});

test("a table added by a later migration is guarded too", () => {
  remove(store, doomed);
  store.close();
  const migrations = join(dataDir, "migrations");
  mkdirSync(migrations);
  for (const m of listMigrations(defaultMigrationsDir))
    writeFileSync(
      join(migrations, `${String(m.version).padStart(4, "0")}_${m.name}.sql`),
      m.sql,
    );
  writeFileSync(
    join(migrations, "1999999999999_fictional_table.sql"),
    "CREATE TABLE fictional_rows (project_id TEXT NOT NULL, value TEXT);",
  );
  store = Store.open({ dataDir, migrationsDir: migrations });
  const insert = store.database.prepare(
    "INSERT INTO fictional_rows VALUES (?, 'x')",
  );
  insert.run(doomed);
  insert.run(kept);
  expect(
    store.database
      .prepare("SELECT project_id FROM fictional_rows")
      .all()
      .map((r) => r.project_id),
  ).toEqual([kept]);
});

test("device registrations lose the project; one left with none is disabled", () => {
  const add = store.database.prepare(
    "INSERT INTO machine_devices (machine, type, device, status, projects, init_project, discovered_at, updated_at) VALUES (?, 'android', ?, ?, ?, ?, ?, ?)",
  );
  add.run("m1", "d1", "enabled", JSON.stringify([doomed]), null, NOW, NOW);
  add.run(
    "m1",
    "d2",
    "enabled",
    JSON.stringify([doomed, kept]),
    null,
    NOW,
    NOW,
  );
  add.run("m1", "d3", "initializing", "[]", doomed, NOW, NOW);
  add.run("m1", "d4", "enabled", JSON.stringify([kept]), null, NOW, NOW);

  expect(remove(store, doomed).devices).toBe(3);
  expect(
    store.database
      .prepare(
        "SELECT device, status, projects, init_project FROM machine_devices ORDER BY device",
      )
      .all()
      .map((r) => ({ ...r })),
  ).toEqual([
    { device: "d1", status: "disabled", projects: "[]", init_project: null },
    {
      device: "d2",
      status: "enabled",
      projects: JSON.stringify([kept]),
      init_project: null,
    },
    {
      device: "d3",
      status: "failed",
      projects: "[]",
      init_project: null,
    },
    {
      device: "d4",
      status: "enabled",
      projects: JSON.stringify([kept]),
      init_project: null,
    },
  ]);
});

test("other projects' new events stay visible when the deleted project held the newest rowids", () => {
  const server = Store.open({ dataDir });
  const list = () =>
    server.uow.read((tx) =>
      tx.events.listAfter(kept, "C-1" as CardId, 0).map((e) => e.seq),
    );
  try {
    expect(list()).toEqual([1]);
    // The doomed project writes last, so it owns the highest rowids.
    store.uow.run((tx) => {
      for (let i = 0; i < 5; i++) append(tx, doomed, "C-1" as CardId);
    });
    expect(list()).toEqual([1]);
    remove(store, doomed);
    store.uow.run((tx) => {
      append(tx, kept, "C-1" as CardId);
      append(tx, kept, "C-1" as CardId);
    });
    // The running server's log sees them, same as a fresh connection.
    expect(list()).toEqual([1, 2, 3]);
    const fresh = Store.open({ dataDir });
    try {
      expect(
        fresh.uow.read((tx) =>
          tx.events.listAfter(kept, "C-1" as CardId, 0).map((e) => e.seq),
        ),
      ).toEqual([1, 2, 3]);
    } finally {
      fresh.close();
    }
  } finally {
    server.close();
  }
});

test("guards are rebuilt for a table rebuilt by a later migration", () => {
  remove(store, doomed);
  store.close();
  const migrations = join(dataDir, "migrations");
  mkdirSync(migrations);
  for (const m of listMigrations(defaultMigrationsDir))
    writeFileSync(
      join(migrations, `${String(m.version).padStart(4, "0")}_${m.name}.sql`),
      m.sql,
    );
  writeFileSync(
    join(migrations, "1999999999999_rebuild_table.sql"),
    [
      "ALTER TABLE card_favorites RENAME TO card_favorites_old;",
      "CREATE TABLE card_favorites AS SELECT * FROM card_favorites_old;",
      "DROP TABLE card_favorites_old;",
    ].join("\n"),
  );
  store = Store.open({ dataDir, migrationsDir: migrations });
  expect(
    store.database
      .prepare(
        "SELECT tbl_name FROM sqlite_master WHERE name = 'deleted_project_guard_card_favorites'",
      )
      .get()?.tbl_name,
  ).toBe("card_favorites");
});
