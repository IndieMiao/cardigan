import {
  isHumanAuthor,
  isHumanDecider,
  SYSTEM_MERGE_STALLED_MS,
  storyProposalConfirmable,
} from "@cardigan/domain";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import type {
  AdminOnlyFields,
  AuthorView,
  CardDetail,
  CardiganClient,
  DecisionView,
  NeedsDecision,
  SameCardDecisionView,
  WaitingOnItem,
} from "../api.js";
import {
  cardChecking,
  MERGE_CHECK_LABEL,
  PRECHECK_LABEL,
} from "../card-checking.js";
import {
  type ProjectRole,
  readOnlyReason,
  useProjectRole,
} from "../current-member.js";
import { routeHash } from "../route.js";
import { useCardDecision } from "./CardDecision.js";
import { CardFormOutlet } from "./CardFormOutlet.js";
import { useCardResume } from "./CardHold.js";
import { useCardHumanAction } from "./CardHumanAction.js";
import { DecisionBrief, DecisionOptionList } from "./DecisionBrief.js";
import { DECISION_PANEL_COPY, DecisionRead } from "./DecisionPanel.js";
import { NextOwners } from "./EmployeeIdentity.js";
import { IdBadge, IdTag } from "./IdTag.js";
import {
  CardActionDock,
  CardDetailInlineOwner,
  DetailChoiceTag,
  DetailNextStep,
  DetailNextStepLine,
} from "./layout/CardDetailLayout.js";
import {
  DecisionPanelFrame,
  DecisionPanelHead,
} from "./layout/DecisionPanelLayout.js";
import { mergeStageLabel } from "./MergeBatch.js";
import { Tooltip } from "./Tooltip.js";
import { Button } from "./ui/button.js";

/** Where a panel action leads when the action itself still lives elsewhere. */
export type NextStepTarget =
  | "proposal"
  | "questions"
  | "comment"
  /** C-959: the overview's 提炼成规范 progress. */
  | "distillation";

/** C-695: what the card waits for, most urgent first (C-687 §3.2). */
export type NextStepState =
  | { readonly kind: "closed" }
  | { readonly kind: "hold" }
  | {
      readonly kind: "merge";
      readonly q: NeedsDecision;
      readonly failed: boolean;
    }
  | { readonly kind: "merge-pm"; readonly q: NeedsDecision }
  /** C-777: the system's confirmation is stuck; the human may take over. */
  | { readonly kind: "merge-system"; readonly q: NeedsDecision }
  /** Confirmed, waiting for the merge (or its check) to finish. */
  | { readonly kind: "merge-confirmed"; readonly q: NeedsDecision }
  | {
      readonly kind: "decision";
      readonly ref: string;
      readonly q: DecisionView | undefined;
    }
  | { readonly kind: "human-action"; readonly item: WaitingOnItem }
  /** C-822: a human action someone else (张良, PM, host ops) handles now. */
  | { readonly kind: "human-action-other"; readonly item: WaitingOnItem }
  | { readonly kind: "questions"; readonly open: number }
  | { readonly kind: "proposal" }
  | { readonly kind: "mark-done" }
  | { readonly kind: "children" }
  | { readonly kind: "blocked"; readonly items: readonly WaitingOnItem[] }
  | { readonly kind: "dependency"; readonly ids: readonly string[] }
  | { readonly kind: "others"; readonly step: string }
  | { readonly kind: "idle" };

const otherStep = {
  decision: "处理拍板",
  human_action: "处理人工事项",
  review: "完成审核",
  blocked: "解除阻塞",
} as const;

/** C-822: what the panel calls a human action, by who handles it now. */
const ACTION_STEP: Readonly<
  Record<NonNullable<WaitingOnItem["handler"]>, string>
> = {
  owner: "等你执行",
  operator: "交给张良",
  pm: "PM 处理中",
  host: "待主机操作",
  system: "等待系统处理",
};
/** Older servers omit the handler: the item was the owner's. */
const handlerOf = (item: WaitingOnItem) => item.handler ?? "owner";

