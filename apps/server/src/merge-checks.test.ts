import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CardId,
  Event,
  GitPublicationGuard,
  MergeBatch,
  MergeCheckView,
} from "@cardigan/domain";
import {
  completeHumanAction,
  createHostOpsAssignment,
  HOST_OPS_ROLE_TOOLS,
  hasVerifiedMergeNoop,
  latestMergeCheck,
  listNeedsYou,
  type MergePlan,
  mergeAttention,
  mergeBatches,
  prechecks,
  prepareCheck,
  prepareMergePlan,
  prepareRecheck,
  recheckMerge,
  recordMergeCheck,
  requestCheck,
  requestHumanAction,
  requestRecheck,
  resumeAttention,
  updateCard,
} from "@cardigan/domain";
import type { CentralProject, PreparedMerge } from "@cardigan/git-service";
import {
  acquireMergeCheckCapacity,
  CHECKOUT_LIMITS,
  type CheckExecutor,
  type CheckHandle,
  type CheckoutInput,
  type CheckoutResult,
  CheckRecovery,
  type CheckRequest,
  checkStepFingerprint,
  ExecutorPreparationError,
  executorFingerprint,
  loadMergeGateConfig,
  type ProjectMergeGate,
  runCapacitySnapshot,
  SshCheckExecutor,
  type sweepCheckoutOrphans,
  verifiedCheckoutContext,
} from "@cardigan/host";
import { loadCommandState, persistEffect } from "@cardigan/mcp-server";
import { routeEvent } from "@cardigan/router";
import type { recoverCheckDirectory } from "@cardigan/runtime-herdr";
import { CheckHandoffs } from "@cardigan/store";
import { afterEach, expect, test, vi } from "vitest";
import { recheckVerifier } from "../../../packages/domain/src/commands/request-recheck/test-fixtures.js";
import { value } from "../../../packages/domain/src/commands/test-fixtures.js";
import {
  workerFile,
  workerLine,
  workerReport,
} from "../../../packages/host/test-support/worker-failure.js";
import { seedReturnedRecheck } from "../../../packages/mcp-server/test-support/request-recheck.js";
import { CandidatePushNotStarted } from "./git.js";
import {
  acceptThroughMergeGate,
  type M4Fixture,
  m4Fixture,
  m4Scenario,
  mergeConfirmation,
} from "./m4-fixtures.js";
import { MergeChecks } from "./merge-checks.js";
import { MergeExecutor, startMergeLoop } from "./merge-loop.js";
import { MergeLockBusy, withPublication } from "./publication-lock.js";
import { RepositoryCheckCalls } from "./repository-check-calls.js";
import {
  batchCallHistory,
  callOpened,
  callSettled,
  type RepositoryReceipt,
  repositoryCheckWait,
  repositoryWaitOverdue,
} from "./repository-check-wait.js";
import { executionCapacity } from "./web/execution-capacity.js";
import { cardDetail, needsYou } from "./web/read.js";

const required = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error("Missing fixture value");
  return value;
};
const fixtures: M4Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.reverse()) f.close();
  fixtures.length = 0;
});
const passed: CheckoutResult = {
  status: "passed",
  checks: [{ name: "test", status: "passed", exit_code: 0 }],
  cleanup_errors: [],
};
async function fixture(
  policy: "auto" | "confirm" = "confirm",
  options: Parameters<typeof m4Fixture>[0] = {},
) {
  const f = m4Fixture(options);
  fixtures.push(f);
  const scenario = m4Scenario(f, policy);
  const { completion } = await acceptThroughMergeGate(
    f,
    scenario,
    "a".repeat(40),
  );
  const check = () =>
    latestMergeCheck(f.state().events, scenario.card.id, completion.id);
  return { f, scenario, completion, check };
}
function controller(f: M4Fixture) {
  let base = "a".repeat(40),
    tree = "c".repeat(40),
    sha = "b".repeat(40);
  let settings: ProjectMergeGate = {
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: { SECRET: "fixture-secret" },
    totalTimeoutMs: 1000,
  };
  const run = vi.fn(async (input: CheckoutInput) => {
    input.onReady?.();
    return passed;
  });
  const git = {
    projectOf: (id: string) => ({
      project_id: id,
      source_repo: "fixture",
      base_branch: "main",
    }),
    sync: vi.fn(async () => "up_to_date" as const),
    merge: vi.fn(async () => {
      throw new Error("Legacy merge must not be used");
    }),
    baseline: vi.fn(async () => base),
    prepare: vi.fn(
      async (
        _project: CentralProject,
        _plan: MergePlan,
      ): Promise<PreparedMerge> => ({
        status: "candidate",
        candidate_sha: sha,
        tree_sha: tree,
        previous_sha: base,
      }),
    ),
    publish: vi.fn(
      async (
        _project: CentralProject,
        _completion: string,
        candidate: Extract<PreparedMerge, { status: "candidate" }>,
        guard: GitPublicationGuard,
      ) => {
        if (
          !guard(() => {
            base = candidate.candidate_sha;
          })
        )
          return { status: "stale" as const };
        return {
          status: "merged" as const,
          merge_sha: candidate.candidate_sha,
          tree_sha: candidate.tree_sha,
          previous_sha: candidate.previous_sha,
        };
      },
    ),
    distribute: vi.fn(async () => {}),
    changedPaths: vi.fn(
      async (): Promise<readonly string[]> => ["docs/guide.md"],
    ),
    readCandidateTests: vi.fn(
      async (_project: CentralProject, commit: string) => ({
        candidate_sha: commit,
        tree_sha: tree,
        files: [{ path: workerFile, mode: "100644", type: "blob" }],
      }),
    ),
    readWorkspace: vi.fn(async () => [
      { dir: "packages/store", name: "@cardigan/store", dependencies: [] },
      {
        dir: "apps/server",
        name: "@cardigan/server",
        dependencies: ["@cardigan/store"],
      },
      { dir: "apps/web", name: "@cardigan/web", dependencies: [] },
      {
        dir: "apps/bad;exit",
        name: "@cardigan/bad",
        dependencies: ["@cardigan/store"],
      },
    ]),
  };
  const errors = vi.fn();
  const notices = vi.fn();
  const options = {
    recoveryInspectionIntervalMs: 60_000,
    sweep: vi.fn<typeof sweepCheckoutOrphans>(async () => {}),
    recover: vi.fn<typeof recoverCheckDirectory>(
      async (_execution, request) => {
        request.confirmAbsence();
        return { status: "cleaned", reason: "complete", processes: [] };
      },
    ),
    store: f.store,
    execution: { mode: "local" as const, dataDir: f.dataDir },
    git,
    run,
    clock: f.clock,
    onError: errors,
    report: notices,
    configuration: { errors: [], forProject: () => settings },
  };
  const gate = new MergeChecks(options);
  return {
    gate,
    git,
    run,
    errors,
    notices,
    options,
    setConfig: (value: ProjectMergeGate) => {
      settings = value;
    },
    advance: (differentTree = false, step = 0) => {
      base = (step === 0 ? "d" : step === 1 ? "1" : "4").repeat(40);
      sha = (step === 0 ? "e" : step === 1 ? "2" : "5").repeat(40);
      if (differentTree)
        tree = (step === 0 ? "f" : step === 1 ? "3" : "6").repeat(40);
    },
  };
}

test("checks precede confirmation; a passed tree publishes only after human approval", async () => {
  const { f, check, scenario } = await fixture();
  const c = controller(f);
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(check()).not.toHaveProperty("scope");
  expect(c.git.changedPaths).not.toHaveBeenCalled();
  expect(c.git.readWorkspace).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
  await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(c.git.prepare).toHaveBeenCalledTimes(1);
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
  await c.gate.tick([f.project_id]);
  expect(f.card().status).toBe("done");
  expect(c.git.publish).toHaveBeenCalledTimes(1);
  expect(c.errors).not.toHaveBeenCalled();
});

test("C-112: a read-only human action leaves the check running; a merge-blocking one is logged once with its id", async () => {
  const { f, check, scenario } = await fixture();
  const ask = (blocks_merge: boolean) =>
    f.apply((s, a, p) =>
      requestHumanAction(
        s,
        a,
        {
          card_id: scenario.card.id,
          instructions: "请查看主机日志",
          why_human: "只有主机能看",
          expected_return: "日志摘要",
          blocked_work_items: [],
          ...(blocks_merge
            ? { blocks_merge, prerequisite: "credential" as const }
            : {}),
        },
        p,
      ),
    );
  ask(false);
  const c = controller(f);
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(c.errors).not.toHaveBeenCalled();
  const blocking = ask(true);
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  const messages = c.notices.mock.calls
    .map((call) => String(call[0]))
    .filter((m) => m.includes("merge checks skipped"));
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain(
    `merge checks skipped ${f.project_id}/${scenario.card.id}`,
  );
  expect(messages[0]).toContain(blocking.id);
});

test("C-112: a passed check whose publication is held logs the confirmed plan's reason once", async () => {
  const { f, check, scenario } = await fixture();
  const c = controller(f);
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "hold");
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(
    f.state().events.filter((e) => e.type === "merge_check_blocked"),
  ).toEqual([]);
  const messages = c.notices.mock.calls.map((call) => String(call[0]));
  expect(messages).toEqual([
    `[${f.clock.now()}] merge checks publish skipped ${f.project_id}/${scenario.card.id}: illegal_transition: Merge confirmation has not been granted for this completion`,
  ]);
});

test("C-178: blocked checks persist one timeline entry across executor restart, then one release", async () => {
  const { f, scenario, check } = await fixture();
  const h = f.apply((s, a, p) =>
    requestHumanAction(
      s,
      a,
      {
        card_id: scenario.card.id,
        instructions: "轮换合并凭据",
        why_human: "需人执行",
        expected_return: "完成",
        blocked_work_items: [],
        blocks_merge: true,
        prerequisite: "external_account" as const,
      },
      p,
    ),
  );
  const c = controller(f);
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  const restarted = new MergeChecks(c.options);
  await restarted.tick([f.project_id]);
  expect(check()).toBeUndefined();
  expect(c.run).not.toHaveBeenCalled();
  const blocked = f
    .state()
    .events.filter((e) => e.type === "merge_check_blocked");
  expect(blocked).toHaveLength(1);
  const detail = cardDetail(f.state(), scenario.card.id);
  expect(detail?.card.merge_check_blockers).toMatchObject([
    { label: h.id, detail: "轮换合并凭据", started_at: f.clock.now() },
  ]);
  expect(
    detail?.timeline.find((t) => t.event_type === "merge_check_blocked"),
  ).toMatchObject({
    type: "system",
    merge_check_blocker: { label: h.id },
  });
  f.apply((s, a, p) =>
    completeHumanAction(s, a, { human_action_id: h.id, text: "完成" }, p),
  );
  await restarted.tick([f.project_id]);
  await restarted.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(
    f.state().events.filter((e) => e.type === "merge_check_unblocked"),
  ).toHaveLength(1);
  expect(
    cardDetail(f.state(), scenario.card.id)?.card.merge_check_blockers,
  ).toBeUndefined();
});

test("C-178: invalid configuration has a safe persistent reason until repaired", async () => {
  const { f, scenario } = await fixture();
  const c = controller(f);
  c.setConfig({
    status: "invalid",
    reason: "private configuration diagnostic",
  });
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  const detail = cardDetail(f.state(), scenario.card.id);
  expect(detail?.card.merge_check_blockers).toMatchObject([
    { label: "合并闸门配置" },
  ]);
  expect(JSON.stringify(detail)).not.toContain(
    "private configuration diagnostic",
  );
  expect(
    f.state().events.filter((e) => e.type === "merge_check_blocked"),
  ).toHaveLength(1);
  expect(c.run).not.toHaveBeenCalled();
  c.setConfig({
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: {},
    totalTimeoutMs: 1000,
  });
  await c.gate.tick([f.project_id]);
  expect(
    f.state().events.filter((e) => e.type === "merge_check_unblocked"),
  ).toHaveLength(1);
  expect(c.run).toHaveBeenCalledTimes(1);
});

test("failure holds the baseline, redacts output and waits for explicit recheck", async () => {
  const { f, check, scenario } = await fixture("auto");
  const c = controller(f);
  c.run.mockImplementationOnce(async (input) => {
    input.onReady?.();
    input.onOutput?.("test", "FAIL fixture-secret\n");
    return {
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
      cleanup_errors: [],
    };
  });
  await c.gate.tick([f.project_id]);
  const failed = required(check());
  expect(failed.status).toBe("failed");
  expect(failed.summary).toContain("[REDACTED]");
  expect(
    await readFile(
      join(
        f.dataDir,
        "merge-gate",
        "logs",
        f.project_id,
        required(failed.log_ref),
      ),
      "utf8",
    ),
  ).not.toContain("fixture-secret");
  await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(c.git.publish).not.toHaveBeenCalled();
  f.apply((s, a, p) =>
    recheckMerge(
      { ...s, project_settings: { merge_gate_enabled: true } },
      a,
      { card_id: scenario.card.id },
      p,
    ),
  );
  await c.gate.tick([f.project_id]);
  expect(check()?.attempt_id).not.toBe(failed.attempt_id);
  expect(f.card().status).toBe("done");
  expect(c.run).toHaveBeenCalledTimes(2);
});

test.each([false, true])(
  "baseline changes require another check even with the same tree (different=%s)",
  async (different) => {
    const { f, scenario } = await fixture();
    const c = controller(f);
    await c.gate.tick([f.project_id]);
    c.advance(different);
    f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
    await c.gate.tick([f.project_id]);
    expect(c.run).toHaveBeenCalledTimes(2);
    expect(c.git.publish.mock.calls[0]?.[2]).toMatchObject({
      candidate_sha: "e".repeat(40),
      tree_sha: (different ? "f" : "c").repeat(40),
    });
    expect(f.card().status).toBe("done");
  },
);

test("the whole cross-project queue is persisted and ordered by completion-review time", async () => {
  const { f: later } = await fixture("auto", {
    project_id: "a-later",
    clock: { now: () => "2030-01-02T00:00:00.000Z" },
  });
  const { f: earlier } = await fixture("auto", {
    project_id: "z-earlier",
    dataDir: later.dataDir,
  });
  const c = controller(later),
    order: string[] = [];
  c.run.mockImplementation(async (input) => {
    order.push(input.project);
    if (order.length === 1)
      expect(
        later.state().events.some((e) => e.type === "merge_check_queued"),
      ).toBe(true);
    input.onReady?.();
    return passed;
  });
  await c.gate.tick([later.project_id, earlier.project_id]);
  expect(order).toEqual([earlier.project_id, later.project_id]);
  expect(c.run.mock.calls.every(([input]) => input.serialize)).toBe(true);
});

test("shutdown interrupts the active check; restart queues a new attempt without publishing twice", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  const started = Promise.withResolvers<void>();
  c.run.mockImplementationOnce(
    (input) =>
      new Promise((resolve) => {
        input.onReady?.();
        started.resolve();
        input.signal?.addEventListener(
          "abort",
          () =>
            resolve({ status: "interrupted", checks: [], cleanup_errors: [] }),
          { once: true },
        );
      }),
  );
  const running = c.gate.tick([f.project_id]);
  await started.promise;
  const old = check()?.attempt_id;
  c.gate.stop();
  await running;
  expect(check()?.status).toBe("interrupted");
  expect(c.git.publish).not.toHaveBeenCalled();
  const restarted = new MergeChecks(c.options);
  await restarted.tick([f.project_id]);
  await restarted.tick([f.project_id]);
  expect(check()?.attempt_id).not.toBe(old);
  expect(f.card().status).toBe("done");
  expect(c.git.publish).toHaveBeenCalledTimes(1);
});

test.each(["queued", "running"] as const)(
  "restart recovers persisted %s without waiting forever",
  async (status) => {
    const { f, scenario, completion, check } = await fixture("auto");
    const c = controller(f);
    const identity = {
      card_id: scenario.card.id,
      completion_id: completion.id,
      attempt_id: "orphan-attempt",
      candidate_sha: "b".repeat(40),
      tree_sha: "c".repeat(40),
    };
    for (const next of status === "running"
      ? (["queued", "running"] as const)
      : (["queued"] as const))
      f.apply(
        (s, a, p) =>
          recordMergeCheck(
            { ...s, project_settings: { merge_gate_enabled: true } },
            a,
            { ...identity, status: next },
            p,
          ),
        { kind: "system", project_id: f.project_id },
      );
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe("passed");
    expect(check()?.attempt_id).not.toBe(identity.attempt_id);
    // C-876: an attempt left by an earlier server names the restart.
    const { MERGE_CHECK_RESTART_INTERRUPTED } = await import(
      "./merge-checks.js"
    );
    expect(
      f
        .state()
        .events.filter(
          (e) =>
            e.type === "merge_check_finished" &&
            (e.payload as { status: string }).status === "interrupted",
        )
        .map((e) => (e.payload as { summary?: string }).summary),
    ).toEqual([MERGE_CHECK_RESTART_INTERRUPTED]);
  },
);

test("C-466: an SSH distribution lock timeout keeps the original attempt queued for retry", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  const serial = c.gate as unknown as {
    serial(project: string, work: () => Promise<void>): Promise<void>;
  };
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const dispatch = SshCheckExecutor.prototype.dispatch;
  const spy = vi
    .spyOn(SshCheckExecutor.prototype, "dispatch")
    .mockImplementationOnce(function (this: SshCheckExecutor, request) {
      void serial.serial(f.project_id, () => held.promise);
      const waiting = dispatch.call(this, request);
      entered.resolve();
      return waiting;
    });
  vi.useFakeTimers();
  const round = c.gate.tick([f.project_id]);
  try {
    await entered.promise;
    const attempt = required(check()).attempt_id;
    await vi.advanceTimersByTimeAsync(CHECKOUT_LIMITS.lockWaitMs + 1);
    held.resolve();
    await round;
    expect(check()).toMatchObject({ status: "queued", attempt_id: attempt });
    expect(capacity(f).checks).toEqual({});
    expect(c.errors).toHaveBeenCalledWith(expect.any(MergeLockBusy));
    expect(c.git.distribute).not.toHaveBeenCalled();
    expect(c.run).not.toHaveBeenCalled();
    expect(c.git.publish).not.toHaveBeenCalled();
    expect(
      f
        .state()
        .events.some((e) =>
          [
            "merge_failed",
            "merge_check_started",
            "merge_check_finished",
            "merge_executor_unreachable",
          ].includes(e.type),
        ),
    ).toBe(false);
    await c.gate.tick([f.project_id]);
    expect(check()).toMatchObject({ status: "passed", attempt_id: attempt });
    expect(c.git.distribute).toHaveBeenCalledOnce();
    expect(c.run).toHaveBeenCalledOnce();
    expect(c.git.publish).toHaveBeenCalledOnce();
  } finally {
    held.resolve();
    await round;
    spy.mockRestore();
    vi.useRealTimers();
  }
});

test("a distribution failure is recorded without pretending any check ran or retrying automatically", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.git.distribute.mockRejectedValue(new Error("fixture-secret"));
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(check()).toMatchObject({ status: "failed", checks: [] });
  expect(f.state().events.some((e) => e.type === "merge_check_started")).toBe(
    false,
  );
  expect(c.git.distribute).toHaveBeenCalledTimes(1);
  expect(c.run).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
});

test("invalid config never falls back, and verified noop still requires confirmation", async () => {
  const { f, scenario } = await fixture();
  const c = controller(f);
  c.setConfig({ status: "invalid", reason: "bad" });
  expect(c.gate.configured(f.project_id)).toBe(true);
  await c.gate.tick([f.project_id]);
  expect(c.git.prepare).not.toHaveBeenCalled();
  c.setConfig({
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: {},
    totalTimeoutMs: 1000,
  });
  c.git.prepare.mockResolvedValue({
    status: "noop",
    branch_sha: "a".repeat(40),
  });
  await c.gate.tick([f.project_id]);
  expect(f.card().status).toBe("awaiting_merge");
  const visible = () =>
    listNeedsYou(
      { ...f.state(), project_settings: { merge_gate_enabled: true } },
      {
        kind: "human" as const,
        project_id: f.project_id,
        member_id: "M-1",
        project_role: "owner" as const,
        via: "cli" as const,
      },
    );
  const before = visible();
  expect(before.ok && before.value.data.decisions.map((q) => q.id)).toContain(
    required(mergeConfirmation(f, scenario.card.id)).id,
  );
  expect(before.ok && before.value.data.waiting_merge_checks_count).toBe(0);
  expect(
    needsYou(f.state(), f.clock.now(), "enabled").decisions,
  ).toContainEqual(
    expect.objectContaining({
      merge_confirmation: expect.objectContaining({
        merge_noop: true,
        merge_check: null,
      }),
    }),
  );
  await c.gate.tick([f.project_id]);
  const restarted = new MergeChecks(c.options);
  await restarted.tick([f.project_id]);
  expect(
    f.state().events.filter((e) => e.type === "merge_preparation_recorded"),
  ).toHaveLength(1);
  expect(
    f.state().events.filter((e) => e.type === "merge_check_finished"),
  ).toHaveLength(0);
  expect(f.card().status).toBe("awaiting_merge");
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
  await c.gate.tick([f.project_id]);
  expect(f.card().status).toBe("done");
  expect(c.run).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(prepareMergePlan(f.state(), scenario.card.id).ok).toBe(false);
});

test("C-115: a noop confirmation returns to waiting when the baseline requires checks again", async () => {
  const { f, scenario } = await fixture();
  const c = controller(f);
  c.git.prepare.mockResolvedValueOnce({
    status: "noop",
    branch_sha: "a".repeat(40),
  });
  await c.gate.tick([f.project_id]);
  const q = required(mergeConfirmation(f, scenario.card.id));
  expect(
    needsYou(f.state(), f.clock.now(), "enabled").decisions.map((q) => q.id),
  ).toContain(q.id);
  c.advance(true);
  c.run.mockResolvedValue({
    ...passed,
    status: "failed",
    checks: [{ name: "test", status: "failed", exit_code: 1 }],
  });
  await c.gate.tick([f.project_id]);
  expect(
    needsYou(f.state(), f.clock.now(), "enabled").decisions.map((q) => q.id),
  ).toContain(q.id);
  expect(
    needsYou(f.state(), f.clock.now(), "enabled").waiting_merge_checks_count,
  ).toBe(0);
  expect(
    needsYou(f.state(), f.clock.now(), "enabled").decisions.find(
      (d) => d.id === q.id,
    )?.merge_confirmation?.blockers?.length,
  ).toBeGreaterThan(0);
  expect(f.card().status).toBe("awaiting_merge");
  expect(c.git.publish).not.toHaveBeenCalled();
});

test.each(["failed", "timed_out"] as const)(
  "returning a confirmed %s completion prevents later merge-loop publication",
  async (status) => {
    const { f, scenario, check, completion } = await fixture();
    const c = controller(f);
    const decision = required(mergeConfirmation(f, scenario.card.id));
    f.decide(decision, "merge");
    c.run.mockImplementation(async (input) => {
      input.onReady?.();
      return {
        status,
        checks: [{ name: "test", status, exit_code: 1 }],
        cleanup_errors: [],
      };
    });
    await c.gate.tick([f.project_id]);
    // C-116: a step timeout is rerun automatically once before PM sees it.
    const runs = status === "timed_out" ? 2 : 1;
    if (status === "timed_out") await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe(status);
    expect(c.run).toHaveBeenCalledTimes(runs);
    expect(c.git.publish).not.toHaveBeenCalled();
    f.decide(decision, "request_changes");
    await c.gate.tick([f.project_id]);
    expect(c.run).toHaveBeenCalledTimes(runs);
    expect(c.git.publish).not.toHaveBeenCalled();
    expect(c.errors).not.toHaveBeenCalled();
    expect(f.card().status).toBe("in_progress");
    expect(
      f.state().deliveries.find((d) => d.id === completion.id)?.status,
    ).toBe("superseded");
    expect(f.state().decisions.find((q) => q.id === decision.id)?.status).toBe(
      "superseded",
    );
  },
);

const vitestTimeout = ` RUN  v5.1.0 /repo

 ❯ src/a.test.ts (2 tests | 1 failed) 5012ms
   × slow 5004ms

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  src/a.test.ts > slow
Error: Test timed out in 5000ms.
If this is a long-running test, pass a timeout value as the last argument or configure it globally with "testTimeout".

 Test Files  1 failed (1)
`;
const vitestAssertion = vitestTimeout.replace(
  "Error: Test timed out in 5000ms.",
  "AssertionError: expected 1 to be 2",
);
const vitestFailure =
  (output: string) =>
  async (input: CheckoutInput): Promise<CheckoutResult> => {
    input.onReady?.();
    input.onOutput?.("test", output);
    return {
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
      cleanup_errors: [],
    };
  };
const autoReruns = (f: M4Fixture) =>
  f
    .state()
    .events.filter(
      (e) =>
        e.type === "merge_check_requeued" &&
        (e.payload as { via?: string }).via === "timeout_auto_rerun",
    );

test("C-116: a vitest timeout failure is requeued automatically once and then passes", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.run.mockImplementationOnce(vitestFailure(vitestTimeout));
  await c.gate.tick([f.project_id]);
  // The rerun is already queued as a fresh attempt for the same tree.
  expect(check()?.status).toBe("queued");
  expect(autoReruns(f)).toHaveLength(1);
  expect(f.state().timeline.map((t) => t.body)).toContain("因超时自动重跑");
  expect(
    f.state().events.find((e) => e.type === "merge_check_finished")?.payload,
  ).toMatchObject({ status: "failed", timeout_only: true, auto_rerun: true });
  await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(2);
  expect(check()?.status).toBe("passed");
  expect(f.card().status).toBe("done");
  expect(c.errors).not.toHaveBeenCalled();
});

test("C-116: a second timeout failure for the same completion waits for PM", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.run.mockImplementation(vitestFailure(vitestTimeout));
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(check()).toMatchObject({ status: "failed", timeout_only: true });
  await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(2);
  expect(autoReruns(f)).toHaveLength(1);
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(f.card().status).toBe("awaiting_merge");
});

test("C-116: an assertion failure is not requeued automatically", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.run.mockImplementationOnce(vitestFailure(vitestAssertion));
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("failed");
  expect(check()?.timeout_only).toBeUndefined();
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(autoReruns(f)).toHaveLength(0);
});

test.each([
  ["with a full report", vitestAssertion],
  // V-436: cut off before vitest printed its report.
  [
    "cut off before the report",
    " RUN  v5.1.0 /repo\n\n × a.test.ts > value 6ms\n   → expected 1 to be 2 // Object.is equality\n",
  ],
])(
  "C-116: a step timeout after an assertion failure is not requeued automatically (%s)",
  async (_name, output) => {
    const { f, check } = await fixture("auto");
    const c = controller(f);
    c.run.mockImplementationOnce(async (input) => {
      input.onReady?.();
      input.onOutput?.("test", output);
      return {
        status: "timed_out",
        checks: [{ name: "test", status: "timed_out", exit_code: null }],
        cleanup_errors: [],
      };
    });
    await c.gate.tick([f.project_id]);
    await c.gate.tick([f.project_id]);
    expect(check()).toMatchObject({ status: "timed_out" });
    expect(check()?.timeout_only).toBeUndefined();
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(autoReruns(f)).toHaveLength(0);
  },
);

test("fake host_ops MCP recheck retries a failed check and the existing merge gate passes it", async () => {
  const { f, scenario, check } = await fixture();
  const c = controller(f);
  c.run.mockImplementationOnce(async (input) => {
    input.onReady?.();
    return {
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
      cleanup_errors: [],
    };
  });
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("failed");
  const { createHostOpsAssignment, HOST_OPS_ROLE_TOOLS } = await import(
    "@cardigan/domain"
  );
  const { HostOpsService } = await import("@cardigan/host");
  const { authenticate, hostOpsTools, unwrap } = await import(
    "@cardigan/mcp-server"
  );
  f.store.uow.run((tx) =>
    tx.roles.put(f.project_id, {
      role_id: "host_ops",
      role_version: 1,
      allowed_tools: HOST_OPS_ROLE_TOOLS,
      capabilities: [],
    }),
  );
  const ops = f.apply((s, a, p) =>
    createHostOpsAssignment(s, a, {}, p),
  ).assignment;
  const issued = f.store.issueToken({
    project_id: f.project_id,
    assignment_id: ops.id,
    role: { role_version: 1, allowed_tools: HOST_OPS_ROLE_TOOLS },
  });
  const host = new HostOpsService({
    store: f.store,
    runtime: {} as never,
    snapshot: async () => {
      throw new Error("Recheck must not launch terminals");
    },
    settings: () => ({ merge_gate_enabled: true }),
    clock: f.clock,
  });
  const tool = required(
    hostOpsTools({ hostOps: host.tools }).find(
      (t) => t.name === "host_ops_recheck_merge",
    ),
  );
  await tool.handler(
    { card_id: scenario.card.id, idempotency_key: "retry-check" },
    { store: f.store, identity: unwrap(authenticate(f.store, issued.token)) },
  );
  expect(check()?.status).toBe("queued");
  expect(
    f.state().events.find((e) => e.type === "host_ops_action_taken"),
  ).toMatchObject({
    actor: { assignment_id: ops.id },
    payload: { tool: "host_ops_recheck_merge", target_id: scenario.card.id },
  });
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
});

test("C-854: a publication that never returns is aborted at its deadline without moving the baseline; host_ops runs it again on the same check", async () => {
  vi.stubEnv("CARDIGAN_MERGE_STEP_TIMEOUT_MS", "300");
  try {
    const { f, scenario, check, completion } = await fixture();
    const c = controller(f);
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe("passed");
    f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
    const late: boolean[] = [];
    const publish = c.git.publish.getMockImplementation();
    const abandoned: Promise<void>[] = [];
    c.git.publish.mockImplementation(async (_p, _c, _candidate, guard) => {
      // Stuck past the deadline, then tries to publish anyway.
      const { promise, resolve } = Promise.withResolvers<void>();
      abandoned.push(promise);
      await new Promise((wait) => setTimeout(wait, 600));
      late.push(
        guard(() => {
          throw new Error("an aborted step must not move the baseline");
        }),
      );
      resolve();
      return { status: "stale" as const };
    });
    await c.gate.tick([f.project_id]);
    expect(f.card().status).toBe("awaiting_merge");
    const failures = () =>
      f
        .state()
        .events.filter((e) => e.type === "merge_failed")
        .map((e) => (e.payload as { result?: { reason?: string } }).result);
    expect(failures()).toEqual([
      {
        kind: "failed",
        reason: `合并 ${scenario.card.id} 在「发布合并」环节失败：超过 1 秒未返回，已中止该步骤（限时 CARDIGAN_MERGE_STEP_TIMEOUT_MS）。未发布未经检查的代码`,
      },
    ]);
    await Promise.all(abandoned);
    expect(late.length).toBeGreaterThan(0);
    expect(late.every((authorized) => authorized === false)).toBe(true);
    if (publish) c.git.publish.mockImplementation(publish);
    // Host diagnostics name the failure and the entry to use.
    const state = () =>
      f.store.uow.read((tx) =>
        loadCommandState(tx, f.project_id, { merge_gate_enabled: true }),
      );
    expect(mergeAttention(state(), f.clock.now())).toEqual([
      expect.objectContaining({
        card_id: scenario.card.id,
        completion_id: completion.id,
        kind: "merge_failed",
        next_step: expect.stringContaining("host_ops_recheck_merge"),
      }),
    ]);
    const { createHostOpsAssignment, HOST_OPS_ROLE_TOOLS } = await import(
      "@cardigan/domain"
    );
    const { HostOpsService } = await import("@cardigan/host");
    const { authenticate, hostOpsTools, unwrap } = await import(
      "@cardigan/mcp-server"
    );
    f.store.uow.run((tx) =>
      tx.roles.put(f.project_id, {
        role_id: "host_ops",
        role_version: 1,
        allowed_tools: HOST_OPS_ROLE_TOOLS,
        capabilities: [],
      }),
    );
    const ops = f.apply((s, a, p) =>
      createHostOpsAssignment(s, a, {}, p),
    ).assignment;
    const issued = f.store.issueToken({
      project_id: f.project_id,
      assignment_id: ops.id,
      role: { role_version: 1, allowed_tools: HOST_OPS_ROLE_TOOLS },
    });
    const host = new HostOpsService({
      store: f.store,
      runtime: {} as never,
      snapshot: async () => {
        throw new Error("Recheck must not launch terminals");
      },
      settings: () => ({ merge_gate_enabled: true }),
      clock: f.clock,
    });
    const tool = required(
      hostOpsTools({ hostOps: host.tools }).find(
        (t) => t.name === "host_ops_recheck_merge",
      ),
    );
    const deliveries = f.state().deliveries;
    await expect(
      tool.handler(
        { card_id: scenario.card.id, idempotency_key: "retry-merge" },
        {
          store: f.store,
          identity: unwrap(authenticate(f.store, issued.token)),
        },
      ),
    ).resolves.toEqual({ completion_id: completion.id, status: "requeued" });
    expect(f.state().deliveries).toEqual(deliveries);
    expect(mergeAttention(state(), f.clock.now())).toEqual([]);
    // The same passed check publishes; no check ran again.
    await c.gate.tick([f.project_id]);
    expect(f.card().status).toBe("done");
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(check()?.status).toBe("passed");
  } finally {
    vi.unstubAllEnvs();
  }
}, 30_000);

test.each(["checks", "executor"] as const)(
  "a passed, confirmed card publishes while another card's check is still running, exactly once (%s)",
  async (via) => {
    const { f: blocked, check: blockedCheck } = await fixture("auto", {
      project_id: "a-blocked",
    });
    const {
      f: ready,
      scenario,
      check: readyCheck,
    } = await fixture("confirm", {
      project_id: "z-ready",
      dataDir: blocked.dataDir,
      clock: { now: () => "2030-01-02T00:00:00.000Z" },
    });
    const c = controller(blocked);
    const executor = new MergeExecutor({
      store: c.options.store,
      git: c.git,
      clock: c.options.clock,
      onError: c.errors,
      gate: {
        configuration: c.options.configuration,
        execution: c.options.execution,
        run: c.run,
      },
    });
    const projects = [blocked.project_id, ready.project_id];
    // The executor's own background round must not hold up its next pass.
    const tick = () =>
      via === "checks" ? c.gate.tick(projects) : executor.tick();
    // The ready card passes its checks first, then the human confirms it.
    await c.gate.tick([ready.project_id]);
    expect(readyCheck()?.status).toBe("passed");
    ready.decide(required(mergeConfirmation(ready, scenario.card.id)), "merge");

    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>();
    c.run.mockImplementationOnce(async (input) => {
      input.onReady?.();
      started.resolve();
      await finish.promise;
      return passed;
    });
    const round = tick();
    try {
      await started.promise;
      expect(blockedCheck()?.status).toBe("running");
      // P2a-12 D: the other project's lane no longer waits behind this check,
      // so the ready card may already be published here.
      // Two overlapping passes while the other card's check is running.
      await Promise.all([tick(), tick()]);
      expect(ready.card().status).toBe("done");
      expect(blockedCheck()?.status).toBe("running");
      expect(c.git.publish).toHaveBeenCalledTimes(1);
      expect(c.git.publish.mock.calls[0]?.[0]).toMatchObject({
        project_id: ready.project_id,
      });
    } finally {
      finish.resolve();
      await round;
    }
    await tick();
    expect(blocked.card().status).toBe("done");
    expect(
      c.git.publish.mock.calls.map(([project]) => project.project_id).sort(),
    ).toEqual([blocked.project_id, ready.project_id]);
    expect(c.run).toHaveBeenCalledTimes(2);
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test("a background round that throws is reported, frees the slot and never rejects unhandled", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  const projectOf = c.git.projectOf;
  c.git.projectOf = () => {
    throw new Error("fixture-boom");
  };
  const { done } = await c.gate.schedule([f.project_id]);
  await expect(done).resolves.toBeUndefined();
  expect(c.errors).toHaveBeenCalledWith(new Error("fixture-boom"));
  c.git.projectOf = projectOf;
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(f.card().status).toBe("done");
});

test("a background round whose error reporter also throws never rejects unhandled", async () => {
  const { f } = await fixture("auto");
  const c = controller(f);
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  const reported = Promise.withResolvers<void>();
  let calls = 0;
  const git = {
    ...c.git,
    // confirmDue skips the project; the background round then throws.
    projectOf: (id: string) => {
      calls += 1;
      if (calls === 1) return undefined;
      throw new Error(`background-round-error ${id}`);
    },
  };
  const loop = startMergeLoop({
    store: f.store,
    git,
    clock: f.clock,
    intervalMs: 60_000,
    onError: () => {
      reported.resolve();
      throw new Error("error-reporter-threw");
    },
    gate: {
      configuration: c.options.configuration,
      execution: c.options.execution,
      run: c.run,
    },
  });
  try {
    await reported.promise;
    await new Promise((resolve) => setImmediate(resolve));
    await loop.executor.idle();
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    await loop.loop.stop();
    process.off("unhandledRejection", record);
  }
  await expect(loop.loop.done).resolves.toBeUndefined();
  expect(c.run).not.toHaveBeenCalled();
});

test("without a project executor, candidates and checks use the default execution (regression)", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(c.git.distribute).toHaveBeenCalledTimes(1);
  expect(c.git.distribute.mock.calls[0]).toEqual([
    expect.objectContaining({ project_id: f.project_id }),
    c.options.execution,
  ]);
  expect(c.run.mock.calls[0]?.[0].execution).toBe(c.options.execution);
});

test("a project executor receives the candidates and runs the checks; logs stay in the host data directory", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  const executor = {
    name: "cardigan-ci",
    host: "cardigan-ci",
    port: 2222,
    user: "agent",
    hostKeyAlias: "cardigan-ci",
    identityFile: "/data/ssh/ci.key",
    knownHostsFile: "/data/ssh/ci.known_hosts",
    agentRoot: "/srv/cardigan-agent",
    maxConcurrent: 1,
  };
  c.setConfig({
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: {},
    totalTimeoutMs: 1000,
    executor,
  });
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  const target = {
    mode: "agent-ssh",
    dataDir: f.dataDir,
    agentRoot: "/srv/cardigan-agent",
    machine: "cardigan-ci",
    identityFile: "/data/ssh/ci.key",
    knownHostsFile: "/data/ssh/ci.known_hosts",
    host: "cardigan-ci",
    port: 2222,
    user: "agent",
    hostKeyAlias: "cardigan-ci",
  };
  expect(c.git.distribute.mock.calls[0]?.[1]).toMatchObject(target);
  expect(c.run.mock.calls[0]?.[0].execution).toMatchObject(target);
  // Same target object for distribution and execution: no silent fallback.
  expect(c.run.mock.calls[0]?.[0].execution).toEqual(
    c.git.distribute.mock.calls[0]?.[1],
  );
  await expect(
    readFile(
      join(
        f.dataDir,
        "merge-gate",
        "logs",
        f.project_id,
        required(check()?.log_ref),
      ),
      "utf8",
    ),
  ).resolves.toBeTypeOf("string");
});

