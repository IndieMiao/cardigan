import {
  DECISION_OTHER_OPTION,
  type DecisionCategory,
  highRiskCategories,
} from "@cardigan/domain";
import { type ReactNode, useId, useState } from "react";
import type {
  DecisionView,
  ExperimentReviewView,
  SameCardDecisionView,
} from "../api.js";
import {
  categoryLabels,
  decisionOption,
  decisionOptionNote,
  decisionTitle,
} from "../decision-labels.js";
import { noRisk, PLAIN_SUMMARY_COPY } from "../plain-summary-copy.js";
import { routeHash } from "../route.js";
import { DecisionAttachments } from "./DecisionAttachments.js";
import { DecisionStaleTag, SameCardDecisions } from "./DecisionBrief.js";
import { DecisionRouting } from "./DecisionRouting.js";
import { IdBadge } from "./IdTag.js";
import { DecisionBriefMore } from "./layout/DecisionBriefLayout.js";
import {
  DecisionPanelBadge,
  DecisionPanelChanges,
  DecisionPanelChangesLine,
  DecisionPanelCriteria,
  DecisionPanelDetails,
  DecisionPanelFiles,
  DecisionPanelFlagNote,
  DecisionPanelFlags,
  DecisionPanelOption,
  DecisionPanelOptions,
  DecisionPanelQuestion,
  DecisionPanelSummary,
} from "./layout/DecisionPanelLayout.js";
import { Markdown } from "./Operations.js";
import { Button } from "./ui/button.js";

type Option = DecisionView["options"][number];

/** C-1069: the panel's words; tests read them from here. */
export const DECISION_PANEL_COPY = {
  head: "等你拍板",
  options: "选项",
  legend: "选择方案",
  submit: "提交",
  note: "补充意见",
  more: "更多操作",
  recommended: "推荐",
  recommendedFlag: (title: string) => `推荐：${title}`,
  pmRecommendedFlag: (title: string) => `PM 推荐：${title}`,
  /** C-1112: an experiment version's changes, the row under 改了什么. */
  changes: {
    term: "改动",
    none: "没有代码改动",
    unlisted: "有代码改动",
    files: (count: number) => `改了 ${count} 个文件`,
    assets: (count: number) => `素材 ${count} 个：`,
    more: (count: number) => `另有 ${count} 个未列出`,
    expand: (count: number) => `展开全部 ${count} 个`,
    collapse: "收起",
  },
  risk: { low: "风险低", medium: "风险中", high: "风险高" },
  criteria: (count: number) => `验收标准 ${count}`,
  noteLabel: "补充说明（可选，会作为你的原话记录）",
  otherLabel: "你的决定（必填，会作为你的原话记录）",
} as const;

/** The longest text before “：” that still reads as an option's title. */
const TITLE_MAX = 24;

/**
 * C-1069: an option as title, description and impact. Options store one
 * description: the part before its first “：” (at most 24 characters) is
 * the title and the rest the description; without one the whole text is the
 * title. Fixed names (review limits, reworks) keep their stored text as the
 * description. The system “其他” is a title only.
 */
export function optionParts(
  q: Pick<DecisionView, "trigger" | "options">,
  o: Option,
): {
  readonly title: string;
  readonly description?: string;
  readonly impact?: string;
} {
  const title = decisionOption(q, o.key);
  if (o.key === DECISION_OTHER_OPTION) return { title };
  const impact = o.impact?.trim() ? { impact: o.impact } : {};
  const note = decisionOptionNote(q, o.key);
  if (note) return { title, description: note, ...impact };
  const at = title.indexOf("：");
  const rest = at > 0 ? title.slice(at + 1).trim() : "";
  if (at > 0 && at <= TITLE_MAX && rest)
    return { title: title.slice(0, at), description: rest, ...impact };
  return { title, ...impact };
}

/**
 * C-1112: an option as the 推荐 badge names it: its title, with its
 * description in brackets when another option has the same title (“采纳
 * （从主线重做）” beside “采纳（直接转正）”).
 */
export function recommendedName(
  q: Pick<DecisionView, "trigger" | "options">,
  o: Option,
): string {
  const parts = optionParts(q, o);
  const shared = q.options.some(
    (other) =>
      other.key !== o.key && optionParts(q, other).title === parts.title,
  );
  return shared && parts.description
    ? `${parts.title}（${parts.description}）`
    : parts.title;
}

/**
 * C-1069: the option the panel marks 推荐: the raiser's current suggestion,
 * else their recommendation. Display only; nothing is chosen for you.
 */
