import { createHash } from "node:crypto";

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
  /**
   * C-1095: a short hash of every entry's identifying fields, sorted, with
   * repeats, at most PATROL_FINDING_ENTRIES. The patrol compares them with
   * the previous check's; absent, `refs` stands in.
   */
  readonly entries?: readonly string[];
};

/** C-1095: what one check saw of a key, kept on the patrol event. */
export type PatrolSeen = {
  readonly key: string;
  readonly count: number;
  readonly entries: readonly string[];
};

export const PATROL_FINDING_REFS = 10;
export const PATROL_FINDING_ENTRIES = 500;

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

/** Fields that tell two entries of one list apart, beyond REF_FIELDS. */
const IDENTITY_FIELDS = [...REF_FIELDS, "first_seen_at"] as const;

/** C-1095: an entry's identity, hashed short; "" when it has none. */
function identity(entry: unknown): string {
  if (typeof entry !== "object" || entry === null) return "";
  const record = entry as Record<string, unknown>;
  const parts = IDENTITY_FIELDS.flatMap((field) => {
    const value = record[field];
    return (typeof value === "string" && value) ||
      (typeof value === "number" && Number.isFinite(value))
      ? [`${field}=${value}`]
      : [];
  });
  if (!parts.length) return "";
  return createHash("sha256")
    .update(parts.join("\n"))
    .digest("hex")
    .slice(0, 12);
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
    const entries = list.map(identity).sort().slice(0, PATROL_FINDING_ENTRIES);
    return [{ key, count: list.length, refs, entries }];
  });
}

/** C-1095: what a check saw, to compare the next check with. */
export function patrolSeen(findings: readonly PatrolFinding[]): PatrolSeen[] {
  return findings.map((f) => ({
    key: f.key,
    count: f.count,
    entries: f.entries ?? f.refs,
  }));
}

/**
 * C-1095: the findings that are new since the previous check: a key that was
 * not there, more entries than before, or an entry the previous check did
 * not have (repeats counted). Entries that only went away are not new.
 * Without a previous check every finding is new.
 */
export function changedPatrolFindings(
  previous: readonly PatrolSeen[] | undefined,
  current: readonly PatrolFinding[],
): PatrolFinding[] {
  if (!previous) return [...current];
  return current.filter((finding) => {
    const before = previous.find((p) => p.key === finding.key);
    if (!before || finding.count > before.count) return true;
    const left = new Map<string, number>();
    for (const entry of before.entries)
      left.set(entry, (left.get(entry) ?? 0) + 1);
    return (finding.entries ?? finding.refs).some((entry) => {
      const n = left.get(entry) ?? 0;
      left.set(entry, n - 1);
      return n <= 0;
    });
  });
}
