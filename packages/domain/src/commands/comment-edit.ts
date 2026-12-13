import { employeeNameKey } from "../employee.js";
import type {
  Author,
  Card,
  CommentRevision,
  TimelineEntry,
} from "../entities.js";
import { eventsAtSeq } from "../event-index.js";
import { humanAuthor } from "../human-identity.js";
import type { CardId, EventId, TimelineEntryId } from "../ids.js";
import { activeOwner } from "../member.js";
import { commentMentions } from "../mentions.js";
import { extractReferences } from "../references.js";
import {
  type CommandPorts,
  type CommandState,
  command,
  ensure,
  text,
} from "./core.js";

/** C-994: the event of one comment edit; the body is the full new text. */
export const COMMENT_EDITED = "comment_edited";

export interface CommentEditedPayload {
  readonly entry_id: TimelineEntryId;
  readonly revision: number;
  /** The full text after this edit. */
  readonly body: string;
  readonly mentions: readonly string[];
  /** Mentions no earlier revision had; only these are routed as new mentions. */
  readonly added_mentions: readonly string[];
  /** Events of the earlier revisions; whoever they reached hears of the edit. */
  readonly notified_event_ids: readonly EventId[];
  readonly work_item_id?: string;
}

/**
 * Stable comparison key of one mention: `@A-n`/`@W-n` by id, everything else
 * (employee names, roles) by the employee-name key, so `@Mary Jane` and
 * `@mary jane` are the same mention.
 */
function mentionKey(mention: string): string {
  const value = mention.replace(/^@/u, "").trim();
  return /^[aw]-\d+$/iu.test(value)
    ? value.toUpperCase()
    : employeeNameKey(value);
}

/** Every version of a comment, the original included. */
export function commentRevisions(
  entry: TimelineEntry,
  events: CommandState["events"],
): readonly CommentRevision[] {
  if (entry.revisions?.length) return entry.revisions;
  const posted = eventsAtSeq(events, entry.card_id, entry.event_seq).find(
    (event) => event.type === "comment_posted",
  );
  return [
    {
      revision: 1,
      body: entry.body,
      mentions: entry.mentions,
      author: entry.author,
      created_at: entry.created_at,
      ...(posted ? { event_id: posted.id } : {}),
    },
  ];
}

/**
 * Whether `editor` wrote the entry. Compared by the stored author identity,
 * never by "the actor is a human": human authors carry their member
 * (`human:M-n`, ADR 0013 / C-987), so another member's comment stays refused.
 * A legacy bare `human` comment was the owner's at migration
 * (`legacy_human_member_id`, else the current owner).
 */
export function sameCommentAuthor(
  state: Pick<CommandState, "members" | "legacy_human_member_id">,
  author: Author,
  editor: Author,
): boolean {
  if (author === editor) return true;
  if (author !== "human") return false;
  const owner = state.legacy_human_member_id ?? activeOwner(state.members)?.id;
  return owner !== undefined && editor === humanAuthor(owner);
}

/** A comment the card's story, distillation or invariants are bound to. */
function boundToCard(card: Card, id: TimelineEntryId): boolean {
  const quoted = JSON.stringify(id);
  return [card.story, card.distillations, card.invariants, card.story_source]
    .filter((part) => part !== undefined)
    .some((part) => JSON.stringify(part).includes(quoted));
}

/**
 * Why a timeline entry cannot be edited by its author, or undefined when it
 * can. Only plain comments qualify: decisions, human actions, deliveries,
 * reviews, system entries and story answers keep the words they were bound to.
 */
export function commentEditBlocker(
  state: Pick<CommandState, "timeline">,
  card: Card,
  entry: TimelineEntry,
): string | undefined {
  if (entry.type !== "comment")
    return "只有评论可以修改；系统条目、拍板、待办和交付不能修改";
  if (entry.retracted) return "已撤回的评论不能修改";
  if (
    entry.human_action_id !== undefined ||
    entry.decision_id !== undefined ||
    entry.delivery_id !== undefined
  )
    return "绑定拍板、待办或交付的评论不能修改";
  if (
    state.timeline.some(
      (other) =>
        other.card_id === entry.card_id && other.supersedes === entry.id,
    )
  )
    return "这条评论已被替换，请修改替换后的评论";
  if (boundToCard(card, entry.id))
    return "需求问题清单的答复、拆解方案或已绑定的记录不能修改";
  return undefined;
}

