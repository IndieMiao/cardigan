import { beforeEach, expect, test } from "vitest";
import type { Actor, Event } from "../entities.js";
import type { RunId } from "../ids.js";
import { reportBlocker } from "./coordination.js";
import type { CommandState } from "./core.js";
import { finishRun } from "./runtime.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  run as makeRun,
  ports,
  value,
} from "./test-fixtures.js";
import { resumeWorkWaits } from "./work-waits.js";

// C-1080 (KES-C-68 / H-19): the mainline advances twice within one
// Assignment; each advance fails the author's precheck. The registered
// `base_sha` never moves when the worktree is reused, so the second wait must
// not read as the already-consumed first one.
const system: Actor = { kind: "system", project_id: human.project_id };
const work = id("work_item", 1),
  owner = id("assignment", 1),
  first = id("run", 1);
const b0 = "a".repeat(40),
  b1 = "b".repeat(40),
  b2 = "d".repeat(40),
  b3 = "e".repeat(40),
  head = "c".repeat(40);
let state: CommandState = fixture(),
  io = ports(),
  attempts = 0,
  runs = 4;
beforeEach(() => {
  state = fixture();
  io = ports();
  attempts = 0;
  runs = 4;
  state = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === owner ? { ...a, base_sha: b0 } : a,
    ),
  };
});

/** A trusted, finished author precheck that failed its tests on `base`. */
function precheckFailed(base: string, who: Actor = system) {
  attempts += 1;
  const e: Event = {
    id: io.ids.nextEventId(),
    seq: io.ids.nextEventSequence(state.project_id, id("card", 1)),
    card_id: id("card", 1),
    type: "precheck_finished",
    actor: who,
    payload: {
      attempt_id: `pre-${attempts}`,
      card_id: id("card", 1),
      work_item_id: work,
      assignment_id: owner,
      head_sha: head,
      base_sha: base,
      candidate_sha: "f".repeat(40),
      tree_sha: "9".repeat(40),
      branch: "agent/fixture",
      machine_id: "local",
      status: "failed",
    },
    created_at: io.clock.now(),
  };
  state = { ...state, events: [...state.events, e] };
}
function finishWait(run: RunId) {
  return finishRun(
    state,
    actor(),
    {
      run_id: run,
      outcome: "blocked",
      summary: "等新主线",
      wait_for: { kind: "baseline_updated" },
    },
    io,
  );
}
function scan(sha: string) {
  const result = value(
    resumeWorkWaits(state, system, { baseline: { branch: "main", sha } }, io),
  );
  state = apply(state, result);
  return result;
}
/** The follow-up Run the wake dispatches (its worktree is refreshed). */
function wake(sha: string): RunId {
  const resumed = scan(sha);
  expect(resumed.data).toEqual([work]);
  const trigger = resumed.events.find(
    (e) => e.type === "work_item_resume_requested",
  );
  if (!trigger) throw new Error("Missing wake event");
  expect(trigger.payload).toMatchObject({ evidence: sha });
  const followup = {
    ...makeRun(runs++, 1),
    kind: "followup" as const,
    trigger_event_id: trigger.id,
  };
  state = { ...state, runs: [...state.runs, followup] };
  return followup.id;
}
const waitOf = (run: RunId) =>
  state.runs.find((r) => r.id === run)?.wait_for?.condition;

test("a second mainline advance that fails the precheck again registers a wait and resumes", () => {
  precheckFailed(b1);
  state = apply(state, value(finishWait(first)));
  expect(waitOf(first)).toEqual({ kind: "baseline_updated", target_id: b0 });
  const second = wake(b1);

  // The mainline moves again during the woken Run and breaks the precheck.
  precheckFailed(b2);
  const finished = finishWait(second);
  expect(finished).toMatchObject({ ok: true });
  state = apply(state, value(finished));
  expect(waitOf(second)).toEqual({ kind: "baseline_updated", target_id: b1 });
  expect(scan(b1).data).toEqual([]);
  const third = wake(b2);
  expect(
    state.work_items.find((w) => w.id === work)?.reported_blocker,
  ).toBeUndefined();

  // And again: each real advance is a new wait.
  precheckFailed(b3);
  state = apply(state, value(finishWait(third)));
  expect(waitOf(third)).toEqual({ kind: "baseline_updated", target_id: b2 });
});

test("a repeated wait on the same baseline is still throttled", () => {
  precheckFailed(b1);
  state = apply(state, value(finishWait(first)));
  const second = wake(b1);
  // No advance at all since the wake.
  expect(finishWait(second)).toMatchObject({
    ok: false,
    error: {
      code: "illegal_transition",
      message: "此等待已自动恢复过，请报告阻塞交由 PM 处理",
    },
  });
  // A precheck after the wake on the baseline it delivered is no advance.
  precheckFailed(b1);
  expect(finishWait(second)).toMatchObject({
    ok: false,
    error: { code: "illegal_transition" },
  });
  // An untrusted precheck record proves nothing.
  precheckFailed(b2, actor());
  expect(finishWait(second)).toMatchObject({
    ok: false,
    error: { code: "illegal_transition" },
  });
});

test("after the second advance's wake, waiting again without a further advance is throttled", () => {
  precheckFailed(b1);
  state = apply(state, value(finishWait(first)));
  const second = wake(b1);
  precheckFailed(b2);
  state = apply(state, value(finishWait(second)));
  const third = wake(b2);
  precheckFailed(b2);
  expect(finishWait(third)).toMatchObject({
    ok: false,
    error: { code: "illegal_transition" },
  });
});

test("report_blocker for the registered baseline after a further advance waits for the woken baseline", () => {
  precheckFailed(b1);
  state = apply(state, value(finishWait(first)));
  const second = wake(b1);
  precheckFailed(b2);
  state = apply(
    state,
    value(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          needs: "role",
          reason: "需要新基线",
          resume_when: { kind: "baseline_updated", target_id: b0 },
        },
        io,
      ),
    ),
  );
  const blocker = state.work_items.find((w) => w.id === work)?.reported_blocker;
  expect(blocker?.resume_when).toEqual({
    kind: "baseline_updated",
    target_id: b1,
  });
  expect(blocker?.auto_resume_disabled).toBeUndefined();
  state = apply(
    state,
    value(
      finishRun(
        state,
        actor(),
        { run_id: second, outcome: "blocked", summary: "等新主线" },
        io,
      ),
    ),
  );
  expect(wake(b2)).toBeDefined();
});

test("without a further advance report_blocker still goes to PM", () => {
  precheckFailed(b1);
  state = apply(state, value(finishWait(first)));
  wake(b1);
  state = apply(
    state,
    value(
      reportBlocker(
        state,
        actor(),
        {
          work_item_id: work,
          needs: "role",
          reason: "需要新基线",
          resume_when: { kind: "baseline_updated", target_id: b0 },
        },
        io,
      ),
    ),
  );
  const blocker = state.work_items.find((w) => w.id === work)?.reported_blocker;
  expect(blocker?.resume_when).toEqual({
    kind: "baseline_updated",
    target_id: b0,
  });
  expect(blocker?.auto_resume_disabled).toBe(true);
});