const failedCheck = (q: NeedsDecision) => {
  const merge = q.merge_confirmation;
  return (
    !!merge?.merge_gate_enabled &&
    !merge.merge_noop &&
    ["failed", "timed_out"].includes(merge.merge_check?.status ?? "")
  );
};

/**
 * Everything on this card that waits on you, in the order the panel picks
 * from: merge confirmation, decision, human action, questions, the split
 * proposal, marking done. The panel shows the first; the rest are counted.
 */
export function cardNextSteps(
  detail: CardDetail,
  /**
   * C-988 (ADR 0013 §8): only what this person can act on is "yours": an
   * observer nothing, a member no administrator-only item.
   */
  role: ProjectRole = "owner",
): {
  readonly current: NextStepState;
  readonly more: number;
  /** Marking done also waits on you, behind a more urgent item. */
  readonly markDoneLater?: boolean;
  /**
   * C-917: this card's other questions waiting on you, oldest first, when
   * the panel shows one of them; answered here one after another.
   */
  readonly sameCard?: readonly SameCardDecisionView[];
  /** C-920: what “还有 N 件” stands for, in order. */
  readonly later?: readonly NextStepState[];
} {
  const { card } = detail;
  if (card.status === "done" || card.status === "cancelled")
    return { current: { kind: "closed" }, more: 0 };
  if (card.hold) return { current: { kind: "hold" }, more: 0 };
  const confirmations = detail.merge_confirmations ?? [];
  const { waiting, precheckWait } = cardChecking(card);
  const humanOwner = card.next_owners.some((owner) => owner.kind === "human");
  const generalDone =
    detail.template?.completion.mode === "human_mark_done" && !card.story;
  const mine: NextStepState[] = [];
  // C-920: a question an answer may have outdated does not lead the panel
  // while a current one of the card waits too; both stay in their order.
  const asked: Extract<NextStepState, { kind: "decision" }>[] = [];
  const can = (item: AdminOnlyFields | undefined) =>
    readOnlyReason(role, item ?? {}) === undefined;
  for (const q of confirmations) {
    if (
      isHumanDecider(q.decider) &&
      can(q) &&
      (q.status !== "resolved" || failedCheck(q))
    )
      mine.push({ kind: "merge", q, failed: failedCheck(q) });
  }
  for (const item of waiting) {
    if (
      item.kind !== "decision" ||
      confirmations.some((q) => q.id === item.ref)
    )
      continue;
    const q = detail.decisions.find((d) => d.id === item.ref);
    if (!can(q)) continue;
    if (
      item.handler
        ? item.handler === "owner"
        : q
          ? isHumanDecider(q.decider)
          : humanOwner
    )
      asked.push({ kind: "decision", ref: item.ref, q });
  }
  // C-698: a non-blocking decision is not in waiting_on but still waits on
  // you; it used to be answered in the overview's “待你拍板” section.
  for (const q of detail.decisions)
    if (
      isHumanDecider(q.decider) &&
      can(q) &&
      q.trigger !== "merge_confirmation" &&
      ["open", "provisional", "snoozed"].includes(q.status) &&
      !asked.some((step) => step.ref === q.id) &&
      !confirmations.some((merge) => merge.id === q.id)
    )
      asked.push({ kind: "decision", ref: q.id, q });
  mine.push(
    ...asked.filter((step) => !step.q?.possibly_stale),
    ...asked.filter((step) => step.q?.possibly_stale),
  );
  // C-822: only the owner's actions wait on you; 张良's, PM triage and host
  // actions are shown below as someone else's step.
  if (!generalDone)
    for (const item of waiting)
      if (
        item.kind === "human_action" &&
        handlerOf(item) === "owner" &&
        can(detail.human_actions.find((action) => action.id === item.ref))
      )
        mine.push({ kind: "human-action", item });
  const open = (card.story?.question_groups ?? []).reduce(
    (n, group) => n + group.questions.filter((q) => !q.resolution).length,
    0,
  );
  const writer = role !== "observer";
  if (writer && card.story && open) mine.push({ kind: "questions", open });
  if (writer && card.story && storyProposalConfirmable(card))
    mine.push({ kind: "proposal" });
  const progress = card.story_progress;
  const childrenOpen = !!progress && progress.finished < progress.total;
  // Marking a sensitive or five-category card done is the administrator's.
  if (
    detail.template?.completion.mode === "human_mark_done" &&
    can({
      admin_only_reason:
        detail.mark_done?.admin_only_reason ??
        (card.sensitive ? "sensitive_card" : null),
    })
  )
    if (!card.story || !childrenOpen) mine.push({ kind: "mark-done" });
  const [first, ...rest] = mine;
  if (first)
    return {
      current: first,
      more: rest.length,
      later: rest,
      markDoneLater: rest.some((step) => step.kind === "mark-done"),
      ...(first.kind === "decision"
        ? {
            sameCard: rest.flatMap((step) =>
              (step.kind === "decision" || step.kind === "merge") &&
              step.q?.card_id === card.id
                ? [step.q]
                : [],
            ),
          }
        : {}),
    };
  const pm = confirmations.find(
    (q) => q.decider === "role:pm" && q.status !== "resolved",
  );
  if (pm) return { current: { kind: "merge-pm", q: pm }, more: 0 };
  const stalled = confirmations.find(
    (q) =>
      q.decider === "system" &&
      q.status === "open" &&
      card.status === "awaiting_merge" &&
      (q.waited_ms ?? 0) >= SYSTEM_MERGE_STALLED_MS,
  );
  if (stalled)
    return { current: { kind: "merge-system", q: stalled }, more: 0 };
  const settled = confirmations.find((q) => q.status === "resolved");
  if (settled)
    return { current: { kind: "merge-confirmed", q: settled }, more: 0 };
  const others = waiting.find(
    (item) => item.kind === "human_action" && handlerOf(item) !== "owner",
  );
  if (others && !generalDone)
    return { current: { kind: "human-action-other", item: others }, more: 0 };
  const blocked = waiting.filter(
    (item) => item.kind === "blocked" && !precheckWait(item),
  );
  if (blocked.length)
    return { current: { kind: "blocked", items: blocked }, more: 0 };
  if (card.story && childrenOpen)
    return { current: { kind: "children" }, more: 0 };
  const prerequisites = card.dependency?.waiting_on ?? [];
  if (prerequisites.length && !card.early_start)
    return { current: { kind: "dependency", ids: prerequisites }, more: 0 };
  if (!card.next_owners.length) return { current: { kind: "idle" }, more: 0 };
  // The wording the status line used before C-695 (C-205, C-567).
  const steps = [
    ...new Set(
      waiting
        .filter((item) => !precheckWait(item))
        .map((item) =>
          item.review_phase
            ? item.review_phase
            : item.kind === "review" &&
                (detail.overview?.waiting_delivery.includes(item.ref) ||
                  detail.work_items.some(
                    (w) =>
                      w.id === item.ref &&
                      w.verification_activity?.status === "waiting_delivery",
                  ))
              ? "提交新交付"
              : otherStep[item.kind],
        ),
    ),
  ];
  const step = steps.length
    ? steps.join("、")
    : card.status === "review"
      ? "完成审核"
      : "处理工作项";
  return { current: { kind: "others", step }, more: 0 };
}

