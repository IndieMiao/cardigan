import { beforeEach, expect, test } from "vitest";
import type { Actor, Event, JsonValue } from "../entities.js";
import type { ResumeCondition } from "../work-wait.js";
import { reportBlocker, requestHumanAction } from "./coordination.js";
import type { CommandState } from "./core.js";
import { prepareDelivery, submitDelivery } from "./delivery.js";
import { updateCard, updateWorkItem } from "./pm.js";
import { listNeedsYou } from "./queries.js";
import { finishRun, settlePendingRunFinish } from "./runtime.js";
import { stopWorkItemAssignment } from "./stop.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  run as makeRun,
  ports,
  subject,
  value,
} from "./test-fixtures.js";
import { resumeWorkWaits } from "./work-waits.js";

const system: Actor = { kind: "system", project_id: human.project_id };
const work = id("work_item", 1),
  runId = id("run", 1),
  owner = id("assignment", 1);
const base = "a".repeat(40),
  next = "b".repeat(40);
let io = ports(),
  state = fixture();
beforeEach(() => {
  io = ports();
  state = fixture();
});
function event(
  type: string,
  payload: JsonValue,
  eventActor: Actor = system,
  card_id = id("card", 2),
) {
  const e: Event = {
    id: io.ids.nextEventId(),
    seq: io.ids.nextEventSequence(state.project_id, card_id),
    type,
    payload,
    actor: eventActor,
    card_id,
    created_at: io.clock.now(),
  };
  state = { ...state, events: [...state.events, e] };
  return e;
}
function block(resume_when?: ResumeCondition) {
  state = apply(
    state,
    value(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          reason: "Waiting",
          needs: "role",
          ...(resume_when ? { resume_when } : {}),
        },
        io,
      ),
    ),
  );
}
function finish() {
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        { run_id: runId, outcome: "blocked", summary: "Waiting" },
        io,
      ),
    ),
  );
}
function scan(
  baseline?: { branch: string; sha: string },
  precheckFailureLimit?: number,
) {
  const effect = value(
    resumeWorkWaits(
      state,
      system,
      {
        ...(baseline ? { baseline } : {}),
        ...(precheckFailureLimit !== undefined
          ? { precheck_failure_limit: precheckFailureLimit }
          : {}),
      },
      io,
    ),
  );
  state = apply(state, effect);
  return effect;
}
const item = () => state.work_items.find((w) => w.id === work);
const cases: {
  condition: ResumeCondition;
  waiting: () => void;
  settled: () => void;
}[] = [
  {
    condition: { kind: "precheck_finished", target_id: "attempt-1" },
    waiting: () => {
      event("precheck_started", { attempt_id: "attempt-1", status: "running" });
    },
    settled: () => {
      event("precheck_finished", { attempt_id: "attempt-1", status: "failed" });
    },
  },
  {
    condition: { kind: "merge_check_finished", target_id: "attempt-1" },
    waiting: () => {
      event("merge_check_queued", {
        attempt_id: "attempt-1",
        status: "queued",
      });
    },
    settled: () => {
      event("merge_check_finished", {
        attempt_id: "attempt-1",
        status: "passed",
      });
    },
  },
  {
    condition: { kind: "github_run_completed", target_id: "123" },
    waiting: () => {
      event("github_check_dispatch", {
        attempt: "attempt-1",
        externalRun: { run_id: 123 },
        finished: false,
      });
    },
    settled: () => {
      event("github_check_dispatch", {
        attempt: "attempt-1",
        externalRun: { run_id: 123 },
        finished: true,
      });
    },
  },
  {
    condition: { kind: "card_merged", target_id: "C-2" },
    waiting: () => {},
    settled: () => {
      state = {
        ...state,
        cards: state.cards.map((c) =>
          c.id === "C-2" ? { ...c, status: "done" } : c,
        ),
      };
      event("card_merged", { merge_sha: next });
    },
  },
  {
    condition: { kind: "deployment_ready", target_id: next },
    waiting: () => {
      event("host_deployment_recorded", {
        to: next,
        status: "started",
        ready: false,
      });
    },
    settled: () => {
      event("host_deployment_recorded", {
        to: next,
        status: "deployed",
        ready: true,
      });
    },
  },
];
test.each(cases)(
  "$condition.kind resumes once with evidence and a single PM summary",
  ({ condition, waiting, settled }) => {
    waiting();
    block(condition);
    finish();
    expect(scan().data).toEqual([]);
    settled();
    // Serializable state models a process restart without any in-memory waiter.
    state = JSON.parse(JSON.stringify(state)) as CommandState;
    const effect = scan();
    expect(effect.data).toEqual([work]);
    expect(item()).toMatchObject({ status: "in_progress" });
    expect(item()?.reported_blocker).toBeUndefined();
    expect(effect.events.map((e) => e.type)).toEqual([
      "work_item_resume_requested",
      "work_waits_resumed",
    ]);
    expect(effect.events[0]?.payload).toMatchObject({
      condition,
      automatic_wait: true,
      reported_blocker_cleared: true,
    });
    expect(scan().events).toEqual([]);
    state = {
      ...state,
      runs: state.runs.map((r) =>
        r.id === runId ? { ...r, status: "running", outcome: null } : r,
      ),
    };
    block(condition);
    finish();
    expect(item()?.reported_blocker?.auto_resume_disabled).toBe(true);
    // C-874: not resumed again, but PM Ops hears once that it is met.
    const disabled = scan();
    expect(disabled.data).toEqual([]);
    expect(disabled.events.map((e) => [e.type, e.payload])).toEqual([
      [
        "work_item_resume_deferred",
        expect.objectContaining({
          work_item_id: work,
          reason: expect.stringContaining("自动恢复已停用"),
        }),
      ],
    ]);
    expect(item()?.status).toBe("blocked");
    expect(scan().events).toEqual([]);
  },
);

