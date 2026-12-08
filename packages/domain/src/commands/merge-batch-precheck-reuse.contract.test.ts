import { expect, test } from "vitest";
import {
  type Actor,
  beginMergeBatchPublish,
  CARD_CHECK_REUSE_ITEMS,
  type CardCheckReuseDecline,
  type CommandEffect,
  type CommandState,
  cardCheckReuseDecision,
  declineCardCheckReuse,
  type Event,
  formBisectProbe,
  formMergeBatch,
  type MergeBatch,
  type MergeBatchMember,
  type MergeCheckView,
  mergeBatches,
  PRECHECK_BATCH_REUSE_SUMMARY,
  type Result,
  recordDecision,
  recordMergeBatchCheck,
  recordMergeBatchResult,
  requeueMergeBatch,
  reusableCardCheck,
  reuseCardCheckForBatch,
  reusePrecheckForCardCheck,
  startMergeBatchBisect,
} from "../index.js";
import { mergeFixture } from "./merge/test-fixtures.js";
import { apply, human, value } from "./test-fixtures.js";

/**
 * C-915 contract: a single-card batch whose card check reused an author
 * precheck (C-781) follows that card check back to the precheck, and reuses
 * it only when tree, baseline, workflow, executor, full scope and every step
 * match. Anything else runs the full batch check and records why; multi-card
 * batches, reruns and bisect probes always run; without the switch nothing
 * changes from C-893.
 */
const system: Actor = { kind: "system", project_id: human.project_id };
const sha = (n: number) => n.toString(16).padStart(40, "0");
const fp = (n: number) => n.toString(16).padStart(64, "0");
const HEAD = (_i: number) => "a".repeat(40);
const EXECUTOR = fp(900);
const GH = { name: "gh", type: "github" as const };
const SSH = { name: "remote", type: "ssh" as const };
const STEPS = [
  { name: "test", fingerprint: fp(1) },
  { name: "e2e", fingerprint: fp(2) },
];
const PASSED: MergeCheckView["checks"] = [
  { name: "test", status: "passed", exit_code: 0, duration_ms: 10 },
  { name: "e2e", status: "passed", exit_code: 0 },
];
const run = (workflow: string) => ({
  provider: "github" as const,
  run_id: 7,
  run_attempt: 1,
  html_url: "https://github.com/acme/repo/actions/runs/7",
  workflow_sha: workflow,
});

/** Overrides of the injected system `precheck_finished` payload. */
type PrecheckOverrides = Record<string, unknown> & {
  executor_fingerprint?: string | null;
};

/**
 * `count` accepted cards; each has a host-recorded passed precheck on its
 * member tree and baseline sha(1), and a card check that reused it through
 * the real C-781 command (or, with `inject`, a recorded card check event).
 */
