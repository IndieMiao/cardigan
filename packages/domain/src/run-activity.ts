import type { Assignment, Run } from "./entities.js";

export function lastRunActivity(
  run: Run,
  assignment: Assignment,
  harnessAt?: number,
): number {
  return Math.max(
    harnessAt ?? Number.NEGATIVE_INFINITY,
    ...[
      run.started_at,
      run.heartbeat_at,
      assignment.last_mcp_activity_at,
      assignment.created_at,
    ].flatMap((at) =>
      at && Number.isFinite(Date.parse(at)) ? [Date.parse(at)] : [],
    ),
  );
}
