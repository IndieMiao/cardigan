import type { ReactNode } from "react";
import styles from "./CompareColumnsLayout.module.css";

/**
 * C-885: an old and a new version side by side (two equal columns, one
 * column at ≤760px), each under a short muted heading such as “r2（当前）”.
 */
export function CompareColumns({
  label,
  before,
  after,
}: {
  label: string;
  before: { readonly title: ReactNode; readonly content: ReactNode };
  after: { readonly title: ReactNode; readonly content: ReactNode };
}) {
  return (
    <section className={styles.columns} aria-label={label}>
      {[before, after].map((side, index) => (
        <div className={styles.column} key={index === 0 ? "before" : "after"}>
          <p className={styles.heading}>{side.title}</p>
          {side.content}
        </div>
      ))}
    </section>
  );
}