test("unknown conditions, unknown targets, self dependency and cross-project evidence are rejected", () => {
  for (const condition of [
    { kind: "unknown", target_id: "whatever" },
    { kind: "card_merged", target_id: "C-1" },
    { kind: "precheck_finished", target_id: "missing" },
    { kind: "deployment_ready", target_id: "short" },
  ])
    expect(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          reason: "Wait",
          needs: "role",
          resume_when: condition as ResumeCondition,
        },
        io,
      ).ok,
    ).toBe(false);
  event(
    "precheck_started",
    { attempt_id: "foreign" },
    { kind: "system", project_id: "foreign" },
  );
  expect(
    reportBlocker(
      state,
      actor(),
      {
        work_item_id: work,
        reason: "Wait",
        needs: "role",
        resume_when: { kind: "precheck_finished", target_id: "foreign" },
      },
      io,
    ).ok,
  ).toBe(false);
  expect(resumeWorkWaits(state, actor(), {}, io).ok).toBe(false);
  expect(resumeWorkWaits(state, human, {}, io).ok).toBe(false);
});

test("local timeout, untrusted events and cancellation requests cannot settle a GitHub run", () => {
  const c = cases[2];
  if (!c) throw new Error("Missing case");
  c.waiting();
  block(c.condition);
  finish();
  event("precheck_finished", {
    attempt_id: "attempt-1",
    status: "executor_unreachable",
  });
  event("github_check_dispatch", {
    externalRun: { run_id: 123 },
    finished: false,
    cancel_requested: true,
  });
  event(
    "github_check_dispatch",
    { externalRun: { run_id: 123 }, finished: true },
    actor(),
  );
  expect(scan().data).toEqual([]);
});

