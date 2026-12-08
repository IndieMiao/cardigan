import { beforeEach, describe, expect, test } from "vitest";
import type { Assignment, Event, Run } from "../entities.js";
import {
  modelRefusalOfRun,
  modelRefusals,
  runHeldByModelRefusal,
} from "../model-refusal.js";
import {
  modelRefusalCategory,
  upstreamApiError,
  upstreamApiErrorShown,
} from "../upstream-outage.js";
import {
  claimInactiveRunStop,
  finishInactiveRunStop,
  startInactiveRunStop,
} from "./inactive-run.js";
import {
  actor,
  commit,
  dispatch,
  f,
  item,
  queue,
  ref,
  setup,
  system,
} from "./launch/test-fixtures.js";
import { acknowledgeRun } from "./launch.js";
import {
  claimModelRefusalStop,
  finishModelRefusalStop,
  recordModelRefusal,
  startModelRefusalStop,
} from "./model-refusal.js";

/** SEN-C-547 A-1700 (R-13775): the refusal as shown above the empty editor. */
const SEN_C_547 = [
  "⏺ 我先读一下卡片和最新的检查日志。",
  "  ⎿  API Error: Opus 5.5's safeguards flagged this message",
  "     (https://support.claude.com/). Claude Code can't respond to this",
  "     message with Opus 5.5. Details: [reasoning_extraction]",
];

describe("modelRefusalCategory (C-924)", () => {
  test("SEN-C-547 A-1700 is a model refusal, not an outage or a disconnect", () => {
    expect(modelRefusalCategory(SEN_C_547)).toBe("reasoning_extraction");
    expect(upstreamApiError(SEN_C_547)).toBeUndefined();
    expect(upstreamApiErrorShown(SEN_C_547)).toBe(false);
  });
  test.each([
    [
      "one line, macOS prefix and turn-closing line",
      [
        "⏺ API Error: Opus 5.5's safeguards flagged this message. Claude Code can't respond to this message with Opus 5.5. Details: [reasoning_extraction]",
        "✻ Baked for 12s · done 9:40 AM",
      ],
      "reasoning_extraction",
    ],
    [
      "several categories",
      [
        "⎿  API Error: Opus 5.5's safeguards flagged this message. Details: [Cyber, reasoning_extraction]",
      ],
      "cyber,reasoning_extraction",
    ],
    [
      "usage-policy refusal without details",
      [
        "⎿  API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy.",
      ],
      "unclassified",
    ],
    [
      "styled",
      [
        "\u001b[31m⎿  API Error: Opus 5.5's safeguards flagged this message. Details: [reasoning_extraction]\u001b[0m",
      ],
      "reasoning_extraction",
    ],
  ])("matches %s", (_name, lines, category) => {
    expect(modelRefusalCategory(lines)).toBe(category);
    expect(upstreamApiError(lines)).toBeUndefined();
  });
  test.each([
    ["outage", ["⎿  API Error: 503 No available accounts"], "outage"],
    [
      "disconnect",
      ["⎿  API Error: Connection lost mid-response"],
      "disconnect",
    ],
    [
      "macOS disconnect",
      [
        "⏺ API Error: upstream stream disconnected: unexpected EOF",
        "✻ Baked for 37s · done 6:03 PM",
      ],
      "disconnect",
    ],
    ["later output", [...SEN_C_547, "⏺ 换个方式继续。"], undefined],
    [
      "prose",
      ["⏺ 上一轮被 safeguards flagged this message 拦下，已经换了做法。"],
      undefined,
    ],
    ["nothing", [], undefined],
  ])("does not take %s for a refusal", (_name, lines, error) => {
    expect(modelRefusalCategory(lines)).toBeUndefined();
    expect(upstreamApiError(lines)).toBe(error);
  });
  test("keeps only token-shaped words from the brackets", () => {
    expect(
      modelRefusalCategory([
        "⎿  API Error: Opus 5.5's safeguards flagged this message. Details: [see https://x.example/a b]",
      ]),
    ).toBe("see,b");
  });
});

