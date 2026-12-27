import { describe, expect, test } from "vitest";
import {
  changedPatrolFindings,
  PATROL_FINDING_ENTRIES,
  PATROL_FINDING_KEYS,
  PATROL_FINDING_REFS,
  patrolFindings,
  patrolSeen,
} from "./patrol-findings.js";

const hash = expect.stringMatching(/^[0-9a-f]{12}$/u);

test("C-1093: only non-empty finding lists count; shown state never does", () => {
  expect(
    patrolFindings({
      runs: [{ id: "R-1" }],
      queued: [{ run_id: "R-2" }],
      sessions: [{ assignment_id: "A-1" }],
      paused: [{ id: "A-3" }],
      worker_usage: [{ machine_id: "m" }],
      run_usage: [{ machine_id: "m" }],
      context_thresholds: { remind: 20 },
      deployment: { status: "failed" },
      upstream_health: { providers: [] },
      runtime_calls: { failures: 3 },
      dispatch_stalls: [],
      lost: [],
    }),
  ).toEqual([]);
});

test("C-1093: every finding key yields a count and the entries' identifiers", () => {
  const diagnostics = Object.fromEntries(
    PATROL_FINDING_KEYS.map((key) => [key, [{ id: `${key}-1` }]]),
  );
  expect(patrolFindings(diagnostics)).toEqual(
    PATROL_FINDING_KEYS.map((key) => ({
      key,
      count: 1,
      refs: [`${key}-1`],
      entries: [hash],
    })),
  );
  expect(PATROL_FINDING_KEYS).toEqual(
    expect.arrayContaining([
      "dispatch_stalls",
      "lost",
      "findings",
      "session_maintenance",
      "attention",
      "launch_warnings",
      "orphan_processes",
    ]),
  );
});

test("C-1093: refs prefer the most specific identifier, dedupe and stay bounded", () => {
  const stalls = Array.from({ length: PATROL_FINDING_REFS + 5 }, (_, i) => ({
    cause_id: `stall-${i}`,
    assignment_id: "A-1",
  }));
  const [stall, lost, orphans, warnings] = patrolFindings({
    dispatch_stalls: stalls,
    lost: [{ id: "A-2" }, { id: "A-2" }, {}],
    launch_warnings: [{ profile: "codex", code: "codex_approval" }],
    orphan_processes: [{ pid: 42 }],
  });
  expect(stall).toEqual({
    key: "dispatch_stalls",
    count: PATROL_FINDING_REFS + 5,
    refs: stalls.slice(0, PATROL_FINDING_REFS).map((s) => s.cause_id),
    entries: expect.any(Array),
  });
  expect(new Set(stall?.entries).size).toBe(PATROL_FINDING_REFS + 5);
  // Repeats stay repeats; an entry without identifying fields hashes to "".
  expect(lost).toEqual({
    key: "lost",
    count: 3,
    refs: ["A-2"],
    entries: ["", hash, hash],
  });
  expect(lost?.entries?.[1]).toBe(lost?.entries?.[2]);
  expect(warnings).toEqual({
    key: "launch_warnings",
    count: 1,
    refs: ["codex_approval"],
    entries: [hash],
  });
  expect(orphans).toEqual({
    key: "orphan_processes",
    count: 1,
    refs: ["pid:42"],
    entries: [hash],
  });
});

test("C-1095: entries are bounded and identify by every naming field", () => {
  const many = Array.from({ length: PATROL_FINDING_ENTRIES + 3 }, (_, i) => ({
    id: `A-${i}`,
  }));
  const [lost] = patrolFindings({ lost: many });
  expect(lost?.count).toBe(PATROL_FINDING_ENTRIES + 3);
  expect(lost?.entries).toHaveLength(PATROL_FINDING_ENTRIES);
  // Two reconcile findings of one kind differ by when they were first seen;
  // their last sighting is not part of the identity.
  const [a] = patrolFindings({
    findings: [
      {
        kind: "build_cleanup_rejected",
        first_seen_at: "t1",
        last_seen_at: "x",
      },
    ],
  });
  const [b] = patrolFindings({
    findings: [
      {
        kind: "build_cleanup_rejected",
        first_seen_at: "t1",
        last_seen_at: "y",
      },
    ],
  });
  const [c] = patrolFindings({
    findings: [
      {
        kind: "build_cleanup_rejected",
        first_seen_at: "t2",
        last_seen_at: "y",
      },
    ],
  });
  expect(a?.entries).toEqual(b?.entries);
  expect(a?.entries).not.toEqual(c?.entries);
});

describe("C-1095 changed findings", () => {
  const read = (diagnostics: Record<string, unknown>) =>
    patrolFindings(diagnostics);
  const escalated = (...ids: string[]) =>
    ids.map((id) => ({ id, event_id: `E-${id}`, kind: "comment" }));

  test("without a previous check every finding is new", () => {
    const now = read({ escalated: escalated("N-1") });
    expect(changedPatrolFindings(undefined, now)).toEqual(now);
  });

  test("the same entries again are not new, in any order", () => {
    const before = patrolSeen(read({ escalated: escalated("N-1", "N-2") }));
    expect(
      changedPatrolFindings(
        before,
        read({ escalated: escalated("N-2", "N-1") }),
      ),
    ).toEqual([]);
  });

  test("a new key, a new entry, a replaced entry or a higher count is new", () => {
    const before = patrolSeen(read({ escalated: escalated("N-1", "N-2") }));
    const keys = (diagnostics: Record<string, unknown>) =>
      changedPatrolFindings(before, read(diagnostics)).map((f) => f.key);
    expect(
      keys({ escalated: escalated("N-1", "N-2"), lost: [{ id: "A-1" }] }),
    ).toEqual(["lost"]);
    expect(keys({ escalated: escalated("N-1", "N-2", "N-3") })).toEqual([
      "escalated",
    ]);
    expect(keys({ escalated: escalated("N-1", "N-3") })).toEqual(["escalated"]);
    // Repeats count: a second entry with the same identity is new.
    const one = patrolSeen(read({ lost: [{ id: "A-1" }] }));
    expect(
      changedPatrolFindings(
        one,
        read({ lost: [{ id: "A-1" }, { id: "A-1" }] }),
      ),
    ).toHaveLength(1);
  });

  test("entries that only went away are not new", () => {
    const before = patrolSeen(
      read({ escalated: escalated("N-1", "N-2"), lost: [{ id: "A-1" }] }),
    );
    expect(
      changedPatrolFindings(before, read({ escalated: escalated("N-2") })),
    ).toEqual([]);
  });

  test("findings without entry hashes compare by their refs", () => {
    const before = patrolSeen([{ key: "lost", count: 1, refs: ["A-1"] }]);
    expect(
      changedPatrolFindings(before, [{ key: "lost", count: 1, refs: ["A-1"] }]),
    ).toEqual([]);
    expect(
      changedPatrolFindings(before, [{ key: "lost", count: 1, refs: ["A-2"] }]),
    ).toHaveLength(1);
  });
});
