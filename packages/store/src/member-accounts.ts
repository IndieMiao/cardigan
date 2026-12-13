import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  acceptInvitation,
  activateMember,
  completePasswordReset,
  type DomainError,
  deactivateMember,
  type InvitableMemberRole,
  invitationOpen,
  inviteMember,
  issuePasswordReset,
  type MemberActor,
  type MemberCommandPorts,
  type MemberEffect,
  type MemberId,
  type MemberInvitation,
  type MemberInvitationEffect,
  type MemberProjectGrant,
  type ProjectGrantInput,
  type ProjectId,
  type Result,
  revokeInvitation,
  setMemberGrants,
} from "@cardigan/domain";
import {
  createGlobalIdAllocator,
  createGlobalRepositories,
} from "./employees.js";
import { removeFeishuMember } from "./feishu.js";
import {
  memberProjectGrants,
  persistMemberEffect,
  persistMemberGrants,
} from "./members.js";
import { prepare } from "./statements.js";
import {
  assertWebPassword,
  countMemberSessions,
  revokeMemberSessions,
  setMemberPassword,
} from "./web-auth.js";

/**
 * C-986 (ADR 0013 §4.2, §4.5): invitation and reset links, and deactivation
 * with its session cleanup. The domain decides; this module adds what the
 * domain must not see — the random token and its hash, passwords and
 * sessions — and keeps every step in the caller's single write transaction.
 *
 * Every function here must run inside a write transaction on `db`.
 */

/** A rejected member-account operation, carrying the domain error. */
export class MemberAccountError extends Error {
  readonly code: DomainError["code"];
  constructor(error: DomainError) {
    super(error.message);
    this.name = "MemberAccountError";
    this.code = error.code;
  }
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new MemberAccountError(result.error);
  return result.value;
}

/** The link token: 256 random bits; returned once, never stored. */
export interface IssuedMemberInvitation {
  readonly token: string;
  readonly invitation: MemberInvitation;
}

export function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function ports(db: DatabaseSync, now: () => string): MemberCommandPorts {
  return { clock: { now }, ids: createGlobalIdAllocator(db) };
}

/** C-988: the registered projects a grant may name. */
function projectIds(db: DatabaseSync): ProjectId[] {
  return prepare(db, "SELECT id FROM projects ORDER BY id")
    .all()
    .map((row) => String(row.id) as ProjectId);
}

function nextInvitationId(db: DatabaseSync): string {
  const row = prepare(
    db,
    "INSERT INTO global_counters (kind, value) VALUES ('member_invitation', 1) ON CONFLICT(kind) DO UPDATE SET value = value + 1 RETURNING value",
  ).get();
  return `INV-${Number(row?.value)}`;
}

function parse(
  row: { doc: unknown } | undefined,
): MemberInvitation | undefined {
  return row === undefined
    ? undefined
    : (JSON.parse(String(row.doc)) as MemberInvitation);
}

export function getMemberInvitation(
  db: DatabaseSync,
  id: string,
): MemberInvitation | undefined {
  return parse(
    prepare(db, "SELECT doc FROM member_invitations WHERE id = ?").get(id) as
      | { doc: unknown }
      | undefined,
  );
}

function byToken(
  db: DatabaseSync,
  token: string,
): MemberInvitation | undefined {
  if (typeof token !== "string" || token.length === 0) return undefined;
  return parse(
    prepare(db, "SELECT doc FROM member_invitations WHERE token_hash = ?").get(
      hashInvitationToken(token),
    ) as { doc: unknown } | undefined,
  );
}

/** Every link, newest first. */
export function listMemberInvitations(
  db: DatabaseSync,
): readonly MemberInvitation[] {
  return prepare(
    db,
    "SELECT doc FROM member_invitations ORDER BY CAST(substr(id, 5) AS INTEGER) DESC",
  )
    .all()
    .map((row) => JSON.parse(String(row.doc)) as MemberInvitation);
}

function persist(
  db: DatabaseSync,
  effect: MemberInvitationEffect,
  tokenHash?: string,
): void {
  const repos = createGlobalRepositories(db, "write");
  for (const member of effect.members) repos.members.put(member);
  for (const invitation of effect.invitations) {
    if (tokenHash !== undefined)
      prepare(
        db,
        "INSERT INTO member_invitations (id, token_hash, kind, member_id, doc) VALUES (?, ?, ?, ?, ?)",
      ).run(
        invitation.id,
        tokenHash,
        invitation.kind,
        invitation.member_id,
        JSON.stringify(invitation),
      );
    else
      prepare(
        db,
        "UPDATE member_invitations SET member_id = ?, doc = ? WHERE id = ?",
      ).run(invitation.member_id, JSON.stringify(invitation), invitation.id);
  }
  const member = effect.members[0];
  if (effect.grants?.length && member)
    persistMemberGrants(db, member.id, effect.grants, []);
  for (const event of effect.events) repos.global_events.append(event);
}

function issue(
  db: DatabaseSync,
  plan: (id: string) => Result<MemberInvitationEffect>,
): IssuedMemberInvitation {
  const effect = value(plan(nextInvitationId(db)));
  const token = randomBytes(32).toString("base64url");
  persist(db, effect, hashInvitationToken(token));
  return { token, invitation: effect.data };
}