/**
 * C-924 contract (§4.5 inv. 5, 6, 10): the first refusal of an Assignment
 * ends its Run only after the host proved the exact terminal exited, then
 * reruns the work item once in a fresh session (worktree and branch kept);
 * a later refusal of the same Assignment is never retried, it goes to PM.
 */
let now = 0;
beforeEach(() => {
  setup();
  now = Date.parse(f.io.clock.now());
  f.io = { ...f.io, clock: { now: () => new Date(now).toISOString() } };
});

const ofType = (events: readonly Event[], type: string) =>
  events.filter((e) => e.type === type);
const coder = () =>
  f.state.assignments.find((a) => a.id === f.coder.id) as Assignment;
const runOf = (id: Run["id"]) => f.state.runs.find((r) => r.id === id) as Run;

/** A running Run of the coder, bound to `ref`, then quiet. */
function running() {
  const run = commit(queue());
  commit(dispatch(run));
  commit(acknowledgeRun(f.state, actor(), { run_id: run.id }, f.io));
  now += 3 * 60_000;
  return run;
}
function refuse(run: Run, category = "reasoning_extraction") {
  return commit(
    recordModelRefusal(f.state, system, { run_id: run.id, category }, f.io),
  );
}
function stop(run: Run, screen_refused = true) {
  const claimed = commit(
    claimModelRefusalStop(f.state, system, { run_id: run.id }, f.io),
  );
  const fence = claimed?.inactivity_stop;
  if (!fence) return { started: undefined, fence };
  const started = commit(
    startModelRefusalStop(
      f.state,
      system,
      { run_id: run.id, attempt_id: fence.attempt_id, screen_refused },
      f.io,
    ),
  );
  return { started, fence };
}
function finish(run: Run) {
  const fence = runOf(run.id).inactivity_stop;
  if (!fence) throw new Error("Missing fence");
  const before = f.state.events.length;
  commit(
    finishModelRefusalStop(
      f.state,
      system,
      {
        run_id: run.id,
        attempt_id: fence.attempt_id,
        runtime_ref: fence.runtime_ref,
        exited: true,
      },
      f.io,
    ),
  );
  return f.state.events.slice(before);
}

test("first refusal ends the Run after proven exit and reruns it in a fresh session; the next one goes to PM", () => {
  const first = running();
  expect(refuse(first)).toEqual({ action: "rerun" });
  const detected = ofType(f.state.events, "model_refusal_detected");
  expect(detected).toHaveLength(1);
  expect(detected[0]?.payload).toMatchObject({
    run_id: first.id,
    category: "reasoning_extraction",
    action: "rerun",
  });
  expect(
    f.state.timeline.some((t) => t.body.includes("reasoning_extraction")),
  ).toBe(true);
  expect(runHeldByModelRefusal(f.state, first.id)).toBe(true);
  // Recorded once per Run.
  expect(refuse(first)).toEqual({ action: undefined });
  expect(modelRefusals(f.state)).toHaveLength(1);

  const { started, fence } = stop(first);
  expect(fence).toMatchObject({ cause: "model_refusal", runtime_ref: ref });
  expect(started?.inactivity_stop?.stopping).toBe(true);
  // The inactivity reaper keeps off the refusal's fence.
  expect(
    claimInactiveRunStop(
      f.state,
      system,
      { run_id: first.id, after_ms: 60_000 },
      f.io,
    ),
  ).toMatchObject({ ok: true, value: { data: undefined } });

  const settled = finish(first);
  expect(runOf(first.id)).toMatchObject({
    status: "cancelled",
    outcome: "failed",
  });
  expect(runOf(first.id).inactivity_stop).toBeUndefined();
  // Fresh session next time; the worktree stays with the Assignment.
  expect(coder().runtime_ref).toBeNull();
  expect(settled.map((e) => e.type)).toEqual([
    "run_dispatch_aborted",
    "model_refusal_stop_finished",
    "work_item_resume_requested",
  ]);
  expect(settled[2]?.payload).toMatchObject({
    work_item_id: item().id,
    assignment_id: f.coder.id,
    model_refusal: true,
    category: "reasoning_extraction",
    previous_run_id: first.id,
  });
  expect(item().status).toBe("in_progress");

  // The rerun is refused again: no retry, PM gets the category and advice.
  const second = running();
  expect(refuse(second)).toEqual({ action: "handoff" });
  const handoff = modelRefusalOfRun(f.state, second.id);
  expect(handoff?.action).toBe("handoff");
  const payload = ofType(f.state.events, "model_refusal_detected")[1]
    ?.payload as { body?: string } | undefined;
  const body = String(payload?.body);
  expect(body).toContain("reasoning_extraction");
  expect(body).toContain("换启动配置");
  expect(
    commit(claimModelRefusalStop(f.state, system, { run_id: second.id }, f.io)),
  ).toBeUndefined();
  expect(runOf(second.id).inactivity_stop).toBeUndefined();
  expect(runOf(second.id).status).toBe("running");
});

