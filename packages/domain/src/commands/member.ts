import { employeeDisplayName, employeeTextError } from "../employee.js";
import type { Timestamp } from "../entities.js";
import type { Result } from "../errors.js";
import type { GlobalEvent } from "../global.js";
import { globalAdminError } from "../global.js";
import { type MemberId, parseId } from "../ids.js";
import {
  activeOwner,
  DEFAULT_INVITATION_HOURS,
  DEFAULT_PASSWORD_RESET_HOURS,
  INVITABLE_MEMBER_ROLES,
  type InvitableMemberRole,
  invitationOpen,
  MAX_INVITATION_HOURS,
  MAX_PASSWORD_RESET_HOURS,
  MEMBER_INVITATION_ID_PATTERN,
  MEMBER_LOGIN_PATTERN,
  MEMBER_ROLES,
  type Member,
  type MemberActor,
  type MemberCommandPorts,
  type MemberEffect,
  type MemberInvitation,
  type MemberInvitationEffect,
  normalizeMemberLogin,
} from "../member.js";
import { transition } from "../transitions.js";
import { attempt, ensure, unwrap } from "./core.js";

export type CreateMemberInput = Pick<Member, "name" | "title" | "role"> & {
  readonly avatar?: string | null;
  readonly login?: string;
};
export type UpdateMemberInput = Partial<
  Pick<Member, "name" | "title" | "avatar" | "role" | "login">
>;

/**
 * ADR 0013 §3.1/§9.3: only the administrator manages members. A human actor
 * without a `member_id` is the host operator (the CLI without a Token, or a
 * migration), which is the administrator; a session-backed actor must be the
 * active owner. Returns the acting member for the audit trail.
 */