export function CardNextStep({
  detail,
  client,
  projectId,
  onSaved,
  onReveal,
  markDone,
  mergePanel,
  completionId,
  busy = false,
  inDrawer = false,
  dock,
}: {
  readonly detail: CardDetail;
  readonly client: CardiganClient;
  readonly projectId: string;
  readonly onSaved: () => void;
  readonly onReveal: (target: NextStepTarget) => void;
  /** The existing “标记完成” action; emphasised when it is the main one. */
  readonly markDone: (emphasis: boolean) => ReactNode;
  /**
   * C-697: a merge confirmation is the panel itself, with its own buttons,
   * ⋯ menu and “合并详情”.
   */
  readonly mergePanel: (
    q: NeedsDecision,
    panel: {
      readonly title: ReactNode;
      readonly mine: boolean;
      /** The main-action dock for the merge panel's own emphasis button. */
      readonly dockFor: DockFor;
    },
  ) => ReactNode;
  readonly completionId?: string | undefined;
  /** Another card form (edit, mark done) is open: panel writes wait. */
  readonly busy?: boolean;
  /** The drawer has the card in its own title: the dock names the step. */
  readonly inDrawer?: boolean;
  /** C-701: where the main-action dock renders (CardActionDockSlot). */
  readonly dock?: HTMLElement | null;
}) {
  const { card } = detail;
  const {
    current,
    more,
    markDoneLater,
    sameCard = [],
    later = [],
  } = cardNextSteps(detail, useProjectRole());
  const panel = useRef<HTMLElement>(null);
  const resume = useCardResume({ card, client, projectId, onSaved });
  const humanAction = useCardHumanAction({
    action:
      current.kind === "human-action"
        ? detail.human_actions.find((a) => a.id === current.item.ref)
        : undefined,
    client,
    projectId,
    onSaved,
    busy,
  });
  const decision = useCardDecision({
    q: current.kind === "decision" ? current.q : undefined,
    client,
    projectId,
    onSaved,
    busy,
    extra: markDoneLater && markDone(false),
  });
  const needsYou = routeHash({ kind: "needs-you", projectId });
  const checks = cardChecking(card);
  const precheckLog = card.prechecks?.find(
    (check) =>
      card.checking?.precheck?.attempt_ids.includes(check.attempt_id) &&
      check.log_ref === `${check.attempt_id}.log` &&
      /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(check.attempt_id),
  );
  const comment = (
    <Button size="regular" onClick={() => onReveal("comment")}>
      写评论
    </Button>
  );
  const reveal = (target: NextStepTarget, label: string) => (
    <Button size="regular" variant="emphasis" onClick={() => onReveal(target)}>
      {label}
    </Button>
  );
  const openNeedsYou = (label: string) => (
    <Button asChild size="regular" variant="emphasis">
      <a href={needsYou}>{label}</a>
    </Button>
  );
  const owners = (
    <CardDetailInlineOwner>
      <NextOwners owners={card.next_owners} avatarSize={24} />
    </CardDetailInlineOwner>
  );
  const humanActions = card.waiting_on.filter(
    (item) => item.kind === "human_action",
  );
  const actionTitle = (id: string) =>
    detail.human_actions.find((action) => action.id === id)?.instructions;
  // C-822: one line per handler, named as the panel and Needs You name it.
  const humanActionLine =
    humanActions.length > 0 &&
    [...new Set(humanActions.map(handlerOf))].map((handler) => (
      <DetailNextStepLine key={handler}>
        {ACTION_STEP[handler]}
        {humanActions
          .filter((item) => handlerOf(item) === handler)
          .map((item) => (
            <IdTag
              key={item.ref}
              id={item.ref}
              label={actionTitle(item.ref)}
              href={needsYou}
            />
          ))}
      </DetailNextStepLine>
    ));
  const checkLine = (checks.precheck || checks.mergeCheck) && (
    <DetailNextStepLine>
      {checks.precheck &&
        (precheckLog ? (
          <a
            href={`/api/projects/${encodeURIComponent(projectId)}/prechecks/${encodeURIComponent(precheckLog.attempt_id)}`}
            target="_blank"
            rel="noopener noreferrer"
          >
            {PRECHECK_LABEL}
          </a>
        ) : (
          <span>{PRECHECK_LABEL}</span>
        ))}
      {checks.mergeCheck && <span>{MERGE_CHECK_LABEL}</span>}
    </DetailNextStepLine>
  );
  // C-917: the card's other questions are listed in the panel itself.
  // C-920: “还有 N 件” names each of the rest, with who asked, on hover.
  const listed = new Set(sameCard.map((q) => q.id));
  const rest = later.filter(
    (step) =>
      !(
        (step.kind === "decision" || step.kind === "merge") &&
        step.q &&
        listed.has(step.q.id)
      ),
  );
  const others = more - (later.length - rest.length);
  const moreLink = others > 0 && (
    <Tooltip
      content={rest.map((step, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed, ordered list of the panel's items.
        <div key={i}>{laterLine(step, detail)}</div>
      ))}
    >
      <a href={needsYou}>还有 {others} 件</a>
    </Tooltip>
  );
  let title: ReactNode;
  let mine = true;
  let lines: ReactNode = null;
  let actions: ReactNode = null;
  // The emphasis action, which the dock repeats once the panel scrolls away.
  let primary: DockAction | undefined;
  const dockFor =
    (step: ReactNode): DockFor =>
    (panel, action) => (
      <NextStepDock
        panel={panel}
        dock={dock}
        primary={action}
        title={
          inDrawer ? (
            step
          ) : (
            <>
              <IdBadge id={card.id} /> {card.title}
            </>
          )
        }
      />
    );
  switch (current.kind) {
    case "closed":
      mine = false;
      title =
        card.status === "cancelled"
          ? "已取消"
          : card.resolution === "superseded"
            ? "已被取代"
            : "已完成";
      lines = completionId && (
        <DetailNextStepLine>
          <IdTag
            id={completionId}
            label="完成申请"
            href={routeHash({
              kind: "card",
              projectId,
              cardId: card.id,
              anchor: `delivery-${completionId}`,
            })}
          />
        </DetailNextStepLine>
      );
      break;
    case "hold":
      title = `已暂停：${card.hold?.reason ?? ""}`;
      primary = { label: "恢复卡片", disabled: resume.pending || busy };
      lines = (
        <DetailNextStepLine>
          恢复条件：{card.hold?.resume_condition}
        </DetailNextStepLine>
      );
      actions = (
        <>
          <Button
            size="regular"
            variant="emphasis"
            disabled={resume.pending || busy}
            onClick={() => void resume.resume()}
          >
            恢复卡片
          </Button>
          {comment}
          {resume.feedback}
        </>
      );
      break;
    case "merge": {
      const step = (
        <>
          {current.failed ? "合并检查未通过" : "等你确认合并"}
          <IdBadge id={current.q.id} />
        </>
      );
      return mergePanel(current.q, {
        mine: true,
        title: (
          <>
            {step}
            {moreLink}
          </>
        ),
        dockFor: dockFor(step),
      });
    }
    case "merge-pm": {
      const step = (
        <>
          等 PM 确认合并
          <IdBadge id={current.q.id} />
        </>
      );
      return mergePanel(current.q, {
        mine: false,
        title: step,
        dockFor: dockFor(step),
      });
    }
    case "merge-system": {
      const step = (
        <>
          系统合并确认未决
          <IdBadge id={current.q.id} />
        </>
      );
      return mergePanel(current.q, {
        mine: false,
        title: step,
        dockFor: dockFor(step),
      });
    }
    case "merge-confirmed": {
      // C-803: a merge window keeps the confirmed card out of the batch queue.
      const held =
        card.merge_stage?.stage === "held_by_window"
          ? card.merge_stage
          : undefined;
      const step = (
        <>
          {failedCheck(current.q)
            ? "合并检查未通过"
            : held
              ? mergeStageLabel(held)
              : "已确认合并"}
          <IdBadge id={current.q.id} />
        </>
      );
      return mergePanel(current.q, {
        mine: false,
        title: step,
        dockFor: dockFor(step),
      });
    }
    case "decision": {
      const { q } = current;
      title = (
        <>
          等你拍板
          <IdBadge id={current.ref} />
        </>
      );
      // C-1069 (C-698): answered right here, read on the left and chosen
      // on the right; special decisions keep Needs You.
      if (q && decision)
        return (
          <>
            <DecisionPanelFrame
              ref={panel}
              aria-label="下一步"
              mine
              read={
                <DecisionRead
                  decision={q}
                  projectId={projectId}
                  siblings={sameCard}
                  head={
                    <DecisionPanelHead>
                      {DECISION_PANEL_COPY.head}
                      <IdBadge id={current.ref} />
                      {moreLink}
                    </DecisionPanelHead>
                  }
                >
                  {checkLine}
                </DecisionRead>
              }
              choose={decision.choose}
              footer={decision.footer}
            />
            {dockFor(title)(panel, decision.primary)}
          </>
        );
      // Review limits, reworks and the like keep their controls in Needs
      // You; what to judge and the options still show here (C-810).
      lines = q && (
        <DecisionBrief
          decision={q}
          projectId={projectId}
          question
          siblings={sameCard}
        >
          <DecisionOptionList
            q={q}
            tag={(key) =>
              q.recommended === key && <DetailChoiceTag>推荐</DetailChoiceTag>
            }
          />
        </DecisionBrief>
      );
      primary = { label: "处理拍板" };
      actions = openNeedsYou(primary.label);
      break;
    }
    case "human-action-other":
      mine = false;
      title = (
        <>
          {ACTION_STEP[handlerOf(current.item)]}
          <IdBadge id={current.item.ref} />
        </>
      );
      lines = actionTitle(current.item.ref) && (
        <DetailNextStepLine>{actionTitle(current.item.ref)}</DetailNextStepLine>
      );
      actions = comment;
      break;
    case "human-action": {
      const id = current.item.ref;
      title = (
        <>
          {ACTION_STEP.owner}
          <IdBadge id={id} />
        </>
      );
      lines = (
        <>
          {actionTitle(id) && (
            <DetailNextStepLine>{actionTitle(id)}</DetailNextStepLine>
          )}
          {humanAction?.body}
        </>
      );
      // C-900: completed right here (quick results, result, files); a
      // device prompt keeps its controls in Needs You.
      if (humanAction) {
        primary = humanAction.primary;
        actions = (
          <>
            {humanAction.action}
            {comment}
          </>
        );
      } else {
        primary = { label: "处理人工事项" };
        actions = (
          <>
            {openNeedsYou(primary.label)}
            {comment}
          </>
        );
      }
      break;
    }
    case "questions":
      title = <>等你回答 {current.open} 个问题</>;
      lines = card.story_progress && (
        <DetailNextStepLine>
          子卡已结束 {card.story_progress.finished}/{card.story_progress.total}
        </DetailNextStepLine>
      );
      primary = { label: "回答问题" };
      actions = (
        <>
          {reveal("questions", primary.label)}
          {markDone(false)}
        </>
      );
      break;
    case "proposal":
      title = <>等你确认拆解方案</>;
      primary = { label: "查看拆解方案" };
      actions = reveal("proposal", primary.label);
      break;
    case "mark-done":
      title = "等你标记完成";
      // A refused mark is a plain button with its reason: no main action.
      if (detail.mark_done?.allowed === true)
        primary = { label: "标记完成", disabled: busy };
      lines = humanActionLine;
      actions = (
        <>
          {markDone(true)}
          {comment}
        </>
      );
      break;
    case "children":
      mine = false;
      title = "等子卡结束";
      lines = card.story_progress && (
        <DetailNextStepLine>
          子卡已结束 {card.story_progress.finished}/{card.story_progress.total}
        </DetailNextStepLine>
      );
      actions = (
        <>
          {markDone(false)}
          {comment}
        </>
      );
      break;
    case "blocked":
      mine = false;
      title = "被阻塞";
      lines = (
        <DetailNextStepLine>
          {current.items.map((item) => (
            <span key={item.ref}>{item.label}</span>
          ))}
        </DetailNextStepLine>
      );
      actions = comment;
      break;
    case "dependency":
      mine = false;
      title = (
        <>
          等
          {current.ids.map((id) => (
            <IdTag
              key={id}
              id={id}
              label=""
              href={routeHash({ kind: "card", projectId, cardId: id })}
            />
          ))}
          完成
        </>
      );
      actions = comment;
      break;
    case "others":
      mine = false;
      title = (
        <>
          等{owners}
          {current.step}
        </>
      );
      lines = <ProgressLine detail={detail} />;
      actions = comment;
      break;
    case "idle":
      mine = false;
      title = "等待开始";
      actions = comment;
      break;
  }
  // Still reachable while a more urgent item has the panel; never emphasised.
  if (markDoneLater && current.kind !== "questions")
    actions = (
      <>
        {actions}
        {markDone(false)}
      </>
    );
  return (
    <>
      <DetailNextStep
        ref={panel}
        title={
          <>
            {title}
            {moreLink}
          </>
        }
        mine={mine}
        actions={actions}
      >
        {lines}
        {checkLine}
      </DetailNextStep>
      {dockFor(title)(panel, primary)}
    </>
  );
}

