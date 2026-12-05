import { expect, test } from "vitest";
import {
  type ContextObservation,
  contextGenerationStart,
  contextObservationCurrent,
  contextUsageLevel,
} from "../context-usage.js";
import type { Actor, Assignment } from "../entities.js";
import { HOST_OPS_ROLE_TOOLS } from "../host-ops.js";
import { contextUsageThresholds } from "../preferences.js";
import { recordContextUsageNotices } from "./context-usage.js";
import { completeHumanAction } from "./coordination.js";
import type { CommandState } from "./core.js";
import { beginHostOpsAction, finishHostOpsAction } from "./host-ops-actions.js";
import { notices as needsNotices } from "./notices.js";
import { projectPreferences, setProjectPreferences } from "./preferences.js";
import { listNeedsYouCounts } from "./queries.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  human,
  now,
  ports,
  role,
  value,
} from "./test-fixtures.js";

const { work_item_id: _work, ...fields } = assignment(10, "host_ops");
const ops: Assignment = { ...fields, scope: "standing" };
const caller = {
  ...actor(10, "host_ops"),
  allowed_tools: HOST_OPS_ROLE_TOOLS,
} as Actor;
const system = { kind: "system", project_id: human.project_id } as const;
const base = (): CommandState => {
  const s = fixture();
  return {
    ...s,
    assignments: [...s.assignments, ops],
    roles: [
      ...s.roles,
      { ...role("host_ops"), allowed_tools: HOST_OPS_ROLE_TOOLS },
    ],
  };
};
function usage(pct = 80): ContextObservation {
  const a = base().assignments[0];
  if (!a) throw new Error("Missing fixture assignment");
  return {
    assignment_id: a.id,
    runtime_key: JSON.stringify(a.runtime_ref),
    agent: "codex",
    session_id: "fixture-session",
    cwd: "/fixture",
    transcript_path: null,
    model: "fixture",
    context_tokens: pct * 1000,
    context_window_size: 100000,
    used_percentage: pct,
    updated_at: now,
    source: "codex_rollout:last_token_usage",
  };
}
const notices = (s = base(), u = usage()) =>
  recordContextUsageNotices(s, system, u, 60_000, ports());

test("remaining percentages default to 20/15, update atomically with audit, and remain human-only", () => {
  let s = base();
  expect(contextUsageThresholds(projectPreferences(s))).toEqual({
    handoff: 20,
    restart: 15,
  });
  for (const input of [
    { context_restart_remaining_pct: 20 },
    { context_handoff_remaining_pct: 15 },
    { context_handoff_remaining_pct: NaN },
    { context_handoff_remaining_pct: null as unknown as number },
    { context_restart_remaining_pct: null as unknown as number },
    { context_restart_remaining_pct: 0 },
    { context_handoff_remaining_pct: 100 },
  ]) {
    expect(setProjectPreferences(s, human, input, ports()).ok).toBe(false);
  }
  expect(
    setProjectPreferences(
      s,
      caller,
      { context_handoff_remaining_pct: 25 },
      ports(),
    ).ok,
  ).toBe(false);
  const change = value(
    setProjectPreferences(
      s,
      human,
      { context_handoff_remaining_pct: 30, context_restart_remaining_pct: 25 },
      ports(),
    ),
  );
  s = apply(s, change);
  expect(change.events.map((e) => e.payload)).toEqual(
    expect.arrayContaining([
      {
        preference: "context_handoff_remaining_pct",
        old_value: 20,
        new_value: 30,
      },
      {
        preference: "context_restart_remaining_pct",
        old_value: 15,
        new_value: 25,
      },
    ]),
  );
  expect(
    value(
      setProjectPreferences(
        s,
        human,
        { context_restart_remaining_pct: 25 },
        ports(),
      ),
    ).events,
  ).toHaveLength(0);
  expect(contextUsageLevel(usage(74.9), projectPreferences(s))).toBe("handoff");
  expect(contextUsageLevel(usage(75), projectPreferences(s))).toBe("restart");
});

