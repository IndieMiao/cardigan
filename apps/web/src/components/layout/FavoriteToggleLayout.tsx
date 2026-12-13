import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import styles from "./FavoriteToggleLayout.module.css";

/**
 * C-983: the favorite star with its short failure text right after it. The
 * star button carries `data-favorited` for the filled (--text) or outline
 * (--text-muted) look.
 */
export function FavoriteToggleLayout({
  error,
  className,
  children,
}: {
  readonly error?: ReactNode;
  readonly className?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span className={cn(styles.toggle, className)}>
      {children}
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
    </span>
  );
}
