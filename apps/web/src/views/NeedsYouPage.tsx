import {
  DECISION_OTHER_OPTION,
  decisionOptionOf,
  decisionOtherOption,
  humanDecisionOptions,
  reviewImpactLabel,
} from "@cardigan/domain";
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type AdminOnlyFields,
  type CardiganClient,
  type DecisionView,
  describeDecisionWriteError,
  describeError,
  describeWriteError,
  type IncidentHandling,
  type NeedsAction,
  type NeedsCardToClose,
  type NeedsDecision,
  type NeedsPage,
  type NeedsStoryProposal,
  type NoticeView,
} from "../api.js";
import { ActionQuickResults } from "../components/ActionQuickResults.js";
import { DecisionAffectedCards } from "../components/DecisionAffectedCards.js";
import { DecisionAttachments } from "../components/DecisionAttachments.js";
import {
  DecisionBrief,
  DecisionOptionList,
  DecisionStaleTag,
  sameCardPendingLabel,
} from "../components/DecisionBrief.js";
import {
  DECISION_PANEL_COPY,
  DecisionOptionRows,
  DecisionRead,
  recommendedKey,
} from "../components/DecisionPanel.js";
import { DecisionRouting } from "../components/DecisionRouting.js";
import {
  DecisionSuggestion,
  SuggestionProgressEntries,
  usePrefilledReason,
} from "../components/DecisionSuggestion.js";
import { EmployeeIdentity } from "../components/EmployeeIdentity.js";
import {
  EmptyState,
  IdTag,
  PageTitle,
  StatusTag,
  Time,
} from "../components/Foundation.js";
import { IdentityRow } from "../components/IdentityRow.js";
import { DetailChoiceTag } from "../components/layout/CardDetailLayout.js";
import { DecisionBriefDetails } from "../components/layout/DecisionBriefLayout.js";
import {
  DecisionPanelCheck,
  DecisionPanelChoose,
  DecisionPanelField,
  DecisionPanelFooter,
  DecisionPanelFrame,
} from "../components/layout/DecisionPanelLayout.js";
import {
  NeedsChoice,
  NeedsChoices,
  NeedsFormActions,
  NeedsFormFeedback,
  NeedsList,
  NeedsListFooter,
  NeedsNotice,
  NeedsOpenAction,
  NeedsRow,
  NeedsRowReadOnly,
} from "../components/layout/NeedsRowLayout.js";
import { Menu, type MenuItem } from "../components/Menu.js";
import { MergeBlockingControl } from "../components/MergeBlockingControl.js";
import { MergeStatusLine } from "../components/MergeStatusLine.js";
import {
  type NeedsCountsResource,
  NeedsYouTabs,
} from "../components/NeedsYouTabs.js";
import {
  CardLink,
  CopyCommand,
  cliCommand,
  Feedback,
  Markdown,
  quote,
  TakeoverWarning,
} from "../components/Operations.js";
import { PlainSummary } from "../components/PlainSummary.js";
import { PmMergeTakeover } from "../components/PmMergeTakeover.js";
import { PriorityBadge } from "../components/Priority.js";
import { RequestFeedback } from "../components/RequestFeedback.js";
import {
  type ResolutionFiles,
  useResolutionFiles,
} from "../components/ResolutionFiles.js";
import { SourceMergeSuggestion } from "../components/SourceMergeSuggestion.js";
import {
  type StoryRefusal,
  storyRefusal,
} from "../components/StoryProposal.js";
import { Tooltip } from "../components/Tooltip.js";
import { Button } from "../components/ui/button.js";
import * as Dialog from "../components/ui/dialog.js";
import { NoteIcon } from "../components/ui/icons.js";
import { MoreButton } from "../components/ui/more-button.js";
import { SelectControl } from "../components/ui/select-control.js";
import { Skeleton } from "../components/ui/skeleton.js";
import { Textarea } from "../components/ui/textarea.js";
import { readOnlyReason, useProjectRole } from "../current-member.js";
import { decisionTitle, delegableCategories } from "../decision-labels.js";
import type { MemoryClient } from "../memory-api.js";
import { PLAIN_SUMMARY_COPY } from "../plain-summary-copy.js";
import { PRE_MERGE_COPY } from "../pre-merge-copy.js";
import { routeHash } from "../route.js";
import { statusLabel } from "../status.js";
import { SUGGESTION_COPY } from "../suggestion-copy.js";
import { useResource } from "../useResource.js";
import { type MergeDialogMode, MergeDialogs } from "./MergeDialogs.js";
import { MergeEvidence } from "./MergeEvidence.js";
import { useMergeQuoteDraft } from "./merge-quote-draft.js";
import { DistillationRow } from "./NeedsDistillation.js";
import { useAction } from "./useAction.js";

/** C-768: optional verifiers still open on a merge confirmation. */
const OPTIONAL_VERIFIERS_LABEL = "可选验证项（确认合并即视为豁免）";
const waitLabel = (ms: number | null, elapsed = 0) => {
  const age = (ms ?? 0) + elapsed;
  return ms === null
    ? "等待时长未知"
    : age < 60000
      ? "刚刚发起"
      : age < 3600000
        ? `已等待 ${Math.floor(age / 60000)} 分钟`
        : `已等待 ${Math.floor(age / 3600000)} 小时`;
};
const isMergeConfirmation = (q: NeedsDecision) =>
  q.trigger === "merge_confirmation";
const isPausedReview = (q: NeedsDecision) =>
  q.trigger === "review_limit" && q.status === "provisional";
