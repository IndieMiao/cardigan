import {
  DECISION_OTHER_OPTION,
  humanDecisionOptions,
  isHumanDecider,
} from "@cardigan/domain";
import { type ReactNode, useRef, useState } from "react";
import {
  type CardiganClient,
  type DecisionView,
  describeDecisionWriteError,
  type SameCardDecisionView,
} from "../api.js";
import { decisionOption } from "../decision-labels.js";
import { SUGGESTION_COPY } from "../suggestion-copy.js";
import { DecisionBrief, DecisionChoices } from "./DecisionBrief.js";
import { usePrefilledReason } from "./DecisionSuggestion.js";
import { StatusTag } from "./Foundation.js";
import {
  DetailChoiceField,
  DetailChoiceForm,
  DetailChoiceTag,
  DetailNextStepFeedback,
  DetailNextStepLine,
} from "./layout/CardDetailLayout.js";
import { RequestFeedback } from "./RequestFeedback.js";
import { useResolutionFiles } from "./ResolutionFiles.js";
import { Button } from "./ui/button.js";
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
 * C-698: answer a decision inside “下一步”: every option plus the system
 * “其他（自己填写）” (C-682), a fresh suggestion preselected, “确认选择”
 * submits. Same write and option rules as the Needs You decision row
 * (`recordDecision`); nothing is written until the button is pressed, and a
 * failure stays in the panel with the selection kept.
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
      /** The confirm button is disabled; the dock (C-701) mirrors it. */
      readonly disabled: boolean;
    }
  | undefined {
  const [picked, setPicked] = useState<{ id: string; option: string }>();
  const [words, setWords] = useState<{ id: string; text: string }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  // C-917: the next question of the card takes the panel after an answer;
  // the feedback stays with the question it was about.
  const [feedbackFor, setFeedbackFor] = useState("");
  const sending = useRef(false);
  const keys = useRef(new Map<string, string>());
  const suggestion = q?.suggestion;
  const fresh = suggestion && !suggestion.stale ? suggestion : undefined;
  const [reason, setReason] = usePrefilledReason(fresh);
  const files = useResolutionFiles({
    client,
    projectId,
    cardId: q?.card_id,
    target: { kind: "decision", id: q?.id ?? "" },
    disabled: pending,
  });
  if (!decidableInCard(q)) return undefined;
  const options = humanDecisionOptions(q.options);
  const known = (key: string | undefined) =>
    !!key && options.some((o) => o.key === key);
  // A fresh suggestion without newer progress is the default; with progress
  // or a stale suggestion the human picks.
  const preset =
    fresh && !fresh.progress && known(fresh.option) ? fresh.option : "";
  const selected =
    picked?.id === q.id && known(picked.option) ? picked.option : preset;
  const other = selected === DECISION_OTHER_OPTION;
  const returning =
    !!fresh &&
    selected === fresh.option &&
    fresh.option === "request_changes" &&
    fresh.return_reason !== undefined;
  // C-900: one field: the decision for “其他”, words added to any other
  // option; a suggested return keeps its own reason field instead.
  const typed = words?.id === q.id ? words.text : "";
  const quote = returning ? reason : typed;
  const formId = `card-decision-${q.id}`;
  const submit = async () => {
    if (sending.current || !selected || (other && !quote.trim())) return;
    if (files.uploading) return;
    sending.current = true;
    const request = JSON.stringify([
      projectId,
      q.id,
      selected,
      quote,
      ...(files.key.length ? [files.key] : []),
    ]);
    const key = keys.current.get(request) ?? crypto.randomUUID();
    keys.current.set(request, key);
    setPending(true);
    setError("");
    setMessage("");
    setFeedbackFor(q.id);
    try {
      // Files were uploaded to this decision when chosen.
      const attachments = await files.ensure();
      await (attachments.length
        ? client.recordDecision(
            projectId,
            q.id,
            selected,
            quote,
            key,
            false,
            undefined,
            undefined,
            undefined,
            attachments,
          )
        : client.recordDecision(projectId, q.id, selected, quote, key));
      keys.current.delete(request);
      files.reset();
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
  const form = (
    <DetailChoiceForm
      id={formId}
      aria-label={`拍板 ${q.id}`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DecisionChoices
        q={q}
        options={options}
        name={`card-decision-${q.id}`}
        selected={selected}
        onSelect={(option) => setPicked({ id: q.id, option })}
        disabled={pending}
        tag={(key) =>
          suggestion?.option === key ? (
            <DetailChoiceTag>建议</DetailChoiceTag>
          ) : (
            !suggestion &&
            q.recommended === key && <DetailChoiceTag>推荐</DetailChoiceTag>
          )
        }
      />
      {suggestion && (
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
      {!returning && (
        <DetailChoiceField
          label={
            other
              ? "你的决定（必填，会作为你的原话记录）"
              : "补充说明（可选，会作为你的原话记录）"
          }
          htmlFor={`${formId}-words`}
        >
          <Textarea
            id={`${formId}-words`}
            required={other}
            aria-label={other ? `${q.id} 你的决定` : `${q.id} 补充说明`}
            value={typed}
            disabled={pending}
            submitShortcut
            placeholder={files.placeholder}
            onChange={(event) =>
              setWords({ id: q.id, text: event.target.value })
            }
            onFiles={files.onFiles}
          />
        </DetailChoiceField>
      )}
      {returning && (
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
      {files.node}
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
      siblings={siblings}
    >
      {form}
    </DecisionBrief>
  );
  const disabled = pending || busy || files.uploading || !selected;
  const action = (
    <Button
      type="submit"
      form={formId}
      size="regular"
      variant="emphasis"
      disabled={disabled}
    >
      确认选择
    </Button>
  );
  return { body, action, disabled };
}