function admin(
  actor: MemberActor,
  members: readonly Member[],
): MemberId | null {
  ensure(actor.kind === "human", "forbidden_tool", "只有人可以管理成员");
  // C-987: a session-built actor also carries its role; it must be owner.
  ensure(
    globalAdminError(actor) === undefined,
    "forbidden_tool",
    "只有管理员可以管理成员",
  );
  const owner = activeOwner(members)?.id ?? null;
  if (!("member_id" in actor) || actor.member_id === undefined) return owner;
  ensure(
    actor.member_id !== null && actor.member_id === owner,
    "forbidden_tool",
    "只有管理员可以管理成员",
  );
  return owner;
}
function loginError(login: string): string | undefined {
  return MEMBER_LOGIN_PATTERN.test(login)
    ? undefined
    : "登录名须为 3～32 位小写字母、数字、点、下划线或连字符";
}
function validate(
  member: Omit<Member, "id"> & { readonly id?: MemberId },
  others: readonly Member[],
): void {
  for (const [value, label, limit] of [
    [member.name, "名字", 40],
    [member.title, "职位", 40],
    [member.avatar, "头像引用", undefined],
  ] as const) {
    if (label === "头像引用" && value === null) continue;
    const error = employeeTextError(value, label, limit, true);
    ensure(error === undefined, "validation_failed", error ?? "成员字段不合法");
  }
  ensure(
    (MEMBER_ROLES as readonly string[]).includes(member.role),
    "validation_failed",
    "成员角色只能是 owner、member 或 observer",
  );
  if (member.login !== undefined) {
    const error = loginError(member.login);
    ensure(error === undefined, "validation_failed", error ?? "登录名不合法");
    ensure(
      !others.some(
        (other) => other.id !== member.id && other.login === member.login,
      ),
      "validation_failed",
      "登录名已被占用",
    );
  }
  const owners = [
    ...others.filter((other) => other.id !== member.id),
    member,
  ].filter((other) => other.role === "owner" && other.status === "active");
  ensure(
    owners.length === 1,
    "invariant_violation",
    "必须恰好有一个在职管理员，不能新增第二个、停用或降级唯一的管理员",
  );
}
function memberEvent(
  member: Member,
  type: string,
  actor: MemberId | null,
  ports: Pick<MemberCommandPorts, "ids">,
  extra: Readonly<Record<string, unknown>> = {},
): GlobalEvent {
  return {
    id: ports.ids.nextEventId(),
    seq: ports.ids.nextEventSequence(),
    type,
    actor:
      actor === null ? { kind: "human" } : { kind: "human", member_id: actor },
    payload: { member: { ...member }, ...extra },
    created_at: member.updated_at,
  };
}
function effect(
  member: Member,
  type: string,
  actor: MemberId | null,
  ports: MemberCommandPorts,
  extra?: Readonly<Record<string, unknown>>,
): MemberEffect {
  return {
    data: member,
    members: [member],
    events: [memberEvent(member, type, actor, ports, extra)],
  };
}
function find(members: readonly Member[], id: MemberId): Member {
  ensure(
    parseId("member", id).ok,
    "validation_failed",
    "成员编号必须为 M-n（正整数）",
  );
  const member = members.find((value) => value.id === id);
  ensure(member, "not_found", `成员 ${id} 不存在`);
  return member;
}
function normalized(member: Member): Member {
  return {
    ...member,
    name: employeeDisplayName(member.name),
    title: member.title.trim(),
  };
}
function withLogin<T extends { readonly login?: string | undefined }>(
  value: T,
): T {
  if (value.login === undefined) {
    const { login: _login, ...rest } = value;
    return rest as T;
  }
  return { ...value, login: normalizeMemberLogin(value.login) };
}
export function createMember(
  members: readonly Member[],
  actor: MemberActor,
  input: CreateMemberInput,
  ports: MemberCommandPorts,
): Result<MemberEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    const now = ports.clock.now();
    const member: Omit<Member, "id"> = withLogin({
      name: input.name,
      title: input.title,
      role: input.role,
      avatar: input.avatar ?? null,
      ...(input.login === undefined ? {} : { login: input.login }),
      status: "active",
      created_at: now,
      updated_at: now,
    });
    validate(member, members);
    return effect(
      normalized({ ...member, id: ports.ids.nextMemberId() }),
      "member_created",
      by,
      ports,
    );
  });
}
export function updateMember(
  members: readonly Member[],
  actor: MemberActor,
  id: MemberId,
  input: UpdateMemberInput,
  ports: MemberCommandPorts,
): Result<MemberEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    const previous = find(members, id);
    const keys = Object.keys(input);
    ensure(keys.length > 0, "validation_failed", "至少指定一个成员修改字段");
    ensure(
      keys.every((key) =>
        ["name", "title", "avatar", "role", "login"].includes(key),
      ),
      "validation_failed",
      "不支持修改成员编号、状态或审计字段",
    );
    ensure(
      input.login === undefined || typeof input.login === "string",
      "validation_failed",
      "登录名不合法",
    );
    const member = withLogin({
      ...previous,
      ...input,
      updated_at: ports.clock.now(),
    });
    validate(member, members);
    return effect(
      normalized(member),
      "member_updated",
      by,
      ports,
      input.role !== undefined && input.role !== previous.role
        ? { previous_role: previous.role }
        : {},
    );
  });
}
/** What deactivation cleaned up beside the member row (ADR 0013 §4.5). */
export interface MemberDeactivationCleanup {
  readonly revoked_sessions: number;
  readonly voided_invitations: readonly string[];
}
function changeStatus(
  members: readonly Member[],
  actor: MemberActor,
  id: MemberId,
  action: "activate" | "deactivate",
  ports: MemberCommandPorts,
  cleanup?: MemberDeactivationCleanup,
): Result<MemberEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    const previous = find(members, id);
    if (previous.status === (action === "activate" ? "active" : "inactive")) {
      validate(previous, members);
      return { data: previous, members: [], events: [] };
    }
    const member = {
      ...previous,
      status: unwrap(transition("member", previous.status, action)),
      updated_at: ports.clock.now(),
    };
    validate(member, members);
    return effect(
      member,
      action === "activate" ? "member_activated" : "member_deactivated",
      by,
      ports,
      action === "deactivate" && cleanup
        ? {
            revoked_sessions: cleanup.revoked_sessions,
            voided_invitations: [...cleanup.voided_invitations],
          }
        : {},
    );
  });
}
export function activateMember(
  members: readonly Member[],
  actor: MemberActor,
  id: MemberId,
  ports: MemberCommandPorts,
): Result<MemberEffect> {
  return changeStatus(members, actor, id, "activate", ports);
}
/**
 * ADR 0013 §4.5: the caller revokes the member's sessions and voids the
 * links issued for them in the same transaction, and passes what it did so
 * the event records it.
 */
