import { expect, test } from "vitest";
import {
  type CheckRecoveryOutcome,
  canRecheckRecovery,
  checkRecoveryRetryable,
  checkRecoveryRetryDelay,
  DEFAULT_CHECK_RECOVERY_OCCUPIED_LIMIT_MS,
  DEFAULT_CHECK_RECOVERY_RETRY_CAP_MS,
  sameCheckRecoveryOutcome,
} from "./check-recovery.js";
import { actor, human } from "./commands/test-fixtures.js";

const outcome: CheckRecoveryOutcome = {
  status: "manual_attention",
  reason: "unverified",
  processes: [],
};
test("only a same-project human/system can explicitly reactivate recovery", () => {
  expect(canRecheckRecovery(human, human.project_id)).toBe(true);
  expect(
    canRecheckRecovery(
      { kind: "system", project_id: human.project_id },
      human.project_id,
    ),
  ).toBe(true);
  expect(canRecheckRecovery(actor(), human.project_id)).toBe(false);
  expect(canRecheckRecovery(human, "other-project")).toBe(false);
});
test("invariant: repeated observations are not transitions, while changed diagnostics are", () => {
  expect(sameCheckRecoveryOutcome(undefined, outcome)).toBe(false);
  expect(
    sameCheckRecoveryOutcome(outcome, { ...outcome, evidence: "a".repeat(64) }),
  ).toBe(true);
  expect(
    sameCheckRecoveryOutcome(outcome, { ...outcome, stage: "target_identity" }),
  ).toBe(false);
  expect(
    sameCheckRecoveryOutcome(outcome, {
      status: "cleaned",
      reason: "complete",
      processes: [],
    }),
  ).toBe(false);
  const processes = [
    { pid: 12, state: "D", wchan: "exit_mm" },
    { pid: 13, state: "unknown", wchan: "unknown" },
  ];
  expect(
    sameCheckRecoveryOutcome(
      { ...outcome, processes },
      { ...outcome, processes: processes.toReversed() },
    ),
  ).toBe(true);
});
test("C-1114 invariant: only transient outcomes are retried by the host, identity mismatches stay manual", () => {
  expect(checkRecoveryRetryable(undefined)).toBe(false);
  expect(
    checkRecoveryRetryable({
      status: "cleaned",
      reason: "complete",
      processes: [],
    }),
  ).toBe(false);
  expect(
    checkRecoveryRetryable({ status: "busy", reason: "locked", processes: [] }),
  ).toBe(true);
  for (const reason of [
    "occupied",
    "transport",
    "locked",
    "exclusion_unproven",
  ] as const)
    expect(checkRecoveryRetryable({ ...outcome, reason })).toBe(true);
  for (const stage of [
    "transport",
    "processes",
    "removal",
    "absence",
    "ownership",
  ] as const)
    expect(checkRecoveryRetryable({ ...outcome, stage })).toBe(true);
  for (const stage of [
    "lock",
    "repository_identity",
    "mounts",
    "target_identity",
    "registration",
    "inventory",
  ] as const)
    expect(checkRecoveryRetryable({ ...outcome, stage })).toBe(false);
  expect(checkRecoveryRetryable(outcome)).toBe(false);
});
test("C-1114 invariant: the retry delay doubles from the interval and never exceeds the cap", () => {
  const base = 300_000,
    cap = 1_800_000;
  expect(
    [0, 1, 2, 3, 4, 100].map((n) => checkRecoveryRetryDelay(base, n, cap)),
  ).toEqual([base, 600_000, 1_200_000, cap, cap, cap]);
  expect(checkRecoveryRetryDelay(base, -1, cap)).toBe(base);
  // A cap below the interval never retries faster than the interval.
  expect(checkRecoveryRetryDelay(base, 3, 1000)).toBe(base);
  expect(DEFAULT_CHECK_RECOVERY_RETRY_CAP_MS).toBe(1_800_000);
  expect(DEFAULT_CHECK_RECOVERY_OCCUPIED_LIMIT_MS).toBe(7_200_000);
});
