import {
  DECISION_OTHER_OPTION,
  decisionOtherOption,
  humanDecisionOptions,
  isHumanDecider,
} from "@cardigan/domain";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  type CardiganClient,
  type DecisionView,
  describeDecisionWriteError,
  type SameCardDecisionView,
} from "../api.js";
import { decisionOption } from "../decision-labels.js";
import { useNextStepDraft } from "../next-step-drafts.js";
import { SUGGESTION_COPY } from "../suggestion-copy.js";
import { DecisionBrief, optionDetail } from "./DecisionBrief.js";
import { usePrefilledReason } from "./DecisionSuggestion.js";
import { StatusTag } from "./Foundation.js";
import {
  DetailChoiceField,
  DetailChoiceForm,
  DetailNextStepFeedback,
  DetailNextStepLine,
} from "./layout/CardDetailLayout.js";
import { DecisionMenuOption } from "./layout/DecisionBriefLayout.js";
import { Menu, type MenuItem } from "./Menu.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { useResolutionFiles } from "./ResolutionFiles.js";
import { Tooltip } from "./Tooltip.js";
import { Button, ButtonLabel } from "./ui/button.js";
import { ChevronDownIcon } from "./ui/icons.js";
import { MoreButton } from "./ui/more-button.js";
import { Textarea } from "./ui/textarea.js";

/**
 * Decisions whose answer needs more than one option and words (review limits,
 * rework of an accepted delivery, worktree cleanup, merge confirmations,
 * grouped questions) keep their dedicated controls in Needs You.
 */
const NEEDS_YOU_ONLY = new Set([
  "merge_confirmation",
  "review_limit",
  "accepted_delivery_rework",
  "worktree_cleanup",
]);

/** C-1036: the panel's button and menu names. */
export const CARD_DECISION_COPY = {
  more: "其它选项",
  choose: "选择方案",
  note: "加补充说明…",
  noNote: "不加补充说明",
  other: `${decisionOtherOption.description}…`,
  submit: "提交",
  cancel: "取消",
  recommended: (option: string, detail: string | undefined) =>
    detail ? `推荐：${option}（${detail}）` : `推荐：${option}`,
} as const;

/** C-698: a decision the “下一步” panel can answer in place. */
export function decidableInCard(
  q: DecisionView | undefined,
): q is DecisionView {
  return (
    !!q &&
    isHumanDecider(q.decider) &&
    ["open", "provisional", "snoozed"].includes(q.status) &&
    !NEEDS_YOU_ONLY.has(q.trigger ?? "") &&
    !q.grouped_decisions?.length
  );
}

/**
 * C-1036: the option one click answers with: a fresh suggestion without
 * newer progress, else (no suggestion at all) the raiser's recommendation.
 * An expired or overtaken suggestion leaves the human to pick.
 */
export function recommendedOption(
  q: Pick<DecisionView, "options" | "recommended" | "suggestion">,
): string | undefined {
  const known = (key: string | undefined) =>
    !!key &&
    key !== DECISION_OTHER_OPTION &&
    q.options.some((o) => o.key === key);
  const suggestion = q.suggestion;
  if (suggestion)
    return !suggestion.stale && !suggestion.progress && known(suggestion.option)
      ? suggestion.option
      : undefined;
  return known(q.recommended) ? q.recommended : undefined;
}

/**
 * C-1036 (C-698, C-900): answer a decision inside “下一步” in one click: the
 * question and its plain summary, the recommended option as the panel's
 * emphasis button, the other options, “加补充说明” and “其他（自己填写）” in
 * the ⋯ menu; attachments, criteria and the context folded in 详细信息. A
 * text box (with files) shows only for a supplement or your own answer; its
 * words stay in this tab's session when you leave. Same write and option
 * rules as the Needs You decision row (`recordDecision`); nothing is written
 * until a button or menu item is pressed, and a failure stays in the panel
 * with the words kept for a retry under the same key.
 */
