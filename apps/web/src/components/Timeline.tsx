import { isHumanAuthor } from "@cardigan/domain";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AttachmentView,
  CardDetail,
  CardiganClient,
  EditedComment,
  PendingHandler,
  ReferencedAttachment,
  TimelineEntryView,
} from "../api.js";
import {
  type AttachmentRefs,
  attachmentTarget,
  entryAttachmentRefs,
  usedRefSlots,
} from "../attachment-refs.js";
import { useCurrentMemberId } from "../current-member.js";
import { eventLabel, markedDoneLabel } from "../events.js";
import { renderMarkdown } from "../markdown.js";
import { linkableReferences, linkifyReferences } from "../refs.js";
import { statusLabel } from "../status.js";
import { AttachmentCaption, attachmentName } from "./AttachmentCaption.js";
import { AttachmentList, splitSuperseded } from "./AttachmentGrid.js";
import { AttachmentPreview, isBitmap } from "./AttachmentPreview.js";
import { AttachmentRefBody } from "./AttachmentRefBody.js";
import { AudioPreview, isAudio } from "./AudioPreview.js";
import { CommentBox } from "./CommentBox.js";
import { CommentHistory, lastNotified } from "./CommentHistory.js";
import { EmptyState, LongContent, Time } from "./Foundation.js";
import { timelineOwnEntryClassName } from "./layout/TimelineHeadLayout.js";
import { mergeBlockerMessage } from "./MergeBlockers.js";
import { MergeCheck } from "./MergeCheck.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { TimelineContent } from "./TimelineContent.js";
import {
  TimelineActor,
  TimelineHeader,
  TimelineIcon,
} from "./TimelineHeader.js";
import { Button } from "./ui/button.js";
import { Prose } from "./ui/prose.js";
import { isVideo, VideoPreview } from "./VideoPreview.js";

/**
 * The card's timeline (M5 plan §3.7, §8.4 of the development plan).
 *
 * Entries are typed, and each type gets its own label and look so a decision is
 * not mistaken for a comment. The body is Markdown written by a human or an
 * Agent: it goes through the sanitising renderer, and identifiers only become
 * links through the entry's server-resolved `references` with `exists: true`.
 */

const TYPE_LABELS: Readonly<Record<string, string>> = {
  comment: "评论",
  instruction: "指令",
  delivery: "交付",
  review: "审核",
  decision_request: "请求拍板",
  decision_resolved: "拍板结果",
  human_action: "人工事项",
  handoff: "交接",
  status_change: "状态变化",
  system: "系统",
};

/** C-822: a human action's entries name who handles it now, as Needs You does. */
const HUMAN_ACTION_LABELS: Readonly<Record<PendingHandler, string>> = {
  owner: "待你执行",
  operator: "交给张良",
  pm: "PM 处理中",
  host: "待主机操作",
  system: "人工事项",
  done: "人工事项已处理",
};
const entryLabel = (entry: TimelineEntryView) =>
  entry.type === "human_action" && entry.human_action_handler
    ? HUMAN_ACTION_LABELS[entry.human_action_handler]
    : (TYPE_LABELS[entry.type] ?? "系统记录");

export const decisionStatusLabel = statusLabel;

/** `assignment:A-1` → `A-1`; `human` → 所有者; `human:M-n` → 成员; `system` → 系统. */
export function authorLabel(author: string): string {
  if (author === "human") return "所有者";
  if (isHumanAuthor(author)) return "成员";
  if (author === "system") return "系统";
  return author.startsWith("assignment:")
    ? author.slice("assignment:".length)
    : author;
}

export interface TimelineProps {
  readonly projectId: string;
  readonly cardId: string;
  readonly entries: readonly import("../api.js").TimelineEntryView[];
  readonly attachments: readonly AttachmentView[];
  /**
   * C-1007: what an edited comment's `#` list offers when `attachments` holds
   * only the loaded entries' files; defaults to `attachments`.
   */
  readonly commentAttachments?: readonly AttachmentView[];
  /** C-1007: someone started editing a comment (see `CommentBox.onEngage`). */
  readonly onCommentEngage?: (() => void) | undefined;
  readonly detail?: CardDetail;
  readonly typeFilter?: string;
  readonly authorFilter?: string;
  readonly anchor?: string | undefined;
  /**
   * C-615: other cards' attachments bodies may name; defaults to
   * `detail.referenced_attachments`.
   */
  readonly referencedAttachments?: readonly ReferencedAttachment[];
  /** C-995: edits the person's own comments; without it there is no “编辑”. */
  readonly client?: CardiganClient | undefined;
  /** C-995: a comment was edited; refresh the card. */
  readonly onEdited?: (() => void) | undefined;
}

/** C-995: how long the save notice stays. */
export const EDIT_NOTICE_MS = 4000;
const NO_EDITS: ReadonlyMap<string, EditedComment> = new Map();

