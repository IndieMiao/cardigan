import type { DatabaseSync } from "node:sqlite";
import type { ProjectId } from "@cardigan/domain";
import { prepare } from "./statements.js";

/**
 * C-1046: removing one project from the database (`cardigan project delete`).
 * Every table with a `project_id` or `project` column is project data; the
 * projects row goes too. Rows of other projects and the global audit
 * (`global_events`, which has no project column) stay. The id is appended to
 * `deleted_projects`, and guard triggers then drop any insert for it, so a
 * running server that still holds the project in memory cannot write its
 * rows back. Creating a project with the same id lifts the guard.
 */

export interface ProjectRowCount {
  readonly table: string;
  readonly rows: number;
}

export interface ProjectRowsDeletion {
  readonly deleted: readonly ProjectRowCount[];
  /** Device registrations whose project list lost this project. */
  readonly devices: number;
}

const PROJECT_COLUMNS = ["project_id", "project"];
const EXCLUDED = new Set(["projects", "deleted_projects"]);
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Tables holding project rows, with the column(s) naming the project. */
export function projectScopedTables(
  db: DatabaseSync,
): { readonly table: string; readonly columns: readonly string[] }[] {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => String(row.name))
    .filter((table) => !EXCLUDED.has(table))
    .flatMap((table) => {
      const columns = db
        .prepare("SELECT name FROM pragma_table_info(?)")
        .all(table)
        .map((row) => String(row.name))
        .filter((name) => PROJECT_COLUMNS.includes(name));
      return columns.length ? [{ table, columns }] : [];
    });
}

const where = (columns: readonly string[]) =>
  columns.map((column) => `${quote(column)} = ?`).join(" OR ");

/** Non-empty tables of the project, by table name. */
export function countProjectRows(
  db: DatabaseSync,
  project: ProjectId,
): ProjectRowCount[] {
  return projectScopedTables(db).flatMap(({ table, columns }) => {
    const rows = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${quote(table)} WHERE ${where(columns)}`,
        )
        .get(...columns.map(() => project))?.n ?? 0,
    );
    return rows ? [{ table, rows }] : [];
  });
}

/**
 * One guard per project table: an insert naming a deleted project that is
 * not registered again is skipped (`RAISE(IGNORE)`). Installed by the first
 * deletion and again after later migrations, so new tables are covered too.
 */
export function installDeletedProjectGuards(db: DatabaseSync): number {
  let installed = 0;
  for (const { table, columns } of projectScopedTables(db)) {
    const name = `deleted_project_guard_${table}`;
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?",
        )
        .get(name)
    )
      continue;
    const deleted = columns
      .map(
        (column) =>
          `(EXISTS (SELECT 1 FROM deleted_projects WHERE id = NEW.${quote(column)}) AND NOT EXISTS (SELECT 1 FROM projects WHERE id = NEW.${quote(column)}))`,
      )
      .join(" OR ");
    db.exec(
      `CREATE TRIGGER ${quote(name)} BEFORE INSERT ON ${quote(table)} WHEN ${deleted} BEGIN SELECT RAISE(IGNORE); END`,
    );
    installed++;
  }
  return installed;
}

/** True once any project was deleted (the guards are then in place). */
export function hasDeletedProjects(db: DatabaseSync): boolean {
  return (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deleted_projects'",
      )
      .get() !== undefined &&
    db.prepare("SELECT 1 FROM deleted_projects LIMIT 1").get() !== undefined
  );
}

/** Deletions recorded after `seq`, oldest first. */
export function deletedProjectsAfter(
  db: DatabaseSync,
  seq: number,
): { readonly seq: number; readonly id: ProjectId }[] {
  return prepare(
    db,
    "SELECT seq, id FROM deleted_projects WHERE seq > ? ORDER BY seq",
  )
    .all(seq)
    .map((row) => ({ seq: Number(row.seq), id: String(row.id) as ProjectId }));
}

/**
 * Delete the project and all its rows. Call inside a write transaction (the
 * caller adds its audit event to the same one). Foreign keys are checked at
 * commit, when every referencing row of the project is gone as well.
 */
export function deleteProjectRows(
  db: DatabaseSync,
  project: ProjectId,
  at: string,
): ProjectRowsDeletion {
  if (!project) throw new Error("project id required");
  db.exec("PRAGMA defer_foreign_keys = ON");
  db.prepare("DELETE FROM projects WHERE id = ?").run(project);
  db.prepare("INSERT INTO deleted_projects (id, deleted_at) VALUES (?, ?)").run(
    project,
    at,
  );
  installDeletedProjectGuards(db);
  const tables = projectScopedTables(db);
  const deleted = new Map<string, number>();
  // Delete triggers write tombstones into the change feed; the guards skip
  // them now, and a second pass would find any that slipped through.
  for (let pass = 0; pass < 3; pass++) {
    let changed = 0;
    for (const { table, columns } of tables) {
      const rows = Number(
        db
          .prepare(`DELETE FROM ${quote(table)} WHERE ${where(columns)}`)
          .run(...columns.map(() => project)).changes,
      );
      if (!rows) continue;
      changed += rows;
      deleted.set(table, (deleted.get(table) ?? 0) + rows);
    }
    if (!changed) break;
  }
  return {
    deleted: [...deleted]
      .map(([table, rows]) => ({ table, rows }))
      .sort((a, b) => a.table.localeCompare(b.table)),
    devices: forgetDeviceProject(db, project),
  };
}

/**
 * Device registrations name their projects in a list (`machine_devices`).
 * An empty list enables the device for no project, so removing the last one
 * also disables an enabled device.
 */
function forgetDeviceProject(db: DatabaseSync, project: ProjectId): number {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'machine_devices'",
      )
      .get()
  )
    return 0;
  let changed = 0;
  for (const row of db
    .prepare(
      `SELECT machine, type, device, status, projects, init_project FROM machine_devices
        WHERE init_project = ? OR EXISTS (SELECT 1 FROM json_each(projects) WHERE value = ?)`,
    )
    .all(project, project)) {
    const projects = (JSON.parse(String(row.projects)) as string[]).filter(
      (id) => id !== project,
    );
    const status =
      !projects.length && row.status === "enabled"
        ? "disabled"
        : String(row.status);
    db.prepare(
      `UPDATE machine_devices SET projects = ?, status = ?,
        init_project = CASE WHEN init_project = ? THEN NULL ELSE init_project END
        WHERE machine = ? AND type = ? AND device = ?`,
    ).run(
      JSON.stringify(projects),
      status,
      project,
      row.machine as string,
      row.type as string,
      row.device as string,
    );
    changed++;
  }
  return changed;
}
