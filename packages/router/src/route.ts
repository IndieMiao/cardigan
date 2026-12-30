import type {
  Assignment,
  AssignmentId,
  CardId,
  Decision,
  EventId,
  HumanAction,
  JsonValue,
  Precheck,
  RoleId,
  TimelineEntry,
  WorkItem,
  WorkItemId,
} from "@cardigan/domain";
import {
  assignmentCanReadCard,
  authorPrecheckWaitHandled,
  CARD_WATCH_ENDED,
  CARD_WATCH_TRIGGERED,
  CROSS_PROJECT_LINK_CHANGED,
  canStartWork,
  cardTemplate,
  currentPreMergeVersions,
  decisionPossiblyStale,
  decisionQuestionPayload,
  EARLY_MERGE_CONFLICT,
  employeeNameKey,
  eventsAtSeq,
  eventsForWorkItem,
  eventsOfType,
  eventsOfTypes,
  flowAtLeast,
  followUpDraft,
  HUMAN_ACTION_OPERATOR_NAME,
  heldReleaseNotice,
  humanDecisionGroupKey,
  isCompletionVerifier,
  isDecisionOther,
  isHumanDecider,
  isOperatorAction,
  isPrecheckConflict,
  isReviewStale,
  latestMergeCheck,
  latestPrecheckConflict,
  managedPmOffice,
  mergeRequiresHuman,
  NEEDS_YOU_ITEM_READY,
  needsYouItemReady,
  type OfficePreMergeMoment,
  officeAlertRecipient,
  officeForEmployeeMention,
  officeOnDuty,
  officePendingPreMergeChecks,
  officePreMergePromptText,
  officeResolutionRecipient,
  PRE_MERGE_CHECK_OFFICE_PROMPTED,
  PRE_MERGE_CHECK_REMINDED,
  pmMergeCheckDelegationAllowed,
  postedMentions,
  precheckConflictHandling,
  requesterNotificationRecipient,
  reviewPassed,
  reviewWakeBlocked,
  screenshotCheckEnforced,
  storyTerminal,
  verificationTarget,
} from "@cardigan/domain";
import {
  payloadObject,
  payloadString,
  payloadStrings,
  type Recipient,
  type RouteCheck,
  type RoutedNotification,
  type RouteInput,
  type RouteProblem,
  type RouteResult,
  type RouterSnapshot,
  type RuleId,
  recipient,
} from "./types.js";

/**
 * M3.1 routing rules: development plan §6.4 (every row), §6.5 (all four mention
 * cases) and §7.2 (all five escalations), plus the §3.3 pipeline conditions of
 * the M3 plan (`docs/plans/phase-1-m3.md`).
 *
 * The principle (§6.4): notify whoever's next step this event changed — never
 * "everyone on the card" — and never notify the author about its own action.
 */

const succeeded = (item: WorkItem) =>
  item.kind === "produce"
    ? item.status === "accepted"
    : item.status === "passed";

const isActive = (assignment: Assignment): boolean =>
  assignment.status === "active";

const actorAssignmentId = (input: RouteInput): AssignmentId | undefined =>
  input.event.actor.kind === "assignment"
    ? input.event.actor.assignment_id
    : undefined;

/** The timeline entry of this event, which carries the mentions and work item. */
const entryOf = (input: RouteInput): TimelineEntry | undefined =>
  input.snapshot.timeline.find(
    (entry) =>
      entry.event_seq === input.event.seq &&
      entry.card_id === input.event.card_id,
  );

const itemOf = (input: RouteInput, id: WorkItemId | undefined) =>
  id === undefined
    ? undefined
    : input.snapshot.work_items.find((item) => item.id === id);

const assignmentOf = (input: RouteInput, id: AssignmentId | undefined) =>
  id === undefined
    ? undefined
    : input.snapshot.assignments.find((candidate) => candidate.id === id);

/** Assignments that serve a role on this card (standing ones always count). */
const assignmentsForRole = (
  input: RouteInput,
  role_id: string,
  card_id: CardId | undefined,
): readonly Assignment[] =>
  input.snapshot.assignments.filter((candidate) => {
    if (candidate.role_id !== role_id || !isActive(candidate)) return false;
    if (candidate.scope === "standing") return true;
    const item = input.snapshot.work_items.find(
      (work_item) => work_item.id === candidate.work_item_id,
    );
    return item === undefined ? true : item.card_id === card_id;
  });

const recipientKey = (to: Recipient): string =>
  `${to.kind}:${to.assignment_id ?? ""}`;

interface Draft {
  notifications: RoutedNotification[];
  checks: RouteCheck[];
  problems: RouteProblem[];
}

function note(
  input: RouteInput,
  draft: Draft,
  to: Recipient,
  kind: RoutedNotification["kind"],
  rule: RuleId,
  summary: string,
  extra: {
    work_item_id?: WorkItemId;
    run_kind?: RoutedNotification["run_kind"];
  } = {},
): void {
  // Own actions are normally silent (§6.4). Explicit recovery still needs to
  // run even when the owner triggered the original command.
  if (
    to.kind === "assignment" &&
    to.assignment_id === actorAssignmentId(input) &&
    ![
      "6.4/review reuse invalidated",
      "6.4/work item resumed",
      "C-769/review rejection withdrawn",
      "C-877/dependencies met after run",
    ].includes(rule)
  ) {
    return;
  }
  // The cause and the fresh-session request commit together. Only the request
  // wakes this resumed owner, even if the two events are routed on later ticks.
  // Other recipients and ordinary same-version recovery keep their old notes.
  const resumed = payloadStrings(input.event.payload, "resume_work_items");
  if (
    to.kind === "assignment" &&
    resumed.length &&
    // C-671: by work item from the index (the resumed card may be closed).
    resumed.some((work_item_id) =>
      eventsForWorkItem(input.snapshot.events, work_item_id).some((event) => {
        const p = payloadObject(event.payload);
        return (
          event.type === "work_item_resume_requested" &&
          p.trigger_event_id === input.event.id &&
          p.assignment_id === to.assignment_id
        );
      }),
    )
  )
    return;
  // One event produces at most one notification per recipient (M3.3 unique
  // constraint), so a comment that also mentions its own owner rings once.
  const key = `${to.kind}:${to.assignment_id ?? ""}`;
  if (
    draft.notifications.some(
      (existing) => recipientKey(existing.recipient) === key,
    )
  ) {
    return;
  }
  draft.notifications.push({
    recipient: to,
    kind,
    rule,
    event_id: input.event.id,
    seq: input.event.seq,
    card_id: input.event.card_id,
    work_item_id: extra.work_item_id,
    summary,
    ...(extra.run_kind ? { run_kind: extra.run_kind } : {}),
  });
}

function problem(
  draft: Draft,
  rule: RuleId,
  code: RouteProblem["code"],
  detail: string,
): void {
  draft.problems.push({ rule, code, detail });
}

function noteAssignment(
  input: RouteInput,
  draft: Draft,
  item: WorkItem | undefined,
  kind: RoutedNotification["kind"],
  rule: RuleId,
  summary: string,
  run_kind?: RoutedNotification["run_kind"],
): void {
  const assignment = assignmentOf(input, item?.assignment_id);
  if (item === undefined || assignment === undefined || !isActive(assignment)) {
    // C-237: the durable system fallback carries the cause and replaces this generic notice.
    if (
      item &&
      ["delivery_submitted", "delivery_verifier_added"].includes(
        input.event.type,
      ) &&
      (systemScheduled(input) ||
        input.snapshot.project_preferences?.find(
          (p) => p.id === input.snapshot.project_id,
        )?.system_auto_assign_verifiers === true) &&
      (
        input.snapshot.events &&
        eventsOfType(input.snapshot.events, "system_assignment_deferred")
      )?.some(
        (e) =>
          payloadString(e.payload, "work_item_id") === item.id &&
          payloadString(e.payload, "delivery_id") ===
            payloadString(input.event.payload, "delivery_id"),
      )
    )
      return;
    // Nobody can be woken: the PM Ops decides whether to create an Assignment.
    note(input, draft, recipient.pm_ops(), kind, rule, summary);
    return;
  }
  note(input, draft, recipient.assignment(assignment.id), kind, rule, summary, {
    work_item_id: item.id,
    ...(run_kind ? { run_kind } : {}),
  });
}

const subject = (input: RouteInput): string =>
  input.event.card_id ?? "the project";

const systemScheduled = (input: RouteInput): boolean =>
  input.snapshot.cards.some(
    (card) => card.id === input.event.card_id && flowAtLeast(card, 5),
  );

/** New work belongs to the current Ops, including cards created by Office. */
function routeCardPlanning(input: RouteInput, draft: Draft): void {
  const card = input.snapshot.cards.find((c) => c.id === input.event.card_id);
  if (!card || ["done", "cancelled"].includes(card.status)) return;
  if (card.story) {
    if (card.status !== "backlog")
      note(
        input,
        draft,
        recipient.pm_office(),
        "card",
        "story/decompose",
        `${card.id} 需要 Office 拆解。`,
      );
    return;
  }
  // First assignment and its exceptional fallback already carry the next action.
  if (
    input.snapshot.events.some(
      (e) =>
        e.card_id === card.id &&
        ((e.type === "work_item_assigned" &&
          payloadObject(e.payload).first_producer === true) ||
          (e.type === "system_assignment_deferred" &&
            payloadObject(e.payload).first_producer === true)),
    )
  )
    return;
  const author = assignmentOf(input, actorAssignmentId(input));
  if (
    author?.status === "active" &&
    author.scope === "standing" &&
    author.role_id === "pm" &&
    author.standing_mode === "ops"
  )
    return;
  note(
    input,
    draft,
    recipient.pm_ops(),
    "card",
    "6.4/card needs planning",
    `${card.id} 有待安排的卡片更新，请读取当前状态并安排工作。`,
  );
}

/**
 * Employee status/name may have changed since posting. Unknown names still
 * behave like ordinary text; only registered roles retain role routing.
 */
function knownMentions(
  input: RouteInput,
  raw: readonly string[],
): readonly string[] {
  if (input.snapshot.roles === undefined) return raw;
  return raw.filter((mention) => {
    const text = mention.replace(/^@/u, "");
    return (
      /^[AW]-\d+$/u.test(text) ||
      input.snapshot.roles?.some((role) => role.role_id === text) ||
      input.snapshot.employees?.some(
        (employee) =>
          employee.status === "active" &&
          employeeNameKey(employee.name) === employeeNameKey(text),
      )
    );
  });
}

/**
 * C-994: an edited comment wakes only the mentions no earlier revision had,
 * by the same §6.5 rules as a new comment (an ambiguous role is still refused
 * as a routing problem). Whoever already received the comment through its
 * earlier revisions hears once that it changed; the event carries the full
 * new text. Removed mentions withdraw nothing.
 */
function routeCommentEdit(input: RouteInput, draft: Draft): void {
  if (input.event.actor.kind !== "human") return;
  const payload = input.event.payload;
  const entry_id = payloadString(payload, "entry_id");
  const card_id = input.event.card_id;
  const entry = input.snapshot.timeline.find(
    (candidate) => candidate.id === entry_id && candidate.card_id === card_id,
  );
  const item = itemOf(
    input,
    (entry?.work_item_id ?? payloadString(payload, "work_item_id")) as
      | WorkItemId
      | undefined,
  );
  // Earlier recipients first: one "评论已修改" each, never a second mention.
  const sources = payloadStrings(payload, "notified_event_ids") as EventId[];
  const notified =
    sources.length && input.notified ? input.notified(sources) : [];
  for (const { recipient: to, kind } of notified) {
    if (kind !== "comment" || to.kind === "needs_you") continue;
    if (to.kind === "assignment") {
      const target = assignmentOf(input, to.assignment_id);
      if (
        !target ||
        !isActive(target) ||
        (card_id &&
          !assignmentCanReadCard(target, card_id, input.snapshot.work_items))
      )
        continue;
    }
    note(
      input,
      draft,
      to,
      "comment",
      "C-994/comment edited",
      `${entry_id ?? "评论"} 评论已修改，事件里带修改后的全文`,
      item &&
        to.kind === "assignment" &&
        item.assignment_id === to.assignment_id
        ? { work_item_id: item.id }
        : {},
    );
  }
  const mentions = knownMentions(
    input,
    payloadStrings(payload, "added_mentions"),
  );
  if (mentions.length > 0) routeMentions(input, draft, mentions, card_id);
}

/** §6.4: a comment on a work item wakes that work item's Assignment. */
function routeComment(input: RouteInput, draft: Draft): void {
  const entry = entryOf(input);
  const work_item_id =
    entry?.work_item_id ?? payloadString(input.event.payload, "work_item_id");
  const mentions = knownMentions(
    input,
    entry
      ? postedMentions(entry)
      : payloadStrings(input.event.payload, "mentions"),
  );
  if (
    input.event.actor.kind === "human" &&
    !mentions.length &&
    input.snapshot.cards.some((c) => c.id === input.event.card_id && c.story)
  ) {
    note(
      input,
      draft,
      recipient.pm_office(),
      "comment",
      "story/discuss",
      `需求卡 ${subject(input)} 有人的评论，请 Office 跟进。`,
    );
    note(
      input,
      draft,
      recipient.pm_ops(),
      "story_fyi",
      "story/discuss",
      `知会：需求卡 ${subject(input)} 的评论已交 Office。`,
    );
    return;
  }
  const item = itemOf(input, work_item_id as WorkItemId | undefined);

  if (item !== undefined) {
    noteAssignment(
      input,
      draft,
      item,
      "comment",
      "6.4/work-item comment",
      `new comment on ${item.id}`,
    );
  }
  routeDecisionAnswer(input, draft, entry);

  if (mentions.length > 0) {
    routeMentions(input, draft, mentions, item?.card_id);
    routeStoryReplyWithMentions(input, draft, entry);
    return;
  }
  if (item !== undefined) return;

  // §6.4: human card comments use the logical Ops inbox, including while Ops
  // is unavailable. The dispatcher merges pending comments into one bell.
  if (input.event.actor.kind === "human") {
    note(
      input,
      draft,
      recipient.pm_ops(),
      "comment",
      "6.4/card comment without mention",
      `comment from the human on ${subject(input)}`,
    );
  }
}

/**
 * C-748: the human's reply to the Office's own story discussion (a change
 * request on a proposal, or answers to its question checklist) still reaches
 * the Office when the comment @mentions someone else. The mentioned targets
 * keep their notifications; nobody else is added.
 */
function routeStoryReplyWithMentions(
  input: RouteInput,
  draft: Draft,
  entry: TimelineEntry | undefined,
): void {
  if (input.event.actor.kind !== "human" || !entry) return;
  const story = input.snapshot.cards.find(
    (c) => c.id === input.event.card_id,
  )?.story;
  if (!story) return;
  const replied =
    entry.reply_to !== undefined &&
    ((story.proposals ?? []).some((p) => p.entry_id === entry.reply_to) ||
      (story.question_groups ?? []).some((g) => g.id === entry.reply_to));
  const answered = (story.question_groups ?? []).some((g) =>
    g.questions.some((q) => q.resolution?.entry_id === entry.id),
  );
  if (!replied && !answered) return;
  if (officeAlreadyTold(input, draft)) return;
  note(
    input,
    draft,
    recipient.pm_office(),
    "comment",
    "story/discuss",
    `需求卡 ${subject(input)} 有人对拆解讨论的回复，请 Office 跟进。`,
  );
}

/** The Office already has a note on this event, logically or as itself. */
function officeAlreadyTold(input: RouteInput, draft: Draft): boolean {
  const office = officeOnDuty(input.snapshot.assignments);
  return draft.notifications.some(
    (n) =>
      n.recipient.kind === "pm_office" ||
      (office !== undefined &&
        n.recipient.kind === "assignment" &&
        n.recipient.assignment_id === office.id),
  );
}

/**
 * C-748: the human confirmed a story proposal. Ring the Office at once with
 * the version and the children it opened, so it stops asking the owner to
 * confirm; PM Ops gets an FYI. A replayed confirmation emits no event.
 */
