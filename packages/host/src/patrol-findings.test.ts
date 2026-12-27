import { expect, test } from "vitest";
import {
  PATROL_FINDING_KEYS,
  PATROL_FINDING_REFS,
  patrolFindings,
} from "./patrol-findings.js";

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
  });
  expect(lost).toEqual({ key: "lost", count: 3, refs: ["A-2"] });
  expect(warnings).toEqual({
    key: "launch_warnings",
    count: 1,
    refs: ["codex_approval"],
  });
  expect(orphans).toEqual({
    key: "orphan_processes",
    count: 1,
    refs: ["pid:42"],
  });
});
