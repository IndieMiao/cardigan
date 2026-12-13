import type {
  Actor,
  Author,
  Decider,
  HumanActor,
  HumanAuthor,
  HumanProjectRole,
  HumanVia,
} from "./entities.js";
import type { MemberId, ProjectId } from "./ids.js";
import { activeOwner, type Member } from "./member.js";

/**
 * C-987 (ADR 0013 §3.3, §5): who a person is in commands and records.
 *
 * - Authentication builds a `HumanActor` with the member's ID, the effective
 *   role inside the project and the entry used; the domain never reads them
 *   from command parameters.
 * - Every new human write is `human:M-n`. The bare `human` only survives in
 *   records written before C-987 and reads as the pre-migration owner.
 */

const MEMBER_ID = /^M-[1-9][0-9]*$/u;
export const HUMAN_PROJECT_ROLES: readonly HumanProjectRole[] = [
  "owner",
  "member",
  "observer",
];
export const HUMAN_VIAS: readonly HumanVia[] = ["web", "cli", "feishu"];

/** Legacy `human` or a member author `human:M-n`. */
export function isHumanAuthor(
  author: string | null | undefined,
): author is "human" | HumanAuthor {
  return (
    author === "human" ||
    (typeof author === "string" &&
      author.startsWith("human:") &&
      MEMBER_ID.test(author.slice(6)))
  );
}
/** The member behind `human:M-n`; undefined for the legacy bare `human`. */
export function humanMemberOf(
  author: string | null | undefined,
): MemberId | undefined {
  return isHumanAuthor(author) && author !== "human"
    ? (author.slice(6) as MemberId)
    : undefined;
}
/** `human` (anyone allowed) or `human:M-n` (a named member) as a decider. */
export function isHumanDecider(
  decider: Decider | string | null | undefined,
): decider is "human" | HumanAuthor {
  return isHumanAuthor(decider);
}
export function humanAuthor(member_id: MemberId): HumanAuthor {
  return `human:${member_id}` as HumanAuthor;
}
/**
 * The stored author of one actor's writes. Also reads stored event actors:
 * a human event written before C-987 has no member and reads as `human`.
 */
export function actorAuthor(actor: Actor): Author {
  return actor.kind === "assignment"
    ? `assignment:${actor.assignment_id}`
    : actor.kind === "human"
      ? typeof actor.member_id === "string"
        ? humanAuthor(actor.member_id)
        : "human"
      : "system";
}

/** Why a human actor is not well formed; undefined when it is. */
export function humanActorError(actor: HumanActor): string | undefined {
  if (typeof actor.member_id !== "string" || !MEMBER_ID.test(actor.member_id))
    return "人类操作必须带成员编号";
  if (!HUMAN_PROJECT_ROLES.includes(actor.project_role))
    return "人类操作必须带本项目内的角色";
  if (!HUMAN_VIAS.includes(actor.via)) return "人类操作必须带操作入口";
  return undefined;
}

/**
 * C-987 (ADR 0013 §5.2): the member behind a stored author, for copying it
 * into a new record. A legacy bare `human` is the owner recorded at
 * migration (else the current owner); it stays `human` only when neither is
 * known.
 */
export function memberAuthorOf(
  state: {
    readonly members?: readonly Member[] | undefined;
    readonly legacy_human_member_id?: MemberId | null | undefined;
  },
  author: Author,
): Author {
  if (author !== "human") return author;
  const owner = state.legacy_human_member_id ?? activeOwner(state.members)?.id;
  return owner === undefined ? author : humanAuthor(owner);
}

/** The administrator acting inside this project (ADR 0013 §3.1). */
export function isAdminActor(actor: Actor): actor is HumanActor {
  return actor.kind === "human" && actor.project_role === "owner";
}

/**
 * C-987 (plan appendix C.1, ADR 0013 §7.2): evidence written by a person that
 * may authorize an administrator-only matter. Only the administrator counts,
 * or a legacy bare `human` written before members existed (then the only
 * person was the owner). A member that is not loaded never counts.
 */
export function adminAuthored(
  state: { readonly members?: readonly Member[] | undefined },
  author: string | null | undefined,
): boolean {
  if (author === "human") return true;
  const id = humanMemberOf(author);
  return (
    id !== undefined &&
    (state.members ?? []).some((m) => m.id === id && m.role === "owner")
  );
}

/**
 * C-987: a stored human event actor that was the administrator when it acted.
 * New events record the authenticated project role; events written before
 * C-987 carry no member and count as the pre-migration owner.
 */
export function adminEventActor(actor: {
  readonly kind: string;
  readonly member_id?: string;
  readonly project_role?: string;
}): boolean {
  if (actor.kind !== "human") return false;
  return actor.member_id === undefined || actor.project_role === "owner";
}

/**
 * C-987: internal projections that look at the project "as the person"
 * (Needs You phases, review-limit reminders, outbound summaries, shadow
 * comparisons) use the administrator's view. They never write.
 */
export function ownerViewActor(
  project_id: ProjectId,
  members?: readonly Member[],
): HumanActor {
  return {
    kind: "human",
    project_id,
    member_id: activeOwner(members)?.id ?? ("M-1" as MemberId),
    project_role: "owner",
    via: "cli",
  };
}

/** Owner-only branches inside member-level commands (plan §2.2 step 5/7). */
export const ADMIN_ONLY_MESSAGE = "这项操作仅限管理员";