function routeStoryProposalConfirmed(input: RouteInput, draft: Draft): void {
  if (input.event.actor.kind !== "human") return;
  const story = input.snapshot.cards.find(
    (c) => c.id === input.event.card_id && c.story,
  );
  if (!story) return;
  const version = payloadObject(input.event.payload).version;
  const card_ids = payloadStrings(input.event.payload, "card_ids");
  const what = `需求卡 ${story.id} 拆解方案第 ${String(version)} 版已由所有者确认，开出 ${card_ids.length} 张子卡：${card_ids.join("、") || "无"}`;
  note(
    input,
    draft,
    recipient.pm_office(),
    "card",
    "story/proposal confirmed",
    `${what}。不再等待确认，勿再催所有者。`,
  );
  note(
    input,
    draft,
    recipient.pm_ops(),
    "story_fyi",
    "story/proposal confirmed",
    `知会：${what}。`,
  );
}

/**
 * C-748: the human cancelled a story card, which also drops its proposal.
 * Ring the Office so it stops asking the owner about it. Children cancelled
 * with it are not story cards and route as before.
 */
function routeStoryCancelled(input: RouteInput, draft: Draft): void {
  if (input.event.actor.kind !== "human") return;
  const story = input.snapshot.cards.find(
    (c) => c.id === input.event.card_id && c.story,
  );
  if (!story) return;
  const previous = input.snapshot.events
    .filter(
      (e) =>
        e.card_id === input.event.card_id &&
        e.seq < input.event.seq &&
        ["card_created", "card_updated"].includes(e.type),
    )
    .sort((a, b) => b.seq - a.seq)[0];
  if (previous && payloadString(previous.payload, "status") === "cancelled")
    return;
  if (officeAlreadyTold(input, draft)) return;
  note(
    input,
    draft,
    recipient.pm_office(),
    "card",
    "story/cancelled",
    `需求卡 ${story.id} 已由所有者取消，拆解方案不再等待确认，勿再催所有者。`,
  );
}

/**
 * C-619: the verifier's reply to a decision-bound question goes back to PM
 * Ops, who holds the decision. Only the asked verifier's own reply counts.
 */
function routeDecisionAnswer(
  input: RouteInput,
  draft: Draft,
  entry: TimelineEntry | undefined,
): void {
  if (!entry?.reply_to || input.event.actor.kind !== "assignment") return;
  const asked = input.snapshot.timeline.find(
    (t) => t.id === entry.reply_to && t.card_id === entry.card_id,
  );
  if (asked?.type !== "instruction") return;
  // C-671: by (card, seq) from the index; the asking card may have closed.
  const question = decisionQuestionPayload(
    eventsAtSeq(input.snapshot.events, asked.card_id, asked.event_seq)[0],
  );
  if (
    !question ||
    question.question.assignment_id !== input.event.actor.assignment_id
  )
    return;
  note(
    input,
    draft,
    recipient.pm_ops(),
    "comment",
    "6.4/decision question answered",
    `${question.work_item_id} 的审核员已在 ${entry.id} 答复 ${question.decision_id} 的提问（${asked.id}），请据此处理该拍板。`,
  );
}

/** §6.5: the four @mention cases. */
function routeMentions(
  input: RouteInput,
  draft: Draft,
  mentions: readonly string[],
  card_id: CardId | undefined,
): void {
  for (const mention of mentions) {
    const text = mention.replace(/^@/u, "");
    const explicit = /^([AW])-(\d+)$/u.exec(text);
    if (explicit !== null) {
      if (explicit[1] === "A") {
        const target = assignmentOf(input, text as AssignmentId);
        if (target === undefined || !isActive(target)) {
          draft.problems.push({
            rule: "6.5/explicit assignment or work item",
            code: "unknown_mention",
            detail: `@${text} is not an active Assignment`,
          });
          continue;
        }
        if (
          input.event.card_id &&
          !assignmentCanReadCard(
            target,
            input.event.card_id,
            input.snapshot.work_items,
          )
        ) {
          const detail = `@${text} 无权读取本卡，未向其投递；已转交 PM Ops，请在该 Assignment 所属卡片联系，或指定本卡负责人。`;
          problem(
            draft,
            "6.5/explicit assignment or work item",
            "assignment_cannot_read_card",
            detail,
          );
          note(
            input,
            draft,
            recipient.pm_ops(),
            "escalation",
            "6.5/explicit assignment or work item",
            detail,
          );
          continue;
        }
        note(
          input,
          draft,
          recipient.assignment(target.id),
          "comment",
          "6.5/explicit assignment or work item",
          `mentioned in a comment on ${subject(input)}`,
        );
        continue;
      }
      const item = itemOf(input, text as WorkItemId);
      if (item === undefined) {
        problem(
          draft,
          "6.5/explicit assignment or work item",
          "unknown_mention",
          `@${text} is not a work item of this card`,
        );
        continue;
      }
      if (item.assignment_id === undefined) {
        // Explicitly named, but the work item has no one to wake.
        problem(
          draft,
          "6.5/explicit assignment or work item",
          "mentioned_work_item_unassigned",
          `@${text} has no Assignment yet`,
        );
        note(
          input,
          draft,
          recipient.pm_ops(),
          "comment",
          "6.5/no assignment for the role",
          `mention of the unassigned ${item.id}`,
        );
        continue;
      }
      noteAssignment(
        input,
        draft,
        item,
        "comment",
        "6.5/explicit assignment or work item",
        `mentioned in a comment on ${subject(input)}`,
      );
      continue;
    }

    const employee = input.snapshot.employees?.find(
      (candidate) =>
        candidate.status === "active" &&
        employeeNameKey(candidate.name) === employeeNameKey(text),
    );
    if (employee !== undefined) {
      const candidates = input.snapshot.assignments.filter(
        (candidate) =>
          candidate.employee_id === employee.id &&
          isActive(candidate) &&
          candidate.scope === "work_item" &&
          input.snapshot.work_items.some(
            (item) =>
              item.id === candidate.work_item_id &&
              item.card_id === (card_id ?? input.event.card_id),
          ),
      );
      if (candidates.length > 1) {
        problem(
          draft,
          "6.5/several assignments for the employee",
          "ambiguous_employee_mention",
          `@${employee.name} 对应多个 active Assignment（${candidates.map((candidate) => candidate.id).join(", ")}）；请明确指定工作项 @W-n，不广播`,
        );
      } else {
        const only = candidates[0];
        // C-977: naming the standing PM Office employee, who has no other
        // Assignment on this card, rings the Office like its `@A-n` would.
        const office =
          only === undefined
            ? officeForEmployeeMention(
                mention,
                card_id ?? input.event.card_id,
                {
                  employees: input.snapshot.employees,
                  assignments: input.snapshot.assignments,
                  work_items: input.snapshot.work_items,
                },
              )
            : undefined;
        if (office !== undefined) {
          note(
            input,
            draft,
            recipient.assignment(office.id),
            "comment",
            "6.5/standing office for the employee",
            `@${employee.name} mentioned on ${subject(input)}`,
          );
          continue;
        }
        note(
          input,
          draft,
          only === undefined
            ? recipient.pm_ops()
            : recipient.assignment(only.id),
          "comment",
          only === undefined
            ? "6.5/no assignment for the employee"
            : "6.5/single assignment for the employee",
          only === undefined
            ? `@${employee.name} 在本卡没有 active Assignment，请 PM Ops 处理`
            : `@${employee.name} mentioned on ${subject(input)}`,
        );
      }
      continue;
    }

    // A role mention has to resolve to exactly one Assignment.
    if (!/^[a-z0-9][a-z0-9._-]*$/u.test(text)) {
      problem(
        draft,
        "6.5/single assignment for the role",
        "unknown_mention",
        `@${text} is not a role, Assignment or work item`,
      );
      continue;
    }
    const candidates = assignmentsForRole(
      input,
      text as RoleId,
      card_id ?? input.event.card_id,
    );
    if (candidates.length === 1) {
      const only = candidates[0] as Assignment;
      note(
        input,
        draft,
        recipient.assignment(only.id),
        "comment",
        "6.5/single assignment for the role",
        `mentioned as ${text} in a comment on ${subject(input)}`,
      );
      continue;
    }
    if (candidates.length === 0) {
      note(
        input,
        draft,
        recipient.pm_ops(),
        "comment",
        "6.5/no assignment for the role",
        `mentioned ${text}, but no Assignment has that role`,
      );
      continue;
    }
    // Several candidates: do not broadcast; the speaker must name a work item.
    draft.problems.push({
      rule: "6.5/several assignments for the role",
      code: "ambiguous_role_mention",
      detail: `@${text} matches ${candidates
        .map((candidate) => candidate.id)
        .join(", ")}; name the work item instead`,
    });
  }
}

/** §6.4: an instruction goes to the work item's Assignment, else PM Ops. */
function routeInstruction(input: RouteInput, draft: Draft): void {
  const work_item_id = payloadString(input.event.payload, "work_item_id");
  const item = itemOf(input, work_item_id as WorkItemId | undefined);
  const question = decisionQuestionPayload(input.event);
  if (
    (payloadString(input.event.payload, "pause_recipient") || question) &&
    (!item || reviewWakeBlocked(input.snapshot, input.event, item.id))
  )
    return;
  if (question && item) {
    // C-619: a question bound to the decision this verifier waits on.
    noteAssignment(
      input,
      draft,
      item,
      "instruction",
      "6.4/instruction",
      `${question.decision_id} 等待期间的提问：读取 ${item.id} 的指令后用 post_comment 回复该条（reply_to）答复；不能提交审核结论、处理拍板或推进合并。`,
    );
    return;
  }
  if (item === undefined) {
    note(
      input,
      draft,
      recipient.pm_ops(),
      "instruction",
      "6.4/instruction",
      `instruction without a work item on ${subject(input)}`,
    );
    return;
  }
  noteAssignment(
    input,
    draft,
    item,
    "instruction",
    "6.4/instruction",
    `new instruction on ${item.id}`,
  );
}

/** §6.4: deliveries go to the verifying Assignments; PM Ops gets a summary. */
function routeDelivery(input: RouteInput, draft: Draft): void {
  const delivery_id = payloadString(input.event.payload, "delivery_id");
  const delivery = input.snapshot.deliveries.find(
    (candidate) => candidate.id === delivery_id,
  );
  if (delivery === undefined) {
    problem(
      draft,
      "6.4/delivery submitted",
      "unknown_mention",
      `delivery ${delivery_id ?? "(none)"} was not found`,
    );
    return;
  }
  // A delayed/replayed event must not restart verification of a replaced target.
  if (delivery.status === "superseded") return;
  if (delivery.kind === "card_completion") {
    routeCompletionRequest(input, draft, delivery.id);
    return;
  }
  // The next step is the requested verifier. PM Ops only hears about this
  // delivery through noteAssignment when a verifier has no active owner and
  // needs an Assignment; a generic summary is not a §7.2 judgement call
  // (M5.S S25 follow-up).
  for (const verifier_id of delivery.requested_verifiers) {
    const verifier = itemOf(input, verifier_id);
    if (verifier === undefined) continue;
    if (
      input.snapshot.reviews.some(
        (r) =>
          r.work_item_id === verifier_id &&
          delivery.reused_reviews?.includes(r.id) &&
          !isReviewStale(r, delivery),
      )
    )
      continue;
    noteAssignment(
      input,
      draft,
      verifier,
      "delivery",
      "6.4/delivery submitted",
      `${delivery.id} is waiting for ${verifier.id}`,
    );
  }
  routeReleaseNotes(input, draft, delivery);
}

/**
 * C-612: the last step of a packaging card. A delivered version note goes to
 * the managed PM Office, which sends it with its existing owner-message tool
 * under the project's switch (the card timeline shows queued and delivered
 * apart). When the project cannot send (switch off, no managed Office), PM
 * Ops gets a warning instead. Nothing waits for a decision.
 */
function routeReleaseNotes(
  input: RouteInput,
  draft: Draft,
  delivery: RouterSnapshot["deliveries"][number],
): void {
  const item = itemOf(input, delivery.work_item_id);
  const card = input.snapshot.cards.find((c) => c.id === item?.card_id);
  if (
    !card ||
    item?.template_key !== "release_notes" ||
    card.template !== "release"
  )
    return;
  const sendable =
    input.snapshot.project_preferences?.find(
      (p) => p.id === input.snapshot.project_id,
    )?.pm_owner_messages === true &&
    input.snapshot.assignments.some(
      (a) => a.status === "active" && managedPmOffice(a),
    );
  if (sendable)
    note(
      input,
      draft,
      recipient.pm_office(),
      "delivery",
      "C-612/release notes",
      `${card.id} 的版本说明 ${delivery.id} 已交付：请用 send_owner_message 把正文发给所有者，受理和投递结果见卡片时间线。`,
    );
  else
    note(
      input,
      draft,
      recipient.pm_ops(),
      "delivery",
      "C-612/release notes",
      `${card.id} 的版本说明 ${delivery.id} 已交付，但未开启所有者私聊或没有托管 PM Office，未自动发送，请转告所有者。`,
    );
}

/** §6.4: notify this completion delivery's explicitly requested verifiers. */
function routeCompletionRequest(
  input: RouteInput,
  draft: Draft,
  delivery_id: string,
): void {
  const delivery = input.snapshot.deliveries.find((d) => d.id === delivery_id);
  const card = input.snapshot.cards.find((c) => c.id === input.event.card_id);
  const template = card && cardTemplate(card, input.snapshot.card_templates);
  if (
    template?.completion.mode === "review" &&
    template.completion.reviewer === "human"
  )
    return;
  const items = input.snapshot.work_items.filter(
    (item) =>
      item.card_id === input.event.card_id &&
      item.kind === "verify" &&
      delivery?.requested_verifiers.includes(item.id),
  );
  if (items.length === 0) {
    // B3a can complete a template with no completion-review work item. That
    // intentional absence is not an assignment failure for PM Ops.
    if (
      systemScheduled(input) &&
      delivery?.system_completion &&
      delivery.requested_verifiers.length === 0 &&
      template?.completion.mode === "review" &&
      !template.work_items.some(
        (w) => w.kind === "verify" && !w.target_work_item_key,
      )
    )
      return;
    note(
      input,
      draft,
      recipient.pm_ops(),
      "completion",
      "6.4/completion request",
      `completion request ${delivery_id} has no reviewer on ${subject(input)}`,
    );
    return;
  }
  for (const item of items) {
    if (
      delivery &&
      input.snapshot.reviews.some(
        (r) =>
          r.work_item_id === item.id &&
          delivery.reused_reviews?.includes(r.id) &&
          !isReviewStale(r, delivery),
      )
    )
      continue;
    noteAssignment(
      input,
      draft,
      item,
      "completion",
      "6.4/completion request",
      `completion request ${delivery_id} is waiting for ${item.id}`,
    );
  }
}

/** §6.4: a passed review wakes nobody; it only advances derived checks. */
/**
 * §6.4: a work item succeeded, so whoever works on what depends on it is next.
 *
 * Only a delivery whose work item actually succeeded completes anything — a
 * first pass among several required verifiers does not — and a downstream item
 * is next only when *all* of its dependencies succeeded. An unowned downstream
 * item goes to PM Ops, which decides whether to create an Assignment.
 */
function routeCompletedItem(
  input: RouteInput,
  draft: Draft,
  completedId: WorkItemId | undefined,
): void {
  const completed = itemOf(input, completedId);
  if (completed === undefined || !succeeded(completed)) return;
  const downstream = input.snapshot.work_items.filter(
    (candidate) =>
      candidate.depends_on.includes(completed.id) &&
      candidate.depends_on.every((id) => {
        const dependency = itemOf(input, id);
        return dependency !== undefined && succeeded(dependency);
      }),
  );
  let unowned = false;
  for (const candidate of downstream) {
    if (candidate.assignment_id === undefined) {
      unowned = true;
      continue;
    }
    noteAssignment(
      input,
      draft,
      candidate,
      "dependency",
      "6.4/dependency completed",
      `${completed.id} is done; ${candidate.id} can start`,
    );
  }
  if (unowned)
    note(
      input,
      draft,
      recipient.pm_ops(),
      "dependency",
      "6.4/dependency completed",
      `${completed.id} is done and a dependent work item has no owner`,
    );
}

