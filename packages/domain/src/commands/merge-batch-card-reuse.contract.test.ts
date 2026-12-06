import { expect, test } from "vitest";
import {
  type Actor,
  beginMergeBatchPublish,
  CARD_CHECK_REUSE_SUMMARY,
  type CommandEffect,
  type CommandState,
  formMergeBatch,
  type MergeBatch,
  type MergeBatchMember,
  type MergeCheckView,
  mergeBatches,
  type Result,
  recordDecision,
  recordMergeBatchCheck,
  recordMergeBatchResult,
  recordMergeCheck,
  requeueMergeBatch,
  reusableCardCheck,
  reuseCardCheckForBatch,
} from "../index.js";
import { mergeFixture } from "./merge/test-fixtures.js";
import { apply, human, value } from "./test-fixtures.js";

/**
 * C-893 contract: a single-card batch reuses the card's passed card check
 * only on the same tree, baseline, executor and step fingerprints with every
 * step passed; anything else keeps the full batch check.
 */
const system: Actor = { kind: "system", project_id: human.project_id };
const sha = (n: number) => n.toString(16).padStart(40, "0");
const fp = (n: number) => n.toString(16).padStart(64, "0");
const EXECUTOR = fp(900);
const STEPS = [
  { name: "test", fingerprint: fp(1) },
  { name: "e2e", fingerprint: fp(2) },
];
const PASSED: MergeCheckView["checks"] = [
  { name: "test", status: "passed", exit_code: 0, duration_ms: 10 },
  { name: "e2e", status: "passed", exit_code: 0 },
];

interface CardCheck {
  base_sha?: string;
  tree_sha?: string;
  checks?: MergeCheckView["checks"];
  scope?: MergeCheckView["scope"];
  executor?: MergeCheckView["executor"];
  external_run?: MergeCheckView["external_run"];
  check_fingerprints?: MergeCheckView["check_fingerprints"] | null;
  executor_fingerprint?: string | null;
  status?: "passed" | "failed";
}

async function fixture(count = 1, card: CardCheck = {}) {
  let previous: ReturnType<typeof mergeFixture> | undefined;
  const members: MergeBatchMember[] = [];
  for (let i = 0; i < count; i++) {
    const f = mergeFixture(
      "confirm",
      3,
      previous ? { state: previous.state, ports: previous.io } : undefined,
    );
    const { completion } = await f.accept();
    members.push({
      card_id: f.card.id,
      completion_id: completion.id,
      merge_sha: sha(10 + i),
      tree_sha: sha(20 + i),
    });
    previous = f;
  }
  if (!previous) throw new Error("Missing fixture");
  const io = previous.io;
  let state: CommandState = {
    ...previous.state,
    cards: previous.state.cards.map((c) => ({ ...c, flow_version: 5 })),
    project_settings: {
      merge_gate_enabled: true,
      merge_queue: { max_batch_size: 4 },
    },
  };
  const commit = <T>(r: Result<CommandEffect<T>>) => {
    const effect = value(r);
    state = apply(state, effect);
    return effect.data;
  };
  for (const [i, m] of members.entries()) {
    const identity = {
      card_id: m.card_id,
      completion_id: m.completion_id,
      attempt_id: `card-${i}`,
      candidate_sha: sha(30 + i),
      tree_sha: card.tree_sha ?? m.tree_sha,
      base_sha: card.base_sha ?? sha(1),
      level: "card" as const,
      ...(card.scope ? { scope: card.scope } : {}),
      ...(card.executor ? { executor: card.executor } : {}),
    };
    commit(
      recordMergeCheck(state, system, { ...identity, status: "queued" }, io),
    );
    commit(
      recordMergeCheck(
        state,
        system,
        {
          ...identity,
          ...(card.external_run ? { external_run: card.external_run } : {}),
          status: "running",
        },
        io,
      ),
    );
    const status = card.status ?? "passed";
    commit(
      recordMergeCheck(
        state,
        system,
        {
          ...identity,
          ...(card.external_run ? { external_run: card.external_run } : {}),
          status,
          checks: card.checks ?? PASSED,
          summary: "Passed",
          log_ref: `card-${i}.log`,
          ...(status === "passed" && card.check_fingerprints !== null
            ? { check_fingerprints: card.check_fingerprints ?? STEPS }
            : {}),
          ...(status === "passed" && card.executor_fingerprint !== null
            ? { executor_fingerprint: card.executor_fingerprint ?? EXECUTOR }
            : {}),
        },
        io,
      ),
    );
  }
  for (const decision of state.decisions.filter(
    (q) => q.trigger === "merge_confirmation" && q.status === "open",
  ))
    commit(
      recordDecision(
        state,
        human,
        {
          decision_id: decision.id,
          option: "merge",
          rationale: "Approved test candidate",
          raw_quote: "Merge",
        },
        io,
      ),
    );
  const batch = (base = sha(1)): MergeBatch =>
    commit(
      formMergeBatch(
        state,
        system,
        { base_sha: base, members, solo: false },
        io,
      ),
    );
  return { state: () => state, members, io, commit, batch };
}

