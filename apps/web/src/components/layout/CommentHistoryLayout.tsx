import type { ReactNode } from "react";
import styles from "./CommentHistoryLayout.module.css";

/** C-995: the versions of an edited comment, newest first. */
export function CommentHistoryList({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <ol className={styles.list} aria-label={label}>
      {children}
    </ol>
  );
}

/**
 * One version: a heading row (version, time and who was notified, in the
 * muted 13/20 metadata style) above the full text.
 */
export function CommentHistoryItem({
  title,
  meta,
  children,
}: {
  title: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className={styles.item}>
      <p className={styles.head}>
        <span className={styles.title}>{title}</span>
        {meta}
      </p>
      <div className={styles.body}>{children}</div>
    </li>
  );
}
