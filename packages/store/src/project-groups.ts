import type { DatabaseSync } from "node:sqlite";
import {
  type GlobalActor,
  type GlobalEvent,
  type GlobalIdAllocator,
  globalEventActor,
  type Member,
  type MemberId,
  type ProjectGroup,
  type ProjectId,
  planProjectGroupClear,
  planProjectGroupSet,
  type Result,
} from "@cardigan/domain";
import { prepare } from "./statements.js";

/** The parts of the `Store` this file uses (kept structural: no import cycle). */
export interface ProjectGroupStore {
  readonly database: DatabaseSync;
  getProject(id: ProjectId): unknown;
  readonly uow: {
    run<T>(operation: (tx: ProjectGroupTransaction) => T): T;
  };
}
export interface ProjectGroupTransaction {
  readonly global_events: { append(event: GlobalEvent): void };
  readonly global_ids: GlobalIdAllocator;
  readonly members: { list(): readonly Member[] };
}

/**
 * C-1106: project groups (`project_groups`, one row per grouped project).
 * The rules live in the domain (`planProjectGroupSet`); this file reads the
 * rows and writes a change together with its global audit event. Only the
 * owner's CLI and Workbench session call the writers.
 */

/** Every group with its projects, by name. */
export function projectGroups(db: DatabaseSync): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup & { projects: ProjectId[] }>();
  for (const row of prepare(
    db,
    "SELECT project_id, group_name, updated_at, updated_by FROM project_groups ORDER BY group_name, project_id",
  ).all()) {
    const name = String(row.group_name);
    const group = groups.get(name) ?? {
      name,
      projects: [],
      updated_at: String(row.updated_at),
      updated_by:
        row.updated_by === null ? null : (String(row.updated_by) as MemberId),
    };
    group.projects.push(String(row.project_id) as ProjectId);
    groups.set(name, group);
  }
  return [...groups.values()];
}

/** The group a project is in; undefined when it is in none. */
export function projectGroupOf(
  db: DatabaseSync,
  project: ProjectId,
): ProjectGroup | undefined {
  const row = prepare(
    db,
    "SELECT group_name FROM project_groups WHERE project_id = ?",
  ).get(project);
  if (row === undefined) return undefined;
  return projectGroups(db).find((g) => g.name === String(row.group_name));
}

function audit(
  tx: ProjectGroupTransaction,
  actor: GlobalActor,
  type: "project_group_set" | "project_group_cleared",
  payload: {
    readonly group: string;
    readonly projects: readonly ProjectId[];
    readonly previous: readonly ProjectId[];
  },
  at: string,
) {
  tx.global_events.append({
    id: tx.global_ids.nextEventId(),
    seq: tx.global_ids.nextEventSequence(),
    type,
    actor: globalEventActor(actor),
    payload: {
      ...payload,
      projects: [...payload.projects],
      previous: [...payload.previous],
    },
    created_at: at,
  });
}

const memberOf = (actor: GlobalActor): MemberId | null =>
  actor.kind === "human" && "member_id" in actor && actor.member_id
    ? actor.member_id
    : null;

/** Who acts, resolved inside the write transaction (a demotion is seen). */
export type ProjectGroupActor = (tx: ProjectGroupTransaction) => GlobalActor;

/**
 * Make `name` hold exactly `projects`, replacing its earlier members, in one
 * write transaction with a `project_group_set` global event.
 */
export function setProjectGroup(
  store: ProjectGroupStore,
  by: ProjectGroupActor,
  input: {
    readonly name: string;
    readonly projects: readonly string[];
    readonly at: string;
  },
): Result<ProjectGroup> {
  return store.uow.run((tx) => {
    const actor = by(tx);
    const db = store.database;
    const groups = projectGroups(db);
    const plan = planProjectGroupSet(
      groups,
      input,
      (project) => store.getProject(project as ProjectId) !== undefined,
      actor,
    );
    if (!plan.ok) return plan;
    const { name, projects } = plan.value;
    const previous = groups.find((g) => g.name === name)?.projects ?? [];
    const member = memberOf(actor);
    prepare(db, "DELETE FROM project_groups WHERE group_name = ?").run(name);
    const insert = prepare(
      db,
      "INSERT INTO project_groups (project_id, group_name, updated_at, updated_by) VALUES (?, ?, ?, ?)",
    );
    for (const project of projects) insert.run(project, name, input.at, member);
    audit(
      tx,
      actor,
      "project_group_set",
      { group: name, projects, previous },
      input.at,
    );
    return {
      ok: true,
      value: { name, projects, updated_at: input.at, updated_by: member },
    };
  });
}

/** Dissolve a group: its projects are isolated again. */
export function clearProjectGroup(
  store: ProjectGroupStore,
  by: ProjectGroupActor,
  input: { readonly name: string; readonly at: string },
): Result<ProjectGroup> {
  return store.uow.run((tx) => {
    const actor = by(tx);
    const db = store.database;
    const plan = planProjectGroupClear(projectGroups(db), input.name, actor);
    if (!plan.ok) return plan;
    prepare(db, "DELETE FROM project_groups WHERE group_name = ?").run(
      plan.value.name,
    );
    audit(
      tx,
      actor,
      "project_group_cleared",
      { group: plan.value.name, projects: [], previous: plan.value.projects },
      input.at,
    );
    return { ok: true, value: plan.value };
  });
}