test("a condition can settle before finish; the live Run is notified in place, no concurrent Run is woken", () => {
  const c = cases[0];
  if (!c) throw new Error("Missing case");
  c.waiting();
  block(c.condition);
  c.settled();
  const effect = scan();
  expect(effect.data).toEqual([work]);
  expect(item()).toMatchObject({ status: "in_progress" });
  expect(item()?.reported_blocker).toBeUndefined();
  expect(effect.events[0]).toMatchObject({
    type: "work_item_resume_requested",
    payload: { active_run_id: runId, reported_blocker_cleared: true },
  });
  expect(effect.events.some((e) => e.type === "run_queued")).toBe(false);
  expect(state.runs.filter((r) => r.assignment_id === owner)).toHaveLength(1);
  finish();
  expect(scan().events).toEqual([]);
});

test.each([
  "hold",
  "human_action",
  "review_limit",
  "suspended",
  "stopped",
  "other_blocker",
])("%s prevents automatic resume without consuming it", (guard) => {
  const c = cases[0];
  if (!c) throw new Error("Missing case");
  c.waiting();
  block(c.condition);
  finish();
  c.settled();
  const before = state;
  if (guard === "hold")
    state = {
      ...state,
      cards: state.cards.map((c) =>
        c.id === "C-1"
          ? {
              ...c,
              hold: {
                reason: "Paused",
                set_at: io.clock.now(),
                set_by: "human",
                resume_condition: "PM resumes",
              },
            }
          : c,
      ),
    };
  if (guard === "human_action")
    state = {
      ...state,
      human_actions: [
        {
          id: id("human_action", 1),
          key: id("human_action", 1),
          requested_by: "human",
          instructions: "Connect",
          why_human: "Account",
          expected_return: "Connected",
          blocks_merge: true,
          prerequisite: "external_account",
          blocked_work_items: [work],
          status: "open",
        },
      ],
    };
  if (guard === "review_limit")
    state = {
      ...state,
      reviews: [
        {
          id: id("review", 1),
          work_item_id: work,
          run_id: runId,
          delivery_id: id("delivery", 1),
          target_sha: base,
          kind: "code",
          verdict: "reject",
          blocking: true,
          recheck_required: true,
          issues: [],
          attachments: [],
        },
      ],
      work_items: state.work_items.map((w) =>
        w.id === work
          ? {
              ...w,
              kind: "verify",
              status: "blocked",
              max_review_rounds: 1,
              review_plan_target: id("decision", 1),
            }
          : w,
      ),
    };
  if (guard === "suspended")
    state = {
      ...state,
      assignments: state.assignments.map((a) =>
        a.id === owner ? { ...a, status: "suspended" } : a,
      ),
    };
  if (guard === "stopped")
    event("assignment_stopped", { assignment_id: owner }, human, id("card", 1));
  if (guard === "other_blocker")
    state = {
      ...state,
      decisions: [
        {
          id: id("decision", 1),
          kind: "choose",
          key: id("decision", 1),
          doc_refs: [],
          question: "Wait",
          context: "Wait",
          options: [],
          recommended: "",
          affected_cards: [],
          affected_work_items: [work],
          blocking: true,
          decider: "human",
          status: "open",
          raised_by: "human",
        },
      ],
    };
  const blocked = scan();
  expect(blocked.data).toEqual([]);
  const reasons: Record<string, string> = {
    hold: "卡片已暂停",
    human_action: "合并前置操作 H-1 尚未完成",
    review_limit: "审核轮数已达上限",
    suspended: "指派未激活",
    stopped: "指派已被人工停止",
    other_blocker: "拍板 Q-1 尚未解决",
  };
  expect(blocked.events).toMatchObject([
    {
      type: "work_item_resume_deferred",
      payload: { work_item_id: work, reason: reasons[guard] },
    },
  ]);
  expect(blocked.timeline[0]?.body).toContain(reasons[guard]);
  expect(item()?.reported_blocker).toBeDefined();
  expect(pmQueue()).toMatchObject([
    { work_item_id: work, reason: reasons[guard] },
  ]);
  expect(scan().events).toEqual([]);
  state = { ...before, events: state.events };
  if (guard === "stopped")
    event("run_dispatched", { assignment_id: owner }, system, id("card", 1));
  expect(scan().data).toEqual([work]);
  expect(pmQueue()).toEqual([]);
});

