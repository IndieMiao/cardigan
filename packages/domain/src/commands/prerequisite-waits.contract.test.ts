import { beforeEach, expect, test } from "vitest";
import type { Actor, Event, JsonValue, WorkItem } from "../entities.js";
import { postComment, reportBlocker } from "./coordination.js";
import type { CommandState } from "./core.js";
import {
  DECLARED_WAIT_STALLED,
  remindDeclaredWaits,
} from "./declared-waits.js";
import { finishRun } from "./runtime.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  now,
  ports,
  value,
} from "./test-fixtures.js";
import { baselineWaitBranches, resumeWorkWaits } from "./work-waits.js";

/**
 * C-978 contract (SEN-C-692): a producer that waits for a prerequisite card
 * or for its card's own baseline branch is woken once by the system with an
 * event on its card (§4.5 inv. 10: never by its own Run, no state change for
 * a delivered producer), and a wait declared only in a comment reaches PM Ops
 * once the prerequisite merged and nothing moved.
 */
const system: Actor = { kind: "system", project_id: human.project_id };
const work = id("work_item", 1);
const owner = id("assignment", 1);
const runId = id("run", 1);
const prerequisite = id("card", 2);
const base = "a".repeat(40);
const next = "b".repeat(40);
let io = ports();
let state = fixture();

function setItem(patch: Partial<WorkItem>) {
  state = {
    ...state,
    work_items: state.work_items.map((w) =>
      w.id === work ? ({ ...w, ...patch } as WorkItem) : w,
    ),
  };
}
beforeEach(() => {
  io = ports();
  state = fixture();
  state = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === owner ? { ...a, base_sha: base } : a,
    ),
  };
});
const item = () => state.work_items.find((w) => w.id === work) as WorkItem;
const at = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
function clockAt(iso: string) {
  io = { ...io, clock: { now: () => iso } };
}
function event(type: string, payload: JsonValue, card_id = prerequisite) {
  const e: Event = {
    id: io.ids.nextEventId(),
    seq: io.ids.nextEventSequence(state.project_id, card_id),
    type,
    payload,
    actor: system,
    card_id,
    created_at: io.clock.now(),
  };
  state = { ...state, events: [...state.events, e] };
  return e;
}
function merge() {
  state = {
    ...state,
    cards: state.cards.map((c) =>
      c.id === prerequisite ? { ...c, status: "done" } : c,
    ),
  };
  return event("card_merged", { merge_sha: next });
}
function endRun() {
  state = {
    ...state,
    runs: state.runs.map((r) =>
      r.id === runId
        ? { ...r, status: "completed", outcome: "completed", finished_at: now }
        : r,
    ),
  };
}
function scan(p: Parameters<typeof resumeWorkWaits>[2] = {}) {
  const effect = value(resumeWorkWaits(state, system, p, io));
  state = apply(state, effect);
  return effect;
}
const types = (e: { events: readonly { type: string }[] }) =>
  e.events.map((x) => x.type);

test.each(["delivered", "accepted"] as const)(
  "a %s producer registers card_merged through report_blocker and is woken once when it merges",
  (status) => {
    setItem({ status });
    const registered = value(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          reason: "最后一版等 C-2 合入后再交",
          needs: "role",
          resume_when: { kind: "card_merged", target_id: prerequisite },
        },
        io,
      ),
    );
    state = apply(state, registered);
    expect(registered.data.guidance).toContain("条件满足后系统自动唤起一次");
    expect(item()).toMatchObject({
      status,
      standby_wait: {
        condition: { kind: "card_merged", target_id: prerequisite },
        registered_by: `assignment:${owner}`,
      },
    });
    endRun();
    expect(scan().data).toEqual([]);
    const merged = merge();
    const woken = scan();
    expect(woken.data).toEqual([work]);
    expect(item().status).toBe(status);
    expect(item().standby_wait).toBeUndefined();
    expect(woken.events[0]).toMatchObject({
      type: "work_item_resume_requested",
      card_id: id("card", 1),
      actor: system,
      payload: {
        work_item_id: work,
        assignment_id: owner,
        automatic_wait: true,
        standby: true,
        condition: { kind: "card_merged", target_id: prerequisite },
        evidence: merged.id,
      },
    });
    // The card timeline says who was woken and why.
    expect(woken.timeline[0]?.card_id).toBe(id("card", 1));
    expect(woken.timeline[0]?.body).toContain(`${prerequisite} 已合入`);
    expect(woken.timeline[0]?.body).toContain(owner);
    expect(scan().data).toEqual([]);
  },
);