/** §6.4: all required items succeeded → remind the producer to apply. */
function routeCompletionReminder(input: RouteInput, draft: Draft): void {
  const card_id = input.event.card_id;
  if (
    input.snapshot.cards.some(
      (card) =>
        card.id === card_id &&
        ["done", "cancelled", "awaiting_merge"].includes(card.status),
    )
  )
    return;
  const card = input.snapshot.cards.find((c) => c.id === card_id);
  const template = card && cardTemplate(card, input.snapshot.card_templates);
  if (template?.completion.mode !== "review" || (card && flowAtLeast(card, 5)))
    return;
  const items = input.snapshot.work_items.filter(
    (item) => item.card_id === card_id,
  );
  const required = items.filter(
    (item) => item.required && !isCompletionVerifier(template, item),
  );
  const allPassed = required.length > 0 && required.every(succeeded);
  if (!allPassed) return;
  const producer =
    items.find(
      (item) =>
        item.kind === "produce" &&
        item.template_key === template.primary_work_item_key,
    ) ?? items.find((item) => item.kind === "produce");
  if (producer === undefined) return;
  noteAssignment(
    input,
    draft,
    producer,
    "completion",
    "6.4/all required work items passed",
    `all required work items passed; ${producer.id} may apply for completion`,
  );
}

/** Both the reviewed and the unreviewed path end with these two rules. */
function routeCompletion(
  input: RouteInput,
  draft: Draft,
  completedId: WorkItemId | undefined,
): void {
  routeCompletedItem(input, draft, completedId);
  routeCompletionReminder(input, draft);
}

/**
 * §4.4: a delivery nothing verifies is accepted the moment it arrives, so the
 * work item it belongs to succeeded. It routes exactly like a passing review:
 * dependents are woken (or PM Ops is told when a dependent has no owner) and
 * the producer may apply for completion.
 */
function routeDeliveryAccepted(input: RouteInput, draft: Draft): void {
  const delivery_id = payloadString(input.event.payload, "delivery_id");
  const delivery = input.snapshot.deliveries.find(
    (candidate) => candidate.id === delivery_id,
  );
  routeCompletion(input, draft, delivery?.work_item_id);
}

/**
 * C-769: a rejection voided because its evidence arrived late. The same
 * delivery awaits review again: wake its verifier and tell the author that no
 * resubmission is needed. Replays after a newer delivery stay silent.
 */
function routeVoidedRejection(input: RouteInput, draft: Draft): void {
  const payload = payloadObject(input.event.payload);
  if (payload.verdict !== "reject") return;
  const delivery = input.snapshot.deliveries.find(
    (v) => v.id === payloadString(input.event.payload, "delivery_id"),
  );
  if (delivery?.status !== "submitted") return;
  const verifier = itemOf(
    input,
    payloadString(input.event.payload, "work_item_id") as
      | WorkItemId
      | undefined,
  );
  // A reviewer voiding its own rejection from a later Run reviews right there;
  // the Run that submitted the rejection cannot review again.
  const own =
    verifier?.assignment_id !== undefined &&
    verifier.assignment_id === actorAssignmentId(input);
  if (
    verifier?.kind === "verify" &&
    ["ready", "in_progress"].includes(verifier.status) &&
    verificationTarget(verifier, input.snapshot)?.id === delivery.id &&
    (!own || payload.reviewer_needs_run !== false)
  )
    noteAssignment(
      input,
      draft,
      verifier,
      "delivery",
      "C-769/review rejection withdrawn",
      `${delivery.id} 的驳回已作废（证据晚到），请重新读取卡片和附件后审核同一交付`,
    );
  const producer = itemOf(input, delivery.work_item_id);
  if (producer?.status === "delivered")
    noteAssignment(
      input,
      draft,
      producer,
      "review",
      "C-769/review rejection withdrawn",
      `${delivery.id} 的驳回已作废，无需重交，等待重新审核`,
    );
}

/** C-782: carry-over compares these delivery fields verbatim across a proved SHA change. */
const REUSE_HINT =
  "只合入基线、解冲突的重交：已知遗漏和附件原样沿用上一版，主机可证明代码等价时沿用已有审核。";

/** C-782: advisory only; nobody else is told when the author is gone or has redelivered. */
function routeEarlyMergeConflict(input: RouteInput, draft: Draft): void {
  if (
    input.event.actor.kind !== "system" ||
    input.event.actor.project_id !== input.snapshot.project_id
  )
    return;
  const item = itemOf(
    input,
    payloadString(input.event.payload, "work_item_id") as
      | WorkItemId
      | undefined,
  );
  const owner = assignmentOf(input, item?.assignment_id);
  const card = input.snapshot.cards.find((c) => c.id === input.event.card_id);
  const current =
    card &&
    item &&
    currentPreMergeVersions(
      card,
      input.snapshot.work_items,
      input.snapshot.deliveries,
    ).find((v) => v.work_item_id === item.id);
  if (
    !item ||
    item.card_id !== input.event.card_id ||
    item.kind !== "produce" ||
    !owner ||
    !isActive(owner) ||
    current?.delivery_id !== payloadString(input.event.payload, "delivery_id")
  )
    return;
  note(
    input,
    draft,
    recipient.assignment(owner.id),
    "instruction",
    "C-782/early merge conflict",
    `${
      payloadString(input.event.payload, "body") ??
      `${item.id} 的交付与最新基线试合并冲突，请合入基线并解决冲突。`
    }${REUSE_HINT}`,
    { work_item_id: item.id },
  );
}

function routeReview(input: RouteInput, draft: Draft): void {
  const verdict = payloadString(input.event.payload, "verdict");
  const delivery_id = payloadString(input.event.payload, "delivery_id");
  const reviews = input.snapshot.reviews.filter(
    (review) => review.delivery_id === delivery_id,
  );
  const payload = payloadObject(input.event.payload);
  const review = reviews.find((r) => r.id === payload.review_id);
  const issueCount = Array.isArray(payload.issues)
    ? payload.issues.length
    : (review?.issues.length ?? 0);
  const recheck = payload.recheck_required ?? review?.recheck_required;

  // Persisted at review submission: replay may see a newer delivery already.
  // Keep the original target in the notice and use the normal busy/queued Run
  // coalescing, without treating a second parallel finding as another failure.
  if (
    payload.review_limit_wait === true ||
    reviewWakeBlocked(
      input.snapshot,
      input.event,
      input.snapshot.deliveries.find((v) => v.id === delivery_id)?.work_item_id,
    )
  )
    return;
  if (payload.parallel_late === true) {
    const delivery = input.snapshot.deliveries.find(
      (candidate) => candidate.id === delivery_id,
    );
    noteAssignment(
      input,
      draft,
      itemOf(input, delivery?.work_item_id),
      "review",
      "6.4/review rejected",
      `${delivery_id} received a parallel review (${verdict}, ${issueCount} issue(s)); include it in the current rework`,
    );
    return;
  }

  // C-618: pending platform evidence is neither a pass nor rework; the system
  // asks the author once the platform blocker is over.
  if (verdict !== "reject" && payload.evidence_pending) return;

  // deriveReview represents nonblocking conditions without a recheck as pass.
  // Add a PM Ops summary without suppressing the normal completion routing.
  if (
    (verdict === "pass" && issueCount > 0) ||
    (verdict === "conditional" && recheck === false)
  ) {
    draft.checks.push({
      rule: "6.4/review passed",
      card_id: input.event.card_id,
      detail: "check whether every delivery passed and the card is done",
    });
    const passed = input.snapshot.deliveries.find(
      (candidate) => candidate.id === delivery_id,
    );
    routeCompletion(input, draft, passed?.work_item_id);
    // C-384: the review and timeline carry routine results; missing-owner fallbacks remain.
    return;
  }

  if (verdict === "pass") {
    draft.checks.push({
      rule: "6.4/review passed",
      card_id: input.event.card_id,
      detail: "check whether every delivery passed and the card is done",
    });
    const passed = input.snapshot.deliveries.find(
      (candidate) => candidate.id === delivery_id,
    );
    routeCompletion(input, draft, passed?.work_item_id);
    return;
  }

  if (verdict === "conditional") {
    // The final non-pass round is handled by the blocking review-limit Decision.
    if (payload.rework_allowed === false) return;
    const delivery = input.snapshot.deliveries.find(
      (candidate) => candidate.id === delivery_id,
    );
    noteAssignment(
      input,
      draft,
      itemOf(input, delivery?.work_item_id),
      "review",
      "6.4/review conditional",
      `${delivery_id ?? "the delivery"} needs its review conditions addressed and rechecked`,
      "rework",
    );
    return;
  }

  // §6.4: a rejection produces a rework Run for the delivery's Assignment.
  const delivery = input.snapshot.deliveries.find(
    (candidate) => candidate.id === delivery_id,
  );
  const item = itemOf(input, delivery?.work_item_id);
  // C-1077: a returned completion carries the owner's words as the brief.
  const words =
    input.event.type === "completion_reviewed"
      ? payloadString(input.event.payload, "rework_note")
      : undefined;
  noteAssignment(
    input,
    draft,
    item,
    "review",
    "6.4/review rejected",
    words
      ? `${delivery_id ?? "完成申请"} 被所有者退回（${payloadString(input.event.payload, "decision_id") ?? "验收拍板"}），按原话返工后重新交付：${words}`
      : `${delivery_id ?? "the delivery"} was rejected; rework is needed`,
  );

  // Flow Lite B6: only the same verifier's third consecutive rejection
  // escalates, via its durable review-limit decision. Parallel reviewers and
  // repeated routing never create an additional planning exception.
}

/** §6.4: a decision for the human becomes Needs You plus a PM Office brief. */
function notifyHumanDecision(
  input: RouteInput,
  draft: Draft,
  decision: Decision,
  rule: "6.4/decision requested" | "6.4/needs you item ready",
): void {
  const group = humanDecisionGroupKey(decision);
  if (
    group &&
    input.snapshot.decisions.find(
      (q) =>
        humanDecisionGroupKey(q) === group &&
        needsYouItemReady(input.snapshot, q),
    )?.id !== decision.id
  )
    return;
  note(
    input,
    draft,
    recipient.needs_you(),
    "needs_you",
    rule,
    `${decision.id}: ${decision.question}`,
  );
  note(
    input,
    draft,
    recipient.pm_office(),
    "decision",
    rule,
    `${decision.id} needs the human's decision`,
  );
}

function routeDecisionRequested(input: RouteInput, draft: Draft): void {
  const decision_id = payloadString(input.event.payload, "decision_id");
  const decision = input.snapshot.decisions.find(
    (candidate) => candidate.id === decision_id,
  );
  if (decision === undefined) {
    problem(
      draft,
      "6.4/decision requested",
      "unknown_mention",
      `decision ${decision_id ?? "(none)"} was not found`,
    );
    return;
  }
  if (
    decision.pm_triage &&
    !["open", "provisional", "snoozed"].includes(decision.status)
  )
    return;
  // C-239: the system may settle this before its original request is routed.
  if (
    decision.trigger === "review_limit" &&
    (decision.status === "superseded" ||
      (decision.status === "resolved" &&
        decision.resolution?.resolved_by === "system"))
  )
    return;
  if (decision.decider === "system") return;
  if (isHumanDecider(decision.decider)) {
    if (
      decision.pm_triage &&
      payloadString(input.event.payload, "routed_to") === "role:pm"
    )
      return;
    const group = humanDecisionGroupKey(decision);
    if (
      group &&
      input.snapshot.decisions.find(
        (q) =>
          humanDecisionGroupKey(q) === group &&
          needsYouItemReady(input.snapshot, q),
      )?.id !== decision.id
    )
      return;
    // C-212: a deferred question rings when it becomes ready instead.
    if (needsYouItemReady(input.snapshot, decision))
      notifyHumanDecision(input, draft, decision, "6.4/decision requested");
    return;
  }
  if (decision.decider === "role:pm") {
    note(
      input,
      draft,
      recipient.pm_ops(),
      "decision",
      "6.4/decision requested",
      decision.trigger === "merge_confirmation"
        ? `${decision.id} 等待项目经理确认合并：${decision.question}。闸门检查、验证全部通过且无 must_fix 才能选 merge，并写知会；否则 hold、request_changes 或交人。`
        : `${decision.id} 等待项目经理${decision.pm_triage ? "分拣；未授权事项须汇总升级" : "按类别授权处理"}：${decision.question}`,
    );
    return;
  }
  for (const assignment of assignmentsForRole(
    input,
    decision.decider.replace(/^role:/u, ""),
    input.event.card_id,
  )) {
    note(
      input,
      draft,
      recipient.assignment(assignment.id),
      "decision",
      "6.4/decision requested",
      `${decision.id} is waiting for your decision`,
    );
  }
}

/** Notify current owners about progress for this exact resolution. */
function routeDecisionImplementation(input: RouteInput, draft: Draft): void {
  if (input.event.actor.kind !== "system") return;
  const q = input.snapshot.decisions.find(
    (q) => q.id === payloadString(input.event.payload, "decision_id"),
  );
  if (
    q?.status !== "resolved" ||
    !q.resolution ||
    q.resolution.at !== payloadString(input.event.payload, "resolved_at") ||
    q.card_id !== input.event.card_id ||
    input.snapshot.cards.some(
      (c) => c.id === q.card_id && ["done", "cancelled"].includes(c.status),
    )
  )
    return;
  const owners = new Set<AssignmentId>();
  if (q.raised_by.startsWith("assignment:"))
    owners.add(q.raised_by.slice(11) as AssignmentId);
  for (const id of q.affected_work_items) {
    const owner = itemOf(input, id)?.assignment_id;
    if (owner) owners.add(owner);
  }
  for (const id of owners) {
    const owner = assignmentOf(input, id);
    if (!owner || !isActive(owner)) continue;
    // Routine progress never creates a generic PM follow-up or fallback.
    if (owner.scope === "standing" && owner.standing_mode === "ops") continue;
    const item = itemOf(input, owner.work_item_id);
    if (
      owner.scope === "work_item" &&
      (!item ||
        item.assignment_id !== owner.id ||
        item.status === "cancelled" ||
        !input.snapshot.cards.some(
          (c) =>
            c.id === item.card_id && !["done", "cancelled"].includes(c.status),
        ))
    )
      continue;
    note(
      input,
      draft,
      recipient.assignment(owner.id),
      "decision",
      "6.4/decision implementation recorded",
      `${q.id} 已记录落实进展，请查阅原决定后的变更或结果回帖；最终完成仍以交付和验收为准。`,
    );
  }
}

/**
 * §6.4: a resolved decision wakes every Assignment it had blocked.
 *
 * There is no generic PM Ops summary: the affected Assignments already get the
 * result, and PM Ops only needs the targeted noteAssignment fallback when a
 * blocked work item has no active owner to resume (M5.S S25 follow-up).
 */