test("resolved decision resumes, revoked/provisional does not", () => {
  state = {
    ...state,
    decisions: [
      {
        id: id("decision", 1),
        kind: "choose",
        key: id("decision", 1),
        doc_refs: [],
        question: "Wait",
        context: "Wait",
        options: [],
        recommended: "",
        affected_cards: [],
        affected_work_items: [work],
        blocking: true,
        decider: "human",
        status: "provisional",
        raised_by: "human",
      },
    ],
  };
  block({ kind: "decision_resolved", target_id: "Q-1" });
  finish();
  expect(scan().data).toEqual([]);
  state = {
    ...state,
    decisions: state.decisions.map((q) => ({ ...q, status: "resolved" })),
  };
  expect(scan().data).toEqual([work]);
});

function baselineWait() {
  state = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === owner ? { ...a, base_sha: base } : a,
    ),
  };
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        {
          run_id: runId,
          outcome: "completed",
          summary: "Waiting baseline",
          wait_for: { kind: "baseline_updated" },
        },
        io,
      ),
    ),
  );
}
test("explicit baseline wait preserves business status and wakes once only for the matching branch", () => {
  baselineWait();
  expect(item()?.status).toBe("in_progress");
  expect(scan().data).toEqual([]);
  expect(scan({ branch: "main", sha: base }).data).toEqual([]);
  expect(scan({ branch: "other", sha: next }).data).toEqual([]);
  expect(scan({ branch: "main", sha: next }).data).toEqual([work]);
  expect(
    state.runs.find((r) => r.id === runId)?.wait_for?.resumed_by,
  ).toBeDefined();
  expect(scan({ branch: "main", sha: next }).events).toEqual([]);
});
test("plain finish and unstructured blockers keep old behavior", () => {
  block();
  finish();
  event("card_merged", {});
  expect(scan({ branch: "main", sha: next }).data).toEqual([]);
  expect(item()?.status).toBe("blocked");
  state = fixture();
  finish();
  expect(scan({ branch: "main", sha: next }).data).toEqual([]);
});
test("explicit deployment wait rejects failed deployment and accepts ready deployment", () => {
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        {
          run_id: runId,
          outcome: "blocked",
          summary: "Waiting deployment",
          wait_for: { kind: "deployment_ready", target_id: next },
        },
        io,
      ),
    ),
  );
  event("host_deployment_recorded", {
    to: next,
    status: "failed",
    ready: true,
  });
  expect(scan().data).toEqual([]);
  event("host_deployment_recorded", {
    to: next,
    status: "deployed",
    ready: true,
  });
  expect(scan().data).toEqual([work]);
});
test("disconnected finish keeps the waiting condition through authenticated settlement", () => {
  const ref = {
    machine_id: "local",
    runtime_machine: "local",
    terminal_ref: "terminal",
    agent_name: "fixture",
  };
  state = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === owner
        ? { ...a, base_sha: base, runtime_state: "unknown", runtime_ref: ref }
        : a,
    ),
    runs: state.runs.map((r) =>
      r.id === runId ? { ...r, status: "unknown" } : r,
    ),
  };
  const token = {
    id: "current-token",
    project_id: state.project_id,
    assignment_id: owner,
    role_version: 1,
    allowed_tools: ["finish_run" as const],
    revoked_at: null,
  };
  const request = {
    run_id: runId,
    outcome: "completed" as const,
    summary: "Wait",
    wait_for: { kind: "baseline_updated" as const },
  };
  state = apply(
    state,
    value(finishRun(state, actor(), request, { ...io, run_token: token })),
  );
  expect(scan({ branch: "main", sha: next }).data).toEqual([]);
  state = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === owner ? { ...a, runtime_state: "running" } : a,
    ),
    runs: state.runs.map((r) =>
      r.id === runId ? { ...r, status: "running" } : r,
    ),
  };
  state = apply(
    state,
    value(
      settlePendingRunFinish(
        state,
        system,
        { run_id: runId, runtime_ref: ref },
        { ...io, run_token: token },
      ),
    ),
  );
  expect(scan({ branch: "main", sha: next }).data).toEqual([work]);
});