test("Q-208: an executor shared by two projects blocks the check entirely: no remote run, no local fallback", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  const root = await mkdtemp(join(tmpdir(), "cg-shared-executor-"));
  try {
    const dataDir = join(root, "data"),
      configDir = join(root, "config");
    for (const path of [dataDir, join(dataDir, "ssh"), configDir])
      await mkdir(path, { mode: 0o700 });
    for (const name of ["ci.key", "ci.known_hosts"])
      await writeFile(join(dataDir, "ssh", name), "fictional-not-a-key", {
        mode: 0o600,
      });
    const gate = { checks: [{ name: "test", run: "true" }], executor: "ci" };
    await writeFile(
      join(configDir, "merge-gate.yaml"),
      JSON.stringify({
        executors: {
          ci: {
            host: "cardigan-ci",
            identity_file: "ssh/ci.key",
            known_hosts_file: "ssh/ci.known_hosts",
            agent_root: "/srv/cardigan-agent",
          },
        },
        projects: { [f.project_id]: gate, "p-other": gate },
      }),
      { mode: 0o600 },
    );
    const configuration = await loadMergeGateConfig({
      configDir,
      dataDir,
      projectIds: [f.project_id, "p-other"],
    });
    expect(configuration.forProject(f.project_id)).toMatchObject({
      status: "invalid",
      reason: expect.stringContaining("执行目标 ci 被 2 个项目引用"),
    });
    c.options.configuration.forProject = configuration.forProject;
    expect(c.gate.configured(f.project_id)).toBe(true);
    await c.gate.tick([f.project_id]);
    expect(c.git.prepare).not.toHaveBeenCalled();
    expect(c.git.distribute).not.toHaveBeenCalled();
    expect(c.run).not.toHaveBeenCalled();
    expect(c.git.publish).not.toHaveBeenCalled();
    expect(check()?.status).not.toBe("passed");
    expect(f.state().events.some((e) => e.type === "merge_check_started")).toBe(
      false,
    );
    expect(f.card().status).toBe("awaiting_merge");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  [undefined, "候选同步或检查执行入口失败，请检查执行环境"],
  [3, "根目录缺失、为链接或无法进入"],
  [9, "准备目录为链接或无法进入"],
  [10, "准备目录的真实路径、属主或身份不符"],
  [255, "SSH 通道失败"],
  [0, "完成标记缺失或无效"],
  [42, "命令返回未知错误"],
  [null, "命令未正常结束"],
] as const)(
  "executor preparation exit %s records a distinct start failure without retry or fallback",
  async (code, reason) => {
    const { f, check } = await fixture("auto");
    const c = controller(f);
    c.setConfig({
      status: "enabled",
      checks: [{ name: "test", run: "true" }],
      env: {},
      totalTimeoutMs: 1000,
      executor: ciExecutor(1),
    });
    c.run.mockRejectedValueOnce(
      code === undefined
        ? new Error("Executor checkout preparation failed")
        : new ExecutorPreparationError(code),
    );
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe("failed");
    expect(check()?.checks).toEqual([]);
    expect(
      f
        .state()
        .events.some(
          (e) =>
            e.type === "merge_check_started" ||
            e.type === "merge_executor_unreachable",
        ),
    ).toBe(false);
    expect(f.state().human_actions).toEqual([]);
    await c.gate.tick([f.project_id]);
    expect(check()?.summary).not.toContain("preparation");
    expect(check()?.summary).toContain(reason);
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(c.run.mock.calls[0]?.[0].execution).toMatchObject({
      mode: "agent-ssh",
      host: "cardigan-ci",
    });
    expect(c.git.publish).not.toHaveBeenCalled();
  },
);

const ciExecutor = (maxConcurrent: number) => ({
  name: "cardigan-ci",
  host: "cardigan-ci",
  port: 22,
  user: "agent",
  hostKeyAlias: "cardigan-ci",
  identityFile: "/data/ssh/ci.key",
  knownHostsFile: "/data/ssh/ci.known_hosts",
  agentRoot: "/srv/cardigan-agent",
  maxConcurrent,
});
const otherProject = (f: M4Fixture) => {
  const id = "p-other" as typeof f.project_id;
  if (!f.store.listProjects().some((p) => p.id === id))
    f.store.createProject({ id, name: "Other project" });
  return id;
};
const capacity = (f: M4Fixture) =>
  f.store.uow.read((tx) => {
    const s = runCapacitySnapshot(f.store, tx);
    return {
      local: s.occupied.get("local"),
      checks: Object.fromEntries(s.mergeChecks),
    };
  });

test("P2a-12 D: a full executor (max_concurrent) leaves the check queued; it runs once a slot frees", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.setConfig({
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: {},
    totalTimeoutMs: 1000,
    executor: ciExecutor(1),
  });
  // Another project's check already holds the executor's only slot.
  const busy = acquireMergeCheckCapacity(
    f.store,
    otherProject(f),
    "busy",
    undefined,
    "cardigan-ci",
  );
  try {
    await c.gate.tick([f.project_id]);
    expect(c.run).not.toHaveBeenCalled();
    expect(c.git.distribute).not.toHaveBeenCalled();
    expect(check()?.status).toBe("queued");
  } finally {
    busy();
  }
  const seen: ReturnType<typeof capacity>[] = [];
  c.run.mockImplementation(async (input: CheckoutInput) => {
    input.onReady?.();
    seen.push(capacity(f));
    return passed;
  });
  await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledOnce();
  expect(check()?.status).toBe("passed");
  // Charged to the executor's bucket, not the host's local Run slots.
  expect(seen).toEqual([{ local: 0, checks: { "cardigan-ci": 1 } }]);
  expect(capacity(f)).toEqual({ local: 0, checks: {} });
});

test("C-316: SSH keeps one check even when the configured target limit is larger", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.setConfig({
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: {},
    totalTimeoutMs: 1000,
    executor: ciExecutor(2),
  });
  const busy = acquireMergeCheckCapacity(
    f.store,
    otherProject(f),
    "busy",
    undefined,
    "cardigan-ci",
  );
  try {
    await c.gate.tick([f.project_id]);
    expect(c.run).not.toHaveBeenCalled();
    expect(check()?.status).toBe("queued");
    busy();
    await c.gate.tick([f.project_id]);
    expect(c.run).toHaveBeenCalledOnce();
    expect(check()?.status).toBe("passed");
  } finally {
    busy();
  }
});

test("P2a-12 D: without an executor, checks are charged to local and never gated (regression)", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  const busy = acquireMergeCheckCapacity(f.store, otherProject(f), "busy");
  const seen: ReturnType<typeof capacity>[] = [];
  c.run.mockImplementation(async (input: CheckoutInput) => {
    input.onReady?.();
    seen.push(capacity(f));
    return passed;
  });
  try {
    await c.gate.tick([f.project_id]);
  } finally {
    busy();
  }
  expect(check()?.status).toBe("passed");
  expect(seen).toEqual([{ local: 4, checks: { local: 2 } }]);
});