/** Who asked: the person, else how the server named the author. */
function askedBy(view: AuthorView | undefined) {
  if (!view) return undefined;
  return (
    view.member?.name ??
    view.employee?.name ??
    view.author_display ??
    (view.author === "human"
      ? "所有者"
      : isHumanAuthor(view.author ?? "")
        ? "成员"
        : view.author === "system"
          ? "系统"
          : undefined)
  );
}
/** C-920: one item behind “还有 N 件”: its number, title and who asked. */
function laterLine(step: NextStepState, detail: CardDetail): string {
  const line = (id: string, title: string | undefined, by?: AuthorView) =>
    [`${id} ${title ?? ""}`.trim(), askedBy(by) && `发起方 ${askedBy(by)}`]
      .filter(Boolean)
      .join(" · ");
  switch (step.kind) {
    case "merge":
      return line(step.q.id, step.q.question, step.q);
    case "decision":
      return line(step.ref, step.q?.question, step.q);
    case "human-action": {
      const action = detail.human_actions.find((a) => a.id === step.item.ref);
      return line(
        step.item.ref,
        action?.instructions,
        action as AuthorView | undefined,
      );
    }
    case "questions":
      return `等你回答 ${step.open} 个问题`;
    case "proposal":
      return "等你确认拆解方案";
    case "mark-done":
      return "等你标记完成";
    default:
      return "";
  }
}