test.each([false, true])(
  "a new blocker after automatic wake goes to PM even with a changed condition/recovered trigger (%s)",
  (recovered) => {
    baselineWait();
    const resumed = scan({ branch: "main", sha: next });
    const trigger = recovered
      ? event("run_preparation_recovered", {})
      : resumed.events[0];
    if (!trigger) throw new Error("Missing automatic wake");
    state = {
      ...state,
      runs: state.runs.map((r) =>
        r.id === runId
          ? { ...r, status: "running", trigger_event_id: trigger.id }
          : r,
      ),
    };
    block({ kind: "deployment_ready", target_id: next });
    finish();
    event("host_deployment_recorded", {
      to: next,
      status: "deployed",
      ready: true,
    });
    expect(item()?.reported_blocker?.auto_resume_disabled).toBe(true);
    expect(scan().data).toEqual([]);
  },
);

function pmQueue() {
  const pmState = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.scope === "standing" ? { ...a, standing_mode: "ops" as const } : a,
    ),
  };
  return value(listNeedsYou(pmState, actor(4, "pm"), io.clock)).data.pm_queue
    ?.deferred_resumes;
}

test.each(["automatic", "pm"])(
  "C-549 W-1831: manual assignment → author blocked → same precheck passes → %s recovery",
  (mode) => {
    const pm = actor(4, "pm");
    const update = (
      fields: { manual_assign: true } | { status: "in_progress" },
    ) => {
      const effect = value(
        updateWorkItem(state, pm, { work_item_id: work, ...fields }, io),
      );
      state = apply(state, effect);
      return effect;
    };
    update({ manual_assign: true }); // C-549 seq 882; resolving Q-1107 did not clear this flag.
    const condition = {
      kind: "precheck_finished" as const,
      target_id: "06H036DS4QSPB81KST6EHECM0W",
    };
    authorCheck(condition.target_id, "queued");
    block(condition); // seq 1020
    finish();
    expect(scan().events).toEqual([]);
    const passed = authorCheck(condition.target_id, "passed"); // seq 1026
    if (mode === "automatic") {
      expect(scan().events[0]).toMatchObject({
        type: "work_item_resume_requested",
        payload: { condition, evidence: passed.id, assignment_id: owner },
      });
    } else {
      const resumed = update({ status: "in_progress" }); // seq 1034, before the next maintenance tick
      expect(resumed.events).toMatchObject([
        { type: "work_item_updated" },
        {
          type: "run_queued",
          payload: {
            assignment_id: owner,
            trigger_event_id: resumed.events[0]?.id,
          },
        },
      ]);
      update({ status: "in_progress" });
      expect(
        state.runs.filter(
          (r) => r.assignment_id === owner && r.status === "queued",
        ),
      ).toHaveLength(1);
    }
    expect(item()).toMatchObject({
      status: "in_progress",
      manual_assign: true,
      assignment_id: owner,
    });
    expect(scan().events).toEqual([]);
  },
);

