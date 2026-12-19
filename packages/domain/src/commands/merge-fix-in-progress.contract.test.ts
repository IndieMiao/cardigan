import { expect, test } from "vitest";
import {
  type CommandState,
  type Decision,
  type Delivery,
  type DeliveryEvidence,
  effectivePreMergeChecks,
  finishRun,
  mergePlan,
  parseEventId,
  postComment,
  prepareDelivery,
  REVIEW_ISSUE_CHECK_LABEL,
  type ReviewIssue,
  recordAutomaticMergeWaits,
  recordMergeCheck,
  setProjectPreferences,
  submitDelivery,
  systemConfirmMerge,
  systemMergeBlockers,
  updateCard,
} from "../index.js";
import { system, systemMergeFixture } from "./system-merge/test-fixtures.js";
import { human, value } from "./test-fixtures.js";

const sha = (c: string) => c.repeat(40);

/** Host path evidence bound to one commit, as the delivery verifier records it. */
function evidence(head: string): DeliveryEvidence[] {
  const binding = { sha: head, base_sha: sha("b"), tree_sha: sha("c") };
  return [
    { kind: "commit", details: binding },
    {
      kind: "diff",
      details: {
        role_rule_inventory: {
          version: 1,
          ...binding,
          complete: true,
          changes: [
            {
              path: "apps/server/src/web/project-new.ts",
              category: "ordinary",
              status: "M",
              edits: [],
            },
          ],
        },
      },
    },
  ];
}

/** An awaiting-merge card under the human's automatic-merge switch. */
async function autoMerge() {
  const fixture = await systemMergeFixture();
  const { f } = fixture;
  f.commit(setProjectPreferences(f.state, human, { auto_merge: "on" }, f.io));
  return fixture;
}
type F = Awaited<ReturnType<typeof autoMerge>>["f"];

const openConfirmation = (state: CommandState) =>
  state.decisions.findLast(
    (q) => q.trigger === "merge_confirmation" && q.status === "open",
  ) as Decision;

function passMergeCheck(f: F, completion_id: Delivery["id"]) {
  const identity = {
    card_id: f.card.id,
    completion_id,
    attempt_id: `check-${completion_id}`,
    candidate_sha: sha("d"),
    tree_sha: sha("c"),
  };
  const gate = () => ({
    ...f.state,
    project_settings: { merge_gate_enabled: true },
  });
  for (const status of ["queued", "running"] as const)
    f.commit(recordMergeCheck(gate(), system, { ...identity, status }, f.io));
  f.commit(
    recordMergeCheck(
      gate(),
      system,
      {
        ...identity,
        status: "passed",
        summary: "Passed",
        log_ref: `${identity.attempt_id}.log`,
        checks: [
          { name: "test", status: "passed", exit_code: 0, duration_ms: 1 },
        ],
      },
      f.io,
    ),
  );
}

/** The producer's PM-requested fix Run, woken by the PM comment (C-1043#54). */
function decideFixOnCard(f: F) {
  f.commit(
    postComment(
      f.state,
      human,
      {
        card_id: f.card.id,
        body: "定为本卡修：按审核第 1 条修复后重新预检、提交新交付",
        mentions: [f.coder.id],
      },
      f.io,
    ),
  );
  f.start(
    f.coder,
    f.state.events.findLast((e) => e.type === "comment_posted"),
  );
  const run = f.state.runs.findLast((r) => r.assignment_id === f.coder.id);
  if (run?.status !== "running") throw new Error("Missing fix Run");
  return run;
}

/** submit_delivery from the producer's current Run, without starting another. */
async function deliverFromCurrentRun(f: F, head: string) {
  const p = {
    work_item_id: f.coder.work_item_id as Delivery["work_item_id"],
    kind: "code" as const,
    summary: "Fix",
    subject: { kind: "git_head" as const, value: head },
    requested_verifiers: [f.reviewer.work_item_id as Delivery["work_item_id"]],
  };
  const proof = value(
    await prepareDelivery(f.state, f.actor(f.coder), p, {
      verify: async () => ({ ok: true, value: evidence(head) }),
    }),
  );
  return f.commit(submitDelivery(f.state, f.actor(f.coder), p, proof, f.io));
}

