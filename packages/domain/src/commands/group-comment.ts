import type {
  Actor,
  Assignment,
  GroupCommentSource,
  TimelineEntry,
} from "../entities.js";
import type { CardId, ProjectId, TimelineEntryId } from "../ids.js";
import { isProjectCode, qualifyId, qualifyText } from "../project-code.js";
import {
  GROUP_COMMENT_TARGETS,
  type GroupCommentTarget,
  groupCardReadAccess,
  groupCommentRecipient,
  type ProjectGroup,
} from "../project-group.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  text,
} from "./core.js";

/**
 * C-1108: who leaves a cross-project comment. The caller (the MCP tool)
 * reads it from the speaker's own project in the same write transaction;
 * this command rechecks every rule against the target project's state.
 */
export interface GroupCommentWriter {
  readonly assignment: Assignment;
  readonly project_id: ProjectId;
  readonly project_code: string;
  /** The speaker's project group; undefined when it is in none. */
  readonly group: Pick<ProjectGroup, "projects"> | undefined;
  readonly employee_name: string | null;
}

export interface GroupCommentInput {
  readonly writer: GroupCommentWriter;
  /** The target card, in the target project (`state`). */
  readonly card_id: CardId;
  readonly body: string;
  /** Whom to notify: the target project's PM Office and/or PM Ops. */
  readonly mentions: readonly GroupCommentTarget[];
  /** An entry on the same target card this answers. */
  readonly reply_to?: TimelineEntryId;
  /** The speaker's own card this is about (a number of its own project). */
  readonly source_card_id?: CardId;
}

/**
 * C-1108: a standing PM Office or PM Ops of one project leaves a comment on
 * a card of another project in the same group. Only the system writes it
 * into the target project (`state`), as a `comment` authored by `system`
 * with `group_source` naming the source project and the speaker. It only
 * adds this one comment: no card, work item, decision, action or Run
 * changes, no references are resolved against the target project, and the
 * only notifications are the target's own PM Office or PM Ops, named by
 * their `@A-n`. Sensitive target cards are refused.
 */
export function recordGroupComment(
  state: CommandState,
  actor: Actor,
  p: GroupCommentInput,
  ports: CommandPorts,
) {
  return command(state, actor, "record_group_comment", ports, (d) => {
    const { writer } = p;
    const card = state.cards.find((c) => c.id === p.card_id);
    const access = groupCardReadAccess({
      assignment: writer.assignment,
      own_project: writer.project_id,
      group: writer.group,
      target_project: state.project_id,
      card,
    });
    ensure(
      access !== "none" || card === undefined,
      "unauthorized",
      "只有同组项目的常驻 PM Office、PM Ops 能在对方项目的卡上留话",
    );
    ensure(card, "not_found", "卡片不存在或无权读取。");
    ensure(
      access !== "summary",
      "unauthorized",
      "对方卡片已标为敏感，不能跨项目留话",
    );
    ensure(
      isProjectCode(writer.project_code),
      "validation_failed",
      "本项目还没有项目代号，不能跨项目留话",
    );
    ensure(
      writer.assignment.standing_mode === "office" ||
        writer.assignment.standing_mode === "ops",
      "unauthorized",
      "只有常驻 PM Office、PM Ops 能跨项目留话",
    );
    text(p.body, "body");
    const targets = [...new Set(p.mentions)];
    ensure(
      targets.length > 0 &&
        targets.every((t) =>
          (GROUP_COMMENT_TARGETS as readonly string[]).includes(t),
        ),
      "validation_failed",
      "mentions 要写 pm_office 或 pm_ops：跨项目留话只能点名对方项目的 PM Office、PM Ops",
    );
    const recipients = targets.map((target) => {
      const found = groupCommentRecipient(state.assignments, target);
      ensure(
        found,
        "validation_failed",
        `对方项目没有在岗的 ${target === "pm_office" ? "PM Office" : "PM Ops"}`,
      );
      return found;
    });
    if (p.reply_to !== undefined) {
      const entry = state.timeline.find((e) => e.id === p.reply_to);
      ensure(
        entry && entry.card_id === card.id,
        "validation_failed",
        "reply_to 要写这张对方卡上的时间线条目",
      );
    }
    const code = writer.project_code;
    const source: GroupCommentSource = {
      project_id: writer.project_id,
      project_code: code,
      assignment_id: qualifyId(code, writer.assignment.id),
      standing_mode: writer.assignment.standing_mode,
      employee_id: writer.assignment.employee_id ?? null,
      employee_name: writer.employee_name,
      ...(p.source_card_id
        ? { source_card_id: qualifyId(code, p.source_card_id) }
        : {}),
    };
    // The speaker's short numbers are its own project's: write them in full
    // so none reads as one of the target project.
    const body = qualifyText(code, p.body);
    d.emit(
      "comment_posted",
      card.id,
      { body, group_source: { ...source } },
      {
        type: "comment",
        body,
        refs: [],
        mentions: [...new Set(recipients.map((a) => `@${a.id}`))],
        group_source: source,
        ...(p.reply_to ? { reply_to: p.reply_to } : {}),
      },
    );
    return d.timeline[0] as TimelineEntry;
  });
}