test("confirming one blocker cannot bypass another; PM sees one reason until work resumes", () => {
  const pm = actor(4, "pm");
  const condition = { kind: "precheck_finished" as const, target_id: "check" };
  authorCheck("check", "queued");
  block(condition);
  finish();
  state = {
    ...state,
    human_actions: [
      {
        id: id("human_action", 1),
        key: id("human_action", 1),
        requested_by: "human",
        instructions: "Connect",
        why_human: "Account",
        expected_return: "Connected",
        blocks_merge: true,
        prerequisite: "credential",
        blocked_work_items: [work],
        status: "open",
      },
    ],
  };
  const update = () => {
    const result = value(
      updateWorkItem(
        state,
        pm,
        { work_item_id: work, status: "in_progress" },
        io,
      ),
    );
    state = apply(state, result);
    return result;
  };
  expect(update().events.map((e) => e.type)).toEqual([
    "work_item_updated",
    "work_item_resume_deferred",
  ]);
  expect(item()?.status).toBe("blocked");
  expect(update().events).toEqual([]);
  expect(pmQueue()).toMatchObject([
    { work_item_id: work, reason: "合并前置操作 H-1 尚未完成" },
  ]);
  state = { ...state, human_actions: [] };
  expect(update().events.some((e) => e.type === "run_queued")).toBe(true);
  expect(pmQueue()).toEqual([]);
});

function pmUpdate(
  fields: Pick<
    Parameters<typeof updateWorkItem>[2],
    "status" | "manual_assign"
  >,
) {
  const effect = value(
    updateWorkItem(
      state,
      actor(4, "pm"),
      { work_item_id: work, ...fields },
      io,
    ),
  );
  state = apply(state, effect);
  return effect;
}
function blockForDeployment() {
  block({ kind: "deployment_ready", target_id: next });
  finish();
}
function deploymentReady() {
  event("host_deployment_recorded", {
    to: next,
    status: "deployed",
    ready: true,
  });
}

test("a human stop survives both automatic and PM resume; only an actual restart clears its notice", () => {
  pmUpdate({ manual_assign: true });
  blockForDeployment();
  deploymentReady();
  state = apply(
    state,
    value(
      stopWorkItemAssignment(
        state,
        human,
        { assignment_id: owner, reason: "Investigating" },
        io,
      ),
    ),
  );
  expect(scan().events).toMatchObject([
    {
      type: "work_item_resume_deferred",
      payload: { reason: "指派已被人工停止" },
    },
  ]);
  expect(pmUpdate({ status: "in_progress" }).events.map((e) => e.type)).toEqual(
    ["work_item_updated"],
  );
  expect(
    state.runs.filter(
      (r) => r.assignment_id === owner && r.status === "queued",
    ),
  ).toHaveLength(0);
  expect(scan().events).toEqual([]);
  // A queue receipt is not proof that the human has successfully restarted it.
  event("run_queued", { assignment_id: owner }, human, id("card", 1));
  expect(pmQueue()).toMatchObject([
    { work_item_id: work, reason: "指派已被人工停止" },
  ]);
  event("run_dispatched", { assignment_id: owner }, system, id("card", 1));
  expect(pmQueue()).toEqual([]);
});

test("cancelling a held card retires its wait across rescans, restart and a title edit", () => {
  const card_id = id("card", 1);
  blockForDeployment();
  state = apply(
    state,
    value(
      updateCard(
        state,
        human,
        { card_id, hold: { reason: "Paused", resume_condition: "PM clears" } },
        io,
      ),
    ),
  );
  deploymentReady();
  expect(scan().events).toMatchObject([{ type: "work_item_resume_deferred" }]);
  expect(pmQueue()).toHaveLength(1);
  state = apply(
    state,
    value(updateCard(state, human, { card_id, status: "cancelled" }, io)),
  );
  expect(item()?.status).toBe("cancelled");
  expect(pmQueue()).toEqual([]);
  expect(scan().events).toEqual([]);
  state = apply(
    state,
    value(updateCard(state, human, { card_id, title: "Archive" }, io)),
  );
  state = JSON.parse(JSON.stringify(state)) as CommandState;
  expect(scan().events).toEqual([]);
  expect(pmQueue()).toEqual([]);
  expect(
    state.events.filter((e) => e.type === "work_item_resume_deferred"),
  ).toHaveLength(1);
});

