import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createMember } from "@cardigan/domain";
import { migrateEmployeeNames } from "./employee-migration.js";
import {
  createGlobalIdAllocator,
  createGlobalRepositories,
} from "./employees.js";
import {
  ID_FORMAT_MIGRATION_NAME,
  migrateReadableIdFormat,
} from "./id-format-migration.js";
import { seedLocalMachine } from "./machines.js";
import {
  migrateOperatorHumanActions,
  OPERATOR_ACTIONS_MIGRATION_NAME,
} from "./operator-action-migration.js";
import { migrateCardPriorities } from "./priority-migration.js";
import {
  backfillProjectCodes,
  PROJECT_CODES_MIGRATION_NAME,
} from "./project-codes.js";
import {
  hasDeletedProjects,
  installDeletedProjectGuards,
} from "./project-retirement.js";
import { installSnapshotTriggers } from "./snapshot-migration.js";
import {
  seedCardTemplates,
  seedDesignTemplate,
  seedStoryTemplates,
  seedUiTemplates,
} from "./templates.js";

/** Directory shipped next to the compiled package: `packages/store/migrations`. */
export const defaultMigrationsDir = fileURLToPath(
  new URL("../migrations/", import.meta.url),
);

export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
}

export interface MigrationFile {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

// New files use Date.now() instead of reserving the next four-digit slot.
// Four-digit filenames and their schema_version rows remain unchanged.
const MIGRATION_FILE = /^(\d{4}|[1-9]\d{12})_([a-z0-9_]+)\.sql$/;

/**
 * Apply every migration that `schema_version` does not list yet, in version
 * order, each in its own transaction. Running it twice is a no-op.
 */
export function migrate(
  db: DatabaseSync,
  migrationsDir: string = defaultMigrationsDir,
  now: () => string = () => new Date().toISOString(),
): AppliedMigration[] {
  const migrations = listMigrations(migrationsDir);
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_version (" +
      "version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
  );
  const applied = new Set(
    db
      .prepare("SELECT version FROM schema_version")
      .all()
      .map((row) => Number(row.version)),
  );

  const newlyApplied: AppliedMigration[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.version)) {
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      // Another opener may have applied this version while we waited for the
      // write lock. The initial snapshot is only a fast path for old versions.
      if (
        db
          .prepare("SELECT 1 FROM schema_version WHERE version = ?")
          .get(migration.version)
      ) {
        db.exec("COMMIT");
        continue;
      }
      db.exec(migration.sql);
      if (migration.version === 10 && migration.name === "employee_assignment")
        migrateEmployeeNames(db, now());
      if (migration.version === 11 && migration.name === "card_templates")
        for (const row of db
          .prepare(
            "SELECT id FROM projects UNION SELECT project_id AS id FROM cards",
          )
          .all())
          seedCardTemplates(db, String(row.id));
      if (migration.version === 15 && migration.name === "members") {
        const effect = createMember(
          [],
          { kind: "human" },
          {
            name: "所有者",
            title: "所有者",
            role: "owner",
          },
          { clock: { now }, ids: createGlobalIdAllocator(db) },
        );
        if (!effect.ok) throw new Error(effect.error.message);
        // C-986: written with this version's columns; the member repository
        // targets the current schema, which later migrations change.
        const owner = effect.value.data;
        db.prepare(
          "INSERT INTO members (id, role, status, doc) VALUES (?, ?, ?, ?)",
        ).run(owner.id, owner.role, owner.status, JSON.stringify(owner));
        for (const event of effect.value.events)
          createGlobalRepositories(db, "write").global_events.append({
            ...event,
            actor: { kind: "system" },
            payload: {
              member: { ...owner },
              reason: "owner_identity_migration",
            },
          });
      }
      if (migration.version === 17 && migration.name === "command_snapshots")
        installSnapshotTriggers(db);
      if (migration.name === ID_FORMAT_MIGRATION_NAME)
        migrateReadableIdFormat(db);
      if (migration.version === 19 && migration.name === "card_priorities")
        migrateCardPriorities(db);
      if (migration.version === 21 && migration.name === "design_template")
        seedDesignTemplate(db);
      if (migration.name === "story_template") seedStoryTemplates(db);
      if (migration.name === PROJECT_CODES_MIGRATION_NAME)
        backfillProjectCodes(db);
      if (migration.name === OPERATOR_ACTIONS_MIGRATION_NAME)
        migrateOperatorHumanActions(db);
      if (migration.version === 39 && migration.name === "ui_template")
        seedUiTemplates(db);
      if (migration.version === 26 && migration.name === "machine_registry")
        for (const row of db
          .prepare(
            "SELECT id FROM projects UNION SELECT project_id AS id FROM assignments UNION SELECT project_id AS id FROM cards",
          )
          .all())
          seedLocalMachine(db, String(row.id), now());
      db.prepare(
        "INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    newlyApplied.push({ version: migration.version, name: migration.name });
  }
  // C-1046: tables added, renamed or rebuilt since a project was deleted
  // get correct guards.
  if (newlyApplied.length && hasDeletedProjects(db)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      installDeletedProjectGuards(db, { rebuild: true });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return newlyApplied;
}

/** Migration files on disk, sorted by version; anything else is ignored. */
export function listMigrations(migrationsDir: string): MigrationFile[] {
  const migrations: MigrationFile[] = [];
  const filesByVersion = new Map<number, string>();
  for (const entry of readdirSync(migrationsDir)) {
    const match = MIGRATION_FILE.exec(entry);
    if (match === null) {
      continue;
    }
    const version = Number(match[1]);
    const previous = filesByVersion.get(version);
    if (previous !== undefined) {
      throw new Error(
        `Duplicate migration version ${match[1]}: ${previous} and ${entry}. Choose a fresh version for the unpublished migration.`,
      );
    }
    filesByVersion.set(version, entry);
    migrations.push({
      version,
      name: match[2] ?? entry,
      sql: readFileSync(join(migrationsDir, entry), "utf8"),
    });
  }
  return migrations.sort((a, b) => a.version - b.version);
}
