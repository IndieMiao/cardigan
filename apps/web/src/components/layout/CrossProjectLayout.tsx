import type { ComponentProps } from "react";
import styles from "./CrossProjectLayout.module.css";

/**
 * C-1110: the list's 跨项目 cell, “N 张” then the worst other end's status
 * on one line. It is the trigger of the hover list, so it takes focus; it
 * keeps the cell's text look (no button frame).
 */
export function CrossProjectCellTrigger(
  props: Omit<ComponentProps<"button">, "className" | "type">,
) {
  return <button type="button" {...props} className={styles.cell} />;
}