test.each([false, true])(
  "a blocked compound resume records one reason and applies no fields (reported=%s)",
  (reported) => {
    pmUpdate({ manual_assign: true });
    if (reported) blockForDeployment();
    const requested = value(
      requestHumanAction(
        state,
        actor(4, "pm"),
        {
          card_id: id("card", 1),
          instructions: "Connect",
          why_human: "Account",
          expected_return: "Connected",
          blocked_work_items: [work],
          blocks_merge: true,
          prerequisite: "credential",
        },
        io,
      ),
    );
    state = apply(state, requested);
    const before = item();
    expect(before).toMatchObject({ manual_assign: true, status: "blocked" });
    const attempt = () =>
      pmUpdate({ status: "in_progress", manual_assign: false });
    const reason = `合并前置操作 ${requested.data.id} 尚未完成`;
    const deferred = attempt();
    expect(deferred.events).toMatchObject([
      { type: "work_item_resume_deferred", payload: { reason } },
    ]);
    expect(deferred.timeline[0]?.body).toContain(reason);
    expect(attempt().events).toEqual([]);
    expect(item()).toEqual(before);
    expect(pmQueue()).toMatchObject([{ work_item_id: work, reason }]);
  },
);

function authorCheck(attempt: string, status: string, head = base) {
  return event(
    status === "queued" ? "precheck_queued" : "precheck_finished",
    {
      card_id: id("card", 1),
      assignment_id: owner,
      work_item_id: work,
      head_sha: head,
      attempt_id: attempt,
      status,
    },
    system,
    id("card", 1),
  );
}
function runningAgain() {
  state = {
    ...state,
    runs: state.runs.map((r) =>
      r.id === runId ? { ...r, status: "running", outcome: null } : r,
    ),
  };
}

test("successive author precheck attempts resume and wake independently without an intervening delivery", () => {
  for (const [n, status] of [
    "failed",
    "interrupted",
    "passed",
    "environment_failed",
  ].entries()) {
    const condition = {
      kind: "precheck_finished" as const,
      target_id: `check-${n}`,
    };
    authorCheck(condition.target_id, "queued");
    block(condition);
    expect(item()?.reported_blocker?.auto_resume_disabled).toBeUndefined();
    if (n === 2) {
      // An already persisted C-414 one-shot denial is not a manual stop.
      state = {
        ...state,
        work_items: state.work_items.map((w) =>
          w.id === work && w.reported_blocker
            ? {
                ...w,
                reported_blocker: {
                  ...w.reported_blocker,
                  auto_resume_disabled: true,
                },
              }
            : w,
        ),
      };
    }
    finish();
    expect(scan().events).toEqual([]);
    const terminal = authorCheck(condition.target_id, status);
    const effect = scan();
    expect(item()?.status).toBe("in_progress");
    expect(item()?.reported_blocker).toBeUndefined();
    expect(effect.events[0]).toMatchObject({
      type: "work_item_resume_requested",
      payload: { condition, evidence: terminal.id, assignment_id: owner },
    });
    expect(effect.timeline[0]?.body).toContain(condition.target_id);
    expect(scan().events).toEqual([]);
    runningAgain();
  }
  block({ kind: "precheck_finished", target_id: "check-3" });
  expect(item()?.reported_blocker?.auto_resume_disabled).toBe(true);
  finish();
  expect(scan().events).toEqual([]);
});

test.each([true, false])(
  "same HEAD failure loop goes to PM whether the second result preceded the report (%s)",
  (alreadyFinished) => {
    for (const [i, head] of [base, next, next].entries()) {
      const target_id = `failed-${i}`;
      authorCheck(target_id, "queued", head);
      if (alreadyFinished) authorCheck(target_id, "failed", head);
      block({ kind: "precheck_finished", target_id });
      finish();
      if (!alreadyFinished) authorCheck(target_id, "failed", head);
      const effect = scan();
      if (i < 2) {
        expect(effect.data).toEqual([work]); // Changed HEAD is progress.
        runningAgain();
      } else {
        expect(effect.data).toEqual([]);
        expect(item()).toMatchObject({
          status: "blocked",
          reported_blocker: { auto_resume_disabled: true },
        });
        expect(
          state.events.filter(
            (e) =>
              e.type === "precheck_wait_escalated" ||
              (e.type === "blocker_reported" &&
                (e.payload as Record<string, unknown>).auto_resume_disabled ===
                  true),
          ),
        ).toHaveLength(1);
        expect(scan().events).toEqual([]);
      }
    }
  },
);