async function fixture(
  count = 1,
  precheck: PrecheckOverrides = {},
  inject = false,
) {
  let previous: ReturnType<typeof mergeFixture> | undefined;
  const cards: {
    f: ReturnType<typeof mergeFixture>;
    member: MergeBatchMember;
    work_item_id: string;
    assignment_id: string;
  }[] = [];
  for (let i = 0; i < count; i++) {
    const f = mergeFixture(
      "confirm",
      3,
      previous ? { state: previous.state, ports: previous.io } : undefined,
    );
    const { completion, product } = await f.accept();
    cards.push({
      f,
      member: {
        card_id: f.card.id,
        completion_id: completion.id,
        merge_sha: sha(10 + i),
        tree_sha: sha(20 + i),
      },
      work_item_id: product.work_item_id,
      assignment_id: f.coder.id,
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
  const push = (card_id: string, type: string, payload: unknown) => {
    const event: Event = {
      id: io.ids.nextEventId(),
      seq: io.ids.nextEventSequence(human.project_id, card_id as never),
      type,
      card_id: card_id as never,
      actor: system,
      created_at: "2026-01-01T00:00:00Z",
      payload: JSON.parse(JSON.stringify(payload)),
    };
    state = { ...state, events: [...state.events, event] };
  };
  /** A host-recorded terminal precheck of card `i` (system event). */
  const finishPrecheck = (
    i: number,
    attempt_id: string,
    overrides: PrecheckOverrides = {},
  ) => {
    const c = cards[i];
    if (!c) throw new Error("Missing card");
    const { executor_fingerprint, ...rest } = { ...precheck, ...overrides };
    push(c.member.card_id, "precheck_finished", {
      attempt_id,
      assignment_id: c.assignment_id,
      work_item_id: c.work_item_id,
      card_id: c.member.card_id,
      head_sha: HEAD(i),
      status: "passed",
      branch: "agent/fixture",
      machine_id: "local",
      candidate_sha: sha(30 + i),
      tree_sha: c.member.tree_sha,
      base_sha: sha(1),
      executor: SSH,
      checks: PASSED,
      check_fingerprints: STEPS,
      ...(executor_fingerprint === null
        ? {}
        : { executor_fingerprint: executor_fingerprint ?? EXECUTOR }),
      summary: "检查全部通过",
      log_ref: `${attempt_id}.log`,
      ...rest,
    });
  };
  for (const [i, c] of cards.entries()) {
    finishPrecheck(i, `pre-${i}`);
    if (inject) {
      // A card check recorded as a reuse of that precheck (C-781 shape).
      const p = state.events.findLast((e) => e.type === "precheck_finished")
        ?.payload as unknown as Record<string, string>;
      push(c.member.card_id, "merge_check_finished", {
        level: "card",
        attempt_id: `card-${i}`,
        completion_id: c.member.completion_id,
        candidate_sha: p.candidate_sha,
        tree_sha: p.tree_sha,
        base_sha: p.base_sha,
        status: "passed",
        checks: PASSED,
        summary: "沿用",
        log_ref: `card-${i}.log`,
        updated_at: "2026-01-01T00:00:00Z",
        reused_precheck: {
          attempt_id: `pre-${i}`,
          work_item_id: c.work_item_id,
          head_sha: HEAD(i),
        },
        result: "passed",
      });
      continue;
    }
    commit(
      reusePrecheckForCardCheck(
        state,
        system,
        {
          card_id: c.member.card_id,
          completion_id: c.member.completion_id,
          attempt_id: `card-${i}`,
          precheck_attempt_id: `pre-${i}`,
          required_checks: STEPS,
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
  const batch = (base = sha(1), members = cards.map((c) => c.member)) =>
    commit(
      formMergeBatch(
        state,
        system,
        { base_sha: base, members, solo: false },
        io,
      ),
    );
  return {
    state: () => state,
    cards,
    io,
    commit,
    batch,
    finishPrecheck,
  };
}

const input = (
  overrides: Partial<Parameters<typeof reuseCardCheckForBatch>[2]> = {},
) => ({
  attempt_id: "reuse-1",
  required_checks: STEPS,
  executor: SSH,
  executor_fingerprint: EXECUTOR,
  follow_precheck: true,
  ...overrides,
});

const declined = (state: CommandState) =>
  state.events.filter((e) => e.type === "batch_check_reuse_declined");

test("C-915 a single-card batch reuses the original author precheck behind a reused card check and names it", async () => {
  const f = await fixture();
  const batch = f.batch();
  const reuse = reusableCardCheck(f.state(), batch.id, input());
  expect(reuse?.check.attempt_id).toBe("card-0");
  expect(reuse?.precheck?.attempt_id).toBe("pre-0");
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
    summary: PRECHECK_BATCH_REUSE_SUMMARY,
    checks: PASSED,
    reused_card_check: {
      attempt_id: "card-0",
      tree_sha: batch.final_tree_sha,
      base_sha: sha(1),
      executor_fingerprint: EXECUTOR,
      check_fingerprints: STEPS,
      precheck: {
        attempt_id: "pre-0",
        work_item_id: f.cards[0]?.work_item_id,
        head_sha: HEAD(0),
      },
    },
  });
  expect(recorded.executor).toBeUndefined();
  expect(recorded.external_run).toBeUndefined();
  // The event and timeline name the source precheck and every compared item.
  const event = f
    .state()
    .events.findLast((e) => e.type === "batch_check_reused_card_check");
  expect(event?.card_id).toBe(f.cards[0]?.member.card_id);
  expect(event?.payload).toMatchObject({
    batch_id: batch.id,
    source_attempt_id: "card-0",
    source_precheck_attempt_id: "pre-0",
    source_head_sha: HEAD(0),
    tree_sha: batch.final_tree_sha,
    base_sha: sha(1),
    executor_fingerprint: EXECUTOR,
    check_fingerprints: STEPS,
    checked: [...CARD_CHECK_REUSE_ITEMS],
  });
  const body = f.state().timeline.at(-1)?.body ?? "";
  expect(body).toContain("沿用作者预检 pre-0");
  expect(body).toContain("经卡级合并检查 card-0 沿用");
  for (const part of ["树", "基线", "执行器指纹", "范围 全量", "步骤指纹"])
    expect(body).toContain(part);
  expect(body).toContain("attempt_id=pre-0");
  expect(declined(f.state())).toHaveLength(0);
  // A reusable batch has no decline reason to record.
  expect(
    declineCardCheckReuse(
      f.state(),
      system,
      { ...input(), batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
  // Publication still runs its own guards and completes the card.
  f.commit(
    beginMergeBatchPublish(f.state(), system, { batch_id: batch.id }, f.io),
  );
  f.commit(
    recordMergeBatchResult(f.state(), system, { batch_id: batch.id }, f.io),
  );
  expect(
    f.state().cards.find((c) => c.id === f.cards[0]?.member.card_id)?.status,
  ).toBe("done");
});

test("C-915 a GitHub precheck is reused only when it ran the batch baseline's workflow", async () => {
  const same = await fixture(1, { executor: GH, external_run: run(sha(1)) });
  const batch = same.batch();
  const recorded = same.commit(
    reuseCardCheckForBatch(
      same.state(),
      system,
      { ...input({ executor: GH }), batch_id: batch.id },
      same.io,
    ),
  );
  expect(recorded.reused_card_check?.workflow_sha).toBe(sha(1));
  expect(recorded.external_run).toBeUndefined();
  expect(same.state().timeline.at(-1)?.body).toContain(`工作流 ${sha(1)}`);
});

test("C-915 without the switch a reused card check is never reused and nothing new is recorded", async () => {
  const f = await fixture();
  const batch = f.batch();
  const { follow_precheck: _on, ...off } = input();
  expect(reusableCardCheck(f.state(), batch.id, off)).toBeUndefined();
  expect(cardCheckReuseDecision(f.state(), batch.id, off)).toEqual({
    ok: false,
    eligible: false,
  });
  expect(
    reuseCardCheckForBatch(
      f.state(),
      system,
      { ...off, batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
  expect(
    declineCardCheckReuse(
      f.state(),
      system,
      { ...input({ follow_precheck: false }), batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
  expect(declined(f.state())).toHaveLength(0);
});

test.each<
  [
    string,
    PrecheckOverrides,
    Partial<ReturnType<typeof input>>,
    string | undefined,
    CardCheckReuseDecline,
  ]
>([
  ["a moved batch baseline", {}, {}, sha(3), "base"],
  [
    "a different precheck baseline",
    { base_sha: sha(2) },
    {},
    undefined,
    "base",
  ],
  ["a different precheck tree", { tree_sha: sha(99) }, {}, undefined, "tree"],
  [
    "a changed workflow version",
    { executor: GH, external_run: run(sha(5)) },
    { executor: GH },
    undefined,
    "workflow",
  ],
  [
    "a changed executor fingerprint",
    { executor_fingerprint: fp(901) },
    {},
    undefined,
    "executor",
  ],
  [
    "a different executor",
    {},
    { executor: { name: "other", type: "ssh" } },
    undefined,
    "executor",
  ],
  [
    "a precheck recorded before executor fingerprints",
    { executor_fingerprint: null },
    {},
    undefined,
    "no_fingerprints",
  ],
  [
    "a changed step fingerprint",
    {},
    {
      required_checks: [
        { name: "test", fingerprint: fp(1) },
        { name: "e2e", fingerprint: fp(3) },
      ],
    },
    undefined,
    "steps",
  ],
  [
    "a batch step the precheck never ran",
    {},
    { required_checks: [...STEPS, { name: "lint", fingerprint: fp(4) }] },
    undefined,
    "steps",
  ],
])(
  "C-915 %s runs the full batch check and records why",
  async (_name, precheck, overrides, base, reason) => {
    const f = await fixture(1, precheck);
    const batch = f.batch(base);
    const p = input(overrides);
    expect(reusableCardCheck(f.state(), batch.id, p)).toBeUndefined();
    expect(cardCheckReuseDecision(f.state(), batch.id, p)).toMatchObject({
      ok: false,
      eligible: true,
      reason,
      precheck_attempt_id: "pre-0",
    });
    expect(
      reuseCardCheckForBatch(
        f.state(),
        system,
        { ...p, batch_id: batch.id },
        f.io,
      ).ok,
    ).toBe(false);
    expect(
      f.commit(
        declineCardCheckReuse(
          f.state(),
          system,
          { ...p, batch_id: batch.id },
          f.io,
        ),
      ),
    ).toEqual({ batch_id: batch.id, reason });
    const [event] = declined(f.state());
    expect(event?.card_id).toBe(f.cards[0]?.member.card_id);
    expect(event?.payload).toMatchObject({
      batch_id: batch.id,
      reason,
      source_attempt_id: "card-0",
      source_precheck_attempt_id: "pre-0",
    });
    expect(f.state().timeline.at(-1)?.body).toContain("照常全量检查");
    // Recorded once per batch.
    expect(
      declineCardCheckReuse(
        f.state(),
        system,
        { ...p, batch_id: batch.id },
        f.io,
      ).ok,
    ).toBe(false);
  },
);

test.each<[string, PrecheckOverrides, CardCheckReuseDecline]>([
  [
    "a skipped precheck step",
    {
      checks: [
        { name: "test", status: "passed", exit_code: 0 },
        { name: "e2e", status: "skipped", reason: "card_tier" },
      ],
    },
    "skipped_step",
  ],
  [
    "a precheck step that did not pass",
    {
      checks: [
        { name: "test", status: "passed", exit_code: 0 },
        { name: "e2e", status: "not_run" },
      ],
    },
    "skipped_step",
  ],
  [
    "a precheck not in full scope",
    { scope: { kind: "affected", packages: ["packages/domain"] } },
    "scope",
  ],
])("C-915 %s is never reused", async (_name, precheck, reason) => {
  const f = await fixture(1, precheck, true);
  const batch = f.batch();
  expect(cardCheckReuseDecision(f.state(), batch.id, input())).toMatchObject({
    ok: false,
    eligible: true,
    reason,
  });
  expect(reusableCardCheck(f.state(), batch.id, input())).toBeUndefined();
});

test("C-915 a later attempt on the same head, or a missing precheck, voids the source", async () => {
  const f = await fixture();
  const batch = f.batch();
  // A newer attempt on the same head failed after the card check reused it.
  f.finishPrecheck(0, "pre-late", {
    status: "failed",
    executor_fingerprint: null,
  });
  expect(cardCheckReuseDecision(f.state(), batch.id, input())).toMatchObject({
    ok: false,
    eligible: true,
    reason: "precheck_missing",
    precheck_attempt_id: "pre-0",
  });

  const g = await fixture(1, {}, true);
  const second = g.batch();
  // A precheck whose record disagrees with the card check is not the source.
  g.finishPrecheck(0, "pre-0", { tree_sha: sha(77) });
  expect(cardCheckReuseDecision(g.state(), second.id, input())).toMatchObject({
    reason: "precheck_missing",
  });
});

test("C-915 multi-card batches, reruns and bisect probes always run the full batch check without a decline record", async () => {
  const f = await fixture(2);
  const batch = f.batch();
  expect(cardCheckReuseDecision(f.state(), batch.id, input())).toEqual({
    ok: false,
    eligible: false,
  });
  expect(
    declineCardCheckReuse(
      f.state(),
      system,
      { ...input(), batch_id: batch.id },
      f.io,
    ).ok,
  ).toBe(false);
  // The batch fails, bisects, and probes the first card alone.
  const identity = (b: MergeBatch, attempt_id: string) => ({
    card_id: b.members.at(-1)?.card_id as string,
    completion_id: b.members.at(-1)?.completion_id as string,
    attempt_id,
    candidate_sha: b.final_sha,
    tree_sha: b.final_tree_sha,
    base_sha: b.base_sha,
    level: "batch" as const,
    scope: { kind: "full" as const },
  });
  const fail = (b: MergeBatch, attempt_id: string) => {
    const p = {
      batch_id: b.id,
      completion_ids: b.members.map((m) => m.completion_id),
    };
    for (const status of ["queued", "running"] as const)
      f.commit(
        recordMergeBatchCheck(
          f.state(),
          system,
          { ...p, check: { ...identity(b, attempt_id), status } as never },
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
            ...identity(b, attempt_id),
            status: "failed",
            checks: [{ name: "test", status: "failed", exit_code: 1 }],
            summary: "failed",
            log_ref: `${attempt_id}.log`,
          } as never,
        },
        f.io,
      ),
    );
  };
  fail(batch, "batch-1");
  f.commit(
    startMergeBatchBisect(f.state(), system, { batch_id: batch.id }, f.io),
  );
  const probe = f.commit(
    formBisectProbe(f.state(), system, { batch_id: batch.id, length: 1 }, f.io),
  );
  expect(probe.members).toHaveLength(1);
  expect(cardCheckReuseDecision(f.state(), probe.id, input())).toEqual({
    ok: false,
    eligible: false,
  });

  // A single-card batch whose check was recorded and requeued reruns for real.
  const g = await fixture();
  const single = g.batch();
  const p = {
    batch_id: single.id,
    completion_ids: [single.members[0]?.completion_id as string],
  };
  const check = {
    card_id: single.members[0]?.card_id as string,
    completion_id: single.members[0]?.completion_id as string,
    attempt_id: "batch-2",
    candidate_sha: single.final_sha,
    tree_sha: single.final_tree_sha,
    base_sha: single.base_sha,
    level: "batch" as const,
    scope: { kind: "full" as const },
  };
  g.commit(
    recordMergeBatchCheck(
      g.state(),
      system,
      { ...p, check: { ...check, status: "queued" } } as never,
      g.io,
    ),
  );
  expect(cardCheckReuseDecision(g.state(), single.id, input())).toEqual({
    ok: false,
    eligible: false,
  });
  g.commit(
    recordMergeBatchCheck(
      g.state(),
      system,
      { ...p, check: { ...check, status: "running" } } as never,
      g.io,
    ),
  );
  g.commit(
    recordMergeBatchCheck(
      g.state(),
      system,
      {
        ...p,
        check: {
          ...check,
          status: "failed",
          checks: [{ name: "test", status: "failed", exit_code: 1 }],
          summary: "failed",
          log_ref: "batch-2.log",
        },
      } as never,
      g.io,
    ),
  );
  g.commit(requeueMergeBatch(g.state(), system, { batch_id: single.id }, g.io));
  expect(
    mergeBatches(g.state().events).find((b) => b.id === single.id)?.status,
  ).toBe("checking");
  expect(cardCheckReuseDecision(g.state(), single.id, input())).toEqual({
    ok: false,
    eligible: false,
  });
  expect(declined(g.state())).toHaveLength(0);
});