/** Two projects in one Store; each check blocks until released. */
async function overlapping(
  executorOf: (project: string) => ProjectMergeGate & { status: "enabled" },
) {
  const { f: a, check: checkA } = await fixture("auto", {
    project_id: "a-first",
  });
  const { f: b, check: checkB } = await fixture("auto", {
    project_id: "b-second",
    dataDir: a.dataDir,
  });
  const c = controller(a);
  c.options.configuration.forProject = (id: string) => executorOf(id);
  const bases = new Map<string, string>();
  c.git.baseline.mockImplementation(
    async (project?: CentralProject) =>
      bases.get(project?.project_id ?? "") ?? "a".repeat(40),
  );
  c.git.prepare.mockImplementation(async (project) => ({
    status: "candidate",
    candidate_sha: "b".repeat(40),
    tree_sha: "c".repeat(40),
    previous_sha: bases.get(project.project_id) ?? "a".repeat(40),
  }));
  const publish = required(c.git.publish.getMockImplementation());
  c.git.publish.mockImplementation(async (...args) => {
    const result = await publish(...args);
    if (result.status === "merged")
      bases.set(args[0].project_id, result.merge_sha);
    return result;
  });
  const running: { project: string; slot: number | undefined }[] = [];
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const startedOne = Promise.withResolvers<void>();
  c.run.mockImplementation(async (input: CheckoutInput) => {
    input.onReady?.();
    running.push({ project: input.project, slot: input.lockSlot });
    startedOne.resolve();
    const gate = Promise.withResolvers<void>();
    gates.set(input.project, gate);
    await gate.promise;
    running.splice(
      running.findIndex((r) => r.project === input.project),
      1,
    );
    return passed;
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return {
    a,
    b,
    c,
    checkA,
    checkB,
    running,
    startedOne: startedOne.promise,
    settle,
    finish: async (project: string) => {
      for (let i = 0; i < 50 && !gates.has(project); i++) await settle();
      required(gates.get(project)).resolve();
    },
  };
}
const gateWith = (executor?: ReturnType<typeof ciExecutor>) =>
  ({
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: {},
    totalTimeoutMs: 1000,
    ...(executor ? { executor } : {}),
  }) as ProjectMergeGate & { status: "enabled" };

test("C-316: even a synthetic shared SSH target does not open additional slots", async () => {
  const o = await overlapping(() => gateWith(ciExecutor(2)));
  const round = o.c.gate.tick([o.a.project_id, o.b.project_id]);
  await o.startedOne;
  await o.settle();
  expect(o.running.map((r) => r.project)).toEqual(["a-first"]);
  expect(o.running.map((r) => r.slot).sort()).toEqual([0]);
  expect(capacity(o.a)).toEqual({ local: 0, checks: { "cardigan-ci": 1 } });
  await o.finish("a-first");
  await vi.waitFor(() =>
    expect(o.running.map((r) => r.project)).toEqual(["b-second"]),
  );
  await o.finish("b-second");
  await round;
  expect(o.checkA()?.status).toBe("passed");
  expect(o.checkB()?.status).toBe("passed");
  expect(o.c.errors).not.toHaveBeenCalled();
});

test("P2a-12 D: different executors do not wait for each other", async () => {
  const o = await overlapping((id) =>
    gateWith(
      id === "a-first"
        ? ciExecutor(1)
        : { ...ciExecutor(1), name: "build-2", host: "build-2" },
    ),
  );
  const round = o.c.gate.tick([o.a.project_id, o.b.project_id]);
  await o.startedOne;
  await o.settle();
  expect(o.running).toEqual(
    expect.arrayContaining([
      { project: "a-first", slot: 0 },
      { project: "b-second", slot: 0 },
    ]),
  );
  expect(capacity(o.a).checks).toEqual({ "cardigan-ci": 1, "build-2": 1 });
  await o.finish("a-first");
  await o.finish("b-second");
  await round;
  expect(o.checkB()?.status).toBe("passed");
});

test.each([
  ["a full executor (max_concurrent 1)", ciExecutor(1)],
  ["local without an executor (regression)", undefined],
] as const)(
  "P2a-12 D: %s runs one check at a time; the other stays queued until the slot frees",
  async (_name, executor) => {
    const o = await overlapping(() => gateWith(executor));
    const round = o.c.gate.tick([o.a.project_id, o.b.project_id]);
    await o.startedOne;
    await o.settle();
    expect(o.running).toEqual([{ project: "a-first", slot: 0 }]);
    expect(o.checkB()?.status).toBe("queued");
    // A further pass while the slot is held neither starts nor fails it.
    await o.c.gate.schedule([o.a.project_id, o.b.project_id]);
    await o.settle();
    expect(o.running).toEqual([{ project: "a-first", slot: 0 }]);
    await o.finish("a-first");
    await o.finish("b-second");
    await round;
    expect(o.checkA()?.status).toBe("passed");
    expect(o.checkB()?.status).toBe("passed");
    expect(o.c.run).toHaveBeenCalledTimes(2);
    expect(o.c.errors).not.toHaveBeenCalled();
  },
);

test("P2a-12 D: shutdown releases a check waiting for a slot without running it", async () => {
  const o = await overlapping(() => gateWith(ciExecutor(1)));
  const round = o.c.gate.tick([o.a.project_id, o.b.project_id]);
  await o.startedOne;
  await o.settle();
  o.c.gate.stop();
  await o.finish("a-first");
  await round;
  await o.c.gate.idle();
  expect(o.c.run).toHaveBeenCalledOnce();
  expect(o.checkB()?.status).toBe("queued");
});

const remoteSettings = (): ProjectMergeGate => ({
  status: "enabled",
  checks: [{ name: "test", run: "true" }],
  env: {},
  totalTimeoutMs: 1000,
  executor: ciExecutor(1),
});

test("C-164: a stuck running check times out, frees the project lane and rejects late callbacks", async () => {
  const { f, check } = await fixture("auto");
  const later = m4Scenario(f, "auto");
  const { completion } = await acceptThroughMergeGate(f, later, "a".repeat(40));
  const c = controller(f);
  const started = Promise.withResolvers<CheckoutInput>();
  const stuck = Promise.withResolvers<CheckoutResult>();
  c.run.mockImplementationOnce((input) => {
    input.onReady?.();
    started.resolve(input);
    return stuck.promise;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const round = c.gate.tick([f.project_id]);
    const input = await started.promise;
    expect(check()?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(1000 + CHECKOUT_LIMITS.graceMs - 1);
    expect(check()?.status).toBe("running");
    expect(c.run).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(input.signal?.aborted).toBe(true);
    // An executor that ignores abort cannot reclaim the released slot or write to the closed log.
    input.onReady?.();
    input.onOutput?.("test", "late output");
    stuck.resolve(passed);
    await round;
    await c.gate.idle();
    expect(check()?.status).toBe("timed_out");
    expect(
      latestMergeCheck(f.state().events, later.card.id, completion.id)?.status,
    ).toBe("passed");
    expect(capacity(f).checks).toEqual({});
    expect(c.run).toHaveBeenCalledTimes(2);
    expect(c.git.publish).toHaveBeenCalledOnce();
    expect(c.errors).not.toHaveBeenCalled();
  } finally {
    stuck.resolve(passed);
    c.gate.stop();
    vi.useRealTimers();
  }
});

test("C-164: shutdown finishes within the grace period even if the executor ignores cancellation", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  const started = Promise.withResolvers<void>();
  c.run.mockImplementationOnce((input) => {
    input.onReady?.();
    started.resolve();
    return new Promise(() => {});
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const round = c.gate.tick([f.project_id]);
    await started.promise;
    c.gate.stop();
    await vi.advanceTimersByTimeAsync(CHECKOUT_LIMITS.graceMs);
    await round;
    await c.gate.idle();
    expect(check()?.status).toBe("interrupted");
    expect(capacity(f).checks).toEqual({});
    expect(c.git.publish).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("C-164: an executor stuck before ready is requeued as unreachable without acquiring capacity", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.setConfig(remoteSettings());
  const started = Promise.withResolvers<CheckoutInput>();
  c.run.mockImplementationOnce((input) => {
    started.resolve(input);
    return new Promise(() => {});
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const round = c.gate.tick([f.project_id]);
    const input = await started.promise;
    await vi.advanceTimersByTimeAsync(1000 + CHECKOUT_LIMITS.graceMs);
    await round;
    input.onReady?.();
    expect(input.signal?.aborted).toBe(true);
    expect(check()?.status).toBe("queued");
    expect(
      f
        .state()
        .events.filter((e) => e.type === "merge_check_finished")
        .at(-1)?.payload,
    ).toMatchObject({ status: "executor_unreachable" });
    expect(capacity(f).checks).toEqual({});
    expect(c.errors).not.toHaveBeenCalled();
  } finally {
    c.gate.stop();
    vi.useRealTimers();
  }
});

test("C-164: remote orphan sweeps run at startup and periodically even with no waiting cards", async () => {
  let now = Date.parse("2030-01-01T00:00:00.000Z");
  const { f } = await fixture("auto", {
    clock: { now: () => new Date(now).toISOString() },
  });
  const c = controller(f);
  c.setConfig(remoteSettings());
  c.options.sweep.mockImplementationOnce(async (_execution, audit) => {
    audit("orphan 10 100 SIGTERM sent");
  });
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(c.options.sweep).toHaveBeenCalledOnce();
  expect(c.errors).toHaveBeenCalledWith(
    new Error("远程检查孤儿清理 cardigan-ci: orphan 10 100 SIGTERM sent"),
  );
  await c.gate.tick([f.project_id]);
  expect(c.options.sweep).toHaveBeenCalledOnce();
  now += CHECKOUT_LIMITS.sweepIntervalMs;
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(c.options.sweep).toHaveBeenCalledTimes(2);
  expect(c.options.sweep.mock.calls[0]?.[0]).toMatchObject({
    mode: "agent-ssh",
    host: "cardigan-ci",
  });
  expect(c.run).toHaveBeenCalledOnce();
});

test("C-165: binds the authenticated checkout and recovers it on a later patrol after it ends", async () => {
  let time = Date.parse("2030-01-01T00:00:00.000Z");
  const { f } = await fixture("auto", {
    clock: { now: () => new Date(time).toISOString() },
  });
  const c = controller(f);
  c.setConfig(remoteSettings());
  c.run.mockImplementationOnce(async (input) => {
    input.onReady?.();
    input.onRegistered?.({
      git_layout: "bare",
      registration_name: "worktree",
      container: { device: "1", inode: "11", uid: 1234 },
      worktree: { device: "1", inode: "12", uid: 1234 },
      repository: { device: "1", inode: "13", uid: 1234 },
      registration: { device: "1", inode: "14", uid: 1234 },
    });
    return {
      ...passed,
      status: "failed",
      cleanup_errors: ["preserve checkout"],
    };
  });
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(
    f.state().events.some((e) => e.type === "merge_check_checkout_registered"),
  ).toBe(true);
  time += CHECKOUT_LIMITS.sweepIntervalMs;
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(c.options.recover).toHaveBeenCalledOnce();
  expect(c.options.recover.mock.calls[0]?.[1]).toMatchObject({
    project: f.project_id,
    slots: 1,
  });
  expect(f.state().events.at(-1)?.type).toBe("merge_check_recovery_finished");
  expect(c.errors).not.toHaveBeenCalled();
  const count = f
    .state()
    .events.filter((e) => e.type.startsWith("merge_check_recovery_")).length;
  time += CHECKOUT_LIMITS.sweepIntervalMs;
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(c.options.recover.mock.calls.at(-1)?.[1].observeOnly).toBe(true);
  expect(
    f.state().events.filter((e) => e.type.startsWith("merge_check_recovery_"))
      .length,
  ).toBe(count);
});

test.each([false, true])(
  "C-165: each shared-executor project is inspected even if the first fails (%s)",
  async (failFirst) => {
    let time = Date.parse("2030-01-01T00:00:00.000Z");
    const { f } = await fixture("auto", {
      clock: { now: () => new Date(time).toISOString() },
    });
    const other = otherProject(f);
    const c = controller(f);
    c.setConfig(remoteSettings());
    const recovery = vi
      .spyOn(CheckRecovery.prototype, "sweep")
      .mockImplementation(async (project) => {
        if (failFirst && project === f.project_id)
          throw new Error("fixture inspection failure");
      });
    try {
      await c.gate.tick([f.project_id, other]);
      await c.gate.idle();
      time += CHECKOUT_LIMITS.sweepIntervalMs + 1;
      await c.gate.tick([f.project_id, other]);
      await c.gate.idle();
      expect(c.options.sweep).toHaveBeenCalledTimes(2);
      expect(recovery.mock.calls.map(([project]) => project)).toEqual([
        f.project_id,
        other,
        f.project_id,
        other,
      ]);
    } finally {
      recovery.mockRestore();
      c.gate.stop();
    }
  },
);

test("remote outage survives restart, retains FIFO, escalates after 30 minutes and resumes automatically", async () => {
  const epoch = Date.parse("2030-01-01T00:00:00.000Z");
  let time = epoch;
  const { f, check, scenario } = await fixture("auto", {
    clock: { now: () => new Date(time).toISOString() },
  });
  const later = m4Scenario(f, "auto");
  await acceptThroughMergeGate(f, later, "a".repeat(40));
  const c = controller(f);
  c.setConfig(remoteSettings());
  c.git.distribute.mockRejectedValue(
    new Error("ssh: connect to host private-host port 22: Connection refused"),
  );
  const originalItems = f.state().work_items;
  for (const minute of [0, 1, 3, 7, 15]) {
    time = epoch + minute * 60_000;
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe("queued");
    expect(capacity(f).checks).toEqual({});
  }
  expect(c.git.distribute).toHaveBeenCalledTimes(5);
  expect(c.run).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(
    f.state().events.filter((e) => e.type === "merge_check_finished"),
  ).toHaveLength(5);
  expect(
    f
      .state()
      .events.filter((e) => e.type === "merge_check_finished")
      .every(
        (e) =>
          (e.payload as { status: string }).status === "executor_unreachable",
      ),
  ).toBe(true);
  expect(f.state().human_actions).toEqual([]);
  const restarted = new MergeChecks(c.options);
  time = epoch + 30 * 60_000;
  await restarted.tick([f.project_id]);
  expect(f.state().human_actions).toEqual([]);
  time++;
  await restarted.tick([f.project_id]);
  await restarted.tick([f.project_id]);
  expect(c.git.distribute).toHaveBeenCalledTimes(5);
  expect(f.state().human_actions).toHaveLength(1);
  expect(f.state().human_actions[0]).toMatchObject({
    status: "open",
    blocked_work_items: [],
  });
  expect(f.state().work_items).toEqual(originalItems);
  const needs = listNeedsYou(f.state(), f.human);
  expect(needs.ok && needs.value.data.human_actions).toHaveLength(1);
  expect(JSON.stringify(f.state().events)).not.toContain("private-host");
  c.git.distribute.mockResolvedValue();
  // Same tree, new candidate SHA after baseline movement must still run.
  c.advance();
  time = epoch + 31 * 60_000;
  await restarted.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(c.run).toHaveBeenCalledTimes(2);
  expect(
    c.run.mock.calls.every(([input]) => input.execution.mode === "agent-ssh"),
  ).toBe(true);
  expect(
    f
      .state()
      .cards.filter((card) =>
        [scenario.card.id, later.card.id].includes(card.id),
      )
      .every((card) => card.status === "done"),
  ).toBe(true);
  expect(f.state().human_actions[0]?.status).toBe("cancelled");
  expect(
    f.state().events.filter((e) => e.type === "merge_executor_recovered"),
  ).toHaveLength(1);
  expect(c.errors).not.toHaveBeenCalled();
});

test.each([
  "ssh: Could not resolve hostname private-host: Name or service not known",
  "Host key verification failed.",
  "kex_exchange_identification: Connection closed by remote host",
  "agent@private-host: Permission denied (publickey).",
])("SSH failure queues a retry without fallback (%s)", async (diagnostic) => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.setConfig(remoteSettings());
  c.git.distribute.mockRejectedValue(
    Object.assign(new Error("Git failed"), { stderr: diagnostic }),
  );
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("queued");
  expect(c.git.distribute).toHaveBeenCalledTimes(1);
  expect(c.run).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
});

test("missing remote base clone is an environment failure, not a retryable network outage", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  c.setConfig(remoteSettings());
  c.git.distribute.mockRejectedValue(
    new Error("fatal: '/private/repo' does not appear to be a git repository"),
  );
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("failed");
  expect(check()?.summary).toContain("基础仓库缺失或无效");
  expect(check()?.summary).not.toContain("/private/repo");
  expect(
    f.state().events.some((e) => e.type === "merge_executor_unreachable"),
  ).toBe(false);
  expect(c.git.distribute).toHaveBeenCalledTimes(1);
  expect(c.run).not.toHaveBeenCalled();
});

test.each([false, true])(
  "SSH checkout entry failure retries only configured remote executors (remote=%s)",
  async (remote) => {
    let time = Date.parse("2030-01-01T00:00:00.000Z");
    const { f, check } = await fixture("auto", {
      // Exercise real transactions and the retry clock without disk fsync or SSH.
      memoryDatabase: true,
      clock: { now: () => new Date(time).toISOString() },
    });
    const c = controller(f);
    if (remote) c.setConfig(remoteSettings());
    c.run.mockImplementationOnce(async () => ({
      status: "executor_unreachable",
      checks: [],
      cleanup_errors: [],
      reason: "远程检查机 SSH 连接失败，合并检查排队等待重试",
    }));
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe(remote ? "queued" : "failed");
    time += 60_000;
    await c.gate.tick([f.project_id]);
    expect(c.run).toHaveBeenCalledTimes(remote ? 2 : 1);
    expect(check()?.status).toBe(remote ? "passed" : "failed");
    if (!remote) {
      expect(check()?.summary).toContain("修复执行环境后重新检查");
      expect(check()?.summary).not.toContain("排队等待重试");
    }
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test("a previously passed card awaiting confirmation does not block a later outage retry", async () => {
  let time = Date.parse("2030-01-01T00:00:00.000Z");
  const { f, check } = await fixture("confirm", {
    clock: { now: () => new Date(time).toISOString() },
  });
  const c = controller(f);
  c.setConfig(remoteSettings());
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  const later = m4Scenario(f, "auto");
  await acceptThroughMergeGate(f, later, "a".repeat(40));
  c.git.distribute.mockRejectedValueOnce(
    new Error("ssh: connect to host: Connection refused"),
  );
  await c.gate.tick([f.project_id]);
  expect(c.git.distribute).toHaveBeenCalledTimes(2);
  time += 60_000;
  await c.gate.tick([f.project_id]);
  expect(c.git.distribute).toHaveBeenCalledTimes(3);
  expect(
    f.state().cards.find((card) => card.id === later.card.id)?.status,
  ).toBe("done");
  expect(c.errors).not.toHaveBeenCalled();
});

test.each([false, true])(
  "an earlier outage does not block confirmed passed candidates; changed trees still wait (changed=%s)",
  async (changed) => {
    let time = Date.parse("2030-01-01T00:00:00.000Z");
    const {
      f,
      scenario: first,
      check,
    } = await fixture("confirm", {
      clock: { now: () => new Date(time).toISOString() },
    });
    const second = m4Scenario(f, "confirm");
    const { completion: secondCompletion } = await acceptThroughMergeGate(
      f,
      second,
      "a".repeat(40),
    );
    const secondCheck = () =>
      latestMergeCheck(f.state().events, second.card.id, secondCompletion.id);
    const c = controller(f);
    c.setConfig(remoteSettings());
    c.run.mockImplementationOnce(async (input) => {
      input.onReady?.();
      return {
        status: "failed",
        checks: [{ name: "test", status: "failed", exit_code: 1 }],
        cleanup_errors: [],
      };
    });
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe("failed");
    expect(secondCheck()?.status).toBe("passed");
    f.apply((s, a, p) =>
      recheckMerge(
        { ...s, project_settings: { merge_gate_enabled: true } },
        a,
        { card_id: first.card.id },
        p,
      ),
    );
    c.git.distribute.mockRejectedValue(
      new Error("ssh: connect to host: Connection refused"),
    );
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe("queued");
    expect(c.git.publish).not.toHaveBeenCalled();
    const third = m4Scenario(f, "auto");
    const { completion: thirdCompletion } = await acceptThroughMergeGate(
      f,
      third,
      "a".repeat(40),
    );
    f.decide(required(mergeConfirmation(f, second.card.id)), "merge");
    if (changed) c.advance(true);
    await c.gate.tick([f.project_id]);
    await c.gate.tick([f.project_id]);
    expect(
      f.state().cards.find((card) => card.id === second.card.id)?.status,
    ).toBe(changed ? "awaiting_merge" : "done");
    expect(secondCheck()?.status).toBe(changed ? "queued" : "passed");
    expect(c.git.publish).toHaveBeenCalledTimes(changed ? 0 : 1);
    expect(c.git.distribute).toHaveBeenCalledTimes(3);
    expect(c.run).toHaveBeenCalledTimes(2);
    expect(check()?.status).toBe("queued");
    expect(
      latestMergeCheck(f.state().events, third.card.id, thirdCompletion.id)
        ?.status,
    ).toBe("queued");
    // Publication can pass the waiting queue, but remote checks retain FIFO.
    const order: (string | undefined)[] = [];
    c.run.mockImplementation(async (input) => {
      order.push(
        f
          .state()
          .events.find(
            (e) =>
              e.type === "merge_check_queued" &&
              (e.payload as { attempt_id?: string }).attempt_id ===
                input.attempt,
          )?.card_id,
      );
      input.onReady?.();
      return passed;
    });
    c.git.distribute.mockResolvedValue();
    time += 60_000;
    await c.gate.tick([f.project_id]);
    expect(order).toEqual(
      changed
        ? [first.card.id, second.card.id, third.card.id]
        : [first.card.id, third.card.id],
    );
    expect(c.errors).not.toHaveBeenCalled();
  },
);

const scopedSettings: ProjectMergeGate = {
  status: "enabled",
  env: {},
  totalTimeoutMs: 1000,
  checks: [
    { name: "build", run: "true" },
    { name: "test", run: "true", scope: "affected", skipDocsOnly: true },
    { name: "e2e", run: "true", tiers: ["batch"], skipDocsOnly: true },
  ],
  affected: { extraDependents: { "packages/store": ["apps/web"] } },
};
function scopedRunner(input: CheckoutInput): Promise<CheckoutResult> {
  input.onReady?.();
  return Promise.resolve({
    status: "passed",
    cleanup_errors: [],
    checks: input.checks.map((step) =>
      step.skipReason
        ? { name: step.name, status: "skipped", reason: step.skipReason }
        : { name: step.name, status: "passed", exit_code: 0 },
    ),
  });
}

test.each([
  { paths: ["docs/guide.md"], kind: "docs_only", packages: undefined },
  {
    paths: ["packages/store/src/index.ts"],
    kind: "affected",
    packages: ["apps/server", "apps/web", "packages/store"],
  },
  {
    paths: ["packages/domain/src/index.ts"],
    kind: "full",
    packages: undefined,
  },
  { paths: ["apps/unknown/file.ts"], kind: "full", packages: undefined },
] as const)(
  "A3: $kind scopes the candidate and records executed or skipped steps",
  async ({ paths, kind, packages }) => {
    const { f, check, completion } = await fixture("auto");
    const c = controller(f);
    c.setConfig(scopedSettings);
    c.git.changedPaths.mockResolvedValue(paths);
    c.run.mockImplementation(scopedRunner);
    await c.gate.tick([f.project_id]);
    expect(c.errors).not.toHaveBeenCalled();
    expect(check()).toMatchObject({
      status: "passed",
      scope: { kind, ...(packages ? { packages } : {}) },
    });
    expect(c.git.changedPaths).toHaveBeenCalledWith(
      expect.anything(),
      "a".repeat(40),
      "b".repeat(40),
    );
    const input = required(c.run.mock.calls[0]?.[0]);
    expect(input.checks[0]).not.toHaveProperty("affectedPaths");
    expect(input.checks[1]?.affectedPaths).toEqual(packages ?? []);
    expect(input.env).not.toHaveProperty("CARDIGAN_AFFECTED_PATHS");
    expect(check()?.checks.map((s) => s.status)).toEqual(
      kind === "docs_only"
        ? ["passed", "skipped", "skipped"]
        : ["passed", "passed", "passed"],
    );
    for (const e of f
      .state()
      .events.filter((e) =>
        [
          "merge_check_queued",
          "merge_check_started",
          "merge_check_finished",
        ].includes(e.type),
      ))
      expect(e.payload).toMatchObject({
        completion_id: completion.id,
        tree_sha: "c".repeat(40),
        scope: { kind },
      });
    expect(f.card().status).toBe("done");
  },
);

test("A3: legacy and tiers-only checks retain their events and execute every step", async () => {
  const { f } = await fixture();
  const c = controller(f);
  c.setConfig({
    status: "enabled",
    env: {},
    totalTimeoutMs: 1000,
    checks: [{ name: "e2e", run: "true", tiers: ["batch"] }],
  });
  c.run.mockImplementation(scopedRunner);
  await c.gate.tick([f.project_id]);
  expect(c.git.changedPaths).not.toHaveBeenCalled();
  expect(c.git.readWorkspace).not.toHaveBeenCalled();
  expect(c.run.mock.calls[0]?.[0].checks).toEqual([
    { name: "e2e", run: "true" },
  ]);
  for (const e of f
    .state()
    .events.filter((e) => e.type.startsWith("merge_check_"))) {
    expect(e.payload).not.toHaveProperty("scope");
    expect(e.payload).not.toHaveProperty("level");
  }
});

test("A3: a new candidate recomputes scope; workspace read failures cannot authorize merging", async () => {
  const { f, check } = await fixture();
  const c = controller(f);
  c.setConfig(scopedSettings);
  c.run.mockImplementation(scopedRunner);
  await c.gate.tick([f.project_id]);
  expect(check()?.scope?.kind).toBe("docs_only");
  c.advance(true);
  c.git.changedPaths.mockResolvedValue(["apps/web/src/index.ts"]);
  c.git.readWorkspace.mockRejectedValue(
    new Error("unreadable candidate workspace"),
  );
  await c.gate.tick([f.project_id]);
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(c.errors).toHaveBeenCalled();
  expect(c.run).toHaveBeenCalledTimes(1);
  c.git.readWorkspace.mockResolvedValue([
    { dir: "apps/web", name: "@cardigan/web", dependencies: [] },
  ]);
  await c.gate.tick([f.project_id]);
  expect(check()).toMatchObject({
    status: "passed",
    scope: { kind: "affected", packages: ["apps/web"] },
  });
  expect(c.git.readWorkspace).toHaveBeenCalledWith(
    expect.anything(),
    "e".repeat(40),
  );
});

function setPriority(
  f: M4Fixture,
  priority: 0 | 1 | 2 | 3 | 4,
  cardId = f.card().id,
) {
  f.store.uow.run((tx) => {
    const card = tx.cards.get(f.project_id, cardId);
    if (!card) throw new Error("Missing card");
    tx.cards.put(f.project_id, { ...card, priority });
  });
}

test("higher card priority wins cross-project merge checks, then equal tiers keep completion FIFO", async () => {
  const { f: older } = await fixture("auto", { project_id: "older" });
  const { f: newer } = await fixture("auto", {
    project_id: "newer",
    dataDir: older.dataDir,
    clock: { now: () => "2030-01-02T00:00:00.000Z" },
  });
  setPriority(older, 1);
  setPriority(newer, 4);
  const c = controller(older);
  await c.gate.tick([older.project_id, newer.project_id]);
  expect(c.run.mock.calls.map(([input]) => input.project)).toEqual([
    newer.project_id,
    older.project_id,
  ]);
  expect(c.errors).not.toHaveBeenCalled();
});

test("queued merge priorities refresh while a check runs, including another card in the same project", async () => {
  const o = await overlapping(() => gateWith(ciExecutor(1)));
  const third = await fixture("auto", {
    project_id: "c-third",
    dataDir: o.a.dataDir,
  });
  setPriority(o.a, 4);
  setPriority(o.b, 2);
  setPriority(third.f, 1);
  const second = m4Scenario(o.b, "auto");
  await acceptThroughMergeGate(o.b, second, "a".repeat(40));
  setPriority(o.b, 0, second.card.id);
  const round = o.c.gate.tick([
    o.a.project_id,
    o.b.project_id,
    third.f.project_id,
  ]);
  await o.startedOne;
  await o.settle();
  setPriority(third.f, 4);
  setPriority(o.b, 3, second.card.id);
  await o.c.gate.schedule([o.a.project_id, o.b.project_id, third.f.project_id]);
  expect(o.running.map((r) => r.project)).toEqual([o.a.project_id]);
  await o.finish(o.a.project_id);
  await vi.waitFor(() =>
    expect(o.running.map((r) => r.project)).toEqual([third.f.project_id]),
  );
  await o.finish(third.f.project_id);
  await vi.waitFor(() =>
    expect(o.running.map((r) => r.project)).toEqual([o.b.project_id]),
  );
  const call = o.c.run.mock.calls.at(-1)?.[0];
  expect(
    o.b
      .state()
      .events.find(
        (e) =>
          (e.payload as { attempt_id?: string }).attempt_id === call?.attempt,
      )?.card_id,
  ).toBe(second.card.id);
  await o.finish(o.b.project_id);
  await vi.waitFor(() => expect(o.c.run).toHaveBeenCalledTimes(4));
  await o.finish(o.b.project_id);
  await round;
  expect(o.c.errors).not.toHaveBeenCalled();
});

test("a high-priority executor backoff never blocks a healthy lower-priority project", async () => {
  const { f: high, check } = await fixture("auto", { project_id: "high" });
  const { f: low } = await fixture("auto", {
    project_id: "low",
    dataDir: high.dataDir,
  });
  setPriority(high, 4);
  setPriority(low, 1);
  const c = controller(high);
  c.options.configuration.forProject = () => gateWith(ciExecutor(1));
  c.git.distribute.mockImplementation(async (project) => {
    if (project.project_id === high.project_id)
      throw new Error("ssh: connect to host: Connection refused");
  });
  await c.gate.tick([high.project_id]);
  expect(check()?.status).toBe("queued");
  await c.gate.tick([high.project_id, low.project_id]);
  expect(c.run.mock.calls.map(([input]) => input.project)).toEqual([
    low.project_id,
  ]);
  expect(check()?.status).toBe("queued");
});

test("the next high-priority card in a running project's lane competes before a waiting lower tier", async () => {
  const o = await overlapping(() => gateWith(ciExecutor(1)));
  setPriority(o.a, 4);
  setPriority(o.b, 1);
  const next = m4Scenario(o.a, "auto");
  await acceptThroughMergeGate(o.a, next, "a".repeat(40));
  setPriority(o.a, 3, next.card.id);
  const round = o.c.gate.tick([o.a.project_id, o.b.project_id]);
  await o.startedOne;
  await o.settle();
  await o.finish(o.a.project_id);
  await vi.waitFor(() => expect(o.c.run).toHaveBeenCalledTimes(2));
  expect(o.running.map((r) => r.project)).toEqual([o.a.project_id]);
  await o.finish(o.a.project_id);
  await vi.waitFor(() =>
    expect(o.running.map((r) => r.project)).toEqual([o.b.project_id]),
  );
  await o.finish(o.b.project_id);
  await round;
  expect(o.c.errors).not.toHaveBeenCalled();
});

/** Synthetic checks only: barriers prove overlap, not real CI resource headroom. */
async function sameProjectChecks(
  count: number,
  limit?: number,
  options: Parameters<typeof m4Fixture>[0] = {},
) {
  const first = await fixture("confirm", options);
  const { f } = first;
  const cards = [{ scenario: first.scenario, completion: first.completion }];
  const add = async () => {
    const scenario = m4Scenario(f);
    const { completion } = await acceptThroughMergeGate(
      f,
      scenario,
      "a".repeat(40),
    );
    cards.push({ scenario, completion });
  };
  for (let i = 1; i < count; i++) await add();
  const c = controller(f);
  c.setConfig(gateWith(limit === undefined ? undefined : ciExecutor(limit)));
  const gates = new Map<string, PromiseWithResolvers<void>>();
  c.run.mockImplementation(async (input) => {
    const gate = Promise.withResolvers<void>();
    gates.set(input.attempt, gate);
    input.signal?.addEventListener("abort", () => gate.resolve(), {
      once: true,
    });
    input.onReady?.();
    await gate.promise;
    return input.signal?.aborted
      ? { status: "interrupted", checks: [], cleanup_errors: [] }
      : passed;
  });
  const check = (index: number) => {
    const card = required(cards[index]);
    return latestMergeCheck(
      f.state().events,
      card.scenario.card.id,
      card.completion.id,
    );
  };
  const finish = (index: number) =>
    required(gates.get(required(check(index)).attempt_id)).resolve();
  const counts = () =>
    executionCapacity(f.store, undefined, c.options.configuration).merge_checks;
  return { f, c, cards, add, check, finish, counts };
}

test.each([undefined, 1, 2, 3])(
  "C-316: local/SSH target limit %s keeps one same-project check through shutdown",
  async (limit) => {
    const o = await sameProjectChecks(2, limit);
    const round = o.c.gate.tick([o.f.project_id]);
    try {
      await vi.waitFor(() => expect(o.check(0)?.status).toBe("running"));
      expect(o.check(1)?.status).toBe("queued");
      expect(o.counts()).toEqual([
        {
          machine_id: limit === undefined ? "local" : "cardigan-ci",
          executor_type: limit === undefined ? "local" : "ssh",
          target_limit: limit ?? 1,
          limit: 1,
          running: 1,
          queued: 1,
        },
      ]);
      o.c.gate.stop();
      await round;
      expect(o.check(0)?.status).toBe("interrupted");
      expect(o.check(1)?.status).toBe("queued");
      expect(o.c.run).toHaveBeenCalledOnce();
      expect(capacity(o.f)).toEqual({ local: 0, checks: {} });
    } finally {
      o.c.gate.stop();
      await round;
    }
  },
);

test("C-316: publication rechecks blockers after waiting for the project publication lock", async () => {
  const { f, scenario } = await fixture();
  const c = controller(f);
  await c.gate.tick([f.project_id]);
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const lock = withPublication(f.project_id, async () => {
    entered.resolve();
    await held.promise;
  });
  await entered.promise;
  const round = c.gate.tick([f.project_id]);
  try {
    await vi.waitFor(() =>
      expect(c.git.sync.mock.calls.length).toBeGreaterThan(1),
    );
    f.apply((s, a, p) =>
      requestHumanAction(
        s,
        a,
        {
          card_id: scenario.card.id,
          blocked_work_items: [],
          blocks_merge: true,
          prerequisite: "credential",
          instructions: "Fixture credential prerequisite",
          why_human: "Fixture",
          expected_return: "Fixture",
        },
        p,
      ),
    );
  } finally {
    held.resolve();
    await Promise.all([lock, round]);
  }
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(f.card().status).toBe("awaiting_merge");
});

test("C-316: same-project executor failure keeps all candidates queued on the original target", async () => {
  const o = await sameProjectChecks(2, 2);
  o.c.git.distribute.mockRejectedValue(
    new Error("ssh: connect to host: Connection refused"),
  );
  await o.c.gate.tick([o.f.project_id]);
  expect([o.check(0)?.status, o.check(1)?.status]).toEqual([
    "queued",
    "queued",
  ]);
  expect(o.c.run).not.toHaveBeenCalled();
  expect(o.c.git.publish).not.toHaveBeenCalled();
  expect(capacity(o.f)).toEqual({ local: 0, checks: {} });
  const calls = o.c.git.distribute.mock.calls.length;
  await o.c.gate.tick([o.f.project_id]);
  expect(o.c.git.distribute).toHaveBeenCalledTimes(calls);
  expect(o.c.errors).not.toHaveBeenCalled();
});

test("a durable fence preserves queued identity across restart, updates its reason and resumes only explicitly", async () => {
  let now = "2030-01-01T00:00:00.000Z";
  const { f, check, scenario } = await fixture("auto", {
    clock: { now: () => now },
  });
  const c = controller(f);
  c.setConfig(gateWith(ciExecutor(1)));
  const occupied = acquireMergeCheckCapacity(
    f.store,
    f.project_id,
    "existing",
    undefined,
    ciExecutor(1).name,
  );
  await c.gate.tick([f.project_id]);
  const queued = required(check());
  expect(queued.status).toBe("queued");
  expect(queued.queue_wait).toEqual({
    reason: "等待检查执行容量",
    queued_at: now,
  });
  now = "2030-01-01T00:05:00.000Z";
  const facts = new CheckHandoffs(f.store, "handoff");
  facts.begin(f.project_id, ciExecutor(1).name, "approved");
  occupied();
  const restarted = new MergeChecks(c.options);
  const sweepsBefore = c.options.sweep.mock.calls.length;
  const recoveriesBefore = c.options.recover.mock.calls.length;
  await restarted.tick([f.project_id]);
  const expectWait = (reason: string) =>
    expect(check()).toEqual({
      ...queued,
      queue_wait: { ...queued.queue_wait, reason },
    });
  expectWait("等待检查移交恢复准入");
  await restarted.tick([f.project_id]);
  expectWait("等待检查移交恢复准入");
  expect(c.options.sweep).toHaveBeenCalledTimes(sweepsBefore);
  expect(c.options.recover).toHaveBeenCalledTimes(recoveriesBefore);
  expect(c.run).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
  facts.resume(f.project_id, ciExecutor(1).name, 1, "fixture exact exit");
  now = "2030-01-01T00:10:00.000Z";
  f.apply((s, a, p) =>
    updateCard(
      s,
      a,
      {
        card_id: scenario.card.id,
        hold: { reason: "wait", resume_condition: "ready" },
      },
      p,
    ),
  );
  await restarted.tick([f.project_id]);
  await restarted.tick([f.project_id]);
  expectWait("卡片已暂停，等待恢复检查");
  expect(c.run).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
  expect(
    f
      .state()
      .events.filter((e) => e.type === "merge_check_waiting")
      .map((e) => (e.payload as { reason: string }).reason),
  ).toEqual([
    "等待检查执行容量",
    "等待检查移交恢复准入",
    "卡片已暂停，等待恢复检查",
  ]);
  f.apply((s, a, p) =>
    updateCard(s, a, { card_id: scenario.card.id, hold: null }, p),
  );
  await restarted.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(c.git.publish).toHaveBeenCalledTimes(1);
});

test.each([false, true])(
  "C-405: pausing a capacity waiter updates its reason without changing the attempt (restart=%s)",
  async (restart) => {
    let now = "2030-01-01T00:00:00.000Z";
    const { f, check, scenario } = await fixture("auto", {
      clock: { now: () => now },
    });
    const c = controller(f);
    c.setConfig(gateWith(ciExecutor(1)));
    const release = acquireMergeCheckCapacity(
      f.store,
      f.project_id,
      "occupied",
      undefined,
      ciExecutor(1).name,
    );
    try {
      await c.gate.tick([f.project_id]);
      const queued = required(check());
      expect(queued.queue_wait?.reason).toBe("等待检查执行容量");
      f.apply((s, a, p) =>
        updateCard(
          s,
          a,
          {
            card_id: scenario.card.id,
            hold: { reason: "wait", resume_condition: "ready" },
          },
          p,
        ),
      );
      release();
      now = "2030-01-01T00:35:00.000Z";
      const gate = restart ? new MergeChecks(c.options) : c.gate;
      await gate.tick([f.project_id]);
      await gate.tick([f.project_id]);
      expect(check()).toEqual({
        ...queued,
        queue_wait: {
          ...queued.queue_wait,
          reason: "卡片已暂停，等待恢复检查",
        },
      });
      expect(c.run).not.toHaveBeenCalled();
      expect(c.git.distribute).not.toHaveBeenCalled();
      expect(c.git.publish).not.toHaveBeenCalled();
      expect(c.errors).not.toHaveBeenCalled();
      expect(
        f.state().events.filter((e) => e.type === "merge_check_waiting"),
      ).toHaveLength(2);
    } finally {
      release();
    }
  },
);

test("a check already running finishes normally, while a fence closes the final publication CAS", async () => {
  const { f, check } = await fixture("auto");
  const c = controller(f);
  let finish: () => void = () => {};
  let ready: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  c.run.mockImplementation(async (input) => {
    input.onReady?.();
    ready();
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    expect(input.signal?.aborted).toBe(false);
    return passed;
  });
  const round = c.gate.tick([f.project_id]);
  await started;
  new CheckHandoffs(f.store, "handoff").begin(
    f.project_id,
    "local",
    "approved",
  );
  finish();
  await round;
  expect(check()?.status).toBe("passed");
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
});

test("a fence racing with asynchronous publish preparation is rechecked inside the final transaction", async () => {
  const { f } = await fixture("auto");
  const c = controller(f);
  const original = c.git.publish.getMockImplementation();
  if (!original) throw new Error("fixture publish");
  let enter: () => void = () => {},
    finish: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  c.git.publish.mockImplementation(async (...args) => {
    enter();
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return original(...args);
  });
  const round = c.gate.tick([f.project_id]);
  await entered;
  new CheckHandoffs(f.store, "handoff").begin(
    f.project_id,
    "local",
    "approved",
  );
  finish();
  await round;
  expect(c.git.publish).toHaveBeenCalledTimes(1);
  expect(
    f.state().events.filter((e) => e.type === "merge_succeeded"),
  ).toHaveLength(0);
  expect(c.errors).not.toHaveBeenCalled();
});

test.each([
  "passed",
  "failed",
  "timed_out",
  "interrupted",
  "executor_unreachable",
] as const)(
  "D1: injected executor drives queued/running/%s through the real controller",
  async (status) => {
    const { f, scenario, check } = await fixture();
    const c = controller(f);
    // A named executor preserves the existing unreachable/requeue semantics.
    c.setConfig({
      status: "enabled",
      checks: [{ name: "test", run: "true" }],
      env: {},
      totalTimeoutMs: 1000,
      executor: {
        name: "ci",
        host: "synthetic",
        port: 22,
        user: "agent",
        hostKeyAlias: "synthetic",
        identityFile: "/synthetic/key",
        knownHostsFile: "/synthetic/hosts",
        agentRoot: "/synthetic",
        maxConcurrent: 1,
      },
    });
    let request: CheckRequest | undefined;
    const handle: CheckHandle = { id: "synthetic" };
    const executor: CheckExecutor = {
      dispatch: vi.fn(async (input) => {
        expect(check()?.status).toBe("queued");
        expect(input.kind).toBe("merge_check");
        expect(input.sha).toBe("b".repeat(40));
        expect(input.tree).toBe("c".repeat(40));
        request = input;
        input.onReady?.();
        expect(check()?.status).toBe("running");
        return handle;
      }),
      poll: vi.fn(async (received) => {
        expect(received).toBe(handle);
        return {
          status,
          checks:
            status === "passed"
              ? passed.checks
              : status === "executor_unreachable"
                ? []
                : [{ name: "test", status, exit_code: 1 }],
          cleanup_errors: [],
        };
      }),
      cancel: vi.fn(async () => {}),
      fetchFailureLog: vi.fn(async (_handle, open) =>
        open()("FAIL example.test.ts > synthetic token=synthetic-secret"),
      ),
    };
    const gate = new MergeChecks({ ...c.options, checkExecutor: executor });
    await gate.tick([f.project_id]);
    const finished = f
      .state()
      .events.filter(
        (event) =>
          event.type === "merge_check_finished" &&
          event.card_id === scenario.card.id,
      )
      .at(-1);
    expect(finished?.payload).toMatchObject({
      status,
      candidate_sha: "b".repeat(40),
      tree_sha: "c".repeat(40),
    });
    expect(c.run).not.toHaveBeenCalled();
    expect(c.git.distribute).not.toHaveBeenCalled();
    expect(c.errors).not.toHaveBeenCalled();
    expect(request).toBeDefined();
    if (status === "executor_unreachable")
      expect(check()?.status).toBe("queued");
    if (status === "failed") {
      expect(check()?.summary).toContain(
        "FAIL example.test.ts > synthetic token=[REDACTED]",
      );
      expect(
        f.state().timeline.find((t) => t.body.startsWith("合并检查 failed"))
          ?.body,
      ).toContain("example.test.ts > synthetic token=[REDACTED]");
      const contents = await readFile(
        join(
          f.dataDir,
          "merge-gate",
          "logs",
          f.project_id,
          required(check()?.log_ref),
        ),
        "utf8",
      );
      expect(contents).not.toContain("synthetic-secret");
    }
    gate.stop();
    await gate.idle();
  },
);

test.each([
  "failed",
  "timed_out",
  "interrupted",
  "executor_unreachable",
] as const)(
  "D1 rework: failure-log errors preserve %s results and cleanup evidence",
  async (status) => {
    const { f, scenario } = await fixture();
    const c = controller(f);
    c.setConfig(remoteSettings());
    const terminal: CheckoutResult = {
      status,
      checks:
        status === "executor_unreachable"
          ? []
          : [{ name: "test", status, exit_code: null }],
      cleanup_errors: ["synthetic cleanup not confirmed"],
    };
    const executor: CheckExecutor = {
      dispatch: async (input) => {
        input.onReady?.();
        return { id: "fixture" };
      },
      poll: async () => terminal,
      cancel: async () => {},
      fetchFailureLog: async () => {
        throw new Error("token=synthetic-provider-secret");
      },
    };
    const gate = new MergeChecks({ ...c.options, checkExecutor: executor });
    try {
      await gate.tick([f.project_id]);
      const finished = f
        .state()
        .events.filter(
          (e) =>
            e.card_id === scenario.card.id && e.type === "merge_check_finished",
        )
        .at(-1);
      expect(finished?.payload).toMatchObject({
        status,
        checks: terminal.checks,
      });
      const result = finished?.payload as { log_ref: string };
      const contents = await readFile(
        join(f.dataDir, "merge-gate", "logs", f.project_id, result.log_ref),
        "utf8",
      );
      expect(contents).toContain("synthetic cleanup not confirmed");
      expect(contents).toContain("检查失败日志获取失败");
      expect(contents).not.toContain("synthetic-provider-secret");
      expect(c.errors).toHaveBeenCalledOnce();
      expect(c.errors.mock.calls[0]?.[0]).toMatchObject({
        message: "检查失败日志获取失败，保留原执行结果与清理提示",
      });
      expect(capacity(f).checks).toEqual({});
      if (status === "executor_unreachable") {
        expect(
          latestMergeCheck(
            f.state().events,
            scenario.card.id,
            (required(finished).payload as { completion_id: string })
              .completion_id as never,
          )?.status,
        ).toBe("queued");
      }
    } finally {
      gate.stop();
      await gate.idle();
    }
  },
);

test.each(["timed_out", "executor_unreachable"] as const)(
  "D1 rework: a stuck failure-log download keeps %s and ignores late output",
  async (status) => {
    const { f, scenario } = await fixture();
    const c = controller(f);
    c.setConfig(remoteSettings());
    const started = Promise.withResolvers<CheckRequest>();
    const download = Promise.withResolvers<string>();
    let input: CheckRequest | undefined;
    const terminal: CheckoutResult = {
      status,
      checks:
        status === "timed_out"
          ? [{ name: "test", status, exit_code: null }]
          : [],
      cleanup_errors: ["synthetic cleanup not confirmed"],
    };
    const executor: CheckExecutor = {
      dispatch: async (request) => {
        input = request;
        request.onReady?.();
        return { id: "fixture" };
      },
      poll: async () => terminal,
      cancel: vi.fn(async () => {}),
      fetchFailureLog: (_handle, open) => {
        started.resolve(required(input));
        return download.promise.then(open());
      },
    };
    const gate = new MergeChecks({ ...c.options, checkExecutor: executor });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const round = gate.tick([f.project_id]);
      const request = await started.promise;
      const beforeCallbacks = f.state().events.length;
      request.onReady?.();
      request.onRegistered?.({} as never);
      request.onOutput?.("test", "late output before log download ends");
      expect(f.state().events).toHaveLength(beforeCallbacks);
      await vi.advanceTimersByTimeAsync(1000 + CHECKOUT_LIMITS.graceMs);
      await round;
      await gate.idle();
      expect(executor.cancel).toHaveBeenCalledOnce();
      expect(capacity(f).checks).toEqual({});
      const finished = f
        .state()
        .events.filter(
          (e) =>
            e.card_id === scenario.card.id && e.type === "merge_check_finished",
        )
        .at(-1);
      expect(finished?.payload).toMatchObject({
        status,
        checks: terminal.checks,
      });
      const log_ref = (required(finished).payload as { log_ref: string })
        .log_ref;
      const before = await readFile(
        join(f.dataDir, "merge-gate", "logs", f.project_id, log_ref),
        "utf8",
      );
      expect(before).toContain("synthetic cleanup not confirmed");
      expect(before).toContain("检查失败日志获取超时或取消");
      expect(c.errors).toHaveBeenCalledOnce();
      request.onReady?.();
      request.onOutput?.("test", "late output");
      download.resolve("FAIL late downloaded output");
      await vi.advanceTimersByTimeAsync(0);
      expect(
        await readFile(
          join(f.dataDir, "merge-gate", "logs", f.project_id, log_ref),
          "utf8",
        ),
      ).toBe(before);
      expect(capacity(f).checks).toEqual({});
    } finally {
      download.resolve("late output");
      gate.stop();
      vi.useRealTimers();
    }
  },
);

test.each(["running", "before_ready", "dispatch", "shutdown"] as const)(
  "D1 rework: injected executor stuck at %s respects deadline, capacity and late callback fences",
  async (mode) => {
    const { f, check, scenario } = await fixture("auto");
    const following = mode === "running" ? m4Scenario(f, "auto") : undefined;
    const followingCompletion = following
      ? (await acceptThroughMergeGate(f, following, "a".repeat(40))).completion
      : undefined;
    const c = controller(f);
    c.setConfig(remoteSettings());
    const started = Promise.withResolvers<CheckRequest>();
    const dispatch = Promise.withResolvers<CheckHandle>();
    const poll = Promise.withResolvers<CheckoutResult>();
    let dispatches = 0;
    const executor: CheckExecutor = {
      dispatch: (input) => {
        if (++dispatches > 1) {
          input.onReady?.();
          return Promise.resolve({ id: "following" });
        }
        if (mode !== "before_ready" && mode !== "dispatch") input.onReady?.();
        started.resolve(input);
        return mode === "dispatch"
          ? dispatch.promise
          : Promise.resolve({ id: "fixture" });
      },
      poll: vi.fn((handle) =>
        handle.id === "following" ? Promise.resolve(passed) : poll.promise,
      ),
      // Even an executor ignoring cancellation cannot hold the controller open.
      cancel: vi.fn(() => new Promise(() => {})),
      fetchFailureLog: vi.fn(async () => undefined),
    };
    const gate = new MergeChecks({ ...c.options, checkExecutor: executor });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const round = gate.tick([f.project_id]);
      const request = await started.promise;
      expect(capacity(f).checks).not.toEqual({});
      if (mode === "shutdown") gate.stop();
      const duration =
        (mode === "shutdown" ? 0 : 1000) + CHECKOUT_LIMITS.graceMs;
      await vi.advanceTimersByTimeAsync(duration - 1);
      expect(check()?.status).toBe(
        mode === "before_ready" || mode === "dispatch" ? "queued" : "running",
      );
      await vi.advanceTimersByTimeAsync(1);
      await round;
      await gate.idle();
      expect(request.signal?.aborted).toBe(true);
      expect(capacity(f).checks).toEqual({});
      const finished = f
        .state()
        .events.filter(
          (e) =>
            e.card_id === scenario.card.id && e.type === "merge_check_finished",
        )
        .at(-1);
      expect(finished?.payload).toMatchObject({
        status:
          mode === "shutdown"
            ? "interrupted"
            : mode === "running"
              ? "timed_out"
              : "executor_unreachable",
      });
      if (following && followingCompletion) {
        expect(
          latestMergeCheck(
            f.state().events,
            following.card.id,
            followingCompletion.id,
          )?.status,
        ).toBe("passed");
        expect(dispatches).toBe(2);
        expect(c.git.publish).toHaveBeenCalledOnce();
      } else expect(c.git.publish).not.toHaveBeenCalled();
      const events = f.state().events.length;
      request.onReady?.();
      request.onOutput?.("test", "late output");
      // A malformed binding would throw if the late callback crossed the fence.
      request.onRegistered?.({} as never);
      dispatch.resolve({ id: "fixture" });
      poll.resolve(passed);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.state().events).toHaveLength(events);
      expect(capacity(f).checks).toEqual({});
      expect(executor.cancel).toHaveBeenCalledOnce();
      if (mode === "dispatch") expect(executor.poll).not.toHaveBeenCalled();
      expect(executor.fetchFailureLog).not.toHaveBeenCalled();
      expect(c.errors).not.toHaveBeenCalled();
    } finally {
      dispatch.resolve({ id: "fixture" });
      poll.resolve(passed);
      gate.stop();
      vi.useRealTimers();
    }
  },
);

test("A1a: a returned version 2 completion never prepares checks after baseline advances", async () => {
  const { f, scenario, completion, check } = await fixture();
  // Explicit version 2; cards without a selected version retain the legacy flow.
  const version2 = { ...f.card(), flow_version: 2 };
  f.store.uow.run((tx) => tx.cards.put(f.project_id, version2));
  const c = controller(f);
  c.run.mockImplementation(async (input) => {
    input.onReady?.();
    return {
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
      cleanup_errors: [],
    };
  });
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("failed");
  expect(f.card().status).toBe("in_progress");
  expect(f.state().deliveries.find((d) => d.id === completion.id)?.status).toBe(
    "superseded",
  );
  expect(f.item(scenario.development.id).status).toBe("changes_requested");
  expect(cardDetail(f.state(), scenario.card.id)?.card.status).toBe(
    "in_progress",
  );
  const preparations = c.git.prepare.mock.calls.length;
  const recorded = f
    .state()
    .events.filter((e) => e.type === "merge_preparation_recorded").length;
  c.advance(true);
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(c.git.prepare).toHaveBeenCalledTimes(preparations);
  expect(
    f.state().events.filter((e) => e.type === "merge_preparation_recorded"),
  ).toHaveLength(recorded);
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
});

test("A1a: competing completion callbacks commit only one system return in fresh storage transactions", async () => {
  const { f, scenario, completion } = await fixture();
  const version2 = { ...f.card(), flow_version: 2 };
  f.store.uow.run((tx) => tx.cards.put(f.project_id, version2));
  const system = { kind: "system" as const, project_id: f.project_id };
  const identity = {
    card_id: scenario.card.id,
    completion_id: completion.id,
    attempt_id: "competing",
    candidate_sha: "b".repeat(40),
    tree_sha: "c".repeat(40),
  };
  const record = (update: Parameters<typeof recordMergeCheck>[2]) =>
    f.apply(
      (s, a, p) =>
        recordMergeCheck(
          { ...s, project_settings: { merge_gate_enabled: true } },
          a,
          update,
          p,
        ),
      system,
    );
  record({ ...identity, status: "queued" });
  record({ ...identity, status: "running" });
  const failure = {
    ...identity,
    status: "failed" as const,
    checks: [{ name: "test", status: "failed" as const, exit_code: 1 }],
    summary: "failed",
    failure_excerpt: "FAIL contract",
    log_ref: "competing.log",
  };
  const c = controller(f);
  c.advance(true);
  c.git.prepare.mockImplementationOnce(async () => {
    // A baseline refresh captured the accepted completion, but two old
    // executor callbacks arrive before its asynchronous preparation ends.
    const results = await Promise.allSettled([
      Promise.resolve().then(() => record(failure)),
      Promise.resolve().then(() => record(failure)),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    return {
      status: "candidate",
      candidate_sha: "e".repeat(40),
      tree_sha: "f".repeat(40),
      previous_sha: "d".repeat(40),
    };
  });
  await c.gate.tick([f.project_id]);
  expect(c.git.prepare).toHaveBeenCalledTimes(1);
  expect(c.run).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
  expect(
    f.state().events.filter((e) => e.type === "merge_preparation_recorded"),
  ).toHaveLength(0);
  const events = f.state().events;
  expect(events.filter((e) => e.type === "merge_check_finished")).toHaveLength(
    1,
  );
  expect(
    events.filter((e) => e.type === "merge_changes_requested"),
  ).toHaveLength(1);
  expect(f.card().status).toBe("in_progress");
  expect(f.state().deliveries.find((d) => d.id === completion.id)?.status).toBe(
    "superseded",
  );
});

test("D3: a parsed GitHub target waits for D4 without SSH sweep, recovery, local run or publication", async () => {
  const { f, scenario, check } = await fixture();
  const c = controller(f);
  c.setConfig({
    status: "enabled",
    checks: [{ name: "test", run: "true" }],
    env: {},
    totalTimeoutMs: 1000,
    executor: {
      name: "github",
      type: "github",
      repo: "fixture/project",
      workflow: ".github/workflows/check.yml",
      appId: 1,
      installationId: 2,
      privateKeyFile: "/synthetic/app.pem",
      botLogin: "fixture[bot]",
      maxConcurrent: 1,
    },
  });
  await c.gate.tick([f.project_id]);
  await c.gate.tick([f.project_id]);
  expect(c.run).not.toHaveBeenCalled();
  expect(c.git.distribute).not.toHaveBeenCalled();
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(c.options.sweep).not.toHaveBeenCalled();
  expect(c.options.recover).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
  expect(check()).toBeUndefined();
  expect(
    cardDetail(f.state(), scenario.card.id)?.card.merge_check_blockers,
  ).toMatchObject([{ label: "合并闸门配置" }]);
  expect(JSON.stringify(f.state().events)).not.toContain("/synthetic/app.pem");
});

test.each([
  "passed",
  "failed",
  "restart",
  "restartFinished",
  "invalidated",
  "switched",
])(
  "D4: GitHub %s uses the shared lifecycle and records bound, redacted results without SSH",
  async (mode) => {
    const status = mode === "failed" ? "failed" : "passed";
    let now = Date.parse("2030-01-01T00:00:00Z");
    const { f, completion, scenario, check } = await fixture("confirm", {
      clock: { now: () => new Date(now).toISOString() },
    });
    const c = controller(f);
    const { GITHUB_CHECK_NAMES, GITHUB_WORKFLOW_STEPS, githubCheckRunName } =
      await import("@cardigan/host");
    const config = {
      name: "github",
      type: "github" as const,
      repo: "fixture/project",
      workflow: ".github/workflows/check.yml",
      appId: 1,
      installationId: 2,
      privateKeyFile: "/synthetic/app.pem",
      botLogin: "fixture[bot]",
      maxConcurrent: 1,
    };
    c.setConfig({
      status: "enabled",
      executor: config,
      checks: GITHUB_CHECK_NAMES.map((name) => ({ name, run: "true" })),
      env: { SECRET: "synthetic-private-value" },
      totalTimeoutMs: 3600_000,
    });
    let inputs: Readonly<Record<string, string>> = {};
    const run = () => ({
      id: 123,
      run_attempt: 1,
      path: config.workflow,
      event: "workflow_dispatch",
      head_branch: "main",
      head_sha: "a".repeat(40),
      actor: { login: config.botLogin },
      display_title: githubCheckRunName(inputs),
      html_url: "https://github.com/fixture/project/actions/runs/123",
      created_at: "2030-01-01T00:00:00.000Z",
      status: "completed",
      conclusion:
        mode === "invalidated" || mode === "switched"
          ? "cancelled"
          : status === "passed"
            ? "success"
            : "failure",
    });
    const client = {
      token: vi.fn(async () => "ghs_synthetic"),
      dispatch: vi.fn(
        async (_ref: string, value: Readonly<Record<string, string>>) => {
          inputs = value;
          return 123;
        },
      ),
      run: vi.fn(async () => run()),
      runs: vi.fn(async () => []),
      pollRuns: vi.fn(async () => ({
        unchanged: false,
        runs: [run()],
        etag: "x",
      })),
      jobs: vi.fn(async () => [
        {
          id: 456,
          run_id: 123,
          run_attempt: 1,
          head_sha: "a".repeat(40),
          name: "check",
          status: "completed",
          conclusion: status === "passed" ? "success" : "failure",
          steps: [
            "Set up job",
            ...GITHUB_WORKFLOW_STEPS,
            "Post Setup Node",
            "Post Checkout candidate",
            "Complete job",
          ].map((name, index) => ({
            name,
            number: index < 15 ? index + 1 : index + 14,
            status: "completed",
            conclusion:
              status === "failed" && name === "test"
                ? "failure"
                : status === "failed" && ["lint", "deps", "e2e"].includes(name)
                  ? "skipped"
                  : "success",
          })),
        },
      ]),
      cancel: vi.fn(async () => {}),
      jobLog: vi.fn(async (_id: number, open: () => (text: string) => void) =>
        open()(
          '##[group]Run workers="$(getconf _NPROCESSORS_ONLN)"\n' +
            "FAIL first synthetic-private-value token=ghp_synthetic123456\nError expected true\n",
        ),
      ),
    };
    const pushCheckCandidate = vi.fn(async () => ({
      status: "pushed" as const,
    }));
    const git = {
      ...c.git,
      pushCheckCandidate,
      deleteCheckCandidate: vi.fn(async () => true),
      isBaselineAncestor: vi.fn(async () => true),
    };
    if (mode.startsWith("restart")) {
      const {
        GithubCheckExecutor,
        GithubDispatchJournal,
        createMergeCheckLog,
      } = await import("@cardigan/host");
      const journal = new GithubDispatchJournal(f.store);
      const identity = {
        card_id: scenario.card.id,
        completion_id: completion.id,
        attempt_id: "restarted-attempt",
        candidate_sha: "b".repeat(40),
        tree_sha: "c".repeat(40),
        executor: { name: "github", type: "github" as const },
      };
      const system = { kind: "system" as const, project_id: f.project_id };
      f.apply(
        (s, a, p) =>
          recordMergeCheck(
            { ...s, project_settings: { merge_gate_enabled: true } },
            a,
            { ...identity, status: "queued" },
            p,
          ),
        system,
      );
      const previous = new GithubCheckExecutor({
        config,
        client,
        journal,
        context: () => ({
          card: scenario.card.id,
          delivery: completion.id,
          baselineBranch: "main",
          onExternalRun: (external_run) => {
            f.apply(
              (s, a, p) =>
                recordMergeCheck(
                  { ...s, project_settings: { merge_gate_enabled: true } },
                  a,
                  { ...identity, external_run, status: "running" },
                  p,
                ),
              system,
            );
          },
        }),
        push: pushCheckCandidate,
        isBaselineAncestor: async () => true,
        now: () => now,
        lifecycle: {
          poll: async () => passed,
          cancel: async () => {},
          fetchFailureLog: async () => undefined,
        },
      });
      await previous.dispatch({
        kind: "merge_check",
        project: f.project_id,
        attempt: identity.attempt_id,
        sha: identity.candidate_sha,
        tree: identity.tree_sha,
        checks: GITHUB_CHECK_NAMES.map((name) => ({ name, run: "true" })),
      });
      await createMergeCheckLog({
        dataDir: f.dataDir,
        project: f.project_id,
        attempt: identity.attempt_id,
      });
      if (mode === "restartFinished") journal.finish(journal.unfinished()[0]!);
    }
    const gate = new MergeChecks({
      ...c.options,
      git,
      githubClient: () => client as never,
      configuration: {
        ...c.options.configuration,
        forExecutor: (name) => (name === config.name ? config : undefined),
      },
    });
    const round = await gate.schedule([f.project_id]);
    await vi.waitFor(() => {
      expect(check()?.status).toBe("running");
      expect(client.run).toHaveBeenCalledTimes(
        mode.startsWith("restart") ? 2 : 1,
      );
    });
    const first = check()!;
    expect(first.executor).toEqual({ name: "github", type: "github" });
    expect(first.external_run?.run_id).toBe(123);
    if (mode === "invalidated") {
      const { updateCard } = await import("@cardigan/domain");
      f.apply((s, a, p) =>
        updateCard(s, a, { card_id: scenario.card.id, status: "cancelled" }, p),
      );
    }
    if (mode === "switched")
      c.setConfig({
        status: "enabled",
        checks: [{ name: "test", run: "true" }],
        env: {},
        totalTimeoutMs: 1000,
      });
    now += 20_000;
    await gate.schedule([f.project_id]);
    await round.done;
    if (mode === "invalidated" || mode === "switched") {
      const { GithubDispatchJournal } = await import("@cardigan/host");
      expect(client.cancel).toHaveBeenCalledWith(123, expect.any(AbortSignal));
      expect(new GithubDispatchJournal(f.store).unfinished()).toEqual([]);
      expect(check()?.status).not.toBe("passed");
      expect(c.git.publish).not.toHaveBeenCalled();
      expect(c.errors).not.toHaveBeenCalled();
      gate.stop();
      return;
    }
    expect(check()?.status).toBe(status);
    expect(check()?.checks.map((step) => step.status)).toEqual(
      status === "failed"
        ? ["passed", "passed", "failed", "not_run", "not_run", "not_run"]
        : Array(6).fill("passed"),
    );
    expect(client.dispatch).toHaveBeenCalledOnce();
    expect(pushCheckCandidate).toHaveBeenCalledOnce();
    expect(client.pollRuns).toHaveBeenCalledOnce();
    expect(c.run).not.toHaveBeenCalled();
    expect(c.options.sweep).not.toHaveBeenCalled();
    expect(c.git.distribute).not.toHaveBeenCalled();
    expect(c.errors).not.toHaveBeenCalled();
    expect(check()?.completion_id).toBe(completion.id);
    if (status === "failed") {
      expect(check()?.failure_excerpt).toContain("FAIL first [REDACTED]");
      const log = await readFile(
        join(f.dataDir, "merge-gate/logs", f.project_id, check()!.log_ref!),
        "utf8",
      );
      expect(log).toContain("[REDACTED]");
      expect(log + JSON.stringify(f.state().events)).not.toContain(
        "synthetic-private-value",
      );
      expect(log + JSON.stringify(f.state().events)).not.toContain(
        "ghp_synthetic123456",
      );
    }
    expect(
      f.state().cards.find((card) => card.id === scenario.card.id)?.status,
    ).toBe("awaiting_merge");
    if (mode === "passed") {
      const { updateCard } = await import("@cardigan/domain");
      git.deleteCheckCandidate.mockResolvedValueOnce(false);
      f.apply((s, a, p) =>
        updateCard(s, a, { card_id: scenario.card.id, status: "cancelled" }, p),
      );
      now += 20_000;
      await expect(gate.schedule([f.project_id])).resolves.toBeDefined();
      await vi.waitFor(() =>
        expect(git.deleteCheckCandidate).toHaveBeenCalledOnce(),
      );
      await vi.waitFor(() => expect(c.errors).toHaveBeenCalledOnce());
      const cleanup = Promise.withResolvers<boolean>();
      git.deleteCheckCandidate.mockImplementationOnce(() => cleanup.promise);
      now += 20_000;
      // Even a pending remote deletion cannot hold up the scheduling pass.
      await gate.schedule([f.project_id]);
      await vi.waitFor(() =>
        expect(git.deleteCheckCandidate).toHaveBeenCalledTimes(2),
      );
      cleanup.resolve(true);
      const { GithubDispatchJournal } = await import("@cardigan/host");
      await vi.waitFor(() =>
        expect(new GithubDispatchJournal(f.store).all()[0]?.deleted).toBe(true),
      );
      expect(client.dispatch).toHaveBeenCalledOnce();
    }
    gate.stop();
  },
);

test.each([
  "recover",
  "security",
  "invalidated",
  "host_stop",
  "late_invalidated",
  "completion_changed",
] as const)(
  "C-334: lost dispatch keeps original recovery identity (%s)",
  async (mode) => {
    const start = Date.parse("2030-01-01T00:00:00Z");
    let time = start;
    const { f, check, completion } = await fixture("confirm", {
      clock: { now: () => new Date(time).toISOString() },
    });
    const c = controller(f);
    const {
      GithubClient,
      GithubRateLimit,
      GithubBudgetJournal,
      GITHUB_CHECK_NAMES,
      GITHUB_WORKFLOW_STEPS,
      githubCheckRunName,
      GithubDispatchJournal,
    } = await import("@cardigan/host");
    const { mergeExecutorOutage } = await import("@cardigan/domain");
    const config = {
      name: "github",
      type: "github" as const,
      repo: "fixture/project",
      workflow: ".github/workflows/check.yml",
      appId: 1,
      installationId: 2,
      privateKeyFile: "/synthetic/app.pem",
      botLogin: "fixture[bot]",
      maxConcurrent: 1,
    };
    c.setConfig({
      status: "enabled",
      executor: config,
      checks: GITHUB_CHECK_NAMES.map((name) => ({ name, run: "true" })),
      env: {},
      totalTimeoutMs: 3_600_000,
    });
    let inputs: Readonly<Record<string, string>> = {};
    const target = () => ({
      id: 123,
      run_attempt: 1,
      path: config.workflow,
      event: "workflow_dispatch",
      head_branch: "main",
      head_sha: "a".repeat(40),
      actor: { login: mode === "security" ? "other[bot]" : config.botLogin },
      display_title: githubCheckRunName(inputs),
      html_url: `https://github.com/${config.repo}/actions/runs/123`,
      created_at: new Date(start).toISOString(),
      status: "completed",
      conclusion: "success",
    });
    let invalidatedDuringQuery = false;
    const fetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/dispatches")) {
          inputs = JSON.parse(String(init?.body)).inputs;
          throw new Error("ghs_synthetic response lost");
        }
        if (url.pathname.endsWith("/jobs"))
          return new Response(
            JSON.stringify({
              total_count: 1,
              jobs: [
                {
                  id: 456,
                  run_id: 123,
                  run_attempt: 1,
                  head_sha: "a".repeat(40),
                  name: "check",
                  status: "completed",
                  conclusion: "success",
                  steps: GITHUB_WORKFLOW_STEPS.map((name, i) => ({
                    name,
                    number: i + 1,
                    status: "completed",
                    conclusion: "success",
                  })),
                },
              ],
            }),
          );
        if (url.pathname.endsWith("/runs/123"))
          return new Response(JSON.stringify(target()));
        if (url.searchParams.has("created")) {
          if (mode === "host_stop") restarted.stop();
          if (mode === "completion_changed" && !invalidatedDuringQuery) {
            invalidatedDuringQuery = true;
            f.decide(
              required(mergeConfirmation(f, inputs.card!)),
              "request_changes",
            );
          }
          if (mode === "late_invalidated" && !invalidatedDuringQuery) {
            invalidatedDuringQuery = true;
            const { updateCard } = await import("@cardigan/domain");
            f.apply((s, a, p) =>
              updateCard(
                s,
                a,
                { card_id: inputs.card as never, status: "cancelled" },
                p,
              ),
            );
          }
          const [from, to] = url.searchParams
            .get("created")!
            .split("..")
            .map(Date.parse);
          const records = [
            target(),
            ...Array.from({ length: 1001 }, (_, i) => ({
              ...target(),
              id: 1000 + i,
              display_title: `other-${i}`,
              html_url: `https://github.com/${config.repo}/actions/runs/${1000 + i}`,
              created_at: new Date(start + ((i % 20) + 1) * 1000).toISOString(),
            })),
          ]
            .filter(
              (run) =>
                Date.parse(run.created_at) >= from! &&
                Date.parse(run.created_at) <= to!,
            )
            .sort(
              (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
            );
          const page = Number(url.searchParams.get("page"));
          return new Response(
            JSON.stringify({
              total_count: records.length,
              workflow_runs: records
                .slice(0, 1000)
                .slice((page - 1) * 100, page * 100),
            }),
          );
        }
        return new Response(JSON.stringify({ workflow_runs: [target()] }));
      },
    );
    const clientFactory = vi.fn(() => {
      const client = new GithubClient({
        config,
        dataDir: f.dataDir,
        now: () => time,
        fetch: fetcher as typeof fetch,
        rate: new GithubRateLimit(
          undefined,
          () => time,
          new GithubBudgetJournal(f.store, config.name),
        ),
      });
      vi.spyOn(client, "token").mockResolvedValue("ghs_synthetic");
      return client;
    });
    const push = vi.fn(async () => ({ status: "pushed" as const }));
    const options = {
      ...c.options,
      git: {
        ...c.git,
        pushCheckCandidate: push,
        isBaselineAncestor: vi.fn(async () => true),
      },
      githubClient: clientFactory,
    };
    const first = new MergeChecks(options);
    const restarted = new MergeChecks(options);
    try {
      await first.tick([f.project_id]);
      expect(check()?.status).toBe("queued");
      const attempt = check()?.attempt_id;
      expect(new GithubDispatchJournal(f.store).unfinished()).toMatchObject([
        { attempt, phase: "dispatching" },
      ]);
      first.stop();
      time = Date.parse(
        mergeExecutorOutage(f.state(), config.name)!.next_retry_at,
      );
      if (mode === "invalidated") {
        const { updateCard } = await import("@cardigan/domain");
        f.apply((s, a, p) =>
          updateCard(
            s,
            a,
            { card_id: inputs.card as never, status: "cancelled" },
            p,
          ),
        );
        const sent = fetcher.mock.calls.length;
        await restarted.tick([f.project_id]);
        expect(fetcher.mock.calls.length).toBeGreaterThan(sent);
        expect(new GithubDispatchJournal(f.store).unfinished()).toMatchObject([
          { attempt, phase: "dispatching" },
        ]);
        return;
      }
      const round = await restarted.schedule([f.project_id]);
      if (mode === "late_invalidated" || mode === "completion_changed") {
        await vi.waitFor(() =>
          expect(
            new GithubDispatchJournal(f.store).unfinished()[0]?.externalRun
              ?.run_id,
          ).toBe(123),
        );
        expect(check()?.external_run).toBeUndefined();
        time += 20_000;
        await restarted.schedule([f.project_id]);
        await round.done;
        expect(
          f.state().cards.find((card) => card.id === inputs.card)?.status,
        ).toBe(mode === "completion_changed" ? "in_progress" : "cancelled");
        if (mode === "completion_changed")
          expect(
            f.state().deliveries.find((d) => d.id === completion.id)?.status,
          ).toBe("superseded");
        expect(check()?.status).toBe("queued");
        expect(check()?.external_run).toBeUndefined();
        expect(
          f.state().events.some((e) => e.type === "merge_check_started"),
        ).toBe(false);
        expect(push).toHaveBeenCalledOnce();
        expect(
          fetcher.mock.calls.filter(([url]) =>
            String(url).endsWith("/dispatches"),
          ),
        ).toHaveLength(1);
        return;
      }
      if (mode === "host_stop") {
        await round.done;
        // Host stop detaches supervision. A late discovery may persist its
        // trusted identity, but cannot publish readiness or cancel the run.
        await vi.waitFor(() =>
          expect(
            new GithubDispatchJournal(f.store).unfinished()[0]?.externalRun
              ?.run_id,
          ).toBe(123),
        );
        expect(check()?.status).toBe("queued");
        expect(check()?.external_run).toBeUndefined();
        const sent = fetcher.mock.calls.length;
        await restarted.tick([f.project_id]);
        expect(fetcher).toHaveBeenCalledTimes(sent);
        expect(
          fetcher.mock.calls.some(([url]) => String(url).endsWith("/cancel")),
        ).toBe(false);
        const successor = new MergeChecks(options);
        try {
          const resumed = await successor.schedule([f.project_id]);
          await vi.waitFor(() => expect(check()?.status).toBe("running"));
          time += 20_000;
          await successor.schedule([f.project_id]);
          await resumed.done;
          expect(check()?.status).toBe("passed");
          expect(check()?.attempt_id).toBe(attempt);
          expect(push).toHaveBeenCalledOnce();
          expect(
            fetcher.mock.calls.filter(([url]) =>
              String(url).endsWith("/dispatches"),
            ),
          ).toHaveLength(1);
          expect(
            fetcher.mock.calls.some(([url]) => String(url).endsWith("/cancel")),
          ).toBe(false);
        } finally {
          successor.stop();
        }
        return;
      }
      if (mode === "security") {
        await round.done;
        expect(check()?.status).toBe("executor_unreachable");
        expect(check()?.external_run).toBeUndefined();
        expect(check()?.attempt_id).toBe(attempt);
        if (mode === "security") expect(check()?.summary).toContain("security");
        expect(new GithubDispatchJournal(f.store).unfinished()).toMatchObject([
          { attempt, phase: "dispatching" },
        ]);
        const sent = fetcher.mock.calls.length;
        time += 20_000;
        await restarted.tick([f.project_id]);
        expect(fetcher.mock.calls.length).toBe(sent);
        time += 20_000;
        await restarted.tick([f.project_id]);
        expect(fetcher.mock.calls.length).toBeGreaterThan(sent);
        expect(push).toHaveBeenCalledOnce();
        expect(
          fetcher.mock.calls.filter(([url]) =>
            String(url).endsWith("/dispatches"),
          ),
        ).toHaveLength(1);
        return;
      }
      await vi.waitFor(() => expect(check()?.status).toBe("running"));
      expect(check()?.attempt_id).toBe(attempt);
      expect(check()?.external_run?.run_id).toBe(123);
      time += 20_000;
      await restarted.schedule([f.project_id]);
      await round.done;
      expect(check()?.status).toBe("passed");
      expect(check()?.attempt_id).toBe(attempt);
      expect(push).toHaveBeenCalledOnce();
      expect(
        fetcher.mock.calls.filter(([url]) =>
          String(url).endsWith("/dispatches"),
        ),
      ).toHaveLength(1);
      expect(clientFactory).toHaveBeenCalledTimes(2); // One shared client per controller generation.
      expect(
        new GithubBudgetJournal(f.store, config.name).update(
          (state) => state.used,
        ),
      ).toBe(fetcher.mock.calls.length);
      expect(new GithubDispatchJournal(f.store).unfinished()).toEqual([]);
      expect(c.run).not.toHaveBeenCalled();
      expect(c.git.distribute).not.toHaveBeenCalled();
      expect(JSON.stringify(f.state().events)).not.toContain("ghs_synthetic");
    } finally {
      first.stop();
      restarted.stop();
    }
  },
);

test.each([1, 2])(
  "A1a: host failure diagnostics reach the version %s author's fix notification after redaction",
  async (flow_version) => {
    const { f, scenario, check } = await fixture();
    const card = { ...f.card(), flow_version };
    f.store.uow.run((tx) => tx.cards.put(f.project_id, card));
    const c = controller(f);
    c.run.mockImplementation(async (input) => {
      input.onReady?.();
      input.onOutput?.(
        "test",
        "FAIL src/a.test.ts > expected fixture-secret\nError: assertion failed\n",
      );
      return {
        status: "failed",
        checks: [{ name: "test", status: "failed", exit_code: 1 }],
        cleanup_errors: [],
      };
    });
    await c.gate.tick([f.project_id]);
    expect(check()?.failure_excerpt).toBeUndefined();
    const diagnostic = "FAIL src/a.test.ts > expected [REDACTED]";
    expect(check()?.summary).toContain(diagnostic);
    const returned = f
      .state()
      .events.find((e) => e.type === "merge_changes_requested");
    if (flow_version === 1) {
      expect(returned).toBeUndefined();
      expect(f.card().status).toBe("awaiting_merge");
    } else {
      if (!returned) throw new Error("Missing system return");
      expect(returned.payload).toMatchObject({
        reason: expect.stringContaining("合并检查 failed：test"),
      });
      expect(returned.payload).toMatchObject({
        reason: expect.stringContaining(diagnostic),
      });
      expect(
        routeEvent({ event: returned, snapshot: f.state() }).notifications,
      ).toMatchObject([
        {
          recipient: { kind: "assignment", assignment_id: scenario.coder.id },
          run_kind: "fix",
          summary: expect.stringContaining(diagnostic),
        },
      ]);
    }
    expect(JSON.stringify(f.state().events)).not.toContain("fixture-secret");
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test.each([
  ["genuine", ["packages/host/src/a.ts"], "a.test.ts"],
  // C-1013: a located test file outside the card reruns instead; see below.
  ["unknown", ["apps/web/src/b.ts"], "a.ts"],
  ["git error", undefined, "a.test.ts"],
] as const)(
  "C-766: the host locates a failed check (%s) and the label reaches the fix notification",
  async (label, own, file) => {
    const { f, scenario, check } = await fixture();
    const card = { ...f.card(), flow_version: 5 };
    f.store.uow.run((tx) => tx.cards.put(f.project_id, card));
    const c = controller(f);
    const deliveryChangedPaths = vi.fn(async () => {
      if (!own) throw new Error("synthetic git failure");
      return own;
    });
    Object.assign(c.git, {
      deliveryChangedPaths,
      isAncestor: vi.fn(async () => false),
    });
    c.run.mockImplementation(async (input) => {
      input.onReady?.();
      input.onOutput?.(
        "test",
        `packages/host test: FAIL src/${file} > case\npackages/host test: Error: boom\n`,
      );
      return {
        status: "failed",
        checks: [{ name: "test", status: "failed", exit_code: 1 }],
        cleanup_errors: [],
      };
    });
    await c.gate.tick([f.project_id]);
    const expected =
      label === "git error"
        ? { label: "unknown", basis: "主机未提供失败定位证据" }
        : {
            label,
            basis: expect.stringContaining(
              `失败位置 packages/host/src/${file}`,
            ),
          };
    expect(check()?.failure_class).toMatchObject(expected);
    expect(deliveryChangedPaths).toHaveBeenCalledWith(
      expect.anything(),
      "a".repeat(40),
      "a".repeat(40),
    );
    const returned = f
      .state()
      .events.find((e) => e.type === "merge_changes_requested");
    if (!returned) throw new Error("Missing system return");
    expect(returned.payload).toMatchObject({ failure_class: expected });
    expect(
      routeEvent({ event: returned, snapshot: f.state() }).notifications,
    ).toMatchObject([
      {
        recipient: { kind: "assignment", assignment_id: scenario.coder.id },
        run_kind: "fix",
        summary: expect.stringContaining(`失败分类：${expected.label}`),
      },
    ]);
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test("C-1013: a located test failure outside the card reruns once, joins the flake ledger and returns on the second failure", async () => {
  const { f, check } = await fixture();
  const card = { ...f.card(), flow_version: 5 };
  f.store.uow.run((tx) => tx.cards.put(f.project_id, card));
  const c = controller(f);
  Object.assign(c.git, {
    deliveryChangedPaths: vi.fn(async () => ["apps/web/src/b.ts"]),
    isAncestor: vi.fn(async () => false),
  });
  c.run.mockImplementation(async (input) => {
    input.onReady?.();
    input.onOutput?.(
      "test",
      "packages/host test: FAIL src/a.test.ts > case\npackages/host test: Error: boom\n",
    );
    return {
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
      cleanup_errors: [],
    };
  });
  const returned = () =>
    f.state().events.filter((e) => e.type === "merge_changes_requested");
  const ledger = () =>
    f.state().events.filter((e) => e.type === "check_case_recovered");
  await c.gate.tick([f.project_id]);
  const first = f.state().events.find((e) => e.type === "merge_check_finished")
    ?.payload as MergeCheckView | undefined;
  expect(first?.failure_class).toMatchObject({
    label: "flaky",
    unrelated_files: ["packages/host/src/a.test.ts"],
    rerun: { attempt_id: first?.attempt_id, result: "queued" },
  });
  expect(returned()).toEqual([]);
  expect(ledger().map((e) => e.payload)).toMatchObject([
    {
      key: "rerun:packages/host/src/a.test.ts",
      attempt: first?.attempt_id,
      file: "packages/host/src/a.test.ts",
      count: 1,
    },
  ]);
  for (let i = 0; i < 3 && !returned().length; i++)
    await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(2);
  expect(check()?.status).toBe("failed");
  expect(returned()).toHaveLength(1);
  expect(returned()[0]?.payload).toMatchObject({
    failure_class: {
      basis: expect.stringContaining("重跑仍失败"),
      rerun: { attempt_id: first?.attempt_id, result: "failed" },
    },
  });
  expect(ledger()).toHaveLength(1);
  expect(c.errors).not.toHaveBeenCalled();
});

test("C-766: failure locations come from redacted output and never block the failed result", async () => {
  const { f, check } = await fixture();
  const card = { ...f.card(), flow_version: 5 };
  f.store.uow.run((tx) => tx.cards.put(f.project_id, card));
  const c = controller(f);
  Object.assign(c.git, {
    deliveryChangedPaths: vi.fn(async () => ["packages/host/src/sk-client.ts"]),
    isAncestor: vi.fn(async () => false),
  });
  c.run.mockImplementation(async (input) => {
    input.onReady?.();
    input.onOutput?.(
      "test",
      "packages/host test: FAIL src/sk-client.ts > case\n",
    );
    return {
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
      cleanup_errors: [],
    };
  });
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("failed");
  expect(check()?.failure_class).toEqual({
    label: "unknown",
    basis: "日志未定位到失败文件",
  });
  expect(check()?.summary).not.toContain("sk-client");
  expect(c.errors).not.toHaveBeenCalled();
});

test("A1a: an entry failure with no executed steps retains the safe host diagnosis in the fix notification", async () => {
  const { f, check } = await fixture();
  const card = { ...f.card(), flow_version: 2 };
  f.store.uow.run((tx) => tx.cards.put(f.project_id, card));
  const c = controller(f);
  c.git.distribute.mockRejectedValue(new Error("fixture-secret"));
  await c.gate.tick([f.project_id]);
  expect(check()).toMatchObject({ status: "failed", checks: [] });
  const diagnostic = "候选同步或检查执行入口失败，请检查执行环境";
  expect(check()?.summary).toContain(diagnostic);
  const returned = f
    .state()
    .events.find((e) => e.type === "merge_changes_requested");
  if (!returned) throw new Error("Missing system return");
  expect(
    routeEvent({ event: returned, snapshot: f.state() }).notifications,
  ).toMatchObject([
    { run_kind: "fix", summary: expect.stringContaining(diagnostic) },
  ]);
  expect(JSON.stringify(f.state().events)).not.toContain("fixture-secret");
  expect(c.run).not.toHaveBeenCalled();
});

async function reworkGithubFixture(
  options: {
    log?: string | string[];
    excerptBytes?: number;
    noRunId?: boolean;
    waitStartMs?: number;
    scoped?: boolean;
    failedStep?: "lint" | "e2e" | "Setup Node";
  } = {},
) {
  let now = Date.parse("2030-01-01T00:00:00Z");
  let conclusion: "success" | "failure" | undefined;
  const state = await fixture("confirm", {
    clock: { now: () => new Date(now).toISOString() },
  });
  const { f } = state;
  const c = controller(f);
  const { GITHUB_CHECK_NAMES, GITHUB_WORKFLOW_STEPS, githubCheckRunName } =
    await import("@cardigan/host");
  const config = {
    name: "github",
    type: "github" as const,
    repo: "fixture/project",
    workflow: ".github/workflows/check.yml",
    appId: 1,
    installationId: 2,
    privateKeyFile: "/synthetic/app.pem",
    botLogin: "fixture[bot]",
    maxConcurrent: 1,
    ...(options.waitStartMs === undefined
      ? {}
      : { waitStartMs: options.waitStartMs }),
    ...(options.scoped ? { scopedChecks: true } : {}),
    ...(options.excerptBytes
      ? { failureExcerptBytes: options.excerptBytes }
      : {}),
  };
  c.setConfig({
    status: "enabled",
    executor: config,
    checks: GITHUB_CHECK_NAMES.map((name) => ({
      name,
      run: "true",
      ...(options.scoped && ["test", "e2e"].includes(name)
        ? { skipDocsOnly: true }
        : {}),
    })),
    env: { SECRET: "synthetic-private-value" },
    totalTimeoutMs: 3600_000,
  });
  if (options.scoped) c.git.changedPaths.mockResolvedValue(["docs/fixture.md"]);
  let inputs: Readonly<Record<string, string>> = {};
  let createdAt = new Date(now).toISOString();
  const run = () => ({
    id: 123,
    run_attempt: 1,
    path: config.workflow,
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: "a".repeat(40),
    actor: { login: config.botLogin },
    display_title: githubCheckRunName(inputs),
    html_url: "https://github.com/fixture/project/actions/runs/123",
    created_at: createdAt,
    status: conclusion ? "completed" : "in_progress",
    conclusion: conclusion ?? null,
  });
  const client = {
    token: vi.fn(async () => "ghs_synthetic"),
    dispatch: vi.fn(
      async (_ref: string, value: Readonly<Record<string, string>>) => {
        inputs = value;
        createdAt = new Date(now).toISOString();
        return options.noRunId ? undefined : 123;
      },
    ),
    run: vi.fn(async () => run()),
    runs: vi.fn(async () => []),
    pollRuns: vi.fn(async () => ({
      unchanged: false,
      runs: [run()],
      etag: "x",
    })),
    jobs: vi.fn(async () => [
      {
        id: 456,
        run_id: 123,
        run_attempt: 1,
        head_sha: "a".repeat(40),
        name: "check",
        status: "completed",
        conclusion: conclusion ?? "success",
        steps: GITHUB_WORKFLOW_STEPS.map((name, index) => ({
          name,
          number: index + 1,
          status: "completed",
          conclusion:
            conclusion === "failure" && name === (options.failedStep ?? "test")
              ? "failure"
              : conclusion === "failure" &&
                  options.failedStep === "Setup Node" &&
                  index > GITHUB_WORKFLOW_STEPS.indexOf("Setup Node")
                ? "skipped"
                : "success",
          ...(options.failedStep
            ? {
                started_at: new Date(
                  Date.UTC(2030, 0, 1, 0, index),
                ).toISOString(),
                completed_at: new Date(
                  Date.UTC(2030, 0, 1, 0, index, 59),
                ).toISOString(),
              }
            : {}),
        })),
      },
    ]),
    cancel: vi.fn(async () => {}),
    jobLog: vi.fn(async (_id: number, open: () => (text: string) => void) => {
      const write = open();
      write('##[group]Run workers="$(getconf _NPROCESSORS_ONLN)"\n');
      const log = options.log ?? "FAIL synthetic\n";
      for (const part of typeof log === "string" ? [log] : log) write(part);
    }),
  };
  const git = {
    ...c.git,
    pushCheckCandidate: vi.fn(async () => ({ status: "pushed" as const })),
    isBaselineAncestor: vi.fn(async () => true),
  };
  const create = () =>
    new MergeChecks({ ...c.options, git, githubClient: () => client as never });
  return {
    ...state,
    c,
    client,
    config,
    remote: run,
    git,
    create,
    advance: (ms = 20_000) => {
      now += ms;
    },
    complete: (status: "success" | "failure") => {
      conclusion = status;
    },
    now: () => now,
  };
}

test.each(["sk-learn", "ghp_x", "-----END RSA PRIVATE KEY-----"])(
  "D4 rework: SSH failure containing %s records once without an excerpt or repeated execution",
  async (marker) => {
    const { f, check } = await fixture();
    const c = controller(f);
    c.run.mockImplementation(async (input) => {
      input.onReady?.();
      input.onOutput?.("test", `FAIL uses ${marker} ids\n`);
      return {
        status: "failed",
        checks: [{ name: "test", status: "failed", exit_code: 1 }],
        cleanup_errors: [],
      };
    });
    for (let pass = 0; pass < 3; pass++) await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe("failed");
    expect(check()?.failure_excerpt).toBeUndefined();
    expect(c.run).toHaveBeenCalledOnce();
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test("C-529: failed log acquisition persists only its fixed category and bound job link without replacing the execution result", async () => {
  const h = await reworkGithubFixture();
  const { GithubExecutorError } = await import("@cardigan/host");
  const err = new GithubExecutorError("auth");
  err.diagnostic = "do-not-record-provider-detail";
  h.client.jobLog.mockRejectedValueOnce(err);
  const gate = h.create();
  try {
    const round = await gate.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
    h.complete("failure");
    h.advance();
    await gate.schedule([h.f.project_id]);
    await round.done;
    const check = required(h.check());
    expect(check.status).toBe("failed");
    expect(check.summary).toContain(
      "日志获取失败（auth）：https://github.com/fixture/project/actions/runs/123/job/456",
    );
    expect(check.summary).not.toContain("do-not-record-provider-detail");
    expect(check.infra_flaky).not.toBe(true);
    const log = await readFile(
      join(
        h.f.dataDir,
        "merge-gate/logs",
        h.f.project_id,
        required(check.log_ref),
      ),
      "utf8",
    );
    expect(log.slice(0, 1024)).toContain(check.summary);
    expect(h.client.dispatch).toHaveBeenCalledOnce();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test.each(["markers", "controls", "clipped"])(
  "D4 rework: GitHub %s diagnostics cannot strand a trusted failed attempt",
  async (mode) => {
    const prefix = "FAIL authorization: bearer ";
    const log =
      mode === "markers"
        ? "FAIL uses sk-learn ghp_x -----END RSA PRIVATE KEY-----\n"
        : mode === "controls"
          ? "FAIL leak synth\u200betic-private-value synth\u0000etic-private-value ghp_\u200bsynthetic123456\n"
          : `${prefix}ghs_synthetic\n`;
    const h = await reworkGithubFixture({
      log,
      ...(mode === "clipped"
        ? { excerptBytes: Buffer.byteLength(prefix) + 4 }
        : {}),
    });
    const gate = h.create();
    const round = await gate.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
    const attempt = h.check()?.attempt_id;
    h.complete("failure");
    h.advance();
    await gate.schedule([h.f.project_id]);
    await round.done;
    expect(h.check()?.status).toBe("failed");
    expect(h.check()?.attempt_id).toBe(attempt);
    if (mode === "clipped") expect(h.check()?.failure_excerpt).toBeUndefined();
    else expect(h.check()?.failure_excerpt).toContain("[REDACTED]");
    const contents = await readFile(
      join(h.f.dataDir, "merge-gate/logs", h.f.project_id, h.check()!.log_ref!),
      "utf8",
    );
    expect(contents + JSON.stringify(h.f.state().events)).not.toContain(
      "synthetic-private-value",
    );
    expect(contents + JSON.stringify(h.f.state().events)).not.toContain(
      "ghp_synthetic123456",
    );
    for (let pass = 0; pass < 3; pass++) {
      h.advance();
      await gate.tick([h.f.project_id]);
    }
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.client.jobs).toHaveBeenCalledOnce();
    expect(h.client.jobLog).toHaveBeenCalledOnce();
    expect(h.c.errors).not.toHaveBeenCalled();
    gate.stop();
    await gate.idle();
  },
);

test.each([false, true])(
  "D4 rework: normal stop/start preserves bound run and attempt (recovery limited=%s)",
  async (limited) => {
    const h = await reworkGithubFixture();
    const first = h.create();
    const initial = await first.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
    const original = h.check()!;
    first.stop();
    await first.idle();
    await initial.done;
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(h.check()?.status).toBe("running");
    const second = h.create();
    if (limited) {
      const { GithubRetryLater } = await import("@cardigan/host");
      h.client.run.mockRejectedValueOnce(
        new GithubRetryLater(h.now() + 60_000),
      );
      await second.tick([h.f.project_id]);
      expect(h.check()?.status).toBe("running");
      expect(h.check()?.attempt_id).toBe(original.attempt_id);
      expect(h.client.cancel).not.toHaveBeenCalled();
      h.advance();
      await second.tick([h.f.project_id]);
      expect(h.client.run).toHaveBeenCalledTimes(2);
      h.advance(40_000);
    }
    const resumed = await second.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(h.client.run).toHaveBeenCalledTimes(limited ? 3 : 2),
    );
    h.complete("success");
    h.advance();
    await second.schedule([h.f.project_id]);
    await resumed.done;
    expect(h.check()?.status).toBe("passed");
    expect(h.check()?.attempt_id).toBe(original.attempt_id);
    expect(h.check()?.external_run).toEqual(original.external_run);
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.git.pushCheckCandidate).toHaveBeenCalledOnce();
    expect(h.c.errors).not.toHaveBeenCalled();
    second.stop();
    await second.idle();
  },
);

test.each(["failed", "timed_out"] as const)(
  "A1b: legacy %s completion ignores three baseline advances until explicit recheck",
  async (status) => {
    const { f, check, scenario } = await fixture();
    const c = controller(f);
    c.run.mockImplementationOnce(async (input) => {
      input.onReady?.();
      input.onOutput?.("test", vitestAssertion);
      return {
        status,
        checks: [{ name: "test", status, exit_code: 1 }],
        cleanup_errors: [],
      };
    });
    await c.gate.tick([f.project_id]);
    const failed = required(check());
    const preparations = c.git.prepare.mock.calls.length;
    for (let i = 0; i < 3; i++) {
      c.advance(true, i);
      await c.gate.tick([f.project_id]);
      expect(check()?.attempt_id).toBe(failed.attempt_id);
    }
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(c.git.prepare).toHaveBeenCalledTimes(preparations);
    expect(c.git.publish).not.toHaveBeenCalled();
    f.apply((s, a, p) =>
      recheckMerge(
        { ...s, project_settings: { merge_gate_enabled: true } },
        a,
        { card_id: scenario.card.id },
        p,
      ),
    );
    await c.gate.tick([f.project_id]);
    expect(c.run).toHaveBeenCalledTimes(2);
    expect(check()?.status).toBe("passed");
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test.each([
  { flow_version: 1, mixed: false },
  { flow_version: 2, mixed: false },
  { flow_version: 2, mixed: true },
])(
  "A1b: configured logs drive retry for version $flow_version (mixed custom rejection=$mixed)",
  async ({ flow_version, mixed }) => {
    const { f, check } = await fixture();
    const versioned = { ...f.card(), flow_version };
    f.store.uow.run((tx) => tx.cards.put(f.project_id, versioned));
    const c = controller(f);
    const line = workerLine();
    c.setConfig({
      status: "enabled",
      checks: [{ name: "test", run: "true" }],
      env: {},
      totalTimeoutMs: 1000,
      executor: {
        name: "ci",
        host: "synthetic.invalid",
        port: 22,
        user: "agent",
        hostKeyAlias: "ci",
        identityFile: "/synthetic/key",
        knownHostsFile: "/synthetic/known",
        agentRoot: "/synthetic/agent",
        maxConcurrent: 1,
        infraFlakyRules: ["vitest_worker_exit_5_1"],
      },
    });
    const report = [
      " RUN v5.1.0 /fixture",
      "⎯⎯⎯ Unhandled Errors ⎯⎯⎯",
      "Vitest caught 2 unhandled errors during the test run.",
      "⎯⎯⎯ Unhandled Error ⎯⎯⎯",
      line,
      "⎯⎯⎯ Unhandled Rejection ⎯⎯⎯",
      "Validation: invalid input",
      "Errors 2 errors",
    ].join("\n");
    c.run.mockImplementation(vitestFailure(mixed ? report : workerReport()));
    const retry = flow_version === 2 && !mixed;
    await c.gate.tick([f.project_id]);
    expect(check()?.status).toBe(retry ? "queued" : "failed");
    const finished = f
      .state()
      .events.find((e) => e.type === "merge_check_finished")?.payload as {
      infra_flaky?: boolean;
    };
    expect(finished.infra_flaky).toBe(mixed ? undefined : true);
    if (mixed)
      expect(
        f.state().events.filter((e) => e.type === "merge_changes_requested"),
      ).toHaveLength(1);
    await c.gate.tick([f.project_id]);
    await c.gate.tick([f.project_id]);
    expect(c.run).toHaveBeenCalledTimes(retry ? 2 : 1);
    expect(f.card().status).toBe(
      flow_version === 2 ? "in_progress" : "awaiting_merge",
    );
    expect(
      f.state().events.filter((e) => e.type === "merge_check_requeued"),
    ).toHaveLength(retry ? 1 : 0);
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test("A1b: a new delivery and completion can run after the old failed request was superseded", async () => {
  const { f, scenario, completion, check } = await fixture();
  const c = controller(f);
  c.run.mockImplementationOnce(vitestFailure(vitestAssertion));
  await c.gate.tick([f.project_id]);
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "request_changes");
  const next = await acceptThroughMergeGate(f, scenario, "9".repeat(40));
  c.advance(true);
  await c.gate.tick([f.project_id]);
  expect(c.run).toHaveBeenCalledTimes(2);
  expect(check()?.status).toBe("failed");
  expect(f.state().deliveries.find((d) => d.id === completion.id)?.status).toBe(
    "superseded",
  );
  expect(
    latestMergeCheck(f.state().events, scenario.card.id, next.completion.id)
      ?.status,
  ).toBe("passed");
  expect(c.errors).not.toHaveBeenCalled();
});

test("A1d: a fresh rechecked completion prepares on the advanced baseline and ignores its old failed target", async () => {
  const f = m4Fixture();
  fixtures.push(f);
  const seeded = await seedReturnedRecheck(f.store);
  const params = {
    card_id: seeded.f.card.id,
    reason: "Unrelated synthetic failure",
  };
  const actor = seeded.f.actor(seeded.f.coder);
  const read = () =>
    f.store.uow.read((tx) => loadCommandState(tx, seeded.project));
  const proof = value(
    await prepareRecheck(read(), actor, params, recheckVerifier()),
  );
  const result = f.store.uow.run((tx) => {
    const e = value(
      requestRecheck(
        loadCommandState(tx, seeded.project),
        actor,
        params,
        proof,
        { clock: f.clock, ids: tx.ids },
      ),
    );
    persistEffect(tx, seeded.project, e);
    return e.data;
  });
  // Synthetic fixture helpers leave their verification Runs open; finish them
  // before requesting the host's normal two-slot check allocation.
  f.store.uow.run((tx) => {
    for (const r of tx.runs.list(seeded.project))
      if (r.assignment_id !== seeded.f.coder.id && r.status === "running")
        tx.runs.put(seeded.project, {
          ...r,
          status: "completed",
          outcome: "completed",
          summary: "Reviewed",
          finished_at: f.clock.now(),
        });
  });
  const c = controller(f);
  c.advance(true);
  await c.gate.tick([seeded.project]);
  expect(c.errors).not.toHaveBeenCalled();
  const state = read();
  expect(
    latestMergeCheck(state.events, seeded.f.card.id, result.completion.id),
  ).toMatchObject({ status: "passed" });
  expect(
    latestMergeCheck(state.events, seeded.f.card.id, seeded.completion.id),
  ).toMatchObject({ status: "failed" });
  expect(c.git.prepare).toHaveBeenCalledTimes(1);
  expect(c.git.prepare.mock.calls[0]?.[1]).toMatchObject({
    completion_id: result.completion.id,
    deliveries: [{ delivery_id: result.product.id }],
  });
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
  expect(state.reviews).toEqual(seeded.f.state.reviews);
});

test.each([
  "relative",
  "ssh-absolute",
  "forged-root",
  "old-root",
  "stale-tree",
  "wrong-commit",
  "no-reader",
  "read-error",
] as const)(
  "Q-649: server uses actual candidate proof and authentic root (%s)",
  async (mode) => {
    const { f, check } = await fixture();
    const versioned = { ...f.card(), flow_version: 2 };
    f.store.uow.run((tx) => tx.cards.put(f.project_id, versioned));
    const c = controller(f);
    c.setConfig({
      status: "enabled",
      checks: [{ name: "test", run: "synthetic" }],
      env: {},
      totalTimeoutMs: 1000,
      executor: {
        name: "ci",
        host: "synthetic.invalid",
        port: 22,
        user: "agent",
        hostKeyAlias: "ci",
        identityFile: "/synthetic/key",
        knownHostsFile: "/synthetic/known",
        agentRoot: "/synthetic/agent",
        maxConcurrent: 1,
        infraFlakyRules: ["vitest_worker_exit_5_1"],
      },
    });
    if (mode === "stale-tree" || mode === "wrong-commit")
      c.git.readCandidateTests.mockImplementation(async (_project, commit) => ({
        candidate_sha: mode === "wrong-commit" ? "f".repeat(40) : commit,
        tree_sha: mode === "stale-tree" ? "f".repeat(40) : "c".repeat(40),
        files: [{ path: workerFile, mode: "100644", type: "blob" }],
      }));
    if (mode === "read-error")
      c.git.readCandidateTests.mockRejectedValue(
        new Error("synthetic unavailable"),
      );
    if (mode === "no-reader")
      Object.defineProperty(c.git, "readCandidateTests", { value: undefined });
    c.run.mockImplementation(async (input) => {
      input.onReady?.();
      const root = "/fixture/known-worktree";
      if (mode !== "relative") {
        const receipt = verifiedCheckoutContext({
          project_id: input.project,
          attempt_id:
            mode === "old-root" ? "old-attempt" : (input.attempt ?? "missing"),
          candidate_sha: input.sha,
          tree_sha: input.tree,
          root,
        });
        input.onVerifiedCheckout?.(
          mode === "forged-root"
            ? JSON.parse(JSON.stringify(receipt))
            : receipt,
        );
      }
      input.onOutput?.(
        "test",
        workerReport([
          workerLine(
            mode === "relative" ? workerFile : `${root}/${workerFile}`,
          ),
        ]),
      );
      return {
        status: "failed",
        checks: [{ name: "test", status: "failed", exit_code: 1 }],
        cleanup_errors: [],
      };
    });
    await c.gate.tick([f.project_id]);
    const accepted = ["relative", "ssh-absolute"].includes(mode);
    expect(check()?.status).toBe(accepted ? "queued" : "failed");
    expect(c.run).toHaveBeenCalledTimes(1);
    if (mode !== "no-reader")
      expect(c.git.readCandidateTests).toHaveBeenCalledWith(
        expect.objectContaining({ project_id: f.project_id }),
        "b".repeat(40),
      );
    expect(
      f.state().events.filter((e) => e.type === "merge_changes_requested"),
    ).toHaveLength(accepted ? 0 : 1);
    expect(c.errors).toHaveBeenCalledTimes(mode === "read-error" ? 1 : 0);
  },
);

test.each([
  "executor",
  "executorMissing",
  "executorRepoChanged",
  "candidate",
  "recheck",
] as const)(
  "C-375: %s replacement releases the old GitHub reservation through the real scheduler",
  async (mode) => {
    const { f, scenario, completion, check } = await fixture();
    const c = controller(f);
    const { GithubDispatchJournal, GITHUB_CHECK_NAMES } = await import(
      "@cardigan/host"
    );
    const config = {
      name: "github",
      type: "github" as const,
      repo: "fixture/project",
      workflow: ".github/workflows/check.yml",
      appId: 1,
      installationId: 2,
      privateKeyFile: "/synthetic/key",
      botLogin: "fixture[bot]",
      maxConcurrent: 1,
    };
    const identity = {
      card_id: scenario.card.id,
      completion_id: completion.id,
      attempt_id: "obsolete",
      candidate_sha: mode === "candidate" ? "1".repeat(40) : "b".repeat(40),
      tree_sha: "c".repeat(40),
      executor: { name: config.name, type: "github" as const },
    };
    const record = (status: "queued" | "interrupted") =>
      f.apply(
        (s, a, p) =>
          recordMergeCheck(
            { ...s, project_settings: { merge_gate_enabled: true } },
            a,
            {
              ...identity,
              status,
              ...(status === "interrupted"
                ? { checks: [], summary: "fixture", log_ref: "obsolete.log" }
                : {}),
            },
            p,
          ),
        { kind: "system", project_id: f.project_id },
      );
    record("queued");
    const journal = new GithubDispatchJournal(f.store);
    journal.claim(
      {
        project: f.project_id,
        card: scenario.card.id,
        attempt: identity.attempt_id,
        key: "synthetic-old-key",
        startedAt: f.clock.now(),
        executor: config.name,
        phase: "reserved",
        candidate: {
          repo: config.repo,
          ref: `refs/heads/ci/${scenario.card.id}/${completion.id}/${identity.attempt_id}`,
          sha: identity.candidate_sha,
          delivery: completion.id,
        },
      },
      1,
    );
    if (mode === "recheck") {
      record("interrupted");
      f.apply(
        (s, a, p) =>
          recordMergeCheck(
            { ...s, project_settings: { merge_gate_enabled: true } },
            a,
            { ...identity, attempt_id: "recheck", status: "queued" },
            p,
          ),
        { kind: "system", project_id: f.project_id },
      );
    }
    if (!mode.startsWith("executor"))
      c.setConfig({
        status: "enabled",
        executor: config,
        checks: GITHUB_CHECK_NAMES.map((name) => ({ name, run: "true" })),
        env: {},
        totalTimeoutMs: 1000,
      });
    const client = {
      token: vi.fn(async () => "ghs_synthetic"),
      dispatch: vi.fn(async () => undefined),
      runs: vi.fn(async () => []),
    };
    const git = {
      ...c.git,
      pushCheckCandidate: vi.fn(async () => ({ status: "pushed" as const })),
      deleteCheckCandidate: vi.fn(async () => true),
      isBaselineAncestor: vi.fn(async () => true),
    };
    const gate = new MergeChecks({
      ...c.options,
      git,
      githubClient: () => client as never,
      configuration: {
        ...c.options.configuration,
        forExecutor: (name) =>
          name !== config.name || mode === "executorMissing"
            ? undefined
            : mode === "executorRepoChanged"
              ? { ...config, repo: "fixture/other" }
              : config,
      },
    });
    try {
      await gate.tick([f.project_id]);
      // Candidate replacement is detected while queueing; the next maintenance
      // pass sees the newer durable attempt and releases its predecessor.
      if (mode === "candidate") await gate.tick([f.project_id]);
      expect(
        journal.all().find((intent) => intent.attempt === "obsolete"),
      ).toMatchObject({ finished: true, abandoned: expect.any(String) });
      expect(check()?.attempt_id).not.toBe("obsolete");
      if (mode.startsWith("executor")) {
        expect(c.run).toHaveBeenCalledOnce();
        expect(journal.unfinished()).toEqual([]);
        if (mode === "executor")
          await vi.waitFor(() =>
            expect(git.deleteCheckCandidate).toHaveBeenCalledOnce(),
          );
        else expect(git.deleteCheckCandidate).not.toHaveBeenCalled();
      } else {
        expect(client.dispatch).toHaveBeenCalledOnce();
        expect(journal.unfinished()).toMatchObject([
          { attempt: check()?.attempt_id, phase: "dispatching" },
        ]);
      }
      expect(c.git.publish).not.toHaveBeenCalled();
    } finally {
      gate.stop();
    }
  },
);

test.each([false, true])(
  "C-375: same-card occupancy (claim race=%s) stays queued without unreachable/requeue churn",
  async (race) => {
    const { f, scenario, check } = await fixture();
    const c = controller(f);
    const { GithubDispatchJournal, GITHUB_CHECK_NAMES } = await import(
      "@cardigan/host"
    );
    const config = {
      name: "github",
      type: "github" as const,
      repo: "fixture/project",
      workflow: ".github/workflows/check.yml",
      appId: 1,
      installationId: 2,
      privateKeyFile: "/synthetic/key",
      botLogin: "fixture[bot]",
      maxConcurrent: 2,
    };
    c.setConfig({
      status: "enabled",
      executor: config,
      checks: GITHUB_CHECK_NAMES.map((name) => ({ name, run: "true" })),
      env: {},
      totalTimeoutMs: 1000,
    });
    const journal = new GithubDispatchJournal(f.store);
    const old = {
      project: f.project_id,
      card: scenario.card.id,
      attempt: "unknown-old-run",
      key: "old",
      startedAt: f.clock.now(),
      executor: config.name,
      phase: "dispatching" as const,
    };
    const claim = GithubDispatchJournal.prototype.claim;
    const competing = race
      ? vi
          .spyOn(GithubDispatchJournal.prototype, "claim")
          .mockImplementationOnce(function (
            this: InstanceType<typeof GithubDispatchJournal>,
            intent,
            limit,
          ) {
            claim.call(this, old);
            return claim.call(this, intent, limit);
          })
      : undefined;
    if (!race) journal.claim(old);
    const client = {
      token: vi.fn(async () => "ghs_synthetic"),
      dispatch: vi.fn(async () => undefined),
      runs: vi.fn(async () => []),
    };
    const gate = new MergeChecks({
      ...c.options,
      githubClient: () => client as never,
      git: {
        ...c.git,
        pushCheckCandidate: vi.fn(async () => ({ status: "pushed" as const })),
        isBaselineAncestor: vi.fn(async () => true),
      },
    });
    try {
      await gate.tick([f.project_id]);
      const queued = required(check());
      expect(queued.status).toBe("queued");
      expect(queued.queue_wait?.reason).toBe("等待同卡检查释放互斥");
      for (let i = 0; i < 3; i++) await gate.tick([f.project_id]);
      expect(check()).toEqual(queued);
      expect(
        f
          .state()
          .events.filter(
            (e) =>
              e.type === "merge_check_waiting" &&
              (e.payload as { reason?: string }).reason ===
                "等待同卡检查释放互斥",
          ),
      ).toHaveLength(1);
      expect(journal.unfinished()).toEqual([old]);
      expect(client.dispatch).not.toHaveBeenCalled();
      expect(
        f
          .state()
          .events.filter((event) => event.type === "merge_check_finished"),
      ).toEqual([]);
      expect(
        f
          .state()
          .events.filter((event) =>
            [
              "merge_executor_unreachable",
              "merge_executor_attention_required",
            ].includes(event.type),
          ),
      ).toEqual([]);
    } finally {
      competing?.mockRestore();
      gate.stop();
    }
  },
);

test("C-375: 204 then a same-tree rebuild after restart discovers the original candidate without an outage or second POST", async () => {
  const h = await reworkGithubFixture({ noRunId: true });
  const first = h.create();
  h.git.pushCheckCandidate.mockRejectedValueOnce(
    new CandidatePushNotStarted(30_000),
  );
  await first.tick([h.f.project_id]);
  const waiting = required(h.check());
  expect(h.client.dispatch).not.toHaveBeenCalled();
  h.advance(30_000);
  await first.tick([h.f.project_id]);
  const original = required(h.check());
  expect(original).toMatchObject({
    status: "queued",
    attempt_id: waiting.attempt_id,
  });
  expect(h.client.dispatch).toHaveBeenCalledOnce();
  first.stop();
  h.git.prepare.mockResolvedValue({
    status: "candidate",
    candidate_sha: "d".repeat(40),
    tree_sha: original.tree_sha,
    previous_sha: "a".repeat(40),
  });
  const next = h.create();
  try {
    await next.tick([h.f.project_id]);
    expect(h.client.runs).toHaveBeenCalledOnce();
    expect(h.check()?.attempt_id).toBe(original.attempt_id);
    h.advance();
    h.client.runs.mockImplementation(async () => [h.remote()]);
    const round = await next.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
    expect(h.check()?.candidate_sha).toBe(original.candidate_sha);
    h.complete("success");
    h.advance();
    await next.schedule([h.f.project_id]);
    await round.done;
    expect(h.check()).toMatchObject({
      status: "passed",
      attempt_id: original.attempt_id,
      candidate_sha: original.candidate_sha,
    });
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(2);
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(
      h.f
        .state()
        .events.filter((event) => event.type === "merge_executor_unreachable"),
    ).toEqual([]);
    expect(JSON.stringify(h.f.state().events)).not.toContain(
      "/synthetic/app.pem",
    );
    expect(h.git.publish).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test.each(["base", "tree", "executor", "products", "missing"] as const)(
  "C-375: same-tree continuation fails closed when %s binding changes or is missing",
  async (mode) => {
    const h = await reworkGithubFixture({ noRunId: true });
    const first = h.create();
    await first.tick([h.f.project_id]);
    const original = required(h.check());
    first.stop();
    h.advance();
    h.git.prepare.mockResolvedValue({
      status: "candidate",
      candidate_sha: "d".repeat(40),
      tree_sha: mode === "tree" ? "e".repeat(40) : original.tree_sha,
      previous_sha: mode === "base" ? "f".repeat(40) : "a".repeat(40),
    });
    if (mode === "executor")
      h.c.setConfig({
        ...h.c.options.configuration.forProject(),
        executor: { ...h.config, name: "other" },
      } as never);
    if (mode === "products")
      h.f.store.uow.run((tx) => {
        const product = tx.deliveries
          .list(h.f.project_id)
          .find((d) => d.kind === "code" && d.status === "accepted");
        if (!product) throw new Error("Missing product");
        tx.deliveries.put(h.f.project_id, {
          ...product,
          subject: { kind: "git_head", value: "9".repeat(40) },
        });
      });
    if (mode === "missing")
      h.f.store.uow.run((tx) =>
        tx.events.append(h.f.project_id, {
          id: tx.ids.nextEventId(),
          seq: tx.ids.nextEventSequence(h.f.project_id, h.scenario.card.id),
          card_id: h.scenario.card.id,
          actor: { kind: "system", project_id: h.f.project_id },
          type: "github_check_candidate",
          payload: { attempt: original.attempt_id },
          created_at: h.f.clock.now(),
        }),
      );
    const next = h.create();
    try {
      await next.tick([h.f.project_id]);
      const state = h.f.state();
      expect(
        state.events.some(
          (event) =>
            event.type === "merge_check_finished" &&
            (event.payload as { attempt_id?: string }).attempt_id ===
              original.attempt_id,
        ),
      ).toBe(true);
      expect(h.check()?.attempt_id).not.toBe(original.attempt_id);
      expect(h.client.cancel).not.toHaveBeenCalled();
      expect(h.client.dispatch).toHaveBeenCalledOnce();
      expect(h.git.publish).not.toHaveBeenCalled();
    } finally {
      next.stop();
      await next.idle();
    }
  },
);

test.each([false, true])(
  "abandoned 204 dispatch recovers its exact scope, cancels and cleans only after remote completion (scoped=%s)",
  async (scoped) => {
    const h = await reworkGithubFixture({ noRunId: true, scoped });
    const { GithubDispatchJournal } = await import("@cardigan/host");
    const journal = new GithubDispatchJournal(h.f.store);
    const remove = vi.fn(async () => true);
    const git = { ...h.git, deleteCheckCandidate: remove };
    const make = () =>
      new MergeChecks({
        ...h.c.options,
        git,
        githubClient: () => h.client as never,
      });
    const first = make();
    await first.tick([h.f.project_id]);
    first.stop();
    const old = required(h.check());
    const { updateCard } = await import("@cardigan/domain");
    h.f.apply((s, a, p) =>
      updateCard(s, a, { card_id: h.scenario.card.id, status: "cancelled" }, p),
    );
    h.client.runs.mockImplementation(async () => [h.remote()]);
    h.advance();
    const next = make();
    try {
      await next.tick([h.f.project_id]);
      expect(h.client.cancel).toHaveBeenCalledOnce();
      expect(journal.unfinished()).toMatchObject([
        { abandoned: "superseded", externalRun: { run_id: 123 } },
      ]);
      expect(remove).not.toHaveBeenCalled();
      expect(h.check()?.external_run).toBeUndefined();
      h.complete("success");
      h.advance();
      await next.tick([h.f.project_id]);
      expect(journal.unfinished()).toEqual([]);
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
      expect(remove).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          sha: old.candidate_sha,
          ref: `refs/heads/ci/${h.scenario.card.id}/${h.completion.id}/${old.attempt_id}`,
        }),
      );
      expect(h.client.dispatch).toHaveBeenCalledOnce();
      expect(h.git.pushCheckCandidate).toHaveBeenCalledOnce();
    } finally {
      next.stop();
      await next.idle();
    }
  },
);

test("C-375: discovery expiry reports unknown through the original outage path without replacing its attempt", async () => {
  const h = await reworkGithubFixture({ noRunId: true });
  // C-681: the fake transport records what the real client observes.
  const { recordGithubHttp } = await import("@cardigan/host");
  const dispatch = h.client.dispatch.getMockImplementation()!;
  h.client.dispatch.mockImplementation(async (ref, value) => {
    recordGithubHttp({
      operation: "dispatch",
      method: "POST",
      status: 204,
      requestId: "0400:2222:BBBB",
      summary: "无正文",
    });
    return dispatch(ref, value);
  });
  h.client.runs.mockImplementation(async () => {
    recordGithubHttp({
      operation: "runs",
      method: "GET",
      status: 200,
      requestId: "0400:3333:CCCC",
      summary: "total_count=0 workflow_runs=0",
    });
    return [];
  });
  h.c.setConfig({
    ...h.c.options.configuration.forProject(),
    executor: { ...h.config, waitStartMs: 40_000 },
  } as never);
  const first = h.create();
  await first.tick([h.f.project_id]);
  first.stop();
  const original = required(h.check());
  h.advance(40_000);
  const next = h.create();
  try {
    await next.tick([h.f.project_id]);
    expect(h.check()).toMatchObject({
      attempt_id: original.attempt_id,
      status: "queued",
    });
    const outages = h.f
      .state()
      .events.filter((event) => event.type === "merge_executor_unreachable");
    expect(outages).toHaveLength(1);
    expect(outages[0]?.payload).toMatchObject({
      attempt_id: original.attempt_id,
      failure: {
        category: "dispatch_unknown",
        stage: "run_not_found",
        http_status: 200,
        request_id: "0400:3333:CCCC",
      },
    });
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.client.cancel).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test("C-758: a timed-out candidate push is recorded as a push failure with the unchanged executor backoff", async () => {
  const h = await reworkGithubFixture();
  h.git.pushCheckCandidate.mockResolvedValueOnce({
    status: "failed",
    reason: "timeout",
    exit_code: 137,
  } as never);
  const checks = h.create();
  try {
    await (await checks.schedule([h.f.project_id])).done;
    const original = required(h.check());
    expect(original.status).toBe("queued");
    const events = h.f.state().events;
    expect(events.some((e) => e.type === "merge_executor_unreachable")).toBe(
      false,
    );
    const failed = events.filter(
      (e) => e.type === "merge_executor_push_failed",
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.payload).toMatchObject({
      attempt_id: original.attempt_id,
      failure: {
        category: "dispatch_unknown",
        stage: "push_timeout",
        push_failure: "timeout",
        push_exit_code: 137,
        push_attempts: 1,
        push_duration_ms: expect.any(Number),
      },
      description: "候选推送超时，合并检查排队等待并按退避重试",
    });
    expect(h.client.dispatch).not.toHaveBeenCalled();
    // Backoff is unchanged: no second push before next_retry_at.
    h.advance(30_000);
    await (await checks.schedule([h.f.project_id])).done;
    expect(h.git.pushCheckCandidate).toHaveBeenCalledOnce();
    h.advance(31_000);
    await checks.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
    expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(2);
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.check()?.attempt_id).toBe(original.attempt_id);
  } finally {
    checks.stop();
    await checks.idle();
  }
});

test("C-758: a locally cancelled candidate push records no executor outage and retries the same attempt", async () => {
  const h = await reworkGithubFixture();
  h.git.pushCheckCandidate.mockResolvedValueOnce({
    status: "failed",
    reason: "cancelled",
  } as never);
  const checks = h.create();
  try {
    await (await checks.schedule([h.f.project_id])).done;
    const original = required(h.check());
    expect(original.status).toBe("queued");
    expect(
      h.f.state().events.filter((e) => e.type.startsWith("merge_executor_")),
    ).toEqual([]);
    expect(h.client.dispatch).not.toHaveBeenCalled();
    // No backoff: the next pass retries the same attempt at once.
    await checks.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
    expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(2);
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.check()?.attempt_id).toBe(original.attempt_id);
  } finally {
    checks.stop();
    await checks.idle();
  }
});

/** Independent fake REST runs exercise the actual GitHub journal and poller. */
async function parallelGithub(count = 3) {
  const h = await reworkGithubFixture();
  const { githubCheckRunName } = await import("@cardigan/host");
  h.c.setConfig({
    ...h.c.options.configuration.forProject(),
    executor: { ...h.config, maxConcurrent: 2 },
  } as ProjectMergeGate);
  const cards = [{ scenario: h.scenario, completion: h.completion }];
  for (let i = 1; i < count; i++) {
    const scenario = m4Scenario(h.f);
    const { completion } = await acceptThroughMergeGate(
      h.f,
      scenario,
      "a".repeat(40),
    );
    cards.push({ scenario, completion });
  }
  const runs = new Map<
    number,
    {
      inputs: Readonly<Record<string, string>>;
      createdAt: string;
      conclusion?: string;
    }
  >();
  let delayedBinding: { card: string; ready: Promise<void> } | undefined;
  const remote = (id: number) => {
    const run = required(runs.get(id));
    return {
      ...h.remote(),
      id,
      created_at: run.createdAt,
      display_title: githubCheckRunName(run.inputs),
      html_url: `https://github.com/fixture/project/actions/runs/${id}`,
      status: run.conclusion ? "completed" : "in_progress",
      conclusion: run.conclusion ?? null,
    };
  };
  h.client.dispatch.mockImplementation(async (_ref, inputs) => {
    const id = 123 + runs.size;
    runs.set(id, { inputs, createdAt: new Date(h.now()).toISOString() });
    return id;
  });
  h.client.run.mockImplementation(async (id = 123) => {
    if (required(runs.get(id)).inputs.card === delayedBinding?.card)
      await delayedBinding?.ready;
    return remote(id);
  });
  h.client.pollRuns.mockImplementation(async () => ({
    unchanged: false,
    runs: [...runs.keys()].map(remote),
    etag: String(runs.size),
  }));
  const jobs = required(h.client.jobs.getMockImplementation());
  h.client.jobs.mockImplementation(async (id = 123) =>
    (await jobs()).map((job) => ({ ...job, id: id + 1000, run_id: id })),
  );
  const check = (i: number) => {
    const card = required(cards[i]);
    return required(
      latestMergeCheck(
        h.f.state().events,
        card.scenario.card.id,
        card.completion.id,
      ),
    );
  };
  const finish = (i: number, conclusion = "success") => {
    required(runs.get(required(check(i).external_run).run_id)).conclusion =
      conclusion;
    h.advance();
  };
  const counts = () =>
    executionCapacity(h.f.store, undefined, h.c.options.configuration)
      .merge_checks[0];
  const running = (...indices: number[]) =>
    vi.waitFor(() => {
      for (const i of indices)
        expect(check(i)).toMatchObject({
          status: "running",
          external_run: { run_id: expect.any(Number) },
        });
    });
  const startPair = async (gate: MergeChecks) => {
    const ready = Promise.withResolvers<void>();
    delayedBinding = {
      card: required(cards[0]).scenario.card.id,
      ready: ready.promise,
    };
    try {
      await gate.schedule([h.f.project_id]);
      // A later lane can bind first. Force that order without sleeps or load;
      // neither a restart nor a completion may assume the first lane is ready.
      await running(1);
      // Independent preparation may leave lane 0 behind lane 1. Wait for its
      // own durable queue fact before releasing the deliberately held binding.
      await vi.waitFor(() => {
        expect(check(0).external_run).toBeUndefined();
        expect(check(0).queue_wait?.reason).toBe(
          "等待 GitHub 启动并绑定检查运行",
        );
      });
      ready.resolve();
      await running(0, 1);
    } finally {
      ready.resolve();
      delayedBinding = undefined;
    }
  };
  return { ...h, cards, runs, check, finish, counts, running, startPair };
}

test("C-316: GitHub fills two same-project slots, retains independent bindings and queues overflow across repeated ticks", async () => {
  const h = await parallelGithub();
  const gate = h.create();
  try {
    await h.startPair(gate);
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    expect(h.check(0).external_run?.run_id).not.toBe(
      h.check(1).external_run?.run_id,
    );
    expect(h.check(2).status).toBe("queued");
    expect(h.check(2).queue_wait?.reason).toMatch(/容量/u);
    expect(h.counts()).toMatchObject({
      executor_type: "github",
      limit: 2,
      target_limit: 2,
      running: 2,
      queued: 1,
    });
    await Promise.all([
      gate.schedule([h.f.project_id]),
      gate.schedule([h.f.project_id]),
    ]);
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    h.finish(0);
    await gate.schedule([h.f.project_id]);
    // A pass no longer waits for a previous REST list to settle. Drive the
    // next maintenance tick as production does before checking new capacity.
    await vi.waitFor(async () => {
      await gate.schedule([h.f.project_id]);
      expect(h.client.dispatch).toHaveBeenCalledTimes(3);
    });
    await h.running(2);
    expect(h.check(1).status).toBe("running");
    expect(h.counts()).toMatchObject({ running: 2, queued: 0 });
    expect(
      new Set([...h.runs.values()].map((r) => r.inputs.attempt)).size,
    ).toBe(3);
    expect(
      new Set(h.git.pushCheckCandidate.mock.calls.map(([, input]) => input.ref))
        .size,
    ).toBe(3);
    h.finish(1);
    h.finish(2);
    await gate.schedule([h.f.project_id]);
    await gate.idle();
    expect(h.counts()).toMatchObject({ running: 0, queued: 0 });
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-316: cancelling one parallel card retains both reservations until its trusted terminal and never cancels its neighbour", async () => {
  const h = await parallelGithub(2);
  const gate = h.create();
  try {
    await h.startPair(gate);
    const first = h.check(0),
      second = h.check(1);
    h.f.store.uow.run((tx) =>
      tx.cards.put(h.f.project_id, {
        ...required(h.cards[0]).scenario.card,
        status: "cancelled",
      }),
    );
    h.advance();
    await gate.schedule([h.f.project_id]);
    expect(h.client.cancel).toHaveBeenCalledWith(
      required(first.external_run).run_id,
      expect.any(AbortSignal),
    );
    expect(
      h.client.cancel.mock.calls.every(
        ([id]) => id === required(first.external_run).run_id,
      ),
    ).toBe(true);
    expect(h.counts()?.running).toBe(2);
    expect(h.check(1)).toEqual(second);
    h.finish(0, "cancelled");
    // A scheduled pass can join the preceding list. Drive normal host ticks
    // until the next list sees the new terminal; never complete on a cancel ACK.
    await vi.waitFor(async () => {
      h.advance(5000);
      await gate.schedule([h.f.project_id]);
      expect(h.counts()?.running).toBe(1);
    });
    h.finish(1);
    await gate.schedule([h.f.project_id]);
    await gate.idle();
    expect(h.check(1).status).toBe("passed");
    expect(h.check(1).external_run).toEqual(second.external_run);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-316: restarting two live GitHub checks preserves durable capacity and resumes each original run without dispatch or cancellation", async () => {
  const h = await parallelGithub(2);
  const first = h.create();
  await h.startPair(first);
  const before = [h.check(0), h.check(1)];
  const { acquireDeploymentCapacity } = await import("@cardigan/host");
  const deployment = acquireDeploymentCapacity(h.f.store);
  expect(deployment).toBeTypeOf("function");
  first.stop();
  await first.idle();
  expect(h.counts()?.running).toBe(2);
  const next = h.create();
  try {
    await next.schedule([h.f.project_id]);
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    expect(h.counts()?.running).toBe(2);
    deployment?.();
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(h.client.run.mock.calls.length).toBeGreaterThanOrEqual(4),
    );
    h.finish(0);
    h.finish(1);
    await next.schedule([h.f.project_id]);
    await next.idle();
    expect([h.check(0).status, h.check(1).status]).toEqual([
      "passed",
      "passed",
    ]);
    for (let i = 0; i < 2; i++) {
      expect(h.check(i).attempt_id).toBe(required(before[i]).attempt_id);
      expect(h.check(i).external_run).toEqual(required(before[i]).external_run);
    }
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

async function restartAfterBaselineMove(queue: boolean) {
  const h = await parallelGithub(1);
  if (queue) {
    const initial = h.c.options.configuration.forProject();
    if (initial.status !== "enabled") throw new Error("Missing config");
    h.c.setConfig({
      ...initial,
      queue: {
        maxBatchSize: 4,
        conflictThreshold: 2,
        windowTimeoutMs: 86_400_000,
      },
      executor: { ...h.config, maxConcurrent: 2, scopedChecks: true },
    });
    // Unconfirmed cards never form a batch; the batch writer stays idle.
    Object.assign(h.git, {
      prepareBatch: vi.fn(),
      pinBatch: vi.fn(),
      publishBatch: vi.fn(),
    });
  }
  const first = h.create();
  await first.schedule([h.f.project_id]);
  await h.running(0);
  const before = h.check(0);
  first.stop();
  await first.idle();
  // The merge that triggered the deployment moved central main meanwhile.
  h.git.prepare.mockResolvedValue({
    status: "candidate",
    candidate_sha: "e".repeat(40),
    tree_sha: "f".repeat(40),
    previous_sha: "b".repeat(40),
  });
  return { h, before, next: h.create() };
}

test("C-609: a restarted controller re-attaches a running queue-mode card check after main moved", async () => {
  const { h, before, next } = await restartAfterBaselineMove(true);
  try {
    expect(before).toMatchObject({ level: "card", status: "running" });
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(h.client.run.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    expect(h.check(0)).toMatchObject({
      attempt_id: before.attempt_id,
      status: "running",
    });
    h.finish(0);
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check(0).status).toBe("passed"));
    await next.idle();
    expect(h.check(0)).toMatchObject({
      attempt_id: before.attempt_id,
      external_run: before.external_run,
      base_sha: before.base_sha,
    });
    expect(h.client.dispatch).toHaveBeenCalledTimes(1);
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(
      h.f
        .state()
        .events.filter(
          (e) =>
            e.type === "merge_check_finished" &&
            (e.payload as { status?: string }).status === "interrupted",
        ),
    ).toEqual([]);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test("C-609: without the queue a moved main still needs a new check, recorded as a baseline change", async () => {
  const { MERGE_CHECK_BASELINE_MOVED } = await import("./merge-checks.js");
  const { h, before, next } = await restartAfterBaselineMove(false);
  try {
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(h.check(0).attempt_id).not.toBe(before.attempt_id),
    );
    const interrupted = h.f
      .state()
      .events.filter(
        (e) =>
          e.type === "merge_check_finished" &&
          (e.payload as { attempt_id?: string }).attempt_id ===
            before.attempt_id,
      )
      .map((e) => e.payload as { status: string; summary: string });
    expect(interrupted).toEqual([
      expect.objectContaining({
        status: "interrupted",
        summary: MERGE_CHECK_BASELINE_MOVED,
      }),
    ]);
    expect(h.check(0)).toMatchObject({ base_sha: "b".repeat(40) });
  } finally {
    next.stop();
    await next.idle();
  }
});

test.each([false, true])(
  "C-316: a late parallel pass on old main is rebuilt and checked again before serial publication (changed tree=%s)",
  async (changedTree) => {
    const h = await parallelGithub(2);
    const gate = h.create();
    const originalPrepare = required(h.git.prepare.getMockImplementation());
    h.git.prepare.mockImplementation(async (project, plan) => {
      const base = await h.git.baseline();
      if (plan.card_id === required(h.cards[1]).scenario.card.id)
        return {
          status: "candidate",
          previous_sha: base,
          candidate_sha: (base === "a".repeat(40) ? "d" : "e").repeat(40),
          tree_sha: (changedTree && base !== "a".repeat(40) ? "f" : "c").repeat(
            40,
          ),
        };
      return originalPrepare(project, plan);
    });
    try {
      await h.startPair(gate);
      const old = h.check(1);
      for (const { scenario } of h.cards)
        h.f.decide(required(mergeConfirmation(h.f, scenario.card.id)), "merge");
      h.finish(0);
      await gate.schedule([h.f.project_id]);
      await vi.waitFor(() => expect(h.git.publish).toHaveBeenCalledTimes(1));
      h.finish(1);
      await gate.schedule([h.f.project_id]);
      await vi.waitFor(() =>
        expect(h.check(1).attempt_id).not.toBe(old.attempt_id),
      );
      expect(h.git.publish).toHaveBeenCalledTimes(1);
      await gate.schedule([h.f.project_id]);
      await vi.waitFor(() =>
        expect(h.client.dispatch).toHaveBeenCalledTimes(3),
      );
      await h.running(1);
      expect(h.check(1)).toMatchObject({
        base_sha: "b".repeat(40),
        candidate_sha: "e".repeat(40),
        tree_sha: (changedTree ? "f" : "c").repeat(40),
      });
      expect(h.check(1).external_run).not.toEqual(old.external_run);
      h.finish(1);
      await gate.schedule([h.f.project_id]);
      await gate.idle();
      expect(h.git.publish).toHaveBeenCalledTimes(2);
      expect(h.f.state().cards.filter((c) => c.status === "done")).toHaveLength(
        2,
      );
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      gate.stop();
      await gate.idle();
    }
  },
);

async function queueGithubMerge(h: Awaited<ReturnType<typeof parallelGithub>>) {
  const other = m4Scenario(h.f);
  await acceptThroughMergeGate(h.f, other, "a".repeat(40));
  return other.card.id;
}

async function queueGithubAuthor(
  h: Awaited<ReturnType<typeof parallelGithub>>,
) {
  const author = m4Scenario(h.f);
  h.f.store.uow.run((tx) => {
    tx.cards.put(h.f.project_id, { ...author.card, flow_version: 3 });
    tx.assignments.put(h.f.project_id, {
      ...author.coder,
      branch: "agent/fixture",
      worktree_path: join(h.f.dataDir, "worktree"),
    });
    const role = required(
      tx.roles.get(h.f.project_id, { role_id: "coder", role_version: 1 }),
    );
    tx.roles.put(h.f.project_id, {
      ...role,
      allowed_tools: [...role.allowed_tools, "request_check"],
    });
  });
  const actor = h.f.actorFor(author.coder, ["request_check"]);
  const p = { work_item_id: author.development.id };
  const proof = value(
    await prepareCheck(h.f.state(), actor, p, {
      head: async () => "a".repeat(40),
    }),
  );
  h.f.apply((s, a, ports) => requestCheck(s, a, p, proof, ports), actor);
  Object.assign(h.git, {
    checkHead: async () => "a".repeat(40),
    preparePrecheck: async () => ({
      candidate_sha: "b".repeat(40),
      tree_sha: "c".repeat(40),
      base_sha: "a".repeat(40),
    }),
  });
  return author.card.id;
}

test("C-316: GitHub author checks share parallel merge capacity and keep merge priority", async () => {
  const h = await parallelGithub();
  await queueGithubAuthor(h);
  const gate = h.create();
  try {
    await h.startPair(gate);
    expect(h.counts()).toMatchObject({ running: 2, queued: 2 });
    expect(
      h.client.dispatch.mock.calls.every(
        ([, inputs]) => inputs.kind === "merge_check",
      ),
    ).toBe(true);
    h.finish(0);
    await gate.schedule([h.f.project_id]);
    await h.running(2);
    expect(h.client.dispatch).toHaveBeenCalledTimes(3);
    expect(prechecks(h.f.state().events).at(-1)?.status).toBe("queued");
    h.finish(1);
    h.finish(2);
    await gate.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check(2).status).toBe("passed"));
    await gate.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.client.dispatch).toHaveBeenCalledTimes(4));
    await vi.waitFor(() =>
      expect(prechecks(h.f.state().events).at(-1)?.status).toBe("running"),
    );
    const check = required(prechecks(h.f.state().events).at(-1));
    expect(h.client.dispatch.mock.calls.at(-1)?.[1].kind).toBe("precheck");
    expect(h.counts()).toMatchObject({ running: 1, queued: 0 });
    required(h.runs.get(required(check.external_run).run_id)).conclusion =
      "success";
    h.advance();
    await gate.schedule([h.f.project_id]);
    await gate.idle();
    expect(prechecks(h.f.state().events).at(-1)).toMatchObject({
      status: "passed",
      attempt_id: check.attempt_id,
      external_run: check.external_run,
    });
    expect(h.counts()?.running).toBe(0);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("card hold pauses new merge checks, lets in-flight results finish, and fences confirmed publication", async () => {
  const { f, check, scenario } = await fixture();
  const c = controller(f);
  const hold = { reason: "wait", resume_condition: "ready" };
  const set = (value: typeof hold | null) =>
    f.apply((s, a, p) =>
      updateCard(s, a, { card_id: scenario.card.id, hold: value }, p),
    );
  set(hold);
  await c.gate.tick([f.project_id]);
  expect(c.run).not.toHaveBeenCalled();
  set(null);
  c.run.mockImplementationOnce(async (input) => {
    input.onReady?.();
    set(hold);
    return passed;
  });
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("passed");
  expect(() =>
    f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge"),
  ).toThrow("暂停");
  set(null);
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
  set(hold);
  await c.gate.tick([f.project_id]);
  expect(c.git.publish).not.toHaveBeenCalled();
  expect(check()?.status).toBe("passed");
  set(null);
  await c.gate.tick([f.project_id]);
  expect(f.card().status).toBe("done");
  expect(c.run).toHaveBeenCalledTimes(1);
});

test("hold during merge check distribution preserves the queued check and does not invoke the worker", async () => {
  const { f, check, scenario } = await fixture();
  const c = controller(f);
  c.git.distribute.mockImplementationOnce(async () => {
    f.apply((s, a, p) =>
      updateCard(
        s,
        a,
        {
          card_id: scenario.card.id,
          hold: { reason: "wait", resume_condition: "ready" },
        },
        p,
      ),
    );
  });
  await c.gate.tick([f.project_id]);
  expect(check()?.status).toBe("queued");
  expect(c.run).not.toHaveBeenCalled();
  expect(c.errors).not.toHaveBeenCalled();
  const attempt = check()?.attempt_id;
  f.apply((s, a, p) =>
    updateCard(s, a, { card_id: scenario.card.id, hold: null }, p),
  );
  await c.gate.tick([f.project_id]);
  expect(check()).toMatchObject({ attempt_id: attempt, status: "passed" });
});

test("a hold committed at the publication boundary defeats the stale merge plan", async () => {
  const { f, scenario } = await fixture();
  const c = controller(f);
  await c.gate.tick([f.project_id]);
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
  const publish = required(c.git.publish.getMockImplementation());
  c.git.publish.mockImplementationOnce(async (...args) => {
    f.apply((s, a, p) =>
      updateCard(
        s,
        a,
        {
          card_id: scenario.card.id,
          hold: { reason: "wait", resume_condition: "ready" },
        },
        p,
      ),
    );
    return publish(...args);
  });
  await c.gate.tick([f.project_id]);
  expect(f.card().status).toBe("awaiting_merge");
  expect(f.state().events.some((e) => e.type === "card_merged")).toBe(false);
  f.apply((s, a, p) =>
    updateCard(s, a, { card_id: scenario.card.id, hold: null }, p),
  );
  await c.gate.tick([f.project_id]);
  expect(f.card().status).toBe("done");
});

test("C-400: deployment waiting allows existing GitHub results to settle and prevents new local admission", async () => {
  const { acquireDeploymentCapacity, acquireMergeCheckCapacity } = await import(
    "@cardigan/host"
  );
  const h = await parallelGithub();
  const gate = h.create();
  let local: (() => void) | undefined;
  let deployment: (() => void) | undefined;
  try {
    await h.startPair(gate);
    local = acquireMergeCheckCapacity(
      h.f.store,
      h.f.project_id,
      "local-preparation",
    );
    expect(acquireDeploymentCapacity(h.f.store)).toBeUndefined();
    h.finish(0);
    await gate.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check(0).status).toBe("passed"));
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    expect(h.check(2).status).toBe("queued");
    local();
    deployment = acquireDeploymentCapacity(h.f.store);
    expect(deployment).toBeTypeOf("function");
    h.finish(1);
    await gate.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check(1).status).toBe("passed"));
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    deployment?.();
    await gate.schedule([h.f.project_id]);
    await h.running(2);
    h.finish(2);
    await gate.schedule([h.f.project_id]);
    await gate.idle();
    expect(h.client.dispatch).toHaveBeenCalledTimes(3);
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    local?.();
    deployment?.();
    gate.stop();
    await gate.idle();
  }
});

async function confirmedGithubBatch(count: number) {
  const h = await parallelGithub(count);
  const initial = h.c.options.configuration.forProject();
  if (initial.status !== "enabled") throw new Error("Missing config");
  h.c.setConfig({
    ...initial,
    queue: {
      maxBatchSize: 4,
      conflictThreshold: 2,
      windowTimeoutMs: 86_400_000,
    },
    executor: { ...h.config, maxConcurrent: 3, scopedChecks: true },
  });
  const publish = vi.fn(async () => ({ status: "published" as const }));
  Object.assign(h.git, {
    prepareBatch: async (
      _project: CentralProject,
      plans: readonly MergePlan[],
    ) => ({
      base_sha: "a".repeat(40),
      conflicts: [],
      noops: [],
      members: plans.map((plan, i) => ({
        card_id: plan.card_id,
        completion_id: plan.completion_id,
        merge_sha: String(i + 1).repeat(40),
        tree_sha: String(i + 4).repeat(40),
      })),
    }),
    pinBatch: async () => {},
    publishBatch: publish,
  });
  const gate = h.create();
  await gate.schedule([h.f.project_id]);
  const indices = h.cards.map((_, i) => i);
  await h.running(...indices);
  for (const i of indices) h.finish(i);
  await gate.schedule([h.f.project_id]);
  await gate.idle();
  for (const item of h.cards)
    h.f.decide(
      required(mergeConfirmation(h.f, item.scenario.card.id)),
      "merge",
    );
  return { h, gate, publish };
}

test("C-391: GitHub batch survives controller restart without redispatch and binds all three completions", async () => {
  const { h, gate, publish } = await confirmedGithubBatch(3);
  await gate.schedule([h.f.project_id]);
  await vi.waitFor(() => {
    expect(h.c.errors.mock.calls.map((c) => String(c[0]))).toEqual([]);
    expect(mergeBatches(h.f.state().events)[0]?.check?.status).toBe("running");
  });
  const before = required(mergeBatches(h.f.state().events)[0]);
  expect(before.members).toHaveLength(3);
  expect(h.client.dispatch).toHaveBeenCalledTimes(4);
  expect(
    required(h.runs.get(required(before.check?.external_run).run_id)).inputs
      .merge_tier,
  ).toBe("batch");
  gate.stop();
  await gate.idle();
  const restarted = h.create();
  const runCalls = h.client.run.mock.calls.length;
  await restarted.schedule([h.f.project_id]);
  await vi.waitFor(() =>
    expect(h.client.run.mock.calls.length).toBeGreaterThan(runCalls),
  );
  required(h.runs.get(required(before.check?.external_run).run_id)).conclusion =
    "success";
  h.advance();
  await restarted.schedule([h.f.project_id]);
  await restarted.idle();
  await (await restarted.schedule([h.f.project_id])).done;
  expect(h.c.errors).not.toHaveBeenCalled();
  expect(h.client.dispatch).toHaveBeenCalledTimes(4);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(
    h.f.state().events.filter((e) => e.type === "card_merged"),
  ).toHaveLength(3);
  restarted.stop();
  await restarted.idle();
});

test("C-799: a restart fence defers a batch's sync and publication without failing members; its running GitHub check is counted and tracked across the restart", async () => {
  const { h, gate, publish } = await confirmedGithubBatch(3);
  const {
    GithubDispatchJournal,
    fenceLongOperations,
    releaseLongOperationFence,
  } = await import("@cardigan/host");
  await gate.schedule([h.f.project_id]);
  await vi.waitFor(() =>
    expect(mergeBatches(h.f.state().events)[0]?.check?.status).toBe("running"),
  );
  const before = required(mergeBatches(h.f.state().events)[0]);
  // Bound on GitHub: the restart record counts it instead of calling it idle.
  expect(new GithubDispatchJournal(h.f.store).remoteRunning()).toBe(1);
  // A restart decision (supervisor upgrade or deployment) closes new steps.
  fenceLongOperations(h.f.store);
  gate.stop();
  await gate.idle();
  const restarted = h.create();
  const failed = () =>
    h.f.state().events.filter((e) => e.type === "merge_failed");
  try {
    const runCalls = h.client.run.mock.calls.length;
    await restarted.schedule([h.f.project_id]);
    // The new server polls the same run again; no second dispatch.
    await vi.waitFor(() =>
      expect(h.client.run.mock.calls.length).toBeGreaterThan(runCalls),
    );
    required(
      h.runs.get(required(before.check?.external_run).run_id),
    ).conclusion = "success";
    h.advance();
    await restarted.schedule([h.f.project_id]);
    await restarted.idle();
    await (await restarted.schedule([h.f.project_id])).done;
    // Passed, but neither synced nor published while the fence stands, and
    // no member recorded a failure (C-793: four cards failed in 「同步源仓库」).
    expect(mergeBatches(h.f.state().events)[0]?.status).toBe("passed");
    expect(publish).not.toHaveBeenCalled();
    expect(failed()).toEqual([]);
    releaseLongOperationFence(h.f.store);
    await (await restarted.schedule([h.f.project_id])).done;
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    await (await restarted.schedule([h.f.project_id])).done;
    expect(
      h.f.state().events.filter((e) => e.type === "card_merged"),
    ).toHaveLength(3);
    expect(failed()).toEqual([]);
    expect(h.client.dispatch).toHaveBeenCalledTimes(4);
    expect(new GithubDispatchJournal(h.f.store).remoteRunning()).toBe(0);
  } finally {
    restarted.stop();
    await restarted.idle();
  }
});

test.each(["merge_check", "precheck"])(
  "C-466: a stuck workflow list does not block %s admission on another card of the same project",
  async (kind) => {
    const h = await parallelGithub(1);
    const gate = h.create();
    const stuck =
      Promise.withResolvers<Awaited<ReturnType<typeof h.client.pollRuns>>>();
    try {
      await gate.schedule([h.f.project_id]);
      await h.running(0);
      h.advance();
      h.client.pollRuns.mockImplementationOnce(() => stuck.promise);
      const otherCard =
        kind === "precheck"
          ? await queueGithubAuthor(h)
          : await queueGithubMerge(h);
      const pass = gate.schedule([h.f.project_id]);
      await vi.waitFor(() => {
        expect(h.client.pollRuns).toHaveBeenCalled();
        expect(
          h.client.dispatch.mock.calls.map(([, inputs]) => inputs.card),
        ).toContain(otherCard);
      });
      await pass;
      expect(h.check(0).status).toBe("running");
      expect(h.git.publish).not.toHaveBeenCalled();
    } finally {
      stuck.resolve({ unchanged: false, runs: [], etag: "x" });
      gate.stop();
      await gate.idle();
    }
  },
);

test.each(["merge_check", "precheck"])(
  "C-466: an occupied publication lock does not block another card's %s on the same project",
  async (kind) => {
    const h = await parallelGithub(1);
    const gate = h.create();
    const held = Promise.withResolvers<void>();
    let lock: Promise<void> | undefined;
    try {
      await gate.schedule([h.f.project_id]);
      await h.running(0);
      h.finish(0);
      await gate.schedule([h.f.project_id]);
      await gate.idle();
      expect(h.check(0).status).toBe("passed");
      h.f.decide(required(mergeConfirmation(h.f, h.scenario.card.id)), "merge");
      lock = withPublication(h.f.project_id, () => held.promise);
      const otherCard =
        kind === "precheck"
          ? await queueGithubAuthor(h)
          : await queueGithubMerge(h);
      const pass = gate.schedule([h.f.project_id]);
      await vi.waitFor(() =>
        expect(
          h.client.dispatch.mock.calls.map(([, inputs]) => inputs.card),
        ).toContain(otherCard),
      );
      await pass;
      expect(h.git.publish).not.toHaveBeenCalled();
      held.resolve();
      await lock;
      await gate.schedule([h.f.project_id]);
      await vi.waitFor(() => expect(h.git.publish).toHaveBeenCalledOnce());
      expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    } finally {
      held.resolve();
      await lock;
      gate.stop();
      await gate.idle();
    }
  },
);

test("C-466: abandoned discovery reports the redacted cause and exact reservation", async () => {
  const h = await reworkGithubFixture({ noRunId: true });
  const first = h.create();
  await first.tick([h.f.project_id]);
  first.stop();
  await first.idle();
  const old = required(h.check());
  h.f.apply((s, a, p) =>
    updateCard(s, a, { card_id: h.scenario.card.id, status: "cancelled" }, p),
  );
  h.client.runs.mockRejectedValue(
    new Error(
      "discovery connection reset: synthetic-private-value ghs_synthetic",
    ),
  );
  h.advance();
  const gate = h.create();
  try {
    await gate.tick([h.f.project_id]);
    const message = h.c.errors.mock.calls
      .map(([error]) => String(error))
      .find((line) => line.includes("旧 GitHub 派发身份尚未确认"));
    expect(message).toContain(
      `project=${h.f.project_id} card=${h.scenario.card.id} attempt=${old.attempt_id}`,
    );
    expect(message).toContain("discovery connection reset");
    expect(message).not.toMatch(/synthetic-private-value|ghs_synthetic/);
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.client.cancel).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-466: late abandoned discovery cannot bind after the maintenance deadline", async () => {
  const h = await reworkGithubFixture({ noRunId: true });
  const first = h.create();
  await first.tick([h.f.project_id]);
  first.stop();
  await first.idle();
  h.f.apply((s, a, p) =>
    updateCard(s, a, { card_id: h.scenario.card.id, status: "cancelled" }, p),
  );
  h.advance();
  const held = Promise.withResolvers<ReturnType<typeof h.remote>[]>();
  h.client.runs.mockImplementationOnce(() => held.promise as Promise<never[]>);
  const gate = h.create();
  const { GithubDispatchJournal } = await import("@cardigan/host");
  const journal = new GithubDispatchJournal(h.f.store);
  vi.useFakeTimers();
  try {
    const round = gate.tick([h.f.project_id]);
    await vi.advanceTimersByTimeAsync(CHECKOUT_LIMITS.remoteCommandMs);
    await round;
    expect(
      h.c.errors.mock.calls.some(([error]) =>
        String(error).includes("GitHub operation timed out"),
      ),
    ).toBe(true);
    // The abandoned scan's IO lease must end at the deadline, even before its adapter returns.
    expect(journal.unfinished()[0]?.scanOwner).toBeUndefined();
    held.resolve([h.remote()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(journal.unfinished()).toHaveLength(1);
    expect(journal.unfinished()[0]?.observedRunIds).toBeUndefined();
    expect(journal.unfinished()[0]?.externalRun).toBeUndefined();
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(h.client.dispatch).toHaveBeenCalledOnce();
  } finally {
    held.resolve([]);
    gate.stop();
    await gate.idle();
    vi.useRealTimers();
  }
});

test("C-466: a stuck Git sync does not block a second project's merge check", async () => {
  const slow = await fixture("auto", { project_id: "slow-git" });
  const fast = await fixture("auto", {
    project_id: "fast-check",
    dataDir: slow.f.dataDir,
  });
  const c = controller(slow.f);
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const gate = new MergeChecks({
    ...c.options,
    git: {
      ...c.git,
      sync: async (project) => {
        if (project.project_id === slow.f.project_id) {
          entered.resolve();
          await held.promise;
          throw new Error("Git fetch timed out");
        }
        return "up_to_date";
      },
    },
  });
  try {
    void gate.schedule([slow.f.project_id]);
    await entered.promise;
    void gate.schedule([fast.f.project_id]);
    await vi.waitFor(() => expect(fast.check()?.status).toBe("passed"));
    expect(slow.check()?.status).not.toBe("passed");
    expect(
      c.git.publish.mock.calls.some(
        ([p]) => p.project_id === slow.f.project_id,
      ),
    ).toBe(false);
  } finally {
    held.resolve();
    gate.stop();
    await gate.idle();
  }
});

test("C-466: expired abandoned discovery reports its deadline and persists its next investigation across restart", async () => {
  const h = await reworkGithubFixture({ noRunId: true });
  const first = h.create();
  await first.tick([h.f.project_id]);
  first.stop();
  await first.idle();
  h.f.apply((s, a, p) =>
    updateCard(s, a, { card_id: h.scenario.card.id, status: "cancelled" }, p),
  );
  const { GithubDispatchJournal } = await import("@cardigan/host");
  const journal = new GithubDispatchJournal(h.f.store);
  const check = required(h.check());
  h.advance(15 * 60_000);
  // A complete empty scan is now proof of absence; only an inconclusive scan backs off.
  h.client.runs.mockRejectedValue(new Error("Incomplete listing"));
  const investigate = async () => {
    const gate = h.create();
    try {
      await gate.tick([h.f.project_id]);
    } finally {
      gate.stop();
      await gate.idle();
    }
  };
  await investigate();
  const retryAt = h.now() + 15 * 60_000;
  expect(journal.admitted()).toMatchObject([
    {
      attempt: check.attempt_id,
      maintenanceRetry: { reason: "discovery_expired", retryAt, failures: 1 },
    },
  ]);
  expect(h.c.errors.mock.calls.map(([e]) => String(e))).toContainEqual(
    expect.stringContaining(
      `attempt=${check.attempt_id} 发现期限已过，无法确认 retryAt=${new Date(retryAt).toISOString()}`,
    ),
  );
  const reads = h.client.runs.mock.calls.length;
  h.advance(15 * 60_000 - 1);
  await investigate();
  expect(h.client.runs).toHaveBeenCalledTimes(reads);
  h.advance(1);
  await investigate();
  expect(h.client.runs).toHaveBeenCalledTimes(reads + 1);
  expect(journal.admitted()).toMatchObject([
    {
      attempt: check.attempt_id,
      maintenanceRetry: { reason: "discovery_expired", failures: 2 },
    },
  ]);
  expect(h.client.dispatch).toHaveBeenCalledOnce();
  expect(h.client.cancel).not.toHaveBeenCalled();
});

test("C-466: author admission proceeds while same-project ready publication is waiting for Git sync", async () => {
  const h = await parallelGithub(1);
  const gate = h.create();
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  try {
    await gate.schedule([h.f.project_id]);
    await h.running(0);
    h.finish(0);
    await gate.schedule([h.f.project_id]);
    await gate.idle();
    expect(h.check(0).status).toBe("passed");
    h.f.decide(required(mergeConfirmation(h.f, h.scenario.card.id)), "merge");
    h.git.sync.mockImplementationOnce(async () => {
      entered.resolve();
      await held.promise;
      return "up_to_date";
    });
    const author = await queueGithubAuthor(h);
    void gate.schedule([h.f.project_id]);
    await entered.promise;
    await vi.waitFor(() =>
      expect(h.client.dispatch.mock.calls.map(([, i]) => i.card)).toContain(
        author,
      ),
    );
    expect(h.git.publish).not.toHaveBeenCalled();
  } finally {
    held.resolve();
    gate.stop();
    await gate.idle();
  }
});

test("C-466: a slow ungated repository does not hold the scheduler; enabling its gate during sync prevents unchecked publication", async () => {
  const slow = await fixture("auto", { project_id: "slow-direct" });
  const fast = await fixture("auto", {
    project_id: "fast-gated",
    dataDir: slow.f.dataDir,
  });
  const c = controller(slow.f);
  const entered = Promise.withResolvers<void>(),
    held = Promise.withResolvers<void>();
  let gated = false;
  const config = {
    ...c.options.configuration,
    forProject: (id: string): ProjectMergeGate =>
      id === slow.f.project_id && !gated
        ? { status: "disabled" }
        : c.options.configuration.forProject(),
  };
  const git = {
    ...c.git,
    sync: async (project: CentralProject) => {
      if (project.project_id === slow.f.project_id) {
        entered.resolve();
        await held.promise;
      }
      return "up_to_date" as const;
    },
  };
  const executor = new MergeExecutor({
    store: c.options.store,
    git,
    clock: c.options.clock,
    onError: c.errors,
    gate: { configuration: config, execution: c.options.execution, run: c.run },
  });
  try {
    void executor.schedule();
    await entered.promise;
    await vi.waitFor(() => expect(fast.check()?.status).toBe("passed"));
    gated = true;
    held.resolve();
    await executor.idle();
    expect(
      c.git.publish.mock.calls.some(
        ([p]) => p.project_id === slow.f.project_id,
      ),
    ).toBe(false);
    expect(c.git.merge).not.toHaveBeenCalled();
  } finally {
    held.resolve();
    executor.stop();
    await executor.idle();
  }
});

test("V-2081: restarting a quarantined attempt leaves the other GitHub slot usable", async () => {
  const h = await parallelGithub(1);
  const first = h.create();
  try {
    await first.schedule([h.f.project_id]);
    await h.running(0);
  } finally {
    first.stop();
    await first.idle();
  }
  const { GithubDispatchJournal, GithubCheckPoller } = await import(
    "@cardigan/host"
  );
  const journal = new GithubDispatchJournal(h.f.store);
  const intent = required(journal.unfinished()[0]);
  const original = required(intent.externalRun);
  const observer = new GithubCheckPoller({ client: h.client, now: h.now });
  const check = h.check(0);
  observer.register(
    original,
    {
      project: intent.project,
      kind: "merge_check",
      sha: required(check.candidate_sha),
      tree: required(check.tree_sha),
      checks: [],
    },
    required(intent.identity),
    () => journal.finish(intent),
    intent.boundByDispatchId === true,
    journal.retryBinding(intent),
  );
  h.client.pollRuns.mockResolvedValueOnce({
    unchanged: false,
    runs: [{ ...h.remote(), id: original.run_id, run_attempt: 2 }],
    etag: "different-attempt",
  });
  await observer.tick();
  const retry = { reason: "identity_mismatch", retryAt: h.now() + 40_000 };
  expect(journal.admitted()[0]?.maintenanceRetry).toMatchObject(retry);
  const second = h.create();
  try {
    await second.tick([h.f.project_id]);
    const peer = await queueGithubMerge(h);
    await second.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(
        h.client.dispatch.mock.calls.map(([, inputs]) => inputs.card),
      ).toEqual([intent.card, peer]),
    );
    expect(
      journal.admitted().find((i) => i.attempt === intent.attempt),
    ).toMatchObject({ externalRun: original, maintenanceRetry: retry });
    expect(h.client.cancel).not.toHaveBeenCalled();
  } finally {
    second.stop();
    await second.idle();
  }
});

test("V-2081: a provider Retry-After still blocks both slots until its deadline", async () => {
  const h = await parallelGithub(1);
  const first = h.create();
  try {
    await first.schedule([h.f.project_id]);
    await h.running(0);
  } finally {
    first.stop();
    await first.idle();
  }
  const { GithubRateLimit } = await import("@cardigan/host");
  const rate = new GithubRateLimit(undefined, h.now);
  h.client.run.mockImplementationOnce(async () => rate.backoff("60"));
  const second = h.create();
  try {
    await second.tick([h.f.project_id]);
    const peer = await queueGithubMerge(h);
    h.advance(59_999);
    await second.tick([h.f.project_id]);
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    h.advance(1);
    await second.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(
        h.client.dispatch.mock.calls.map(([, input]) => input.card),
      ).toEqual([h.scenario.card.id, peer]),
    );
  } finally {
    second.stop();
    await second.idle();
  }
});

test("expired abandoned GitHub dispatch is settled after a complete empty scan without repeated maintenance", async () => {
  const h = await reworkGithubFixture({ noRunId: true });
  const first = h.create();
  await first.tick([h.f.project_id]);
  first.stop();
  await first.idle();
  h.f.apply((s, a, p) =>
    updateCard(s, a, { card_id: h.scenario.card.id, status: "cancelled" }, p),
  );
  h.advance(15 * 60_000);
  const { GithubDispatchJournal } = await import("@cardigan/host");
  const journal = new GithubDispatchJournal(h.f.store);
  const next = h.create();
  try {
    await next.tick([h.f.project_id]);
    await next.idle();
    expect(journal.admitted()).toEqual([]);
    expect(journal.all()).toMatchObject([
      {
        finished: true,
        undispatched: { source: "automatic", reason: "complete_scan_no_match" },
      },
    ]);
    const reads = h.client.runs.mock.calls.length;
    h.advance();
    await next.tick([h.f.project_id]);
    await next.idle();
    expect(h.client.runs).toHaveBeenCalledTimes(reads);
    expect(h.client.dispatch).toHaveBeenCalledOnce();
    expect(h.client.cancel).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test.each([
  "release",
  "keep_waiting",
  "base",
  "during_push",
  "cancel",
] as const)(
  "C-533: queued GitHub lock wait survives restart (%s)",
  async (mode) => {
    const h = await reworkGithubFixture();
    const { GithubDispatchJournal } = await import("@cardigan/host");
    const journal = new GithubDispatchJournal(h.f.store);
    h.git.pushCheckCandidate.mockRejectedValueOnce(
      new CandidatePushNotStarted(30_000),
    );
    const project = [h.f.project_id];
    const first = h.create();
    await first.tick(project);
    const original = required(h.check());
    expect(original).toMatchObject({
      status: "queued",
      queue_wait: { reason: expect.stringContaining("仓库忙") },
    });
    const log = () =>
      readFile(
        join(
          h.f.dataDir,
          "merge-gate/logs",
          h.f.project_id,
          `${original.attempt_id}.log`,
        ),
        "utf8",
      );
    expect(await log()).toContain("等待锁超时");
    expect(journal.admitted()).toEqual([]);
    expect(h.client.dispatch).not.toHaveBeenCalled();
    first.stop();
    await first.idle();
    const next = h.create();
    try {
      h.advance(29_999);
      await Promise.all([next.tick(project), next.tick(project)]);
      expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(1);
      h.advance(1);
      if (mode === "cancel") {
        h.f.apply((s, a, p) =>
          updateCard(
            s,
            a,
            { card_id: h.scenario.card.id, status: "cancelled" },
            p,
          ),
        );
        await next.tick(project);
        expect(h.client.dispatch).not.toHaveBeenCalled();
        expect(journal.unfinished()).toEqual([]);
      } else if (mode === "keep_waiting") {
        // C-627: contention never exhausts into a failed check; the last
        // backoff repeats and the same attempt starts once the lock is free.
        h.git.pushCheckCandidate.mockRejectedValue(
          new CandidatePushNotStarted(30_000),
        );
        await next.tick(project);
        h.advance(59_999);
        await next.tick(project);
        expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(2);
        h.advance(1);
        await next.tick(project);
        expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(3);
        const waiting = required(h.check());
        expect(waiting).toMatchObject({
          status: "queued",
          attempt_id: original.attempt_id,
          queue_wait: {
            reason: expect.stringContaining(
              `等待仓库空闲（仓库忙，候选尚未分发）；第 3 次等待锁超时，${new Date(h.now() + 60_000).toISOString()} 后重试`,
            ),
          },
        });
        expect(waiting.startup_failure).toBeUndefined();
        expect(await log()).not.toContain("已停止自动重试");
        h.advance(59_999);
        await next.tick(project);
        expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(3);
        h.advance(1);
        h.git.pushCheckCandidate.mockResolvedValue({ status: "pushed" });
        h.complete("success");
        const pending = next.schedule(project);
        await vi.waitFor(() =>
          expect(h.client.dispatch).toHaveBeenCalledTimes(1),
        );
        h.advance();
        await next.schedule(project);
        await (await pending).done;
        expect(h.check()).toMatchObject({
          status: "passed",
          attempt_id: original.attempt_id,
        });
        expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(4);
        expect(
          h.f
            .state()
            .events.filter((e) => e.type === "merge_check_finished")
            .map((e) => (e.payload as { status: string }).status),
        ).toEqual(["passed"]);
        expect(h.f.state().runs.filter((r) => r.kind === "fix")).toEqual([]);
      } else {
        if (mode === "during_push") {
          h.git.pushCheckCandidate.mockImplementationOnce(async () => {
            h.c.advance(true, 1);
            return { status: "pushed" };
          });
          await next.tick(project);
          expect(h.client.dispatch).not.toHaveBeenCalled();
        }
        if (mode === "base") h.c.advance(true, 1);
        h.complete("success");
        const pending = next.schedule(project);
        await vi.waitFor(() =>
          expect(h.client.dispatch).toHaveBeenCalledTimes(1),
        );
        h.advance();
        await next.schedule(project);
        await (await pending).done;
        expect(h.check()?.status).toBe("passed");
        if (mode === "base" || mode === "during_push") {
          expect(h.check()?.attempt_id).not.toBe(original.attempt_id);
          expect(h.check()?.base_sha).not.toBe(original.base_sha);
          expect(
            journal.all().find((i) => i.attempt === original.attempt_id),
          ).toMatchObject({ finished: true, abandoned: expect.any(String) });
        } else expect(h.check()?.attempt_id).toBe(original.attempt_id);
        expect(h.client.dispatch).toHaveBeenCalledTimes(1);
      }
      expect(
        h.f
          .state()
          .events.filter((e) => e.type === "merge_executor_unreachable"),
      ).toEqual([]);
      expect(h.git.publish).not.toHaveBeenCalled();
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      next.stop();
      await next.idle();
    }
  },
);

test("C-533: SSH candidate distribution resumes after lock timeout, never invokes the worker while waiting", async () => {
  let time = Date.parse("2030-01-01T00:00:00Z");
  const { f, check } = await fixture("confirm", {
    clock: { now: () => new Date(time).toISOString() },
  });
  const c = controller(f);
  c.git.distribute.mockRejectedValueOnce(new CandidatePushNotStarted(30_000));
  await c.gate.tick([f.project_id]);
  const id = check()?.attempt_id;
  expect(check()?.queue_wait?.reason).toContain("仓库忙");
  expect(c.run).not.toHaveBeenCalled();
  c.gate.stop();
  const next = new MergeChecks(c.options);
  try {
    time += 30_000;
    await Promise.all([next.tick([f.project_id]), next.tick([f.project_id])]);
    expect(check()).toMatchObject({ status: "passed", attempt_id: id });
    expect(c.run).toHaveBeenCalledOnce();
    expect(c.git.publish).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test("C-627: three cards waiting for the repository lock each start once they get it", async () => {
  let time = Date.parse("2030-01-01T00:00:00Z");
  const o = await sameProjectChecks(3, 3, {
    clock: { now: () => new Date(time).toISOString() },
  });
  const project = [o.f.project_id];
  o.c.run.mockImplementation(async (input) => {
    input.onReady?.();
    return passed;
  });
  // A competing holder keeps the central repository locked; it frees the
  // lock for exactly one distribution per round.
  let grants = 0;
  o.c.git.distribute.mockImplementation(async () => {
    if (grants === 0) throw new CandidatePushNotStarted(30_000);
    grants--;
  });
  const cards = [0, 1, 2];
  const statuses = () => cards.map((i) => o.check(i)?.status);
  try {
    await o.c.gate.tick(project);
    expect(statuses()).toEqual(["queued", "queued", "queued"]);
    expect(o.c.git.distribute).toHaveBeenCalledTimes(3);
    const attempts = cards.map((i) => required(o.check(i)).attempt_id);
    for (const i of cards)
      expect(o.check(i)?.queue_wait?.reason).toContain(
        `等待仓库空闲（仓库忙，候选尚未分发）；第 1 次等待锁超时，${new Date(time + 30_000).toISOString()} 后重试`,
      );
    expect(o.c.run).not.toHaveBeenCalled();
    for (const [round, delay] of [30_000, 60_000, 60_000].entries()) {
      time += delay;
      grants = 1;
      await o.c.gate.tick(project);
      expect(grants).toBe(0);
      expect(statuses().filter((s) => s === "passed")).toHaveLength(round + 1);
      expect(statuses().filter((s) => s === "queued")).toHaveLength(2 - round);
      expect(o.c.run).toHaveBeenCalledTimes(round + 1);
    }
    // Same attempts, no failed result, no recheck and no author fix Run.
    expect(cards.map((i) => o.check(i)?.attempt_id)).toEqual(attempts);
    expect(cards.map((i) => o.check(i)?.startup_failure)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const events = o.f.state().events;
    expect(
      events
        .filter((e) => e.type === "merge_check_finished")
        .map((e) => (e.payload as { status: string }).status),
    ).toEqual(["passed", "passed", "passed"]);
    expect(events.map((e) => e.type)).not.toContain("merge_check_requeued");
    expect(o.f.state().runs.filter((r) => r.kind === "fix")).toEqual([]);
    expect(o.c.git.publish).not.toHaveBeenCalled();
    expect(o.c.errors).not.toHaveBeenCalled();
  } finally {
    o.c.gate.stop();
    await o.c.gate.idle();
  }
});

test.each([true, false])(
  "C-627: a lock wait past the total threshold reminds host ops once and keeps the check queued (host ops: %s)",
  async (withHostOps) => {
    let time = Date.parse("2030-01-01T00:00:00Z");
    const { f, check } = await fixture("confirm", {
      clock: { now: () => new Date(time).toISOString() },
    });
    let ops: string | undefined;
    if (withHostOps) {
      f.store.uow.run((tx) =>
        tx.roles.put(f.project_id, {
          role_id: "host_ops",
          role_version: 1,
          allowed_tools: HOST_OPS_ROLE_TOOLS,
          capabilities: [],
        }),
      );
      ops = f.apply((s, a, p) => createHostOpsAssignment(s, a, {}, p))
        .assignment.id;
    }
    const c = controller(f);
    c.git.distribute.mockRejectedValue(new CandidatePushNotStarted(30_000));
    const project = [f.project_id];
    const overdue = () =>
      f.state().events.filter((e) => e.type === repositoryWaitOverdue);
    try {
      await c.gate.tick(project);
      const attempt = required(check()).attempt_id;
      // 30 s, then 60 s repeated: the 30-minute threshold is crossed on the
      // first timeout at least 30 minutes after the first one.
      time += 30_000;
      await c.gate.tick(project);
      while (time - Date.parse("2030-01-01T00:00:00Z") < 30 * 60_000) {
        expect(overdue()).toEqual([]);
        time += 60_000;
        await c.gate.tick(project);
      }
      expect(overdue()).toHaveLength(1);
      const [event] = overdue();
      expect(event).toMatchObject({
        card_id: f.card().id,
        actor: { kind: "system" },
        payload: {
          attempt_id: attempt,
          waiting_since: "2030-01-01T00:00:00.000Z",
          threshold_ms: 30 * 60_000,
          body: expect.stringContaining("请主机运维排查"),
          ...(ops ? { assignment_id: ops } : {}),
        },
      });
      expect(
        f.store
          .listNotifications({ project_id: f.project_id })
          .filter((n) => n.event_id === event?.id)
          .map((n) => n.recipient),
      ).toEqual([
        ops ? { kind: "assignment", assignment_id: ops } : { kind: "pm_ops" },
      ]);
      // Later timeouts in the same wait do not repeat the reminder.
      for (let i = 0; i < 3; i++) {
        time += 60_000;
        await c.gate.tick(project);
      }
      expect(overdue()).toHaveLength(1);
      expect(check()).toMatchObject({
        status: "queued",
        attempt_id: attempt,
        queue_wait: { reason: expect.stringContaining("等待仓库空闲") },
      });
      expect(c.run).not.toHaveBeenCalled();
      // The lock frees: the same attempt starts without a recheck.
      c.git.distribute.mockResolvedValue(undefined);
      time += 60_000;
      await c.gate.tick(project);
      expect(check()).toMatchObject({ status: "passed", attempt_id: attempt });
      expect(c.run).toHaveBeenCalledOnce();
      expect(
        f.state().events.filter((e) => e.type === "merge_check_finished"),
      ).toHaveLength(1);
      expect(f.state().runs.filter((r) => r.kind === "fix")).toEqual([]);
      expect(c.errors).not.toHaveBeenCalled();
    } finally {
      c.gate.stop();
      await c.gate.idle();
    }
  },
);

test("C-533: a rebuilt candidate does not inherit dispatch identity or reset the completion's backoff", async () => {
  const h = await reworkGithubFixture();
  const project = [h.f.project_id];
  h.git.pushCheckCandidate.mockRejectedValue(
    new CandidatePushNotStarted(30_000),
  );
  const gate = () =>
    new MergeChecks({
      ...h.c.options,
      git: h.git,
      githubClient: () => h.client as never,
      repositoryRetryDelaysMs: [500],
    });
  const first = gate();
  await first.tick(project);
  const old = required(h.check());
  const setHold = (hold: { reason: string; resume_condition: string } | null) =>
    h.f.apply((s, a, p) =>
      updateCard(s, a, { card_id: h.scenario.card.id, hold }, p),
    );
  setHold({ reason: "wait", resume_condition: "ready" });
  await first.tick(project);
  expect(h.check()?.queue_wait?.reason).toContain("暂停");
  first.stop();
  await first.idle();
  setHold(null);
  h.git.prepare.mockResolvedValue({
    status: "candidate",
    candidate_sha: "9".repeat(40),
    tree_sha: old.tree_sha,
    previous_sha: required(old.base_sha),
  });
  const second = gate();
  try {
    h.advance(499);
    await second.tick(project);
    expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(1);
    h.advance(1);
    await second.tick(project);
    expect(h.check()).toMatchObject({
      status: "queued",
      candidate_sha: "9".repeat(40),
      queue_wait: { reason: expect.stringContaining("第 2 次等待锁超时") },
    });
    expect(h.check()?.startup_failure).toBeUndefined();
    expect(h.git.pushCheckCandidate).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ sha: "9".repeat(40) }),
    );
    expect(h.check()?.attempt_id).not.toBe(old.attempt_id);
    expect(h.client.dispatch).not.toHaveBeenCalled();
    expect(h.git.publish).not.toHaveBeenCalled();
  } finally {
    second.stop();
    await second.idle();
  }
});

test("C-627: a batch waiting for the repository lock stays checking and starts once it frees", async () => {
  const { h, gate, publish } = await confirmedGithubBatch(1);
  const project = [h.f.project_id];
  h.git.pushCheckCandidate
    .mockClear()
    .mockRejectedValue(new CandidatePushNotStarted(30_000));
  const batch = () => required(mergeBatches(h.f.state().events)[0]);
  const types = () => h.f.state().events.map((e) => e.type);
  try {
    for (let i = 0; i < 5; i++) {
      h.advance(100_000);
      await gate.tick(project);
    }
    expect(h.git.pushCheckCandidate).toHaveBeenCalledTimes(5);
    expect(batch()).toMatchObject({
      status: "checking",
      check: { status: "queued" },
    });
    expect(batch().check?.startup_failure).toBeUndefined();
    for (const type of [
      "merge_batch_aborted",
      "merge_batch_member_deferred",
      "merge_batch_requeued",
      "merge_batch_culprit_identified",
      "merge_batch_check_finished",
    ])
      expect(types()).not.toContain(type);
    expect(h.client.dispatch).toHaveBeenCalledTimes(1); // Only the card check.
    h.git.pushCheckCandidate.mockResolvedValue({ status: "pushed" });
    h.advance(100_000);
    const { done } = await gate.schedule(project);
    await vi.waitFor(() => expect(batch().check?.status).toBe("running"));
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    required(
      h.runs.get(required(batch().check?.external_run).run_id),
    ).conclusion = "success";
    h.advance();
    await gate.schedule(project);
    await done;
    await gate.tick(project);
    expect(batch().status).toBe("published");
    expect(publish).toHaveBeenCalledOnce();
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test.each([false, true])(
  "C-533: revalidate at first POST even with no recorded timeout (overlapping hold=%s)",
  async (overlap) => {
    const h = await reworkGithubFixture({ noRunId: true }),
      gate = h.create(),
      project = [h.f.project_id];
    const hold = (value: { reason: string; resume_condition: string } | null) =>
      h.f.apply((s, a, p) =>
        updateCard(s, a, { card_id: h.scenario.card.id, hold: value }, p),
      );
    try {
      if (overlap) {
        h.git.pushCheckCandidate.mockImplementationOnce(async () => {
          hold({ reason: "wait", resume_condition: "ready" });
          throw new CandidatePushNotStarted(30_000);
        });
        await gate.tick(project);
        hold(null);
        h.advance(30_000);
      }
      h.git.pushCheckCandidate.mockImplementationOnce(async () => {
        h.advance(5_000);
        h.c.advance(true, 1);
        return { status: "pushed" };
      });
      await gate.tick(project);
      expect(h.client.dispatch).not.toHaveBeenCalled();
      expect(h.git.publish).not.toHaveBeenCalled();
      await gate.tick(project);
      expect(h.client.dispatch).toHaveBeenCalledOnce();
      expect(h.client.dispatch.mock.calls[0]?.[1].sha).toBe("2".repeat(40));
    } finally {
      gate.stop();
      await gate.idle();
    }
  },
);

test.each([1, 3])(
  "C-533: a simultaneous hold cannot erase lock timeout %i",
  async (at) => {
    const h = await reworkGithubFixture(),
      gate = h.create(),
      project = [h.f.project_id];
    const set = (hold: { reason: string; resume_condition: string } | null) =>
      h.f.apply((s, a, p) =>
        updateCard(s, a, { card_id: h.scenario.card.id, hold }, p),
      );
    let pushes = 0;
    h.git.pushCheckCandidate.mockImplementation(async () => {
      if (++pushes === at) set({ reason: "wait", resume_condition: "ready" });
      throw new CandidatePushNotStarted(30_000);
    });
    try {
      for (const [i, delay] of [0, 30_000, 60_000].entries()) {
        h.advance(delay);
        await gate.tick(project);
        if (i + 1 === at) set(null);
        await gate.tick(project);
        expect(pushes).toBe(i + 1);
      }
      expect(
        h.f.state().events.findLast((e) => e.type === callSettled)?.payload,
      ).toMatchObject({
        ordinal: 3,
        outcome: "timeout",
        retry_at: new Date(h.now() + 60_000).toISOString(),
      });
      expect(h.check()?.status).toBe("queued");
      expect(h.check()?.startup_failure).toBeUndefined();
      expect(h.client.dispatch).not.toHaveBeenCalled();
    } finally {
      gate.stop();
      await gate.idle();
    }
  },
);

test("C-627: a batch delayed by the repository lock resumes without a recheck; its peer still merges", async () => {
  const { h, gate, publish } = await confirmedGithubBatch(2),
    project = [h.f.project_id];
  const settings = h.c.options.configuration.forProject();
  if (settings.status !== "enabled" || !settings.queue)
    throw new Error("Missing queue");
  h.c.setConfig({ ...settings, queue: { ...settings.queue, maxBatchSize: 1 } });
  for (let i = 0; i < 3; i++)
    h.git.pushCheckCandidate.mockRejectedValueOnce(
      new CandidatePushNotStarted(30_000),
    );
  const batches = () => mergeBatches(h.f.state().events);
  try {
    for (let i = 0; i < 3; i++) {
      h.advance(100_000);
      await gate.tick(project);
    }
  } finally {
    gate.stop();
    await gate.idle();
  }
  const original = required(batches()[0]),
    member = required(original.members[0]);
  expect(original).toMatchObject({
    status: "checking",
    check: { status: "queued" },
  });
  expect(original.check?.startup_failure).toBeUndefined();
  const next = h.create();
  try {
    h.advance(100_000);
    const first = await next.schedule(project);
    await vi.waitFor(() => expect(batches()[0]?.check?.status).toBe("running"));
    required(
      h.runs.get(required(batches()[0]?.check?.external_run).run_id),
    ).conclusion = "success";
    h.advance();
    await next.schedule(project);
    await first.done;
    // Publishing the delayed batch lets the peer form its own batch.
    const second = await next.schedule(project);
    await vi.waitFor(() => {
      expect(publish).toHaveBeenCalledOnce();
      expect(batches()[0]?.status).toBe("published");
      expect(batches()[1]?.check?.status).toBe("running");
    });
    const other = required(batches()[1]);
    expect(other.members[0]?.card_id).not.toBe(member.card_id);
    required(
      h.runs.get(required(other.check?.external_run).run_id),
    ).conclusion = "success";
    h.advance();
    await next.schedule(project);
    await second.done;
    await next.tick(project);
    expect(publish).toHaveBeenCalledTimes(2);
    const types = h.f.state().events.map((e) => e.type);
    expect(types).not.toContain("merge_batch_member_deferred");
    expect(types).not.toContain("merge_check_requeued");
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test.each([1, 3])(
  "C-533: a batch member held at timeout %i cannot reset that target's budget",
  async (at) => {
    const { h, gate, publish } = await confirmedGithubBatch(1),
      project = [h.f.project_id];
    const set = (hold: { reason: string; resume_condition: string } | null) =>
      h.f.apply((s, a, p) =>
        updateCard(s, a, { card_id: h.scenario.card.id, hold }, p),
      );
    let pushes = 0;
    h.git.pushCheckCandidate.mockImplementation(async () => {
      if (++pushes === at) set({ reason: "wait", resume_condition: "ready" });
      throw new CandidatePushNotStarted(30_000);
    });
    try {
      for (const [i, delay] of [0, 30_000, 60_000].entries()) {
        h.advance(delay);
        await gate.tick(project);
        if (i + 1 === at) {
          await gate.tick(project);
          set(null);
        }
        await gate.tick(project);
        expect(pushes).toBe(i + 1);
      }
      expect(
        h.f.state().events.findLast((e) => e.type === callSettled)?.payload,
      ).toMatchObject({
        ordinal: 3,
        outcome: "timeout",
        retry_at: new Date(h.now() + 60_000).toISOString(),
      });
      const check = mergeBatches(h.f.state().events).at(-1)?.check;
      expect(check?.status).toBe("queued");
      expect(check?.startup_failure).toBeUndefined();
      expect(publish).not.toHaveBeenCalled();
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      gate.stop();
      await gate.idle();
    }
  },
);

test("C-533: SSH does not start a worker for a baseline replaced during the first distribution", async () => {
  const { f, check } = await fixture();
  const c = controller(f);
  c.git.distribute.mockImplementationOnce(async () => {
    c.advance(true, 1);
  });
  try {
    await c.gate.tick([f.project_id]);
    expect(c.run).not.toHaveBeenCalled();
    await c.gate.tick([f.project_id]);
    expect(c.run).toHaveBeenCalledOnce();
    expect(check()).toMatchObject({
      candidate_sha: "2".repeat(40),
      status: "passed",
    });
  } finally {
    c.gate.stop();
    await c.gate.idle();
  }
});

test.each([
  [1, false],
  [3, false],
  [1, true],
  [3, true],
] as const)(
  "Q-1022: timeout %i settles after abort (successor formed first: %s)",
  async (at, early) => {
    const { h, gate, publish } = await confirmedGithubBatch(1),
      project = [h.f.project_id];
    const set = (hold: boolean) =>
      h.f.apply((s, a, p) =>
        updateCard(
          s,
          a,
          {
            card_id: h.scenario.card.id,
            hold: hold ? { reason: "wait", resume_condition: "ready" } : null,
          },
          p,
        ),
      );
    const began = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const batches = () => mergeBatches(h.f.state().events);
    let pushes = 0,
      next: MergeChecks | undefined;
    h.git.pushCheckCandidate.mockImplementation(async () => {
      if (++pushes === at) {
        began.resolve();
        await release.promise;
      }
      throw new CandidatePushNotStarted(30_000);
    });
    try {
      for (let n = 1; n < at; n++) {
        await gate.tick(project);
        h.advance(n === 1 ? 30_000 : 60_000);
      }
      const original = await gate.schedule(project);
      await began.promise;
      set(true);
      await gate.tick(project);
      await vi.waitFor(() => expect(batches()[0]?.status).toBe("aborted"));
      if (early) {
        set(false);
        await gate.schedule(project);
        await vi.waitFor(() =>
          expect(batches()[1]?.check?.status).toBe("queued"),
        );
        const successor = required(batches()[1]);
        // The provider's own reservation also blocks this fixture. Exercise
        // the target admission transaction independently, while its owner lives.
        expect(
          new RepositoryCheckCalls(h.f.store, h.c.options.clock).begin(
            successor,
            required(successor.check),
            [30_000, 60_000],
          ),
        ).toEqual({ kind: "wait" });
        expect(pushes).toBe(at);
      }
      h.advance(30_000);
      release.resolve();
      await original.done;
      await gate.idle();
      gate.stop();
      await gate.idle();
      if (!early) set(false);
      next = h.create();
      await next.tick(project);
      expect(pushes).toBe(at);
      const old = required(batches()[0]);
      const last = required(
        h.f
          .state()
          .events.findLast(
            (e) =>
              e.type === callSettled &&
              (e.payload as RepositoryReceipt).batch_id === old.id,
          ),
      ).payload as RepositoryReceipt;
      const replay = new RepositoryCheckCalls(
        h.c.options.store,
        h.c.options.clock,
      );
      h.advance(100);
      expect(
        replay.settle(
          h.f.project_id,
          h.scenario.card.id,
          last.call_id,
          "timeout",
        ),
      ).toEqual(last);
      expect(
        h.f
          .state()
          .events.filter(
            (e) =>
              e.type === callSettled &&
              (e.payload as RepositoryReceipt).call_id === last.call_id,
          ),
      ).toHaveLength(1);
      if (at === 1) {
        const detail = cardDetail(h.f.state(), h.scenario.card.id);
        expect(
          detail?.card.merge_stage?.batch_check?.queue_wait?.reason,
        ).toContain(last.retry_at);
        h.advance(29_899);
        await next.tick(project);
        expect(pushes).toBe(1);
        h.advance(1);
        await next.tick(project);
        expect(pushes).toBe(2);
        h.advance(59_999);
        await next.tick(project);
        expect(pushes).toBe(2);
        h.advance(1);
        await next.tick(project);
      }
      h.advance(86_400_000);
      await next.tick(project);
      // C-627: the third timeout keeps backing off instead of failing.
      expect(pushes).toBe(4);
      expect(batches()[0]).toMatchObject({
        status: "aborted",
        check: { status: "interrupted" },
      });
      const successor = required(batches()[1]);
      expect(successor.check?.status).toBe("queued");
      expect(successor.check?.startup_failure).toBeUndefined();
      expect(
        h.f
          .state()
          .events.findLast(
            (e) =>
              e.type === callSettled &&
              (e.payload as RepositoryReceipt).batch_id === successor.id,
          )?.payload,
      ).toMatchObject({
        ordinal: 4,
        outcome: "timeout",
        retry_at: new Date(h.now() + 60_000).toISOString(),
      });
      expect(h.client.dispatch).toHaveBeenCalledTimes(1);
      expect(publish).not.toHaveBeenCalled();
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      gate.stop();
      next?.stop();
      await gate.idle();
      await next?.idle();
    }
  },
);

test("Q-1022: a late receipt belongs to the registered group and recovery epoch, not another target", async () => {
  const { h, gate } = await confirmedGithubBatch(2);
  h.git.pushCheckCandidate.mockRejectedValue(
    new CandidatePushNotStarted(30_000),
  );
  try {
    await gate.tick([h.f.project_id]);
    const events = h.f.state().events,
      batch = required(mergeBatches(events)[0]),
      member = required(batch.members[0]);
    const formed = required(
      events.find((e) => e.type === "merge_batch_formed"),
    );
    const oldReceipt = required(
      events.find(
        (e) =>
          e.type === callSettled &&
          (e.payload as RepositoryReceipt).batch_id === batch.id,
      ),
    );
    const id = "MB-999" as MergeBatch["id"];
    const abort: Event = {
      ...formed,
      seq: formed.seq + 100,
      type: "merge_batch_aborted",
      payload: { batch_id: batch.id, reason: "member_left" },
    };
    const interrupted: Event = {
      ...formed,
      seq: abort.seq - 1,
      type: "merge_batch_check_finished",
      payload: {
        batch_id: batch.id,
        check: {
          ...(batch.check as unknown as Record<string, string>),
          status: "interrupted",
        },
      },
    };
    const regroup = (changes: Partial<MergeBatch>, extra: Event[] = []) => {
      const successor = {
        ...batch,
        id,
        status: "checking" as const,
        ...changes,
      };
      const rebuild: Event = {
        ...formed,
        seq: abort.seq + 1,
        payload: {
          ...(formed.payload as Record<string, string>),
          ...(changes as Record<string, string>),
          id,
        },
      };
      // Deliver the old receipt only AFTER replacement formation and any reset.
      return batchCallHistory(
        [
          ...events.filter((e) => e !== oldReceipt),
          interrupted,
          abort,
          rebuild,
          ...extra,
          oldReceipt,
        ],
        successor,
      );
    };
    expect(regroup({}).timeout?.ordinal).toBe(1);
    for (const changed of [
      { base_sha: "9".repeat(40) },
      { purpose: "bisect" as const, parent_batch_id: batch.id },
      { final_tree_sha: "8".repeat(40) },
      { members: batch.members.toReversed() },
      {
        members: [
          { ...member, completion_id: "D-999" as typeof member.completion_id },
          ...batch.members.slice(1),
        ],
      },
      {
        members: [
          { ...member, tree_sha: "7".repeat(40) },
          ...batch.members.slice(1),
        ],
      },
    ])
      expect(regroup(changed).timeout).toBeUndefined();
    expect(
      regroup({}, [
        {
          ...oldReceipt,
          id: "resume" as Event["id"],
          card_id: member.card_id,
          actor: {
            kind: "human" as const,
            project_id: batch.project_id,
            member_id: "M-1",
            project_role: "owner" as const,
            via: "cli" as const,
          },
          type: "merge_batch_member_resumed",
          payload: { completion_id: member.completion_id, batch_id: batch.id },
        },
      ]).timeout,
    ).toBeUndefined();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("Q-1022: a registration with no result is not proof of a pre-transport timeout after restart", async () => {
  const { h, gate } = await confirmedGithubBatch(2),
    project = [h.f.project_id];
  const settings = h.c.options.configuration.forProject();
  if (settings.status !== "enabled" || !settings.queue)
    throw new Error("Missing queue");
  h.c.setConfig({ ...settings, queue: { ...settings.queue, maxBatchSize: 1 } });
  h.git.pushCheckCandidate.mockRejectedValue(
    new CandidatePushNotStarted(30_000),
  );
  let next: MergeChecks | undefined;
  try {
    await gate.tick(project);
    gate.stop();
    await gate.idle();
    const old = required(mergeBatches(h.f.state().events)[0]),
      check = required(old.check),
      card = required(old.members[0]).card_id;
    h.advance(30_000);
    const before = new RepositoryCheckCalls(h.f.store, h.c.options.clock);
    const unknown = before.begin(old, check, [30_000, 60_000]);
    if (unknown.kind !== "opened") throw new Error("Expected registration"); // no callback at restart
    expect(repositoryCheckWait(h.f.state().events, check, old)).toMatchObject({
      timeouts: 1,
      lastWaitWasLockTimeout: false,
    });
    h.f.apply((s, a, p) =>
      updateCard(
        s,
        a,
        { card_id: card, hold: { reason: "wait", resume_condition: "ready" } },
        p,
      ),
    );
    next = h.create();
    await next.tick(project);
    const other = required(mergeBatches(h.f.state().events)[1]);
    expect(other.members[0]?.card_id).not.toBe(card);
    // An unanswered registration on the old target neither blocks nor charges the new one.
    expect(batchCallHistory(h.f.state().events, other).timeout?.ordinal).toBe(
      1,
    );
    expect(batchCallHistory(h.f.state().events, old).pending.size).toBe(1);
    // A later verified receipt still belongs to the old cycle.
    expect(
      before.settle(h.f.project_id, card, unknown.id, "timeout").ordinal,
    ).toBe(2);
    expect(batchCallHistory(h.f.state().events, other).timeout?.ordinal).toBe(
      1,
    );
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    next?.stop();
    await gate.idle();
    await next?.idle();
  }
});

test("Q-1028: every regrouped member sees the original lock deadline until the batch starts", async () => {
  const { h, gate, publish } = await confirmedGithubBatch(2),
    project = [h.f.project_id];
  const began = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  h.git.pushCheckCandidate.mockImplementationOnce(async () => {
    began.resolve();
    await release.promise;
    throw new CandidatePushNotStarted(30_000);
  });
  const batches = () => mergeBatches(h.f.state().events);
  const holdAll = (hold: boolean) => {
    for (const { scenario } of h.cards)
      h.f.apply((s, a, p) =>
        updateCard(
          s,
          a,
          {
            card_id: scenario.card.id,
            hold: hold ? { reason: "wait", resume_condition: "ready" } : null,
          },
          p,
        ),
      );
  };
  const cardChecks = () =>
    h.cards.map(
      ({ scenario }) =>
        cardDetail(h.f.state(), scenario.card.id)?.card.merge_stage
          ?.batch_check,
    );
  try {
    const original = await gate.schedule(project);
    await began.promise;
    holdAll(true);
    await gate.tick(project);
    expect(batches()[0]?.status).toBe("aborted");
    release.resolve();
    await original.done;
    const receipt = required(
      h.f.state().events.findLast((e) => e.type === callSettled),
    ).payload as RepositoryReceipt;
    expect(receipt).toMatchObject({
      outcome: "timeout",
      ordinal: 1,
      retry_at: new Date(h.now() + 30_000).toISOString(),
    });
    holdAll(false);
    await gate.tick(project);
    const successor = required(batches()[1]);
    for (const check of cardChecks()) {
      expect(check).toMatchObject({
        batch_id: successor.id,
        status: "queued",
        queue_wait: { reason: expect.stringContaining("仓库忙") },
      });
      expect(check?.queue_wait?.reason).toContain(
        `第 ${receipt.ordinal} 次等待锁超时，${receipt.retry_at}`,
      );
    }
    h.advance(29_999);
    await gate.tick(project);
    const waits = h.f
      .state()
      .events.filter(
        (e) =>
          e.type === "merge_check_waiting" &&
          (e.payload as { batch_id?: string }).batch_id === successor.id &&
          (e.payload as { reason: string }).reason.includes("仓库忙"),
      );
    expect(waits).toHaveLength(1);
    expect(waits[0]?.payload).not.toHaveProperty("repository_retry_at");
    expect(h.client.dispatch).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
    h.advance(1);
    await gate.schedule(project);
    await vi.waitFor(() => expect(batches()[1]?.check?.status).toBe("running"));
    for (const check of cardChecks()) expect(check?.queue_wait).toBeUndefined();
    expect(h.client.dispatch).toHaveBeenCalledTimes(3);
    required(
      h.runs.get(required(batches()[1]?.check?.external_run).run_id),
    ).conclusion = "success";
    h.advance();
    await gate.schedule(project);
    await gate.idle();
    await gate.tick(project);
    expect(batches().map((b) => b.status)).toEqual(["aborted", "published"]);
    expect(publish).toHaveBeenCalledOnce();
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    gate.stop();
    await gate.idle();
  }
});

test.each([
  ["single", 1, false],
  ["single", 3, false],
  ["batch", 1, false],
  ["batch", 3, false],
  ["single", 1, true],
  ["batch", 3, true],
] as const)(
  "V-2499: a detached publisher settles its original %s lock timeout %i (early successor: %s)",
  async (mode, at, early) => {
    const batch = mode === "batch" ? await confirmedGithubBatch(1) : undefined;
    const h = batch?.h ?? (await reworkGithubFixture());
    const gate = batch?.gate ?? h.create(),
      project = [h.f.project_id];
    const { GithubDispatchJournal } = await import("@cardigan/host");
    const journal = new GithubDispatchJournal(h.f.store);
    const enter = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let calls = 0,
      next: MergeChecks | undefined;
    h.git.pushCheckCandidate.mockImplementation(async () => {
      if (++calls === at) {
        enter.resolve();
        await release.promise;
      }
      throw new CandidatePushNotStarted(30_000);
    });
    try {
      for (let i = 1; i < at; i++) {
        await gate.tick(project);
        h.advance(i === 1 ? 30_000 : 60_000);
      }
      const flight = await gate.schedule(project);
      await enter.promise;
      const publisher = required(
        journal.all().find((i) => i.phase === "publishing"),
      );
      gate.stop();
      await flight.done;
      await gate.idle();
      const receipts = () =>
        h.f
          .state()
          .events.filter(
            (e) =>
              e.type === callSettled &&
              (e.payload as RepositoryReceipt).attempt_id ===
                publisher.attempt &&
              (e.payload as RepositoryReceipt).outcome === "timeout",
          );
      expect(receipts()).toHaveLength(at - 1); // detachment is not a timeout
      if (early) {
        next = h.create();
        await next.tick(project);
        expect(calls).toBe(at);
      }
      h.advance(1_000); // backoff starts at the proof, not at handoff
      release.resolve();
      await vi.waitFor(() =>
        expect(
          journal.all().find((i) => i.attempt === publisher.attempt),
        ).toMatchObject({ phase: "reserved", admission_suspended: true }),
      );
      expect(receipts()).toHaveLength(at);
      const delay = at === 1 ? 30_000 : 60_000;
      expect(receipts().at(-1)?.payload).toMatchObject({
        ordinal: at,
        retry_at: new Date(h.now() + delay).toISOString(),
      });
      next ??= h.create();
      await next.tick(project);
      expect(calls).toBe(at);
      const check = () =>
        batch ? mergeBatches(h.f.state().events)[0]?.check : h.check();
      // C-627: every timeout, including the third, stays queued and retries.
      expect(check()?.status).toBe("queued");
      expect(check()?.startup_failure).toBeUndefined();
      h.advance(delay - 1);
      await next.tick(project);
      expect(calls).toBe(at);
      h.advance(1);
      await next.tick(project);
      expect(calls).toBe(at + 1);
      expect(h.client.dispatch).toHaveBeenCalledTimes(batch ? 1 : 0);
      if (batch) expect(batch.publish).not.toHaveBeenCalled();
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      gate.stop();
      next?.stop();
      await gate.idle();
      await next?.idle();
    }
  },
);

test("V-2499: a late single-card receipt cannot charge another completion or cross a recheck", async () => {
  const h = await reworkGithubFixture(),
    gate = h.create();
  const target = { project_id: h.f.project_id, card_id: h.scenario.card.id };
  h.git.pushCheckCandidate.mockRejectedValueOnce(
    new CandidatePushNotStarted(30_000),
  );
  try {
    await gate.tick([target.project_id]);
    const check = required(h.check()),
      events = h.f.state().events;
    const receipt = required(events.find((e) => e.type === callSettled));
    const reset: Event = {
      ...receipt,
      type: "merge_check_requeued",
      actor: {
        kind: "human" as const,
        project_id: target.project_id,
        member_id: "M-1",
        project_role: "owner" as const,
        via: "cli" as const,
      },
      payload: { completion_id: check.completion_id },
    };
    const after = [...events.filter((e) => e !== receipt), reset, receipt];
    expect(repositoryCheckWait(events, check, target).timeouts).toBe(1);
    expect(repositoryCheckWait(after, check, target)).toMatchObject({
      timeouts: 0,
      retryAt: undefined,
    });
    expect(
      repositoryCheckWait(
        events,
        { ...check, completion_id: "D-999" as typeof check.completion_id },
        target,
      ).timeouts,
    ).toBe(0);
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test.each(["lint", "e2e"] as const)(
  "whole-job logs publish only the failed %s step on the timeline and first page",
  async (failedStep) => {
    const { GITHUB_WORKFLOW_STEPS } = await import("@cardigan/host");
    const line = (step: "test" | "lint" | "e2e", text: string) =>
      `2030-01-01T00:${String(GITHUB_WORKFLOW_STEPS.indexOf(step)).padStart(2, "0")}:02.1234567Z ${text}\n`;
    // Exercise both a label in the failing step and one in the previous step.
    const labelStep = failedStep === "lint" ? failedStep : "test";
    const h = await reworkGithubFixture({
      failedStep,
      log: [
        line("test", ".".repeat(132000)).trimEnd() + "\x1b[",
        "2K\n",
        line("test", "Error: recovered sample") +
          line("test", "FAIL recovered sample") +
          line("test", "Tests 99 passed") +
          line("test", "display_label=YQ==; password =") +
          line(labelStep, "  'private-continuation") +
          line(labelStep, "FAIL private-continuation'") +
          line(labelStep, "display_label=cmFpbnk=") +
          line(failedStep, "FAIL src/check.spec.ts > required check") +
          line(
            failedStep,
            "Error: required diagnostic CI_COLOR = 'private synthetic phrase'",
          ) +
          line(
            failedStep,
            "##[error] connect postgresql://demo:private-uri@db.invalid/path",
          ) +
          line(failedStep, "Tests 1 failed"),
      ],
    });
    const gate = h.create();
    try {
      const round = await gate.schedule([h.f.project_id]);
      await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
      h.complete("failure");
      h.advance();
      await gate.schedule([h.f.project_id]);
      await round.done;
      const check = required(h.check());
      const body = await readFile(
        join(
          h.f.dataDir,
          "merge-gate/logs",
          h.f.project_id,
          required(check.log_ref),
        ),
        "utf8",
      );
      const timeline = h.f
        .state()
        .timeline.find((t) => t.body.startsWith("合并检查 failed"))?.body;
      for (const text of [check.summary, timeline, body.split("===")[0]]) {
        expect(text).toContain("required check");
        expect(text).toContain("required diagnostic");
        expect(text).toContain("Tests 1 failed");
        expect(text).not.toContain("recovered sample");
        expect(text).not.toContain("Tests 99 passed");
      }
      expect(body.split(`=== ${failedStep} ===`)[1]).toContain(
        "required check",
      );
      expect(check.failure_excerpt).toContain("required check");
      expect(check.failure_excerpt).not.toContain("recovered sample");
      expect(check.timeout_only).not.toBe(true);
      for (const secret of [
        "private-uri",
        "private synthetic phrase",
        "private-continuation",
        "cmFpbnk",
        "YQ==",
      ])
        expect(body + JSON.stringify(check) + timeline).not.toContain(secret);
    } finally {
      gate.stop();
      await gate.idle();
    }
  },
);

test.each(["success", "failure"] as const)(
  "persistent local storage fault preserves verified GitHub %s and does not redispatch",
  async (conclusion) => {
    const h = await reworkGithubFixture();
    const gate = h.create();
    const original = fs.rename;
    let attempts = 0;
    const rename = vi
      .spyOn(fs, "rename")
      .mockImplementation(async (from, to) => {
        if (String(to).endsWith(".log")) {
          attempts++;
          throw Object.assign(new Error("private detail"), { code: "ENOSPC" });
        }
        return original(from, to);
      });
    try {
      const round = await gate.schedule([h.f.project_id]);
      await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
      h.complete(conclusion);
      h.advance();
      await gate.schedule([h.f.project_id]);
      await round.done;
      const check = required(h.check());
      expect(check.status).toBe(conclusion === "success" ? "passed" : "failed");
      expect(check.checks).toHaveLength(6);
      expect(check.summary).toContain("ENOSPC");
      expect(check.summary).toContain(check.external_run?.html_url);
      expect(check.summary).not.toContain("private detail");
      expect(attempts).toBe(3);
      expect(h.client.dispatch).toHaveBeenCalledOnce();
    } finally {
      rename.mockRestore();
      gate.stop();
      await gate.idle();
    }
  },
);

test("verified setup failure reaches the result, first page and timeline without unrelated annotations", async () => {
  const h = await reworkGithubFixture({
    failedStep: "Setup Node",
    log:
      "2030-01-01T00:00:02.1234567Z ##[error]wrong passed step\n" +
      "2030-01-01T00:03:02Z ##[error]Unable to install Node\n" +
      "##[group]Run Setup Node\n##[error]wrong unverified step\n",
  });
  const gate = h.create();
  try {
    const round = await gate.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check()?.status).toBe("running"));
    h.complete("failure");
    h.advance();
    await gate.schedule([h.f.project_id]);
    await round.done;
    const check = required(h.check());
    expect(check.checks.map((c) => c.status)).toEqual(Array(6).fill("not_run"));
    const body = await readFile(
      join(
        h.f.dataDir,
        "merge-gate/logs",
        h.f.project_id,
        required(check.log_ref),
      ),
      "utf8",
    );
    const timeline = h.f
      .state()
      .timeline.find((t) => t.body.startsWith("合并检查 failed"))?.body;
    for (const text of [check.summary, timeline, body.split("===")[0]]) {
      expect(text).toContain("Setup Node");
      expect(text).toContain("Unable to install Node");
      expect(text).not.toContain("wrong");
    }
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test.each([5_000, undefined])(
  "V-2510: pre-POST handoff does not inherit the discovery window (%s)",
  async (waitStartMs) => {
    const h = await reworkGithubFixture(
      waitStartMs === undefined ? {} : { waitStartMs },
    );
    const project = [h.f.project_id];
    const { GithubDispatchJournal } = await import("@cardigan/host");
    const journal = new GithubDispatchJournal(h.f.store);
    const entered = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const release = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    let calls = 0,
      gate = h.create();
    h.git.pushCheckCandidate.mockImplementation(async () => {
      const i = calls++;
      entered[i]?.resolve();
      await release[i]?.promise;
      throw new CandidatePushNotStarted(30_000);
    });
    const events = (type: string) =>
      h.f.state().events.filter((e) => e.type === type);
    try {
      for (const [i, delay] of [30_000, 60_000].entries()) {
        const flight = await gate.schedule(project);
        await required(entered[i]).promise;
        const intent = required(journal.admitted()[0]);
        gate.stop();
        await flight.done;
        await gate.idle();
        gate = h.create();
        h.advance(6_000);
        await gate.tick(project);
        expect(h.check()?.queue_wait?.reason).toBe("等待本次候选推送结束");
        expect(events(callOpened)).toHaveLength(i + 1);
        expect(events(callSettled)).toHaveLength(i);
        expect(events("merge_executor_unreachable")).toHaveLength(0);
        expect(h.client.dispatch).not.toHaveBeenCalled();
        h.advance(24_000);
        required(release[i]).resolve();
        await vi.waitFor(() => expect(journal.admitted()).toHaveLength(0));
        const at = new Date(h.now() + delay).toISOString();
        expect(events(callSettled).at(-1)?.payload).toMatchObject({
          ordinal: i + 1,
          outcome: "timeout",
          retry_at: at,
        });
        await gate.tick(project);
        expect(h.check()?.queue_wait?.reason).toContain(at);
        expect(
          await readFile(
            join(
              h.f.dataDir,
              "merge-gate/logs",
              h.f.project_id,
              `${intent.attempt}.log`,
            ),
            "utf8",
          ),
        ).toContain(at);
        h.advance(delay - 1);
        await gate.tick(project);
        expect(calls).toBe(i + 1);
        h.advance(1); // next iteration starts exactly at the displayed deadline
      }
      await Promise.all([gate.tick(project), gate.tick(project)]);
      expect(calls).toBe(3);
      expect(h.check()).toMatchObject({
        status: "queued",
        queue_wait: {
          reason: expect.stringContaining(
            `第 3 次等待锁超时，${new Date(h.now() + 60_000).toISOString()} 后重试`,
          ),
        },
      });
      expect(h.check()?.startup_failure).toBeUndefined();
      h.advance(59_999);
      await gate.tick(project);
      expect(calls).toBe(3);
      expect(events("merge_executor_unreachable")).toHaveLength(0);
      expect(events("merge_executor_recovered")).toHaveLength(0);
      expect(h.client.dispatch).not.toHaveBeenCalled();
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      for (const latch of release) latch.resolve();
      gate.stop();
      await gate.idle();
    }
  },
);

test.each(["handoff", "watchdog"] as const)(
  "V-2510: original local deadline retains the writer fence and never revives a cancelled target (%s)",
  async (mode) => {
    const h = await reworkGithubFixture({ waitStartMs: 5_000 });
    const project = [h.f.project_id],
      start = h.now();
    const { GithubDispatchJournal, GITHUB_POLL_DEFAULTS } = await import(
      "@cardigan/host"
    );
    const journal = new GithubDispatchJournal(h.f.store);
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    h.git.pushCheckCandidate.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new CandidatePushNotStarted(30_000);
    });
    let gate = h.create();
    if (mode === "watchdog")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const flight = await gate.schedule(project);
      await entered.promise;
      const writer = required(journal.admitted()[0]);
      const deadline =
        start +
        3600_000 +
        GITHUB_POLL_DEFAULTS.queueWaitMs +
        CHECKOUT_LIMITS.graceMs;
      expect(writer.publicationDeadlineAt).toBe(deadline);
      if (mode === "watchdog") {
        h.advance(deadline - start);
        await vi.advanceTimersByTimeAsync(deadline - start);
        await flight.done;
        await gate.idle();
        vi.useRealTimers();
      } else {
        gate.stop();
        await flight.done;
        await gate.idle();
        gate = h.create();
        h.advance(deadline - start - 1);
        await gate.tick(project);
        expect(h.check()?.queue_wait?.reason).toBe("等待本次候选推送结束");
        h.advance(1);
        await gate.tick(project);
      }
      expect(h.check()?.queue_wait?.reason).toBe("本地候选发布未结算，待恢复");
      gate.stop();
      await gate.idle();
      gate = h.create();
      await gate.tick(project);
      const reason = "本地候选发布未结算，待恢复";
      expect(h.check()?.queue_wait?.reason).toBe(reason);
      expect(
        h.f
          .state()
          .events.filter(
            (e) =>
              e.type === "merge_check_waiting" &&
              (e.payload as { reason: string }).reason === reason,
          ),
      ).toHaveLength(1);
      expect(journal.admitted()).toEqual([writer]);
      expect(
        h.f.state().events.filter((e) => e.type === callOpened),
      ).toHaveLength(1);
      h.f.apply((s, a, p) =>
        updateCard(
          s,
          a,
          { card_id: h.scenario.card.id, status: "cancelled" },
          p,
        ),
      );
      await gate.tick(project);
      expect(journal.admitted()).toMatchObject([
        { phase: "publishing", abandoned: "superseded" },
      ]);
      release.resolve();
      await vi.waitFor(() => expect(journal.admitted()).toHaveLength(0));
      h.advance(60_000);
      await gate.tick(project);
      expect(
        h.f
          .state()
          .events.filter((e) => e.type === callSettled)
          .map((e) => e.payload),
      ).toMatchObject([
        { attempt_id: writer.attempt, ordinal: 1, outcome: "timeout" },
      ]);
      expect(h.git.pushCheckCandidate).toHaveBeenCalledOnce();
      expect(h.client.dispatch).not.toHaveBeenCalled();
      expect(
        h.f.state().events.some((e) => e.type === "merge_executor_unreachable"),
      ).toBe(false);
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      release.resolve();
      gate.stop();
      await gate.idle();
    }
  },
);

test("V-2510: an actual API outage before publication keeps its project backoff", async () => {
  const h = await reworkGithubFixture({ waitStartMs: 5_000 });
  const { GithubExecutorError } = await import("@cardigan/host");
  h.client.token.mockRejectedValueOnce(new GithubExecutorError("api"));
  const gate = h.create(),
    project = [h.f.project_id];
  try {
    await gate.tick(project);
    expect(
      h.f.state().events.filter((e) => e.type === "merge_executor_unreachable"),
    ).toHaveLength(1);
    expect(h.git.pushCheckCandidate).not.toHaveBeenCalled();
    h.advance(6_000);
    await gate.tick(project);
    expect(h.client.token).toHaveBeenCalledOnce();
    expect(h.client.dispatch).not.toHaveBeenCalled();
    expect(
      h.f
        .state()
        .events.some(
          (e) =>
            e.type === callSettled &&
            (e.payload as RepositoryReceipt).outcome === "timeout",
        ),
    ).toBe(false);
  } finally {
    gate.stop();
    await gate.idle();
  }
});

const interruptedAttempts = (h: { f: M4Fixture }) =>
  h.f
    .state()
    .events.filter(
      (e) =>
        e.type === "merge_check_finished" &&
        (e.payload as { status?: string }).status === "interrupted",
    );

test("C-647: without the queue a restart re-attaches the running check when only the rebuilt candidate commit differs", async () => {
  const h = await parallelGithub(1);
  const first = h.create();
  await first.schedule([h.f.project_id]);
  await h.running(0);
  const before = h.check(0);
  first.stop();
  await first.idle();
  // commit-tree stamps a new commit time: same baseline and tree, new SHA.
  h.git.prepare.mockResolvedValue({
    status: "candidate",
    candidate_sha: "e".repeat(40),
    tree_sha: before.tree_sha,
    previous_sha: required(before.base_sha),
  });
  // The deployment that restarted the controller also changed the limit.
  h.c.setConfig({
    ...h.c.options.configuration.forProject(),
    executor: { ...h.config, maxConcurrent: 16 },
  } as ProjectMergeGate);
  const next = h.create();
  try {
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(h.client.run.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    expect(h.check(0)).toMatchObject({
      attempt_id: before.attempt_id,
      status: "running",
    });
    h.finish(0);
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() => expect(h.check(0).status).toBe("passed"));
    await next.idle();
    expect(h.check(0)).toMatchObject({
      attempt_id: before.attempt_id,
      external_run: before.external_run,
      candidate_sha: before.candidate_sha,
      tree_sha: before.tree_sha,
      base_sha: before.base_sha,
    });
    expect(h.client.dispatch).toHaveBeenCalledTimes(1);
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(interruptedAttempts(h)).toEqual([]);
    // The pass is for this tree on this baseline: the rebuilt candidate publishes.
    h.f.decide(
      required(mergeConfirmation(h.f, required(h.cards[0]).scenario.card.id)),
      "merge",
    );
    await (await next.schedule([h.f.project_id])).done;
    await next.idle();
    expect(h.git.publish).toHaveBeenCalledTimes(1);
    expect(h.git.publish.mock.calls[0]?.[2]).toMatchObject({
      candidate_sha: "e".repeat(40),
      tree_sha: before.tree_sha,
    });
    expect(h.client.dispatch).toHaveBeenCalledTimes(1);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test.each([
  ["job_conclusion_authoritative", { jobConclusionAuthoritative: true }],
  ["step settle", { stepSettleWaitMs: 90_000, stepSettleIntervalMs: 5_000 }],
  [
    "poll interval and budget",
    { pollIntervalMs: 7_000, restBudgetPerHour: 900 },
  ],
] as const)(
  "C-876: a restart that also changes the %s setting re-attaches the running GitHub check instead of failing it as security",
  async (_name, change) => {
    const h = await parallelGithub(1);
    const first = h.create();
    await first.schedule([h.f.project_id]);
    await h.running(0);
    const before = h.check(0);
    first.stop();
    await first.idle();
    h.c.setConfig({
      ...h.c.options.configuration.forProject(),
      executor: { ...h.config, maxConcurrent: 2, ...change },
    } as ProjectMergeGate);
    const next = h.create();
    try {
      await next.schedule([h.f.project_id]);
      await vi.waitFor(() =>
        expect(h.client.run.mock.calls.length).toBeGreaterThanOrEqual(2),
      );
      expect(h.check(0)).toMatchObject({
        attempt_id: before.attempt_id,
        status: "running",
      });
      h.finish(0);
      await next.schedule([h.f.project_id]);
      await vi.waitFor(() => expect(h.check(0).status).toBe("passed"));
      expect(h.check(0)).toMatchObject({
        attempt_id: before.attempt_id,
        external_run: before.external_run,
      });
      expect(h.client.dispatch).toHaveBeenCalledTimes(1);
      expect(h.client.cancel).not.toHaveBeenCalled();
      expect(interruptedAttempts(h)).toEqual([]);
      expect(
        h.f.state().events.some((e) => e.type === "merge_executor_unreachable"),
      ).toBe(false);
      expect(h.c.errors).not.toHaveBeenCalled();
    } finally {
      next.stop();
      await next.idle();
    }
  },
);
test("C-647: without the queue a restart with a changed tree still interrupts and checks again", async () => {
  const h = await parallelGithub(1);
  const first = h.create();
  await first.schedule([h.f.project_id]);
  await h.running(0);
  const before = h.check(0);
  first.stop();
  await first.idle();
  h.git.prepare.mockResolvedValue({
    status: "candidate",
    candidate_sha: "e".repeat(40),
    tree_sha: "f".repeat(40),
    previous_sha: required(before.base_sha),
  });
  const next = h.create();
  try {
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(h.check(0).attempt_id).not.toBe(before.attempt_id),
    );
    expect(interruptedAttempts(h)).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ attempt_id: before.attempt_id }),
      }),
    ]);
    expect(h.check(0)).toMatchObject({ tree_sha: "f".repeat(40) });
    // C-876: the interruption names the restart, not a bare interruption.
    const { MERGE_CHECK_RESTART_INTERRUPTED } = await import(
      "./merge-checks.js"
    );
    expect(interruptedAttempts(h)[0]?.payload).toMatchObject({
      summary: MERGE_CHECK_RESTART_INTERRUPTED,
    });
  } finally {
    next.stop();
    await next.idle();
  }
});

test("C-876: a restart whose executor credentials changed ends the running check as a restart interruption, not security, and checks again", async () => {
  const h = await parallelGithub(1);
  const { GITHUB_RESUME_UNPROVEN } = await import("@cardigan/host");
  const first = h.create();
  await first.schedule([h.f.project_id]);
  await h.running(0);
  const before = h.check(0);
  first.stop();
  await first.idle();
  h.c.setConfig({
    ...h.c.options.configuration.forProject(),
    executor: { ...h.config, maxConcurrent: 2, privateKeyFile: "/other.pem" },
  } as ProjectMergeGate);
  const next = h.create();
  try {
    await next.schedule([h.f.project_id]);
    await vi.waitFor(() =>
      expect(interruptedAttempts(h).map((e) => e.payload)).toEqual([
        expect.objectContaining({ attempt_id: before.attempt_id }),
      ]),
    );
    const summary = (
      required(interruptedAttempts(h)[0]).payload as { summary: string }
    ).summary;
    expect(summary).toContain(GITHUB_RESUME_UNPROVEN);
    expect(summary).not.toContain("security");
    expect(
      h.f.state().events.some((e) => e.type === "merge_executor_unreachable"),
    ).toBe(false);
    // The earlier run is never reused: maintenance cancels it and a new
    // attempt is queued behind its reservation.
    await (await next.schedule([h.f.project_id])).done;
    await vi.waitFor(() =>
      expect(h.client.cancel.mock.calls.map((c) => c[0])).toContain(
        before.external_run?.run_id,
      ),
    );
    expect(h.check(0).attempt_id).not.toBe(before.attempt_id);
    expect(h.check(0).status).toBe("queued");
    expect(h.client.dispatch).toHaveBeenCalledTimes(1);
  } finally {
    next.stop();
    await next.idle();
  }
});

test("C-647: after a restart a lower-priority card that leaves the same-card mutex first does not take the slot of a higher one still waiting (11-23 18:04)", async () => {
  const h = await parallelGithub(2);
  const [high, low] = h.cards.map((c) => c.scenario.card.id) as [
    CardId,
    CardId,
  ];
  setPriority(h.f, 4, high);
  setPriority(h.f, 3, low);
  const first = h.create();
  await h.startPair(first);
  const before = [h.check(0), h.check(1)];
  first.stop();
  await first.idle();
  // The merge that triggered the deployment moved main: both checks restart.
  h.c.advance(true);
  const next = h.create();
  const project = [h.f.project_id];
  const dispatchedCards = () =>
    h.client.dispatch.mock.calls.slice(2).map(([, inputs]) => inputs.card);
  const oldRun = (i: number) =>
    required(h.runs.get(required(before[i]?.external_run).run_id));
  try {
    await vi.waitFor(async () => {
      await next.schedule(project);
      for (const i of [0, 1]) {
        expect(h.check(i).attempt_id).not.toBe(before[i]?.attempt_id);
        expect(h.check(i).queue_wait?.reason).toBe("等待同卡检查释放互斥");
      }
    });
    // The low-priority card's old run settles first, as C-620's did.
    oldRun(1).conclusion = "cancelled";
    h.advance();
    await vi.waitFor(async () => {
      h.advance(5000);
      await next.schedule(project);
      expect(h.check(1).queue_wait?.reason).toBe(
        "等待更高优先级的检查先取得名额",
      );
    });
    expect(dispatchedCards()).toEqual([]);
    expect(h.check(0).queue_wait?.reason).toBe("等待同卡检查释放互斥");
    // Once the high-priority card is free both fit in the two slots.
    oldRun(0).conclusion = "cancelled";
    await vi.waitFor(async () => {
      h.advance(5000);
      await next.schedule(project);
      expect(dispatchedCards().toSorted()).toEqual([high, low].toSorted());
    });
    await h.running(0, 1);
    h.finish(0);
    h.finish(1);
    await vi.waitFor(async () => {
      h.advance(5000);
      await next.schedule(project);
      expect([h.check(0).status, h.check(1).status]).toEqual([
        "passed",
        "passed",
      ]);
    });
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    next.stop();
    await next.idle();
  }
});

test("C-647: an author precheck does not take the slot of a merge check still waiting for its same-card mutex", async () => {
  const h = await parallelGithub(1);
  const first = h.create();
  await first.schedule([h.f.project_id]);
  await h.running(0);
  const before = h.check(0);
  first.stop();
  await first.idle();
  h.c.setConfig({
    ...h.c.options.configuration.forProject(),
    executor: { ...h.config, maxConcurrent: 2 },
  } as ProjectMergeGate);
  h.c.advance(true);
  const next = h.create();
  const project = [h.f.project_id];
  try {
    await vi.waitFor(async () => {
      await next.schedule(project);
      expect(h.check(0).queue_wait?.reason).toBe("等待同卡检查释放互斥");
    });
    await queueGithubAuthor(h);
    for (let i = 0; i < 3; i++) {
      h.advance(5000);
      await next.schedule(project);
    }
    // One slot is the old run being cancelled, the other is kept for its card.
    expect(h.client.dispatch).toHaveBeenCalledTimes(1);
    required(h.runs.get(required(before.external_run).run_id)).conclusion =
      "cancelled";
    await vi.waitFor(async () => {
      h.advance(5000);
      await next.schedule(project);
      expect(
        h.client.dispatch.mock.calls.slice(1).map(([, i]) => i.kind),
      ).toEqual(["merge_check", "precheck"]);
    });
  } finally {
    next.stop();
    await next.idle();
  }
});

/** C-777: the kinds of every GitHub dispatch so far. */
const dispatchKinds = (h: Awaited<ReturnType<typeof parallelGithub>>) =>
  h.client.dispatch.mock.calls.map(([, inputs]) => inputs.kind);

test("C-777 (C-557 replay): a host-verified noop merge task no longer stops author prechecks on its executor", async () => {
  const h = await parallelGithub(1);
  // C-557: a no-change completion whose deliveries are all in the baseline.
  h.git.prepare.mockResolvedValue({
    status: "noop",
    branch_sha: "a".repeat(40),
  });
  await queueGithubAuthor(h);
  const gate = h.create();
  const project = [h.f.project_id];
  const queuedAt = h.now();
  try {
    await vi.waitFor(async () => {
      h.advance(5000);
      await gate.schedule(project);
      expect(dispatchKinds(h)).toEqual(["precheck"]);
    });
    // Started within a minute of queueing, not after hours.
    expect(h.now() - queuedAt).toBeLessThan(60_000);
    const card = required(h.cards[0]);
    expect(
      hasVerifiedMergeNoop(
        h.f.state().events,
        card.scenario.card.id,
        card.completion.id,
      ),
    ).toBe(true);
    expect(
      latestMergeCheck(
        h.f.state().events,
        card.scenario.card.id,
        card.completion.id,
      ),
    ).toBeUndefined();
    await vi.waitFor(() =>
      expect(prechecks(h.f.state().events).at(-1)?.status).toBe("running"),
    );
    expect(
      h.f.state().events.some((e) => e.type === "precheck_slot_waiting"),
    ).toBe(false);
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-777: a merge task whose candidate preparation failed holds no author precheck slot", async () => {
  const h = await parallelGithub(1);
  h.git.prepare.mockRejectedValue(new Error("synthetic preparation failure"));
  await queueGithubAuthor(h);
  const gate = h.create();
  const project = [h.f.project_id];
  const card = required(h.cards[0]);
  try {
    await vi.waitFor(async () => {
      h.advance(5000);
      await gate.schedule(project);
      expect(
        h.f
          .state()
          .events.some(
            (e) =>
              e.type === "merge_failed" && e.card_id === card.scenario.card.id,
          ),
      ).toBe(true);
      expect(dispatchKinds(h)).toEqual(["precheck"]);
    });
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-777: merge work waiting for a slot still ranks ahead; a long wait names the occupant for PM Ops", async () => {
  const h = await parallelGithub(3);
  await queueGithubAuthor(h);
  const gate = h.create();
  const project = [h.f.project_id];
  try {
    await h.startPair(gate);
    // Two merge checks run, a third waits: no precheck takes its slot.
    for (let i = 0; i < 3; i++) {
      h.advance(5000);
      await gate.schedule(project);
    }
    expect(dispatchKinds(h)).toEqual(["merge_check", "merge_check"]);
    const waits = () =>
      h.f.state().events.filter((e) => e.type === "precheck_slot_waiting");
    expect(waits()).toEqual([]);
    // Past the threshold the wait is recorded once, with the occupant.
    h.advance(11 * 60_000);
    await gate.schedule(project);
    await gate.schedule(project);
    const [first, second] = [0, 1].map(
      (i) => required(h.cards[i]).scenario.card.id,
    );
    expect(waits()).toHaveLength(1);
    expect(waits()[0]?.payload).toMatchObject({
      occupant: {
        kind: "merge_check",
        project_id: h.f.project_id,
        card_id: first,
      },
      reason: expect.stringMatching(
        new RegExp(`${first} 的合并检查、.*${second} 的合并检查`, "u"),
      ),
    });
    const pm = resumeAttention(h.f.state());
    const author = required(prechecks(h.f.state().events).at(-1));
    expect(pm.get(author.work_item_id)).toMatchObject({
      reason: "precheck_slot_waiting",
      body: expect.stringContaining(`${first} 的合并检查`),
    });
    // Once the slots free up, the precheck starts and the PM entry settles.
    h.finish(0);
    h.finish(1);
    await vi.waitFor(async () => {
      h.advance(5000);
      await gate.schedule(project);
      expect(dispatchKinds(h)).toContain("precheck");
      expect(prechecks(h.f.state().events).at(-1)?.status).toBe("running");
    });
    expect(resumeAttention(h.f.state()).has(author.work_item_id)).toBe(false);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

async function queuedBatches(count: number, maxBatchSize: number) {
  const { h, gate, publish } = await confirmedGithubBatch(count);
  const settings = h.c.options.configuration.forProject();
  if (settings.status !== "enabled" || !settings.queue)
    throw new Error("Missing queue");
  h.c.setConfig({ ...settings, queue: { ...settings.queue, maxBatchSize } });
  // Batches build on the current main; publishing one moves it.
  let main = "a".repeat(40);
  h.git.baseline.mockImplementation(async () => main);
  let formed = 0;
  Object.assign(h.git, {
    prepareBatch: async (
      _project: CentralProject,
      plans: readonly MergePlan[],
    ) => {
      formed++;
      return {
        base_sha: main,
        conflicts: [],
        noops: [],
        members: plans.map((plan, i) => ({
          card_id: plan.card_id,
          completion_id: plan.completion_id,
          merge_sha: `${formed}${i}`.repeat(20),
          tree_sha: `${formed}${i + 5}`.repeat(20),
        })),
      };
    },
  });
  publish.mockImplementation(async (_project, batch: MergeBatch) => {
    main = batch.final_sha;
    return { status: "published" as const };
  });
  const cardDispatches = () =>
    h.client.dispatch.mock.calls.filter(([, i]) => i.merge_tier === "card")
      .length;
  const batches = () => mergeBatches(h.f.state().events);
  const batchRun = (batch: MergeBatch | undefined) =>
    required(h.runs.get(required(batch?.check?.external_run).run_id));
  return { h, gate, publish, cardDispatches, batches, batchRun };
}

test("C-647: in queue mode main moving under waiting cards never reruns their passed card checks", async () => {
  const { h, gate, publish, cardDispatches, batches, batchRun } =
    await queuedBatches(3, 2);
  const project = [h.f.project_id];
  const cardChecks = () => [0, 1, 2].map((i) => h.check(i).attempt_id);
  const passed = cardChecks();
  expect(cardDispatches()).toBe(3);
  try {
    await vi.waitFor(async () => {
      await gate.schedule(project);
      expect(batches()[0]?.check?.status).toBe("running");
    });
    expect(batches()[0]?.members).toHaveLength(2);
    batchRun(batches()[0]).conclusion = "success";
    // Main moves twice: the first batch publishes, then the remaining card
    // forms its own batch on the new main without a new card check.
    await vi.waitFor(async () => {
      h.advance();
      await gate.schedule(project);
      expect(batches()[1]?.check?.status).toBe("running");
    });
    expect(batches()[1]?.base_sha).toBe(batches()[0]?.final_sha);
    batchRun(batches()[1]).conclusion = "success";
    await vi.waitFor(async () => {
      h.advance();
      await gate.schedule(project);
      expect(batches().map((b) => b.status)).toEqual([
        "published",
        "published",
      ]);
    });
    await gate.idle();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(cardDispatches()).toBe(3);
    expect(cardChecks()).toEqual(passed);
    expect(interruptedAttempts(h)).toEqual([]);
    expect(h.client.cancel).not.toHaveBeenCalled();
    expect(
      h.f.state().events.filter((e) => e.type === "card_merged"),
    ).toHaveLength(3);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-647: a failing batch is split by the existing rules and leaves the card outside it untouched", async () => {
  const { h, gate, cardDispatches, batches, batchRun } = await queuedBatches(
    3,
    2,
  );
  const project = [h.f.project_id];
  const outside = required(h.cards[2]).scenario.card.id;
  const outsideCheck = h.check(2);
  try {
    await vi.waitFor(async () => {
      await gate.schedule(project);
      expect(batches()[0]?.check?.status).toBe("running");
    });
    const batch = required(batches()[0]);
    expect(batch.members.map((m) => m.card_id)).not.toContain(outside);
    h.complete("failure");
    batchRun(batch).conclusion = "failure";
    await vi.waitFor(async () => {
      h.advance();
      await gate.schedule(project);
      const probe = batches().find((b) => b.parent_batch_id === batch.id);
      expect(probe?.members.map((m) => m.card_id)).toEqual([
        batch.members[0]?.card_id,
      ]);
    });
    expect(batches().find((b) => b.id === batch.id)?.status).toBe("bisecting");
    // The card outside the batch keeps its passed card check and its place.
    expect(h.check(2)).toEqual(outsideCheck);
    expect(cardDispatches()).toBe(3);
    expect(
      batches().some((b) => b.members.some((m) => m.card_id === outside)),
    ).toBe(false);
    expect(
      h.f
        .state()
        .events.filter(
          (e) =>
            e.card_id === outside &&
            [
              "merge_batch_member_deferred",
              "merge_failed",
              "merge_conflicted",
            ].includes(e.type),
        ),
    ).toEqual([]);
    expect(h.f.state().cards.find((c) => c.id === outside)?.status).toBe(
      "awaiting_merge",
    );
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-647: merge_solo in queue mode isolates the card without cutting off the cards behind it or voiding its own check", async () => {
  const { h, gate, publish, cardDispatches, batches, batchRun } =
    await queuedBatches(3, 4);
  const [a, solo, b] = h.cards.map((c) => c.scenario.card.id) as [
    CardId,
    CardId,
    CardId,
  ];
  setPriority(h.f, 4, a);
  setPriority(h.f, 3, solo);
  setPriority(h.f, 2, b);
  h.f.store.uow.run((tx) => {
    const card = required(tx.cards.get(h.f.project_id, solo));
    tx.cards.put(h.f.project_id, { ...card, merge_solo: true });
  });
  const project = [h.f.project_id];
  const soloCheck = h.check(1);
  try {
    await vi.waitFor(async () => {
      await gate.schedule(project);
      expect(batches()[0]?.check?.status).toBe("running");
    });
    // The solo card cannot join this batch; the card behind it still can.
    expect(batches()[0]?.members.map((m) => m.card_id)).toEqual([a, b]);
    batchRun(batches()[0]).conclusion = "success";
    await vi.waitFor(async () => {
      h.advance();
      await gate.schedule(project);
      expect(batches()[1]?.check?.status).toBe("running");
    });
    expect(batches()[1]).toMatchObject({
      solo: true,
      members: [expect.objectContaining({ card_id: solo })],
      base_sha: batches()[0]?.final_sha,
    });
    batchRun(batches()[1]).conclusion = "success";
    await vi.waitFor(async () => {
      h.advance();
      await gate.schedule(project);
      expect(batches()[1]?.status).toBe("published");
    });
    await gate.idle();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(h.check(1)).toEqual(soloCheck);
    expect(cardDispatches()).toBe(3);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

async function mutexWaitingQueue(count: number) {
  const h = await parallelGithub(count);
  const cards = h.cards.map((c) => c.scenario.card.id);
  setPriority(h.f, 4, required(cards[0]));
  for (const card of cards.slice(1)) setPriority(h.f, 2, card);
  const first = h.create();
  await h.startPair(first);
  const before = [h.check(0), h.check(1)];
  first.stop();
  await first.idle();
  h.c.advance(true);
  const gate = h.create();
  const project = [h.f.project_id];
  await vi.waitFor(async () => {
    await gate.schedule(project);
    expect(h.check(0).attempt_id).not.toBe(before[0]?.attempt_id);
    expect(h.check(0).queue_wait?.reason).toBe("等待同卡检查释放互斥");
  });
  // The lower card's old run settles: every other card now ranks behind the
  // first one, which still waits for its own mutex.
  required(h.runs.get(required(before[1]?.external_run).run_id)).conclusion =
    "cancelled";
  h.advance();
  await vi.waitFor(async () => {
    h.advance(5000);
    await gate.schedule(project);
    for (let i = 1; i < count; i++)
      expect(h.check(i).queue_wait?.reason).toBe(
        "等待更高优先级的检查先取得名额",
      );
  });
  await gate.idle();
  return { h, gate };
}

/** Scans, state loads and per-card check reads of one author-check reservation. */
async function reservationLoads(count: number) {
  const { h, gate } = await mutexWaitingQueue(count);
  const internals = MergeChecks.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const spies = {
    scans: vi.spyOn(internals, "scanProject"),
    states: vi.spyOn(internals, "state"),
    cardChecks: vi.spyOn(internals, "cardCheck"),
    capacity: vi.spyOn(internals, "capacity"),
  };
  try {
    const reserved = await (
      gate as unknown as {
        reservePrecheck(settings: unknown): Promise<unknown>;
      }
    ).reservePrecheck(h.c.options.configuration.forProject());
    return {
      reserved,
      waits: h.cards.map((_, i) => h.check(i).queue_wait?.reason),
      ...Object.fromEntries(
        Object.entries(spies).map(([name, spy]) => [
          name,
          spy.mock.calls.length,
        ]),
      ),
    } as {
      reserved: unknown;
      waits: (string | undefined)[];
    } & Record<keyof typeof spies, number>;
  } finally {
    for (const spy of Object.values(spies)) spy.mockRestore();
    gate.stop();
    await gate.idle();
  }
}

test("C-651: one author-check reservation scans the queue once, so its loads grow linearly with the cards waiting", async () => {
  const [small, large] = [await reservationLoads(3), await reservationLoads(6)];
  for (const [loads, count] of [
    [small, 3],
    [large, 6],
  ] as const) {
    // The waiting merge work keeps the slot; nothing about the decision moved.
    expect(loads.reserved).toBeUndefined();
    expect(loads.waits).toEqual([
      "等待同卡检查释放互斥",
      ...Array(count - 1).fill("等待更高优先级的检查先取得名额"),
    ]);
    // Every card's capacity is asked once, all from the same single scan.
    expect(loads.capacity).toBe(count);
    expect(loads.scans).toBe(1);
  }
  // Before C-651 each capacity() rebuilt the queue: 3 → 6 cards took 3 → 6
  // scans, 6 → 12 state loads and 9 → 27 per-card check reads.
  expect(large.states).toBe(small.states);
  expect(large.cardChecks).toBe(2 * small.cardChecks);
});

/** C-781: the host-recorded passed precheck of a card's only producer. */
function seedPassedPrecheck(
  f: M4Fixture,
  card: { id: string },
  completion: { work_item_id: string },
  names: readonly string[],
  attempt = `pre-${card.id}`,
  head = "a".repeat(40),
  overrides: Record<string, unknown> = {},
) {
  f.store.uow.run((tx) => {
    const current = required(tx.cards.get(f.project_id, card.id as never));
    tx.cards.put(f.project_id, { ...current, flow_version: 5 });
    tx.events.append(f.project_id, {
      id: tx.ids.nextEventId(),
      seq: tx.ids.nextEventSequence(f.project_id, card.id as never),
      card_id: card.id as never,
      type: "precheck_finished",
      actor: { kind: "system", project_id: f.project_id },
      created_at: f.clock.now(),
      payload: {
        attempt_id: attempt,
        assignment_id: "A-1",
        work_item_id: completion.work_item_id,
        card_id: card.id,
        head_sha: head,
        status: "passed",
        branch: "agent/fixture",
        machine_id: "local",
        candidate_sha: "7".repeat(40),
        tree_sha: "8".repeat(40),
        base_sha: "9".repeat(40),
        checks: names.map((name) => ({
          name,
          status: "passed",
          exit_code: 0,
        })),
        // C-798: what the fixtures configure for every step (`run: "true"`).
        check_fingerprints: names.map((name) => ({
          name,
          fingerprint: checkStepFingerprint({ name, run: "true" }),
        })),
        summary: "检查全部通过",
        log_ref: `${attempt}.log`,
        ...overrides,
      },
    });
  });
  return attempt;
}

test.each([
  [true, "reuses"],
  [false, "is configured off and runs"],
])(
  "C-781: an SSH queue card check with a passed same-head precheck %s",
  async (reuse) => {
    const { f, scenario, completion, check } = await fixture();
    const c = controller(f);
    c.setConfig({
      status: "enabled",
      checks: [
        { name: "test", run: "true" },
        { name: "e2e", run: "true", tiers: ["batch"] },
      ],
      env: { SECRET: "fixture-secret" },
      totalTimeoutMs: 1000,
      queue: {
        maxBatchSize: 4,
        conflictThreshold: 2,
        windowTimeoutMs: 86_400_000,
        ...(reuse ? {} : { reusePrecheck: false as const }),
      },
    });
    // Unconfirmed cards never form a batch; the batch writer stays idle.
    Object.assign(c.git, {
      prepareBatch: vi.fn(),
      pinBatch: vi.fn(),
      publishBatch: vi.fn(),
    });
    const precheck = seedPassedPrecheck(f, scenario.card, completion, [
      "test",
      "e2e",
    ]);
    await c.gate.tick([f.project_id]);
    await c.gate.idle();
    expect(check()).toMatchObject({ level: "card", status: "passed" });
    expect(c.errors).not.toHaveBeenCalled();
    if (!reuse) {
      expect(c.run).toHaveBeenCalledTimes(1);
      expect(check()?.reused_precheck).toBeUndefined();
      return;
    }
    expect(c.run).not.toHaveBeenCalled();
    expect(c.git.changedPaths).not.toHaveBeenCalled();
    const reused = required(check());
    expect(reused).toMatchObject({
      reused_precheck: { attempt_id: precheck, head_sha: "a".repeat(40) },
      tree_sha: "8".repeat(40),
    });
    // The pointer log is readable under the reused attempt.
    const log = await readFile(
      `${f.dataDir}/merge-gate/logs/${f.project_id}/${reused.attempt_id}.log`,
      "utf8",
    );
    expect(log).toContain(`attempt_id=${precheck}`);
    // Later ticks neither rerun nor re-record it.
    await c.gate.tick([f.project_id]);
    expect(c.run).not.toHaveBeenCalled();
    expect(
      f
        .state()
        .events.filter(
          (e) =>
            e.type === "merge_check_finished" && e.card_id === scenario.card.id,
        ),
    ).toHaveLength(1);
  },
);

test("C-781: an SSH queue card whose precheck is on another head or lacks a card-tier check runs its card check", async () => {
  for (const [head, names] of [
    ["f".repeat(40), ["test"]],
    ["a".repeat(40), ["build"]],
  ] as const) {
    const { f, scenario, completion, check } = await fixture();
    const c = controller(f);
    c.setConfig({
      status: "enabled",
      checks: [{ name: "test", run: "true" }],
      env: { SECRET: "fixture-secret" },
      totalTimeoutMs: 1000,
      queue: {
        maxBatchSize: 4,
        conflictThreshold: 2,
        windowTimeoutMs: 86_400_000,
      },
    });
    Object.assign(c.git, {
      prepareBatch: vi.fn(),
      pinBatch: vi.fn(),
      publishBatch: vi.fn(),
    });
    seedPassedPrecheck(f, scenario.card, completion, names, "pre-x", head);
    await c.gate.tick([f.project_id]);
    await c.gate.idle();
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(check()).toMatchObject({ level: "card", status: "passed" });
    expect(check()?.reused_precheck).toBeUndefined();
  }
});

test("C-781/C-328: GitHub queue cards reuse their prechecks without any card-tier dispatch; the batch run still runs and binds by exact name", async () => {
  const { GITHUB_CHECK_NAMES, githubCheckRunName } = await import(
    "@cardigan/host"
  );
  const h = await parallelGithub(2);
  const initial = h.c.options.configuration.forProject();
  if (initial.status !== "enabled") throw new Error("Missing config");
  h.c.setConfig({
    ...initial,
    queue: {
      maxBatchSize: 4,
      conflictThreshold: 2,
      windowTimeoutMs: 86_400_000,
    },
    executor: { ...h.config, maxConcurrent: 3, scopedChecks: true },
  });
  const publish = vi.fn(async () => ({ status: "published" as const }));
  Object.assign(h.git, {
    prepareBatch: async (
      _project: CentralProject,
      plans: readonly MergePlan[],
    ) => ({
      base_sha: "a".repeat(40),
      conflicts: [],
      noops: [],
      members: plans.map((plan, i) => ({
        card_id: plan.card_id,
        completion_id: plan.completion_id,
        merge_sha: String(i + 1).repeat(40),
        tree_sha: String(i + 4).repeat(40),
      })),
    }),
    pinBatch: async () => {},
    publishBatch: publish,
  });
  const prechecks = h.cards.map((item) =>
    seedPassedPrecheck(
      h.f,
      item.scenario.card,
      item.completion,
      GITHUB_CHECK_NAMES,
    ),
  );
  const gate = h.create();
  try {
    await gate.schedule([h.f.project_id]);
    await gate.idle();
    for (const [i, attempt] of prechecks.entries())
      expect(h.check(i)).toMatchObject({
        level: "card",
        status: "passed",
        reused_precheck: { attempt_id: attempt },
      });
    // No card-tier run was dispatched, and no run is bound to the reuse.
    expect(h.client.dispatch).not.toHaveBeenCalled();
    for (const i of [0, 1]) {
      expect(h.check(i).external_run).toBeUndefined();
      expect(h.check(i).executor).toBeUndefined();
    }
    for (const item of h.cards)
      h.f.decide(
        required(mergeConfirmation(h.f, item.scenario.card.id)),
        "merge",
      );
    await vi.waitFor(async () => {
      await gate.schedule([h.f.project_id]);
      expect(mergeBatches(h.f.state().events)[0]?.check?.status).toBe(
        "running",
      );
    });
    const batch = required(mergeBatches(h.f.state().events)[0]);
    expect(batch.members).toHaveLength(2);
    expect(h.client.dispatch).toHaveBeenCalledTimes(1);
    const run = required(
      h.runs.get(required(batch.check?.external_run).run_id),
    );
    expect(run.inputs).toMatchObject({
      kind: "merge_check",
      merge_tier: "batch",
      scope: "full",
    });
    // The bound run is the batch's own, found by its exact run name.
    expect(githubCheckRunName(run.inputs)).toBe(
      `cardigan/${run.inputs.card}/${run.inputs.delivery}/${batch.check?.attempt_id}/merge_check/${batch.final_sha}/${batch.final_tree_sha}`,
    );
    run.conclusion = "success";
    await vi.waitFor(async () => {
      h.advance();
      await gate.schedule([h.f.project_id]);
      expect(
        h.f.state().events.filter((e) => e.type === "card_merged"),
      ).toHaveLength(2);
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(h.client.dispatch).toHaveBeenCalledTimes(1);
    expect(h.c.errors).not.toHaveBeenCalled();
  } finally {
    gate.stop();
    await gate.idle();
  }
});

test("C-781: a batch failure after reused card checks is still caught by the batch and split by the existing rules", async () => {
  const { GITHUB_CHECK_NAMES } = await import("@cardigan/host");
  const h = await parallelGithub(2);
  const initial = h.c.options.configuration.forProject();
  if (initial.status !== "enabled") throw new Error("Missing config");
  h.c.setConfig({
    ...initial,
    queue: {
      maxBatchSize: 4,
      conflictThreshold: 2,
      windowTimeoutMs: 86_400_000,
    },
    executor: { ...h.config, maxConcurrent: 3, scopedChecks: true },
  });
  const publish = vi.fn(async () => ({ status: "published" as const }));
  Object.assign(h.git, {
    prepareBatch: async (
      _project: CentralProject,
      plans: readonly MergePlan[],
    ) => ({
      base_sha: "a".repeat(40),
      conflicts: [],
      noops: [],
      members: plans.map((plan, i) => ({
        card_id: plan.card_id,
        completion_id: plan.completion_id,
        merge_sha: String(i + 1).repeat(40),
        tree_sha: String(i + 4).repeat(40),
      })),
    }),
    pinBatch: async () => {},
    publishBatch: publish,
  });
  for (const item of h.cards)
    seedPassedPrecheck(
      h.f,
      item.scenario.card,
      item.completion,
      GITHUB_CHECK_NAMES,
    );
  const gate = h.create();
  const project = [h.f.project_id];
  const batches = () => mergeBatches(h.f.state().events);
  try {
    await gate.schedule(project);
    await gate.idle();
    for (const i of [0, 1]) expect(h.check(i).reused_precheck).toBeDefined();
    for (const item of h.cards)
      h.f.decide(
        required(mergeConfirmation(h.f, item.scenario.card.id)),
        "merge",
      );
    await vi.waitFor(async () => {
      await gate.schedule(project);
      expect(batches()[0]?.check?.status).toBe("running");
    });
    const batch = required(batches()[0]);
    h.complete("failure");
    required(
      h.runs.get(required(batch.check?.external_run).run_id),
    ).conclusion = "failure";
    await vi.waitFor(async () => {
      h.advance();
      await gate.schedule(project);
      expect(
        batches().find((b) => b.parent_batch_id === batch.id)?.members,
      ).toHaveLength(1);
    });
    expect(batches().find((b) => b.id === batch.id)?.check?.status).toBe(
      "failed",
    );
    expect(publish).not.toHaveBeenCalled();
    expect(
      h.f.state().events.filter((e) => e.type === "card_merged"),
    ).toHaveLength(0);
  } finally {
    gate.stop();
    await gate.idle();
  }
}, 30_000);

test.each([
  {
    paths: ["packages/store/src/index.ts"],
    scope: "affected",
    affected: "apps/server packages/store",
    skip: "",
  },
  { paths: ["docs/guide.md"], scope: "docs_only", affected: "", skip: "test" },
] as const)(
  "C-781: with scope: affected and skip_docs_only configured, a GitHub card-tier check runs only $scope; the batch stays full",
  async ({ paths, scope, affected, skip }) => {
    const { GITHUB_CHECK_NAMES } = await import("@cardigan/host");
    const h = await parallelGithub(1);
    const initial = h.c.options.configuration.forProject();
    if (initial.status !== "enabled") throw new Error("Missing config");
    // The production checks with the C-781 host configuration applied.
    h.c.setConfig({
      ...initial,
      checks: GITHUB_CHECK_NAMES.map((name) => ({
        name,
        run: "true",
        ...(name === "test"
          ? { scope: "affected" as const, skipDocsOnly: true }
          : name === "e2e"
            ? { skipDocsOnly: true }
            : {}),
      })),
      queue: {
        maxBatchSize: 4,
        conflictThreshold: 2,
        windowTimeoutMs: 86_400_000,
      },
      executor: { ...h.config, maxConcurrent: 3, scopedChecks: true },
    });
    Object.assign(h.git, {
      prepareBatch: vi.fn(),
      pinBatch: vi.fn(),
      publishBatch: vi.fn(),
    });
    h.git.changedPaths.mockResolvedValue(paths);
    const gate = h.create();
    try {
      await gate.schedule([h.f.project_id]);
      await h.running(0);
      // No reusable precheck (a flow-1 card): a real, narrowed card check.
      expect(h.check(0).reused_precheck).toBeUndefined();
      expect(h.check(0).scope?.kind).toBe(scope);
      const run = required(
        h.runs.get(required(h.check(0).external_run).run_id),
      );
      expect(run.inputs).toMatchObject({
        kind: "merge_check",
        merge_tier: "card",
        scope,
        affected_paths: affected,
        skip_checks: skip,
      });
    } finally {
      gate.stop();
      await gate.idle();
    }
  },
);

/** C-798: an SSH queue gate whose only card-tier step is `test`. */
async function sshQueueFixture(run = "true") {
  const fx = await fixture();
  const c = controller(fx.f);
  c.setConfig({
    status: "enabled",
    checks: [
      { name: "test", run },
      { name: "e2e", run: "true", tiers: ["batch"] },
    ],
    env: { SECRET: "fixture-secret" },
    totalTimeoutMs: 1000,
    queue: {
      maxBatchSize: 4,
      conflictThreshold: 2,
      windowTimeoutMs: 86_400_000,
    },
  });
  Object.assign(c.git, {
    prepareBatch: vi.fn(),
    pinBatch: vi.fn(),
    publishBatch: vi.fn(),
  });
  return { ...fx, c };
}

test.each([
  ["failed", [{ name: "test", status: "failed", exit_code: 1 }]],
  ["timed_out", [{ name: "test", status: "timed_out", exit_code: null }]],
  ["interrupted", []],
])(
  "C-798: a same-head precheck that passed and then a rerun %s runs a real card check",
  async (status, checks) => {
    const { f, scenario, completion, check, c } = await sshQueueFixture();
    seedPassedPrecheck(f, scenario.card, completion, ["test", "e2e"], "pre-1");
    seedPassedPrecheck(
      f,
      scenario.card,
      completion,
      ["test", "e2e"],
      "pre-2",
      undefined,
      {
        status,
        checks,
      },
    );
    await c.gate.tick([f.project_id]);
    await c.gate.idle();
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(check()).toMatchObject({ level: "card", status: "passed" });
    expect(check()?.reused_precheck).toBeUndefined();
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test("C-798: a card-tier command changed after the precheck runs a real card check", async () => {
  // The precheck ran `test` as `true`; the host now configures another command.
  const { f, scenario, completion, check, c } =
    await sshQueueFixture("true # changed");
  seedPassedPrecheck(f, scenario.card, completion, ["test", "e2e"]);
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(check()).toMatchObject({ level: "card", status: "passed" });
  expect(check()?.reused_precheck).toBeUndefined();
  expect(c.errors).not.toHaveBeenCalled();
});

test("C-798: a legacy precheck without step fingerprints runs a real card check", async () => {
  const { f, scenario, completion, check, c } = await sshQueueFixture();
  seedPassedPrecheck(
    f,
    scenario.card,
    completion,
    ["test", "e2e"],
    undefined,
    undefined,
    {
      check_fingerprints: undefined,
    },
  );
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(check()?.reused_precheck).toBeUndefined();
});

test("C-798: an unchanged configuration and a newest passing attempt still reuse it", async () => {
  const { f, scenario, completion, check, c } = await sshQueueFixture();
  seedPassedPrecheck(
    f,
    scenario.card,
    completion,
    ["test", "e2e"],
    "pre-1",
    undefined,
    {
      status: "failed",
      checks: [{ name: "test", status: "failed", exit_code: 1 }],
    },
  );
  seedPassedPrecheck(f, scenario.card, completion, ["test", "e2e"], "pre-2");
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  expect(c.run).not.toHaveBeenCalled();
  expect(check()).toMatchObject({
    level: "card",
    status: "passed",
    reused_precheck: { attempt_id: "pre-2" },
  });
});

/**
 * C-893: one SSH queue card through its card check, confirmation and a
 * single-card batch. `tree` is the batch member's tree; `reuse` the project
 * switch.
 */
async function singleCardBatch(options: {
  reuse: boolean;
  tree?: string;
  checks?: Extract<ProjectMergeGate, { status: "enabled" }>["checks"];
  /** C-915: seed a passed precheck the card check reuses (C-781). */
  precheck?: Record<string, unknown>;
  /** C-915: `reuse_precheck_in_batch: false`. */
  chainOff?: boolean;
}) {
  const { f, scenario, check, completion } = await fixture();
  if (options.precheck)
    seedPassedPrecheck(
      f,
      scenario.card,
      completion,
      (options.checks ?? [{ name: "test" }]).map((c) => c.name),
      "pre-915",
      "a".repeat(40),
      options.precheck,
    );
  const c = controller(f);
  c.setConfig({
    status: "enabled",
    checks: options.checks ?? [{ name: "test", run: "true" }],
    env: { SECRET: "fixture-secret" },
    totalTimeoutMs: 1000,
    queue: {
      maxBatchSize: 4,
      conflictThreshold: 2,
      windowTimeoutMs: 86_400_000,
      windowHoldLimitMs: 7_200_000,
      ...(options.reuse ? { reuseCardCheck: true as const } : {}),
      ...(options.chainOff ? { reusePrecheckInBatch: false as const } : {}),
    },
  });
  const publish = vi.fn(async () => ({ status: "published" as const }));
  Object.assign(c.git, {
    prepareBatch: async (
      _project: CentralProject,
      plans: readonly MergePlan[],
    ) => ({
      base_sha: "a".repeat(40),
      conflicts: [],
      noops: [],
      members: plans.map((plan) => ({
        card_id: plan.card_id,
        completion_id: plan.completion_id,
        merge_sha: "b".repeat(40),
        tree_sha: options.tree ?? "c".repeat(40),
      })),
    }),
    pinBatch: vi.fn(async () => {}),
    publishBatch: publish,
  });
  await c.gate.tick([f.project_id]);
  await c.gate.idle();
  const card = required(check());
  expect(card).toMatchObject({ level: "card", status: "passed" });
  expect(c.run).toHaveBeenCalledTimes(options.precheck ? 0 : 1);
  f.decide(required(mergeConfirmation(f, scenario.card.id)), "merge");
  await vi.waitFor(async () => {
    await c.gate.tick([f.project_id]);
    await c.gate.idle();
    expect(mergeBatches(f.state().events)[0]?.status).toBe("published");
  });
  const batch = required(mergeBatches(f.state().events)[0]);
  return { f, c, card, batch, publish, scenario };
}

test("C-893: with the switch on, a single-card batch on the card check's tree and baseline reuses it instead of running", async () => {
  const { f, c, card, batch, publish, scenario } = await singleCardBatch({
    reuse: true,
  });
  // The card check recorded what it ran: each step and the executor.
  expect(card.check_fingerprints).toEqual([
    {
      name: "test",
      fingerprint: checkStepFingerprint({ name: "test", run: "true" }),
    },
  ]);
  expect(card.executor_fingerprint).toBe(executorFingerprint());
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(batch.check).toMatchObject({
    level: "batch",
    status: "passed",
    reused_card_check: {
      attempt_id: card.attempt_id,
      tree_sha: "c".repeat(40),
      base_sha: "a".repeat(40),
    },
  });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(f.card().status).toBe("done");
  const reused = f
    .state()
    .events.find(
      (e) =>
        e.type === "batch_check_reused_card_check" &&
        e.card_id === scenario.card.id,
    );
  expect(reused?.payload).toMatchObject({
    source_attempt_id: card.attempt_id,
    tree_sha: "c".repeat(40),
    base_sha: "a".repeat(40),
  });
  // The pointer log is readable under the batch attempt.
  const log = await readFile(
    `${f.dataDir}/merge-gate/logs/${f.project_id}/${required(batch.check).attempt_id}.log`,
    "utf8",
  );
  expect(log).toContain(`attempt_id=${card.attempt_id}`);
  expect(c.errors).not.toHaveBeenCalled();
});

/** C-915: a seeded precheck on the batch tree and baseline, run locally. */
const SEEN = { base_sha: "a".repeat(40), tree_sha: "c".repeat(40) };
const CHAINED = {
  precheck: { ...SEEN, executor_fingerprint: executorFingerprint() },
};

test("C-915: a single-card batch follows a reused card check back to the author precheck and runs nothing", async () => {
  const { f, c, card, batch, publish, scenario } = await singleCardBatch({
    reuse: true,
    ...CHAINED,
  });
  expect(card.reused_precheck).toMatchObject({ attempt_id: "pre-915" });
  expect(c.run).not.toHaveBeenCalled();
  expect(batch.check).toMatchObject({
    level: "batch",
    status: "passed",
    reused_card_check: {
      attempt_id: card.attempt_id,
      tree_sha: "c".repeat(40),
      base_sha: "a".repeat(40),
      executor_fingerprint: executorFingerprint(),
      precheck: { attempt_id: "pre-915", head_sha: "a".repeat(40) },
    },
  });
  expect(publish).toHaveBeenCalledTimes(1);
  expect(f.card().status).toBe("done");
  const reused = f
    .state()
    .events.find(
      (e) =>
        e.type === "batch_check_reused_card_check" &&
        e.card_id === scenario.card.id,
    );
  expect(reused?.payload).toMatchObject({
    source_attempt_id: card.attempt_id,
    source_precheck_attempt_id: "pre-915",
    checked: ["tree", "base", "workflow", "executor", "scope", "steps"],
  });
  const log = await readFile(
    `${f.dataDir}/merge-gate/logs/${f.project_id}/${required(batch.check).attempt_id}.log`,
    "utf8",
  );
  expect(log).toContain("沿用作者预检 pre-915");
  expect(log).toContain("attempt_id=pre-915");
  expect(c.errors).not.toHaveBeenCalled();
});

test.each([
  [
    "the baseline moved",
    {
      precheck: {
        ...CHAINED.precheck,
        base_sha: "f".repeat(40),
      },
    },
    "base",
  ],
  [
    "the executor changed",
    { precheck: { ...SEEN, executor_fingerprint: "e".repeat(64) } },
    "executor",
  ],
  [
    "the precheck predates executor fingerprints",
    { precheck: SEEN },
    "no_fingerprints",
  ],
])(
  "C-915: %s, so the batch runs in full and records why",
  async (_name, override, reason) => {
    const { f, c, batch, publish, scenario } = await singleCardBatch({
      reuse: true,
      ...CHAINED,
      ...override,
    });
    expect(c.run).toHaveBeenCalledTimes(1);
    expect(batch.check).toMatchObject({ level: "batch", status: "passed" });
    expect(batch.check?.reused_card_check).toBeUndefined();
    expect(publish).toHaveBeenCalledTimes(1);
    const declined = f
      .state()
      .events.filter(
        (e) =>
          e.type === "batch_check_reuse_declined" &&
          e.card_id === scenario.card.id,
      );
    expect(declined).toHaveLength(1);
    expect(declined[0]?.payload).toMatchObject({
      batch_id: batch.id,
      reason,
      source_precheck_attempt_id: "pre-915",
    });
    expect(c.errors).not.toHaveBeenCalled();
  },
);

test("C-915: with reuse_precheck_in_batch off the batch runs in full exactly as before", async () => {
  const { f, c, batch, publish } = await singleCardBatch({
    reuse: true,
    chainOff: true,
    ...CHAINED,
  });
  expect(c.run).toHaveBeenCalledTimes(1);
  expect(batch.check?.reused_card_check).toBeUndefined();
  expect(publish).toHaveBeenCalledTimes(1);
  expect(
    f.state().events.some((e) => e.type === "batch_check_reuse_declined"),
  ).toBe(false);
  expect(c.errors).not.toHaveBeenCalled();
});

test.each([
  ["the switch is off", { reuse: false }],
  ["the batch tree differs", { reuse: true, tree: "f".repeat(40) }],
  [
    "the card tier skipped a batch step",
    {
      reuse: true,
      checks: [
        { name: "test", run: "true" },
        { name: "e2e", run: "true" },
      ],
    },
  ],
])("C-893: %s, so the batch check runs in full", async (_name, options) => {
  const { c, batch, publish } = await singleCardBatch(options);
  expect(c.run).toHaveBeenCalledTimes(2);
  expect(batch.check).toMatchObject({ level: "batch", status: "passed" });
  expect(batch.check?.reused_card_check).toBeUndefined();
  expect(publish).toHaveBeenCalledTimes(1);
  expect(c.errors).not.toHaveBeenCalled();
});