/** Administrator: a one-time link that creates a member with `role`. */
export function issueMemberInvitation(
  db: DatabaseSync,
  actor: MemberActor,
  input: {
    readonly role: InvitableMemberRole;
    readonly hours?: number;
    /** C-988: projects the new member may access. */
    readonly grants?: readonly ProjectGrantInput[];
  },
  now: () => string,
): IssuedMemberInvitation {
  const members = createGlobalRepositories(db, "read").members.list();
  return issue(db, (id) =>
    inviteMember(members, actor, id, input, ports(db, now), projectIds(db)),
  );
}

/** Administrator: a one-time link that lets `member_id` choose a new password. */
export function issueMemberPasswordReset(
  db: DatabaseSync,
  actor: MemberActor,
  member_id: MemberId,
  input: { readonly hours?: number },
  now: () => string,
): IssuedMemberInvitation {
  const members = createGlobalRepositories(db, "read").members.list();
  return issue(db, (id) =>
    issuePasswordReset(members, actor, id, member_id, input, ports(db, now)),
  );
}

/** Administrator: void an unused link. */
export function revokeMemberInvitation(
  db: DatabaseSync,
  actor: MemberActor,
  id: string,
  now: () => string,
): MemberInvitation {
  const members = createGlobalRepositories(db, "read").members.list();
  const invitation = getMemberInvitation(db, id);
  if (invitation === undefined)
    throw new MemberAccountError({
      code: "not_found",
      message: `链接 ${id} 不存在`,
    });
  const effect = value(
    revokeInvitation(members, actor, invitation, ports(db, now)),
  );
  persist(db, effect);
  return effect.data;
}

/**
 * The invitee: create the member, store their password and mark the link
 * used, all in the caller's transaction — two concurrent submissions of one
 * link serialize on the write lock and only the first finds it open.
 * The password is checked first, so a too-short one does not burn the link.
 */
export function acceptMemberInvitation(
  db: DatabaseSync,
  token: string,
  input: {
    readonly name: string;
    readonly login: string;
    readonly password: string;
  },
  now: () => string,
): MemberId {
  assertWebPassword(input.password);
  const members = createGlobalRepositories(db, "read").members.list();
  const effect = value(
    acceptInvitation(
      members,
      byToken(db, token),
      { name: input.name, login: input.login },
      ports(db, now),
      projectIds(db),
    ),
  );
  persist(db, effect);
  const member = effect.members[0];
  if (member === undefined)
    throw new Error("accepted invitation without member");
  setMemberPassword(db, member.id, input.password, now);
  return member.id;
}

/** The member behind a reset link: new password, every old session revoked. */
export function acceptMemberPasswordReset(
  db: DatabaseSync,
  token: string,
  password: string,
  now: () => string,
): MemberId {
  assertWebPassword(password);
  const members = createGlobalRepositories(db, "read").members.list();
  const effect = value(
    completePasswordReset(members, byToken(db, token), ports(db, now)),
  );
  persist(db, effect);
  const member_id = effect.data.member_id;
  if (member_id === null) throw new Error("reset link without member");
  setMemberPassword(db, member_id, password, now);
  return member_id;
}

/**
 * ADR 0013 §4.5: deactivate, revoke every session and void the open links
 * issued for the member, in one transaction; the event records both.
 */
export function deactivateMemberAccount(
  db: DatabaseSync,
  actor: MemberActor,
  member_id: MemberId,
  now: () => string,
): MemberEffect {
  const members = createGlobalRepositories(db, "read").members.list();
  const at = now();
  const open = listMemberInvitations(db).filter(
    (invitation) =>
      invitation.member_id === member_id && invitationOpen(invitation, at),
  );
  const effect = value(
    deactivateMember(members, actor, member_id, ports(db, now), {
      revoked_sessions: countMemberSessions(db, member_id),
      voided_invitations: open.map((invitation) => invitation.id),
    }),
  );
  if (effect.events.length === 0) return effect;
  persistMemberEffect(createGlobalRepositories(db, "write"), effect);
  revokeMemberSessions(db, member_id, now);
  // C-990 (ADR 0013 §4.5): their Feishu binding goes with the account.
  removeFeishuMember(db, member_id);
  for (const invitation of open)
    prepare(db, "UPDATE member_invitations SET doc = ? WHERE id = ?").run(
      JSON.stringify({ ...invitation, revoked_at: at }),
      invitation.id,
    );
  return effect;
}

/** Restore the account only; old sessions and links stay revoked. */
export function activateMemberAccount(
  db: DatabaseSync,
  actor: MemberActor,
  member_id: MemberId,
  now: () => string,
): MemberEffect {
  const members = createGlobalRepositories(db, "read").members.list();
  const effect = value(
    activateMember(members, actor, member_id, ports(db, now)),
  );
  persistMemberEffect(createGlobalRepositories(db, "write"), effect);
  return effect;
}

/**
 * C-988 (ADR 0013 §3.2): the administrator replaces a member's project
 * grants; the `member_grants_changed` event records before and after.
 */
export function setMemberProjectGrants(
  db: DatabaseSync,
  actor: MemberActor,
  member_id: MemberId,
  grants: readonly ProjectGrantInput[],
  now: () => string,
): readonly MemberProjectGrant[] {
  const repos = createGlobalRepositories(db, "write");
  const effect = value(
    setMemberGrants(
      repos.members.list(),
      actor,
      member_id,
      memberProjectGrants(db, member_id),
      grants,
      projectIds(db),
      ports(db, now),
    ),
  );
  persistMemberGrants(db, member_id, effect.put, effect.removed);
  for (const event of effect.events) repos.global_events.append(event);
  return effect.data;
}
