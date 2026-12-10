import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { IdentityRow } from "../IdentityRow.js";
import styles from "./TimelineHeadLayout.module.css";

/**
 * C-962: a timeline entry's header. The speaker on the left; the result of a
 * structured record and the time on the right of the same row. Below 760px
 * the time moves under the speaker (aligned with the name) and the result
 * follows, so the header never scrolls sideways.
 */
export function TimelineHead({
  actor,
  conclusion,
  marks,
  time,
}: {
  actor: ReactNode;
  conclusion?: ReactNode;
  /** Short marks kept beside the time, e.g. “已撤回”. */
  marks?: ReactNode;
  time: ReactNode;
}) {
  return (
    <IdentityRow
      as="header"
      className={cn("timeline-head", styles.head, conclusion && styles.result)}
    >
      {actor}
      {conclusion}
      <p className={cn("timeline-when", styles.when)}>
        {marks}
        {time}
      </p>
    </IdentityRow>
  );
}
/** The speaker row placed in the header's first cell. */
export const timelineHeadActorClassName = styles.actor;
/** The structured record's result, placed before the time. */
export const timelineHeadConclusionClassName = styles.conclusion;
/** C-962: a comment written by the person signed in to this Workbench. */
export const timelineOwnEntryClassName = styles.own;
