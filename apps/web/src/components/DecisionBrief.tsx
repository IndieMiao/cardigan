import { DECISION_OTHER_OPTION } from "@cardigan/domain";
import type { ReactNode } from "react";
import type { DecisionView, SameCardDecisionView } from "../api.js";
import {
  decisionOption,
  decisionOptionNote,
  decisionTitle,
} from "../decision-labels.js";
import { PLAIN_SUMMARY_COPY } from "../plain-summary-copy.js";
import { routeHash } from "../route.js";
import { DecisionAttachments } from "./DecisionAttachments.js";
import { DecisionRouting } from "./DecisionRouting.js";
import { EmployeeIdentity } from "./EmployeeIdentity.js";
import { StatusTag } from "./Foundation.js";
import { IdBadge } from "./IdTag.js";
import { DetailChoice, DetailChoices } from "./layout/CardDetailLayout.js";
import {
  DecisionBriefCriteria,
  DecisionBriefDetails,
  DecisionBriefFlags,
  DecisionBriefLayout,
  DecisionBriefMore,
  DecisionBriefOption,
  DecisionBriefOptions,
  DecisionBriefPart,
  DecisionBriefQuestion,
  DecisionBriefSibling,
  DecisionBriefSiblings,
} from "./layout/DecisionBriefLayout.js";
import { Markdown } from "./Operations.js";
import { PlainSummary } from "./PlainSummary.js";

type Option = DecisionView["options"][number];

/**
 * C-810: one decision as Needs You, the card's “下一步” and the timeline all
 * show it. First what to confirm, the attachments as thumbnails, the
 * acceptance criteria and the plain summary; then the options (`children`);
 * last 详细信息, holding who must decide and why, routing, the secondary facts
 * a place passes in `details` and the original context with its internal
 * numbers.
 */
export function DecisionBrief({
  decision,
  projectId,
  question = false,
  siblings = [],
  details,
  folded = false,
  children,
}: {
  readonly decision: DecisionView;
  readonly projectId: string;
  /** Show the question; off where the surrounding row already titles it. */
  readonly question?: boolean;
  /**
   * C-1036: the attachments and acceptance criteria move into 详细信息
   * (closed), which names how many of each it holds.
   */
  readonly folded?: boolean;
  /** C-917: the card's other questions waiting on you. */
  readonly siblings?: readonly SameCardDecisionView[] | undefined;
  readonly details?: ReactNode;
  readonly children?: ReactNode;
}) {
  const cardId = decision.card_id;
  const omitted = decision.attachments_omitted ?? 0;
  const criteria = decision.acceptance_criteria_snapshot ?? [];
  const context = decision.context?.trim() ? decision.context : undefined;
  const routed =
    !!decision.human_required_reason ||
    (decision.decider === "role:pm" && !!decision.delegation_authority);
  const attachmentCount = (decision.attachments?.length ?? 0) + omitted;
  const evidence = (
    <>
      <DecisionAttachments
        attachments={decision.attachments}
        flow={false}
        more={
          omitted > 0 &&
          (cardId ? (
            <DecisionBriefMore
              href={routeHash({
                kind: "card",
                projectId,
                cardId,
                anchor: `card-${cardId}-attachments`,
              })}
            >
              还有 {omitted} 个
            </DecisionBriefMore>
          ) : (
            <span>还有 {omitted} 个</span>
          ))
        }
      />
      {criteria.length > 0 && (
        <DecisionBriefPart title="验收标准">
          <DecisionBriefCriteria>
            {criteria.map((text, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a frozen snapshot; equal criteria may repeat.
              <li key={i}>{text}</li>
            ))}
          </DecisionBriefCriteria>
        </DecisionBriefPart>
      )}
    </>
  );
  const foldedCounts = folded
    ? [
        attachmentCount > 0 && `附件 ${attachmentCount}`,
        criteria.length > 0 && `验收标准 ${criteria.length}`,
      ].filter(Boolean)
    : [];
  const fold = routed || details || context || foldedCounts.length > 0;
  return (
    <DecisionBriefLayout aria-label={`拍板内容 ${decision.id}`}>
      {question && (
        <DecisionBriefQuestion>{decisionTitle(decision)}</DecisionBriefQuestion>
      )}
      {decision.possibly_stale && (
        <DecisionBriefFlags>
          <DecisionStaleTag />
          <IdBadge id={decision.possibly_stale.decision_id} />
        </DecisionBriefFlags>
      )}
      <SameCardDecisions items={siblings} />
      {!folded && evidence}
      <PlainSummary id={decision.id} summary={decision.plain_summary} />
      {children}
      {fold && (
        <DecisionBriefDetails
          summary={[PLAIN_SUMMARY_COPY.details, ...foldedCounts].join(" · ")}
        >
          {folded && evidence}
          {routed && <DecisionRouting decision={decision} />}
          {details}
          {context && <Markdown body={context} />}
        </DecisionBriefDetails>
      )}
    </DecisionBriefLayout>
  );
}

