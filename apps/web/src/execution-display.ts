import type { ExecutionAssignment, ExecutionData } from "./api.js";
import { assignmentMachine, machineLabel } from "./execution-machine.js";
import { groupRows } from "./group-rows.js";

export interface ExecutionDisplay {
  readonly mode: "table" | "cards";
  readonly grouped: boolean;
  readonly groupBy?: "employee" | "machine";
}
export const executionDisplayKey = (projectId: string) =>
  `cardigan.execution.display.${projectId}`;
const defaults: ExecutionDisplay = { mode: "table", grouped: false };

/** Same browser-user and project scope as the existing execution sort. */
export function readExecutionDisplay(projectId: string): ExecutionDisplay {
  try {
    const value = JSON.parse(
      window.localStorage.getItem(executionDisplayKey(projectId)) ?? "null",
    );
    return {
      mode: value?.mode === "cards" ? "cards" : "table",
      grouped: value?.grouped === true,
      ...(value?.groupBy === "machine" ? { groupBy: "machine" as const } : {}),
    };
  } catch {
    return defaults;
  }
}
export function writeExecutionDisplay(
  projectId: string,
  value: ExecutionDisplay,
): void {
  try {
    window.localStorage.setItem(
      executionDisplayKey(projectId),
      JSON.stringify(value),
    );
  } catch {
    // Optional preferences must not prevent interaction.
  }
}

export interface ExecutionGroup {
  readonly id: string;
  readonly label?: string;
  readonly machine?: boolean;
  /** C-919: the pinned group of in-service standing Assignments. */
  readonly standing?: boolean;
  readonly employee: ExecutionAssignment["employee"];
  readonly rows: ExecutionAssignment[];
}
export function groupExecution(
  rows: readonly ExecutionAssignment[],
  groupBy: "employee" | "machine" = "employee",
  machines: ExecutionData["machines"] = [],
): ExecutionGroup[] {
  if (groupBy === "machine")
    return groupRows(rows, (a) => assignmentMachine(a, machines)).map(
      (group) => ({
        ...group,
        employee: undefined,
        machine: true,
        label: machineLabel(group.id, machines),
      }),
    );
  return groupRows(rows, (row) => row.employee?.id ?? "unassigned").map(
    (group) => ({ ...group, employee: group.rows[0]?.employee }),
  );
}

/** C-919: cannot collide with an employee id ("E-n") or a machine id. */
export const STANDING_GROUP_ID = "@standing";
const standingRank = (a: ExecutionAssignment) => {
  if (a.role_id === "pm")
    return a.standing_mode === "office" ? 0 : a.standing_mode === "ops" ? 1 : 3;
  return a.role_id === "host_ops" ? 2 : 3;
};
/**
 * C-919: in-service standing Assignments (no work item) leave the sorted
 * rows for a pinned group in a fixed order: PM front desk, PM Ops, host ops,
 * then any other standing role by id. Released ones stay with the rest.
 */
export function splitStanding(rows: readonly ExecutionAssignment[]): {
  readonly standing: ExecutionGroup | undefined;
  readonly rest: ExecutionAssignment[];
} {
  const pinned = (a: ExecutionAssignment) =>
    !a.work_item_id && a.status !== "released";
  const standing = rows
    .filter(pinned)
    .sort(
      (a, b) =>
        standingRank(a) - standingRank(b) ||
        a.id.localeCompare(b.id, "en", { numeric: true }),
    );
  return {
    standing: standing.length
      ? {
          id: STANDING_GROUP_ID,
          label: "常驻",
          standing: true,
          employee: undefined,
          rows: standing,
        }
      : undefined,
    rest: rows.filter((a) => !pinned(a)),
  };
}