const input = (
  overrides: Partial<Parameters<typeof reuseCardCheckForBatch>[2]> = {},
) => ({
  attempt_id: "reuse-1",
  required_checks: STEPS,
  executor_fingerprint: EXECUTOR,
  ...overrides,
});

test("a single-card batch on the same tree and baseline reuses the passed card check and records the comparison", async () => {
  const f = await fixture();
  const batch = f.batch();
  expect(
    reusableCardCheck(f.state(), batch.id, input())?.check.attempt_id,
  ).toBe("card-0");
  const recorded = f.commit(
    reuseCardCheckForBatch(
      f.state(),
      system,
      { ...input(), batch_id: batch.id },
      f.io,
    ),
  );
  expect(recorded).toMatchObject({
    level: "batch",
    batch_id: batch.id,
    status: "passed",
    scope: { kind: "full" },
    candidate_sha: batch.final_sha,
    tree_sha: batch.final_tree_sha,
    base_sha: sha(1),
    summary: CARD_CHECK_REUSE_SUMMARY,
    reused_card_check: {
      attempt_id: "card-0",
      tree_sha: batch.final_tree_sha,
      base_sha: sha(1),
      executor_fingerprint: EXECUTOR,
      check_fingerprints: STEPS,
    },
  });
  expect(recorded.executor).toBeUndefined();
  expect(recorded.external_run).toBeUndefined();
  const stored = mergeBatches(f.state().events).find((b) => b.id === batch.id);
  expect(stored?.status).toBe("passed");
  expect(stored?.check?.attempt_id).toBe("reuse-1");
  // The reuse event names its source check, the compared SHAs and fingerprints.
  const event = f
    .state()
    .events.findLast((e) => e.type === "batch_check_reused_card_check");
  expect(event?.card_id).toBe(f.members[0]?.card_id);
  expect(event?.payload).toMatchObject({
    batch_id: batch.id,
    source_attempt_id: "card-0",
    tree_sha: batch.final_tree_sha,
    base_sha: sha(1),
    executor_fingerprint: EXECUTOR,
    check_fingerprints: STEPS,
  });
  // Other merge gates are unchanged: publication still runs its own guards.
  f.commit(
    beginMergeBatchPublish(f.state(), system, { batch_id: batch.id }, f.io),
  );
  f.commit(
    recordMergeBatchResult(f.state(), system, { batch_id: batch.id }, f.io),
  );
  expect(
    f.state().cards.find((c) => c.id === f.members[0]?.card_id)?.status,
  ).toBe("done");
});