test("threshold boundaries are inclusive and notices persist once per session and level", () => {
  let s = base();
  expect(
    contextUsageLevel(usage(80.1), {
      id: s.project_id,
      auto_merge_after_minutes: null,
      context_handoff_remaining_pct: 19.9,
    }),
  ).toBe("handoff");
  expect(value(notices(s, usage(79.9))).data).toHaveLength(0);
  const first = value(notices(s));
  expect(first.data).toHaveLength(1);
  expect(first.data[0]?.recipient).toBe(usage().assignment_id);
  expect(first.events[0]?.payload).toMatchObject({
    level: "handoff",
    remaining_percentage: 20,
    action: "update_handoff",
    result: "queued",
  });
  expect(first.timeline).toHaveLength(1);
  s = apply(s, first);
  expect(value(notices(s)).events).toHaveLength(0);
  const second = value(notices(s, usage(85)));
  expect(second.data).toHaveLength(1);
  expect(second.data[0]?.recipient).toBe(ops.id);
  expect(second.events[0]?.payload).toMatchObject({
    level: "restart",
    remaining_percentage: 15,
  });
  s = apply(s, second);
  expect(value(notices(s, usage(99))).events).toHaveLength(0);
  expect(
    value(
      notices(
        {
          ...s,
          assignments: s.assignments.map((a) =>
            a.id === usage().assignment_id
              ? { ...a, session_ref: "new-session" }
              : a,
          ),
        },
        { ...usage(85), session_id: "new-session" },
      ),
    ).events,
  ).toHaveLength(1);
});

test("C-211 crossing both thresholds in one round sends only the handoff; the restart follows next round", () => {
  let s = base();
  const jump = value(notices(s, usage(86)));
  expect(
    jump.events.map((e) => (e.payload as { level: string }).level),
  ).toEqual(["handoff"]);
  expect(jump.data.map((v) => v.recipient)).toEqual([usage().assignment_id]);
  s = apply(s, jump);
  const next = value(notices(s, usage(86)));
  expect(
    next.events.map((e) => (e.payload as { level: string }).level),
  ).toEqual(["restart"]);
  expect(next.data.map((v) => v.recipient)).toEqual([ops.id]);
  s = apply(s, next);
  expect(value(notices(s, usage(90))).events).toHaveLength(0);
});

test("stale, future, replaced and inactive observations cannot trigger actions; Agent cannot forge patrol", () => {
  const s = base();
  for (const u of [
    { ...usage(), updated_at: "2000-01-01T00:00:00Z" },
    { ...usage(), updated_at: "2099-01-01T00:00:00Z" },
    { ...usage(), runtime_key: "old-runtime" },
    { ...usage(), context_window_size: 0 },
  ])
    expect(value(notices(s, u)).events).toHaveLength(0);
  expect(
    value(
      notices({
        ...s,
        assignments: s.assignments.map((a) =>
          a.id === usage().assignment_id
            ? { ...a, status: "released" as const }
            : a,
        ),
      }),
    ).events,
  ).toHaveLength(0);
  expect(recordContextUsageNotices(s, caller, usage(), 60000, ports()).ok).toBe(
    false,
  );
});

