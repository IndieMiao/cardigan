import { type ComponentProps, forwardRef, type ReactNode, useId } from "react";
import { ArrowRightIcon, DecisionIcon } from "../ui/icons.js";
import styles from "./DecisionPanelLayout.module.css";

/**
 * C-1069 (C-1068 plan B): a decision to answer, read on the left and chosen
 * on the right. From a 900px wide panel the two sit side by side (60/40, the
 * right on `--surface-muted`, the footer under the options); narrower, the
 * options and then the footer follow the reading part in one column. The
 * footer belongs to the whole panel, so it stays at the bottom of the
 * viewport while any part of a long panel is in view. `mine` (the card's
 * “下一步”) draws the --status-wait border; Needs You rows use the plain one.
 */
export const DecisionPanelFrame = forwardRef<
  HTMLElement,
  {
    readonly read: ReactNode;
    /** DecisionPanelChoose. */
    readonly choose: ReactNode;
    /** DecisionPanelFooter. */
    readonly footer: ReactNode;
    readonly mine?: boolean;
    readonly "aria-label": string;
  }
>(({ read, choose, footer, mine = false, ...props }, ref) => (
  <section
    ref={ref}
    aria-label={props["aria-label"]}
    data-mine={mine || undefined}
    className={styles.frame}
  >
    <div className={styles.grid}>
      <div className={styles.read} data-decision-column="read">
        {read}
      </div>
      {choose}
      {footer}
    </div>
  </section>
));
DecisionPanelFrame.displayName = "DecisionPanelFrame";

/** “等你拍板” with the decision's number (16/24 600, --status-wait). */
export function DecisionPanelHead({
  children,
}: {
  readonly children: ReactNode;
}) {
  return (
    <h2 className={styles.head}>
      <DecisionIcon aria-hidden="true" className={styles.headIcon} />
      {children}
    </h2>
  );
}
/** What to confirm: 16/24 600. */
export function DecisionPanelQuestion({
  children,
}: {
  readonly children: ReactNode;
}) {
  return (
    <p className={styles.question} data-decision-question="">
      {children}
    </p>
  );
}
/** One line of badges (risk, category, recommendation), 8px apart. */
export function DecisionPanelFlags(
  props: Omit<ComponentProps<"div">, "className">,
) {
  return <div {...props} className={styles.flags} />;
}
/**
 * A 22px badge. Risk badges lead with a dot in their colour (low: muted,
 * medium: --status-wait, high: --danger); `category` is a filled neutral
 * badge, `recommended` a neutral outline. None of them is a control.
 */
export function DecisionPanelBadge({
  tone,
  children,
}: {
  readonly tone: "low" | "medium" | "high" | "category" | "recommended";
  readonly children: ReactNode;
}) {
  const risk = tone === "low" || tone === "medium" || tone === "high";
  return (
    <span className={styles.badge} data-decision-badge={tone}>
      {risk && <span aria-hidden="true" className={styles.dot} />}
      {children}
    </span>
  );
}
/** Why the recommendation, beside its badge (13/20 muted). */
export function DecisionPanelFlagNote({
  children,
}: {
  readonly children: ReactNode;
}) {
  return (
    <span className={styles.flagNote} data-decision-flag-note="">
      {children}
    </span>
  );
}
/**
 * C-1112: what an experiment version changed, as a summary row's text: its
 * lines 4px apart, each wrapping with its link button 8px after the text.
 */
export function DecisionPanelChanges(
  props: Omit<ComponentProps<"div">, "className">,
) {
  return <div {...props} className={styles.changes} data-decision-changes="" />;
}
/** One line of DecisionPanelChanges (a count, the assets). */
export function DecisionPanelChangesLine(
  props: Omit<ComponentProps<"div">, "className">,
) {
  return <div {...props} className={styles.changesLine} />;
}
/** The changed files, one path per line (12/18 code font). */
export function DecisionPanelFiles(
  props: Omit<ComponentProps<"ul">, "className">,
) {
  return <ul {...props} className={styles.files} />;
}
/**
 * 改了什么 / 对你的影响 / 风险 on a muted block: labels in an 80px column,
 * above their text under 520px. The risk row takes the risk's colour.
 */
