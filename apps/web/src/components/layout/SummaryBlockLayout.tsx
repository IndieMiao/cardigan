import type { ReactNode } from "react";
import styles from "./SummaryBlockLayout.module.css";

/**
 * C-885: facts and warnings above a page table (the memory role preview's
 * budget), 12px apart and 12px above the table.
 */
export function SummaryBlock({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <section className={styles.block} aria-label={label}>
      {children}
    </section>
  );
}