test("external Office gets handoff inbox and one manual clear request without a restart intent", () => {
  const s = base();
  const office = s.assignments.find(
    (a) => a.scope === "standing" && a.role_id === "pm",
  );
  if (office?.scope !== "standing") throw new Error("Missing fixture Office");
  const external: Assignment = {
    ...office,
    standing_mode: "office",
    external: true,
  };
  const state = {
    ...s,
    assignments: s.assignments.map((a) => (a.id === office.id ? external : a)),
  };
  const u = {
    ...usage(85),
    assignment_id: office.id,
    runtime_key: JSON.stringify(office.runtime_ref),
  };
  const handoff = value(notices(state, u));
  expect(handoff.data.map((v) => v.recipient)).toEqual([office.id]);
  const handedOff = apply(state, handoff);
  // C-211: the manual clear request follows on the next round.
  const result = value(notices(handedOff, u));
  expect(result.data.map((v) => v.recipient)).toEqual([office.id]);
  const next = apply(handedOff, result);
  expect(next.human_actions.at(-1)).toMatchObject({
    triage: "human",
    instructions: expect.stringContaining("/clear"),
    blocked_work_items: [],
    // C-890: the clear result is only a confirmation.
    quick_results: [
      {
        key: "cleared",
        label: "已 /clear，新会话已读交接",
        text: "已 /clear，新会话已读交接",
      },
    ],
  });
  const clearAction = next.human_actions.at(-1);
  if (!clearAction) throw new Error("Expected clear action");
  const byKey = value(
    completeHumanAction(
      next,
      human,
      { human_action_id: clearAction.id, option: "cleared" },
      ports(),
    ),
  );
  expect(byKey.data.result).toMatchObject({
    text: "已 /clear，新会话已读交接",
    option: "cleared",
  });
  expect(value(notices(next, u)).events).toHaveLength(0);
  expect(next.events.some((e) => e.type === "host_ops_action_taken")).toBe(
    false,
  );
  const at = "2026-01-01T00:00:02.000Z";
  const poll = (state: CommandState, observation: ContextObservation) =>
    value(
      recordContextUsageNotices(state, system, observation, 60_000, {
        ...ports(),
        clock: { now: () => at },
      }),
    );
  const low = {
    ...u,
    context_tokens: 84_000,
    used_percentage: 84,
    updated_at: at,
  };
  const open = next.human_actions.at(-1);
  if (!open) throw new Error("Expected context action");
  for (const sample of [
    u,
    { ...low, updated_at: now },
    { ...low, runtime_key: "obsolete" },
    { ...low, session_id: "unbound" },
  ])
    expect(poll(next, sample).changes).toHaveLength(0);
  // Even an unchanged level advances the durable sample time, without notifying or touching actions.
  const steady = poll(next, { ...u, updated_at: at });
  expect(steady.events).toEqual([]);
  expect(steady.changes.map((c) => c.collection)).toEqual(["assignments"]);
  for (const sample of [
    low,
    { ...u, updated_at: at, session_id: "replacement" },
  ]) {
    const current = {
      ...next,
      assignments: next.assignments.map((a) =>
        a.id === external.id ? { ...a, session_ref: sample.session_id } : a,
      ),
    };
    const recovery = poll(current, sample);
    const recovered = apply(current, recovery);
    const action = recovered.human_actions.find((a) => a.id === open.id);
    expect(action).toMatchObject({
      status: "done",
      result: { text: expect.stringContaining(sample.session_id) },
    });
    const count = (s: CommandState) =>
      value(listNeedsYouCounts(s, human)).data.tabs.actions.count;
    expect(count(recovered)).toBe(count(next) - 1);
    expect(needsNotices(recovered)).toContainEqual(
      expect.objectContaining({
        kind: "human_action",
        resolved_by: "system",
        body: action?.result?.text,
      }),
    );
    expect(
      poll(recovered, sample).events.filter(
        (e) => e.type === "human_action_completed",
      ),
    ).toHaveLength(0);
  }
});