/** C-701: the panel's emphasis action, which the dock repeats. */
export type DockAction = {
  readonly label: string;
  readonly disabled?: boolean;
};
/** C-697: renders the dock for a panel that has its own buttons. */
export type DockFor = (
  panel: RefObject<HTMLElement | null>,
  primary: DockAction | undefined,
) => ReactNode;

/**
 * C-701: once the panel has scrolled away, a bar in the dock slot repeats
 * the panel's emphasis action; nothing without one.
 */
function NextStepDock({
  panel,
  dock,
  primary,
  title,
}: {
  readonly panel: RefObject<HTMLElement | null>;
  readonly dock: HTMLElement | null | undefined;
  readonly primary: DockAction | undefined;
  readonly title: ReactNode;
}) {
  const docked = usePanelScrolledAway(panel);
  if (!docked || !primary || !dock) return null;
  return (
    <CardFormOutlet container={dock}>
      <CardActionDock title={title}>
        <Button
          size="regular"
          variant="emphasis"
          disabled={primary.disabled}
          // The panel's first action is the main one; the dock runs it, so
          // its forms, focus and feedback stay where they were. The panel
          // comes back into view first for its feedback (恢复卡片); actions
          // that lead elsewhere scroll there after.
          onClick={() => {
            const element = panel.current;
            element?.scrollIntoView?.({ block: "nearest" });
            element
              ?.querySelector<HTMLElement>(
                "[data-next-actions] [data-ui='button']",
              )
              ?.click();
          }}
        >
          {primary.label}
        </Button>
      </CardActionDock>
    </CardFormOutlet>
  );
}