/**
 * C-995: the entry at the version the server returned for the person's own
 * edit, until a read brings that version or a newer one.
 */
export function withSavedEdit(
  entry: TimelineEntryView,
  saved: EditedComment | undefined,
): TimelineEntryView {
  if (!saved?.edited || (entry.edited?.revision ?? 1) >= saved.edited.revision)
    return entry;
  return {
    ...entry,
    body: saved.body,
    mentions: saved.mentions,
    edited: saved.edited,
    ...(saved.revisions ? { revisions: saved.revisions } : {}),
  };
}

/**
 * C-995: the person's own plain comment, which the server lets them edit;
 * comments bound to a decision, an action or a delivery, retracted or
 * replaced ones keep their words.
 */
export const editableComment = (
  entry: TimelineEntryView,
  entries: readonly TimelineEntryView[],
  memberId?: string,
) =>
  ownComment(entry, memberId) &&
  !entry.retracted &&
  entry.decision_id === undefined &&
  entry.human_action_id === undefined &&
  entry.delivery_id === undefined &&
  !entries.some((other) => other.supersedes === entry.id);

export const timelineCategory = (entry: TimelineEntryView) =>
  entry.type.startsWith("decision_")
    ? "decision"
    : ["system", "status_change"].includes(entry.type)
      ? "system"
      : entry.type;
export const timelineAuthor = (entry: TimelineEntryView) =>
  isHumanAuthor(entry.author)
    ? "human"
    : entry.author === "system"
      ? "system"
      : entry.author_role === "pm"
        ? "pm"
        : "agent";
/** C-962: a comment the person signed in to this Workbench wrote. */
export const ownComment = (entry: TimelineEntryView, memberId?: string) =>
  memberId !== undefined &&
  entry.type === "comment" &&
  isHumanAuthor(entry.author) &&
  entry.member?.id === memberId;
const timelineAliases = (entry: TimelineEntryView) =>
  [
    entry.delivery_id && `delivery-${entry.delivery_id}`,
    entry.review_id && `review-${entry.review_id}`,
    entry.decision_id && `decision-${entry.decision_id}`,
    entry.human_action_id && `human-action-${entry.human_action_id}`,
  ].filter((id): id is string => Boolean(id));

export const targetsEntry = (entry: TimelineEntryView, anchor?: string) =>
  anchor !== undefined &&
  (anchor === `entry-${entry.id}` || timelineAliases(entry).includes(anchor));

function timelineDay(entry: TimelineEntryView) {
  const date = new Date(entry.created_at);
  if (!Number.isFinite(date.getTime()))
    return { key: "unknown", label: "日期未知" };
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    key: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    label: new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "long",
      day: "numeric",
    }).format(date),
  };
}