test("only the system may record a reuse, and an attempt id is never reused", async () => {
  const f = await fixture();
  const batch = f.batch();
  expect(
    reuseCardCheckForBatch(
      f.state(),
      human,
      { ...input(), batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
  expect(
    reuseCardCheckForBatch(
      f.state(),
      system,
      { ...input({ attempt_id: "card-0" }), batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
  f.commit(
    reuseCardCheckForBatch(
      f.state(),
      system,
      { ...input(), batch_id: batch.id },
      f.io,
    ),
  );
  // Settled: a second reuse is not a transition.
  const again = reuseCardCheckForBatch(
    f.state(),
    system,
    { ...input({ attempt_id: "reuse-2" }), batch_id: batch.id },
    f.io,
  );
  expect(again.ok).toBe(false);
});

test("a multi-card batch always runs the full batch check", async () => {
  const f = await fixture(2);
  const batch = f.batch();
  expect(reusableCardCheck(f.state(), batch.id, input())).toBeUndefined();
  expect(
    reuseCardCheckForBatch(
      f.state(),
      system,
      { ...input(), batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
});

test.each<[string, CardCheck, ((b: string) => string) | undefined]>([
  ["a different baseline", { base_sha: sha(2) }, undefined],
  ["a moved batch baseline", {}, () => sha(3)],
  ["a different tree", { tree_sha: sha(99) }, undefined],
  [
    "a skipped step",
    {
      checks: [
        { name: "test", status: "passed", exit_code: 0 },
        { name: "e2e", status: "skipped", reason: "card_tier" },
      ],
    },
    undefined,
  ],
  [
    // C-893#3: a docs_only card check skipped a step; the batch runs it.
    "a docs_only skipped step",
    {
      scope: { kind: "docs_only" },
      checks: [
        { name: "test", status: "skipped", reason: "docs_only" },
        { name: "e2e", status: "passed", exit_code: 0 },
      ],
    },
    undefined,
  ],
  [
    "a missing required step",
    { checks: [{ name: "test", status: "passed", exit_code: 0 }] },
    undefined,
  ],
  [
    "an affected scope",
    { scope: { kind: "affected", packages: ["packages/domain"] } },
    undefined,
  ],
  [
    "no step fingerprints",
    { check_fingerprints: null, executor_fingerprint: null },
    undefined,
  ],
  [
    "a changed step fingerprint",
    {
      check_fingerprints: [
        { name: "test", fingerprint: fp(1) },
        { name: "e2e", fingerprint: fp(3) },
      ],
    },
    undefined,
  ],
  [
    "a changed executor fingerprint",
    { executor_fingerprint: fp(901) },
    undefined,
  ],
  [
    "a different executor",
    { executor: { name: "remote", type: "ssh" } },
    undefined,
  ],
])("%s keeps the full batch check", async (_name, card, base) => {
  const f = await fixture(1, card);
  const batch = f.batch(base?.(sha(1)));
  expect(reusableCardCheck(f.state(), batch.id, input())).toBeUndefined();
  expect(
    reuseCardCheckForBatch(
      f.state(),
      system,
      { ...input(), batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
});

test("a card check that did not pass never reaches a batch", async () => {
  const f = await fixture(1, { status: "failed" });
  expect(() => f.batch()).toThrow();
});

test("a GitHub card check is reused only when it ran the batch baseline's workflow", async () => {
  const run = (workflow: string) => ({
    provider: "github" as const,
    run_id: 7,
    run_attempt: 1,
    html_url: "https://github.com/acme/repo/actions/runs/7",
    workflow_sha: workflow,
  });
  const executor = { name: "gh", type: "github" as const };
  const same = await fixture(1, { executor, external_run: run(sha(1)) });
  const batch = same.batch();
  expect(
    reusableCardCheck(same.state(), batch.id, input({ executor })),
  ).toBeDefined();
  // The host's executor must still be the one that ran the card check.
  expect(reusableCardCheck(same.state(), batch.id, input())).toBeUndefined();
  const recorded = same.commit(
    reuseCardCheckForBatch(
      same.state(),
      system,
      { ...input({ executor }), batch_id: batch.id },
      same.io,
    ),
  );
  expect(recorded.reused_card_check?.workflow_sha).toBe(sha(1));
  expect(recorded.external_run).toBeUndefined();

  const other = await fixture(1, { executor, external_run: run(sha(5)) });
  const second = other.batch();
  expect(
    reusableCardCheck(other.state(), second.id, input({ executor })),
  ).toBeUndefined();
});

test("a batch that already recorded a check, or a confirmation rerun, runs for real", async () => {
  const f = await fixture();
  const batch = f.batch();
  const member = f.members[0] as MergeBatchMember;
  const identity = {
    card_id: member.card_id,
    completion_id: member.completion_id,
    attempt_id: "batch-1",
    candidate_sha: batch.final_sha,
    tree_sha: batch.final_tree_sha,
    base_sha: batch.base_sha,
    level: "batch" as const,
    scope: { kind: "full" as const },
  };
  const p = { batch_id: batch.id, completion_ids: [member.completion_id] };
  f.commit(
    recordMergeBatchCheck(
      f.state(),
      system,
      { ...p, check: { ...identity, status: "queued" } },
      f.io,
    ),
  );
  expect(reusableCardCheck(f.state(), batch.id, input())).toBeUndefined();
  f.commit(
    recordMergeBatchCheck(
      f.state(),
      system,
      { ...p, check: { ...identity, status: "running" } },
      f.io,
    ),
  );
  f.commit(
    recordMergeBatchCheck(
      f.state(),
      system,
      {
        ...p,
        check: {
          ...identity,
          status: "failed",
          checks: [{ name: "test", status: "failed", exit_code: 1 }],
          summary: "failed",
          log_ref: "batch-1.log",
        },
      },
      f.io,
    ),
  );
  f.commit(requeueMergeBatch(f.state(), system, { batch_id: batch.id }, f.io));
  expect(
    mergeBatches(f.state().events).find((b) => b.id === batch.id)?.status,
  ).toBe("checking");
  expect(reusableCardCheck(f.state(), batch.id, input())).toBeUndefined();
});

test("the merge queue switch and invalid host input disable reuse", async () => {
  const f = await fixture();
  const batch = f.batch();
  const off: CommandState = {
    ...f.state(),
    project_settings: { merge_gate_enabled: true },
  };
  expect(reusableCardCheck(off, batch.id, input())).toBeUndefined();
  expect(
    reusableCardCheck(f.state(), batch.id, input({ required_checks: [] })),
  ).toBeUndefined();
  expect(
    reusableCardCheck(
      f.state(),
      batch.id,
      input({ executor_fingerprint: "not-a-fingerprint" }),
    ),
  ).toBeUndefined();
});

test("card check fingerprints are recorded only on a well-formed card-level pass", async () => {
  const f = await fixture();
  const check = f
    .state()
    .events.findLast((e) => e.type === "merge_check_finished")
    ?.payload as unknown as MergeCheckView;
  expect(check.check_fingerprints).toEqual(STEPS);
  expect(check.executor_fingerprint).toBe(EXECUTOR);
  await expect(
    fixture(1, { check_fingerprints: [{ name: "test", fingerprint: "x" }] }),
  ).rejects.toThrow();
  await expect(fixture(1, { executor_fingerprint: "x" })).rejects.toThrow();
  await expect(fixture(1, { executor_fingerprint: null })).rejects.toThrow();
});
