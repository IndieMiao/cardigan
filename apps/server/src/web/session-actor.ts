import {
  effectiveProjectRole,
  type HumanActor,
  type Member,
  type MemberId,
  type MemberProjectGrant,
  type ProjectId,
} from "@cardigan/domain";
import { HttpRejection } from "./http.js";

/**
 * C-987 (ADR 0013 §3.3): the person behind a Workbench session as a command
 * actor. `authorize` is the session check of the route (it throws for a
 * missing or revoked session, and for a role the route does not admit); the
 * member and its grant are re-read from `tx`, the transaction the command
 * runs in, so a deactivation, demotion or revoked grant committed first is
 * seen (C-988, ADR 0013 §3.2: the project role is the lower of the global
 * role and the grant, recomputed here, never taken from the request).
 */
export function sessionActor(
  c: { readonly authorize: () => unknown; readonly project_id: string },
  tx: {
    readonly members: {
      get(id: MemberId): Member | undefined;
      grants?(member_id: MemberId): readonly MemberProjectGrant[];
    };
  },
): HumanActor {
  const session = c.authorize() as { readonly member_id?: unknown } | undefined;
  const member =
    typeof session?.member_id === "string"
      ? tx.members.get(session.member_id as MemberId)
      : undefined;
  if (!member || member.status !== "active")
    throw new HttpRejection(401, "unauthorized", "session expired or revoked");
  const project_role = effectiveProjectRole(
    member,
    member.role === "owner"
      ? undefined
      : tx.members
          .grants?.(member.id)
          .find((grant) => grant.project_id === c.project_id),
  );
  if (project_role === undefined)
    throw new HttpRejection(403, "project_forbidden", "无权访问该项目");
  return {
    kind: "human",
    project_id: c.project_id as ProjectId,
    member_id: member.id,
    project_role,
    via: "web",
  };
}

/**
 * C-987: the administrator acting through the Workbench, for routes that have
 * already checked that `member_id` is the active owner.
 */
export function ownerWebActor(
  project_id: string,
  member_id: MemberId,
): HumanActor {
  return {
    kind: "human",
    project_id: project_id as ProjectId,
    member_id,
    project_role: "owner",
    via: "web",
  };
}