/**
 * C-994: the human edits their own comment. Every edit keeps a revision
 * (text, mentions, time, editor); the entry carries the latest text and an
 * `edited` marker. Agent tokens and other authors' entries are refused. The
 * `comment_edited` event carries the full new text and the mentions no earlier
 * revision had, so routing wakes only new mentions plus whoever already
 * received the comment.
 */
export function editComment(
  state: CommandState,
  actor: import("../entities.js").Actor,
  p: {
    readonly card_id: CardId;
    readonly entry_id: TimelineEntryId;
    readonly body: string;
    readonly mentions?: readonly string[];
  },
  ports: CommandPorts,
) {
  return command(state, actor, "edit_comment", ports, (d) => {
    ensure(
      actor.kind === "human",
      "unauthorized",
      "只有人能修改自己发的评论；Agent 不能修改评论",
    );
    const card = d.card(p.card_id);
    text(p.body, "body");
    const entry = state.timeline.find(
      (candidate) =>
        candidate.id === p.entry_id && candidate.card_id === p.card_id,
    );
    ensure(entry, "not_found", `${p.card_id} 上没有评论 ${p.entry_id}`);
    ensure(
      sameCommentAuthor(state, entry.author, d.author),
      "unauthorized",
      "只能修改自己发的评论",
    );
    const blocker = commentEditBlocker(state, card, entry);
    ensure(blocker === undefined, "illegal_transition", blocker ?? "");
    const mentions = commentMentions(
      p.body,
      p.mentions ?? [],
      state.employees ?? [],
      state.roles.map((role) => role.role_id),
    );
    ensure(
      p.body !== entry.body ||
        mentions.map(mentionKey).join("\n") !==
          entry.mentions.map(mentionKey).join("\n"),
      "validation_failed",
      "评论内容没有变化",
    );
    const revisions = commentRevisions(entry, state.events);
    const seen = new Set(
      revisions.flatMap((revision) => revision.mentions.map(mentionKey)),
    );
    const added = mentions.filter((mention) => !seen.has(mentionKey(mention)));
    const revision = (revisions.at(-1)?.revision ?? revisions.length) + 1;
    const payload: CommentEditedPayload = {
      entry_id: entry.id,
      revision,
      body: p.body,
      mentions,
      added_mentions: added,
      notified_event_ids: revisions.flatMap((r) =>
        r.event_id ? [r.event_id] : [],
      ),
      ...(entry.work_item_id ? { work_item_id: entry.work_item_id } : {}),
    };
    const event = d.emit(COMMENT_EDITED, card.id, { ...payload });
    const refs = [
      ...new Map(
        [...entry.refs, ...extractReferences(p.body)].map((ref) => [
          JSON.stringify(ref),
          ref,
        ]),
      ).values(),
    ];
    const next: TimelineEntry = {
      ...entry,
      body: p.body,
      mentions,
      refs,
      revisions: [
        ...revisions,
        {
          revision,
          body: p.body,
          mentions,
          author: d.author,
          created_at: event.created_at,
          event_id: event.id,
        },
      ],
      edited: {
        revision,
        at: event.created_at,
        by: d.author,
        event_seq: event.seq,
      },
    };
    d.timeline.push(next);
    return next;
  });
}

/**
 * The mentions a comment was posted with. Routing its `comment_posted` event
 * (even late, or again for a new owner) must not pick up later edits, which
 * route through their own `comment_edited` events.
 */
export function postedMentions(entry: TimelineEntry): readonly string[] {
  return entry.revisions?.[0]?.mentions ?? entry.mentions;
}

/** Agent reads: the latest text and the "已编辑" marker, not the history. */
export function agentTimelineEntry<T extends TimelineEntry>(
  entry: T,
): Omit<T, "revisions"> {
  if (entry.revisions === undefined) return entry;
  const { revisions: _history, ...latest } = entry;
  return latest;
}