export function deactivateMember(
  members: readonly Member[],
  actor: MemberActor,
  id: MemberId,
  ports: MemberCommandPorts,
  cleanup?: MemberDeactivationCleanup,
): Result<MemberEffect> {
  return changeStatus(members, actor, id, "deactivate", ports, cleanup);
}

/* ---------- C-986: invitations and password resets (ADR 0013 §4.2) ---------- */

/** One message for every unusable link, so a caller learns nothing more. */
export const INVITATION_UNUSABLE = "链接无效或已失效";

function lifetime(
  kind: MemberInvitation["kind"],
  hours: number | undefined,
  now: Timestamp,
): Timestamp {
  const [fallback, max] =
    kind === "invite"
      ? [DEFAULT_INVITATION_HOURS, MAX_INVITATION_HOURS]
      : [DEFAULT_PASSWORD_RESET_HOURS, MAX_PASSWORD_RESET_HOURS];
  const value = hours ?? fallback;
  ensure(
    Number.isInteger(value) && value >= 1 && value <= max,
    "validation_failed",
    `有效期须为 1～${max} 的整数小时`,
  );
  return new Date(Date.parse(now) + value * 3_600_000).toISOString();
}
function invitationId(id: string): string {
  ensure(
    MEMBER_INVITATION_ID_PATTERN.test(id),
    "validation_failed",
    "链接编号必须为 INV-n（正整数）",
  );
  return id;
}
function invitationView(invitation: MemberInvitation) {
  return {
    id: invitation.id,
    kind: invitation.kind,
    member_id: invitation.member_id,
    role: invitation.role,
    expires_at: invitation.expires_at,
  };
}
function invitationEvent(
  invitation: MemberInvitation,
  type: string,
  actor: MemberId | null,
  at: Timestamp,
  ports: Pick<MemberCommandPorts, "ids">,
): GlobalEvent {
  return {
    id: ports.ids.nextEventId(),
    seq: ports.ids.nextEventSequence(),
    type,
    actor:
      actor === null ? { kind: "human" } : { kind: "human", member_id: actor },
    payload: { invitation: invitationView(invitation) },
    created_at: at,
  };
}

