import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { IdentityRow } from "../IdentityRow.js";
import styles from "./TimelineHeadLayout.module.css";

/**
 * C-962: a timeline entry's header. The speaker on the left; the result of a
 * structured record and the time together on the right of the same row. The
 * speaker keeps its one-line width while it fits; when the header (not the
 * viewport) is too narrow for both, result and time move as one group to the
 * next row, under the name, so the speaker is never squeezed and nothing
 * scrolls sideways.
 */
export function TimelineHead({
  actor,
  conclusion,
  marks,
  time,
  actions,
}: {
  actor: ReactNode;
  conclusion?: ReactNode;
  /** Short marks kept beside the time, e.g. “已撤回”. */
  marks?: ReactNode;
  time: ReactNode;
  /** C-995: the entry's own actions after the time, e.g. “编辑”. */
  actions?: ReactNode;
}) {
  return (
    <IdentityRow as="header" className={cn("timeline-head", styles.head)}>
      {actor}
      <div className={styles.trail}>
        {conclusion}
        <p className={cn("timeline-when", styles.when)}>
          {marks}
          {time}
        </p>
        {actions && <div className={styles.actions}>{actions}</div>}
      </div>
    </IdentityRow>
  );
}
/** The speaker row placed in the header's first cell. */
export const timelineHeadActorClassName = styles.actor;
/** The structured record's result, placed before the time. */
export const timelineHeadConclusionClassName = styles.conclusion;
/** C-962: a comment written by the person signed in to this Workbench. */
export const timelineOwnEntryClassName = styles.own;
