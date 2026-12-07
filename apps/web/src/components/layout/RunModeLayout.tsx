import type { ReactNode } from "react";
import styles from "./RunModeLayout.module.css";

/**
 * C-897: where the run-mode switch sits in the shell — a row under the brand
 * in the wide sidebar, or right-aligned in the narrow top bar.
 */
export function RunModeSlot({
  placement,
  children,
}: {
  placement: "sidebar" | "header";
  children: ReactNode;
}) {
  return <div className={styles[placement]}>{children}</div>;
}