export interface InviteMemberInput {
  readonly role: InvitableMemberRole;
  readonly hours?: number;
}
/** Plan an invitation; the store adds the token hash. */
export function inviteMember(
  members: readonly Member[],
  actor: MemberActor,
  id: string,
  input: InviteMemberInput,
  ports: MemberCommandPorts,
): Result<MemberInvitationEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    ensure(
      (INVITABLE_MEMBER_ROLES as readonly string[]).includes(input.role),
      "validation_failed",
      "邀请的角色只能是 member 或 observer",
    );
    const now = ports.clock.now();
    const invitation: MemberInvitation = {
      id: invitationId(id),
      kind: "invite",
      member_id: null,
      role: input.role,
      expires_at: lifetime("invite", input.hours, now),
      used_at: null,
      revoked_at: null,
      created_by: by,
      created_at: now,
    };
    return {
      data: invitation,
      invitations: [invitation],
      members: [],
      events: [invitationEvent(invitation, "member_invited", by, now, ports)],
    };
  });
}
/** A reset link for an active member; the administrator never sees the password. */
export function issuePasswordReset(
  members: readonly Member[],
  actor: MemberActor,
  id: string,
  member_id: MemberId,
  input: { readonly hours?: number },
  ports: MemberCommandPorts,
): Result<MemberInvitationEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    const target = find(members, member_id);
    ensure(
      target.status === "active",
      "illegal_transition",
      `成员 ${member_id} 已停用，先恢复再重设密码`,
    );
    const now = ports.clock.now();
    const invitation: MemberInvitation = {
      id: invitationId(id),
      kind: "reset",
      member_id,
      role: null,
      expires_at: lifetime("reset", input.hours, now),
      used_at: null,
      revoked_at: null,
      created_by: by,
      created_at: now,
    };
    return {
      data: invitation,
      invitations: [invitation],
      members: [],
      events: [
        invitationEvent(invitation, "password_reset_issued", by, now, ports),
      ],
    };
  });
}
export function revokeInvitation(
  members: readonly Member[],
  actor: MemberActor,
  invitation: MemberInvitation,
  ports: MemberCommandPorts,
): Result<MemberInvitationEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    ensure(
      invitation.used_at === null,
      "illegal_transition",
      `链接 ${invitation.id} 已被使用，不能撤销`,
    );
    if (invitation.revoked_at !== null)
      return { data: invitation, invitations: [], members: [], events: [] };
    const now = ports.clock.now();
    const revoked = { ...invitation, revoked_at: now };
    return {
      data: revoked,
      invitations: [revoked],
      members: [],
      events: [invitationEvent(revoked, "invitation_revoked", by, now, ports)],
    };
  });
}
function usable(
  invitation: MemberInvitation | undefined,
  kind: MemberInvitation["kind"],
  now: Timestamp,
): MemberInvitation {
  ensure(
    invitation !== undefined &&
      invitation.kind === kind &&
      invitationOpen(invitation, now),
    "unauthorized",
    INVITATION_UNUSABLE,
  );
  return invitation;
}

export interface AcceptInvitationInput {
  readonly name: string;
  readonly login: string;
  readonly title?: string;
}
/**
 * The invitee creates their member. Any unusable link — unknown, expired,
 * used or revoked — fails with the same `unauthorized` error.
 */
export function acceptInvitation(
  members: readonly Member[],
  invitation: MemberInvitation | undefined,
  input: AcceptInvitationInput,
  ports: MemberCommandPorts,
): Result<MemberInvitationEffect> {
  return attempt(() => {
    const now = ports.clock.now();
    const open = usable(invitation, "invite", now);
    ensure(
      typeof input.login === "string" && typeof input.name === "string",
      "validation_failed",
      "名字和登录名必填",
    );
    const draft: Omit<Member, "id"> = withLogin({
      name: input.name,
      title: input.title ?? (open.role === "observer" ? "观察者" : "成员"),
      role: open.role ?? "observer",
      avatar: null,
      login: input.login,
      status: "active",
      created_at: now,
      updated_at: now,
    });
    validate(draft, members);
    const member = normalized({ ...draft, id: ports.ids.nextMemberId() });
    const used: MemberInvitation = {
      ...open,
      member_id: member.id,
      used_at: now,
    };
    return {
      data: used,
      invitations: [used],
      members: [member],
      events: [
        memberEvent(member, "member_created", member.id, ports, {
          invitation_id: used.id,
        }),
        invitationEvent(used, "invitation_accepted", member.id, now, ports),
      ],
    };
  });
}
/** The member behind a reset link sets a new password (the store stores it). */
export function completePasswordReset(
  members: readonly Member[],
  invitation: MemberInvitation | undefined,
  ports: MemberCommandPorts,
): Result<MemberInvitationEffect> {
  return attempt(() => {
    const now = ports.clock.now();
    const open = usable(invitation, "reset", now);
    const member = members.find((value) => value.id === open.member_id);
    ensure(
      member !== undefined && member.status === "active",
      "unauthorized",
      INVITATION_UNUSABLE,
    );
    const used = { ...open, used_at: now };
    return {
      data: used,
      invitations: [used],
      members: [],
      events: [
        invitationEvent(
          used,
          "password_reset_completed",
          member.id,
          now,
          ports,
        ),
      ],
    };
  });
}
