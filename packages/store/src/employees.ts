import type { DatabaseSync } from "node:sqlite";
import {
  type Assignment,
  type Employee,
  type EmployeeActivity,
  type EmployeeEffect,
  type EventId,
  employeeNameKey,
  formatId,
  type GlobalEvent,
  type GlobalIdAllocator,
  type GlobalRepositories,
  type ProjectId,
} from "@cardigan/domain";
import type { SnapshotTransaction } from "./command-snapshots.js";
import { createMemberRepository } from "./members.js";
import { ReadOnlyTransactionError } from "./read-only.js";
import { snapshotTables } from "./snapshot-migration.js";
import { prepare } from "./statements.js";
import { newUlid } from "./ulid.js";

export interface ReadGlobalRepositories {
  readonly members: Pick<
    GlobalRepositories["members"],
    "get" | "list" | "legacyHuman"
  >;
  readonly employees: Pick<
    GlobalRepositories["employees"],
    "get" | "list" | "assignmentActivity" | "roleTransferFacts"
  >;
  readonly global_events: Pick<
    GlobalRepositories["global_events"],
    "listAfter"
  >;
}

export function createGlobalRepositories(
  db: DatabaseSync,
  mode: "read" | "write",
  snapshots?: SnapshotTransaction,
): GlobalRepositories {
  function writable(operation: string): void {
    if (mode === "read") throw new ReadOnlyTransactionError(operation);
  }
  const employee = (row: { doc: string }): Employee =>
    JSON.parse(row.doc) as Employee;
  return {
    members: createMemberRepository(db, mode),
    employees: {
      roleTransferFacts: (employeeId, roleId) => {
        // Scalar subquery: a missing registration yields NULL; only an existing
        // legacy version without a status is treated as active.
        const enabled = prepare(
          db,
          `SELECT 1 FROM projects p WHERE (
          SELECT COALESCE(json_extract(r.doc, '$.status'), 'active') FROM roles r
          WHERE r.project_id = p.id AND r.role_id = ? ORDER BY r.role_version DESC LIMIT 1
        ) = 'active' LIMIT 1`,
        ).get(roleId);
        const activity = prepare(
          db,
          `SELECT
          MAX(json_extract(a.doc, '$.status') != 'released') AS bound,
          MAX(s.unfinished_runs) AS unfinished
          FROM assignment_activity s JOIN assignments a
            ON a.project_id = s.project_id AND a.id = s.assignment_id
          WHERE s.employee_id = ?`,
        ).get(employeeId);
        return {
          role_enabled: !!enabled,
          has_unreleased_assignment: !!activity?.bound,
          has_unfinished_run: !!activity?.unfinished,
        };
      },
      assignmentActivity: () =>
        snapshots
          ? snapshots.global(
              ["employees", "assignment_activity", "assignments"],
              () => cachedAssignmentActivity(db, snapshots),
            )
          : prepare(
              db,
              `
        SELECT e.id AS employee_id,
          MAX(json_extract(a.doc, '$.created_at')) AS last_assigned_at,
          COUNT(r.id) AS unfinished_runs,
          COUNT(DISTINCT CASE WHEN json_extract(a.doc, '$.status') = 'active'
            THEN json_array(a.project_id, a.id) END) AS active_assignments,
          MAX(CASE WHEN json_extract(a.doc, '$.scope') = 'standing'
            AND json_extract(a.doc, '$.external') = 1
            AND json_extract(a.doc, '$.status') != 'released'
            THEN 1 ELSE 0 END) AS has_external_standing_assignment
        FROM employees e
        LEFT JOIN assignments a ON json_extract(a.doc, '$.employee_id') = e.id
        LEFT JOIN runs r ON r.project_id = a.project_id AND r.assignment_id = a.id
          AND json_extract(r.doc, '$.status') NOT IN ('completed', 'failed', 'cancelled')
        GROUP BY e.id
      `,
            )
              .all()
              .map((row) => ({
                employee_id: row.employee_id as Employee["id"],
                last_assigned_at: row.last_assigned_at as string | null,
                unfinished_runs: Number(row.unfinished_runs),
                active_assignments: Number(row.active_assignments),
                has_external_standing_assignment:
                  Number(row.has_external_standing_assignment) === 1,
              })),
      get: (id) => {
        const row = prepare(db, "SELECT doc FROM employees WHERE id = ?").get(
          id,
        ) as { doc: string } | undefined;
        return row === undefined ? undefined : employee(row);
      },
      list: () =>
        prepare(
          db,
          "SELECT doc FROM employees ORDER BY CAST(substr(id, 3) AS INTEGER)",
        )
          .all()
          .map((row) => employee(row as { doc: string })),
      put: (value) => {
        writable("employees.put");
        // All repository writes hold BEGIN IMMEDIATE: check and write cannot
        // race another connection. Keep inactive employees in the reservation.
        if (
          value.avatar?.startsWith("library:") &&
          prepare(
            db,
            "SELECT id FROM employees WHERE id != ? AND json_extract(doc, '$.avatar') = ? LIMIT 1",
          ).get(value.id, value.avatar)
        )
          throw new Error("人物已被其他员工使用，在职和离职员工均占用人物");
        prepare(
          db,
          "INSERT INTO employees (id, name_key, status, doc) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name_key = excluded.name_key, status = excluded.status, doc = excluded.doc",
        ).run(
          value.id,
          employeeNameKey(value.name),
          value.status,
          JSON.stringify(value),
        );
      },
    },
    global_events: {
      listAfter: (seq) =>
        prepare(db, "SELECT doc FROM global_events WHERE seq > ? ORDER BY seq")
          .all(seq)
          .map((row) => JSON.parse(row.doc as string) as GlobalEvent),
      append: (event) => {
        writable("global_events.append");
        prepare(
          db,
          "INSERT INTO global_events (id, seq, type, doc) VALUES (?, ?, ?, ?)",
        ).run(event.id, event.seq, event.type, JSON.stringify(event));
      },
    },
  };
}

