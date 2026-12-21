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
} from "../api.js";
import { decisionOption } from "../decision-labels.js";
import { useNextStepDraft } from "../next-step-drafts.js";
import { SUGGESTION_COPY } from "../suggestion-copy.js";
import {
  DECISION_PANEL_COPY,
  DecisionOptionRows,
  recommendedKey,
} from "./DecisionPanel.js";
import { usePrefilledReason } from "./DecisionSuggestion.js";
import { StatusTag } from "./Foundation.js";
import {
  DecisionPanelChoose,
  DecisionPanelField,
  DecisionPanelFooter,
  DecisionPanelLine,
} from "./layout/DecisionPanelLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { useResolutionFiles } from "./ResolutionFiles.js";
import { Button } from "./ui/button.js";
import { NoteIcon } from "./ui/icons.js";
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

/** C-1036: the button and menu names of a human action's panel. */
export const CARD_DECISION_COPY = {
  more: "其它选项",
  note: "加补充说明…",
  noNote: "不加补充说明",
  other: `${decisionOtherOption.description}…`,
  cancel: "取消",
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
 * C-1069 (C-698, C-900, C-1036): answer a decision inside “下一步” as the
 * C-1068 panel's right column: every option in full (推荐 only marks one),
 * “补充意见” opening the words and files, “其他（自己填写）” requiring them,
 * and 提交 once an option is chosen. The choice is local and lost on leaving;
 * the words stay in this tab's session. Same write and option rules as the
 * Needs You decision row (`recordDecision`); a failure stays in the panel
 * with the choice and words kept for a retry under the same key.
 */
export function useCardDecision({
  q,
  client,
  projectId,
  onSaved,
  busy = false,
  extra,
}: {
  readonly q: DecisionView | undefined;
  readonly client: CardiganClient;
  readonly projectId: string;
  readonly onSaved: () => void;
  /** Another card form is open: the write waits. */
  readonly busy?: boolean;
  /** Card actions that stay reachable beside 补充意见 (标记完成). */
  readonly extra?: ReactNode;
}):
  | {
      readonly choose: ReactNode;
      readonly footer: ReactNode;
      /** The emphasis action the dock (C-701) repeats. */
      readonly primary: { readonly label: string; readonly disabled: boolean };
    }
  | undefined {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  // C-917: the next question of the card takes the panel after an answer;
  // the feedback and the choice stay with the question they were about.
  const [feedbackFor, setFeedbackFor] = useState("");
  const [choice, setChoice] = useState({ id: "", option: "" });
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
  const selected = choice.id === q?.id ? choice.option : "";
  const other = selected === DECISION_OTHER_OPTION;
  const noted = draft.mode !== "pick";
  // An opened box takes the focus.
  useEffect(() => {
    if (!focusField.current) return;
    focusField.current = false;
    field.current?.focus();
  });
  if (!decidableInCard(q)) return undefined;
  const choices = humanDecisionOptions(q.options);
  const recommended = recommendedKey(q);
  // A suggested return carries its reason as the words; no second box.
  const returning =
    !!fresh &&
    selected === fresh.option &&
    fresh.option === "request_changes" &&
    fresh.return_reason !== undefined;
  const words = other || (noted && !returning);
  const typed = draft.text;
  const quote = returning ? reason : words ? typed : "";
  const withFiles = words || returning;
  const blocked = pending || busy || files.uploading;
  const ready = !!selected && !blocked && (!other || !!typed.trim());
  const formId = `card-decision-${q.id}`;
  const submit = async () => {
    if (sending.current || !ready) return;
    sending.current = true;
    const option = selected;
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
  const label = (key: string) => decisionOption(q, key);
  const pick = (option: string) => {
    if (option === DECISION_OTHER_OPTION && option !== selected)
      focusField.current = true;
    setChoice({ id: q.id, option });
  };
  const toggleNote = () => {
    focusField.current = !noted;
    update({ mode: noted ? "pick" : "note" });
  };
  const choose = (
    <DecisionPanelChoose
      id={formId}
      aria-label={`拍板 ${q.id}`}
      title={DECISION_PANEL_COPY.options}
      count={q.options.filter((o) => o.key !== DECISION_OTHER_OPTION).length}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {/* The raiser's suggestion with its reason; an old one is marked. */}
      {suggestion && (
        <DecisionPanelLine>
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
        </DecisionPanelLine>
      )}
      <DecisionOptionRows
        q={q}
        options={choices}
        name={formId}
        selected={selected}
        onSelect={pick}
        recommended={recommended}
        disabled={pending}
      />
      {returning && (
        <DecisionPanelField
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
        </DecisionPanelField>
      )}
      {words && (
        <DecisionPanelField
          label={
            other
              ? DECISION_PANEL_COPY.otherLabel
              : DECISION_PANEL_COPY.noteLabel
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
            submitShortcut
            placeholder={files.placeholder}
            onChange={(event) => update({ text: event.target.value })}
            onFiles={files.onFiles}
          />
        </DecisionPanelField>
      )}
      {withFiles && files.node}
    </DecisionPanelChoose>
  );
  const footer = (
    <DecisionPanelFooter
      feedback={
        <RequestFeedback
          interactive
          pending={pending}
          pendingMessage="提交中…"
          error={feedbackFor === q.id ? error : ""}
          message={feedbackFor === q.id ? message : ""}
        />
      }
      start={
        <>
          {!other && !returning && (
            <Button
              variant="ghost"
              aria-expanded={noted}
              data-decision-note=""
              onClick={toggleNote}
            >
              <NoteIcon aria-hidden="true" />
              {DECISION_PANEL_COPY.note}
            </Button>
          )}
          {extra}
        </>
      }
      end={
        <Button
          type="submit"
          form={formId}
          size="regular"
          variant="emphasis"
          disabled={!ready}
        >
          {DECISION_PANEL_COPY.submit}
        </Button>
      }
    />
  );
  return {
    choose,
    footer,
    primary: { label: DECISION_PANEL_COPY.submit, disabled: !ready },
  };
}