test("a session that moved on after the refusal is never stopped", () => {
  const run = running();
  refuse(run);
  // A human answered the session: MCP activity after the refusal.
  now += 1000;
  f.state = {
    ...f.state,
    assignments: f.state.assignments.map((a) =>
      a.id === f.coder.id
        ? { ...a, last_mcp_activity_at: new Date(now).toISOString() }
        : a,
    ),
  };
  expect(stop(run).fence).toBeUndefined();
  expect(runOf(run.id).status).toBe("running");
});

test("the refusal gone from the screen right before the release withdraws the stop", () => {
  const run = running();
  refuse(run);
  const { started, fence } = stop(run, false);
  expect(fence?.cause).toBe("model_refusal");
  expect(started).toBeUndefined();
  expect(runOf(run.id).inactivity_stop).toBeUndefined();
  expect(ofType(f.state.events, "model_refusal_stop_withdrawn")).toHaveLength(
    1,
  );
  expect(runOf(run.id).status).toBe("running");
});

test("a rerun that cannot start goes to PM instead", () => {
  const run = running();
  refuse(run);
  stop(run);
  f.state = {
    ...f.state,
    cards: f.state.cards.map((c) =>
      c.id === item().card_id
        ? { ...c, hold: { reason: "暂停", at: new Date(now).toISOString() } }
        : c,
    ) as typeof f.state.cards,
  };
  const settled = finish(run);
  expect(settled.map((e) => e.type)).toEqual([
    "run_dispatch_aborted",
    "model_refusal_stop_finished",
    "model_refusal_rerun_skipped",
  ]);
  expect(settled[2]?.payload).toMatchObject({
    reason: "card_held",
    category: "reasoning_extraction",
  });
});

test("only valid category tokens are recorded", () => {
  const run = running();
  expect(
    recordModelRefusal(
      f.state,
      system,
      { run_id: run.id, category: "see https://x" },
      f.io,
    ),
  ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
});

test("the inactivity stop of a handed-off Run frees the session but never reruns it", () => {
  const first = running();
  refuse(first);
  stop(first);
  finish(first);
  const second = running();
  expect(refuse(second)).toEqual({ action: "handoff" });
  now += 60 * 60_000;
  const after_ms = 60 * 60_000;
  const claimed = commit(
    claimInactiveRunStop(
      f.state,
      system,
      { run_id: second.id, after_ms },
      f.io,
    ),
  );
  const fence = claimed?.inactivity_stop;
  if (!fence) throw new Error("Missing inactivity fence");
  commit(
    startInactiveRunStop(
      f.state,
      system,
      { run_id: second.id, attempt_id: fence.attempt_id, after_ms },
      f.io,
    ),
  );
  const before = f.state.events.length;
  commit(
    finishInactiveRunStop(
      f.state,
      system,
      {
        run_id: second.id,
        attempt_id: fence.attempt_id,
        runtime_ref: fence.runtime_ref,
        exited: true,
      },
      f.io,
    ),
  );
  const types = f.state.events.slice(before).map((e) => e.type);
  expect(runOf(second.id).status).toBe("cancelled");
  expect(types).not.toContain("work_item_resume_requested");
  expect(types).not.toContain("session_rotation_requested");
  expect(types).not.toContain("session_rotation_skipped");
});