function routeDecisionResolved(input: RouteInput, draft: Draft): void {
  const decision_id = payloadString(input.event.payload, "decision_id");
  const q = input.snapshot.decisions.find((q) => q.id === decision_id);
  routeSameCardAnswer(input, draft, q);
  // P2a-1 §2.6: the check failed before the merge was confirmed (human or
  // timeout); the item now belongs to PM Ops, so wake it here as well.
  if (
    input.event.type === "decision_resolved" &&
    q?.trigger === "merge_confirmation" &&
    q.card_id &&
    q.status === "resolved" &&
    q.resolution?.option === "merge" &&
    q.kind === "approve" &&
    "delivery_id" in q.target
  ) {
    const check = latestMergeCheck(
      input.snapshot.events,
      q.card_id,
      q.target.delivery_id,
    );
    if (
      check &&
      (check.status === "failed" || check.status === "timed_out") &&
      pmMergeCheckDelegationAllowed(input.snapshot, q, check)
    )
      note(
        input,
        draft,
        recipient.pm_ops(),
        "decision",
        "6.4/merge check finished",
        `${subject(input)} 已确认合并，但合并检查结果 ${check.status}，${mergeRequiresHuman(input.snapshot, q) ? "仅可重新检查超时，不能退回或代确认合并" : "请判断后退回修改或重新检查"}（${q.id}）。`,
      );
  }
  // C-682: "其他" carries the owner's own words; a system or human raiser has
  // no Assignment to follow up, so PM Ops handles it (a merge stays unmerged).
  const otherWords =
    input.event.type === "decision_resolved" &&
    q?.resolution &&
    isDecisionOther(q.resolution.option)
      ? q.resolution.raw_quote
      : undefined;
  // C-1077: on a completion review PM Office carries the words out with
  // record_decision other_reading; nobody raises the same review again.
  if (otherWords !== undefined && q?.trigger === "completion_review")
    note(
      input,
      draft,
      recipient.pm_office(),
      "decision",
      "C-1077/completion review other",
      `${q.id}：所有者在验收拍板选了“其他”，原话：${otherWords}\n请本轮按原话归类，用 record_decision（decision_id=${q.id}、other_reading=true）落实：要求修改或重做选 reject（原话即返工说明，立即退回作者），指明了某个方案或明确通过选对应选项；确实看不出意图时只在卡上用一句话问所有者。不要重发同一个拍板。`,
    );
  else if (otherWords !== undefined && !q?.raised_by?.startsWith("assignment:"))
    note(
      input,
      draft,
      recipient.pm_ops(),
      "decision",
      "6.4/decision resolved",
      q?.trigger === "merge_confirmation"
        ? `${q.id}：所有者对合并确认选择了“其他”，卡片保持未合并，请 PM 按原话处理（需要时再请求合并确认）。原话：${otherWords}`
        : `${q?.id}：所有者选择了“其他”，未执行任何预设选项，请 PM 按原话跟进。原话：${otherWords}`,
    );
  if (
    input.event.type === "decision_resolved" &&
    !q?.review_limit_group &&
    q?.raised_by?.startsWith("assignment:") &&
    q.resolution
  ) {
    const id = q.raised_by.slice(11) as AssignmentId;
    const owner = assignmentOf(input, id);
    const ownerItem =
      owner?.scope === "work_item"
        ? itemOf(input, owner.work_item_id)
        : undefined;
    const ownerCard = input.snapshot.cards.find(
      (c) => c.id === ownerItem?.card_id,
    );
    const to = requesterNotificationRecipient(
      q.raised_by,
      input.snapshot.assignments,
      {
        skip_requester: ["done", "cancelled"].includes(ownerCard?.status ?? ""),
      },
    );
    if (!to) return;
    const option = q.options.find((o) => o.key === q.resolution?.option);
    note(
      input,
      draft,
      to,
      to.kind === "needs_you" ? "needs_you" : "decision",
      "6.4/decision resolved",
      otherWords !== undefined
        ? `${q.id} 所有者选择了“其他”，未执行任何预设选项。原话：${otherWords}\n请发起人按原话跟进，并在时间线引用 ${q.id} 记录执行结果。`
        : `${q.id} 已选择 ${q.resolution.option}：${option?.description ?? ""}。影响：${option?.impact ?? ""}。请发起人落实，并在时间线引用 ${q.id} 记录执行结果。`,
    );
  }
  const rework = payloadString(input.event.payload, "rework_work_item_id");
  if (rework && !reviewWakeBlocked(input.snapshot, input.event, rework))
    noteAssignment(
      input,
      draft,
      itemOf(input, rework as WorkItemId),
      "review",
      "6.4/decision resolved",
      `${decision_id} 已继续，请修复被驳回的交付。`,
      "rework",
    );
  const resolved = payloadStrings(input.event.payload, "resume_work_items");
  for (const id of resolved) {
    if (reviewWakeBlocked(input.snapshot, input.event, id)) continue;
    const item = itemOf(input, id as WorkItemId);
    noteAssignment(
      input,
      draft,
      item,
      "decision",
      "6.4/decision resolved",
      `${decision_id ?? "the decision"} was resolved; continue ${id}`,
    );
  }
}

/**
 * C-917: the owner answered a question of a card that has other questions
 * waiting on the owner. Their raisers check whether the answer outdated
 * them and revise (request_decision with `revises`) if so; the owner still
 * may answer them as they stand.
 */
function routeSameCardAnswer(
  input: RouteInput,
  draft: Draft,
  q: Decision | undefined,
): void {
  if (
    input.event.type !== "decision_resolved" ||
    input.event.actor.kind !== "human" ||
    !q?.card_id ||
    input.event.card_id !== q.card_id
  )
    return;
  const stale = input.snapshot.decisions.filter(
    (other) =>
      other.id !== q.id &&
      other.card_id === q.card_id &&
      !!decisionPossiblyStale(input.snapshot, other),
  );
  for (const other of stale) {
    const to = requesterNotificationRecipient(
      other.raised_by,
      input.snapshot.assignments,
    );
    if (!to) continue;
    note(
      input,
      draft,
      to,
      to.kind === "needs_you" ? "needs_you" : "decision",
      "C-917/same-card answer",
      `${q.card_id} 的 ${q.id} 已由所有者答复（${q.resolution?.option ?? ""}），同卡仍待拍板的 ${other.id} 已标“可能过时”。请核对 ${q.id} 的答复；需要时用 request_decision 带 revises=${other.id} 更新选项或附件，标记随之消失。不更新也不挡所有者直接拍板。`,
    );
  }
}

/** Completion informs the requester and current waiters without clearing blockers. */
/**
 * C-179 (§7.4): the domain records a reminder when a pre-merge check newly
 * passes while merge-blocking human actions are still open. Ring each
 * action's triage owner (PM Ops or the human) once; the reminder text and
 * direct link live in the persisted event and timeline entry. Actions closed
 * before routing are skipped. Nothing here completes an action.
 */
function routePreMergeCheckReminder(input: RouteInput, draft: Draft): void {
  const reminders = payloadObject(input.event.payload).reminders;
  if (!Array.isArray(reminders)) return;
  const groups = new Map<"pm_ops" | "needs_you", string[]>();
  for (const raw of reminders) {
    const r = payloadObject(raw);
    const id = typeof r.human_action_id === "string" ? r.human_action_id : "";
    const open = input.snapshot.human_actions.some(
      (h) => h.id === id && h.status === "open" && !isOperatorAction(h),
    );
    if (!open || typeof r.text !== "string" || typeof r.link !== "string")
      continue;
    const to = r.recipient === "pm_ops" ? "pm_ops" : "needs_you";
    groups.set(to, [...(groups.get(to) ?? []), `${r.text}：${r.link}`]);
  }
  for (const [to, lines] of groups)
    note(
      input,
      draft,
      to === "pm_ops" ? recipient.pm_ops() : recipient.needs_you(),
      to === "pm_ops" ? "human_action" : "needs_you",
      "7.4/pre-merge check passed",
      lines.join("\n"),
    );
}

/**
 * C-744: the domain asked the PM Office on duty to record the pre-merge checks
 * it owns (after acceptance, or once only those checks hold the automatic
 * merge). Ring only that Office, with the card, delivery IDs and SHAs and the
 * labels still waiting. Checks recorded, versions replaced, a closed card or
 * no Office on duty before routing ring nobody; no other role is told.
 */
function routeOfficePreMergePrompt(input: RouteInput, draft: Draft): void {
  const { event, snapshot } = input;
  if (
    event.actor.kind !== "system" ||
    event.actor.project_id !== snapshot.project_id ||
    !officeOnDuty(snapshot.assignments)
  )
    return;
  const card = snapshot.cards.find((c) => c.id === event.card_id);
  if (!card || card.status === "done" || card.status === "cancelled") return;
  const p = payloadObject(event.payload);
  const moment = p.moment as OfficePreMergeMoment;
  if (moment !== "accepted" && moment !== "merge_check_passed") return;
  const versions = currentPreMergeVersions(
    card,
    snapshot.work_items,
    snapshot.deliveries,
  );
  const sent = Array.isArray(p.versions) ? p.versions : [];
  if (
    sent.length !== versions.length ||
    !versions.every((v, i) => {
      const x = payloadObject(sent[i]);
      return (
        x.work_item_id === v.work_item_id &&
        x.delivery_id === v.delivery_id &&
        x.subject === v.subject
      );
    })
  )
    return;
  const waiting = new Set(
    officePendingPreMergeChecks(
      card,
      snapshot.work_items,
      snapshot.deliveries,
      screenshotCheckEnforced(snapshot),
    ).map((c) => c.label),
  );
  const labels = payloadStrings(event.payload, "checks").filter((l) =>
    waiting.has(l),
  );
  if (!labels.length) return;
  note(
    input,
    draft,
    recipient.pm_office(),
    "card",
    "C-744/office pre-merge checks",
    officePreMergePromptText(card.id, moment, labels, versions),
  );
}

function routeHumanActionCompleted(input: RouteInput, draft: Draft): void {
  const action = input.snapshot.human_actions.find(
    (h) => h.id === payloadString(input.event.payload, "human_action_id"),
  );
  const cancelled = input.event.type === "human_action_cancelled";
  if (!action || action.status !== (cancelled ? "cancelled" : "done")) return;
  if (
    cancelled &&
    action.card_id &&
    input.snapshot.cards.some(
      (c) => c.id === action.card_id && c.status === "cancelled",
    )
  )
    return;
  const rule = cancelled
    ? "6.4/human action cancelled"
    : "6.4/human action completed";
  const outcome = cancelled
    ? `已关闭（不再需要）；${action.cancellation?.reason ?? ""}`
    : `已完成；${action.result?.text ?? entryOf(input)?.body ?? ""}`;
  const summary = `${action.card_id ?? "项目"} ${action.key}: ${outcome}`;
  if (payloadString(input.event.payload, "completed_by_host_assignment_id")) {
    note(input, draft, recipient.pm_ops(), "human_action", rule, summary);
  }
  // A verifier without a current target cannot act on this result. Keep the
  // completion event readable via get_updates and wait for the delivery bell.
  const hasTarget = (item: WorkItem | undefined) =>
    item?.kind !== "verify" ||
    input.snapshot.deliveries.some(
      (delivery) =>
        itemOf(input, delivery.work_item_id)?.card_id === item.card_id &&
        delivery.status !== "superseded" &&
        (item.target_work_item_id
          ? delivery.work_item_id === item.target_work_item_id &&
            delivery.kind !== "card_completion"
          : delivery.kind === "card_completion" &&
            delivery.requested_verifiers.includes(item.id)),
    );
  const to = requesterNotificationRecipient(
    action.requested_by,
    input.snapshot.assignments,
  );
  if (
    to &&
    (to.kind !== "assignment" ||
      hasTarget(
        input.snapshot.work_items.find(
          (item) => item.assignment_id === to.assignment_id,
        ),
      ))
  )
    note(
      input,
      draft,
      to,
      to.kind === "needs_you" ? "needs_you" : "human_action",
      rule,
      summary,
    );

  // Keep the decision-resolved resumption path, including its unowned-item fallback.
  const resumed = payloadStrings(input.event.payload, "resume_work_items");
  for (const id of resumed) {
    const item = itemOf(input, id as WorkItemId);
    if (!hasTarget(item)) continue;
    noteAssignment(input, draft, item, "human_action", rule, summary);
  }
  for (const item of input.snapshot.work_items) {
    if (item.card_id !== action.card_id || !hasTarget(item)) continue;
    const waiting =
      ["blocked", "waiting_decision", "delivered"].includes(item.status) ||
      (item.kind === "verify" &&
        ["todo", "ready", "in_progress"].includes(item.status));
    const owner = assignmentOf(input, item.assignment_id);
    if (waiting && owner?.scope === "work_item" && isActive(owner))
      note(
        input,
        draft,
        recipient.assignment(owner.id),
        "human_action",
        rule,
        summary,
        { work_item_id: item.id },
      );
  }
}

/**
 * A recovery successor continues already-started work: nothing else wakes it,
 * so only its own assignment event may (C-562 same machine, C-1058 any).
 */
function recoverySuccessorWake(
  input: RouteInput,
  item: WorkItem,
  assignment: Assignment,
): boolean {
  const actor = input.event.actor;
  const recovery = assignment.recovery;
  const p = payloadObject(input.event.payload);
  if (
    item.status !== "in_progress" ||
    item.reported_blocker ||
    !recovery ||
    assignment.id !== payloadString(input.event.payload, "assignment_id") ||
    !item.depends_on.every((id) =>
      input.snapshot.work_items.some((w) => w.id === id && succeeded(w)),
    )
  )
    return false;
  if (recovery.same_machine_confirmed_by)
    return (
      actor.kind === "assignment" &&
      recovery.same_machine_confirmed_by === `assignment:${actor.assignment_id}`
    );
  if (actor.kind === "assignment") return p.queue_migration === undefined;
  // A moved queue keeps its other bells; only a moved first Run has none.
  const moved = payloadString(p.queue_migration ?? null, "run_id");
  return (
    actor.kind === "system" &&
    moved !== undefined &&
    input.snapshot.runs.some(
      (r) =>
        r.id === moved &&
        r.kind === "initial" &&
        r.assignment_id === recovery.previous_assignment_id,
    )
  );
}

/**
 * Appendix A step 2 / M5.S S6: an Assignment created through MCP gets its first
 * Run from the host, so the new Assignment is woken right away and the
 * Dispatcher opens the terminal with the same `launchRun` the CLI uses.
 *
 * Produce items wait for their dependencies. Verification notices are retained
 * until Dispatcher finds a current target delivery. A human assigning from the
 * CLI starts the Assignment explicitly (`assign --start` or `assignment start`), so it is not
 * woken here and never gets a second Run from this route.
 */
function routeAssignment(input: RouteInput, draft: Draft): void {
  if (input.event.actor.kind === "human") return;
  const item = itemOf(
    input,
    payloadString(input.event.payload, "work_item_id") as
      | WorkItemId
      | undefined,
  );
  if (item === undefined) return;
  const assignment = assignmentOf(input, item.assignment_id);
  if (assignment === undefined || !isActive(assignment)) return;
  // Verification assignment notices wait in the inbox until a current target
  // exists. Dispatcher checks the fresh delivery state before queuing a Run.
  if (
    item.kind === "produce" &&
    !canStartWork({ item, work_items: input.snapshot.work_items }) &&
    !recoverySuccessorWake(input, item, assignment)
  )
    return;
  note(
    input,
    draft,
    recipient.assignment(assignment.id),
    "assignment",
    "6.4/work item assigned",
    `${item.id} was assigned; start it`,
    { work_item_id: item.id },
  );
}

/** §6.4: a finished dependency wakes the downstream Assignments. */
function routeWorkItemUpdate(input: RouteInput, draft: Draft): void {
  const item_id = payloadString(input.event.payload, "work_item_id");
  const item = itemOf(input, item_id as WorkItemId | undefined);
  // C-851: changed dependencies that are now all met let the owner start.
  if (
    item !== undefined &&
    Array.isArray(payloadObject(input.event.payload).depends_on) &&
    item.kind === "produce" &&
    item.status === "todo" &&
    item.assignment_id !== undefined &&
    canStartWork({ item, work_items: input.snapshot.work_items })
  )
    noteAssignment(
      input,
      draft,
      item,
      "dependency",
      "C-851/dependencies changed",
      `${item.id} 的依赖已修改且全部满足，可以开工`,
    );
  if (item === undefined || !succeeded(item)) {
    return;
  }
  const downstream = input.snapshot.work_items.filter((candidate) =>
    candidate.depends_on.includes(item.id),
  );
  if (downstream.length === 0) return;
  for (const candidate of downstream) {
    noteAssignment(
      input,
      draft,
      candidate,
      "dependency",
      "6.4/dependency completed",
      `${item.id} completed; ${candidate.id} can start`,
    );
  }
}

/** §6.4: a human action request is "waiting for you" plus a PM Office brief. */
function routeHumanAction(input: RouteInput, draft: Draft): void {
  const action_id = payloadString(input.event.payload, "human_action_id");
  const action = input.snapshot.human_actions.find(
    (candidate) => candidate.id === action_id,
  );
  if (action?.triage === "pm_ops") {
    note(
      input,
      draft,
      recipient.pm_ops(),
      "human_action",
      "6.4/human action requested",
      `${action.id} 等待分拣：${action.instructions}`,
    );
    return;
  }
  // C-212: a deferred action rings when it becomes ready instead.
  if (action && !needsYouItemReady(input.snapshot, action)) return;
  if (action) {
    notifyHumanAction(input, draft, action, "6.4/human action requested");
    return;
  }
  note(
    input,
    draft,
    recipient.needs_you(),
    "needs_you",
    "6.4/human action requested",
    `${action_id ?? "a human action"}:`,
  );
  note(
    input,
    draft,
    recipient.pm_office(),
    "human_action",
    "6.4/human action requested",
    `${action_id ?? "a human action"} is waiting for the human`,
  );
}

/**
 * C-212: a human action reaches the human's Needs You bell; a host action
 * reaches PM Office only (host_ops is woken by the dispatcher unless the
 * action names an external operator), so it never rings the human.
 */
