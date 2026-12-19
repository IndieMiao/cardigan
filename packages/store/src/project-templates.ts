import type { DatabaseSync } from "node:sqlite";
import type { ProjectTemplateContent } from "@cardigan/domain";
import { prepare } from "./statements.js";

/**
 * C-1039: rows of the global project templates. Persistence only: the host
 * validates contents with the domain and owns the write transaction; the
 * built-in template is defined in code and never stored.
 */

export type ProjectTemplateOrigin =
  | { readonly kind: "blank" }
  | {
      readonly kind: "template";
      readonly template_id: string;
      readonly version: number;
    }
  | { readonly kind: "project"; readonly project_id: string }
  | { readonly kind: "edit" };

export interface StoredProjectTemplateVersion {
  readonly template_id: string;
  readonly version: number;
  readonly content: ProjectTemplateContent;
  readonly origin: ProjectTemplateOrigin;
  readonly created_at: string;
  readonly created_by: string;
}

export interface StoredProjectTemplate {
  readonly id: string;
  readonly status: "active" | "inactive";
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ProjectTemplateUse {
  readonly project_id: string;
  readonly template_id: string;
  readonly template_version: number;
  readonly applied_at: string;
  readonly applied_by: string;
}

type Row = Record<string, unknown>;

function templateOf(row: Row): StoredProjectTemplate {
  return {
    id: String(row.id),
    status: row.status === "inactive" ? "inactive" : "active",
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function versionOf(row: Row): StoredProjectTemplateVersion {
  return {
    template_id: String(row.template_id),
    version: Number(row.version),
    content: JSON.parse(String(row.content)) as ProjectTemplateContent,
    origin: JSON.parse(String(row.origin)) as ProjectTemplateOrigin,
    created_at: String(row.created_at),
    created_by: String(row.created_by),
  };
}

export function listStoredProjectTemplates(
  db: DatabaseSync,
): StoredProjectTemplate[] {
  return (
    prepare(db, "SELECT * FROM project_templates ORDER BY id").all() as Row[]
  ).map(templateOf);
}

export function storedProjectTemplate(
  db: DatabaseSync,
  id: string,
): StoredProjectTemplate | undefined {
  const row = prepare(db, "SELECT * FROM project_templates WHERE id = ?").get(
    id,
  ) as Row | undefined;
  return row && templateOf(row);
}

/** Every version of one template, oldest first. */
export function storedProjectTemplateVersions(
  db: DatabaseSync,
  id: string,
): StoredProjectTemplateVersion[] {
  return (
    prepare(
      db,
      "SELECT * FROM project_template_versions WHERE template_id = ? ORDER BY version",
    ).all(id) as Row[]
  ).map(versionOf);
}

/**
 * Insert the next version, creating the template row with version 1. The
 * caller owns the transaction and has checked `version` is the next one.
 */
export function insertProjectTemplateVersion(
  db: DatabaseSync,
  entry: StoredProjectTemplateVersion,
): void {
  if (entry.version === 1)
    prepare(
      db,
      "INSERT INTO project_templates (id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)",
    ).run(entry.template_id, entry.created_at, entry.created_at);
  else
    prepare(db, "UPDATE project_templates SET updated_at = ? WHERE id = ?").run(
      entry.created_at,
      entry.template_id,
    );
  prepare(
    db,
    "INSERT INTO project_template_versions (template_id, version, content, origin, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    entry.template_id,
    entry.version,
    JSON.stringify(entry.content),
    JSON.stringify(entry.origin),
    entry.created_at,
    entry.created_by,
  );
}

/** Switching on or off is not an edit: no new version. */
export function setStoredProjectTemplateStatus(
  db: DatabaseSync,
  id: string,
  status: "active" | "inactive",
  at: string,
): void {
  prepare(
    db,
    "UPDATE project_templates SET status = ?, updated_at = ? WHERE id = ?",
  ).run(status, at, id);
}

export function recordProjectTemplateUse(
  db: DatabaseSync,
  use: ProjectTemplateUse,
): void {
  prepare(
    db,
    "INSERT INTO project_template_uses (project_id, template_id, template_version, applied_at, applied_by) VALUES (?, ?, ?, ?, ?)",
  ).run(
    use.project_id,
    use.template_id,
    use.template_version,
    use.applied_at,
    use.applied_by,
  );
}

export function projectTemplateUses(db: DatabaseSync): ProjectTemplateUse[] {
  return (
    prepare(
      db,
      "SELECT * FROM project_template_uses ORDER BY applied_at, project_id",
    ).all() as Row[]
  ).map((row) => ({
    project_id: String(row.project_id),
    template_id: String(row.template_id),
    template_version: Number(row.template_version),
    applied_at: String(row.applied_at),
    applied_by: String(row.applied_by),
  }));
}