/**
 * C-701: true once the panel has scrolled out above its scroller (the drawer
 * body or the viewport); false while it is in view or below.
 */
function usePanelScrolledAway(panel: RefObject<HTMLElement | null>) {
  const [away, setAway] = useState(false);
  useEffect(() => {
    const element = panel.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        const top = entry.rootBounds?.top ?? 0;
        setAway(
          !entry.isIntersecting && entry.boundingClientRect.bottom <= top,
        );
      },
      { root: element.closest<HTMLElement>(".drawer-body") },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [panel]);
  return away;
}

/** Work items in progress and how many are done (as in the overview). */
function ProgressLine({ detail }: { readonly detail: CardDetail }) {
  const { overview, work_items } = detail;
  const active = work_items.filter((w) => w.status === "in_progress");
  const total = overview?.work_count ?? work_items.length;
  const completed =
    overview?.completed_work_count ??
    work_items.filter((w) => ["accepted", "passed"].includes(w.status)).length;
  if (!active.length && !total) return null;
  return (
    <DetailNextStepLine>
      {active.map((w) => (
        <IdTag key={w.id} id={w.id} label={w.title} />
      ))}
      {total > 0 && (
        <span>
          工作项 {completed}/{total}
        </span>
      )}
    </DetailNextStepLine>
  );
}
