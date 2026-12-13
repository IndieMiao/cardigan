import type { Actor, Event } from "./entities.js";
import type { EmployeeId, EventId, MemberId } from "./ids.js";

/**
 * Human management of global identities does not require a project selection.
 * Without `member_id` it is the host operator (the local CLI without a Token,
 * or a migration), which is the administrator (ADR 0013 §9.3). A session
 * builds it with the member and the member's global role.
 */
export type GlobalActor =
  | Actor
  | {
      readonly kind: "human";
      readonly member_id?: MemberId;
      /** C-987: the member's global role, set when built from a session. */
      readonly role?: "owner" | "member" | "observer";
    };
/**
 * C-987 (plan appendix A, global commands): only the administrator manages
 * global identities and host settings. Undefined when allowed.
 */
export function globalAdminError(actor: GlobalActor): string | undefined {
  if (actor.kind !== "human") return "只有人可以执行这项操作";
  const role = "project_role" in actor ? actor.project_role : actor.role;
  return (role ?? "owner") === "owner" ? undefined : "这项操作仅限管理员";
}
/** C-987: the acting member on a global audit event, when known. */
export function globalEventActor(
  actor: GlobalActor,
  member_id?: MemberId,
): GlobalEvent["actor"] {
  const id =
    member_id ??
    (actor.kind === "human" && "member_id" in actor
      ? actor.member_id
      : undefined);
  return id === undefined
    ? { kind: "human" }
    : { kind: "human", member_id: id };
}
export type GlobalEvent = Omit<Event, "card_id" | "actor"> & {
  /** C-986: a human actor carries the acting member when one is known. */
  readonly actor: {
    readonly kind: "human" | "system";
    readonly member_id?: MemberId;
  };
};
export interface GlobalIdAllocator {
  nextEmployeeId(): EmployeeId;
  nextMemberId(): MemberId;
  nextEventId(): EventId;
  nextEventSequence(): number;
}
