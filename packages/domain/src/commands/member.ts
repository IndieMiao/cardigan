import { employeeDisplayName, employeeTextError } from "../employee.js";
import type { Timestamp } from "../entities.js";
import type { Result } from "../errors.js";
import type { GlobalEvent } from "../global.js";
import { globalAdminError } from "../global.js";
import { type MemberId, type ProjectId, parseId } from "../ids.js";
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
  type MemberGrantsEffect,
  type MemberInvitation,
  type MemberInvitationEffect,
  type MemberProjectGrant,
  type MemberRole,
  normalizeMemberLogin,
  PROJECT_GRANT_ROLES,
  type ProjectGrantInput,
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
    ...(invitation.grants
      ? {
          grants: invitation.grants.map((g) => ({
            project_id: g.project_id,
            role: g.role,
          })),
        }
      : {}),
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
  /** C-988: projects the new member may access, each with a role. */
  readonly grants?: readonly ProjectGrantInput[];
}
/** Plan an invitation; the store adds the token hash. */
export function inviteMember(
  members: readonly Member[],
  actor: MemberActor,
  id: string,
  input: InviteMemberInput,
  ports: MemberCommandPorts,
  /** C-988: the registered projects a grant may name. */
  projects: readonly ProjectId[] = [],
): Result<MemberInvitationEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    ensure(
      (INVITABLE_MEMBER_ROLES as readonly string[]).includes(input.role),
      "validation_failed",
      "邀请的角色只能是 member 或 observer",
    );
    const grants = validGrants(input.role, input.grants ?? [], projects);
    const now = ports.clock.now();
    const invitation: MemberInvitation = {
      id: invitationId(id),
      kind: "invite",
      member_id: null,
      role: input.role,
      ...(grants.length ? { grants } : {}),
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
  /** C-988: grants for projects removed since the invitation are dropped. */
  projects?: readonly ProjectId[],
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
    const grants: MemberProjectGrant[] = (open.grants ?? [])
      .filter(
        (grant) =>
          projects === undefined || projects.includes(grant.project_id),
      )
      .map((grant) => ({
        member_id: member.id,
        project_id: grant.project_id,
        // Never above the global role, even if the link was edited by hand.
        role: member.role === "member" ? grant.role : "observer",
        granted_at: now,
        granted_by: open.created_by,
      }));
    return {
      data: used,
      invitations: [used],
      members: [member],
      ...(grants.length ? { grants } : {}),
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

/* ---------- C-988: project grants (ADR 0013 §3.2) ---------- */

/**
 * Grants as written: known projects, each once, a grant role, and never above
 * the global role (a global observer only gets observer grants).
 */
function validGrants(
  global: MemberRole,
  grants: readonly ProjectGrantInput[],
  projects: readonly ProjectId[],
): ProjectGrantInput[] {
  ensure(Array.isArray(grants), "validation_failed", "项目授权格式不正确");
  const seen = new Set<string>();
  return grants.map((grant) => {
    ensure(
      typeof grant?.project_id === "string" &&
        projects.includes(grant.project_id),
      "validation_failed",
      `项目 ${String(grant?.project_id)} 不存在`,
    );
    ensure(
      !seen.has(grant.project_id),
      "validation_failed",
      `项目 ${grant.project_id} 重复授权`,
    );
    seen.add(grant.project_id);
    ensure(
      (PROJECT_GRANT_ROLES as readonly string[]).includes(grant.role),
      "validation_failed",
      "项目内角色只能是 member 或 observer",
    );
    ensure(
      global !== "observer" || grant.role === "observer",
      "validation_failed",
      "观察者只能获得观察者授权",
    );
    return { project_id: grant.project_id, role: grant.role };
  });
}

/**
 * C-988 (ADR 0013 §3.2): the administrator replaces one member's project
 * grants with `grants`. The owner needs no grants; an inactive member may be
 * prepared for reactivation. The event records the before and after values.
 */
export function setMemberGrants(
  members: readonly Member[],
  actor: MemberActor,
  member_id: MemberId,
  current: readonly MemberProjectGrant[],
  grants: readonly ProjectGrantInput[],
  projects: readonly ProjectId[],
  ports: MemberCommandPorts,
): Result<MemberGrantsEffect> {
  return attempt(() => {
    const by = admin(actor, members);
    const member = find(members, member_id);
    ensure(
      member.role !== "owner",
      "validation_failed",
      "管理员可访问全部项目，不需要项目授权",
    );
    const wanted = validGrants(member.role, grants, projects);
    const now = ports.clock.now();
    const before = current.filter((g) => g.member_id === member_id);
    const put: MemberProjectGrant[] = wanted
      .filter(
        (grant) =>
          before.find((g) => g.project_id === grant.project_id)?.role !==
          grant.role,
      )
      .map((grant) => ({
        member_id,
        project_id: grant.project_id,
        role: grant.role,
        granted_at: now,
        granted_by: by,
      }));
    const removed = before
      .filter((g) => !wanted.some((w) => w.project_id === g.project_id))
      .map((g) => g.project_id);
    const after = [
      ...before.filter(
        (g) =>
          !removed.includes(g.project_id) &&
          !put.some((p) => p.project_id === g.project_id),
      ),
      ...put,
    ].sort((a, b) => a.project_id.localeCompare(b.project_id));
    if (!put.length && !removed.length)
      return { data: after, put: [], removed: [], events: [] };
    const view = (list: readonly MemberProjectGrant[]) =>
      list
        .map((g) => ({ project_id: g.project_id, role: g.role }))
        .sort((a, b) => a.project_id.localeCompare(b.project_id));
    return {
      data: after,
      put,
      removed,
      events: [
        {
          id: ports.ids.nextEventId(),
          seq: ports.ids.nextEventSequence(),
          type: "member_grants_changed",
          actor:
            by === null ? { kind: "human" } : { kind: "human", member_id: by },
          payload: { member_id, before: view(before), after: view(after) },
          created_at: now,
        },
      ],
    };
  });
}
