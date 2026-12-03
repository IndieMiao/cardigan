import type { ComponentProps, ReactNode } from "react";
import styles from "./StoryFilterLayout.module.css";

/**
 * C-879: text followed by the story filter button (子卡 2/5 ▿) on one line.
 * The 28px button overlaps the line evenly, so the row keeps its height.
 */
export function StoryFilterInline(
  props: Omit<ComponentProps<"span">, "className">,
) {
  return <span {...props} className={styles.inline} />;
}

/** C-879: a detail section title (16/24) with the story filter beside it. */
export function StoryFilterHeading({
  id,
  children,
  action,
}: {
  readonly id?: string;
  readonly children: ReactNode;
  readonly action: ReactNode;
}) {
  return (
    <div className={styles.heading}>
      <h2 id={id} className={styles.title}>
        {children}
      </h2>
      {action}
    </div>
  );
}