test("finish_run.wait_for card_merged works on a delivered and on an in-progress producer", () => {
  setItem({ status: "delivered" });
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        {
          run_id: runId,
          outcome: "completed",
          summary: "等 C-2 合入",
          wait_for: { kind: "card_merged", target_id: prerequisite },
        },
        io,
      ),
    ),
  );
  expect(item().standby_wait?.condition).toEqual({
    kind: "card_merged",
    target_id: prerequisite,
  });
  merge();
  expect(scan().data).toEqual([work]);

  state = fixture();
  io = ports();
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        {
          run_id: runId,
          outcome: "blocked",
          summary: "等 C-2 合入",
          wait_for: { kind: "card_merged", target_id: prerequisite },
        },
        io,
      ),
    ),
  );
  expect(state.runs.find((r) => r.id === runId)?.wait_for?.condition).toEqual({
    kind: "card_merged",
    target_id: prerequisite,
  });
  expect(scan().data).toEqual([]);
  merge();
  const woken = scan();
  expect(woken.data).toEqual([work]);
  expect(woken.events[0]?.payload).toMatchObject({
    condition: { kind: "card_merged", target_id: prerequisite },
  });
});

test("card_merged must name another existing card of this project", () => {
  setItem({ status: "delivered" });
  for (const target_id of ["C-1", "C-999"])
    expect(
      finishRun(
        state,
        actor(),
        {
          run_id: runId,
          outcome: "completed",
          summary: "x",
          wait_for: { kind: "card_merged", target_id },
        },
        io,
      ),
    ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
});

test("a cancelled prerequisite goes to PM once instead of waiting silently", () => {
  setItem({ status: "delivered" });
  state = apply(
    state,
    value(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          reason: "等 C-2",
          needs: "role",
          resume_when: { kind: "card_merged", target_id: prerequisite },
        },
        io,
      ),
    ),
  );
  endRun();
  state = {
    ...state,
    cards: state.cards.map((c) =>
      c.id === prerequisite ? { ...c, status: "cancelled" } : c,
    ),
  };
  const first = scan();
  expect(first.data).toEqual([]);
  expect(types(first)).toEqual(["work_item_resume_deferred"]);
  expect(first.events[0]?.payload).toMatchObject({
    work_item_id: work,
    standby: true,
  });
  expect(
    String(
      first.events[0]?.payload &&
        (first.events[0].payload as { reason: string }).reason,
    ),
  ).toContain("已取消");
  expect(types(scan())).toEqual([]);
});

/** SEN-C-692: the card's own baseline is not the project's registered one. */
function onBranch(branch: string) {
  state = {
    ...state,
    cards: state.cards.map((c) =>
      c.id === id("card", 1) ? { ...c, base_branch: branch } : c,
    ),
  };
}

test("a baseline wait on a card branch is compared with that branch, not the project's", () => {
  onBranch("integration/dynamicfarm");
  setItem({ status: "delivered" });
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        {
          run_id: runId,
          outcome: "completed",
          summary: "等基线更新",
          wait_for: { kind: "baseline_updated" },
        },
        io,
      ),
    ),
  );
  expect(item().standby_wait?.condition).toEqual({
    kind: "baseline_updated",
    target_id: base,
  });
  expect([...baselineWaitBranches(state)]).toEqual(["integration/dynamicfarm"]);
  // The project's registered branch moving never answers this wait...
  expect(scan({ baseline: { branch: "farm-dev", sha: next } }).data).toEqual(
    [],
  );
  // ...nor does its own branch at the registered commit.
  expect(
    scan({
      baseline: { branch: "farm-dev", sha: next },
      branch_baselines: [{ branch: "integration/dynamicfarm", sha: base }],
    }).data,
  ).toEqual([]);
  const woken = scan({
    baseline: { branch: "farm-dev", sha: next },
    branch_baselines: [{ branch: "integration/dynamicfarm", sha: next }],
  });
  expect(woken.data).toEqual([work]);
  expect(woken.events[0]?.payload).toMatchObject({
    standby: true,
    condition: { kind: "baseline_updated", target_id: base },
    evidence: next,
  });
});

