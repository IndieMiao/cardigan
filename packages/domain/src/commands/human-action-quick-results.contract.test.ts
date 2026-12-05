import { expect, test } from "vitest";
import type {
  Actor,
  Assignment,
  HumanAction,
  HumanActionQuickResult,
} from "../entities.js";
import {
  completeHumanAction,
  listNeedsYou,
  requestHumanAction,
  triageHumanAction,
} from "../index.js";
import type { CommandState } from "./core.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  ports,
  value,
} from "./test-fixtures.js";

/** C-890: quick results on human actions. */
const coder = actor(1, "coder");
const office = actor(4, "pm");
const ops5 = actor(5, "pm");
const clock = { now: () => "2026-01-02T00:00:00.000Z" };
const restarted: HumanActionQuickResult = {
  key: "restarted",
  label: "已重启",
  text: "已在主机上重启服务",
};
const skipped: HumanActionQuickResult = {
  key: "skipped",
  label: "不需要",
  text: "核对后不需要重启",
};

/** A-4 is the external PM Office; A-5 is standing PM Ops. */
function setup(withOps = false): CommandState {
  const base = fixture();
  const assignments = base.assignments.map(
    (a): Assignment =>
      a.id === id("assignment", 4) && a.scope === "standing"
        ? { ...a, standing_mode: "office", external: true }
        : a,
  );
  if (!withOps) return { ...base, assignments };
  const { work_item_id: _unused, ...rest } = base.assignments.find(
    (a) => a.id === id("assignment", 3),
  ) as Extract<Assignment, { scope: "work_item" }>;
  return {
    ...base,
    assignments: [
      ...assignments,
      {
        ...rest,
        id: id("assignment", 5),
        scope: "standing",
        standing_mode: "ops",
      },
    ],
  };
}
function request(
  state: CommandState,
  p: Partial<Parameters<typeof requestHumanAction>[2]> = {},
) {
  return requestHumanAction(
    state,
    coder,
    {
      card_id: id("card", 1),
      instructions: "请重启服务",
      why_human: "需要所有者登录",
      expected_return: "重启结果",
      blocked_work_items: [],
      ...p,
    },
    ports(),
  );
}
function requested(
  state: CommandState,
  p: Partial<Parameters<typeof requestHumanAction>[2]> = {},
) {
  const effect = value(request(state, p));
  return { state: apply(state, effect), action: effect.data, effect };
}
const complete = (
  state: CommandState,
  by: Actor,
  action: HumanAction,
  p: { text?: string; option?: string; as_operator?: true },
) =>
  completeHumanAction(state, by, { human_action_id: action.id, ...p }, ports());
const errorOf = (result: { ok: boolean }) =>
  (result as { error?: { code: string; message: string } }).error;
const patch = (
  state: CommandState,
  action: HumanAction,
  fields: Partial<HumanAction>,
): CommandState => ({
  ...state,
  human_actions: state.human_actions.map((h) =>
    h.id === action.id ? { ...h, ...fields } : h,
  ),
});

test("a quick result key records the option's text and key; unknown keys and key with text are refused", () => {
  const { state, action, effect } = requested(setup(), {
    quick_results: [restarted, skipped],
  });
  expect(action.quick_results).toEqual([restarted, skipped]);
  expect(effect.events[0]?.payload).toMatchObject({
    quick_results: ["restarted", "skipped"],
  });

  const done = value(complete(state, human, action, { option: "skipped" }));
  expect(done.data.status).toBe("done");
  expect(done.data.result).toMatchObject({
    text: skipped.text,
    option: "skipped",
  });
  const completed = done.events.find(
    (e) => e.type === "human_action_completed",
  );
  expect(completed?.payload).toMatchObject({ option: "skipped" });
  expect(done.timeline.at(-1)?.body).toBe(skipped.text);

  const unknown = complete(state, human, action, { option: "nope" });
  expect(errorOf(unknown)?.code).toBe("validation_failed");
  const both = complete(state, human, action, {
    option: "restarted",
    text: "顺便写一句",
  });
  expect(errorOf(both)?.code).toBe("validation_failed");
  expect(errorOf(both)?.message).toContain("二选一");

  // Free text still works on an action with options.
  const free = value(complete(state, human, action, { text: "改用别的方式" }));
  expect(free.data.result?.text).toBe("改用别的方式");
  expect(free.data.result?.option).toBeUndefined();
});

test("an action without quick results is unchanged: free text is required and any key is refused", () => {
  const { state, action } = requested(setup());
  expect(action.quick_results).toBeUndefined();
  expect(complete(state, human, action, {}).ok).toBe(false);
  expect(complete(state, human, action, { text: "  " }).ok).toBe(false);
  expect(
    errorOf(complete(state, human, action, { option: "restarted" }))?.code,
  ).toBe("validation_failed");
  const done = value(complete(state, human, action, { text: "已重启" }));
  expect(done.data.result).toMatchObject({ text: "已重启" });
  expect(done.data.result?.option).toBeUndefined();
  // An explicit empty list stores nothing.
  expect(
    requested(setup(), { quick_results: [] }).action.quick_results,
  ).toBeUndefined();
});