type Props = {
  client: CardiganClient;
  projectId: string;
  revision?: number;
  /** C-959: memory writes of 改了再确认; the project's HTTP API by default. */
  memory?: MemoryClient;
};
function cardTitle(q: NeedsDecision, id = q.card_id) {
  return q.related_cards.find((card) => card.id === id)?.title;
}
/** C-459: the card reference that leads every Needs You row. */
function RowCard({
  projectId,
  id,
  label,
}: {
  readonly projectId: string;
  readonly id: string | null;
  readonly label?: string | undefined;
}) {
  return <CardLink projectId={projectId} id={id} label={label ?? ""} />;
}
function autoMergeHint(q: NeedsDecision, elapsed: number) {
  if (!q.auto_merge || isMergeConfirmation(q)) return null;
  return (
    <span className="hint">
      将于{" "}
      {new Date(q.auto_merge.due_at).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })}{" "}
      自动合并（偏好设置：{q.auto_merge.minutes} 分钟）
      {q.auto_merge.remaining_ms !== undefined
        ? ` · 剩余 ${Math.max(0, Math.ceil((q.auto_merge.remaining_ms - elapsed) / 60_000))} 分钟`
        : q.waited_ms !== null &&
          ` · 剩余 ${Math.max(0, Math.ceil((q.auto_merge.minutes * 60_000 - q.waited_ms - elapsed) / 60_000))} 分钟`}
    </span>
  );
}
function DecisionStatus({ q }: { readonly q: NeedsDecision }) {
  return (
    <>
      {q.blocking && !q.followup_notice && !isMergeConfirmation(q) && (
        <StatusTag status="blocked" />
      )}
      {isPausedReview(q) && (
        <StatusTag status="suspended" label="已暂停（临时决定）" />
      )}
      {/* C-917: other questions of this card wait on you too. */}
      {!!q.same_card_pending?.length && (
        <StatusTag
          status="open"
          label={sameCardPendingLabel(q.same_card_pending.length)}
        />
      )}
      {q.possibly_stale && <DecisionStaleTag />}
    </>
  );
}
/** Secondary facts of a decision row, first inside its folded details. */
function DecisionDetailsMeta({
  q,
  projectId,
  elapsed,
}: {
  readonly q: NeedsDecision;
  readonly projectId: string;
  readonly elapsed: number;
}) {
  return (
    <>
      <IdentityRow className="needs-meta">
        <EmployeeIdentity {...q} showTitle={false} />
        {q.handed_over_from_pm && (
          <span className="hint" title={q.handed_over_from_pm.reason}>
            由 PM 转交
          </span>
        )}
        {autoMergeHint(q, elapsed)}
      </IdentityRow>
      <DecisionAffectedCards decision={q} projectId={projectId} />
    </>
  );
}
function Decision({
  q,
  client,
  projectId,
  done,
  elapsed,
}: Props & { q: NeedsDecision; done: () => void; elapsed: number }) {
  const [option, setOption] = useState(""),
    [quote, setQuote] = useState(""),
    [noteOpen, setNoteOpen] = useState(false);
  const action = useAction(done, describeDecisionWriteError);
  const files = useResolutionFiles({
    client,
    projectId,
    cardId: q.card_id,
    target: { kind: "decision", id: q.id },
    disabled: action.busy,
  });
  const [delegateFuture, setDelegateFuture] = useState(false);
  const independentLimit =
    q.trigger === "review_limit" ? q.independent_review_limit : undefined;
  const canDelegate =
    q.trigger !== "merge_confirmation" &&
    q.trigger !== "accepted_delivery_rework" &&
    !q.human_required_reason &&
    !independentLimit &&
    delegableCategories.includes(q.category);
  const paused = isPausedReview(q);
  const raised = paused
    ? q.options.filter((o) => o.key !== "pause")
    : q.options;
  const options = humanDecisionOptions(raised);
  const otherChosen = option === DECISION_OTHER_OPTION;
  const resumeOnly =
    paused && raised.length === 1 && raised[0]?.key === "raise_limit";
  const selected = resumeOnly && !otherChosen ? "raise_limit" : option;
  const grantCategory = canDelegate && delegateFuture && !otherChosen;
  const scopeRequired =
    q.trigger === "review_limit" &&
    ["split_card", "narrow_scope"].includes(selected);
  const noteRequired = scopeRequired || otherChosen;
  const rowHead = {
    ids: (
      <>
        <RowCard projectId={projectId} id={q.card_id} label={cardTitle(q)} />
        <IdTag id={q.id} label="拍板" />
      </>
    ),
    title: q.question,
    time: waitLabel(q.waited_ms, elapsed),
    status: <DecisionStatus q={q} />,
  };
  if (q.followup_notice)
    return (
      <NeedsRow {...rowHead} label={`拍板落实 ${q.id}`} muted>
        <DecisionDetailsMeta q={q} projectId={projectId} elapsed={elapsed} />
        <p>{q.followup_notice}</p>
        <p>
          已选方案：
          {decisionOptionOf(q, q.resolution?.option)?.description ??
            q.resolution?.option}
        </p>
        <p>影响：{decisionOptionOf(q, q.resolution?.option)?.impact}</p>
        <p>请安排落实，并在卡片时间线引用 {q.id} 记录执行结果。</p>
      </NeedsRow>
    );
  const recommendedTag = (item: Pick<NeedsDecision, "recommended">) =>
    function tag(key: string) {
      return (
        item.recommended === key && <DetailChoiceTag>推荐</DetailChoiceTag>
      );
    };
  const meta = (
    <DecisionDetailsMeta q={q} projectId={projectId} elapsed={elapsed} />
  );
  // C-1069: the words show once 补充意见 is open or when they are required;
  // only shown words go with the answer.
  const wordsShown = noteOpen || noteRequired;
  const words = wordsShown ? quote : "";
  const formId = `needs-decision-${q.id}`;
  const comments: MenuItem[] = (
    ["request_information", "explain"] as const
  ).map((kind) => ({
    id: kind,
    label: kind === "request_information" ? "要求补充信息" : "请 PM 解释",
    disabled: action.busy || !q.card_id,
    onSelect: () =>
      void action.run([projectId, q.id, "comments", kind, words], (key) =>
        client.decisionComment(projectId, q.id, kind, words, key),
      ),
  }));
  const chooser = (
    <DecisionPanelChoose
      id={formId}
      aria-label={`拍板 ${q.id}`}
      title={DECISION_PANEL_COPY.options}
      count={raised.filter((o) => o.key !== DECISION_OTHER_OPTION).length}
      onSubmit={(e) => {
        e.preventDefault();
        if (selected === "" || (noteRequired && !quote.trim())) return;
        if (files.uploading) return;
        void action.run(
          [
            projectId,
            q.id,
            "resolve",
            selected,
            words,
            grantCategory,
            files.key,
          ],
          async (key) => {
            // C-900: files were uploaded to this decision when chosen.
            const attachments = await files.ensure();
            await (attachments.length
              ? client.recordDecision(
                  projectId,
                  q.id,
                  selected,
                  words,
                  key,
                  grantCategory,
                  undefined,
                  undefined,
                  undefined,
                  attachments,
                )
              : grantCategory
                ? client.recordDecision(
                    projectId,
                    q.id,
                    selected,
                    words,
                    key,
                    true,
                  )
                : client.recordDecision(projectId, q.id, selected, words, key));
            files.reset();
          },
        );
      }}
    >
      <DecisionOptionRows
        q={q}
        options={options}
        name={`decision-${q.id}`}
        selected={selected}
        onSelect={setOption}
        recommended={recommendedKey(q)}
        legend={
          q.grouped_decisions
            ? `回答 ${q.id}：${DECISION_PANEL_COPY.legend}`
            : DECISION_PANEL_COPY.legend
        }
        describe={(o) =>
          q.trigger === "review_limit" && o.key === "raise_limit"
            ? "增加一轮审核额度；审核上限加 1；没有其他阻塞且额度可用时自动恢复审核。"
            : undefined
        }
        focus
      />
      {!paused && (
        <SuggestedDecision
          q={q}
          client={client}
          projectId={projectId}
          done={done}
          quote={words}
          files={files}
          action={action}
        />
      )}
      {canDelegate && !otherChosen && (
        <DecisionPanelCheck>
          <input
            type="checkbox"
            checked={delegateFuture}
            disabled={action.busy}
            onChange={(e) => setDelegateFuture(e.target.checked)}
          />
          此类问题以后由 PM 代拍
        </DecisionPanelCheck>
      )}
      {independentLimit && (
        <p className="hint">
          本次加轮由你确认，不会开启常驻授权。请在设置的“授权”中
          <a
            href={routeHash({
              kind: "settings",
              projectId,
              filters: { tab: "authorization" },
            })}
          >
            管理独立复核加轮授权
          </a>
          ，每项累计最多代批 {independentLimit.max_delegated_raises} 次。
          没有新版本或触发强制交人条件时仍须你确认；重新开启也不接回已交人的事项。
        </p>
      )}
      {wordsShown && (
        <DecisionPanelField
          label={
            scopeRequired
              ? "本轮移出的范围（必填）"
              : otherChosen
                ? DECISION_PANEL_COPY.otherLabel
                : DECISION_PANEL_COPY.noteLabel
          }
          htmlFor={`${formId}-words`}
        >
          <Textarea
            id={`${formId}-words`}
            required={noteRequired}
            aria-label={`${q.id} 原话或补充说明`}
            value={quote}
            placeholder={files.placeholder}
            onChange={(e) => setQuote(e.target.value)}
            onFiles={files.onFiles}
          />
        </DecisionPanelField>
      )}
      {wordsShown && files.node}
    </DecisionPanelChoose>
  );
  const footer = (
    <DecisionPanelFooter
      feedback={
        // C-900: a refusal stays in this row, with the words and files.
        <RequestFeedback
          interactive
          pending={action.busy}
          pendingMessage="提交中…"
          error={action.error}
          message={action.message}
        />
      }
      start={
        <>
          {!noteRequired && (
            <Button
              variant="ghost"
              aria-expanded={noteOpen}
              data-decision-note=""
              onClick={() => setNoteOpen((open) => !open)}
            >
              <NoteIcon aria-hidden="true" />
              {DECISION_PANEL_COPY.note}
            </Button>
          )}
          {!paused && (
            <Menu
              label={DECISION_PANEL_COPY.more}
              trigger={<MoreButton label={DECISION_PANEL_COPY.more} />}
              items={comments}
            />
          )}
        </>
      }
      end={
        <Button
          type="submit"
          form={formId}
          size="regular"
          variant="emphasis"
          disabled={action.busy || files.uploading || selected === ""}
        >
          {q.grouped_decisions
            ? resumeOnly && !otherChosen
              ? `为 ${q.id} 增加一轮审核额度`
              : `按所选回答 ${q.id}`
            : resumeOnly && !otherChosen
              ? "增加一轮审核额度"
              : DECISION_PANEL_COPY.submit}
        </Button>
      }
    />
  );
  return (
    <NeedsRow
      {...rowHead}
      label={`拍板 ${q.id}`}
      urgent={q.blocking}
      summary={q.plain_summary?.changed}
      action={<NeedsOpenAction name={`处理 ${q.id}`} />}
      bodyClassName="needs-decision"
    >
      <DecisionPanelFrame
        aria-label={`拍板内容 ${q.id}`}
        read={
          q.grouped_decisions ? (
            <>
              <section
                className="needs-decision-group"
                aria-label="同类待处理事项"
              >
                <p>本次只回答 {q.id}，其余事项仍待处理。</p>
                {q.grouped_decisions.map((item) => (
                  <details className="needs-context" key={item.id}>
                    <summary className="needs-decision-group-summary">
                      {item.id} · {item.question}
                      {" · "}
                      {item.blocking ? "阻塞工作" : "不阻塞工作"}
                    </summary>
                    <DecisionBrief
                      decision={item}
                      projectId={projectId}
                      details={
                        <>
                          <EmployeeIdentity {...item} showTitle={false} />
                          <StatusTag status={item.status} />
                          {item.approval_target && (
                            <p>审批版本：{item.approval_target}</p>
                          )}
                        </>
                      }
                    >
                      <DecisionOptionList q={item} tag={recommendedTag(item)} />
                    </DecisionBrief>
                  </details>
                ))}
              </section>
              <p className="needs-answer-target">
                当前回答 {q.id} ·{" "}
                {q.grouped_decisions.find((item) => item.id === q.id)?.question}
              </p>
              <DecisionBriefDetails summary={PLAIN_SUMMARY_COPY.details}>
                {meta}
              </DecisionBriefDetails>
            </>
          ) : (
            <DecisionRead
              decision={q}
              projectId={projectId}
              question={false}
              siblings={q.same_card_pending}
              details={meta}
            />
          )
        }
        choose={chooser}
        footer={footer}
      />
      {!q.card_id && <p className="hint">项目级事项请在 PM 对话中补充说明。</p>}
      {q.trigger === "worktree_cleanup" && q.assignment_id && (
        <CopyCommand
          label="查看 Diff"
          command={cliCommand(projectId, "worktree diff", q.assignment_id)}
        />
      )}
    </NeedsRow>
  );
}
/**
 * C-192: one-click handling of a (non-merge) decision's suggestion. Needs You
 * and card details share it; a suggested return keeps its editable reason.
 */
export function SuggestedDecision({
  q,
  client,
  projectId,
  done,
  quote = "",
  files,
  action: shared,
}: Props & {
  q: Pick<DecisionView, "id" | "suggestion" | "options">;
  done: () => void;
  /** Supplementary words the human typed elsewhere on the same card. */
  quote?: string;
  /** C-900: files chosen in the same form, given with the suggestion. */
  files?: ResolutionFiles;
  /** Share the surrounding form's busy and feedback state. */
  action?: ReturnType<typeof useAction>;
}) {
  const own = useAction(done, describeDecisionWriteError);
  const action = shared ?? own;
  const [reason, setReason] = usePrefilledReason(q.suggestion);
  const suggestion = q.suggestion;
  if (!suggestion) return null;
  return (
    <>
      <DecisionSuggestion
        id={q.id}
        suggestion={suggestion}
        label={
          q.options.find((o) => o.key === suggestion.option)?.description ??
          suggestion.option
        }
        busy={action.busy || !!files?.uploading}
        reason={reason}
        onReason={setReason}
        onApply={() => {
          if (files?.uploading) return;
          const said = suggestion.option === "request_changes" ? reason : quote;
          void action.run(
            [
              projectId,
              q.id,
              "suggestion",
              suggestion.option,
              said,
              suggestion.progress?.token,
              suggestion.version,
              ...(files?.key.length ? [files.key] : []),
            ],
            async (key) => {
              const attachments = (await files?.ensure()) ?? [];
              await (attachments.length
                ? client.applySuggestion(
                    projectId,
                    q.id,
                    suggestion.option,
                    said,
                    key,
                    suggestion.progress?.token,
                    suggestion.version,
                    attachments,
                  )
                : client.applySuggestion(
                    projectId,
                    q.id,
                    suggestion.option,
                    said,
                    key,
                    suggestion.progress?.token,
                    suggestion.version,
                  ));
              files?.reset();
            },
          );
        }}
      />
      {!shared && (
        <RequestFeedback
          interactive
          pending={action.busy}
          pendingMessage="提交中…"
          error={action.error}
          message={action.message}
        />
      )}
    </>
  );
}
/**
 * C-1037: a merge confirmation in Needs You keeps one main button (确认合并,
 * 按建议 when the suggestion is fresh, 接手处理 before a PM takeover, 退回修改
 * once confirmed) and a ⋯ menu with every other action. Actions that need
 * words (暂不合并, 退回修改, 其他, 仍要合并, a suggestion with news) open the
 * fixed-footer dialogs card details use. Check lists, must-fix items, gaps and
 * the evidence fold under “合并详情”. Writes are unchanged.
 */