export function DecisionPanelSummary({
  label,
  rows,
}: {
  readonly label: string;
  readonly rows: readonly {
    readonly term: string;
    readonly text: ReactNode;
    readonly tone?: "medium" | "high" | undefined;
  }[];
}) {
  return (
    <section
      aria-label={label}
      className={styles.summary}
      data-decision-summary=""
    >
      <dl>
        {rows.map((row) => (
          <div
            key={row.term}
            data-tone={row.tone}
            {...(row.tone ? { role: "note" } : {})}
          >
            <dt>{row.term}</dt>
            <dd>{row.text}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
/**
 * 详细信息 · 验收标准 n, open: a 14/20 600 title, the background and the
 * numbered criteria under it (14/20 muted).
 */
export function DecisionPanelDetails({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={styles.details}>
      <h3 id={id} className={styles.detailsTitle}>
        {title}
      </h3>
      {children}
    </section>
  );
}
/** Numbered criteria inside DecisionPanelDetails. */
export function DecisionPanelCriteria(
  props: Omit<ComponentProps<"ol">, "className">,
) {
  return <ol {...props} className={styles.criteria} />;
}

/**
 * The right column as the decision's form: “选项 n”, the options and what
 * goes with them. `--surface-muted`; a 1px rule on its left (side by side)
 * or top (one column). Its submit button is in the footer (`form` attribute).
 */
export function DecisionPanelChoose({
  title,
  count,
  children,
  ...props
}: Omit<ComponentProps<"form">, "className" | "title"> & {
  readonly title: string;
  readonly count: number;
}) {
  return (
    <form {...props} className={styles.choose} data-decision-column="choose">
      <h3 className={styles.optionsTitle} data-decision-options-title="">
        {title}
        <span className={styles.count}>{count}</span>
      </h3>
      {children}
    </form>
  );
}
/** The options: a fieldset (legend for screen readers), rows 4px apart. */
export function DecisionPanelOptions({
  legend,
  children,
  ...props
}: Omit<ComponentProps<"fieldset">, "className"> & {
  readonly legend: string;
}) {
  return (
    <fieldset {...props} className={styles.options}>
      <legend className="visually-hidden">{legend}</legend>
      {children}
    </fieldset>
  );
}
/**
 * One option, in full: radio, title (14/20 600) with its badges, the whole
 * description (14/20), then “→ impact” (13/20 muted). No border until
 * chosen: then a 2px --text outline on --surface.
 */
export function DecisionPanelOption({
  title,
  tags,
  description,
  impact,
  ...props
}: Omit<ComponentProps<"input">, "type" | "className" | "children"> & {
  readonly title: ReactNode;
  readonly tags?: ReactNode;
  readonly description?: ReactNode;
  readonly impact?: ReactNode;
}) {
  return (
    <label className={styles.option} data-selected={props.checked || undefined}>
      <input {...props} type="radio" className={styles.radio} />
      <span className={styles.optionText}>
        <span className={styles.optionTitle}>
          {title}
          {tags}
        </span>
        {description && (
          <span className={styles.optionDescription}>{description}</span>
        )}
        {impact && (
          <span className={styles.optionImpact}>
            <ArrowRightIcon aria-hidden="true" className={styles.arrow} />
            <span>{impact}</span>
          </span>
        )}
      </span>
    </label>
  );
}
/** A text field in the right column; label 13/20 600 above the control. */
export function DecisionPanelField({
  label,
  htmlFor,
  children,
}: {
  readonly label: ReactNode;
  readonly htmlFor: string;
  readonly children: ReactNode;
}) {
  return (
    <div className={styles.field}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
    </div>
  );
}
/** A checkbox with its text in the right column, 8px apart. */
export function DecisionPanelCheck(
  props: Omit<ComponentProps<"label">, "className">,
) {
  // biome-ignore lint/a11y/noLabelWithoutControl: the checkbox is a child.
  return <label {...props} className={styles.check} />;
}
/** A muted 13/20 line in the right column (a suggestion, a hint of state). */
export function DecisionPanelLine(
  props: Omit<ComponentProps<"div">, "className">,
) {
  return <div {...props} className={styles.line} />;
}
/**
 * The footer under the options, kept at the bottom of the viewport while
 * the panel runs past it: feedback above, then `start` (补充意见, more) on
 * the left and `end` (提交) on the right. `end` is the panel's main action
 * group.
 */
export function DecisionPanelFooter({
  feedback,
  start,
  end,
}: {
  readonly feedback?: ReactNode;
  readonly start?: ReactNode;
  readonly end: ReactNode;
}) {
  return (
    <div className={styles.footer} data-decision-footer="">
      {feedback && (
        <div data-feedback-host="" className={styles.feedback}>
          {feedback}
        </div>
      )}
      <div className={styles.footerRow}>
        <div className={styles.footerStart}>{start}</div>
        <div className={styles.footerEnd} data-next-actions="">
          {end}
        </div>
      </div>
    </div>
  );
}