/** C-917: the owner answered another question of this card since. */
export function DecisionStaleTag() {
  return <StatusTag status="superseded" label={DECISION_STALE_LABEL} />;
}
export const DECISION_STALE_LABEL = "同卡有新答复，内容可能过时";
/** C-917: “本卡还有 N 条待你拍板”. */
export const sameCardPendingLabel = (count: number) =>
  `本卡还有 ${count} 条待你拍板`;

/** C-917: the card's other questions waiting on you, each with its raiser. */
function SameCardDecisions({
  items,
}: {
  readonly items: readonly SameCardDecisionView[];
}) {
  if (!items.length) return null;
  return (
    <DecisionBriefPart title={sameCardPendingLabel(items.length)}>
      <DecisionBriefSiblings aria-label="本卡其它待拍板">
        {items.map((item) => (
          <DecisionBriefSibling
            key={item.id}
            tags={item.possibly_stale ? <DecisionStaleTag /> : undefined}
            label={
              <>
                <IdBadge id={item.id} />
                {item.question}
              </>
            }
            detail={
              <>
                发起方{" "}
                <EmployeeIdentity {...item} showTitle={false} avatarSize={24} />
              </>
            }
          />
        ))}
      </DecisionBriefSiblings>
    </DecisionBriefPart>
  );
}

/** The detail line of an option: a fixed name's stored text, then the impact. */
export function optionDetail(
  q: Pick<DecisionView, "trigger" | "options">,
  o: Option,
) {
  if (o.key === DECISION_OTHER_OPTION) return undefined;
  return (
    [decisionOptionNote(q, o.key), o.impact].filter(Boolean).join("；") ||
    undefined
  );
}

/**
 * C-810: the options answered in place (Needs You, “下一步”), by their
 * Chinese names; the stored keys are never shown.
 */
export function DecisionChoices({
  q,
  options,
  name,
  selected,
  onSelect,
  tag,
  detail,
  legend = "选择方案",
  disabled,
  focus = false,
}: {
  readonly q: Pick<DecisionView, "trigger" | "options">;
  readonly options: readonly Option[];
  readonly name: string;
  readonly selected: string;
  readonly onSelect: (key: string) => void;
  readonly tag?: (key: string) => ReactNode;
  /** Replaces the default detail line of an option. */
  readonly detail?: (option: Option) => string | undefined;
  readonly legend?: string;
  readonly disabled?: boolean;
  /** Needs You: “处理” lands on these options. */
  readonly focus?: boolean;
}) {
  return (
    <DetailChoices
      legend={legend}
      disabled={disabled}
      {...(focus ? { "data-needs-focus": "" } : {})}
    >
      {options.map((o) => (
        <DetailChoice
          key={o.key}
          name={name}
          value={o.key}
          checked={selected === o.key}
          onChange={() => onSelect(o.key)}
          label={decisionOption(q, o.key)}
          tags={tag?.(o.key)}
          detail={detail?.(o) ?? optionDetail(q, o)}
        />
      ))}
    </DetailChoices>
  );
}

/** C-810: the options where the decision is not answered (timeline). */
export function DecisionOptionList({
  q,
  tag,
}: {
  readonly q: Pick<DecisionView, "trigger" | "options">;
  readonly tag?: (key: string) => ReactNode;
}) {
  return (
    <DecisionBriefOptions aria-label="选项">
      {q.options.map((o) => (
        <DecisionBriefOption
          key={o.key}
          label={decisionOption(q, o.key)}
          tags={tag?.(o.key)}
          detail={optionDetail(q, o)}
        />
      ))}
    </DecisionBriefOptions>
  );
}
