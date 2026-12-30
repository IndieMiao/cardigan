import type { CommandState } from "./commands/core.js";
import type { Employee } from "./employee.js";
import type {
  Author,
  Decision,
  Event,
  GroupCommentSource,
  TimelineEntry,
} from "./entities.js";
import {
  humanMemberOf,
  isHumanAuthor,
  isHumanDecider,
} from "./human-identity.js";
import type { MemberId } from "./ids.js";
import { activeOwner, type MemberView } from "./member.js";
import { groupCommentAuthorDisplay } from "./project-group.js";

export type EmployeeView = Pick<Employee, "id" | "name" | "title" | "avatar">;
export interface AuthorView {
  readonly member: MemberView | null;
  readonly employee: EmployeeView | null;
  readonly author_role: string | null;
  readonly author_display: string;
}
type AuthorState = Pick<
  CommandState,
  "assignments" | "employees" | "members"
> & {
  /**
   * C-987 (ADR 0013 §5.2): the owner when members arrived; a stored bare
   * `human` always shows this member. Unset: the current owner.
   */
  readonly legacy_human_member_id?: MemberId | null | undefined;
};

/** C-987: the person behind a human author, if the member still exists. */
function personOf(state: AuthorState, author: Author) {
  const members = state.members ?? [];
  if (author !== "human") {
    const id = humanMemberOf(author);
    return id ? members.find((m) => m.id === id) : undefined;
  }
  const legacy = state.legacy_human_member_id;
  return legacy ? members.find((m) => m.id === legacy) : activeOwner(members);
}

/** Resolve trusted stored identity; never parse a body or accept a claimed name. */
export function authorView(state: AuthorState, author: Author): AuthorView {
  const person = isHumanAuthor(author) ? personOf(state, author) : undefined;
  const member = person
    ? {
        id: person.id,
        name: person.name,
        title: person.title,
        avatar: person.avatar,
      }
    : null;
  const assignment = author.startsWith("assignment:")
    ? state.assignments.find((a) => a.id === author.slice(11))
    : undefined;
  const found = assignment?.employee_id
    ? state.employees?.find((e) => e.id === assignment.employee_id)
    : undefined;
  const employee = found
    ? {
        id: found.id,
        name: found.name,
        title: found.title,
        avatar: found.avatar,
      }
    : null;
  return {
    employee,
    member,
    author_role: assignment?.role_id ?? null,
    author_display:
      member?.name ??
      employee?.name ??
      (author === "human"
        ? "所有者"
        : isHumanAuthor(author)
          ? "成员"
          : author === "system"
            ? "系统"
            : `未命名的 ${assignment?.role_id ?? "Agent"}`),
  };
}

/**
 * C-1108: a timeline entry's author. A same-group PM's comment is stored as
 * `system` and reads as its source project and speaker
 * (`FNKA · 王熙凤（PM Office）`), never as this project's system or people.
 */
export function entryAuthorView(
  state: AuthorState,
  entry: {
    readonly author: Author;
    readonly group_source?: TimelineEntry["group_source"] | undefined;
  },
): AuthorView {
  if (!entry.group_source) return authorView(state, entry.author);
  return {
    member: null,
    employee: null,
    author_role: null,
    author_display: groupCommentAuthorDisplay(entry.group_source),
  };
}

/** C-1108: the speaker of a system-written cross-project comment event. */
export function eventGroupSource(
  event: Pick<Event, "type" | "actor" | "payload">,
): GroupCommentSource | undefined {
  if (event.type !== "comment_posted" || event.actor.kind !== "system")
    return undefined;
  const p = event.payload;
  if (!p || typeof p !== "object" || Array.isArray(p)) return undefined;
  const source = (p as Record<string, unknown>).group_source;
  return source &&
    typeof source === "object" &&
    typeof (source as GroupCommentSource).project_code === "string" &&
    typeof (source as GroupCommentSource).assignment_id === "string"
    ? (source as GroupCommentSource)
    : undefined;
}

/** Deliveries/reviews belong to the originating Run, not today's work-item owner. */
export function runAuthorView(
  state: AuthorState & Pick<CommandState, "runs">,
  run_id: string,
) {
  const assignment_id = state.runs.find((r) => r.id === run_id)?.assignment_id;
  const author: Author = assignment_id
    ? `assignment:${assignment_id}`
    : "system";
  return { author, ...authorView(state, author) };
}

/** Preserve stored decision identifiers while exposing the people behind them. */
export function decisionAuthorView(state: AuthorState, decision: Decision) {
  return {
    ...authorView(state, decision.raised_by ?? "system"),
    decider_view: isHumanDecider(decision.decider)
      ? authorView(state, decision.decider)
      : null,
    ...(decision.resolution
      ? {
          resolution: {
            ...decision.resolution,
            ...authorView(state, decision.resolution.resolved_by),
          },
        }
      : {}),
  };
}