test("a blocker baseline wait on a card branch is resumed from that branch's tip", () => {
  onBranch("integration/dynamicfarm");
  state = apply(
    state,
    value(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          reason: "需要新基线",
          needs: "role",
          resume_when: { kind: "baseline_updated", target_id: base },
        },
        io,
      ),
    ),
  );
  endRun();
  expect(item().status).toBe("blocked");
  expect(scan({ baseline: { branch: "main", sha: next } }).data).toEqual([]);
  const woken = scan({
    branch_baselines: [{ branch: "integration/dynamicfarm", sha: next }],
  });
  expect(woken.data).toEqual([work]);
  expect(item().status).toBe("in_progress");
});

function comment(body: string, author = actor()) {
  state = apply(
    state,
    value(postComment(state, author, { card_id: id("card", 1), body }, io)),
  );
  return state.timeline.at(-1);
}
function patrol(stallMs?: number) {
  const effect = value(remindDeclaredWaits(state, system, io, stallMs));
  state = apply(state, effect);
  return effect;
}

test("a wait declared only in a comment reaches PM Ops once after the prerequisite merged and nothing moved", () => {
  setItem({ status: "delivered" });
  const said = comment("代码审核已过；最后一版要等 C-2 合入后再交。");
  endRun();
  clockAt(at(60_000));
  merge();
  // Not yet overdue.
  clockAt(at(30 * 60_000));
  expect(types(patrol())).toEqual([]);
  clockAt(at(61 * 60_000 + 60_000));
  const reminded = patrol();
  expect(types(reminded)).toEqual([DECLARED_WAIT_STALLED]);
  expect(reminded.events[0]).toMatchObject({
    card_id: id("card", 1),
    actor: system,
    payload: {
      work_item_id: work,
      assignment_id: owner,
      target: prerequisite,
      comment_id: said?.id,
    },
  });
  expect(reminded.timeline[0]?.body).toContain(owner);
  expect(reminded.timeline[0]?.body).toContain("card_merged");
  // Once per work item and prerequisite.
  expect(types(patrol())).toEqual([]);
});

test("the comment patrol stays quiet when the wait is registered, answered or not a wait", () => {
  setItem({ status: "delivered" });
  comment("等 C-2 合入后再交");
  endRun();
  clockAt(at(60_000));
  merge();
  clockAt(at(3 * 60 * 60_000));
  const before = state;
  // A new Run since the merge: the owner is moving.
  state = {
    ...state,
    runs: state.runs.map((r) =>
      r.id === runId ? { ...r, started_at: at(2 * 60 * 60_000) } : r,
    ),
  };
  expect(types(patrol())).toEqual([]);
  // A Run still going.
  state = {
    ...before,
    runs: before.runs.map((r) =>
      r.id === runId ? { ...r, status: "running", outcome: null } : r,
    ),
  };
  expect(types(patrol())).toEqual([]);
  // A registered standby wait is the system's to resume.
  state = before;
  setItem({
    standby_wait: {
      reason: "x",
      registered_by: `assignment:${owner}`,
      registered_at: now,
      condition: { kind: "card_merged", target_id: prerequisite },
    },
  });
  expect(types(patrol())).toEqual([]);
  // Merged before the comment: not a wait.
  state = fixture();
  io = ports();
  setItem({ status: "delivered" });
  endRun();
  merge();
  clockAt(at(60_000));
  comment("C-2 合入后再交");
  clockAt(at(3 * 60 * 60_000));
  expect(types(patrol())).toEqual([]);
  // Mentioning the card without waiting language.
  state = fixture();
  io = ports();
  setItem({ status: "delivered" });
  comment("参考 C-2 的实现");
  endRun();
  clockAt(at(60_000));
  merge();
  clockAt(at(3 * 60 * 60_000));
  expect(types(patrol())).toEqual([]);
});

test("baselineWaitBranches lists the project branch as undefined and card branches by name", () => {
  const empty: CommandState = fixture();
  expect(baselineWaitBranches(empty).size).toBe(0);
  setItem({
    status: "delivered",
    standby_wait: {
      reason: "x",
      registered_by: `assignment:${owner}`,
      registered_at: now,
      condition: { kind: "baseline_updated", target_id: base },
    },
  });
  expect([...baselineWaitBranches(state)]).toEqual(["main"]);
});