function notifyHumanAction(
  input: RouteInput,
  draft: Draft,
  action: HumanAction,
  rule: "6.4/human action requested" | "6.4/needs you item ready",
): void {
  const title = action.handoff?.title ?? action.instructions;
  // C-742: the operator reads `operator_action_requested`; never ring the owner.
  if (isOperatorAction(action)) {
    note(
      input,
      draft,
      recipient.pm_office(),
      "human_action",
      rule,
      `${action.id} 等${HUMAN_ACTION_OPERATOR_NAME}执行：${title}`,
    );
    return;
  }
  if (action.triage === "host") {
    note(
      input,
      draft,
      recipient.pm_office(),
      "human_action",
      rule,
      action.host_operator === "external"
        ? `${action.id} 主机操作等外接操作员执行：${title}`
        : action.host_diagnostic && action.host_assignment_id
          ? `${action.id} 主机诊断等 ${action.host_assignment_id} 回填：${title}`
          : `${action.id} 主机操作等 host_ops 执行：${title}`,
    );
    return;
  }
  note(
    input,
    draft,
    recipient.needs_you(),
    "needs_you",
    rule,
    `${action.id}: ${title}`,
  );
  note(
    input,
    draft,
    recipient.pm_office(),
    "human_action",
    rule,
    `${action.id} is waiting for the human`,
  );
}

/**
 * C-212: the dispatcher writes one `needs_you_item_ready` event on the item's
 * own card when a deferred item becomes ready; ring its audience from it, so
 * the bell names the item's card and event. Items closed or handed back to
 * PM triage meanwhile are skipped.
 */
function routeReadiness(input: RouteInput, draft: Draft): void {
  const action_id = payloadString(input.event.payload, "human_action_id");
  const decision_id = payloadString(input.event.payload, "decision_id");
  const action = input.snapshot.human_actions.find((h) => h.id === action_id);
  if (action?.status === "open" && action.triage !== "pm_ops")
    notifyHumanAction(input, draft, action, "6.4/needs you item ready");
  const decision = input.snapshot.decisions.find((q) => q.id === decision_id);
  if (
    isHumanDecider(decision?.decider) &&
    ["open", "provisional", "snoozed"].includes(decision.status)
  )
    notifyHumanDecision(input, draft, decision, "6.4/needs you item ready");
}

/** §6.4: a Run that produced nothing (no delivery, blocker or decision). */
/**
 * C-877: a producer's Run that started before the dependencies finished
 * leaves the item todo. If the dependencies completed while that Run was
 * live but the item was not activated (for example, the Run was already
 * finishing), the dependency bell was consumed by that Run; once it ends,
 * wake the owner again so a new Run starts and activates the item.
 */
function routeDependencyReadyAfterRun(
  input: RouteInput,
  draft: Draft,
  owner: Assignment,
  run_id: string | undefined,
): void {
  if (owner.scope !== "work_item") return;
  const item = itemOf(input, owner.work_item_id);
  if (
    item?.kind !== "produce" ||
    item.status !== "todo" ||
    item.assignment_id !== owner.id ||
    !item.depends_on.length ||
    !canStartWork({ item, work_items: input.snapshot.work_items }) ||
    input.snapshot.runs.some(
      (r) =>
        r.assignment_id === owner.id &&
        r.id !== run_id &&
        !["completed", "failed", "cancelled"].includes(r.status),
    )
  )
    return;
  noteAssignment(
    input,
    draft,
    item,
    "dependency",
    "C-877/dependencies met after run",
    `${item.id} 的依赖已全部完成，可以开工`,
  );
}

function routeRunFinished(input: RouteInput, draft: Draft): void {
  if (payloadObject(input.event.payload).wait_for) return;
  const outcome = payloadString(input.event.payload, "outcome");
  // §7.3: an execution failure is PM Ops' business, like a Run that finished
  // without output; neither may interrupt the human or PM Office.
  if (outcome !== "completed" && outcome !== "failed") return;
  const run_id = payloadString(input.event.payload, "run_id");
  // §7.1: a standing PM (Office or Ops) closes a working turn, not a
  // deliverable; its conclusion is the summary, so finishing without a
  // delivery is its normal outcome and never the §7.2 exception.
  const owner = assignmentOf(
    input,
    input.snapshot.runs.find((candidate) => candidate.id === run_id)
      ?.assignment_id,
  );
  if (owner?.scope === "standing") {
    // §6.1: an Assignment is never woken by its own Run, so the PM's own
    // failure goes to the human instead of looping back into another Run.
    if (outcome === "failed")
      note(
        input,
        draft,
        recipient.needs_you(),
        "escalation",
        "7.3/agent execution failed",
        `${owner.id} failed run ${run_id ?? "?"}: ${payloadString(input.event.payload, "summary") ?? "no summary"}`,
      );
    return;
  }
  if (outcome === "completed" && owner?.scope === "work_item")
    routeDependencyReadyAfterRun(input, draft, owner, run_id);
  if (outcome === "completed" && owner?.scope === "work_item") {
    const item = itemOf(input, owner.work_item_id);
    const conflict =
      item &&
      latestPrecheckConflict(
        input.snapshot.events,
        item,
        input.snapshot.project_id,
      );
    if (
      conflict &&
      (!precheckConflictHandling(
        input.snapshot.events,
        conflict,
        input.snapshot.project_id,
      ) ||
        precheckConflictHandling(
          input.snapshot.events,
          conflict,
          input.snapshot.project_id,
          run_id,
        ))
    )
      return;
  }
  // §6.4: only a Run that produced nothing (no delivery, review, blocker or
  // decision) is an exception; one that delivered, reviewed or raised
  // something has done its job. Verification Runs end after submit_review, and
  // that event carries no run_id, so reviews are matched on their own row
  // (M5.S S25).
  const produced = [
    ...eventsOfTypes(input.snapshot.events, [
      "delivery_submitted",
      "blocker_reported",
      "decision_requested",
      "human_action_requested",
      // C-789: a wait registered on a delivered/accepted producer.
      "work_item_standby_registered",
      "run_next_step_missing",
    ]).filter((event) => payloadString(event.payload, "run_id") === run_id),
    ...input.snapshot.deliveries.filter(
      (delivery) => delivery.run_id === run_id,
    ),
    ...input.snapshot.reviews.filter((review) => review.run_id === run_id),
  ];
  if (produced.length > 0) return;
  note(
    input,
    draft,
    recipient.pm_ops(),
    outcome === "failed" ? "escalation" : "run_attention",
    outcome === "failed"
      ? "7.3/agent execution failed"
      : "6.4/run finished without output",
    `run ${payloadString(input.event.payload, "run_id") ?? "?"} ${
      outcome === "failed" ? "failed" : "finished"
    } without a delivery or review`,
  );
}

/** §7.2: the five conditions that are a judgement call, not a rule. */
export type EscalationReason =
  | "work conflict or priority contention"
  | "delivery rejected twice"
  | "delivery does not match the requirement"
  | "decide whether to pause"
  | "unhandled exception";

export function escalation(
  input: RouteInput,
  reason: EscalationReason,
  detail: string,
): RoutedNotification {
  return {
    recipient: recipient.pm_ops(),
    kind: "escalation",
    rule: `7.2/${reason}`,
    event_id: input.event.id,
    seq: input.event.seq,
    card_id: input.event.card_id,
    summary: detail,
  };
}

/**
 * C-763: the settled watch rings exactly the recipient named at registration.
 * A released Assignment (rotated standing PM, finished work item) falls back
 * to PM Ops so the note is never dropped. One event, one bell: replaying the
 * event yields the same notification, deduplicated by event and recipient.
 */
function routeCardWatch(input: RouteInput, draft: Draft): void {
  const { event } = input;
  if (
    event.actor.kind !== "system" ||
    event.actor.project_id !== input.snapshot.project_id
  )
    return;
  const p = payloadObject(event.payload);
  const message = payloadString(event.payload, "notice");
  if (!message) return;
  const to = payloadObject(p.recipient ?? null);
  const assignment =
    to.kind === "assignment" && typeof to.assignment_id === "string"
      ? assignmentOf(input, to.assignment_id as AssignmentId)
      : undefined;
  if (assignment && isActive(assignment)) {
    note(
      input,
      draft,
      recipient.assignment(assignment.id),
      "dependency",
      "C-763/card watch",
      message,
      assignment.scope === "work_item"
        ? { work_item_id: assignment.work_item_id }
        : {},
    );
    return;
  }
  note(
    input,
    draft,
    recipient.pm_ops(),
    "dependency",
    "C-763/card watch",
    message,
  );
}

