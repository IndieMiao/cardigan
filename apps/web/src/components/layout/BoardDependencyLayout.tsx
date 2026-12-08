import { Fragment, useId, useMemo, useRef } from "react";
import { LINE_ARROW } from "../../board-dependency-lines.js";
import {
  useBoardDependencyFlow,
  useReducedMotion,
} from "../../useBoardDependencyFlow.js";
import styles from "./BoardDependencyLayout.module.css";

/** C-689: glow rings under every dot, painted outermost first. */
const HALO_RINGS = ["outer", "middle", "inner"] as const;

export interface BoardDependencyLine {
  /** `from>to`, matching the dependency order; `story~child` for a parent line. */
  readonly key: string;
  readonly d: string;
  /** C-909: story to child; dashed, without arrow, glow or dots. */
  readonly parent?: boolean;
}

/**
 * C-659 / C-668: curves between the hovered card and its prerequisites and
 * dependents. Rendered after the board, so a curve stays whole where it
 * passes over an unrelated card; the theme blend keeps the text under it
 * readable. C-673: dots flow along every line the way its arrow points;
 * with reduced motion only the still lines show. C-689: cyan lines over a
 * soft glow, brighter dots each with three halo rings that move with it.
 * C-909: a story's line to its child is a plain dashed line.
 */
export function BoardDependencyLines({
  lines,
}: {
  lines: readonly BoardDependencyLine[];
}) {
  const marker = `${useId()}-arrow`;
  const svg = useRef<SVGSVGElement>(null);
  const flowing = !useReducedMotion();
  const dependencies = useMemo(
    () => lines.filter((line) => !line.parent),
    [lines],
  );
  useBoardDependencyFlow(svg, dependencies, flowing && dependencies.length > 0);
  return (
    <svg
      ref={svg}
      className={styles.lines}
      aria-hidden="true"
      focusable="false"
      data-board-dependencies=""
    >
      <defs>
        <marker
          id={marker}
          viewBox={`0 0 ${LINE_ARROW} ${LINE_ARROW}`}
          refX={0}
          refY={LINE_ARROW / 2}
          markerWidth={LINE_ARROW}
          markerHeight={LINE_ARROW}
          markerUnits="userSpaceOnUse"
          orient="auto"
        >
          <path
            className={styles.arrow}
            d={`M0 0L${LINE_ARROW} ${LINE_ARROW / 2}L0 ${LINE_ARROW}Z`}
          />
        </marker>
      </defs>
      {dependencies.map((line) => (
        <path
          key={line.key}
          data-edge-glow={line.key}
          className={styles.glow}
          d={line.d}
        />
      ))}
      {lines.map((line) =>
        line.parent ? (
          <path
            key={line.key}
            data-edge={line.key}
            data-parent=""
            className={styles.parent}
            d={line.d}
          />
        ) : (
          <path
            key={line.key}
            data-edge={line.key}
            className={styles.line}
            d={line.d}
            markerEnd={`url(#${marker})`}
          />
        ),
      )}
      {flowing
        ? dependencies.map((line) => (
            <Fragment key={line.key}>
              {HALO_RINGS.map((ring) => (
                <path
                  key={ring}
                  data-flow-glow={line.key}
                  data-ring={ring}
                  className={styles.halo}
                  d={line.d}
                />
              ))}
              <path data-flow={line.key} className={styles.flow} d={line.d} />
            </Fragment>
          ))
        : null}
    </svg>
  );
}
