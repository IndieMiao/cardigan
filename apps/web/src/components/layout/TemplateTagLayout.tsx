import type { ReactNode } from "react";
import { Badge } from "../ui/badge.js";
import styles from "./TemplateTagLayout.module.css";

/**
 * C-947: a template's word beside the card status (实验), on the same muted
 * ground as the template marker's glyph. C-1086: a done card's ending
 * (`outcome`) takes the same place and shortens with an ellipsis.
 */
export function TemplateTag({
  children,
  outcome,
}: {
  readonly children: ReactNode;
  readonly outcome?: string;
}) {
  return (
    <Badge className={styles.tag} data-template-tag="" data-outcome={outcome}>
      <span className={styles.text}>{children}</span>
    </Badge>
  );
}