export function recommendedKey(
  q: Pick<DecisionView, "options" | "recommended" | "suggestion">,
): string | undefined {
  const known = (key: string | undefined) =>
    !!key &&
    key !== DECISION_OTHER_OPTION &&
    q.options.some((o) => o.key === key);
  const suggested = q.suggestion;
  if (suggested && !suggested.stale && known(suggested.option))
    return suggested.option;
  return known(q.recommended) ? q.recommended : undefined;
}

/**
 * C-1069: high for the categories only a person may decide (spending,
 * accounts, credentials, deleting data, publishing); medium when the plain
 * summary names a risk; low when it says “无”. Older decisions without a
 * plain summary have no level.
 */
export function decisionRisk(
  q: Pick<DecisionView, "plain_summary"> & { readonly category?: string },
): "low" | "medium" | "high" | undefined {
  if (highRiskCategories.includes(q.category as DecisionCategory))
    return "high";
  if (!q.plain_summary) return undefined;
  return noRisk(q.plain_summary.risk) ? "low" : "medium";
}

/** C-1112: the files (and assets) listed before 展开全部. */
export const CHANGES_SHOWN = 10;

const fileName = (path: string) =>
  path.slice(path.lastIndexOf("/") + 1) || path;

/**
 * C-1112: what an experiment version changed against its start: “没有代码
 * 改动”, or “改了 N 个文件” with the first 10 paths, then its assets by name
 * (“素材 n 个：…”). 展开全部 shows every listed file and asset; files past
 * the host's list limit are only counted.
 */
