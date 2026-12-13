import type { Clock } from "./clock.js";
import type { Timestamp } from "./entities.js";
import type { GlobalActor, GlobalEvent, GlobalIdAllocator } from "./global.js";
import type { MemberId } from "./ids.js";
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
  put(member: Member): void;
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
  readonly events: readonly GlobalEvent[];
}
