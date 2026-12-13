import {
  effectiveProjectRole,
  type HumanProjectRole,
  type Member,
  type MemberId,
  type MemberProjectGrant,
  type ProjectId,
} from "@cardigan/domain";

/**
 * C-988 (ADR 0013 §3.2, §6): what one signed-in person may see. Computed on
 * every request from the member row and its grant rows; nothing is cached in
 * the session.
 *
 * - the active administrator: every project (`projects` is `"all"`);
 * - a member or observer: only granted projects, each with the lower of the
 *   global role and the grant's role.
 */
export interface WebViewer {
  readonly member_id: MemberId;
  readonly role: Member["role"];
  readonly projects: "all" | ReadonlyMap<ProjectId, HumanProjectRole>;
}

export interface GrantSource {
  sessionGrants(member_id: MemberId): readonly MemberProjectGrant[];
}

export function webViewer(source: GrantSource, member: Member): WebViewer {
  if (member.status === "active" && member.role === "owner")
    return { member_id: member.id, role: member.role, projects: "all" };
  const projects = new Map<ProjectId, HumanProjectRole>();
  if (member.status === "active")
    for (const grant of source.sessionGrants(member.id)) {
      const role = effectiveProjectRole(member, grant);
      if (role !== undefined) projects.set(grant.project_id, role);
    }
  return { member_id: member.id, role: member.role, projects };
}

/** The viewer's role in `project_id`; undefined when it has no access. */
export function viewerProjectRole(
  viewer: WebViewer,
  project_id: string,
): HumanProjectRole | undefined {
  return viewer.projects === "all"
    ? "owner"
    : viewer.projects.get(project_id as ProjectId);
}

/** Whether the viewer may read anything of `project_id`. */
export function viewerSees(viewer: WebViewer, project_id: string): boolean {
  return viewerProjectRole(viewer, project_id) !== undefined;
}

/**
 * The set the cross-project readers filter by (`qualified-refs.ts`,
 * execution capacity, employee list); undefined means every project.
 */
export function visibleProjects(
  viewer: WebViewer,
): ReadonlySet<string> | undefined {
  return viewer.projects === "all"
    ? undefined
    : new Set<string>(viewer.projects.keys());
}