function setReviewIssues(f: F, product: Delivery, issues: ReviewIssue[]) {
  const review = f.state.reviews.find((r) => r.delivery_id === product.id);
  if (!review) throw new Error("Missing product review");
  f.commit({
    ok: true,
    value: {
      data: null,
      changes: [{ collection: "reviews", entity: { ...review, issues } }],
      events: [],
      timeline: [],
      token_requests: [],
    },
  });
  return review;
}

const confirm = (f: F, q: Decision) =>
  systemConfirmMerge(f.state, system, { decision_id: q.id }, f.io);

test("C-1051: C-1043 replay — a fix decided on the card holds the old delivery; the fix is reviewed again before it merges", async () => {
  const { f, q, product, check } = await autoMerge();
  expect(q.decider).toBe("system");
  // The producer Run that delivered is still open: an ordinary wait.
  expect(
    f.state.runs.some(
      (r) => r.assignment_id === f.coder.id && r.status === "running",
    ),
  ).toBe(true);
  check();
  expect(systemMergeBlockers(f.state, q)).toEqual([]);
  // 10:04 PM decides to fix on this card; the producer's Run starts.
  const fixRun = decideFixOnCard(f);
  // 10:07 the merge check passes; the system must not merge the old delivery.
  const blocked = confirm(f, q);
  expect(blocked.ok).toBe(false);
  const reason = `产出项 ${f.coder.work_item_id} 在交付 ${product.id} 之后又有 Run ${fixRun.id} 未结束，等它结束或重新交付后再合并`;
  expect(blocked.ok ? "" : blocked.error.message).toContain(reason);
  expect(systemMergeBlockers(f.state, q)).toContain(reason);
  const waits = value(recordAutomaticMergeWaits(f.state, system, {}, f.io));
  expect(waits.events[0]?.payload).toMatchObject({
    reasons: expect.arrayContaining([reason]),
  });
  // The fix is delivered from that Run while the card awaits merge.
  const fixed = await deliverFromCurrentRun(f, sha("e"));
  expect(f.state.cards[0]?.status).toBe("review");
  const old = f.state.deliveries.find(
    (v) => v.kind === "card_completion" && v.status === "superseded",
  );
  expect(old).toBeDefined();
  expect(
    f.state.events.filter((e) => e.type === "merge_fix_redelivered"),
  ).toMatchObject([
    {
      payload: {
        completion_id: old?.id,
        run_id: fixRun.id,
        work_item_id: f.coder.work_item_id,
      },
    },
  ]);
  const stale = confirm(f, q);
  expect(stale.ok && stale.value.data.status).not.toBe("resolved");
  expect(mergePlan(f.state, f.card.id).ok).toBe(false);
  // Reviewed and completed again; only then the new delivery merges.
  f.review(fixed);
  const completion = await f.deliver("card_completion", fixed.subject.value);
  f.review(completion);
  const next = openConfirmation(f.state);
  expect(next).toMatchObject({
    decider: "system",
    target: { delivery_id: completion.id },
  });
  expect(confirm(f, next).ok).toBe(false);
  passMergeCheck(f, completion.id);
  f.commit(confirm(f, next));
  expect(mergePlan(f.state, f.card.id)).toMatchObject({
    ok: true,
    value: { completion_id: completion.id },
  });
});

test("C-1051: a fix Run that ends without delivering releases the merge unchanged", async () => {
  const { f, q, check } = await autoMerge();
  check();
  const fixRun = decideFixOnCard(f);
  expect(confirm(f, q).ok).toBe(false);
  f.commit(
    finishRun(
      f.state,
      f.actor(f.coder),
      { run_id: fixRun.id, outcome: "completed", summary: "Nothing to fix" },
      f.io,
    ),
  );
  expect(systemMergeBlockers(f.state, q)).toEqual([]);
  f.commit(confirm(f, q));
  expect(mergePlan(f.state, f.card.id).ok).toBe(true);
});

