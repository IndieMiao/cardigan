import type { ReactNode } from "react";
import { Badge } from "../ui/badge.js";
import styles from "./TemplateTagLayout.module.css";

/**
 * C-947: a template's word beside the card status (实验), on the same muted
 * ground as the template marker's glyph.
 */
export function TemplateTag({ children }: { readonly children: ReactNode }) {
  return (
    <Badge className={styles.tag} data-template-tag="">
      {children}
    </Badge>
  );
}
