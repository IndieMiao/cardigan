/**
 * C-1093: the diagnostics lists whose entries need host ops. The system
 * patrol wakes host ops only when one of them is non-empty (or at the
 * backstop); state that is merely shown — Runs, queue, sessions, usage,
 * deployment, upstream health, paused PMs — never wakes it on its own.
 */
export const PATROL_FINDING_KEYS = [
  "dispatch_stalls",
  "lost",
  "findings",
  "session_maintenance",
  "attention",
  "merge_stalls",
  "escalated",
  "merge_attention",
  "prompt_confirmations",
  "idle_scarce_sessions",
  "unregistered_emulators",
  "orphan_processes",
  "launch_warnings",
  "actions",
  "worker_maintenance",
  "patrol_runs",
] as const;

export type PatrolFindingKey = (typeof PATROL_FINDING_KEYS)[number];

/** A type, not an interface, so that it is a JSON event payload value. */
export type PatrolFinding = {
  readonly key: PatrolFindingKey;
  readonly count: number;
  /** Up to PATROL_FINDING_REFS identifiers of the entries, for the bell. */
  readonly refs: readonly string[];
};

export const PATROL_FINDING_REFS = 10;

/** The fields that name an entry, most specific first. */
const REF_FIELDS = [
  "cause_id",
  "action_id",
  "human_action_id",
  "run_id",
  "id",
  "assignment_id",
  "card_id",
  "event_id",
  "kind",
  "code",
  "profile",
  "pid",
] as const;

function ref(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as Record<string, unknown>;
  for (const field of REF_FIELDS) {
    const value = record[field];
    if (typeof value === "string" && value) return value;
    if (typeof value === "number" && Number.isFinite(value))
      return `${field}:${value}`;
  }
  return undefined;
}

/** The non-empty finding lists of a host ops diagnostics read, in key order. */
export function patrolFindings(
  diagnostics: Readonly<Record<string, unknown>>,
): PatrolFinding[] {
  return PATROL_FINDING_KEYS.flatMap((key) => {
    const list = diagnostics[key];
    if (!Array.isArray(list) || list.length === 0) return [];
    const refs = [...new Set(list.flatMap((entry) => ref(entry) ?? []))].slice(
      0,
      PATROL_FINDING_REFS,
    );
    return [{ key, count: list.length, refs }];
  });
}