const activityRow = (row: Record<string, unknown>): EmployeeActivity => ({
  employee_id: row.employee_id as Employee["id"],
  last_assigned_at: row.last_assigned_at as string | null,
  unfinished_runs: Number(row.unfinished_runs),
  active_assignments: Number(row.active_assignments),
  has_external_standing_assignment:
    Number(row.has_external_standing_assignment) === 1,
});

/**
 * C-966: the employee summary from the cached assignment lists. Counting
 * active assignments by `json_extract` over every assignment document of
 * every project (the uncached query below) made this one statement most of a
 * rebuild in production, and any project's assignment write reruns it. The
 * active ones are now taken from each project's cached, already decoded
 * assignment list (only changed rows are decoded again); the other columns
 * stay SQL's over `assignment_activity`, which holds no documents.
 */
function cachedAssignmentActivity(
  db: DatabaseSync,
  snapshots: SnapshotTransaction,
): EmployeeActivity[] {
  // `assignment_activity.employee_id` is `json_extract(doc, '$.employee_id')`
  // of the same row (kept by trigger in the same transaction); only a string
  // can equal an employee id.
  const active = new Map<string, number>();
  for (const row of prepare(
    db,
    "SELECT DISTINCT project_id FROM assignments",
  ).all())
    for (const assignment of snapshots.list<Assignment>(
      "assignments",
      snapshotTables.assignments ?? ["id"],
      String(row.project_id) as ProjectId,
    )) {
      const employee: unknown = assignment.employee_id;
      if (assignment.status === "active" && typeof employee === "string")
        active.set(employee, (active.get(employee) ?? 0) + 1);
    }
  return prepare(
    db,
    `SELECT e.id AS employee_id, MAX(a.last_assigned_at) AS last_assigned_at,
      COALESCE(SUM(a.unfinished_runs), 0) AS unfinished_runs,
      COALESCE(MAX(a.external_standing), 0) AS has_external_standing_assignment
    FROM employees e LEFT JOIN assignment_activity a ON a.employee_id = e.id
    GROUP BY e.id`,
  )
    .all()
    .map((row) =>
      activityRow({
        ...row,
        active_assignments: active.get(String(row.employee_id)) ?? 0,
      }),
    );
}

/** Allocations share the employee/event write transaction; no project argument exists. */
export function createGlobalIdAllocator(db: DatabaseSync): GlobalIdAllocator {
  function next(kind: string): number {
    const row = prepare(
      db,
      "INSERT INTO global_counters (kind, value) VALUES (?, 1) ON CONFLICT(kind) DO UPDATE SET value = value + 1 RETURNING value",
    ).get(kind);
    return Number(row?.value);
  }
  return {
    nextMemberId: () => {
      const result = formatId("member", next("member"));
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    nextEmployeeId: () => {
      const result = formatId("employee", next("employee"));
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    nextEventId: () => newUlid() as EventId,
    nextEventSequence: () => next("event"),
  };
}

export function persistEmployeeEffect(
  tx: GlobalRepositories,
  effect: EmployeeEffect,
): void {
  for (const employee of effect.employees) tx.employees.put(employee);
  for (const event of effect.events) tx.global_events.append(event);
}
