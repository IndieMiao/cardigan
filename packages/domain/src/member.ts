import type { Clock } from "./clock.js";
import type { HumanProjectRole, Timestamp } from "./entities.js";
import type { GlobalActor, GlobalEvent, GlobalIdAllocator } from "./global.js";
import type { MemberId, ProjectId } from "./ids.js";
import type { MemberStatus } from "./states.js";

/**
 * C-986 (ADR 0013 §3.1): global roles. `owner` is the administrator — exactly
 * one is active at any time; `member` and `observer` only reach the projects
 * they are granted (C-988).
 */
export const MEMBER_ROLES = ["owner", "member", "observer"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
/** Roles an invitation can hand out; the owner is never invited. */
export const INVITABLE_MEMBER_ROLES = ["member", "observer"] as const;
export type InvitableMemberRole = (typeof INVITABLE_MEMBER_ROLES)[number];

/** Global human identity (ADR 0013 §3). */
export interface Member {
  readonly id: MemberId;
  readonly name: string;
  readonly title: string;
  readonly avatar: string | null;
  readonly role: MemberRole;
  /**
   * C-986: lowercase login name, unique across members. Absent on members
   * that cannot sign in by name (rows written before C-986 other than the
   * migrated owner).
   */
  readonly login?: string;
  readonly status: MemberStatus;
  readonly created_at: Timestamp;
  readonly updated_at: Timestamp;
}

/** ADR 0013 §4.1: 3–32 lowercase letters, digits, `.`, `_` or `-`. */
export const MEMBER_LOGIN_PATTERN = /^[a-z0-9._-]{3,32}$/;
/** The migrated owner's login; a login request without a name means this owner. */
export const OWNER_DEFAULT_LOGIN = "owner";

/** Logins compare case-insensitively; they are stored lowercase. */
export function normalizeMemberLogin(login: string): string {
  return login.trim().toLowerCase();
}

export type MemberActor = GlobalActor;
export type MemberView = Pick<Member, "id" | "name" | "title" | "avatar">;
export function activeOwner(
  members: readonly Member[] = [],
): Member | undefined {
  return members.find(
    (member) => member.role === "owner" && member.status === "active",
  );
}
export interface MemberRepository {
  get(id: MemberId): Member | undefined;
  list(): readonly Member[];
  /** C-987 (ADR 0013 §5.2): the owner recorded when members arrived. */
  legacyHuman?(): MemberId | null;
  /** C-988 (ADR 0013 §3.2): the member's project grants. */
  grants?(member_id: MemberId): readonly MemberProjectGrant[];
  put(member: Member): void;
}

/**
 * C-988 (ADR 0013 §3.2): a member's access to one project. The administrator
 * has none and needs none. `role` never exceeds the global role when written;
 * a later global demotion is applied by `effectiveProjectRole`, not by
 * rewriting the row.
 */
export const PROJECT_GRANT_ROLES = ["member", "observer"] as const;
export type ProjectGrantRole = (typeof PROJECT_GRANT_ROLES)[number];
export interface MemberProjectGrant {
  readonly member_id: MemberId;
  readonly project_id: ProjectId;
  readonly role: ProjectGrantRole;
  readonly granted_at: Timestamp;
  readonly granted_by: MemberId | null;
}
/** A grant to write: a project and the role in it. */
export interface ProjectGrantInput {
  readonly project_id: ProjectId;
  readonly role: ProjectGrantRole;
}

/**
 * C-988 (ADR 0013 §3.2): the role a member acts with inside a project,
 * computed on every request. The active administrator is `owner` everywhere;
 * anyone else needs a grant row and gets the lower of the global role and the
 * grant's role. An inactive member, or no grant, has no access (undefined).
 */
export function effectiveProjectRole(
  member: Pick<Member, "role" | "status"> | undefined,
  grant: Pick<MemberProjectGrant, "role"> | undefined,
): HumanProjectRole | undefined {
  if (member === undefined || member.status !== "active") return undefined;
  if (member.role === "owner") return "owner";
  if (grant === undefined) return undefined;
  return member.role === "observer" || grant.role === "observer"
    ? "observer"
    : "member";
}
export interface MemberCommandPorts {
  readonly clock: Clock;
  readonly ids: Pick<
    GlobalIdAllocator,
    "nextMemberId" | "nextEventId" | "nextEventSequence"
  >;
}
export interface MemberEffect {
  readonly data: Member;
  readonly members: readonly Member[];
  readonly events: readonly GlobalEvent[];
}

/** Default lifetime of an invitation or reset link (ADR 0013 §4.2). */
export const DEFAULT_INVITATION_HOURS = 72;
export const MAX_INVITATION_HOURS = 168;
/** C-991 review: a reset link lives shorter than an invitation. */
export const DEFAULT_PASSWORD_RESET_HOURS = 24;
export const MAX_PASSWORD_RESET_HOURS = 48;

/**
 * C-986 (ADR 0013 §4.2): a one-time link. `invite` creates a new member when
 * accepted; `reset` lets an existing member choose a new password. The token
 * itself never reaches the domain: the store keeps only its sha256.
 */
export interface MemberInvitation {
  /** `INV-n`, for listing and revoking; never part of the link. */
  readonly id: string;
  readonly kind: "invite" | "reset";
  /** Reset: the member it is for. Invite: the member it created, once used. */
  readonly member_id: MemberId | null;
  /** Invite only: the global role the new member gets. */
  readonly role: InvitableMemberRole | null;
  /** C-988: invite only, the project grants the new member gets. */
  readonly grants?: readonly ProjectGrantInput[];
  readonly expires_at: Timestamp;
  readonly used_at: Timestamp | null;
  readonly revoked_at: Timestamp | null;
  readonly created_by: MemberId | null;
  readonly created_at: Timestamp;
}
export const MEMBER_INVITATION_ID_PATTERN = /^INV-[1-9][0-9]*$/;

/** Neither used, revoked nor expired at `now`. */
export function invitationOpen(
  invitation: MemberInvitation,
  now: Timestamp,
): boolean {
  return (
    invitation.used_at === null &&
    invitation.revoked_at === null &&
    Date.parse(invitation.expires_at) > Date.parse(now)
  );
}

export interface MemberInvitationEffect {
  readonly data: MemberInvitation;
  readonly invitations: readonly MemberInvitation[];
  readonly members: readonly Member[];
  /** C-988: grants created with an accepted invitation. */
  readonly grants?: readonly MemberProjectGrant[];
  readonly events: readonly GlobalEvent[];
}

/** C-988: the result of replacing one member's project grants. */
export interface MemberGrantsEffect {
  readonly data: readonly MemberProjectGrant[];
  /** Rows to insert or update. */
  readonly put: readonly MemberProjectGrant[];
  /** Projects whose row is removed. */
  readonly removed: readonly ProjectId[];
  readonly events: readonly GlobalEvent[];
}
