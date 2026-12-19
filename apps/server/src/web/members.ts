import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import {
  type Clock,
  type DomainError,
  type GlobalActor,
  type Member,
  type MemberId,
  type MemberProjectGrant,
  type ProjectGrantInput,
  parseId,
  updateMember,
} from "@cardigan/domain";
import {
  activateMemberAccount,
  deactivateMemberAccount,
  issueMemberInvitation,
  MemberAccountError,
  memberProjectGrants,
  persistMemberEffect,
  type Store,
  setMemberProjectGrants,
  type WebSession,
} from "@cardigan/store";
import { z } from "zod";
import {
  HttpRejection,
  methodNotAllowed,
  readJsonBody,
  sendJson,
} from "./http.js";
import { webAvatarPath } from "./read.js";

/**
 * C-989: the Workbench members page. Every route here is the administrator's:
 * `handleApi` refuses anyone else before routing, and each handler checks the
 * session again (`authorize`) inside the transaction it writes in, so a
 * demotion or deactivation committed first is seen. No permission rule is
 * added here: the member commands of C-986 / C-988 decide, as from the CLI.
 */
export interface MembersContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly store: Store;
  readonly clock: Clock;
  /** The path after `/api/members`. */
  readonly rest: string;
  /** ADR 0013 §9.2: links are only issued when members may sign in. */
  readonly allowMembers: boolean;
  /** The active administrator's session, or a throw. */
  readonly authorize: () => WebSession;
}

const role = z.enum(["member", "observer"]);
const grants = z
  .array(z.object({ project_id: z.string().min(1), role }).strict())
  .max(1000);
const invitationInput = z
  .object({
    role,
    grants: grants.optional(),
    hours: z.number().int().optional(),
  })
  .strict();
const roleInput = z.object({ role }).strict();
const grantsInput = z.object({ grants }).strict();

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new HttpRejection(
      400,
      "validation_failed",
      "提交的内容不完整，请刷新页面后重试",
    );
  return parsed.data;
}

function rejection(error: Pick<DomainError, "code" | "message">) {
  return new HttpRejection(
    error.code === "validation_failed"
      ? 400
      : error.code === "not_found"
        ? 404
        : error.code === "forbidden_tool" || error.code === "unauthorized"
          ? 403
          : 409,
    error.code,
    error.message,
  );
}

/** The administrator acting from this session (C-987: the event names them). */
function actor(session: WebSession): GlobalActor {
  if (!session.member_id)
    throw new HttpRejection(403, "owner_required", "仅管理员可以访问");
  return { kind: "human", member_id: session.member_id, role: "owner" };
}

/** One row of the members table, as the page shows it. */
function memberRow(
  member: Member,
  grants: readonly MemberProjectGrant[],
  lastLogin: string | undefined,
) {
  return {
    id: member.id,
    name: member.name,
    title: member.title,
    avatar: webAvatarPath(member.avatar),
    role: member.role,
    login: member.login ?? null,
    status: member.status,
    last_login_at: lastLogin ?? null,
    // The administrator reaches every project and holds no grant rows.
    grants:
      member.role === "owner"
        ? null
        : grants.map((grant) => ({
            project_id: grant.project_id,
            role: grant.role,
          })),
  };
}

function row(store: Store, member_id: MemberId) {
  const member = store.sessionMember(member_id);
  if (member === undefined)
    throw new HttpRejection(404, "not_found", `成员 ${member_id} 不存在`);
  return memberRow(
    member,
    memberProjectGrants(store.database, member_id),
    store.memberLastLogins().get(member_id),
  );
}

export async function serveMembers(c: MembersContext): Promise<void> {
  const { req, res, store, rest } = c;
  c.authorize();
  if (rest === "" || rest === "/") {
    if (req.method !== "GET") methodNotAllowed(["GET"]);
    const logins = store.memberLastLogins();
    const members = store.uow
      .read((tx) => tx.members.list())
      .map((member) =>
        memberRow(
          member,
          memberProjectGrants(store.database, member.id),
          logins.get(member.id),
        ),
      );
    sendJson(res, 200, {
      members,
      // C-1052: grants are offered only for projects in use.
      projects: store
        .activeProjects()
        .map((project) => ({ id: project.id, name: project.name })),
    });
    return;
  }

  if (req.method !== "POST") methodNotAllowed(["POST"]);
  const body = await readJsonBody(req);
  if (rest === "/invitations") {
    if (!c.allowMembers)
      throw new HttpRejection(
        403,
        "members_disabled",
        "当前执行模式只允许管理员登录，不能邀请成员",
      );
    const input = parse(invitationInput, body);
    const issued = account(c, (db, by, now) =>
      issueMemberInvitation(
        db,
        by,
        {
          role: input.role,
          ...(input.hours === undefined ? {} : { hours: input.hours }),
          ...(input.grants === undefined
            ? {}
            : { grants: input.grants as ProjectGrantInput[] }),
        },
        now,
      ),
    );
    // The token is shown this once; the store keeps only its hash.
    sendJson(res, 200, {
      id: issued.invitation.id,
      role: issued.invitation.role,
      grants: issued.invitation.grants ?? [],
      expires_at: issued.invitation.expires_at,
      token: issued.token,
    });
    return;
  }

  const match = /^\/([^/]+)\/(role|grants|deactivate|activate)$/.exec(rest);
  const member_id = decodeURIComponent(match?.[1] ?? "") as MemberId;
  if (match === null || !parseId("member", member_id).ok)
    throw new HttpRejection(404, "not_found", "not found");
  const action = match[2];
  if (action === "role") {
    const input = parse(roleInput, body);
    store.uow.run((tx) => {
      const result = updateMember(
        tx.members.list(),
        actor(c.authorize()),
        member_id,
        { role: input.role },
        { clock: c.clock, ids: tx.global_ids },
      );
      if (!result.ok) throw rejection(result.error);
      persistMemberEffect(tx, result.value);
    });
  } else if (action === "grants") {
    const input = parse(grantsInput, body);
    account(c, (db, by, now) =>
      setMemberProjectGrants(
        db,
        by,
        member_id,
        input.grants as ProjectGrantInput[],
        now,
      ),
    );
  } else if (action === "deactivate") {
    if (Object.keys(body).length > 0)
      throw new HttpRejection(400, "validation_failed", "停用不需要参数");
    account(c, (db, by, now) =>
      deactivateMemberAccount(db, by, member_id, now),
    );
  } else {
    if (Object.keys(body).length > 0)
      throw new HttpRejection(400, "validation_failed", "恢复不需要参数");
    account(c, (db, by, now) => activateMemberAccount(db, by, member_id, now));
  }
  // The page replaces this member's row with what the server now holds.
  sendJson(res, 200, row(store, member_id));
}

/** A member-account operation in one write transaction, as the session's administrator. */
function account<T>(
  c: MembersContext,
  operation: (db: DatabaseSync, by: GlobalActor, now: () => string) => T,
): T {
  try {
    return c.store.memberAccounts((db, now) =>
      operation(db, actor(c.authorize()), now),
    );
  } catch (error) {
    if (error instanceof MemberAccountError) throw rejection(error);
    throw error;
  }
}