export function MergeConfirmation({
  q,
  client,
  projectId,
  done,
  elapsed,
  confirmPmTakeover = false,
}: Props & {
  q: NeedsDecision;
  done: () => void;
  elapsed: number;
  confirmPmTakeover?: boolean;
}) {
  const confirmed = q.status === "resolved";
  const [quote, setQuote] = useMergeQuoteDraft(projectId, q.id, confirmed);
  // A kept draft shows on return; afterwards the fold is the person's.
  const [quoteOpen] = useState(() => !!quote);
  const [dialog, setDialog] = useState<{
    mode: MergeDialogMode;
    /** Suggested writes are for one suggestion version and its news. */
    suggestion?: string;
  }>();
  const opener = useRef<HTMLElement | null>(null);
  const menuOpensDialog = useRef(false);
  const more = useRef<HTMLButtonElement>(null);
  // C-192: once confirmed, only a return is still possible (failed check).
  const suggestion =
    confirmed && q.suggestion?.option !== "request_changes"
      ? undefined
      : q.suggestion;
  const fresh = suggestion && !suggestion.stale ? suggestion : undefined;
  const [reason, setReason] = usePrefilledReason(suggestion);
  const action = useAction(done);
  const merge = q.merge_confirmation;
  const check = merge?.merge_check;
  const controls = useRef<HTMLFormElement>(null);
  const [acceptedTakeover, setAcceptedTakeover] = useState<string>();
  const takeoverKey = JSON.stringify([
    projectId,
    q.id,
    merge?.completion?.id,
    merge?.completion?.subject.value,
  ]);
  const pmTakeover =
    confirmPmTakeover &&
    (q.decider === "role:pm" || q.decider === "system") &&
    !confirmed;
  const needsTakeover = pmTakeover && acceptedTakeover !== takeoverKey;
  const preChecks = merge?.pre_merge_checks ?? [];
  const openPreChecks = preChecks.filter((c) => c.status !== "passed");
  const blockers = merge?.blockers ?? ["检查状态尚未读取，请刷新"];
  const optionalPending = merge?.optional_pending ?? [];
  const mergeBlocked = blockers.length > 0;
  const cardId = q.card_id ?? q.related_cards[0]?.id ?? null;
  const failed =
    !!merge?.merge_gate_enabled &&
    !merge.merge_noop &&
    !!check &&
    ["failed", "timed_out"].includes(check.status);
  const interrupted =
    !!merge?.merge_gate_enabled &&
    !merge.merge_noop &&
    !!check &&
    ["interrupted", "executor_unreachable"].includes(check.status);
  const suggestionKey = JSON.stringify([
    suggestion?.version,
    suggestion?.progress?.token,
  ]);
  // A dialog closes once what it would write no longer applies.
  const dialogMode =
    dialog &&
    !needsTakeover &&
    // C-192: once confirmed, only a return (own or suggested) still applies.
    (dialog.mode === "return" ||
      dialog.mode === "suggested-return" ||
      !confirmed) &&
    (dialog.suggestion === undefined ||
      (dialog.suggestion === suggestionKey && !!fresh))
      ? dialog.mode
      : undefined;
  const openDialog = (mode: MergeDialogMode, from: HTMLElement | null) => {
    opener.current = from;
    setDialog({
      mode,
      ...(mode.startsWith("suggested-") ? { suggestion: suggestionKey } : {}),
    });
  };
  const fromMenu = (mode: MergeDialogMode) => () => {
    menuOpensDialog.current = true;
    openDialog(mode, more.current);
  };
  const decide = (viaSuggestion = false) =>
    action.run(
      [
        projectId,
        q.id,
        "resolve",
        "merge",
        quote,
        viaSuggestion,
        viaSuggestion ? suggestion?.progress?.token : undefined,
        viaSuggestion ? suggestion?.version : undefined,
      ],
      async (key) => {
        await (viaSuggestion
          ? client.applySuggestion(
              projectId,
              q.id,
              "merge",
              quote,
              key,
              suggestion?.progress?.token,
              suggestion?.version,
            )
          : client.recordDecision(projectId, q.id, "merge", quote, key));
        setQuote("");
      },
    );
  const recheck =
    failed && cardId && check
      ? () =>
          void action.run(
            [
              projectId,
              cardId,
              "recheck",
              check.completion_id,
              check.attempt_id,
            ],
            (key) =>
              client.recheckMerge(projectId, cardId, check.completion_id, key),
          )
      : undefined;
  const follow = (button: HTMLElement) => {
    if (!fresh) return;
    if (fresh.option === "request_changes")
      openDialog("suggested-return", button);
    else if (mergeBlocked) return;
    else if (fresh.progress) openDialog("suggested-merge", button);
    else void decide(true);
  };
  const suggestionLabel =
    suggestion &&
    (SUGGESTION_COPY.mergeOptions[suggestion.option] ?? suggestion.option);
  const mergeLabel =
    check?.level === "card" ? "确认合并（批次检查通过后生效）" : "确认合并";
  const reasonId = `merge-blocked-${q.id}`;
  const menu: MenuItem[] = [
    ...(fresh && !confirmed
      ? [
          {
            id: "merge",
            label: mergeLabel,
            disabled: mergeBlocked,
            onSelect: () => void decide(),
          },
        ]
      : []),
    ...(recheck
      ? [{ id: "recheck", label: "重新检查", onSelect: recheck }]
      : []),
    ...(confirmed
      ? []
      : [{ id: "hold", label: "暂不合并…", onSelect: fromMenu("hold") }]),
    // Confirmed without a suggestion, 退回修改 is the main button.
    ...(confirmed && !fresh
      ? []
      : [{ id: "return", label: "退回修改…", onSelect: fromMenu("return") }]),
    ...(confirmed
      ? []
      : [
          {
            id: "other",
            label: `${decisionOtherOption.description}…`,
            onSelect: fromMenu("other"),
          },
          ...(mergeBlocked
            ? [
                { id: "override-separator", kind: "separator" as const },
                {
                  id: "override",
                  label: "仍要合并…",
                  onSelect: fromMenu("override"),
                },
              ]
            : []),
        ]),
  ];
  const main = needsTakeover ? null : fresh ? (
    <Button
      size="regular"
      variant="emphasis"
      disabled={action.busy || (fresh.option === "merge" && mergeBlocked)}
      aria-describedby={
        fresh.option === "merge" && mergeBlocked ? reasonId : undefined
      }
      onClick={(event) => follow(event.currentTarget)}
    >
      按建议：{suggestionLabel}
    </Button>
  ) : confirmed ? (
    <Button
      size="regular"
      variant="emphasis"
      disabled={action.busy}
      onClick={(event) => openDialog("return", event.currentTarget)}
    >
      退回修改
    </Button>
  ) : (
    <Button
      type="submit"
      size="regular"
      variant="emphasis"
      disabled={action.busy || mergeBlocked}
      aria-describedby={mergeBlocked ? reasonId : undefined}
    >
      {mergeLabel}
    </Button>
  );
  const mustFix =
    merge?.reviews.flatMap((review) =>
      review.issues
        .filter(
          (issue) =>
            issue.must_fix &&
            !(
              review.verdict === "conditional" &&
              review.followup_card_id &&
              issue.impact === "ux_only"
            ),
        )
        .map((issue) => ({ review, issue })),
    ) ?? [];
  const content = (
    <>
      {q.plain_summary ? (
        <PlainSummary id={q.id} summary={q.plain_summary} />
      ) : (
        <p className="hint">尚未提供改动概述 / 风险尚未说明</p>
      )}
      <MergeStatusLine q={q} elapsed={elapsed} />
      <DecisionRouting decision={q} />
      {q.status === "snoozed" && q.snooze && (
        <p role="status" aria-label="已暂缓">
          暂缓原因：{q.snooze.reason}
        </p>
      )}
      {suggestion && (
        <section
          className="decision-suggestion-line"
          aria-label={`${q.id} ${SUGGESTION_COPY.region}`}
        >
          <span>
            {SUGGESTION_COPY.line(suggestionLabel ?? "", suggestion.rationale)}
          </span>{" "}
          {suggestion.stale && (
            <Tooltip content={SUGGESTION_COPY.staleHint}>
              <span>
                <StatusTag status="superseded" label={SUGGESTION_COPY.stale} />
              </span>
            </Tooltip>
          )}
          {fresh?.progress && (
            <details>
              <summary>
                {SUGGESTION_COPY.progress(fresh.progress.count)}
              </summary>
              <SuggestionProgressEntries progress={fresh.progress} />
            </details>
          )}
        </section>
      )}
      {!confirmed && openPreChecks.length > 0 && (
        <p role="status" aria-label={PRE_MERGE_COPY.region}>
          {PRE_MERGE_COPY.waitingTitle(openPreChecks.map((c) => c.label))}
        </p>
      )}
      {!confirmed && optionalPending.length > 0 && (
        <p>
          {OPTIONAL_VERIFIERS_LABEL}：
          {optionalPending
            .map((item) => `${item.title}（${item.id}）`)
            .join("、")}
        </p>
      )}
      {pmTakeover && (
        <div data-needs-focus={needsTakeover ? "" : undefined}>
          <PmMergeTakeover
            key={takeoverKey}
            title={
              q.related_cards.find((card) => card.id === cardId)?.title ??
              decisionTitle(q)
            }
            waitingForCheck={
              !!merge?.merge_gate_enabled &&
              !merge.merge_noop &&
              (!check || ["queued", "running"].includes(check.status))
            }
            accepted={!needsTakeover}
            onAccept={() => setAcceptedTakeover(takeoverKey)}
            controls={controls}
            regular
            system={q.decider === "system"}
          />
        </div>
      )}
      <form
        ref={controls}
        tabIndex={-1}
        aria-label="合并处理操作"
        hidden={needsTakeover}
        id={`merge-${q.id}`}
        onSubmit={(e) => {
          e.preventDefault();
          if (needsTakeover || confirmed || mergeBlocked) return;
          void decide();
        }}
      >
        <div data-needs-focus="">
          <NeedsFormActions>
            {main}
            {menu.length > 0 && (
              <Menu
                label="更多合并操作"
                onCloseAutoFocus={(event) => {
                  // The dialog being opened takes focus; it returns it to ⋯.
                  if (menuOpensDialog.current) {
                    event.preventDefault();
                    menuOpensDialog.current = false;
                  }
                }}
                trigger={
                  <MoreButton
                    ref={more}
                    label="更多合并操作"
                    size="regular"
                    variant="default"
                    disabled={action.busy}
                  />
                }
                items={menu}
              />
            )}
          </NeedsFormActions>
        </div>
        {!confirmed &&
          (mergeBlocked ? (
            <p
              id={reasonId}
              className="hint"
              role="status"
              aria-label="合并前置条件"
            >
              还不能合并：{blockers.join("；")}
            </p>
          ) : (
            // Announced, not shown twice: the status line already says so.
            <div
              role="status"
              aria-label="合并前置条件"
              className="visually-hidden"
            >
              检查都已通过
            </div>
          ))}
        <NeedsFormFeedback>
          <RequestFeedback
            interactive
            pending={action.busy}
            pendingMessage="提交中…"
            error={action.error}
            message={action.message}
          />
        </NeedsFormFeedback>
        {confirmed ? (
          <p className="hint">{q.why}</p>
        ) : (
          <details className="merge-quote" open={quoteOpen || undefined}>
            <summary>补充说明</summary>
            <label>
              补充说明（可选，会作为你的原话记录）
              <Textarea
                aria-label={`${q.id} 原话或补充说明`}
                value={quote}
                onChange={(e) => setQuote(e.target.value)}
              />
            </label>
          </details>
        )}
      </form>
      <SourceMergeSuggestion
        client={client}
        projectId={projectId}
        decision={q}
        done={done}
      />
      <details className="needs-merge-section">
        <summary>合并详情</summary>
        <DecisionDetailsMeta q={q} projectId={projectId} elapsed={elapsed} />
        {mustFix.map(({ review, issue }) => (
          <p className="error" key={`${review.id}/${issue.description}`}>
            必须修复：{issue.description}
            {issue.impact && ` · ${reviewImpactLabel[issue.impact]}`}
          </p>
        ))}
        {merge?.known_gaps
          ?.filter((gap) => gap.precondition)
          .map((gap) => (
            <p
              className="merge-exception"
              key={`${gap.description}/${gap.precondition}`}
            >
              {gap.description} · 前置条件：{gap.precondition}
            </p>
          ))}
        {check?.summary && (failed || interrupted) && (
          <p className="merge-check-summary">{check.summary}</p>
        )}
        {merge?.merge_gate_invalid && (
          <p className="error">合并闸门配置无效，请查看 server 启动日志</p>
        )}
        {merge?.merge_noop && (
          <p className="hint">
            主机已验证交付均在基线中，无需合并检查；请确认是否完成此次合并。
          </p>
        )}
        {failed && (
          <p className="hint" role="note">
            合并检查：未通过。检查不会自己变成通过，请退回修改；确认是偶发失败的，可以重新检查。
          </p>
        )}
        {interrupted && (
          <p className="hint" role="note">
            合并检查：已中断。主机恢复后会自动重新排队；也可以先退回修改或暂不合并。
          </p>
        )}
        {q.decider === "role:pm" &&
          !!merge?.decision_evidence_required?.length && (
            <p className="hint">
              你已批准相关范围或权限改动。PM
              确认合并前仍须逐项核对当前交付与拍板一致；超出批准的内容会交给你。
            </p>
          )}
        <DecisionAttachments attachments={q.attachments} />
        <MergeEvidence q={q} projectId={projectId} cardId={cardId} />
      </details>
      <MergeDialogs
        mode={dialogMode}
        q={q}
        client={client}
        projectId={projectId}
        quote={quote}
        reason={reason}
        onReason={setReason}
        suggestion={suggestion}
        blockers={blockers}
        done={done}
        close={() => setDialog(undefined)}
        restoreFocus={() => {
          const target = opener.current;
          (target?.isConnected ? target : more.current)?.focus();
        }}
        onMerged={() => setQuote("")}
      />
    </>
  );
  const title = (
    <>
      <PriorityBadge value={q.card_priority ?? 0} />
      {decisionTitle(q)}
    </>
  );
  return (
    <NeedsRow
      label={`合并确认 ${q.id}`}
      ids={
        <>
          <RowCard
            projectId={projectId}
            id={cardId}
            label={cardTitle(q, cardId)}
          />
          <IdTag id={q.id} label="合并确认" />
        </>
      }
      title={title}
      summary={q.plain_summary?.changed}
      time={waitLabel(q.waited_ms, elapsed)}
      status={
        confirmed ? (
          <StatusTag status="resolved" label="已确认" />
        ) : q.status === "snoozed" ? (
          <StatusTag status="snoozed" />
        ) : mergeBlocked ? (
          <StatusTag status="open" label="未就绪" />
        ) : (
          <StatusTag status="passed" label="可合并" />
        )
      }
      action={
        pmTakeover ? (
          <NeedsOpenAction name={`查看 ${q.id}`} secondary>
            查看
          </NeedsOpenAction>
        ) : (
          <NeedsOpenAction name={`处理 ${q.id}`} />
        )
      }
      bodyClassName="needs-merge"
    >
      {content}
    </NeedsRow>
  );
}
function CloseLaterAction({
  item,
  client,
  projectId,
  closed,
  opened,
}: Props & {
  opened: () => void;
  item: { id: string; title: string };
  closed: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const finished = useRef(false);
  const reasonInput = useRef<HTMLTextAreaElement>(null);
  const action = useAction(() => {
    finished.current = true;
    setOpen(false);
    closed(item.id);
  });
  useEffect(() => {
    if (action.error) reasonInput.current?.focus({ preventScroll: true });
  }, [action.error]);
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (action.busy) return;
        if (next) {
          finished.current = false;
          action.clearFeedback();
          opened();
        }
        setOpen(next);
      }}
    >
      <Dialog.Trigger asChild>
        <Button
          data-close-action={item.id}
          aria-label={`关闭 ${item.id}（不再需要）`}
        >
          关闭（不再需要）
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="pre-merge-overlay" />
        <Dialog.Content
          className="pre-merge-dialog needs-close-dialog"
          onCloseAutoFocus={(event) => {
            if (finished.current) event.preventDefault();
          }}
        >
          <Dialog.Title>关闭待办 {item.id}</Dialog.Title>
          <Dialog.Description>
            只关闭这条待办，不记为完成。其它等待事项保持原状。
          </Dialog.Description>
          <p>{item.title}</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!reason.trim()) return;
              void action.run([projectId, item.id, "cancel", reason], (key) =>
                client.cancelAction(projectId, item.id, reason, key),
              );
            }}
          >
            <label>
              关闭理由（必填）
              <Textarea
                ref={reasonInput}
                required
                value={reason}
                disabled={action.busy}
                onChange={(event) => {
                  setReason(event.target.value);
                  action.clearFeedback();
                }}
              />
            </label>
            <div className="action-row">
              <button type="submit" disabled={action.busy || !reason.trim()}>
                确认关闭
              </button>
              <Dialog.Close asChild>
                <button type="button" className="quiet" disabled={action.busy}>
                  暂不关闭
                </button>
              </Dialog.Close>
            </div>
          </form>
          <RequestFeedback
            interactive
            pending={action.busy}
            pendingMessage="正在关闭…"
            error={action.error}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * C-503: a story's current proposal. "确认开卡" opens every child in one step;
 * a change request is written on the story card itself.
 */
