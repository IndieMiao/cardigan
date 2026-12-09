import type { Store } from "./store.js";

/** C-935: one Assignment's run directory on a machine. */
export interface RunUsageAssignment {
  readonly assignment_id: string;
  readonly bytes: number;
  readonly temporary_bytes: number;
  /**
   * Released only: why its `temporary` is still kept (`in_use_by_process`,
   * or a C-743 hold such as `released_recently`, `terminal_unconfirmed`).
   */
  readonly temporary_hold?: string;
  /** Released only: why the whole run directory is still kept (C-743). */
  readonly directory_hold?: string;
}
/** C-935: one group (in use or released) of a machine's run directories. */
export interface RunUsageGroup {
  readonly bytes: number;
  readonly temporary_bytes: number;
  readonly count: number;
  /** The largest run directories of the group, largest first. */
  readonly largest: readonly RunUsageAssignment[];
  /**
   * Released only: how many run directories still holding a non-empty
   * `temporary` are kept, and the bytes, per reason.
   */
  readonly temporary_holds?: Readonly<
    Record<string, { readonly count: number; readonly temporary_bytes: number }>
  >;
}
/**
 * C-935: the latest size of a project's `runs/<project>` on one machine.
 * `in_use`: Assignments not released; `released`: released ones and run
 * directories no Assignment of the project names. A failed read keeps the
 * previous measurement with its own time.
 */
export interface RunUsageRecord {
  readonly observed_at: string;
  readonly status: "measured" | "failed";
  readonly measured?: {
    readonly measured_at: string;
    readonly total_bytes: number;
    /** False when the budget ran out: the rest was not measured. */
    readonly complete: boolean;
    readonly in_use: RunUsageGroup;
    readonly released: RunUsageGroup;
  };
}

export function readRunUsage(
  store: Store,
  project: string,
  machine: string,
): RunUsageRecord | null {
  const row = store.database
    .prepare(
      "SELECT doc FROM machine_run_usage WHERE project_id = ? AND machine_id = ?",
    )
    .get(project, machine);
  return row ? (JSON.parse(String(row.doc)) as RunUsageRecord) : null;
}

export function listRunUsage(
  store: Store,
  project: string,
): readonly ({ readonly machine_id: string } & RunUsageRecord)[] {
  return store.database
    .prepare(
      "SELECT machine_id, doc FROM machine_run_usage WHERE project_id = ? ORDER BY machine_id",
    )
    .all(project)
    .map((row) => ({
      machine_id: String(row.machine_id),
      ...(JSON.parse(String(row.doc)) as RunUsageRecord),
    }));
}

/** Only the host's run temporary sweep writes this table; no Agent command does. */
export function recordRunUsage(
  store: Store,
  project: string,
  machine: string,
  record: RunUsageRecord,
): void {
  store.database
    .prepare(
      "INSERT INTO machine_run_usage VALUES (?, ?, ?, ?) ON CONFLICT(project_id, machine_id) DO UPDATE SET observed_at = excluded.observed_at, doc = excluded.doc",
    )
    .run(project, machine, record.observed_at, JSON.stringify(record));
}