/** Route one event; pure, so the same input always yields the same output. */
export function routeEvent(input: RouteInput): RouteResult {
  const draft: Draft = { notifications: [], checks: [], problems: [] };
  switch (input.event.type) {
    case "framework_dependency_linked":
    case "framework_dependency_overdue": {
      if (
        input.event.type === "framework_dependency_overdue" &&
        input.event.actor.kind !== "system"
      )
        break;
      const message = payloadString(input.event.payload, "notice");
      if (message)
        note(
          input,
          draft,
          recipient.pm_ops(),
          "dependency",
          "6.4/card dependencies",
          message,
        );
      break;
    }
    // C-1020: the domain patrol's unassigned producer / idle project notices.
    // The host dispatch patrol records its own notifications for other kinds.
    case "dispatch_stall_attention": {
      const kind = payloadString(input.event.payload, "kind");
      const message = payloadString(input.event.payload, "notice");
      if (
        input.event.actor.kind !== "system" ||
        (kind !== "unassigned_producer" &&
          kind !== "project_idle" &&
          kind !== "manual_item") ||
        !message
      )
        break;
      // C-1022: a quiet card whose next step is a manual item PM must place.
      if (kind === "manual_item") {
        const ids = payloadStrings(input.event.payload, "work_item_ids");
        const items = ids.flatMap((id) => {
          const item = itemOf(input, id as WorkItemId);
          return item && ["todo", "ready"].includes(item.status) ? [item] : [];
        });
        if (!items.length) break;
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "C-1022/manual item stall",
          message,
          items.length === 1 && items[0] ? { work_item_id: items[0].id } : {},
        );
        break;
      }
      if (kind === "unassigned_producer") {
        const item = itemOf(
          input,
          payloadString(input.event.payload, "work_item_id") as
            | WorkItemId
            | undefined,
        );
        if (!item || item.status === "cancelled") break;
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "C-1020/dispatch stall",
          message,
          { work_item_id: item.id },
        );
      } else
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "C-1020/dispatch stall",
          message,
        );
      break;
    }
    case "card_dependencies_attention":
    case "card_dependencies_backlog_ready":
    case "card_dependencies_released":
    case "card_dependencies_ready":
    // C-851: work-item wait cycles and dependency stalls go to PM Ops.
    case "work_wait_cycle_detected":
    case "work_dependency_stalled":
    // C-978: a wait declared only in a comment whose prerequisite merged.
    case "declared_wait_stalled": {
      if (input.event.actor.kind !== "system") break;
      const message =
        payloadString(input.event.payload, "notice") ??
        "前置卡已全部正常完成，卡片已转为待办。";
      note(
        input,
        draft,
        recipient.pm_ops(),
        "dependency",
        "6.4/card dependencies",
        message,
      );
      if (
        input.event.type === "card_dependencies_released" &&
        input.snapshot.cards.some(
          (c) => c.id === input.event.card_id && c.story,
        )
      )
        routeCardPlanning(input, draft);
      if (input.event.type === "card_dependencies_ready")
        for (const item of input.snapshot.work_items)
          if (
            item.card_id === input.event.card_id &&
            item.kind === "produce" &&
            item.assignment_id &&
            item.status !== "cancelled"
          )
            noteAssignment(
              input,
              draft,
              item,
              "instruction",
              "6.4/card dependencies",
              message,
            );
      break;
    }
    case CARD_WATCH_TRIGGERED:
    case CARD_WATCH_ENDED:
      routeCardWatch(input, draft);
      break;
    // C-1107: a linked card of a same-group project changed; PM Ops decides.
    case CROSS_PROJECT_LINK_CHANGED: {
      const message = payloadString(input.event.payload, "notice");
      if (
        input.event.actor.kind !== "system" ||
        input.event.actor.project_id !== input.snapshot.project_id ||
        !message
      )
        break;
      note(
        input,
        draft,
        recipient.pm_ops(),
        "dependency",
        "C-1107/cross-project link",
        message,
      );
      break;
    }
    case EARLY_MERGE_CONFLICT:
      routeEarlyMergeConflict(input, draft);
      break;
    case "story_children_settled": {
      const parent = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (
        input.event.actor.kind !== "system" ||
        !parent?.story ||
        parent.story.summary_entry_id ||
        storyTerminal(parent) ||
        input.snapshot.cards.some(
          (c) => c.parent_card_id === parent.id && !storyTerminal(c),
        )
      )
        break;
      note(
        input,
        draft,
        recipient.pm_office(),
        "card",
        "story/summary",
        "子卡均已结束，请在需求卡用 post_comment(story_summary=true) 提交对照总结。",
      );
      break;
    }
    // C-762: the system raised the settled story for an external Office and,
    // after the timeout, handed the draft to PM Ops. Logical recipients only,
    // so they resolve within this project.
    case "story_summary_escalated":
    case "story_summary_handed_off": {
      const parent = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (
        input.event.actor.kind !== "system" ||
        !parent?.story ||
        parent.story.summary_entry_id ||
        storyTerminal(parent)
      )
        break;
      const notice =
        payloadString(input.event.payload, "notice") ??
        `需求卡 ${parent.id} 等待对照总结。`;
      if (input.event.type === "story_summary_escalated")
        note(
          input,
          draft,
          recipient.needs_you(),
          "needs_you",
          "story/summary escalated",
          notice,
        );
      else
        note(
          input,
          draft,
          recipient.pm_ops(),
          "card",
          "story/summary handoff",
          notice,
        );
      break;
    }
    // C-999: an external Office left an item unhandled; ring PM Ops once.
    case "office_handed_to_ops": {
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (
        input.event.actor.kind !== "system" ||
        !card ||
        ["done", "cancelled"].includes(card.status)
      )
        break;
      note(
        input,
        draft,
        recipient.pm_ops(),
        "card",
        "office/unresponsive handoff",
        payloadString(input.event.payload, "notice") ??
          `PM Office 未响应 ${card.id} 上的事项，转 PM Ops 处理。`,
      );
      break;
    }
    case "story_summary_submitted": {
      const parent = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (
        !parent?.story?.summary_entry_id ||
        storyTerminal(parent) ||
        parent.story.summary_entry_id !==
          payloadString(input.event.payload, "entry_id")
      )
        break;
      note(
        input,
        draft,
        recipient.needs_you(),
        "card",
        "story/confirm",
        "Office 已提交需求对照总结，请确认完成。",
      );
      break;
    }
    case "story_proposal_confirmed":
      routeStoryProposalConfirmed(input, draft);
      break;
    case "card_created":
      routeCardPlanning(input, draft);
      break;
    case "card_updated":
      if (payloadString(input.event.payload, "status") === "cancelled")
        routeStoryCancelled(input, draft);
      if (payloadString(input.event.payload, "status") === "todo") {
        // updateCard also emits status on title-only edits. Compare the last
        // planning event in this card's stream, not the current snapshot.
        const previous = input.snapshot.events
          .filter(
            (e) =>
              e.card_id === input.event.card_id &&
              e.seq < input.event.seq &&
              ["card_created", "card_updated"].includes(e.type),
          )
          .sort((a, b) => b.seq - a.seq)[0];
        if (previous && payloadString(previous.payload, "status") === "backlog")
          routeCardPlanning(input, draft);
      }
      break;
    case "run_preparation_recovered":
    case "run_dispatch_recovered": {
      const id = payloadString(input.event.payload, "assignment_id") as
        | AssignmentId
        | undefined;
      const a = assignmentOf(input, id);
      if (a?.status === "active")
        note(
          input,
          draft,
          recipient.assignment(a.id),
          "assignment",
          "6.4/bell delivery failed",
          payloadString(input.event.payload, "body") ??
            "派发超时，已自动重排一次",
        );
      break;
    }
    case "merge_check_recovery_escalated": {
      // C-1114: processes kept an ended check's residue past the limit. Host
      // ops (never the external operator or the owner) takes it; without an
      // internal host ops session it falls back to PM.
      const pids = ((input.event.payload as { processes?: unknown } | null)
        ?.processes ?? []) as { pid?: unknown }[];
      const summary = `检查 ${payloadString(input.event.payload, "attempt_id") ?? ""} 的残留目录被进程占用超过上限，自动清理仍在等待，请在执行器 ${payloadString(input.event.payload, "executor") ?? ""} 上处理：PID ${pids.map((p) => String(p?.pid)).join("、")}`;
      const hosts = input.snapshot.assignments.filter(
        (a) =>
          a.scope === "standing" &&
          a.role_id === "host_ops" &&
          a.status === "active" &&
          !a.external,
      );
      for (const a of hosts)
        note(
          input,
          draft,
          recipient.assignment(a.id),
          "run_attention",
          "C-1114/check residue occupied",
          summary,
        );
      if (!hosts.length)
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "C-1114/check residue occupied",
          summary,
        );
      break;
    }
    case "run_preparation_stalled": {
      // C-738: a used-up retry budget goes to PM through its pm_ops handoff,
      // never to host ops.
      if (
        (input.event.payload as { exhausted?: unknown } | null)?.exhausted ===
        true
      )
        break;
      if (payloadString(input.event.payload, "recovery_root_run_id"))
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "6.4/bell delivery failed",
          "工作目录准备自动恢复失败，请接手处理",
        );
      const id = payloadString(input.event.payload, "assignment_id");
      for (const a of input.snapshot.assignments)
        if (
          a.scope === "standing" &&
          a.role_id === "host_ops" &&
          a.status === "active" &&
          !a.external &&
          a.id !== id
        )
          note(
            input,
            draft,
            recipient.assignment(a.id),
            "run_attention",
            "6.4/bell delivery failed",
            payloadString(input.event.payload, "body") ??
              "工作目录准备失败，请检查运行环境",
          );
      break;
    }
    case "provider_start_failed": {
      const notice = payloadString(input.event.payload, "notice");
      if (notice)
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "6.4/system rules",
          notice,
        );
      break;
    }
    case "host_role_upgrade_deferred":
    case "host_role_upgraded":
    case "host_role_overlay_migrated":
    case "session_maintenance_attention":
      note(
        input,
        draft,
        recipient.pm_ops(),
        "run_attention",
        "6.4/system rules",
        payloadString(input.event.payload, "notice") ?? "角色升级等待系统排查",
      );
      break;
    case "run_recovery_abandoned":
      note(
        input,
        draft,
        payloadString(input.event.payload, "audience") === "pm_ops"
          ? recipient.pm_ops()
          : recipient.needs_you(),
        "run_attention",
        "6.4/bell delivery failed",
        payloadString(input.event.payload, "body") ??
          "自动恢复目标已变化，请核对后续工作",
      );
      break;
    case "run_dispatch_stalled":
      if (payloadString(input.event.payload, "audience") === "pm_ops")
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "6.4/bell delivery failed",
          payloadString(input.event.payload, "body") ??
            "派发恢复失败，请检查运行环境",
        );
      break;
    case "comment_posted":
      routeComment(input, draft);
      break;
    case "comment_edited":
      routeCommentEdit(input, draft);
      break;
    case "review_pause_notice": {
      const q = input.snapshot.decisions.find(
        (q) => q.id === payloadString(input.event.payload, "decision_id"),
      );
      if (
        input.event.actor.kind !== "system" ||
        input.event.actor.project_id !== input.snapshot.project_id ||
        q?.card_id !== input.event.card_id ||
        q?.status !== "provisional" ||
        !q.review_pause ||
        input.snapshot.cards.some(
          (c) => c.id === q.card_id && ["done", "cancelled"].includes(c.status),
        )
      )
        break;
      note(
        input,
        draft,
        payloadString(input.event.payload, "audience") === "pm_office"
          ? recipient.pm_office()
          : (input.event.payload as { closure?: boolean }).closure &&
              isHumanDecider(q.decider)
            ? recipient.needs_you()
            : recipient.pm_ops(),
        "decision",
        "6.4/instruction",
        payloadString(input.event.payload, "body") ?? "请跟进暂停决定",
      );
      break;
    }
    case "instruction_issued":
    case "instruction":
      routeInstruction(input, draft);
      break;
    case "delivery_submitted":
      routeDelivery(input, draft);
      break;
    case "delivery_verifier_added": {
      const item = itemOf(
        input,
        payloadString(input.event.payload, "work_item_id") as
          | WorkItemId
          | undefined,
      );
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (
        !item ||
        item.card_id !== card?.id ||
        ["done", "cancelled"].includes(card.status) ||
        !["ready", "in_progress"].includes(item.status)
      )
        break;
      const target = verificationTarget(item, input.snapshot);
      if (
        !target ||
        target.id !== payloadString(input.event.payload, "delivery_id") ||
        target.subject.value !==
          payloadString(input.event.payload, "target_sha")
      )
        break;
      noteAssignment(
        input,
        draft,
        item,
        "delivery",
        "6.4/delivery verifier added",
        `${target.id} is waiting for ${item.id}`,
      );
      break;
    }
    case "review_reuse_invalidated": {
      const ids = payloadStrings(input.event.payload, "work_item_ids");
      for (const id of ids) {
        const item = itemOf(input, id as WorkItemId);
        // Ignore replay once a replacement has already been submitted.
        if (
          item?.kind !== "produce" ||
          item.card_id !== input.event.card_id ||
          !["changes_requested", "accepted"].includes(item.status) ||
          input.snapshot.deliveries.some(
            (v) =>
              v.work_item_id === item.id &&
              v.status !== "superseded" &&
              (item.status === "changes_requested" ||
                v.kind === "card_completion"),
          )
        )
          continue;
        noteAssignment(
          input,
          draft,
          item,
          "instruction",
          "6.4/review reuse invalidated",
          "沿用的审核已失效，请重新交付并完成审核。",
          "rework",
        );
      }
      break;
    }
    case "precheck_finished": {
      const p = input.event.payload as {
        attempt_id?: string;
        assignment_id?: AssignmentId;
        work_item_id?: WorkItemId;
        superseded_by?: string;
      };
      if (
        input.event.actor.kind !== "system" ||
        input.event.actor.project_id !== input.snapshot.project_id ||
        !p.assignment_id ||
        !p.work_item_id ||
        // C-783: the author's own newer request replaced it; its result is the one to read.
        p.superseded_by
      )
        break;
      const conflict = isPrecheckConflict(
        input.event.payload as unknown as Precheck,
      );
      // Idle authors are resumed by the bounded wait scanner, never by this result notice.
      if (
        conflict &&
        !input.snapshot.runs.some(
          (r) =>
            r.assignment_id === p.assignment_id &&
            !["completed", "failed", "cancelled"].includes(r.status),
        )
      )
        break;
      const item = itemOf(input, p.work_item_id);
      // A registered wait has its own durable wake. Don't dispatch the result
      // before the scanner clears the blocker, or again after it has done so.
      const blocker = item?.reported_blocker;
      if (
        (!conflict &&
          blocker?.resume_when?.kind === "precheck_finished" &&
          blocker.resume_when.target_id === p.attempt_id &&
          blocker.reported_by === `assignment:${p.assignment_id}` &&
          blocker.needs === "role") ||
        authorPrecheckWaitHandled(input.snapshot.events, input.event)
      )
        break;
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (!card || ["done", "cancelled"].includes(card.status)) break;
      const a = input.snapshot.assignments.find(
        (a) => a.id === p.assignment_id,
      );
      if (
        item?.kind === "produce" &&
        item.status !== "cancelled" &&
        item.card_id === input.event.card_id &&
        item.assignment_id === a?.id &&
        a?.status === "active"
      )
        noteAssignment(
          input,
          draft,
          item,
          "instruction",
          "6.4/precheck finished",
          conflict
            ? "预检候选合并冲突；请结束当前 Run，等待系统带着最新基线唤醒，再合入基线并解冲突，无需报告阻塞。"
            : "作者预检查已结束，请读取本次结果及检查日志",
        );
      break;
    }
    case "review_withdrawn":
      routeVoidedRejection(input, draft);
      break;
    case "review_submitted":
    case "completion_reviewed":
      routeReview(input, draft);
      break;
    case "review_limit_auto_raise_exhausted":
      if (input.event.actor.kind === "system")
        note(
          input,
          draft,
          recipient.pm_ops(),
          "escalation",
          "flow-v2/B2",
          `${subject(input)} ${payloadString(input.event.payload, "work_item_id")} ${payloadString(input.event.payload, "delivery_id") ?? ""} 审核自动加轮额度未设置或已用完，保持等待，请排查。`,
        );
      break;
    case "review_limit_raised_by_system":
    case "review_limit_resumed_by_system": {
      // Normal settlements already route their delivery/review event. Upgrades
      // have no such event, so resume only their still-current target here.
      if (
        input.event.actor.kind !== "system" ||
        payloadString(input.event.payload, "source") !== "upgrade_card_flow"
      )
        break;
      const item = itemOf(
        input,
        payloadString(input.event.payload, "work_item_id") as WorkItemId,
      );
      const target = input.snapshot.deliveries.find(
        (v) =>
          v.id === payloadString(input.event.payload, "delivery_id") &&
          v.status !== "superseded",
      );
      const card = input.snapshot.cards.find((c) => c.id === item?.card_id);
      if (
        !item ||
        !target ||
        item.kind !== "verify" ||
        item.status !== "ready" ||
        item.replaced_by_work_item_id ||
        item.card_id !== input.event.card_id ||
        !target.requested_verifiers.includes(item.id) ||
        !payloadStrings(input.event.payload, "resume_work_items").includes(
          item.id,
        ) ||
        !card ||
        (item.role_id !== "independent_reviewer" && !flowAtLeast(card, 5)) ||
        ["done", "cancelled", "awaiting_merge"].includes(card.status)
      )
        break;
      // The first routing pass may happen after review submission. A historical
      // Review alone must never turn a completed review into author rework.
      const review = input.snapshot.reviews
        .filter((r) => r.work_item_id === item.id && !isReviewStale(r, target))
        .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))[0];
      if (reviewPassed(review) || target.status === "accepted") break;
      const reviewed = review !== undefined;
      noteAssignment(
        input,
        draft,
        reviewed ? itemOf(input, target.work_item_id) : item,
        "review",
        "flow-v2/B2",
        "普通审核额度已可用，可继续处理当前交付。",
        reviewed ? "rework" : "decision_resumed",
      );
      break;
    }
    case "delivery_accepted":
      routeDeliveryAccepted(input, draft);
      break;
    case "decision_requested":
      routeDecisionRequested(input, draft);
      break;
    case "standing_pm_recovered":
    case "standing_host_ops_recovered": {
      if (input.event.actor.kind !== "system") break;
      const a = assignmentOf(
        input,
        payloadString(input.event.payload, "assignment_id") as AssignmentId,
      );
      if (a?.status !== "active") break;
      const hostOps = input.event.type === "standing_host_ops_recovered";
      note(
        input,
        draft,
        recipient.assignment(a.id),
        "assignment",
        "6.4/work item assigned",
        hostOps
          ? "常驻主机运维已安排重开，请读取待处理事项和未确认门铃。"
          : "常驻 PM 已安排重开，请读取待处理事项和未确认门铃。",
      );
      // C-1115: another standing session's recovery is made known to PM Ops.
      if (hostOps || (a.role_id === "pm" && a.standing_mode !== "ops"))
        note(
          input,
          draft,
          recipient.pm_ops(),
          "assignment",
          "6.4/work item assigned",
          payloadString(input.event.payload, "notice") ??
            "常驻会话已安排自动重开。",
        );
      break;
    }
    case "office_wait_overdue": {
      if (
        input.event.actor.kind !== "system" ||
        eventsOfType(input.snapshot.events, "office_wait_closed").some(
          (e) =>
            (payloadString(e.payload, "wait_key") ??
              payloadString(e.payload, "source_entry_id")) ===
            (payloadString(input.event.payload, "wait_key") ??
              payloadString(input.event.payload, "source_entry_id")),
        )
      )
        break;
      note(
        input,
        draft,
        recipient.needs_you(),
        "needs_you",
        "6.4/decision requested",
        payloadString(input.event.payload, "notice") ??
          "PM Office 等待超过 30 分钟",
      );
      break;
    }
    case "decision_suggestion_progress": {
      const q = input.snapshot.decisions.find(
        (q) => q.id === payloadString(input.event.payload, "decision_id"),
      );
      const ops = input.snapshot.assignments.some(
        (a) =>
          a.status === "active" &&
          a.scope === "standing" &&
          a.role_id === "pm" &&
          a.standing_mode === "ops",
      );
      if (q && ["open", "provisional", "snoozed"].includes(q.status) && ops)
        note(
          input,
          draft,
          { kind: "pm_ops" },
          "decision",
          "6.4/suggestion progress",
          `${q.id} 的建议之后有新进展，请复核并更新同一拍板的建议。`,
        );
      break;
    }
    case "decision_followup_due": {
      const q = input.snapshot.decisions.find(
        (q) => q.id === payloadString(input.event.payload, "decision_id"),
      );
      const to =
        q &&
        requesterNotificationRecipient(
          q.raised_by,
          input.snapshot.assignments,
          { skip_requester: true },
        );
      if (to)
        note(
          input,
          draft,
          to,
          to.kind === "needs_you" ? "needs_you" : "decision",
          "6.4/decision resolved",
          `${q.id} 已拍板超过 30 分钟，尚无落实结果，请跟进发起人。`,
        );
      break;
    }
    case "decision_resolved":
    case "decision_provisionally_resolved":
      routeDecisionResolved(input, draft);
      break;
    case "card_hold_set":
    case "card_hold_released":
      note(
        input,
        draft,
        recipient.needs_you(),
        "needs_you",
        "6.4/system rules",
        input.event.type === "card_hold_set"
          ? `${subject(input)} 已暂停，原因和恢复条件见卡片。`
          : `${subject(input)} 已解除暂停，按当前依赖和原有门禁继续。${heldReleaseNotice(
              heldReleaseRows(input.event.payload),
            )}`,
      );
      if (input.event.type === "card_hold_released") {
        const card = input.snapshot.cards.find(
          (c) => c.id === input.event.card_id,
        );
        if (!card || card.hold || ["done", "cancelled"].includes(card.status))
          break;
        // An in-flight worker may have ACKed the old notification while held.
        // Reconstruct only currently actionable work; queued/running work keeps its identity.
        for (const item of input.snapshot.work_items) {
          const owner = assignmentOf(input, item.assignment_id);
          if (
            item.card_id !== card.id ||
            item.reported_blocker ||
            item.replaced_by_work_item_id ||
            !owner ||
            !isActive(owner) ||
            input.snapshot.runs.some(
              (r) =>
                r.assignment_id === owner.id &&
                (!["completed", "failed", "cancelled"].includes(r.status) ||
                  r.dispatch_stop ||
                  r.inactivity_stop),
            )
          )
            continue;
          const eligible =
            item.kind === "verify"
              ? ["ready", "in_progress"].includes(item.status) &&
                !!verificationTarget(item, input.snapshot)
              : canStartWork({ item, work_items: input.snapshot.work_items }) ||
                (item.status === "in_progress" &&
                  item.depends_on.every((id) =>
                    input.snapshot.work_items.some(
                      (w) => w.id === id && succeeded(w),
                    ),
                  ));
          if (eligible)
            noteAssignment(
              input,
              draft,
              item,
              "instruction",
              "6.4/system rules",
              `${card.id} 已解除暂停，请按当前交付、依赖和原有门禁继续 ${item.id}。`,
            );
        }
      }
      break;
    case "decision_implementation_recorded":
      routeDecisionImplementation(input, draft);
      break;
    case "assignment_hold_resumed":
      // C-732: a pause ended on the human's behalf is reported to the human.
      if (input.event.actor.kind !== "human")
        note(
          input,
          draft,
          recipient.needs_you(),
          "needs_you",
          "6.4/system rules",
          `${payloadString(input.event.payload, "assignment_id")} 的人工暂停（${payloadString(input.event.payload, "paused_by")} 于 ${payloadString(input.event.payload, "paused_at")} 暂停）已由 ${payloadString(input.event.payload, "resumed_by")} 按 ${payloadString(input.event.payload, "decision_id")} 恢复，系统将按排队的待办起新 Run。`,
        );
      break;
    case "work_item_updated":
      routeWorkItemUpdate(input, draft);
      break;
    case "work_item_cancelled":
      // C-853: dependents that no longer wait on the cancelled item may start.
      for (const id of payloadStrings(input.event.payload, "dependents")) {
        const item = itemOf(input, id as WorkItemId);
        if (
          item !== undefined &&
          item.kind === "produce" &&
          item.status === "todo" &&
          item.assignment_id !== undefined &&
          canStartWork({ item, work_items: input.snapshot.work_items })
        )
          noteAssignment(
            input,
            draft,
            item,
            "dependency",
            "C-853/dependency cancelled",
            `${payloadString(input.event.payload, "work_item_id")} 已取消，${item.id} 的依赖已全部满足，可以开工`,
          );
      }
      break;
    case "work_waits_resumed":
      if (input.event.actor.kind === "system")
        note(
          input,
          draft,
          recipient.pm_ops(),
          "comment",
          "6.4/system rules",
          payloadString(input.event.payload, "body") ?? "系统已恢复等待工作项",
        );
      break;
    case "work_item_resume_deferred":
    case "precheck_wait_escalated":
    case "baseline_conflict_limit_reached":
    case "precheck_slot_waiting":
      if (
        input.event.actor.kind === "system" &&
        input.event.actor.project_id === input.snapshot.project_id
      )
        note(
          input,
          draft,
          recipient.pm_ops(),
          "escalation",
          "6.4/system rules",
          payloadString(input.event.payload, "body") ??
            "预检冲突自动同步已达上限，请 PM 核查",
        );
      break;
    case "blocker_reported":
      if (
        !payloadObject(input.event.payload).resume_when ||
        payloadObject(input.event.payload).auto_resume_disabled === true
      )
        note(
          input,
          draft,
          recipient.pm_ops(),
          "escalation",
          "6.4/system rules",
          `${subject(input)} 工作项阻塞需要 PM 核查`,
        );
      break;
    case "work_item_standby_registered": {
      // C-789: nothing the system can verify, or the allowance is used: PM.
      const p = payloadObject(input.event.payload);
      if (!p.condition || p.auto_resume_disabled === true)
        note(
          input,
          draft,
          recipient.pm_ops(),
          "escalation",
          "6.4/system rules",
          p.auto_registered === true
            ? `${subject(input)} Run 以 blocked 结束但未登记下一步，系统已代登记，需要 PM 核查`
            : `${subject(input)} 已交付工作项登记等待，需要 PM 核查`,
        );
      break;
    }
    case "session_rotation_skipped":
      // C-789: the one automatic rotation is spent; PM decides the next one.
      if (
        input.event.actor.kind === "system" &&
        payloadObject(input.event.payload).reason === "allowance_used"
      )
        note(
          input,
          draft,
          recipient.pm_ops(),
          "escalation",
          "6.4/system rules",
          `${subject(input)} 会话再次卡住，已用完自动换代额度，需要 PM 核查`,
        );
      break;
    case "model_refusal_detected":
    case "model_refusal_rerun_skipped":
      // C-924: a refusal that is not rerun automatically goes to PM.
      if (
        input.event.actor.kind === "system" &&
        (input.event.type === "model_refusal_rerun_skipped" ||
          payloadObject(input.event.payload).action === "handoff")
      )
        note(
          input,
          draft,
          recipient.pm_ops(),
          "run_attention",
          "6.4/system rules",
          payloadString(input.event.payload, "body") ??
            `${subject(input)} 会话被模型安全拦截，需要 PM 处理`,
        );
      break;
    case "run_next_step_missing":
      note(
        input,
        draft,
        recipient.pm_ops(),
        "escalation",
        "6.4/system rules",
        `${subject(input)} Run 以 blocked 结束但未登记下一步，需要 PM 核查`,
      );
      break;
    case "work_item_resume_requested": {
      const p = payloadObject(input.event.payload);
      const item = itemOf(input, p.work_item_id as WorkItemId);
      const owner = assignmentOf(input, item?.assignment_id);
      const card = input.snapshot.cards.find((c) => c.id === item?.card_id);
      if (
        item &&
        item.card_id === input.event.card_id &&
        (["ready", "in_progress"].includes(item.status) ||
          // C-789: a standby wake leaves a delivered/accepted item's state.
          (p.standby === true &&
            input.event.actor.kind === "system" &&
            item.kind === "produce" &&
            ["delivered", "accepted"].includes(item.status)) ||
          // C-812: bells escalated before a managed stop reach a fresh
          // session whatever the producer is waiting for.
          (p.stop_redelivery === true &&
            input.event.actor.kind === "system" &&
            item.kind === "produce" &&
            ["delivered", "accepted", "changes_requested"].includes(
              item.status,
            ))) &&
        card &&
        !["done", "cancelled"].includes(card.status) &&
        owner?.scope === "work_item" &&
        owner.work_item_id === item.id &&
        owner.id === p.assignment_id &&
        typeof p.role_version === "number" &&
        owner.role_version >= p.role_version &&
        !owner.external
      )
        noteAssignment(
          input,
          draft,
          item,
          "assignment",
          "6.4/work item resumed",
          payloadString(input.event.payload, "body") ??
            `${item.id} 已解除阻塞，使用当前角色与启动配置继续`,
        );
      break;
    }
    case "high_risk_review_required":
    case "auto_risk_tags_applied": {
      if (
        input.event.actor.kind !== "system" ||
        payloadObject(input.event.payload).needs_independent_reviewer !== true
      )
        break;
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (!card || ["done", "cancelled"].includes(card.status)) break;
      note(
        input,
        draft,
        recipient.pm_ops(),
        "assignment",
        "D6/missing independent reviewer",
        `${subject(input)} ${payloadString(input.event.payload, "delivery_id") ?? ""} 系统已自动添加安全标签，请补充指向 ${payloadString(input.event.payload, "work_item_id") ?? "本产出项"} 的必需独立复核验证项。完成申请仍受原有硬门限制。`,
      );
      break;
    }
    case "system_completion_deferred": {
      if (input.event.actor.kind !== "system") break;
      // D6 already reports this exact product set. Keep B3a's durable audit
      // and attention projection, but do not wake Ops twice for the same gap.
      const reported = input.snapshot.events.flatMap((e) => {
        const id = payloadString(e.payload, "delivery_id");
        return ["auto_risk_tags_applied", "high_risk_review_required"].includes(
          e.type,
        ) &&
          e.actor.kind === "system" &&
          e.card_id === input.event.card_id &&
          e.seq < input.event.seq &&
          payloadObject(e.payload).needs_independent_reviewer === true &&
          id &&
          input.snapshot.deliveries.some(
            (v) => v.id === id && v.status !== "superseded",
          )
          ? [id]
          : [];
      });
      if (
        systemScheduled(input) &&
        reported.length > 0 &&
        payloadString(input.event.payload, "key") ===
          JSON.stringify([...new Set(reported)].sort())
      )
        break;
      note(
        input,
        draft,
        recipient.pm_ops(),
        "completion",
        "flow-v2/B3a",
        payloadString(input.event.payload, "reason") ??
          "系统完成申请被阻塞，请检查必需独立复核项。",
      );
      break;
    }
    // C-958: “提炼成规范”. PM Office drafts after the owner asks or returns a
    // draft and follows up once it takes effect; the owner sees a draft ready
    // for confirmation in Needs You.
    case "distillation_requested":
    case "distillation_returned":
    case "distillation_effective":
    case "distillation_discarded":
    case "distillation_drafted":
    case "distillation_design_checked": {
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (!card || card.status === "cancelled") break;
      const p = input.event.payload;
      const number = `#${String(payloadObject(p).number ?? "")}`;
      const type = input.event.type;
      if (
        type === "distillation_drafted" ||
        type === "distillation_design_checked"
      ) {
        if (
          type === "distillation_drafted" &&
          payloadString(p, "status") !== "awaiting_owner"
        )
          break;
        note(
          input,
          draft,
          recipient.needs_you(),
          "needs_you",
          "C-958/distillation",
          `${subject(input)} 提炼草稿 ${number} 待你确认，确认前不生效。`,
        );
        break;
      }
      if (input.event.actor.kind === "assignment") break;
      const pages = payloadStrings(p, "affected_pages");
      const summary =
        type === "distillation_requested"
          ? `所有者要求把 ${subject(input)} 提炼成规范（${number}）${payloadString(p, "note") ? `：“${payloadString(p, "note")}”` : ""}。读最终交付、审核意见和所有者原话，用 propose_memory_change 起草需所有者确认的记忆，再用 post_comment 的 distillation（step=draft）提交草稿。`
          : type === "distillation_returned"
            ? `所有者退回 ${subject(input)} 的提炼草稿 ${number}：“${payloadString(p, "note") ?? ""}”。只按所有者的意见改措辞，重新提交 distillation 草稿。`
            : type === "distillation_effective"
              ? `${subject(input)} 的提炼 ${number} 已生效。${pages.length ? `受影响页面：${pages.join("、")}，按清单起草改造实现卡交所有者确认后再开。` : "没有受影响页面。"}设计文档改动还没提交时开卡落地。`
              : `所有者放弃了 ${subject(input)} 的提炼 ${number}，草稿里待确认的记忆提议已驳回。`;
      note(
        input,
        draft,
        recipient.pm_office(),
        "card",
        "C-958/distillation",
        summary,
      );
      break;
    }
    // C-954: a design card's follow-up is missing or undecided; both PM
    // contexts pick it up in the same round instead of a comment promise.
    case "design_followups_missing":
    case "design_outcome_undecided": {
      if (input.event.actor.kind === "assignment") break;
      // C-1077: "其他" is routed with its decision to PM Office, once.
      if (payloadString(input.event.payload, "reason") === "other") break;
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (!card || card.status === "cancelled") break;
      const summary =
        input.event.type === "design_followups_missing"
          ? `${subject(input)} 设计卡缺后续去向，系统未生成完成申请：请用 update_card 的 design_outcome.followups 补上实现卡、记忆或设计文档、或“不做”加理由。`
          : `${subject(input)} 所选设计方案需要改代码，后续去向还没有实现卡：请本轮开实现卡并登记到 design_outcome.followups。`;
      for (const to of [recipient.pm_ops(), recipient.pm_office()])
        note(
          input,
          draft,
          to,
          "completion",
          "C-954/design followup undecided",
          summary,
        );
      break;
    }
    // C-1088: the owner adopted an experiment version; PM Office opens the
    // card that takes it to mainline in the same round.
    case "experiment_concluded": {
      if (input.event.actor.kind === "assignment") break;
      const option = payloadString(input.event.payload, "option");
      const payload = input.event.payload as { version?: unknown } | null;
      const which =
        typeof payload?.version === "number" ? `第 ${payload.version} 版` : "";
      const summary =
        option === "adopt_redo"
          ? `所有者采纳了实验 ${subject(input)}${which}，从主线重做：请本轮用“按实验开需求”或 create_card 开需求卡，带 adopt_experiment 的 mode=redo，照常审核合并。`
          : option === "adopt_promote"
            ? `所有者采纳了实验 ${subject(input)}${which}，直接转正：请本轮用 create_card 开开发卡，带 adopt_experiment 的 mode=promote，分支从这一版的提交开始，变基到最新主线后照常审核合并。`
            : undefined;
      if (summary)
        note(
          input,
          draft,
          recipient.pm_office(),
          "completion",
          "C-1088/experiment adopted",
          summary,
        );
      break;
    }
    // C-1077: the owner sees how their "其他" was carried out and can revise
    // it; an author whose return was withdrawn stops reworking.
    case "other_answer_read": {
      const p = input.event.payload;
      const q = input.snapshot.decisions.find(
        (d) => d.id === payloadString(p, "decision_id"),
      );
      const chosen = q?.options.find(
        (o) => o.key === payloadString(p, "option"),
      );
      if (!q || !chosen) break;
      if (input.event.actor.kind !== "human")
        note(
          input,
          draft,
          recipient.needs_you(),
          "needs_you",
          "C-1077/other answer read",
          `${subject(input)}：按你在 ${q.id} 的原话“${payloadString(p, "raw_quote") ?? ""}”归为“${chosen.description}”。不对的话在卡上回复，可以撤回改判。`,
        );
      if (payloadString(p, "previous_option") === "reject") {
        const delivery = input.snapshot.deliveries.find(
          (v) => v.id === payloadString(p, "delivery_id"),
        );
        noteAssignment(
          input,
          draft,
          itemOf(input, delivery?.work_item_id),
          "instruction",
          "C-1077/other answer read",
          `所有者把 ${q.id} 改判为“${chosen.description}”，${delivery?.id ?? "完成申请"} 的退回已撤回，不用再按原退回返工。`,
        );
      }
      break;
    }
    case "system_assignment_deferred":
    case "system_wait_reminded": {
      const interactive =
        input.event.type === "system_assignment_deferred" &&
        payloadObject(input.event.payload).interactive === true &&
        (input.event.actor.kind === "human" ||
          (input.event.actor.kind === "assignment" &&
            input.event.actor.role_id === "pm"));
      if (input.event.actor.kind !== "system" && !interactive) break;
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      const item = itemOf(
        input,
        payloadString(input.event.payload, "work_item_id") as
          | WorkItemId
          | undefined,
      );
      if (
        !card ||
        ["done", "cancelled"].includes(card.status) ||
        (!interactive && item?.manual_assign) ||
        (interactive &&
          (!item ||
            item.card_id !== card.id ||
            item.replaced_by_work_item_id)) ||
        item?.status === "cancelled"
      )
        break;
      if (
        input.event.type === "system_assignment_deferred" &&
        (item?.assignment_id ||
          (payloadObject(input.event.payload).first_producer === true
            ? card.status !== "todo" ||
              item?.kind !== "produce" ||
              !canStartWork({ item, work_items: input.snapshot.work_items })
            : payloadObject(input.event.payload).added_producer === true
              ? !["in_progress", "review"].includes(card.status) ||
                item?.kind !== "produce" ||
                !canStartWork({ item, work_items: input.snapshot.work_items })
              : !interactive &&
                !input.snapshot.deliveries.some(
                  (v) =>
                    v.id ===
                      payloadString(input.event.payload, "delivery_id") &&
                    v.status !== "superseded",
                )))
      )
        break;
      if (
        input.event.type === "system_wait_reminded" &&
        eventsOfType(input.snapshot.events, "system_wait_closed").some(
          (e) =>
            payloadString(e.payload, "wait_id") ===
            payloadString(input.event.payload, "wait_id"),
        )
      )
        break;
      const id = payloadString(input.event.payload, "assignment_id") as
        | AssignmentId
        | undefined;
      const owner = assignmentOf(input, id);
      const ops = input.snapshot.assignments.some(
        (a) =>
          a.scope === "standing" &&
          a.role_id === "pm" &&
          a.standing_mode === "ops" &&
          a.status === "active",
      );
      note(
        input,
        draft,
        owner?.status === "active"
          ? recipient.assignment(owner.id)
          : ops
            ? recipient.pm_ops()
            : recipient.needs_you(),
        "escalation",
        "6.4/system rules",
        payloadString(input.event.payload, "body") ??
          `${subject(input)} ${item?.id ?? ""} ${payloadString(input.event.payload, "delivery_id") ?? ""} 系统未能指派${payloadObject(input.event.payload).first_producer === true ? "首个产出项" : payloadObject(input.event.payload).added_producer === true ? "新产出项" : "验证项"}：${payloadString(input.event.payload, "reason") ?? "请安排负责人"}`,
        item ? { work_item_id: item.id } : {},
      );
      break;
    }
    case "work_item_assigned":
      routeAssignment(input, draft);
      routeWorkItemUpdate(input, draft);
      break;
    case "package_arch_unspecified": {
      // C-925: the packages a work item installs are not linked to it.
      const item = payloadString(input.event.payload, "work_item_id") as
        | WorkItemId
        | undefined;
      note(
        input,
        draft,
        recipient.pm_ops(),
        "card",
        "C-925/package arch unspecified",
        `${item ?? ""} 要装的安卓包只有 ${payloadString(input.event.payload, "arch") ?? ""}，要求没写 arch`,
        item ? { work_item_id: item } : {},
      );
      break;
    }
    case "remote_worker_released":
      // C-1015: a closed card's Assignment is not recovered.
      if (
        input.event.actor.kind === "system" &&
        payloadObject(input.event.payload).card_closed !== true
      )
        note(
          input,
          draft,
          recipient.pm_ops(),
          "human_action",
          "6.4/human action completed",
          `${payloadString(input.event.payload, "assignment_id")} 旧进程已由${payloadString(input.event.payload, "exit_basis") === "reboot" ? "系统按重启证据" : "人"}确认退出，${payloadString(input.event.payload, "work_item_id")} 等待 PM 选择备份或基线并指定机器；使用原机器须显式确认同机恢复。`,
        );
      break;
    case "human_action_requested":
      routeHumanAction(input, draft);
      break;
    case "human_action_reassigned": {
      // C-742: handing an action back to the owner rings them once it is ready.
      const action = input.snapshot.human_actions.find(
        (h) => h.id === payloadString(input.event.payload, "human_action_id"),
      );
      if (
        action?.status === "open" &&
        action.triage !== "pm_ops" &&
        !isOperatorAction(action) &&
        needsYouItemReady(input.snapshot, action)
      )
        notifyHumanAction(input, draft, action, "6.4/human action requested");
      break;
    }
    case "human_action_merge_blocking_changed": {
      // C-760: PM Ops hears when the human or "仍要合并" moves a hold; a
      // new hold rings the owner like a fresh request.
      const action = input.snapshot.human_actions.find(
        (h) => h.id === payloadString(input.event.payload, "human_action_id"),
      );
      if (action?.status !== "open") break;
      if (input.event.actor.kind === "human")
        note(
          input,
          draft,
          recipient.pm_ops(),
          "human_action",
          "6.4/human action merge blocking changed",
          `${action.card_id ?? "项目"} ${action.key}: 所有者改为${action.blocks_merge ? "挡合并" : "合并后跟进"}；${payloadString(input.event.payload, "reason") ?? ""}`,
        );
      if (
        action.blocks_merge === true &&
        action.triage !== "pm_ops" &&
        input.event.actor.kind !== "human" &&
        !isOperatorAction(action) &&
        needsYouItemReady(input.snapshot, action)
      )
        notifyHumanAction(input, draft, action, "6.4/human action requested");
      break;
    }
    case "human_action_cancelled":
    case "human_action_completed":
      routeHumanActionCompleted(input, draft);
      break;
    case "merge_blocked_reminded": {
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      const completion = payloadString(input.event.payload, "completion_id");
      const superseded = input.snapshot.events.some(
        (e) =>
          e.actor.kind === "system" &&
          e.card_id === card?.id &&
          e.seq > input.event.seq &&
          ["merge_blocked", "merge_unblocked"].includes(e.type),
      );
      if (
        !superseded &&
        input.event.actor.kind === "system" &&
        card?.status === "awaiting_merge" &&
        input.snapshot.deliveries.some(
          (v) => v.id === completion && v.status === "accepted",
        )
      )
        note(
          input,
          draft,
          recipient.pm_ops(),
          "escalation",
          "6.4/automatic merge blocked",
          payloadString(input.event.payload, "body") ??
            "自动合并持续阻塞，请 PM 核查当前缺项",
        );
      break;
    }
    case "merge_window_changed":
      // C-677: a hold closed the card's window; PM Ops learns who was released.
      if (
        (input.event.payload as { closed_by_hold?: unknown } | null)
          ?.closed_by_hold === true
      )
        note(
          input,
          draft,
          recipient.pm_ops(),
          "card",
          "6.4/merge window closed by hold",
          `${subject(input)} 已暂停，系统已关闭它的合并窗口；解除暂停后再冲突时按原规则重开。`,
        );
      break;
    case "merge_queue_hold_released": {
      // C-803: a card waited past the limit; PM Ops may close the window early.
      const window = payloadString(input.event.payload, "window_card_id");
      if (input.event.actor.kind === "system" && window)
        note(
          input,
          draft,
          recipient.pm_ops(),
          "card",
          "6.4/merge window hold released",
          `${subject(input)} 被 ${window} 的合并窗口挡过等待上限，已可进入批次；如需提前关窗口，用 set_merge_window 关闭 ${window} 的窗口（人可用 cardigan merge window ${window} off）`,
        );
      break;
    }
    case PRE_MERGE_CHECK_REMINDED:
      routePreMergeCheckReminder(input, draft);
      break;
    case PRE_MERGE_CHECK_OFFICE_PROMPTED:
      routeOfficePreMergePrompt(input, draft);
      break;
    case "merge_conflicted":
    case "merge_changes_requested": {
      const returned = input.event.type === "merge_changes_requested";
      const rule = returned
        ? "6.4/merge changes requested"
        : "6.4/merge conflicted";
      const item = itemOf(
        input,
        payloadString(input.event.payload, "work_item_id") as
          | WorkItemId
          | undefined,
      );
      const owner = assignmentOf(input, item?.assignment_id);
      if (
        item?.card_id === input.event.card_id &&
        item?.kind === "produce" &&
        owner &&
        isActive(owner)
      )
        note(
          input,
          draft,
          recipient.assignment(owner.id),
          "instruction",
          rule,
          returned
            ? `Changes requested for ${item.id}: ${payloadString(input.event.payload, "reason") ?? ""}`
            : `Resolve the merge conflict for ${item.id}. ${REUSE_HINT}`,
          { work_item_id: item.id, run_kind: "fix" },
        );
      else
        note(
          input,
          draft,
          recipient.pm_ops(),
          "escalation",
          rule,
          returned
            ? "Merge changes have no active producer"
            : "Merge conflict has no active producer",
        );
      break;
    }
    case "merge_check_finished": {
      // §7.4: the PM-held merge confirmation can be answered once the check is
      // known; a failed or timed-out check on a confirmed merge is PM's to
      // return or recheck unless the card is human-only (P2a-1 §2.6).
      // C-116: a timeout-only failure was already queued again once; only a
      // later failure reaches PM.
      if (
        (input.event.payload as { auto_rerun?: unknown } | null)?.auto_rerun ===
        true
      )
        break;
      const status = payloadString(input.event.payload, "status");
      if (
        systemScheduled(input) &&
        input.event.actor.kind === "system" &&
        status === "executor_unreachable"
      ) {
        const completion = input.snapshot.deliveries.find(
          (v) =>
            v.id === payloadString(input.event.payload, "completion_id") &&
            v.kind === "card_completion" &&
            v.status !== "superseded" &&
            itemOf(input, v.work_item_id)?.card_id === input.event.card_id,
        );
        if (completion)
          note(
            input,
            draft,
            recipient.pm_ops(),
            "escalation",
            "6.4/merge check finished",
            `${subject(input)} ${completion.work_item_id} ${completion.id} 检查执行器不可达：${payloadString(input.event.payload, "summary") ?? "等待执行器恢复"}`,
            { work_item_id: completion.work_item_id },
          );
        break;
      }
      if (
        (status === "failed" || status === "timed_out") &&
        input.snapshot.cards.some(
          (card) => card.id === input.event.card_id && flowAtLeast(card, 2),
        )
      )
        break;
      const completion = payloadString(input.event.payload, "completion_id");
      const q = input.snapshot.decisions.find((q) => {
        if (
          q.trigger !== "merge_confirmation" ||
          !q.card_id ||
          q.card_id !== input.event.card_id
        )
          return false;
        if (q.decider === "role:pm" && q.status === "open") return true;
        const eligible =
          (q.status === "resolved" && q.resolution?.option === "merge") ||
          (mergeRequiresHuman(input.snapshot, q) &&
            ["open", "provisional"].includes(q.status));
        if (
          !eligible ||
          (status !== "failed" && status !== "timed_out") ||
          q.kind !== "approve" ||
          !("delivery_id" in q.target) ||
          q.target.delivery_id !== completion
        )
          return false;
        return pmMergeCheckDelegationAllowed(
          input.snapshot,
          q,
          latestMergeCheck(
            input.snapshot.events,
            q.card_id,
            q.target.delivery_id,
          ),
        );
      });
      if (q)
        note(
          input,
          draft,
          recipient.pm_ops(),
          "decision",
          "6.4/merge check finished",
          mergeRequiresHuman(input.snapshot, q)
            ? `${subject(input)} 合并检查超时，PM 仅可重新检查，不能退回或代确认合并（${q.id}）。`
            : q.status === "resolved"
              ? `${subject(input)} 已确认合并，但合并检查结果 ${status}，请判断后退回修改或重新检查（${q.id}）。`
              : `${subject(input)} 合并检查结果 ${status ?? "未知"}，请处理合并确认 ${q.id}。`,
        );
      break;
    }
    case NEEDS_YOU_ITEM_READY:
      routeReadiness(input, draft);
      break;
    case "card_merged": {
      // The system timeline is the result; PM only hears about C-610 follow-ups.
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      const items = new Set(
        input.snapshot.work_items
          .filter((w) => w.card_id === card?.id)
          .map((w) => w.id),
      );
      const followUps =
        card &&
        followUpDraft(
          card,
          input.snapshot.reviews.filter((r) => items.has(r.work_item_id)),
        );
      if (input.event.actor.kind === "system" && followUps)
        note(
          input,
          draft,
          recipient.pm_ops(),
          "card",
          "6.4/card merged",
          `${followUps.source_card_id} 已合并；审核中 ${followUps.items.length} 条意见记为后续跟进、未挡合并。后续卡草稿见 get_card.follow_up_draft，由你决定是否开卡。`,
        );
      break;
    }
    case "review_alignment_agreed": {
      if (input.event.actor.kind !== "system") break;
      const producer =
        payloadString(input.event.payload, "wake") === "producer";
      const card = input.snapshot.cards.find(
        (c) => c.id === input.event.card_id,
      );
      if (
        !card ||
        ["done", "cancelled", "awaiting_merge"].includes(card.status)
      )
        break;
      noteAssignment(
        input,
        draft,
        itemOf(
          input,
          payloadString(
            input.event.payload,
            producer ? "producer_id" : "work_item_id",
          ) as WorkItemId | undefined,
        ),
        "review",
        "flow-v2/B2",
        producer
          ? "对齐回合已达成一致，请按不变量清单和通过条件修改后重新交付。"
          : "对齐回合已达成一致，请审核当前交付。",
        producer ? "rework" : "decision_resumed",
      );
      break;
    }
    case "merge_failed":
      note(
        input,
        draft,
        recipient.pm_ops(),
        "escalation",
        "6.4/merge failed",
        `${subject(input)} merge failed`,
      );
      break;
    case "reconcile_finding":
      note(
        input,
        draft,
        recipient.pm_ops(),
        "escalation",
        "6.4/reconcile finding",
        "Git reconciliation found an item needing attention",
      );
      break;
    case "run_finished":
      routeRunFinished(input, draft);
      break;
    default:
      // work_item_created, blocker_reported,
      // attachments and the run lifecycle events do not change who acts next.
      break;
  }
  routeOfficeAlert(input, draft);
  routeOfficeResolution(input, draft);
  return draft;
}