test("C-1051: a delivery while awaiting merge still needs a Run woken after the current delivery", async () => {
  const { f } = await autoMerge();
  // A Run started by hand has no waking event of its own.
  f.start(f.coder);
  await expect(deliverFromCurrentRun(f, sha("e"))).rejects.toThrow(
    "Card is closed or awaiting merge",
  );
  expect(f.state.cards[0]?.status).toBe("awaiting_merge");
});

test("C-1051: an author precheck of a newer commit holds the merge until it ends", async () => {
  const { f, q, product, check } = await autoMerge();
  check();
  const last = f.state.events.at(-1);
  const precheck = {
    attempt_id: "precheck-fix",
    assignment_id: f.coder.id,
    work_item_id: f.coder.work_item_id,
    card_id: f.card.id,
    head_sha: sha("e"),
    status: "running",
    branch: "agent/fix",
    machine_id: "local",
  };
  const at = (seq: number, type: string, status: string) => ({
    id: value(parseEventId(`0000000000000000000001051${seq % 10}`)),
    seq: (last?.seq ?? 0) + seq,
    card_id: f.card.id,
    actor: system,
    type,
    payload: { ...precheck, status },
    created_at: "2026-01-02T00:00:00Z",
  });
  const commitEvent = (e: ReturnType<typeof at>) =>
    f.commit({
      ok: true,
      value: {
        data: null,
        changes: [],
        events: [e as CommandState["events"][number]],
        timeline: [],
        token_requests: [],
      },
    });
  commitEvent(at(1, "precheck_queued", "queued"));
  commitEvent(at(2, "precheck_started", "running"));
  expect(systemMergeBlockers(f.state, q)).toContain(
    `产出项 ${f.coder.work_item_id} 在交付 ${product.id} 之后又有新提交的预检 precheck-fix 未结束`,
  );
  commitEvent(at(3, "precheck_finished", "failed"));
  expect(systemMergeBlockers(f.state, q)).toEqual([]);
});

const major: ReviewIssue = {
  severity: "major",
  description: "页面选的常驻 PM 被命令静默换人",
  must_fix: false,
  impact: "functional",
  pre_existing: false,
  follow_up: { reason: "no_basis" },
};

test("C-1051: a passing review with a major problem waits for PM before the automatic merge", async () => {
  const { f, q, product, check } = await autoMerge();
  const review = setReviewIssues(f, product, [major]);
  check();
  const reason = `审核 ${review.id} 结论为通过但带 major 问题，须 PM Office 或人在合并前核对项「${REVIEW_ISSUE_CHECK_LABEL}」记为已通过后才自动合并`;
  const blocked = confirm(f, q);
  expect(blocked.ok ? "" : blocked.error.message).toContain(reason);
  // PM Ops hears about it at once, not after the 30-minute wait.
  const waits = value(recordAutomaticMergeWaits(f.state, system, {}, f.io));
  expect(waits.events.map((e) => e.type)).toEqual([
    "merge_blocked",
    "merge_blocked_reminded",
  ]);
  expect(waits.timeline.at(-1)?.body).toContain(REVIEW_ISSUE_CHECK_LABEL);
  f.commit({ ok: true, value: waits });
  const record = (status: "pending" | "passed" | "failed") =>
    f.commit(
      updateCard(
        f.state,
        human,
        {
          card_id: f.card.id,
          pre_merge_check: { label: REVIEW_ISSUE_CHECK_LABEL, status },
        },
        f.io,
      ),
    );
  // Pending (still deciding) or failed (fix it here) holds the merge.
  record("pending");
  expect(systemMergeBlockers(f.state, q)).toEqual([
    `${REVIEW_ISSUE_CHECK_LABEL}：待核`,
  ]);
  record("failed");
  expect(systemMergeBlockers(f.state, q)).toEqual([
    `${REVIEW_ISSUE_CHECK_LABEL}：未通过`,
  ]);
  // Passed: PM accepted the problem as a follow-up; the merge goes on.
  record("passed");
  expect(systemMergeBlockers(f.state, q)).toEqual([]);
  f.commit(confirm(f, q));
  expect(mergePlan(f.state, f.card.id).ok).toBe(true);
  // The conclusion speaks only for these deliveries.
  const redelivered = {
    ...product,
    id: "D-999" as Delivery["id"],
    subject: { ...product.subject, value: sha("e") },
    status: "submitted" as const,
  };
  expect(
    effectivePreMergeChecks(f.state.cards[0] ?? f.card, f.state.work_items, [
      ...f.state.deliveries,
      redelivered,
    ]).map((c) => c.label),
  ).not.toContain(REVIEW_ISSUE_CHECK_LABEL);
});

