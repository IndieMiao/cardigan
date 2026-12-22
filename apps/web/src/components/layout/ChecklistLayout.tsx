import { type ReactNode, useId } from "react";
import styles from "./ChecklistLayout.module.css";

export function ChecklistSection({
  label,
  title,
  children,
}: {
  label: string;
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className={styles.section} aria-label={label}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** Keep native list numbering, group names and disabled-fieldset semantics. */
export function ChecklistPanel({
  title,
  disabled,
  children,
  actions,
  headActions,
}: {
  title: ReactNode;
  disabled: boolean;
  children: ReactNode;
  actions: ReactNode;
  /** C-1075: buttons for the whole panel, at the end of the title row. */
  headActions?: ReactNode;
}) {
  const id = useId();
  return (
    <fieldset className={styles.panel} disabled={disabled} aria-labelledby={id}>
      {headActions ? (
        <div className={styles.head}>
          <div id={id} className={styles.title}>
            {title}
          </div>
          <div className={styles.headActions}>{headActions}</div>
        </div>
      ) : (
        <div id={id} className={styles.title}>
          {title}
        </div>
      )}
      <ol>{children}</ol>
      {actions}
    </fieldset>
  );
}

export function ChecklistItem({
  title,
  tag,
  context,
  children,
}: {
  title: ReactNode;
  /** C-1075: a status tag after the title, e.g. “待你回答”. */
  tag?: ReactNode;
  context: ReactNode;
  children: ReactNode;
}) {
  return (
    <li>
      {tag ? (
        <div className={styles.heading}>
          <strong>{title}</strong>
          {tag}
        </div>
      ) : (
        <strong>{title}</strong>
      )}
      <p className={styles.context}>{context}</p>
      {children}
    </li>
  );
}

/** C-503: one item's longer text, folded until opened; one per item. */
export function ChecklistDetails({
  summary,
  children,
}: {
  summary: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className={styles.details}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}

/** C-503: the panel's buttons in one wrapping row, primary first. */
export function ChecklistActions({ children }: { children: ReactNode }) {
  return <div className={styles.actions}>{children}</div>;
}

/** C-715: a short fact beside the panel's buttons, e.g. how many take defaults. */
export function ChecklistNote({ children }: { children: ReactNode }) {
  return <span className={styles.note}>{children}</span>;
}

/** C-938: one item's radio choices in a wrapping row under its context line. */
export function ChecklistChoices({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={styles.choices}>
      {children}
    </div>
  );
}

/** C-715: one item's full-width input under its context line. */
export function ChecklistField({ children }: { children: ReactNode }) {
  return <div className={styles.field}>{children}</div>;
}

/**
 * C-1075: one item's own answer: a growing input, then its buttons, in one
 * row that wraps on narrow screens. A form, so Enter submits that item only.
 */
export function ChecklistAnswer({
  label,
  onSubmit,
  children,
}: {
  label: string;
  onSubmit: () => void;
  children: ReactNode;
}) {
  return (
    <form
      aria-label={label}
      className={styles.answer}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}

/** C-503: a refusal shown where the action was taken, with what to do next. */
export function ChecklistAlert({ children }: { children: ReactNode }) {
  return (
    <div className={styles.alert} role="alert">
      {children}
    </div>
  );
}