/** Group before filtering: hidden comments must not make separated system rows consecutive. */
export function timelineGroups(entries: readonly TimelineEntryView[]) {
  const groups: TimelineEntryView[][] = [];
  for (const entry of [...entries].sort(
    (a, b) =>
      Date.parse(b.created_at) - Date.parse(a.created_at) ||
      b.event_seq - a.event_seq,
  )) {
    const last = groups.at(-1),
      previous = last?.at(-1);
    if (
      previous &&
      timelineDay(entry).key === timelineDay(previous).key &&
      timelineCategory(entry) === "system" &&
      timelineCategory(previous) === "system" &&
      entry.event_type &&
      entry.event_type === previous.event_type &&
      entry.author === previous.author &&
      !entry.retracted &&
      !previous.retracted
    )
      last?.push(entry);
    else groups.push([entry]);
  }
  return groups;
}
export function Timeline({
  projectId,
  cardId,
  entries,
  attachments,
  commentAttachments = attachments,
  onCommentEngage,
  detail,
  typeFilter = "",
  authorFilter = "",
  anchor,
  referencedAttachments,
  client,
  onEdited,
}: TimelineProps) {
  const memberId = useCurrentMemberId();
  const [editing, setEditing] = useState<string>();
  const [savedEdits, setSavedEdits] = useState(NO_EDITS);
  const [notice, setNotice] = useState<string>();
  // After the box closes, focus goes back to the comment's “编辑”.
  const returnFocus = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), EDIT_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (editing !== undefined || returnFocus.current === undefined) return;
    document
      .getElementById(`entry-${returnFocus.current}`)
      ?.querySelector<HTMLElement>("[data-comment-edit]")
      ?.focus();
    returnFocus.current = undefined;
  }, [editing]);
  const shown = useMemo(
    () =>
      entries.map((entry) => withSavedEdit(entry, savedEdits.get(entry.id))),
    [entries, savedEdits],
  );
  const canEdit = !!client?.editComment;
  const closeEdit = (id: string) => {
    returnFocus.current = id;
    setEditing(undefined);
  };
  const groups = timelineGroups(shown)
    .map((group) =>
      group.filter(
        (entry) =>
          ((!typeFilter || timelineCategory(entry) === typeFilter) &&
            (!authorFilter || timelineAuthor(entry) === authorFilter)) ||
          targetsEntry(entry, anchor) ||
          // A comment being edited stays, so a filter change keeps its draft.
          entry.id === editing,
      ),
    )
    .filter((group) => group.length);
  if (!groups.length)
    return (
      <EmptyState>
        {shown.length
          ? "没有符合筛选条件的条目。调整筛选后继续查看。"
          : "还没有时间线条目。评论、交付和审核会记录在这里。"}
      </EmptyState>
    );
  // Entity links belong to their earliest event (the server's anchor-window
  // contract), not the first displayed result/review in a newest-first list.
  const aliasRows = new Map<string, TimelineEntryView>();
  for (const entry of groups.flat()) {
    for (const id of timelineAliases(entry)) {
      const owner = aliasRows.get(id);
      if (!owner || entry.event_seq < owner.event_seq) aliasRows.set(id, entry);
    }
  }
  const known = timelineAttachmentRefs(
    attachments,
    referencedAttachments ?? detail?.referenced_attachments,
    cardId,
  );
  const row = (entry: TimelineEntryView, nested = false) => {
    const related = attachments.filter(
      (a) =>
        (a.attach_to.kind === "timeline_entry" &&
          a.attach_to.id === entry.id) ||
        (entry.type === "delivery" &&
          a.attach_to.kind === "delivery" &&
          a.attach_to.id === entry.delivery_id) ||
        // C-899: files given with a decision answer or action completion.
        !!entry.attachment_ids?.includes(a.id),
    );
    const { current, superseded } = splitSuperseded(related);
    const structured =
      detail &&
      ((entry.type === "delivery" &&
        detail.deliveries.some((d) => d.id === entry.delivery_id)) ||
        (entry.type === "review" &&
          detail.reviews.some((r) => r.id === entry.review_id)) ||
        (entry.type.startsWith("decision_") &&
          detail.decisions.some((d) => d.id === entry.decision_id)));
    return (
      <li
        className={`timeline-entry timeline-${entry.type}${["delivery", "review", "decision"].includes(timelineCategory(entry)) ? " timeline-record" : ""}${entry.retracted ? " timeline-retracted" : ""}${ownComment(entry, memberId) ? ` ${timelineOwnEntryClassName}` : ""}`}
        key={entry.id}
        id={`entry-${entry.id}`}
        data-timeline-type={entry.type}
      >
        {!nested && <TimelineIcon entry={entry} />}
        {timelineAliases(entry).map((id) =>
          aliasRows.get(id)?.id === entry.id ? (
            <span key={id} id={id} className="anchor-target" />
          ) : null,
        )}
        {entry.merge_check ? (
          <>
            <TimelineHeader entry={entry} action="合并检查" />
            <MergeCheck check={entry.merge_check} projectId={projectId} />
          </>
        ) : structured && detail ? (
          <TimelineContent
            entry={entry}
            detail={detail}
            projectId={projectId}
            cardId={cardId}
          />
        ) : (
          <>
            <TimelineHeader
              entry={entry}
              action={entryLabel(entry)}
              edited={
                entry.edited &&
                (entry.revisions?.length ? (
                  <CommentHistory
                    entry={entry}
                    attachments={entryAttachmentRefs(known, entry, attachments)}
                  />
                ) : (
                  <span>已编辑</span>
                ))
              }
              actions={
                canEdit &&
                editing === undefined &&
                editableComment(entry, shown, memberId) && (
                  <Button
                    variant="ghost"
                    data-comment-edit=""
                    aria-label={`编辑评论 ${entry.id}`}
                    onClick={() => setEditing(entry.id)}
                  >
                    编辑
                  </Button>
                )
              }
            />
            {editing === entry.id && client ? (
              <CommentBox
                client={client}
                projectId={projectId}
                cardId={cardId}
                attachments={commentAttachments}
                onEngage={onCommentEngage}
                referencedAttachments={
                  referencedAttachments ?? detail?.referenced_attachments
                }
                edit={{
                  entryId: entry.id,
                  body: entry.body,
                  usedSlots: usedRefSlots(entry.body, entry.id, attachments),
                  author: entry.author,
                  onSaved: (comment) => {
                    if (comment)
                      setSavedEdits((current) =>
                        new Map(current).set(entry.id, comment),
                      );
                    const notified = lastNotified(comment?.revisions);
                    setNotice(
                      notified.length
                        ? `已保存，已通知 ${notified.join("、")}`
                        : "已保存",
                    );
                    closeEdit(entry.id);
                    onEdited?.();
                  },
                  onCancel: () => closeEdit(entry.id),
                }}
              />
            ) : (
              <LongContent
                lines={["comment", "instruction"].includes(entry.type) ? 15 : 6}
              >
                <Prose text={entry.body}>
                  {entry.event_type === "card_marked_done" ? (
                    <div className="timeline-body completion-result">
                      {entry.body}
                    </div>
                  ) : (
                    <AttachmentRefBody
                      className="timeline-body markdown"
                      html={renderMarkdown(
                        linkifyReferences(
                          entry.merge_check_blocker
                            ? mergeBlockerMessage(entry.merge_check_blocker)
                            : entry.body,
                          linkableReferences(entry.references ?? []),
                          projectId,
                          cardId,
                        ),
                        {
                          attachments: entryAttachmentRefs(
                            known,
                            entry,
                            attachments,
                          ),
                        },
                      )}
                    />
                  )}
                </Prose>
              </LongContent>
            )}
          </>
        )}
        {!!current.length && (
          <AttachmentList attachments={current} basis="always" flow />
        )}
        {!!superseded.length && (
          <details className="superseded">
            <summary>已取代的附件（{superseded.length}）</summary>
            <AttachmentList attachments={superseded} basis="always" flow />
          </details>
        )}
      </li>
    );
  };
  const days = new Map<
    string,
    { label: string; groups: TimelineEntryView[][] }
  >();
  for (const group of groups) {
    const first = group[0];
    if (!first) continue;
    const day = timelineDay(first);
    if (!days.has(day.key)) days.set(day.key, { label: day.label, groups: [] });
    days.get(day.key)?.groups.push(group);
  }
  return (
    <div className="timeline-days">
      {/* Mounted at the first save only: a timeline keeps no idle live region. */}
      {notice !== undefined && <RequestFeedback message={notice} />}
      {[...days].map(([key, day]) => (
        <section
          className="timeline-day"
          key={key}
          aria-label={`${day.label}时间线`}
        >
          <h3>{day.label}</h3>
          <ol className="timeline">
            {day.groups.map((group) => {
              const first = group[0];
              if (!first) return null;
              if (timelineCategory(first) !== "system" || first.merge_check)
                return group.map((entry) => row(entry));
              const label =
                first.event_type === "assignment_released" && group.length > 1
                  ? `释放了 ${group.length} 个 Assignment`
                  : first.event_type === "card_marked_done" &&
                      group.length === 1
                    ? markedDoneLabel(first.card_resolution)
                    : `${eventLabel(first.event_type ?? "")}${group.length > 1 ? `（${group.length} 条）` : ""}`;
              const uploaded = attachments.filter((a) =>
                group.some((entry) => entry.attachment_id === a.id),
              );
              const images = uploaded.filter(isBitmap);
              const hasDetails =
                group.length > 1 ||
                group.some(
                  (entry) =>
                    entry.retracted ||
                    entry.event_type === "card_marked_done" ||
                    (entry.body.trim() &&
                      ![
                        entry.event_type,
                        eventLabel(entry.event_type ?? ""),
                      ].includes(entry.body.trim())),
                );
              return (
                <li
                  className={`system-group${hasDetails ? "" : " timeline-entry"}`}
                  key={first.id}
                  id={hasDetails ? undefined : `entry-${first.id}`}
                >
                  <TimelineIcon entry={first} />
                  <div className="system-line">
                    <TimelineActor entry={first} compact />
                    <span>{label}</span>
                    <Time value={first.created_at} relative />
                    {uploaded.map((a) => (
                      <span className="attachment-caption" key={a.id}>
                        {isBitmap(a) ? (
                          <AttachmentPreview
                            attachment={a}
                            images={images}
                            compact
                          />
                        ) : isVideo(a) ? (
                          <VideoPreview attachment={a} compact />
                        ) : isAudio(a) ? (
                          <AudioPreview attachment={a} compact />
                        ) : (
                          <a href={a.download_path} download>
                            下载 {attachmentName(a)}
                          </a>
                        )}
                        <AttachmentCaption attachment={a} />
                      </span>
                    ))}
                  </div>
                  {hasDetails && (
                    <details className="system-details">
                      <summary>
                        详情{group.length > 1 ? `（${group.length}）` : ""}
                      </summary>
                      <ol>{group.map((entry) => row(entry, true))}</ol>
                    </details>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}

/**
 * C-615: the attachments bodies may name by number: this card's own and the
 * other cards' ones the server let this page see.
 */
export function timelineAttachmentRefs(
  attachments: readonly AttachmentView[],
  referenced: readonly ReferencedAttachment[] | undefined,
  cardId: string,
): AttachmentRefs {
  return new Map(
    [...attachments, ...(referenced ?? [])].map((a) => [
      a.id,
      attachmentTarget(a, cardId),
    ]),
  );
}