export function ExperimentChanges({
  changes,
}: {
  readonly changes: ExperimentReviewView["changes"];
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const copy = DECISION_PANEL_COPY.changes;
  if (!changes.code_changed) return copy.none;
  const count = changes.file_count;
  if (count === undefined) return copy.unlisted;
  const files = changes.files ?? [];
  const assets = changes.assets ?? [];
  const foldable =
    files.length > CHANGES_SHOWN || assets.length > CHANGES_SHOWN;
  const all = open || !foldable;
  const shownAssets = all ? assets : assets.slice(0, CHANGES_SHOWN);
  return (
    <DecisionPanelChanges>
      <DecisionPanelChangesLine>
        <span>{copy.files(count)}</span>
        {foldable && (
          <Button
            variant="link"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          >
            {open ? copy.collapse : copy.expand(files.length)}
          </Button>
        )}
      </DecisionPanelChangesLine>
      {files.length > 0 && (
        <DecisionPanelFiles id={id}>
          {(all ? files : files.slice(0, CHANGES_SHOWN)).map((f) => (
            <li key={f.path}>{f.path}</li>
          ))}
        </DecisionPanelFiles>
      )}
      {all && count > files.length && (
        <DecisionPanelChangesLine>
          {copy.more(count - files.length)}
        </DecisionPanelChangesLine>
      )}
      {assets.length > 0 && (
        <DecisionPanelChangesLine>
          <span>
            {copy.assets(assets.length)}
            {shownAssets.map((f) => fileName(f.path)).join("、")}
            {shownAssets.length < assets.length && " …"}
          </span>
        </DecisionPanelChangesLine>
      )}
    </DecisionPanelChanges>
  );
}

/**
 * C-1069: the reading half of a decision: what to confirm, the risk level,
 * the high-risk category and the recommendation, the plain summary, the
 * attachments, then 详细信息 (open): the background, the acceptance criteria,
 * who must decide and what a place passes in `details`.
 */
export function DecisionRead({
  decision,
  projectId,
  head,
  question = true,
  siblings = [],
  details,
  children,
}: {
  readonly decision: DecisionView & { readonly category?: string };
  readonly projectId: string;
  /** The panel's own title (“等你拍板 Q-n”) where nothing above names it. */
  readonly head?: ReactNode;
  /** Off where the surrounding row already shows the question. */
  readonly question?: boolean;
  readonly siblings?: readonly SameCardDecisionView[] | undefined;
  readonly details?: ReactNode;
  /** Lines under the head (checks running on the card). */
  readonly children?: ReactNode;
}) {
  const cardId = decision.card_id;
  const omitted = decision.attachments_omitted ?? 0;
  const criteria = decision.acceptance_criteria_snapshot ?? [];
  const context = decision.context?.trim() ? decision.context : undefined;
  const routed =
    !!decision.human_required_reason ||
    (decision.decider === "role:pm" && !!decision.delegation_authority);
  const risk = decisionRisk(decision);
  const category =
    decision.category &&
    highRiskCategories.includes(decision.category as DecisionCategory)
      ? categoryLabels[decision.category]
      : undefined;
  const recommended = recommendedKey(decision);
  const recommendedOption = decision.options.find((o) => o.key === recommended);
  const summary = decision.plain_summary;
  const experiment = decision.experiment_review;
  // C-1112: the reason goes with the badge only when it names that option.
  const why =
    experiment && experiment.recommendation.option === recommended
      ? experiment.recommendation
      : undefined;
  const changesRow = experiment && {
    term: DECISION_PANEL_COPY.changes.term,
    text: <ExperimentChanges changes={experiment.changes} />,
  };
  const detailed = context || criteria.length > 0 || routed || details;
  return (
    <>
      {head}
      {children}
      {question && (
        <DecisionPanelQuestion>{decisionTitle(decision)}</DecisionPanelQuestion>
      )}
      {(risk || category || recommendedOption) && (
        <DecisionPanelFlags>
          {risk && (
            <DecisionPanelBadge tone={risk}>
              {DECISION_PANEL_COPY.risk[risk]}
            </DecisionPanelBadge>
          )}
          {category && (
            <DecisionPanelBadge tone="category">{category}</DecisionPanelBadge>
          )}
          {recommendedOption && (
            <DecisionPanelBadge tone="recommended">
              {(why?.source === "pm"
                ? DECISION_PANEL_COPY.pmRecommendedFlag
                : DECISION_PANEL_COPY.recommendedFlag)(
                recommendedName(decision, recommendedOption),
              )}
            </DecisionPanelBadge>
          )}
          {recommendedOption && why?.reason.trim() && (
            <DecisionPanelFlagNote>{why.reason}</DecisionPanelFlagNote>
          )}
        </DecisionPanelFlags>
      )}
      {decision.possibly_stale && (
        <DecisionPanelFlags>
          <DecisionStaleTag />
          <IdBadge id={decision.possibly_stale.decision_id} />
        </DecisionPanelFlags>
      )}
      <SameCardDecisions items={siblings} />
      {summary ? (
        <DecisionPanelSummary
          label={`${decision.id} ${PLAIN_SUMMARY_COPY.region}`}
          rows={[
            { term: PLAIN_SUMMARY_COPY.changed, text: summary.changed },
            ...(changesRow ? [changesRow] : []),
            { term: PLAIN_SUMMARY_COPY.impact, text: summary.impact },
            {
              term: PLAIN_SUMMARY_COPY.risk,
              text: summary.risk,
              tone: risk !== "low" && !noRisk(summary.risk) ? risk : undefined,
            },
          ]}
        />
      ) : (
        changesRow && (
          <DecisionPanelSummary
            label={`${decision.id} ${PLAIN_SUMMARY_COPY.region}`}
            rows={[changesRow]}
          />
        )
      )}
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
      {detailed && (
        <DecisionPanelDetails
          title={[
            PLAIN_SUMMARY_COPY.details,
            criteria.length > 0 &&
              DECISION_PANEL_COPY.criteria(criteria.length),
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          {context && <Markdown body={context} />}
          {criteria.length > 0 && (
            <DecisionPanelCriteria>
              {criteria.map((text, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a frozen snapshot; equal criteria may repeat.
                <li key={i}>{text}</li>
              ))}
            </DecisionPanelCriteria>
          )}
          {routed && <DecisionRouting decision={decision} />}
          {details}
        </DecisionPanelDetails>
      )}
    </>
  );
}

/**
 * C-1069: every option in full, in the raiser's order: title with 推荐 on
 * the recommended one, the whole description, then the impact. Nothing is
 * folded, cut or moved because another option is recommended.
 */
export function DecisionOptionRows({
  q,
  options,
  name,
  selected,
  onSelect,
  recommended,
  describe,
  legend = DECISION_PANEL_COPY.legend,
  disabled,
  focus = false,
}: {
  readonly q: Pick<DecisionView, "trigger" | "options">;
  readonly options: readonly Option[];
  readonly name: string;
  readonly selected: string;
  readonly onSelect: (key: string) => void;
  readonly recommended: string | undefined;
  /** Replaces the description of an option. */
  readonly describe?: (option: Option) => string | undefined;
  readonly legend?: string;
  readonly disabled?: boolean;
  /** Needs You: “处理” lands on these options. */
  readonly focus?: boolean;
}) {
  return (
    <DecisionPanelOptions
      legend={legend}
      disabled={disabled}
      {...(focus ? { "data-needs-focus": "" } : {})}
    >
      {options.map((o) => {
        const parts = optionParts(q, o);
        return (
          <DecisionPanelOption
            key={o.key}
            name={name}
            value={o.key}
            checked={selected === o.key}
            onChange={() => onSelect(o.key)}
            title={parts.title}
            tags={
              recommended === o.key && (
                <DecisionPanelBadge tone="recommended">
                  {DECISION_PANEL_COPY.recommended}
                </DecisionPanelBadge>
              )
            }
            description={describe?.(o) ?? parts.description}
            impact={parts.impact}
          />
        );
      })}
    </DecisionPanelOptions>
  );
}