export function useCardDecision({
  q,
  siblings,
  client,
  projectId,
  onSaved,
  busy = false,
}: {
  readonly q: DecisionView | undefined;
  /** C-917: the card's other questions waiting on you. */
  readonly siblings?: readonly SameCardDecisionView[];
  readonly client: CardiganClient;
  readonly projectId: string;
  readonly onSaved: () => void;
  /** Another card form is open: the write waits. */
  readonly busy?: boolean;
}):
  | {
      readonly body: ReactNode;
      readonly action: ReactNode;
      /** The emphasis action the dock (C-701) repeats; none to pick from. */
      readonly primary:
        | { readonly label: string; readonly disabled: boolean }
        | undefined;
    }
  | undefined {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  // C-917: the next question of the card takes the panel after an answer;
  // the feedback stays with the question it was about.
  const [feedbackFor, setFeedbackFor] = useState("");
  const sending = useRef(false);
  const keys = useRef(new Map<string, string>());
  const field = useRef<HTMLTextAreaElement>(null);
  const focusField = useRef(false);
  const suggestion = q?.suggestion;
  const fresh = suggestion && !suggestion.stale ? suggestion : undefined;
  const [reason, setReason] = usePrefilledReason(fresh);
  const { draft, update, clear } = useNextStepDraft(projectId, q?.id ?? "");
  const files = useResolutionFiles({
    client,
    projectId,
    cardId: q?.card_id,
    target: { kind: "decision", id: q?.id ?? "" },
    disabled: pending,
  });
  // A menu item that opens the text box hands it the focus.
  useEffect(() => {
    if (draft.mode !== "pick" && focusField.current) field.current?.focus();
  }, [draft.mode]);
  if (!decidableInCard(q)) return undefined;
  const choices = humanDecisionOptions(q.options).filter(
    (o) => o.key !== DECISION_OTHER_OPTION,
  );
  const recommended = recommendedOption(q);
  const returning =
    !!fresh &&
    recommended === fresh.option &&
    fresh.option === "request_changes" &&
    fresh.return_reason !== undefined;
  // A suggested return already has its words box (the reason); a second,
  // optional one would be lost on the main button, so there is none.
  const mode = returning && draft.mode === "note" ? "pick" : draft.mode;
  const other = mode === "other";
  const typed = draft.text;
  // Files go along whenever a text box shows them.
  const withFiles = mode !== "pick" || returning;
  const blocked = pending || busy || files.uploading;
  const formId = `card-decision-${q.id}`;
  const submit = async (option: string, quote: string) => {
    if (sending.current || blocked) return;
    if (option === DECISION_OTHER_OPTION && !quote.trim()) return;
    sending.current = true;
    const fileKey = withFiles ? files.key : [];
    const request = JSON.stringify([
      projectId,
      q.id,
      option,
      quote,
      ...(fileKey.length ? [fileKey] : []),
    ]);
    const key = keys.current.get(request) ?? crypto.randomUUID();
    keys.current.set(request, key);
    setPending(true);
    setError("");
    setMessage("");
    setFeedbackFor(q.id);
    try {
      // Files were uploaded to this decision when chosen.
      const attachments = withFiles ? await files.ensure() : [];
      await (attachments.length
        ? client.recordDecision(
            projectId,
            q.id,
            option,
            quote,
            key,
            false,
            undefined,
            undefined,
            undefined,
            attachments,
          )
        : client.recordDecision(projectId, q.id, option, quote, key));
      keys.current.delete(request);
      files.reset();
      clear();
      setMessage("已提交");
      onSaved();
    } catch (cause) {
      setError(describeDecisionWriteError(cause));
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  // The words go along with an option only as the supplement you opened.
  const quoteFor = (option: string) =>
    returning && option === recommended ? reason : mode === "note" ? typed : "";
  const label = (key: string) => decisionOption(q, key);
  const open = (next: "note" | "other") => {
    focusField.current = true;
    update({ mode: next });
  };
  const menu: MenuItem[] = [
    ...choices
      .filter((o) => o.key !== recommended)
      .map(
        (o): MenuItem => ({
          id: `option-${o.key}`,
          label: (
            <DecisionMenuOption
              label={label(o.key)}
              detail={optionDetail(q, o)}
            />
          ),
          disabled: blocked,
          onSelect: () => void submit(o.key, quoteFor(o.key)),
        }),
      ),
    ...(choices.length > (recommended ? 1 : 0)
      ? [{ id: "separator", kind: "separator" } as const]
      : []),
    ...(returning
      ? []
      : [
          mode === "note"
            ? {
                id: "no-note",
                label: CARD_DECISION_COPY.noNote,
                onSelect: () => update({ mode: "pick" }),
              }
            : {
                id: "note",
                label: CARD_DECISION_COPY.note,
                onSelect: () => open("note"),
              },
        ]),
    {
      id: "other",
      label: CARD_DECISION_COPY.other,
      onSelect: () => open("other"),
    },
  ];
  const menuButton = (
    <Menu
      label={CARD_DECISION_COPY.more}
      onCloseAutoFocus={(event) => {
        // The text box just opened takes the focus.
        if (!focusField.current) return;
        focusField.current = false;
        event.preventDefault();
        field.current?.focus();
      }}
      trigger={
        recommended ? (
          <MoreButton
            label={CARD_DECISION_COPY.more}
            size="regular"
            variant="default"
            disabled={blocked}
          />
        ) : (
          <Button size="regular" disabled={blocked}>
            {CARD_DECISION_COPY.choose}
            <ChevronDownIcon aria-hidden="true" />
          </Button>
        )
      }
      items={menu}
    />
  );
  const recommendedDetail = (key: string) => {
    const o = choices.find((choice) => choice.key === key);
    return o && optionDetail(q, o);
  };
  const primaryLabel = other
    ? CARD_DECISION_COPY.submit
    : recommended && label(recommended);
  const primaryButton = primaryLabel && (
    <Button
      type="submit"
      form={formId}
      size="regular"
      variant="emphasis"
      disabled={blocked}
    >
      <ButtonLabel>{primaryLabel}</ButtonLabel>
    </Button>
  );
  const action = other ? (
    <>
      {primaryButton}
      <Button
        size="regular"
        disabled={pending}
        onClick={() => update({ mode: "pick" })}
      >
        {CARD_DECISION_COPY.cancel}
      </Button>
    </>
  ) : (
    <>
      {recommended && primaryButton && (
        <Tooltip
          content={
            fresh && recommended === fresh.option
              ? SUGGESTION_COPY.line(label(recommended), fresh.rationale)
              : CARD_DECISION_COPY.recommended(
                  label(recommended),
                  recommendedDetail(recommended),
                )
          }
        >
          {primaryButton}
        </Tooltip>
      )}
      {menuButton}
    </>
  );
  const form = (
    <DetailChoiceForm
      id={formId}
      aria-label={`拍板 ${q.id}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (other) void submit(DECISION_OTHER_OPTION, typed);
        else if (recommended) void submit(recommended, quoteFor(recommended));
      }}
    >
      {/* An expired or overtaken suggestion: shown, the human picks. */}
      {suggestion && !recommended && (
        <DetailNextStepLine>
          <span>
            {SUGGESTION_COPY.line(
              label(suggestion.option),
              suggestion.rationale,
            )}
          </span>
          {suggestion.stale && (
            <StatusTag status="superseded" label={SUGGESTION_COPY.stale} />
          )}
          {!suggestion.stale && suggestion.progress && (
            <span>{SUGGESTION_COPY.progress(suggestion.progress.count)}</span>
          )}
        </DetailNextStepLine>
      )}
      {returning && !other && (
        <DetailChoiceField
          label={SUGGESTION_COPY.returnReason}
          htmlFor={`${formId}-reason`}
        >
          <Textarea
            id={`${formId}-reason`}
            aria-label={`${q.id} 建议的退回原因`}
            value={reason}
            disabled={pending}
            submitShortcut
            placeholder={files.placeholder}
            onChange={(event) => setReason(event.target.value)}
            onFiles={files.onFiles}
          />
        </DetailChoiceField>
      )}
      {mode !== "pick" && (
        <DetailChoiceField
          label={
            other
              ? "你的决定（必填，会作为你的原话记录）"
              : "补充说明（可选，会作为你的原话记录）"
          }
          htmlFor={`${formId}-words`}
        >
          <Textarea
            ref={field}
            id={`${formId}-words`}
            required={other}
            aria-label={other ? `${q.id} 你的决定` : `${q.id} 补充说明`}
            value={typed}
            disabled={pending}
            submitShortcut={other || recommended ? true : undefined}
            placeholder={files.placeholder}
            onChange={(event) => update({ text: event.target.value })}
            onFiles={files.onFiles}
          />
        </DetailChoiceField>
      )}
      {withFiles && files.node}
      <DetailNextStepFeedback>
        <RequestFeedback
          interactive
          pending={pending}
          pendingMessage="提交中…"
          error={feedbackFor === q.id ? error : ""}
          message={feedbackFor === q.id ? message : ""}
        />
      </DetailNextStepFeedback>
    </DetailChoiceForm>
  );
  const body = (
    <DecisionBrief
      decision={q}
      projectId={projectId}
      question
      folded
      siblings={siblings}
    >
      {form}
    </DecisionBrief>
  );
  return {
    body,
    action,
    primary: primaryLabel
      ? { label: primaryLabel, disabled: blocked }
      : undefined,
  };
}