function StoryProposalRow({
  item,
  client,
  projectId,
  done,
  elapsed,
}: Props & {
  item: NeedsStoryProposal;
  done: () => void;
  elapsed: number;
}) {
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<StoryRefusal>();
  const [message, setMessage] = useState("");
  const sending = useRef(false);
  const refreshButton = useRef<HTMLButtonElement>(null);
  // Same version, same key: a retry after a lost reply opens nothing twice.
  const key = useRef(crypto.randomUUID());
  const cardHref = (anchor?: string) =>
    routeHash({
      kind: "card",
      projectId,
      cardId: item.card_id,
      ...(anchor ? { anchor } : {}),
    });
  return (
    <NeedsRow
      label={`确认拆解 ${item.card_id}`}
      ids={
        <>
          <RowCard
            projectId={projectId}
            id={item.card_id}
            label={item.card_title}
          />
          <IdTag
            id={item.entry_id}
            label="拆解方案"
            href={cardHref(`entry-${item.entry_id}`)}
          />
        </>
      }
      title={`确认拆解：第 ${item.version} 版，${item.children.length} 张子卡`}
      summary={noticeLine(item.children.map((c) => c.title).join("、"))}
      alert={
        refusal && (
          <>
            <span>{refusal.message}</span>
            {refusal.stale && (
              <Button ref={refreshButton} variant="outline" onClick={done}>
                刷新
              </Button>
            )}
          </>
        )
      }
      time={waitLabel(item.waited_ms, elapsed)}
      status={<StatusTag status="open" label="待确认" />}
      action={
        <Button
          variant="primary"
          aria-disabled={busy || undefined}
          disabled={refusal?.stale}
          aria-label={`确认开卡 ${item.card_id} 第 ${item.version} 版`}
          onClick={async () => {
            if (sending.current) return;
            sending.current = true;
            setBusy(true);
            setRefusal(undefined);
            try {
              const result = await client.confirmStoryProposal(
                projectId,
                item.card_id,
                item.version,
                key.current,
              );
              setMessage(
                `${item.card_id} 已开出 ${result.card_ids.length} 张子卡`,
              );
              done();
            } catch (cause) {
              const refused = storyRefusal(cause);
              setRefusal(refused);
              if (refused.stale)
                requestAnimationFrame(() => refreshButton.current?.focus());
            } finally {
              sending.current = false;
              setBusy(false);
            }
          }}
        >
          确认开卡
        </Button>
      }
    >
      <ol aria-label={`${item.card_id} 第 ${item.version} 版子卡`}>
        {item.children
          .map((child, i) => ({ ...child, number: i + 1 }))
          .map((child) => (
            <li key={child.number}>
              {child.title}（模板 {child.template_id} · 负责 {child.owner_role}
              ）
            </li>
          ))}
      </ol>
      <p>
        <a href={cardHref()}>回到需求卡提修改意见</a>
      </p>
      <RequestFeedback message={message} />
    </NeedsRow>
  );
}
/** C-750: a finished card the owner marks done on its card page. */
function CardToCloseRow({
  item,
  projectId,
  elapsed,
}: {
  readonly item: NeedsCardToClose;
  readonly projectId: string;
  readonly elapsed: number;
}) {
  return (
    <NeedsRow
      label={`待你标记完成 ${item.card_id}`}
      ids={<RowCard projectId={projectId} id={item.card_id} />}
      title={item.card_title}
      summary={
        item.close_request
          ? noticeLine(item.close_request.reason)
          : `${item.required_work_items} 个必需工作项已全部通过`
      }
      time={waitLabel(item.waited_ms, elapsed)}
      status={<StatusTag status="open" label="待标记完成" />}
      action={
        <Button asChild variant="primary">
          <a
            aria-label={`标记完成 ${item.card_id}`}
            href={routeHash({
              kind: "card",
              projectId,
              cardId: item.card_id,
            })}
          >
            标记完成
          </a>
        </Button>
      }
    />
  );
}
/** C-822: the server's answer; older servers fall back to the C-742 rule. */
function actionHandler(item: NeedsAction): NonNullable<NeedsAction["handler"]> {
  if (item.handler) return item.handler;
  if (item.completion_notice !== undefined) return "owner";
  if (item.executor === "operator") return "operator";
  return item.triage === "host" ? "host" : "owner";
}
function HumanAction({
  item,
  client,
  projectId,
  done,
  elapsed,
}: Props & { item: NeedsAction; done: () => void; elapsed: number }) {
  const [text, setText] = useState("");
  const [conclusion, setConclusion] = useState<
    "exited" | "false_alarm" | "unconfirmed" | ""
  >("");
  const action = useAction(done);
  const files = useResolutionFiles({
    client,
    projectId,
    cardId: item.card_id,
    target: { kind: "human_action", id: item.id },
    disabled: action.busy,
  });
  // C-742: 张良's actions can be viewed and taken back, never completed here.
  const handler = actionHandler(item);
  // C-891: one-click results above the result field; a loss conclusion
  // still needs the form.
  const quick =
    !item.device_enablement &&
    handler !== "operator" &&
    !item.requires_loss_conclusion &&
    item.quick_results?.length
      ? item.quick_results
      : undefined;
  const feedback = (
    <RequestFeedback
      interactive
      pending={action.busy}
      pendingMessage="提交中…"
      error={action.error}
      message={action.message}
    />
  );
  if (item.completion_notice !== undefined)
    return (
      <NeedsRow
        label={`执行结果待接手 ${item.id}`}
        ids={
          <>
            {item.card_id && (
              <RowCard projectId={projectId} id={item.card_id} />
            )}
            <IdTag id={item.id} label="执行结果" />
          </>
        }
        title={item.why}
        status={<StatusTag status="completed" />}
        muted
      >
        <Markdown body={item.completion_notice} />
        <p>请恢复发起方或启动项目的 PM Ops，继续处理这项执行结果。</p>
      </NeedsRow>
    );
  return (
    <NeedsRow
      label={`执行 ${item.id}`}
      ids={
        <>
          <RowCard projectId={projectId} id={item.card_id} />
          <IdTag id={item.id} label="操作" />
        </>
      }
      title={
        <>
          {handler === "host" ? "主机操作：" : ""}
          {item.handoff?.title ?? item.triage_rationale ?? item.why}
        </>
      }
      time={
        <>
          {item.last_loss_observation && (
            <>
              最近核对：
              <Time value={item.last_loss_observation.at} />
              {" · "}
            </>
          )}
          {waitLabel(item.waited_ms, elapsed)}
          {item.due && (
            <>
              {" · 截止："}
              <Time value={item.due} />
            </>
          )}
        </>
      }
      status={
        <StatusTag
          status="todo"
          label={
            item.last_loss_observation
              ? "已记录：无法确认"
              : handler === "operator"
                ? "待张良执行"
                : handler === "host"
                  ? item.host_operator === "external"
                    ? "待外接操作员"
                    : "待主机操作"
                  : "待你执行"
          }
        />
      }
      action={
        handler !== "owner" ? (
          <NeedsOpenAction name={`查看 ${item.id}`} secondary>
            查看
          </NeedsOpenAction>
        ) : (
          <NeedsOpenAction name={`处理 ${item.id}`} />
        )
      }
    >
      {/* C-832: a device prompt is the system's own; nobody to show. */}
      {!item.device_enablement && (
        <IdentityRow className="needs-meta">
          <EmployeeIdentity {...item} showTitle={false} />
        </IdentityRow>
      )}
      {item.pre_merge_check_reminder && item.card_id && (
        <p
          className="needs-reminder"
          role="note"
          aria-label={`${item.id} 核对项提醒`}
        >
          <StatusTag status="passed" label={PRE_MERGE_COPY.reminderTag} />{" "}
          {item.pre_merge_check_reminder.text}（
          <Time value={item.pre_merge_check_reminder.at} />）{" "}
          <a
            href={routeHash({
              kind: "card",
              projectId,
              cardId: item.card_id,
              anchor: `human-action-${item.id}`,
            })}
          >
            {PRE_MERGE_COPY.reminderLink}
          </a>
        </p>
      )}
      {/* C-212: by default only what to do; explanations are folded. */}
      {item.handoff?.todo && (
        <p
          className="needs-todo"
          role="note"
          aria-label={`${item.id} 你要做什么`}
        >
          {item.handoff.todo}
        </p>
      )}
      <section className="needs-steps" aria-label={`${item.id} 步骤`}>
        <Markdown body={item.instructions} />
        {item.terminal && (
          <>
            <p>执行目标：{item.terminal.target}</p>
            <p>登录方式：{item.terminal.login}</p>
            <CopyCommand
              block
              label="执行命令"
              command={item.terminal.command}
            />
            <p>预期输出：{item.terminal.expected_output}</p>
            <p>失败处理：{item.terminal.on_failure}</p>
          </>
        )}
        {item.helper_checks && (
          <dl aria-label="升级核验结果">
            {(["worker", "machine"] as const).map((kind) => (
              <div key={kind}>
                <dt>{kind} check</dt>
                <dd>
                  {item.helper_checks?.[kind].status === "passed"
                    ? "通过"
                    : `未通过：${item.helper_checks?.[kind].failed_steps.join("、")}`}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </section>
      <details className="needs-context">
        <summary>说明与回传要求</summary>
        {item.handoff && (
          <>
            <p className="hint">
              <StatusTag status="completed" label="项目经理已改写" /> ·{" "}
              <Time value={item.handoff.rewritten_at} />
            </p>
            <h4>这是什么</h4>
            <Markdown body={item.handoff.summary} />
            <h4>为什么需要你</h4>
            <Markdown body={item.handoff.why_human} />
            <h4>做完会怎样</h4>
            <Markdown body={item.handoff.expected_outcome} />
          </>
        )}
        <h4>回传要求</h4>
        <Markdown body={item.expected_return} />
      </details>
      {item.original_request && (
        <details className="needs-context">
          <summary>查看改写前的内容</summary>
          <Markdown body={item.original_request.instructions} />
          <p>原请求原因：{item.original_request.why_human}</p>
          <p>原期望返回：{item.original_request.expected_return}</p>
        </details>
      )}
      {item.card_id && (
        <MergeBlockingControl
          client={client}
          projectId={projectId}
          action={item}
          done={done}
        />
      )}
      {item.device_enablement ? (
        <DeviceEnablementControls
          // A changed prompt (phase, choices) starts from what it now shows.
          key={JSON.stringify([
            item.device_enablement.phase,
            item.device_enablement.projects,
            item.device_enablement.chosen,
          ])}
          client={client}
          projectId={projectId}
          id={item.id}
          prompt={item.device_enablement}
          done={done}
        />
      ) : handler === "operator" ? (
        <Button
          data-needs-focus=""
          disabled={action.busy}
          onClick={() =>
            void action.run([projectId, item.id, "reassign"], (key) =>
              client.reassignAction(
                projectId,
                item.id,
                "owner",
                "所有者改为自己处理",
                key,
              ),
            )
          }
        >
          改由我处理
        </Button>
      ) : (
        <form
          data-needs-focus=""
          onSubmit={(e) => {
            e.preventDefault();
            if (item.requires_loss_conclusion && !conclusion) return;
            if (files.uploading) return;
            void action.run(
              [projectId, item.id, "complete", text, conclusion, files.key],
              async (key) => {
                // C-900: files were uploaded to this action when chosen.
                const attachments = await files.ensure();
                if (attachments.length) {
                  await client.completeAction(
                    projectId,
                    item.id,
                    text,
                    key,
                    conclusion || undefined,
                    attachments,
                  );
                  files.reset();
                } else if (!conclusion)
                  return client.completeAction(projectId, item.id, text, key);
                else
                  await client.completeAction(
                    projectId,
                    item.id,
                    text,
                    key,
                    conclusion,
                  );
                if (conclusion === "unconfirmed") {
                  setText((draft) => (draft === text ? "" : draft));
                }
              },
            );
          }}
        >
          {item.requires_loss_conclusion && (
            <label>
              失联结论
              <SelectControl
                required
                aria-label={`${item.id} 失联结论`}
                value={conclusion}
                onValueChange={(v) =>
                  setConclusion(
                    v === "exited" || v === "false_alarm" || v === "unconfirmed"
                      ? v
                      : "",
                  )
                }
              >
                <option value="">请选择</option>
                <option value="exited">已退出</option>
                <option value="false_alarm">仍在运行（误报）</option>
                <option value="unconfirmed">无法确认</option>
              </SelectControl>
            </label>
          )}
          {quick && (
            <NeedsFormActions>
              <ActionQuickResults
                id={item.id}
                options={quick}
                disabled={action.busy || files.uploading}
                onChoose={(option) =>
                  void action.run(
                    [
                      projectId,
                      item.id,
                      "complete",
                      "option",
                      option.key,
                      ...(text.trim() || files.key.length
                        ? [text.trim(), files.key]
                        : []),
                    ],
                    async (key) => {
                      // C-900: what was written and attached goes along;
                      // with neither the option alone completes it.
                      const attachments = await files.ensure();
                      const supplement = text.trim();
                      await (supplement || attachments.length
                        ? client.completeActionOption(
                            projectId,
                            item.id,
                            option.key,
                            key,
                            {
                              ...(supplement ? { supplement } : {}),
                              ...(attachments.length ? { attachments } : {}),
                            },
                          )
                        : client.completeActionOption(
                            projectId,
                            item.id,
                            option.key,
                            key,
                          ));
                      files.reset();
                    },
                  )
                }
              />
            </NeedsFormActions>
          )}
          <label>
            执行结果
            <Textarea
              aria-label={`${item.id} 执行结果`}
              value={text}
              placeholder={files.placeholder}
              onChange={(e) => setText(e.target.value)}
              onFiles={files.onFiles}
            />
          </label>
          {files.node}
          <NeedsFormActions>
            <Button
              type="submit"
              variant="primary"
              disabled={action.busy || files.uploading || !text.trim()}
            >
              {conclusion === "unconfirmed" ? "记录核对结果" : "确认已完成"}
            </Button>
          </NeedsFormActions>
          {/* C-891/C-900: a refusal stays in this row for a retry, with the
              result and files kept. */}
          <NeedsFormFeedback>{feedback}</NeedsFormFeedback>
        </form>
      )}
      {(item.device_enablement || handler === "operator") && feedback}
    </NeedsRow>
  );
}
/**
 * C-817/C-832: one click enables a discovered device. A machine of several
 * projects ticks the projects in the one prompt; one project is preselected.
 */
function DeviceEnablementControls({
  client,
  projectId,
  id,
  prompt,
  done,
}: Pick<Props, "client" | "projectId"> & {
  id: string;
  prompt: NonNullable<NeedsAction["device_enablement"]>;
  done: () => void;
}) {
  const [projects, setProjects] = useState<readonly string[]>(() => {
    const before = prompt.chosen?.filter((p) => prompt.projects.includes(p));
    if (before?.length) return before;
    return prompt.preselected ? [prompt.preselected] : [];
  });
  const action = useAction(done);
  const initializing = prompt.phase === "initializing";
  const send = (
    body:
      | { request: "enable"; projects: readonly string[] }
      | { request: "disable" },
  ) =>
    void action.run([projectId, id, body], async () => {
      if (!client.requestMachineDevice) throw new Error("服务端不支持启用设备");
      await client.requestMachineDevice(
        projectId,
        prompt.machine_id,
        prompt.type,
        prompt.device_id,
        body,
      );
    });
  const chosen = prompt.projects.filter((p) => projects.includes(p));
  return (
    <form
      data-needs-focus=""
      aria-label={`${id} 启用设备`}
      onSubmit={(e) => {
        e.preventDefault();
        if (chosen.length) send({ request: "enable", projects: chosen });
      }}
    >
      {prompt.projects.length > 1 && (
        <NeedsChoices legend="给哪些项目用">
          {prompt.projects.map((p) => (
            <NeedsChoice
              key={p}
              aria-label={`${id} 给 ${p} 用`}
              checked={projects.includes(p)}
              disabled={initializing}
              onCheckedChange={(checked) =>
                setProjects((current) =>
                  checked === true
                    ? [...current.filter((x) => x !== p), p]
                    : current.filter((x) => x !== p),
                )
              }
            >
              {p}
            </NeedsChoice>
          ))}
        </NeedsChoices>
      )}
      <NeedsFormActions>
        <Button
          type="submit"
          variant="primary"
          disabled={action.busy || initializing || !chosen.length}
        >
          {initializing
            ? "初始化中…"
            : prompt.phase === "failed"
              ? "重试"
              : prompt.projects.length > 1
                ? "启用"
                : `启用，给 ${chosen[0] ?? prompt.projects[0]} 用`}
        </Button>
        <Button
          variant="secondary"
          disabled={action.busy}
          onClick={() => send({ request: "disable" })}
        >
          不启用
        </Button>
      </NeedsFormActions>
      <NeedsFormFeedback>
        <RequestFeedback
          interactive
          pending={action.busy}
          pendingMessage="提交中…"
          error={action.error}
          message={action.message}
        />
      </NeedsFormFeedback>
    </form>
  );
}
const incidentSituation: Record<string, string> = {
  lost: "这个 Agent 的运行环境失联了，它手上的工作暂停了。",
  unknown: "主机暂时确认不了这个 Agent 是否还在运行。",
};
/** C-153: plain-language guidance first; commands are for host operators. */
function Incident({
  incident,
  handling,
  projectId,
  elapsed,
}: {
  readonly incident: NeedsPage["incidents"][number];
  readonly handling: IncidentHandling | undefined;
  readonly projectId: string;
  readonly elapsed: number;
}) {
  const hostOps = handling?.host_ops ?? null;
  const office = handling?.pm_office ?? null;
  const minutes = hostOps
    ? Math.max(1, Math.round(hostOps.patrol_interval_ms / 60000))
    : null;
  const overdue =
    hostOps === null ||
    (incident.waited_ms !== null &&
      incident.waited_ms + elapsed >= hostOps.patrol_interval_ms);
  // Without a PM Office or a card to comment on, the platform owner is next.
  const viaCard = office !== null && incident.card_id !== null;
  const contact = viaCard
    ? ` PM Office${office.name ? `（${office.name}）` : " "}`
    : "平台负责人";
  const message = `${viaCard ? `@${office.mention} ` : ""}${incident.id} 运行异常${
    minutes === null ? "" : `超过 ${minutes} 分钟`
  }仍未恢复，请处理。`;
  // C-153: name the hc session the server registered, never a guessed default.
  const session = handling?.hc_session;
  const attach = `${cliCommand(projectId, "assignment attach", incident.id)}${
    session ? ` --hc-session ${quote(session)}` : ""
  }`;
  return (
    <NeedsRow
      label={`运行异常 ${incident.id}`}
      urgent
      ids={
        <>
          <RowCard projectId={projectId} id={incident.card_id} />
          <IdTag id={incident.id} label={incident.role_id} />
        </>
      }
      title={overdue ? "运行异常，需要你联系处理" : "运行异常"}
      time={waitLabel(incident.waited_ms, elapsed)}
      status={<StatusTag status={incident.runtime_state} />}
      action={<NeedsOpenAction name={`处理 ${incident.id}`} />}
    >
      <IdentityRow className="needs-meta">
        <EmployeeIdentity
          {...incident}
          author_role={incident.role_id}
          showTitle={false}
        />
      </IdentityRow>
      <div>
        <p>
          {incidentSituation[incident.runtime_state] ??
            "这个 Agent 的运行状态异常。"}
          {hostOps
            ? `主机运维 ${hostOps.name ?? hostOps.assignment_id} 每 ${minutes} 分钟巡检一次，会自动取消、重排或重启卡住、失联的 Run。`
            : "这个项目没有配置主机运维，不会自动恢复。"}{" "}
          {overdue ? (
            <strong>需要你操作：请按下面的步骤联系{contact}。</strong>
          ) : (
            <strong>你现在不需要操作。</strong>
          )}
        </p>
        <p>
          {waitLabel(incident.waited_ms, elapsed)}。
          {hostOps &&
            (overdue
              ? `已超过 ${minutes} 分钟仍未恢复：`
              : `超过 ${minutes} 分钟仍未恢复时，请这样做：`)}
        </p>
        <ol className="incident-steps">
          {viaCard ? (
            <>
              <li>
                打开卡片{" "}
                <a
                  href={routeHash({
                    kind: "card",
                    projectId,
                    cardId: incident.card_id ?? "",
                  })}
                >
                  {incident.card_id}
                </a>
                。
              </li>
              <li>
                在卡片页底部的“评论正文”框里填写：<code>{message}</code>
              </li>
              <li>点“发表评论”。</li>
            </>
          ) : (
            <li>
              直接联系{contact}，告诉对方：<code>{message}</code>
            </li>
          )}
          <li>
            等{contact}回复。只有 PM Office
            或主机运维明确请你接管时，才展开下面的“需要接管输入？”。
          </li>
        </ol>
      </div>
      {incident.disconnected_at && (
        <p>
          失联时间：
          <Time value={incident.disconnected_at} />
        </p>
      )}
      {incident.last_run && (
        <p>
          最近 Run：
          <IdTag id={incident.last_run.id} label="执行" />{" "}
          {incident.last_run.summary}
        </p>
      )}
      <details>
        <summary>需要接管输入？</summary>
        <TakeoverWarning />
        <CopyCommand label="接管输入" command={`${attach} --interactive`} />
      </details>
      <details>
        <summary>主机操作员用</summary>
        <p className="hint">
          以下命令需要在主机上、加载了运行环境的 shell 里执行；用
          deploy/install-cli.sh 安装的 cardigan 命令会自动加载。
          {session &&
            `hc 会话 ${session} 取自 server 登记的运行时（runtime.json）。`}
        </p>
        <CopyCommand label="查看终端（只看不动）" command={attach} />
        <CopyCommand
          label="检查异常"
          command={cliCommand(projectId, "attention")}
        />
      </details>
    </NeedsRow>
  );
}
type NeedsResource = ReturnType<typeof useResource<NeedsPage>>;
/** C-1038: tiers of the 要你处理 list, most urgent first. */
const Urgency = { anomaly: 0, blocking: 1, open: 2, followup: 3 } as const;
type Urgency = (typeof Urgency)[keyof typeof Urgency];
interface UrgencyEntry {
  readonly key: string;
  readonly tier: Urgency;
  readonly waited: number;
  readonly node: ReactNode;
}
export function NeedsYouPage(
  props: Props & { counts?: NeedsCountsResource; invalidation?: string },
) {
  return (
    <NeedsYouTabs
      {...props}
      renderPanel={(resource) => (
        <NeedsContent {...props} resource={resource} embedded />
      )}
    />
  );
}
/** The item panel is tested independently of tab selection and network loading. */
export function NeedsYouPanel(props: Props & { resource?: NeedsResource }) {
  return props.resource ? (
    <NeedsContent {...props} resource={props.resource} />
  ) : (
    <NeedsLoader {...props} />
  );
}
function NeedsLoader({ client, projectId, revision = 0, memory }: Props) {
  const load = useCallback(
    () => client.needsYou(projectId),
    [client, projectId],
  );
  const resource = useResource(load, revision);
  return (
    <NeedsContent
      client={client}
      projectId={projectId}
      resource={resource}
      {...(memory ? { memory } : {})}
    />
  );
}
/**
 * C-988 (ADR 0013 §8): one row as this person sees it. A row the person
 * cannot act on keeps showing, with every control disabled and the reason on
 * hover; the administrator's rows are unchanged.
 */
function Gate({
  item,
  children,
}: {
  item: AdminOnlyFields;
  children: ReactNode;
}) {
  const role = useProjectRole();
  return (
    <NeedsRowReadOnly.Provider value={readOnlyReason(role, item)}>
      {children}
    </NeedsRowReadOnly.Provider>
  );
}

function NeedsContent({
  client,
  projectId,
  memory,
  resource,
  embedded = false,
}: Props & { resource: NeedsResource; embedded?: boolean }) {
  const { data, pending, error, reload, interactive } = resource;
  const [elapsed, setElapsed] = useState(0);
  const [closedMessage, setClosedMessage] = useState("");
  const [closedActions, setClosedActions] = useState<readonly string[]>([]);
  const laterHeading = useRef<HTMLHeadingElement>(null);
  const closedProject = useRef(projectId);
  const nextCloseFocus = useRef<string | null | undefined>(undefined);
  const later = (data?.later ?? []).filter(
    (item) => !closedActions.includes(item.id),
  );
  useEffect(() => {
    if (closedProject.current === projectId) return;
    closedProject.current = projectId;
    setClosedMessage("");
    setClosedActions([]);
  }, [projectId]);
  useEffect(() => {
    if (!closedActions.length || nextCloseFocus.current === undefined) return;
    const target = [
      ...(laterHeading.current
        ?.closest("section")
        ?.querySelectorAll<HTMLButtonElement>("button[data-close-action]") ??
        []),
    ].find((button) => button.dataset.closeAction === nextCloseFocus.current);
    (target ?? laterHeading.current)?.focus({ preventScroll: true });
    nextCloseFocus.current = undefined;
  }, [closedActions]);
  const closed = (id: string) => {
    nextCloseFocus.current =
      later
        .slice(later.findIndex((item) => item.id === id) + 1)
        .find((item) => item.kind === "human_action")?.id ?? null;
    setClosedActions((ids) => [...ids, id]);
    setClosedMessage(`${id} 已关闭（不再需要），未记为完成。`);
    reload();
  };
  useEffect(() => {
    setElapsed(0);
    if (!data) return;
    const sampled = Date.now();
    const timer = setInterval(() => setElapsed(Date.now() - sampled), 60000);
    return () => clearInterval(timer);
  }, [data]);
  const props = { client, projectId, done: reload, elapsed };
  // C-212: host actions are for the host operator; they sit in their own
  // folded group and never count as waiting on the human.
  // C-742: 张良's open actions are listed apart and never count as the
  // owner's; unclaimed completion notices stay with the owner's actions.
  // C-822: the server says who handles each action; every count reads it.
  const handled = (handler: NonNullable<NeedsAction["handler"]>) =>
    (data?.human_actions ?? []).filter((a) => actionHandler(a) === handler);
  const operator = handled("operator");
  const mine = handled("owner");
  const host = handled("host");
  const proposals = data?.story_proposals ?? [];
  const toClose = data?.cards_to_close ?? [];
  const distillations = data?.distillation_confirmations ?? [];
  const total = data
    ? data.decisions.length +
      proposals.length +
      distillations.length +
      mine.length +
      toClose.length +
      data.incidents.length +
      (data.attention?.length ?? 0) +
      (data.system_rule_attention?.length ?? 0)
    : 0;
  // C-988 (ADR 0013 §8): the heading counts only what this person can act
  // on (an observer nothing); the lists still show every row.
  const role = useProjectRole();
  const actionable = (rows: readonly AdminOnlyFields[]) =>
    role === "observer"
      ? 0
      : rows.filter((row) => readOnlyReason(role, row) === undefined).length;
  const pendingCount = data
    ? actionable([
        ...data.decisions,
        ...proposals,
        ...distillations,
        ...mine,
        ...toClose,
        ...data.incidents,
        ...(data.attention ?? []),
        ...(data.system_rule_attention ?? []),
      ])
    : 0;
  // C-1038: the three working sections in one list, most urgent first:
  // anomalies, then what blocks work (blocking decisions, the owner's merge
  // confirmations and actions holding work), then the rest, then follow-ups
  // and completion notices; within a tier the longest wait first.
  // Distillations carry no wait; age them once per read so rows keep their
  // places while the minute timer re-renders.
  // biome-ignore lint/correctness/useExhaustiveDependencies: one sample per read.
  const readAt = useMemo(() => Date.now(), [data]);
  const entries: UrgencyEntry[] = [];
  const add = (
    key: string,
    tier: Urgency,
    waited: number | null | undefined,
    node: ReactNode,
  ) => entries.push({ key, tier, waited: waited ?? 0, node });
  for (const incident of data?.incidents ?? [])
    add(
      `incident/${incident.id}`,
      Urgency.anomaly,
      incident.waited_ms,
      <Gate key={incident.id} item={incident}>
        <Incident
          incident={incident}
          handling={data?.incident_handling}
          projectId={projectId}
          elapsed={elapsed}
        />
      </Gate>,
    );
  for (const finding of data?.system_rule_attention ?? [])
    add(
      `rule/${finding.event_id}`,
      Urgency.anomaly,
      finding.waited_ms,
      <NeedsRow
        label={`指派与催办 ${finding.card_id}`}
        urgent
        ids={<RowCard projectId={projectId} id={finding.card_id} />}
        title={finding.detail}
        summary="当前没有后台项目经理接手，请安排处理。"
        time={waitLabel(finding.waited_ms, elapsed)}
      />,
    );
  for (const finding of data?.attention ?? [])
    add(
      `attention/${finding.event_id ?? finding.decision_id}/${finding.work_item_id}`,
      Urgency.anomaly,
      finding.waited_ms,
      <NeedsRow
        label={`审核恢复异常 ${finding.work_item_id}`}
        urgent
        ids={
          <>
            <RowCard projectId={projectId} id={finding.card_id} />
            <IdTag id={finding.work_item_id} label="审核工作项" />
          </>
        }
        title={finding.detail}
        time={waitLabel(finding.waited_ms, elapsed)}
      />,
    );
  for (const q of data?.decisions ?? [])
    add(
      `decision/${q.id}`,
      q.followup_notice
        ? Urgency.followup
        : q.blocking || isMergeConfirmation(q)
          ? Urgency.blocking
          : Urgency.open,
      q.waited_ms,
      <Gate key={q.id} item={q}>
        {!q.followup_notice && isMergeConfirmation(q) ? (
          <MergeConfirmation q={q} {...props} />
        ) : (
          <Decision q={q} {...props} />
        )}
      </Gate>,
    );
  for (const item of proposals)
    add(
      `proposal/${item.card_id}@${item.version}`,
      Urgency.open,
      item.waited_ms,
      <Gate key={`${item.card_id}@${item.version}`} item={item}>
        <StoryProposalRow item={item} {...props} />
      </Gate>,
    );
  for (const item of distillations)
    add(
      `distillation/${item.card_id}#${item.number}`,
      Urgency.open,
      Math.max(0, readAt - Date.parse(item.updated_at)) || 0,
      <Gate key={`${item.card_id}#${item.number}`} item={item}>
        <DistillationRow
          item={item}
          client={client}
          projectId={projectId}
          memory={memory}
          cardRef={
            <RowCard
              projectId={projectId}
              id={item.card_id}
              label={item.card_title}
            />
          }
          done={reload}
        />
      </Gate>,
    );
  for (const item of mine)
    add(
      `action/${item.id}`,
      item.completion_notice !== undefined
        ? Urgency.followup
        : item.blocks_merge || item.blocked_work_items?.length
          ? Urgency.blocking
          : Urgency.open,
      item.waited_ms,
      <Gate key={item.id} item={item}>
        <HumanAction item={item} {...props} />
      </Gate>,
    );
  for (const item of toClose)
    add(
      `close/${item.card_id}`,
      Urgency.open,
      item.waited_ms,
      <Gate key={item.card_id} item={item}>
        <CardToCloseRow item={item} projectId={projectId} elapsed={elapsed} />
      </Gate>,
    );
  const urgent = entries.sort(
    (left, right) => left.tier - right.tier || right.waited - left.waited,
  );
  return (
    <section
      aria-label={embedded ? "当前标签内容" : "Needs You"}
      className={embedded ? "needs-tab-content" : "needs-page"}
    >
      {!embedded && (
        <PageTitle
          title="Needs You"
          count={pendingCount > 0 ? `${pendingCount} 件事等你处理` : undefined}
        />
      )}
      <Feedback
        pending={pending}
        interactive={interactive}
        error={error}
        retry={reload}
      />
      {embedded && pending && !data && <Skeleton />}
      {data && (
        <>
          {data.auto_merge_pause?.paused && (
            <aside
              className="auto-merge-pause-banner"
              role="status"
              aria-label="自动合并暂停"
            >
              <strong>
                自动合并已暂停（{data.auto_merge_pause.waiting_count} 张等待）
              </strong>
              <p>
                人亲自确认的合并、检查和检查失败退回继续按原流程处理。恢复后系统会继续处理符合条件的合并。
              </p>
            </aside>
          )}
          {!!data.waiting_merge_checks_count && (
            <NeedsNotice className="hint" role="status">
              <p>
                还有 {data.waiting_merge_checks_count}{" "}
                条合并确认的检查在排队或运行中，检查结束后会出现在这里；也可以先到卡片详情处理：
              </p>
              {!!data.waiting_merge_check_items?.length && (
                <ul aria-label="等检查的合并确认">
                  {data.waiting_merge_check_items.map((item) => (
                    <li key={item.decision_id}>
                      {item.card_id ? (
                        <a
                          href={routeHash({
                            kind: "card",
                            projectId,
                            cardId: item.card_id,
                            anchor: `decision-${item.decision_id}`,
                          })}
                        >
                          {item.card_id} · {item.decision_id}
                        </a>
                      ) : (
                        <span>{item.decision_id}</span>
                      )}
                      {item.check_status && (
                        <span>（{statusLabel(item.check_status)}）</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </NeedsNotice>
          )}
          {data.provider_incidents?.map(({ profile, paused }) => (
            <NeedsNotice key={profile} role="status">
              模型服务不可用：{profile}
              {paused ? "（已暂停派发）" : "（等待重试）"}
            </NeedsNotice>
          ))}
          {total === 0 &&
            !data.pm_held_merges?.length &&
            !data.stalled_system_merges?.length &&
            !later.length &&
            !closedMessage &&
            !data.notices?.length &&
            !host.length &&
            !operator.length &&
            !data.system_rule_attention?.length && (
              <EmptyState>没有需要你处理的事</EmptyState>
            )}
          {!!urgent.length && (
            <NeedsList label="要你处理" title={`要你处理（${urgent.length}）`}>
              {urgent.map((entry) => (
                <Fragment key={entry.key}>{entry.node}</Fragment>
              ))}
            </NeedsList>
          )}
          {!!data.stalled_system_merges?.length && (
            <NeedsList
              label="系统合并确认未决"
              title={`系统合并确认未决（${data.stalled_system_merges.length}）`}
            >
              {data.stalled_system_merges.map((q) => (
                <Gate key={q.id} item={q}>
                  <MergeConfirmation q={q} {...props} confirmPmTakeover />
                </Gate>
              ))}
            </NeedsList>
          )}
          {!!data.pm_held_merges?.length && (
            <NeedsList
              label="PM 代确认中的合并"
              title={`PM 代确认中的合并（${data.pm_held_merges.length}）`}
            >
              {data.pm_held_merges.map((q) => (
                <Gate key={q.id} item={q}>
                  <MergeConfirmation q={q} {...props} confirmPmTakeover />
                </Gate>
              ))}
            </NeedsList>
          )}
          {!!operator.length && (
            <NeedsList
              label="交给张良"
              title={`交给张良（${operator.length}）`}
            >
              {operator.map((item) => (
                <Gate key={item.id} item={item}>
                  <HumanAction item={item} {...props} />
                </Gate>
              ))}
            </NeedsList>
          )}
          {!!host.length && (
            <NeedsList
              label="待主机操作"
              title={`待主机操作（${host.length}）`}
            >
              {host.map((item) => (
                <Gate key={item.id} item={item}>
                  <HumanAction item={item} {...props} />
                </Gate>
              ))}
            </NeedsList>
          )}
          {(!!later.length || !!closedMessage) && (
            <NeedsList
              label="稍后"
              title={`稍后（${later.length}）`}
              headingRef={laterHeading}
            >
              {closedMessage && (
                <NeedsListFooter>
                  <p role="status">{closedMessage}</p>
                </NeedsListFooter>
              )}
              {!later.length && (
                <NeedsListFooter>
                  <EmptyState>没有需要你处理的事</EmptyState>
                </NeedsListFooter>
              )}
              {later.map((item) => (
                <Gate key={item.id} item={{}}>
                  <NeedsRow
                    label={`稍后 ${item.id}`}
                    muted
                    ids={
                      <>
                        <RowCard projectId={projectId} id={item.card_id} />
                        <IdTag
                          id={item.id}
                          label={item.kind === "decision" ? "拍板" : "操作"}
                          href={
                            item.card_id
                              ? routeHash({
                                  kind: "card",
                                  projectId,
                                  cardId: item.card_id,
                                  anchor: `${item.kind === "decision" ? "decision" : "human-action"}-${item.id}`,
                                })
                              : undefined
                          }
                        />
                      </>
                    }
                    title={
                      <>
                        {item.triage === "host" ? "主机操作：" : ""}
                        {item.title}
                      </>
                    }
                    status={
                      <StatusTag status="snoozed" label={item.waiting_for} />
                    }
                    action={
                      item.kind === "human_action" && (
                        <CloseLaterAction
                          item={item}
                          client={client}
                          projectId={projectId}
                          closed={closed}
                          opened={() => setClosedMessage("")}
                        />
                      )
                    }
                  />
                </Gate>
              ))}
            </NeedsList>
          )}
          {!!data.notices?.length && (
            <Notices
              key={projectId}
              notices={data.notices}
              nextCursor={data.notices_next_cursor ?? null}
              {...props}
            />
          )}
        </>
      )}
    </section>
  );
}

function mergeNotices(...pages: readonly (readonly NoticeView[])[]) {
  return [...new Map(pages.flat().map((n) => [n.id, n])).values()].sort(
    (a, b) =>
      Number(a.read) - Number(b.read) ||
      Date.parse(b.at) - Date.parse(a.at) ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
}

/** §7.4 知会: delegated merges and decisions; informational, never blocking. */
function Notices({
  notices,
  nextCursor,
  client,
  projectId,
  done,
}: {
  notices: readonly NoticeView[];
  nextCursor: string | null;
  client: CardiganClient;
  projectId: string;
  done: () => void;
}) {
  const unread = notices.filter((n) => !n.read);
  const [history, setHistory] = useState<{
    items: readonly NoticeView[];
    cursor: string | null;
  }>({ items: notices, cursor: nextCursor });
  // The first page always contains every unread notice. Keep expanded history
  // across refreshes, updating read status even when an item leaves that page.
  // Its pagination boundary is retained from the first render too: marking
  // unread items read can move the refreshed first page back over visible rows.
  const unreadIds = new Set(unread.map((n) => n.id));
  const visible = mergeNotices(
    history.items.map((n) => ({ ...n, read: !unreadIds.has(n.id) })),
    notices,
  );
  useEffect(() => {
    setHistory((old) => ({ ...old, items: mergeNotices(old.items, notices) }));
  }, [notices]);
  const cursor = history.cursor;
  const loading = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState("");
  const more = async () => {
    if (loading.current || !cursor) return;
    loading.current = true;
    setLoadingMore(true);
    setLoadError("");
    try {
      const page = await client.notices(projectId, cursor);
      setHistory((old) => ({
        items: mergeNotices(old.items, page.notices),
        cursor: page.next_cursor,
      }));
    } catch (cause) {
      setLoadError(describeError(cause));
    } finally {
      loading.current = false;
      setLoadingMore(false);
    }
  };
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const mark = async (ids: readonly string[]) => {
    if (busy || !ids.length) return;
    setBusy(true);
    setError("");
    try {
      await client.markNoticesRead(projectId, ids);
      done();
    } catch (cause) {
      setError(describeWriteError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <NeedsList
        label="知会"
        title={`知会（未读 ${unread.length}）`}
        className="needs-notices"
        actions={
          unread.length > 1 && (
            <Button
              disabled={busy}
              onClick={() => mark(unread.map((n) => n.id))}
            >
              全部标为已读
            </Button>
          )
        }
      >
        {visible.map((n) => (
          <NeedsRow
            key={n.id}
            label={`知会 ${n.decision_id ?? n.id}`}
            muted={n.read}
            className={n.read ? "read" : undefined}
            ids={
              <>
                <RowCard projectId={projectId} id={n.card_id} />
                {n.decision_id && <IdTag id={n.decision_id} label="拍板" />}
              </>
            }
            title={n.question || noticeLine(n.body) || noticeMethod(n)}
            summary={n.question ? noticeLine(n.body) : undefined}
            time={<Time value={n.at} />}
            status={
              <>
                <StatusTag
                  status={
                    n.kind === "external_message"
                      ? "failed"
                      : n.read
                        ? "done"
                        : "active"
                  }
                  label={noticeMethod(n)}
                />
                <span className="hint">{n.read ? "已读" : "未读"}</span>
              </>
            }
            action={
              !n.read && (
                <Button
                  variant="primary"
                  disabled={busy}
                  aria-label={`标为已读 ${n.decision_id ?? n.id}`}
                  onClick={() => mark([n.id])}
                >
                  标为已读
                </Button>
              )
            }
          >
            <IdentityRow className="needs-meta">
              <EmployeeIdentity {...n} showTitle={false} />
            </IdentityRow>
            <Markdown body={n.body} />
            {n.decision_id && n.kind !== "external_message" && (
              <footer>
                <a
                  href={routeHash({
                    kind: "decision-history",
                    projectId,
                    ...(n.card_id ? { filters: { card_id: n.card_id } } : {}),
                  })}
                >
                  查看拍板记录
                </a>
              </footer>
            )}
          </NeedsRow>
        ))}
        {cursor && (
          <NeedsListFooter>
            <Button disabled={loadingMore} onClick={more}>
              显示更多
            </Button>
          </NeedsListFooter>
        )}
      </NeedsList>
      <RequestFeedback
        interactive
        pending={busy}
        pendingMessage="正在标记已读…"
        error={error}
      />
      <RequestFeedback
        interactive
        pending={loadingMore}
        pendingMessage="正在加载更多知会…"
        error={loadError}
        retry={more}
      />
    </>
  );
}
/** C-459: first line of a notice body as plain text, for the folded row. */
function noticeLine(body: string) {
  const line = (body.split("\n").find((l) => l.trim()) ?? "")
    .replace(/^\s*(?:#{1,6}|[-*+>]|\d+\.)\s+/u, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`~]/gu, "")
    .trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}
function noticeMethod(n: NoticeView) {
  return n.kind === "external_message"
    ? "外部提醒未送达"
    : n.kind === "human_action"
      ? n.resolved_by === "system"
        ? "系统已核销"
        : "后台已完成"
      : n.option === "stalled"
        ? "PM 合并确认停留"
        : n.kind === "merge"
          ? n.source === "auto_merge"
            ? "自动合并（auto_merge）"
            : n.source === "timed_merge"
              ? "超时自动合并"
              : n.source === "system_merge"
                ? "系统自动合并"
                : n.resolved_by === "system"
                  ? "系统"
                  : n.option === "request_changes"
                    ? "PM 退回修改"
                    : n.option === "recheck"
                      ? "PM 重新检查"
                      : "PM 代确认合并"
          : n.resolved_by === "system"
            ? "系统"
            : "PM 代拍";
}