test.each([
  ["minor", { ...major, severity: "minor" as const }],
  ["pre-existing major", { ...major, pre_existing: true }],
])(
  "C-1051: a passing review with only a %s problem merges as before",
  async (_, issue) => {
    const { f, q, product, check } = await autoMerge();
    setReviewIssues(f, product, [issue]);
    check();
    expect(systemMergeBlockers(f.state, q)).toEqual([]);
    f.commit(confirm(f, q));
    expect(mergePlan(f.state, f.card.id).ok).toBe(true);
  },
);

test("C-1051: PM's open 审核问题确认 holds the merge and lets the producer deliver the fix from any Run", async () => {
  const { f, q, check } = await autoMerge();
  check();
  f.commit(
    updateCard(
      f.state,
      human,
      {
        card_id: f.card.id,
        pre_merge_check: { label: REVIEW_ISSUE_CHECK_LABEL, status: "failed" },
      },
      f.io,
    ),
  );
  expect(systemMergeBlockers(f.state, q)).toEqual([
    `${REVIEW_ISSUE_CHECK_LABEL}：未通过`,
  ]);
  // The Run that submitted the completion is still open and was never woken.
  const run = f.state.runs.findLast((r) => r.assignment_id === f.coder.id);
  expect(run?.status).toBe("running");
  await deliverFromCurrentRun(f, sha("e"));
  expect(f.state.cards[0]?.status).toBe("review");
  expect(
    f.state.events.findLast((e) => e.type === "merge_fix_redelivered")?.payload,
  ).toMatchObject({ run_id: run?.id, reason: "review_issue_check" });
  // The conclusion was for the old deliveries only.
  expect(
    effectivePreMergeChecks(
      f.state.cards[0] ?? f.card,
      f.state.work_items,
      f.state.deliveries,
    ),
  ).toEqual([]);
});

test("C-1051: a fix waits for a merge check in flight, with its own reason", async () => {
  const { f, completion } = await autoMerge();
  decideFixOnCard(f);
  f.commit(
    recordMergeCheck(
      { ...f.state, project_settings: { merge_gate_enabled: true } },
      system,
      {
        card_id: f.card.id,
        completion_id: completion.id,
        attempt_id: "in-flight",
        candidate_sha: sha("d"),
        tree_sha: sha("c"),
        status: "queued",
      },
      f.io,
    ),
  );
  await expect(deliverFromCurrentRun(f, sha("e"))).rejects.toThrow(
    "合并检查或合并批次正在进行，等它结束后再提交修复交付",
  );
  expect(f.state.cards[0]?.status).toBe("awaiting_merge");
});

test("C-1051: under the automatic-merge switch an optional verifier's major problem does not hold the merge", async () => {
  const { f, q, product, check } = await autoMerge();
  const review = setReviewIssues(f, product, [major]);
  check();
  const optional = {
    ...f.state,
    work_items: f.state.work_items.map((w) =>
      w.id === review.work_item_id ? { ...w, required: false } : w,
    ),
  };
  expect(systemMergeBlockers(optional, q)).toEqual([]);
});