const OFFICE_ALERT_KIND: Readonly<Record<string, RoutedNotification["kind"]>> =
  {
    human_action_requested: "human_action",
    decision_requested: "decision",
    run_inactive: "run_attention",
    blocker_reported: "escalation",
    merge_conflicted: "escalation",
  };

/**
 * C-722: exceptions and pending work also reach this project's PM Office on
 * duty. Appended after every other rule, so the original recipients stay as
 * they were and an Office already notified keeps its single notification
 * (one per event and recipient). It only informs; nothing waits on it.
 */
function routeOfficeAlert(input: RouteInput, draft: Draft): void {
  const { event, snapshot } = input;
  if (!officeAlertRecipient(snapshot.project_id, event, snapshot.assignments))
    return;
  const decision_id = payloadString(event.payload, "decision_id");
  const action_id = payloadString(event.payload, "human_action_id");
  if (event.type === "decision_requested") {
    const q = snapshot.decisions.find((d) => d.id === decision_id);
    // Unknown, system-only or already settled questions are no pending work.
    if (
      !q ||
      q.decider === "system" ||
      !["open", "provisional", "snoozed"].includes(q.status)
    )
      return;
  }
  if (event.type === "human_action_requested") {
    const h = snapshot.human_actions.find((a) => a.id === action_id);
    if (h && h.status !== "open") return;
  }
  const what = decision_id ?? action_id ?? event.type;
  note(
    input,
    draft,
    recipient.pm_office(),
    OFFICE_ALERT_KIND[event.type] ?? "escalation",
    "C-722/office alert",
    `知会 Office：${subject(input)} ${what}`,
  );
}