test("a recovered external session opens exactly one new clear action on a fresh crossing without resending notices", () => {
  const s = base();
  const office = s.assignments.find(
    (a) => a.scope === "standing" && a.role_id === "pm",
  );
  if (!office) throw new Error("Missing Office");
  let state: CommandState = {
    ...s,
    assignments: s.assignments.map((a) =>
      a.id === office.id && a.scope === "standing"
        ? { ...a, standing_mode: "office", external: true }
        : a,
    ),
  };
  const io = ports();
  for (const [second, pct, expected] of [
    [1, 85, 0],
    [2, 86, 1],
    [3, 84, 0],
    [2, 86, 0],
    [3, 86, 0],
    [4, 86, 1],
    [6, 90, 1],
    [5, 84, 1], // late low after a newer high must not settle the second episode
    [7, 83, 0],
    [9, 55, 0],
    [8, 90, 0], // late high after a newer low must not open a third episode
  ] as const) {
    const updated_at = new Date(Date.parse(now) + second * 1000).toISOString();
    const effect = value(
      recordContextUsageNotices(
        state,
        system,
        {
          ...usage(pct),
          assignment_id: office.id,
          runtime_key: JSON.stringify(office.runtime_ref),
          updated_at,
        },
        60_000,
        {
          ...io,
          clock: {
            now: () => new Date(Date.parse(now) + 10_000).toISOString(),
          },
        },
      ),
    );
    state = apply(state, effect);
    expect(state.human_actions.filter((a) => a.status === "open")).toHaveLength(
      expected,
    );
  }
  expect(state.human_actions).toHaveLength(2);
  expect(
    state.events.filter((e) => e.type === "context_usage_notice"),
  ).toHaveLength(2);
  expect(
    state.events.filter((e) => e.type === "human_action_completed"),
  ).toHaveLength(2);
});

test("context restart binds current session, rechecks preferences, clears resume ID, and deduplicates beyond idempotency keys", () => {
  let s = base();
  const u = usage(85);
  s = {
    ...s,
    assignments: s.assignments.map((a) =>
      a.id === u.assignment_id ? { ...a, session_ref: u.session_id } : a,
    ),
  };
  const params = {
    tool: "host_ops_restart_assignment" as const,
    target_id: u.assignment_id,
    reason: "Context exhausted",
    context_usage: u,
    context_stale_after_ms: 60000,
    snapshot: { model: "test", agent_cli_version: "test" },
  };
  expect(
    beginHostOpsAction(
      s,
      caller,
      { ...params, context_usage: usage(84.9) },
      ports(),
    ).ok,
  ).toBe(false);
  expect(
    beginHostOpsAction(
      s,
      caller,
      { ...params, context_usage: { ...u, session_id: "wrong" } },
      ports(),
    ).ok,
  ).toBe(false);
  const begin = value(beginHostOpsAction(s, caller, params, ports()));
  s = apply(s, begin);
  const finish = value(
    finishHostOpsAction(s, system, begin.data.action_id, ports()),
  );
  s = apply(s, finish);
  expect(
    s.assignments.find((a) => a.id === u.assignment_id)?.session_ref,
  ).toBeUndefined();
  expect(finish.data.run?.status).toBe("queued");
  expect(
    beginHostOpsAction(
      s,
      caller,
      { ...params, context_usage: { ...u, runtime_key: "null" } },
      ports(),
    ).ok,
  ).toBe(false);
});

test("a reader's generation floor has the same inclusive boundary as observation ownership", () => {
  const a = assignment(1),
    u = usage();
  const cut = "2026-01-01T00:00:10.000Z",
    later = "2026-01-01T00:00:11.000Z";
  const event = {
    id: ports().ids.nextEventId(),
    seq: 1,
    type: "session_replaced",
    actor: system,
    payload: { assignment_id: a.id },
    created_at: cut,
  };
  const events = [
    event,
    { ...event, seq: 2, created_at: later, payload: { assignment_id: ops.id } },
  ];
  expect(contextGenerationStart(a, [])).toBe(Date.parse(a.created_at));
  expect(contextGenerationStart(a, events)).toBe(Date.parse(cut));
  expect(contextObservationCurrent(a, { ...u, updated_at: now }, events)).toBe(
    false,
  );
  expect(contextObservationCurrent(a, { ...u, updated_at: cut }, events)).toBe(
    true,
  );
});