test("a configured failure limit counts distinct attempts for the same HEAD", () => {
  for (const n of [1, 2, 3]) {
    const target_id = `attempt-${n}`;
    authorCheck(target_id, "failed");
    block({ kind: "precheck_finished", target_id });
    finish();
    const effect = scan(undefined, 3);
    if (n < 3) {
      expect(effect.data).toEqual([work]);
      runningAgain();
    } else
      expect(effect.events[0]).toMatchObject({
        type: "precheck_wait_escalated",
        payload: { limit: 3, attempt_id: target_id },
      });
  }
});

test.each([
  ["timed_out", "timed_out"],
  ["environment_failed", "environment_failed"],
  ["executor_unreachable", "executor_unreachable"],
  ["failed", "timed_out"],
])(
  "same HEAD: %s followed by %s escalates once instead of waking again",
  (first, second) => {
    for (const [i, status] of [first, second].entries()) {
      const target_id = `attempt-${i}`;
      authorCheck(target_id, "queued");
      block({ kind: "precheck_finished", target_id });
      finish();
      const result = authorCheck(target_id, status);
      const effect = scan();
      if (i === 0) {
        expect(effect.data).toEqual([work]);
        runningAgain();
      } else {
        expect(effect.data).toEqual([]);
        expect(effect.events).toMatchObject([
          {
            type: "precheck_wait_escalated",
            payload: { attempt_id: target_id, evidence: result.id },
          },
        ]);
        expect(item()?.status).toBe("blocked");
        expect(scan().events).toEqual([]);
      }
    }
  },
);

test.each(["interrupted", "candidate_conflict"])(
  "%s does not count towards the next ordinary failure",
  (kind) => {
    event(
      "precheck_finished",
      {
        card_id: id("card", 1),
        assignment_id: owner,
        work_item_id: work,
        head_sha: base,
        attempt_id: "first",
        ...(kind === "candidate_conflict"
          ? { status: "environment_failed", failure_kind: "candidate_conflict" }
          : { status: "interrupted" }),
      },
      system,
      id("card", 1),
    );
    authorCheck("next", "environment_failed");
    block({ kind: "precheck_finished", target_id: "next" });
    finish();
    expect(scan().data).toEqual([work]);
  },
);

test("a direct delivery cannot clear a blocker registered again after consuming the passed attempt", async () => {
  state = {
    ...state,
    cards: state.cards.map((c) => ({ ...c, flow_version: 3 })),
    project_settings: { merge_gate_enabled: true },
  };
  const condition = {
    kind: "precheck_finished" as const,
    target_id: "passed-attempt",
  };
  authorCheck(condition.target_id, "queued");
  block(condition);
  finish();
  authorCheck(condition.target_id, "passed");
  expect(scan().data).toEqual([work]);
  state = { ...state, runs: [...state.runs, makeRun(4, 1)] };
  block(condition);
  expect(item()?.reported_blocker?.auto_resume_disabled).toBe(true);
  const params = {
    work_item_id: work,
    kind: "code" as const,
    summary: "Ready",
    subject,
    requested_verifiers: [id("work_item", 2)],
  };
  const receipt = value(
    await prepareDelivery(state, actor(), params, {
      verify: async () => ({ ok: true, value: [] }),
    }),
  );
  expect(submitDelivery(state, actor(), params, receipt, io)).toMatchObject({
    ok: false,
    error: { code: "illegal_transition" },
  });
});