/**
 * C-740: the human closed a Needs You question. Ring this project's Office on
 * duty at once with the answer, so it stops telling the owner the question is
 * still waiting. Appended last: other recipients stay exactly as they were,
 * and an Office already told (for example as the raiser) is not told twice.
 */
function routeOfficeResolution(input: RouteInput, draft: Draft): void {
  const { event, snapshot } = input;
  const decision_id = payloadString(event.payload, "decision_id");
  const q = snapshot.decisions.find((d) => d.id === decision_id);
  const office = officeResolutionRecipient(
    snapshot.project_id,
    event,
    q,
    snapshot.assignments,
    snapshot.timeline,
  );
  if (!office || !q?.resolution) return;
  if (
    draft.notifications.some(
      (n) =>
        n.recipient.kind === "pm_office" ||
        (n.recipient.kind === "assignment" &&
          n.recipient.assignment_id === office.id),
    )
  )
    return;
  const chosen = q.options.find((o) => o.key === q.resolution?.option);
  const answer = isDecisionOther(q.resolution.option)
    ? `选择“其他”，原话：${q.resolution.raw_quote}`
    : `选择 ${q.resolution.option}：${chosen?.description ?? ""}。影响：${chosen?.impact ?? ""}`;
  const options = q.options.map((o) => o.key).join("、");
  note(
    input,
    draft,
    recipient.pm_office(),
    "decision",
    "C-740/office decision closed",
    `知会 Office：${q.id} 已由人结案，不再等待。${answer}（选项：${options}）`,
  );
}

/** §6.4: failures that cannot be recovered go to PM Ops. */
export function routeBellFailure(input: {
  readonly event_id: EventId;
  readonly seq: number;
  readonly card_id?: CardId;
  readonly assignment_id: AssignmentId;
  readonly reason: string;
}): RoutedNotification {
  return {
    recipient: recipient.pm_ops(),
    kind: "escalation",
    rule: "6.4/bell delivery failed",
    event_id: input.event_id,
    seq: input.seq,
    card_id: input.card_id,
    summary: `bell to ${input.assignment_id} failed: ${input.reason}`,
  };
}

/** §6.4 / §3.3: a running Agent that never calls `finish_run`. */
export function routeWatchdog(input: {
  readonly event_id: EventId;
  readonly seq: number;
  readonly card_id?: CardId;
  readonly assignment_id: AssignmentId;
  readonly idle_minutes: number;
}): RoutedNotification {
  return {
    recipient: recipient.pm_ops(),
    kind: "run_attention",
    rule: "6.4/agent idle without finish_run",
    event_id: input.event_id,
    seq: input.seq,
    card_id: input.card_id,
    summary: `${input.assignment_id} has been idle for ${input.idle_minutes} minutes without finish_run`,
  };
}

/** §6.4 / §13.9: a lost runtime beyond the grace period is the human's call. */
export function routeRuntimeLost(input: {
  readonly event_id: EventId;
  readonly seq: number;
  readonly card_id?: CardId;
  readonly assignment_id: AssignmentId;
  readonly lost_minutes: number;
}): RoutedNotification {
  return {
    recipient: recipient.needs_you(),
    kind: "needs_you",
    rule: "6.4/runtime lost",
    event_id: input.event_id,
    seq: input.seq,
    card_id: input.card_id,
    summary: `${input.assignment_id} lost its runtime ${input.lost_minutes} minutes ago; decide whether to take over`,
  };
}

/** C-732: the paused Assignments recorded on a card hold release. */
function heldReleaseRows(
  payload: JsonValue,
): Parameters<typeof heldReleaseNotice>[0] {
  const rows = payloadObject(payload).paused_assignments;
  return Array.isArray(rows)
    ? rows.flatMap((raw) => {
        const r = payloadObject(raw);
        const text = (k: string) => (typeof r[k] === "string" ? r[k] : "");
        return text("assignment_id")
          ? [
              {
                assignment_id: text("assignment_id"),
                work_item_id: text("work_item_id"),
                paused_by: text("paused_by"),
                paused_at: text("paused_at"),
                resume_decision_id: text("resume_decision_id") || null,
              },
            ]
          : [];
      })
    : [];
}
