import type { Assignment, GroupCommentSource } from "./entities.js";
import { type Result, validationFailed } from "./errors.js";
import type { GlobalActor } from "./global.js";
import { globalAdminError } from "./global.js";
import type { MemberId, ProjectId } from "./ids.js";

/**
 * C-1106: the owner groups a few projects (for example the three FNK ones)
 * so their standing PMs can read each other's cards. A project belongs to
 * at most one group; projects outside every group stay fully isolated.
 * Only the owner sets or clears a group; nothing here is reachable from an
 * Agent Token, and grouping never widens any write.
 */
export interface ProjectGroup {
  readonly name: string;
  /** Sorted; always at least two. */
  readonly projects: readonly ProjectId[];
  readonly updated_at: string;
  /** The member who set it; null for the local CLI operator. */
  readonly updated_by: MemberId | null;
}

/** Letters (any script), digits and `.`, `_`, `-`; first a letter or digit. */
export const PROJECT_GROUP_NAME_PATTERN =
  /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,31}$/u;

export function validateProjectGroupName(name: unknown): Result<string> {
  if (typeof name !== "string" || !PROJECT_GROUP_NAME_PATTERN.test(name))
    return validationFailed(
      "组名只能含字母、数字和 . _ -，以字母或数字开头，最长 32 个字符",
    );
  return { ok: true, value: name };
}

/**
 * What `project group set <name> --projects …` writes: exactly these
 * projects in the group. A project already in another group is refused
 * rather than moved, so a typo never silently regroups a project.
 */
export function planProjectGroupSet(
  groups: readonly ProjectGroup[],
  input: { readonly name: string; readonly projects: readonly string[] },
  known: (project: string) => boolean,
  actor: GlobalActor,
): Result<{ readonly name: string; readonly projects: readonly ProjectId[] }> {
  const denied = globalAdminError(actor);
  if (denied) return validationFailed(`只有所有者能设置项目组：${denied}`);
  const name = validateProjectGroupName(input.name);
  if (!name.ok) return name;
  const projects = [...new Set(input.projects)].sort() as ProjectId[];
  if (projects.length < 2)
    return validationFailed("一个项目组至少要有两个项目；要解散项目组用 clear");
  const unknown = projects.filter((project) => !known(project));
  if (unknown.length)
    return validationFailed(`项目不存在：${unknown.join("、")}`);
  for (const project of projects) {
    const other = groups.find(
      (group) => group.name !== name.value && group.projects.includes(project),
    );
    if (other)
      return validationFailed(
        `项目 ${project} 已在项目组 ${other.name} 中；一个项目只能属于一个组，先把它从 ${other.name} 移出`,
      );
  }
  return { ok: true, value: { name: name.value, projects } };
}

/** `project group clear <name>`: the owner dissolves an existing group. */
export function planProjectGroupClear(
  groups: readonly ProjectGroup[],
  name: string,
  actor: GlobalActor,
): Result<ProjectGroup> {
  const denied = globalAdminError(actor);
  if (denied) return validationFailed(`只有所有者能解散项目组：${denied}`);
  const group = groups.find((g) => g.name === name);
  if (!group)
    return {
      ok: false,
      error: { code: "not_found", message: `项目组 ${name} 不存在` },
    };
  return { ok: true, value: group };
}

/** C-1106: the read-only tools a standing PM uses on same-group projects. */
export const GROUP_READ_TOOLS = ["list_group_cards", "get_group_card"] as const;

export function isGroupReadTool(tool: string): boolean {
  return (GROUP_READ_TOOLS as readonly string[]).includes(tool);
}

/** C-1108: the standing PM's one write on a same-group project: a comment. */
export const GROUP_COMMENT_TOOL = "post_group_comment" as const;

/** C-1106/C-1108: every tool that reaches same-group projects. */
export const GROUP_TOOLS = [...GROUP_READ_TOOLS, GROUP_COMMENT_TOOL] as const;

/** Held by the standing PM Office/Ops only (`holdsGroupReadTools`). */
export function isGroupTool(tool: string): boolean {
  return (GROUP_TOOLS as readonly string[]).includes(tool);
}

/**
 * C-1108: whom a cross-project comment may name — the target project's
 * standing PM Office or PM Ops, never any other Assignment there.
 */
export const GROUP_COMMENT_TARGETS = ["pm_office", "pm_ops"] as const;
export type GroupCommentTarget = (typeof GROUP_COMMENT_TARGETS)[number];

/** The target project's active standing PM of that mode, if any. */
export function groupCommentRecipient(
  assignments: readonly Assignment[],
  target: GroupCommentTarget,
): Assignment | undefined {
  const mode = target === "pm_office" ? "office" : "ops";
  return assignments.find(
    (a) =>
      a.scope === "standing" &&
      a.role_id === "pm" &&
      a.standing_mode === mode &&
      a.status === "active",
  );
}

/** `FNKA · 王熙凤（PM Office）`: the source project and the speaker. */
export function groupCommentAuthorDisplay(source: GroupCommentSource): string {
  const mode = source.standing_mode === "office" ? "PM Office" : "PM Ops";
  return source.employee_name
    ? `${source.project_code} · ${source.employee_name}（${mode}）`
    : `${source.project_code} · ${mode}`;
}

/**
 * Who may read same-group projects: the active standing PM Office or PM Ops
 * of a project. Work-item PMs, host ops and every other role may not.
 */
export function holdsGroupReadTools(
  assignment:
    | {
        readonly scope: string;
        readonly role_id: string;
        readonly standing_mode?: string | undefined;
        readonly status?: string;
      }
    | undefined,
): boolean {
  return (
    assignment?.scope === "standing" &&
    assignment.role_id === "pm" &&
    (assignment.standing_mode === "office" ||
      assignment.standing_mode === "ops") &&
    (assignment.status === undefined || assignment.status === "active")
  );
}

/**
 * C-1106: how much of another project's card a standing PM may read.
 * `none` unless the reader holds the group read tools, both projects are in
 * the same group, the target is another project and the card is that
 * project's; a sensitive card reads as id, title and status only.
 */
export function groupCardReadAccess(input: {
  readonly assignment: Parameters<typeof holdsGroupReadTools>[0];
  readonly own_project: ProjectId;
  /** The reader's project group; undefined when it is in none. */
  readonly group: Pick<ProjectGroup, "projects"> | undefined;
  readonly target_project: ProjectId;
  readonly card:
    | { readonly project_id: ProjectId; readonly sensitive?: boolean }
    | undefined;
}): "none" | "summary" | "full" {
  if (!groupProjectReadable(input)) return "none";
  if (input.card?.project_id !== input.target_project) return "none";
  return input.card.sensitive === true ? "summary" : "full";
}

/** The project-level half of `groupCardReadAccess` (for listing). */
export function groupProjectReadable(input: {
  readonly assignment: Parameters<typeof holdsGroupReadTools>[0];
  readonly own_project: ProjectId;
  readonly group: Pick<ProjectGroup, "projects"> | undefined;
  readonly target_project: ProjectId;
}): boolean {
  return (
    holdsGroupReadTools(input.assignment) &&
    input.group !== undefined &&
    input.target_project !== input.own_project &&
    input.group.projects.includes(input.own_project) &&
    input.group.projects.includes(input.target_project)
  );
}