test("quick results never widen who may complete: human-only categories and operator actions keep their fences", () => {
  const base = setup();
  const { state, action } = requested(base, {
    quick_results: [restarted],
  });
  const external: Partial<HumanAction> = {
    triage: "host",
    host_operator: "external",
    host_assignment_id: id("assignment", 4),
  };
  // Baseline: the external Office may complete its own ordinary host action.
  expect(
    complete(
      patch(state, action, { ...external, category: "general" }),
      office,
      action,
      {
        option: "restarted",
      },
    ).ok,
  ).toBe(true);
  for (const category of [
    "spending",
    "credential",
    "account",
    "data_deletion",
    "publish",
  ] as const) {
    const held = patch(state, action, { ...external, category });
    const refused = complete(held, office, action, { option: "restarted" });
    expect(errorOf(refused)?.code).toBe("unauthorized");
    expect(complete(held, human, action, { option: "restarted" }).ok).toBe(
      true,
    );
  }

  // Operator actions: only 张良's identity or the --operator CLI.
  const operator = requested(base, {
    instructions: "张良：重启主机服务",
    quick_results: [restarted],
  });
  expect(operator.action.executor).toBe("operator");
  expect(
    errorOf(
      complete(operator.state, human, operator.action, { option: "restarted" }),
    )?.code,
  ).toBe("unauthorized");
  expect(
    complete(operator.state, human, operator.action, {
      option: "restarted",
      as_operator: true,
    }).ok,
  ).toBe(true);
  expect(
    complete(operator.state, office, operator.action, { option: "restarted" })
      .ok,
  ).toBe(true);
  expect(
    errorOf(
      complete(operator.state, coder, operator.action, { option: "restarted" }),
    )?.code,
  ).toBe("unauthorized");
});

test("request_human_action refuses more than four options, blank labels and duplicate keys", () => {
  const base = setup();
  const option = (n: number): HumanActionQuickResult => ({
    key: `k${n}`,
    label: `选项${n}`,
    text: `结果${n}`,
  });
  expect(request(base, { quick_results: [1, 2, 3, 4].map(option) }).ok).toBe(
    true,
  );
  for (const quick_results of [
    [1, 2, 3, 4, 5].map(option),
    [{ ...option(1), label: "" }],
    [{ ...option(1), label: "   " }],
    [option(1), { ...option(2), key: "k1" }],
    [{ ...option(1), key: "" }],
    [{ ...option(1), key: "Has Space" }],
    [{ ...option(1), text: " " }],
    [{ ...option(1), label: "两行\n标签" }],
  ]) {
    const result = request(base, { quick_results });
    expect(result.ok).toBe(false);
    expect(errorOf(result)?.code).toBe("validation_failed");
  }
});

test("triage_human_action sets, keeps and clears quick results only on a host or human rewrite", () => {
  const base = setup(true);
  const { state, action } = requested(base, { instructions: "请重启服务" });
  expect(action.triage).toBe("pm_ops");
  const rewrite = {
    human_action_id: action.id,
    rationale: "改写",
    title: "重启服务",
    summary: "重启服务",
    why_human: "需要所有者登录",
    instructions: "1. 登录 2. 重启",
    expected_outcome: "服务恢复",
    expected_return: "重启结果",
    disposition: "human" as const,
  };
  const triage = (
    s: CommandState,
    p: Partial<Parameters<typeof triageHumanAction>[2]>,
  ) => triageHumanAction(s, ops5, { ...rewrite, ...p }, ports());

  const set = value(triage(state, { quick_results: [restarted] }));
  expect(set.data.quick_results).toEqual([restarted]);
  expect(set.events[0]?.payload).toMatchObject({
    quick_results: ["restarted"],
  });
  const withQuick = apply(state, set);

  // Omitted keeps the options.
  const kept = value(triage(withQuick, {}));
  expect(kept.data.quick_results).toEqual([restarted]);
  expect(kept.events[0]?.payload).not.toHaveProperty("quick_results");
  // An empty list clears them.
  const cleared = value(triage(withQuick, { quick_results: [] }));
  expect(cleared.data.quick_results).toBeUndefined();
  expect(cleared.events[0]?.payload).toMatchObject({ quick_results: [] });
  // Host rewrites may set them too.
  expect(
    value(
      triage(state, {
        disposition: "host",
        quick_results: [restarted],
      }),
    ).data.quick_results,
  ).toEqual([restarted]);

  for (const quick_results of [
    [restarted, restarted],
    [{ ...restarted, label: "" }],
    [1, 2, 3, 4, 5].map((n) => ({ ...restarted, key: `k${n}` })),
  ])
    expect(errorOf(triage(state, { quick_results }))?.code).toBe(
      "validation_failed",
    );
  // done and release do not rewrite, so they cannot set options.
  expect(
    errorOf(
      triageHumanAction(
        state,
        ops5,
        {
          human_action_id: action.id,
          disposition: "done",
          rationale: "已处理",
          quick_results: [restarted],
        },
        ports(),
      ),
    )?.code,
  ).toBe("validation_failed");

  // The rewritten options are what completion accepts.
  const after = apply(withQuick, cleared);
  const stored = after.human_actions.find((h) => h.id === action.id);
  if (!stored) throw new Error("Missing action");
  expect(
    errorOf(complete(after, human, stored, { option: "restarted" }))?.code,
  ).toBe("validation_failed");
});

test("the Needs You read returns quick results for the interface", () => {
  const { state } = requested(setup(), { quick_results: [restarted] });
  const listed = value(listNeedsYou(state, human, clock)).data.human_actions;
  expect(listed).toHaveLength(1);
  expect(listed[0]?.quick_results).toEqual([restarted]);
});
