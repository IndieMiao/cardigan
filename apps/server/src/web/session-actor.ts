import type { HumanActor, Member, MemberId, ProjectId } from "@cardigan/domain";
import { HttpRejection } from "./http.js";

/**
 * C-987 (ADR 0013 §3.3): the person behind a Workbench session as a command
 * actor. `authorize` is the session check of the route (it throws for a
 * missing, revoked or non-administrator session until C-988); the member is
 * re-read from `tx`, the transaction the command runs in, so a deactivation
 * or demotion committed first is seen. The project role is the member's
 * global role until C-988 adds project grants.
 */
export function sessionActor(
  c: { readonly authorize: () => unknown; readonly project_id: string },
  tx: { readonly members: { get(id: MemberId): Member | undefined } },
): HumanActor {
  const session = c.authorize() as { readonly member_id?: unknown } | undefined;
  const member =
    typeof session?.member_id === "string"
      ? tx.members.get(session.member_id as MemberId)
      : undefined;
  if (!member || member.status !== "active")
    throw new HttpRejection(401, "unauthorized", "session expired or revoked");
  return {
    kind: "human",
    project_id: c.project_id as ProjectId,
    member_id: member.id,
    project_role: member.role,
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
