import { describe, expect, test } from "vitest";
import {
  abortDispatch,
  assign,
  assignOrDefer,
  autoAssignVerifier,
  type CommandState,
  type Delivery,
  type Machine,
  type MachinePlacement,
  queueRun,
  recoverPreparation,
  releaseAssignment,
  saveMachine,
} from "../index.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  human,
  id,
  machine,
  now,
  ownerActor,
  placement,
  ports,
  role,
  run,
  subject,
  value,
} from "./test-fixtures.js";

const remote: Machine = {
  id: "worker-a",
  label: "Worker A",
  herdr_machine: "worker-a",
  os: "darwin",
  arch: "arm64",
  tags: ["gpu"],
  max_assignments: 1,
  status: "online",
  last_seen: now,
};
const healthy: MachinePlacement = {
  remote_binding: "allowed",
  observation_target_matches: true,
  health: { status: "passed", available: true },
  capabilities: [
    { key: "harness.codex", version: "1.2.3", available: true },
    { key: "godot", version: "4.10", available: true },
  ],
  limit: 4,
  occupied: 0,
};
function state(): CommandState {
  const s = fixture();
  return {
    ...s,
    roles: s.roles.map((r) => ({ ...r, worktree: "none" })),
    read_machine_placement: () =>
      placement([
        ["local", healthy],
        [remote.id, healthy],
      ]),
    assignments: s.assignments.filter((a) => a.id === id("assignment", 4)),
    runs: [],
    work_items: s.work_items.map(({ assignment_id: _id, ...w }) => w),
  };
}
/**
 * C-836: a readonly role cannot be assigned the fixture's producer on a repo
 * card; placement does not depend on the repo, so drop it for that policy.
 */
function withoutRepo(s: CommandState, worktree: string | undefined) {
  return worktree === "readonly"
    ? { ...s, cards: s.cards.map(({ repo: _repo, ...c }) => c) }
    : s;
}
const select = (
  s: CommandState,
  p: Partial<Parameters<typeof assign>[2]> = {},
) =>
  assign(
    s,
    human,
    { work_item_id: id("work_item", 1), role_id: "coder", ...p },
    ports(),
  );

test("machine registration is human-only, project-scoped and audited without granting tools", () => {
  const s = state();
  const params = { machine: remote, operation: "register" as const };
  expect(saveMachine(s, actor(4, "pm"), params, ports()).ok).toBe(false);
  expect(saveMachine(s, ownerActor("other"), params, ports()).ok).toBe(false);
  expect(
    saveMachine(
      s,
      { kind: "system", project_id: s.project_id },
      params,
      ports(),
    ).ok,
  ).toBe(false);
  const effect = value(saveMachine(s, human, params, ports()));
  expect(effect.events).toMatchObject([
    { type: "machine_registered", actor: human },
  ]);
  expect(effect.token_requests).toEqual([]);
  expect(
    value(select(apply(s, effect), { machine_id: remote.id })).data.machine_id,
  ).toBe(remote.id);
  expect(saveMachine(apply(s, effect), human, params, ports()).ok).toBe(false);
  expect(
    saveMachine(
      s,
      human,
      { ...params, machine: { ...remote, ssh_key: "forbidden" } as Machine },
      ports(),
    ).ok,
  ).toBe(false);
});

test.each([
  [[], {}, "没有登记"],
  [[], { machine_id: "other-project-worker" }, "没有登记"],
  [[remote], { machine_id: "local" }, "没有登记"],
  [[remote], { os: "linux" }, "os=linux"],
  [[remote], { arch: "x64" }, "arch=x64"],
  [[remote], { required_tags: ["simulator"] }, "tag=simulator"],
  [[{ ...remote, status: "offline" as const }], {}, "offline"],
  [[{ ...remote, status: "draining" as const }], {}, "draining"],
] as const)(
  "unavailable machine rejects atomically (%j)",
  (machines, params, reason) => {
    const s = { ...state(), machines };
    const before = JSON.stringify(s);
    expect(select(s, params)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(reason) },
    });
    expect(JSON.stringify(s)).toBe(before);
  },
);

test("producer placement orders by same-card producer worktree, free fraction, preference, then ID", () => {
  const s = state();
  const preferred = {
    id: s.project_id,
    auto_merge_after_minutes: null,
    machine_preference: [remote.id],
  };
  const multi = { ...s, machines: [remote, machine()] };
  expect(value(select(multi)).data.machine_id).toBe("local");
  const tie = { ...multi, project_preferences: [preferred] };
  expect(value(select(tie)).data.machine_id).toBe(remote.id);
  const busy = {
    ...tie,
    read_machine_placement: () =>
      placement([
        [remote.id, { ...healthy, limit: 8, occupied: 6 }],
        ["local", { ...healthy, limit: 2, occupied: 1 }],
      ]),
  };
  expect(value(select(busy)).data.machine_id).toBe("local"); // one free of two beats two of eight
  const previous = {
    ...assignment(8),
    machine_id: remote.id,
    worktree_path: "fixture-tree",
  };
  const [base] = busy.work_items;
  if (!base) throw new Error("Missing producer");
  const item = { ...base, id: previous.work_item_id };
  const onCard = {
    ...busy,
    assignments: [previous],
    work_items: [...busy.work_items, item],
  };
  expect(value(select(onCard)).data.machine_id).toBe(remote.id);
  const full = value(
    select({
      ...onCard,
      read_machine_placement: () =>
        placement([
          [
            remote.id,
            { ...healthy, limit: 1, occupied: 1, pending_assignments: 1 },
          ],
          ["local", healthy],
        ]),
    }),
  );
  expect(full.events.at(-1)?.payload).toMatchObject({
    machine_id: "local",
    candidates: [
      { machine_id: "local" },
      {
        machine_id: remote.id,
        affinity: true,
        occupied: 1,
        pending_assignments: 1,
        remaining_ratio: 0,
      },
    ],
  });
  expect(
    value(
      select({
        ...onCard,
        work_items: [...busy.work_items, { ...item, card_id: id("card", 2) }],
      }),
    ).data.machine_id,
  ).toBe("local");
  expect(
    value(
      select({
        ...busy,
        assignments: [{ ...previous, work_item_id: id("work_item", 2) }],
      }),
    ).data.machine_id,
  ).toBe("local");
  expect(
    value(
      select({
        ...onCard,
        assignments: [{ ...assignment(8), machine_id: remote.id }],
      }),
    ).data.machine_id,
  ).toBe("local");
});

// The remote worker would win the capacity tie-breaker absent the worktree guard.
function preferRemote(): CommandState {
  return {
    ...state(),
    machines: [machine(), remote],
    read_machine_placement: () =>
      placement([
        ["local", { ...healthy, occupied: 3 }],
        [remote.id, healthy],
      ]),
  };
}

test.each(["write", "readonly", undefined] as const)(
  "interactive placement excludes remote for worktree policy %s, without bypassing local requirements",
  (worktree) => {
    const s = withoutRepo(
      {
        ...preferRemote(),
        roles: fixture().roles.map((r) => ({
          ...r,
          ...(worktree ? { worktree } : {}),
        })),
      },
      worktree,
    );
    const reason = worktree
      ? `服务端远程 Git 工作树准备尚未验证（角色工作树策略：${worktree}）`
      : "角色工作树策略未知，无法确定远程 Git 工作树准备要求";
    const params = { work_item_id: id("work_item", 1), role_id: "coder" };
    const e = value(assignOrDefer(s, human, params, ports()));
    expect(e.data).toMatchObject({ machine_id: "local" });
    expect(e.events.at(-1)).toMatchObject({
      type: "machine_selected",
      payload: {
        candidates: [{ machine_id: "local" }],
        excluded: [{ machine_id: remote.id, reasons: [reason] }],
      },
    });
    const gap = value(
      assignOrDefer(
        s,
        actor(4, "pm"),
        { ...params, required_tags: ["gpu"] },
        ports(),
      ),
    );
    expect(gap.events).toMatchObject([
      {
        type: "system_assignment_deferred",
        payload: { reason: expect.stringContaining(reason) },
      },
    ]);
    expect(gap.data).toMatchObject({
      deferred: true,
      reason: expect.stringContaining("tag=gpu"),
    });
    expect(gap.token_requests).toEqual([]);
    expect(gap.changes).toEqual([]);
    expect(value(select(s, { machine_id: remote.id })).data.machine_id).toBe(
      remote.id,
    );
  },
);

test.each(["write", "readonly", undefined] as const)(
  "a preparation attested for one worker only admits known worktree policy %s",
  (worktree) => {
    const base = preferRemote();
    const ready: MachinePlacement = {
      ...healthy,
      worktree_preparation: "verified",
    };
    const target: CommandState = {
      ...withoutRepo(base, worktree),
      roles: fixture().roles.map((r) => ({
        ...r,
        ...(worktree && { worktree }),
      })),
      machines: [machine(), remote, { ...remote, id: "worker-b" }],
      read_machine_placement: () =>
        placement([
          ["local", { ...healthy, occupied: 3 }],
          [remote.id, ready],
          ["worker-b", healthy],
        ]),
    };
    const selected = value(select(target));
    if (!worktree) {
      expect(selected.data.machine_id).toBe("local");
      expect(selected.events.at(-1)?.payload).toMatchObject({
        excluded: [
          {
            machine_id: remote.id,
            reasons: [expect.stringContaining("策略未知")],
          },
          {
            machine_id: "worker-b",
            reasons: [expect.stringContaining("策略未知")],
          },
        ],
      });
      return;
    }
    expect(selected.data.machine_id).toBe(remote.id);
    expect(selected.events.at(-1)?.payload).toMatchObject({
      excluded: [
        {
          machine_id: "worker-b",
          reasons: [expect.stringContaining("尚未验证")],
        },
      ],
    });
    const bound = apply(target, selected);
    const repeated = value(
      select({ ...bound, read_machine_placement: () => placement() }),
    );
    expect(repeated.data).toEqual(selected.data);
    expect(repeated.events).toEqual([]);
  },
);

test("implicit placement uses the requested role version and does not move an existing assignment", () => {
  const s = preferRemote();
  const target: CommandState = {
    ...s,
    roles: [
      ...s.roles,
      ...s.roles
        .filter((r) => r.role_id === "coder")
        .map((r) => ({ ...r, role_version: 2, worktree: "write" as const })),
    ],
  };
  expect(value(select(target)).data).toMatchObject({
    role_version: 2,
    machine_id: "local",
  });
  const pinned = value(select(target, { role_version: 1 }));
  expect(pinned.data).toMatchObject({ role_version: 1, machine_id: remote.id });
  const repeated = value(select(apply(target, pinned)));
  expect(repeated.data).toEqual(pinned.data);
  expect(repeated.events).toEqual([]);
});

test("selection records sorted scores and exclusions, never redeems an unverified tag or an expired proof", () => {
  const s = state();
  const stale = { ...remote, id: "stale", tags: ["godot"] };
  const multi = {
    ...s,
    machines: [stale, remote, machine()],
    roles: s.roles.map((r) => ({
      ...r,
      required_capabilities: ["godot>=4.9"],
    })),
    work_items: s.work_items.map((w) => ({
      ...w,
      requirements: { capabilities: ["godot=4.10.0"] },
    })),
    read_machine_placement: () =>
      placement([
        [remote.id, healthy],
        ["local", { ...healthy, capabilities: [] }],
        [
          stale.id,
          {
            ...healthy,
            capabilities: [{ key: "godot", version: "4.11", available: false }],
          },
        ],
      ]),
  };
  const e = value(select(multi));
  expect(e.events.at(-1)).toMatchObject({
    type: "machine_selected",
    card_id: id("card", 1),
    actor: human,
    payload: {
      work_item_id: id("work_item", 1),
      assignment_id: e.data.id,
      machine_id: remote.id,
      candidates: [{ machine_id: remote.id, remaining_ratio: 1 }],
      excluded: [
        {
          machine_id: "local",
          reasons: expect.arrayContaining(["godot=4.10.0：未验证"]),
        },
        {
          machine_id: "stale",
          reasons: expect.arrayContaining(["godot>=4.9：已过期"]),
        },
      ],
    },
  });
  const tooOld = {
    ...multi,
    read_machine_placement: () =>
      placement([
        [
          remote.id,
          {
            ...healthy,
            capabilities: [{ key: "godot", version: "4.8", available: true }],
          },
        ],
      ]),
  };
  expect(select(tooOld)).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("godot>=4.9：版本不满足") },
  });
  const explicit = value(select(tooOld, { machine_id: remote.id }));
  expect(explicit.events.map((e) => e.type)).toEqual(["work_item_assigned"]);
  expect(
    select(
      { ...multi, machines: [remote] },
      { machine_id: remote.id, os: "linux" },
    ).ok,
  ).toBe(false);
});

test.each([
  [{ worktree_preparation: "expired" }, "准备证据已过期"],
  [{ worktree_preparation: "invalid" }, "准备证据无效"],
  [{ worktree_preparation: "stale" }, "准备证据待重新验证（PATH 或 env 已变更"],
  [{ limit: 0 }, "容量配置不可用"],
  [{ remote_binding: "disabled" }, "allow_remote_launch"],
  [{ remote_binding: "platform_mismatch" }, "OS 或架构与机器登记不一致"],
  [{ health: null }, "缺少健康快照"],
  [
    { health: { status: "passed", available: false, launch_enabled: true } },
    "已过期",
  ],
  [
    { health: { status: "failed", available: false, launch_enabled: true } },
    "未通过",
  ],
] as const)(
  "implicit remote placement requires fresh trusted evidence (%j)",
  (patch, reason) => {
    const base = state();
    const s: CommandState = {
      ...base,
      roles: base.roles.map((r) => ({ ...r, worktree: "write" })),
      machines: [remote],
      read_machine_placement: () =>
        placement([
          [
            remote.id,
            { ...healthy, worktree_preparation: "verified", ...patch },
          ],
        ]),
    };
    expect(select(s)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(reason) },
    });
    expect(value(select(s, { machine_id: remote.id })).data.machine_id).toBe(
      remote.id,
    );
  },
);

// C-784: the host now derives the proof itself; the selection rule stays the
// same for every state it can report, whoever produced the observation.
test.each(
  (["write", "readonly", "none"] as const).flatMap((worktree) =>
    (
      [undefined, "missing", "invalid", "expired", "stale", "verified"] as const
    ).map((proof) => [worktree, proof] as const),
  ),
)(
  "implicit placement admits a remote under policy %s only with verified preparation (%s); local and explicit are unaffected",
  (worktree, proof) => {
    const base = preferRemote();
    const s: CommandState = {
      ...withoutRepo(base, worktree),
      roles: base.roles.map((r) => ({ ...r, worktree })),
      read_machine_placement: () =>
        placement([
          ["local", { ...healthy, occupied: 3 }],
          [
            remote.id,
            { ...healthy, ...(proof ? { worktree_preparation: proof } : {}) },
          ],
        ]),
    };
    const admitted = worktree === "none" || proof === "verified";
    const selected = value(select(s));
    expect(selected.data.machine_id).toBe(admitted ? remote.id : "local");
    const payload = selected.events.at(-1)?.payload as {
      excluded: { machine_id: string; reasons: string[] }[];
    };
    expect(payload.excluded.map((e) => e.machine_id)).toEqual(
      admitted ? [] : [remote.id],
    );
    if (!admitted)
      expect(payload.excluded[0]?.reasons).toEqual([
        expect.stringContaining("服务端远程 Git 工作树准备"),
      ]);
    expect(value(select(s, { machine_id: remote.id })).data.machine_id).toBe(
      remote.id,
    );
    expect(value(select(s, { machine_id: "local" })).data.machine_id).toBe(
      "local",
    );
  },
);

// C-1060: a never-proven worker that passed its machine check takes one
// controlled first launch; the launch's real preparation records evidence.
describe("first launch on a worker without preparation evidence", () => {
  const firstLaunch = (
    patch: Partial<MachinePlacement>,
    worktree: "write" | "readonly" = "write",
    first: MachinePlacement["first_preparation"] | null = "available",
  ): CommandState => {
    const base = preferRemote();
    return {
      ...withoutRepo(base, worktree),
      roles: base.roles.map((r) => ({ ...r, worktree })),
      read_machine_placement: () =>
        placement([
          ["local", { ...healthy, occupied: 3 }],
          [
            remote.id,
            {
              ...healthy,
              worktree_preparation: "missing",
              ...(first ? { first_preparation: first } : {}),
              ...patch,
            },
          ],
        ]),
    };
  };

  test.each(["write", "readonly"] as const)(
    "an available first launch is selected under policy %s and audited",
    (worktree) => {
      const selected = value(select(firstLaunch({}, worktree)));
      expect(selected.data.machine_id).toBe(remote.id);
      expect(selected.events.at(-1)).toMatchObject({
        type: "machine_selected",
        payload: {
          candidates: [
            { machine_id: remote.id, first_preparation: true },
            { machine_id: "local" },
          ],
          excluded: [],
        },
      });
      const payload = selected.events.at(-1)?.payload as
        | { candidates: Record<string, unknown>[] }
        | undefined;
      expect(payload?.candidates[1]).not.toHaveProperty("first_preparation");
    },
  );

  test.each([
    ["in_flight", "本项目已有指派在这台机器首发"],
    ["failed", "首发启动准备失败，未登记证据；修复后用 --machine 显式指派一次"],
    [undefined, "尚未验证（角色工作树策略：write）"],
  ] as const)(
    "a first launch that is %s falls back to another machine",
    (first, reason) => {
      const s = firstLaunch({}, "write", first ?? null);
      const selected = value(select(s));
      expect(selected.data.machine_id).toBe("local");
      expect(selected.events.at(-1)?.payload).toMatchObject({
        excluded: [
          {
            machine_id: remote.id,
            reasons: [expect.stringContaining(reason)],
          },
        ],
      });
      expect(value(select(s, { machine_id: remote.id })).data.machine_id).toBe(
        remote.id,
      );
    },
  );

  test.each(["invalid", "expired", "stale"] as const)(
    "only missing evidence is eligible, never %s evidence",
    (proof) => {
      const selected = value(
        select(firstLaunch({ worktree_preparation: proof })),
      );
      expect(selected.data.machine_id).toBe("local");
      expect(selected.events.at(-1)?.payload).toMatchObject({
        excluded: [{ machine_id: remote.id }],
      });
    },
  );

  test.each([
    [{ health: null }, "缺少健康快照"],
    [{ health: { status: "failed", available: false } }, "健康检查未通过"],
    [{ capabilities: [] }, "harness.codex：未验证"],
    [{ observation_target_matches: false }, "请重新检查"],
    [{ remote_binding: "disabled" }, "allow_remote_launch 未开启"],
    [{ preparation_cooldown_until: "2999-01-01T00:00:00.000Z" }, "冷却至"],
  ] as const)(
    "a first launch still requires a passing machine check (%j)",
    (patch, reason) => {
      const selected = value(select(firstLaunch(patch)));
      expect(selected.data.machine_id).toBe("local");
      expect(selected.events.at(-1)?.payload).toMatchObject({
        excluded: [
          {
            machine_id: remote.id,
            reasons: expect.arrayContaining([expect.stringContaining(reason)]),
          },
        ],
      });
    },
  );
});

test("repeated assignments stay fixed even after health changes; release cannot reassign", () => {
  const effect = value(select({ ...state(), machines: [remote] }));
  const s = apply(state(), effect);
  expect(value(select({ ...s, machines: [] })).data.machine_id).toBe(remote.id);
  expect(select(s, { machine_id: "local" })).toMatchObject({
    ok: false,
    error: { code: "invariant_violation" },
  });
  expect(
    select({
      ...s,
      assignments: s.assignments.map((a) => ({ ...a, status: "released" })),
    }).ok,
  ).toBe(false);
  const cause = effect.events[0];
  if (!cause) throw new Error("missing assignment event");
  // P2b-01 registers remote targets but cannot start them through local runtime.
  expect(
    queueRun(
      s,
      { kind: "system", project_id: s.project_id },
      {
        assignment_id: effect.data.id,
        kind: "initial",
        model: "fixture",
        agent_cli_version: "fixture",
        trigger_event_id: cause.id,
      },
      ports(),
    ).ok,
  ).toBe(false);
});

test.each([
  "missing_tags",
  "prefer_control",
  "full_control",
  "specific_capability",
])(
  "automatic verifiers use the shared selection and deferral policy: %s",
  (scenario) => {
    const s = state();
    const delivery: Delivery = {
      id: id("delivery", 1),
      work_item_id: id("work_item", 1),
      run_id: id("run", 1),
      kind: "code",
      summary: "Fixture",
      subject,
      evidence: [],
      attachments: [],
      known_gaps: [],
      requested_verifiers: [id("work_item", 2)],
      status: "submitted",
    };
    const target: CommandState = {
      ...s,
      machines:
        scenario !== "missing_tags"
          ? [...(s.machines ?? []), remote]
          : (s.machines ?? []),
      roles: s.roles.map((r) => ({
        ...r,
        ...(scenario === "specific_capability"
          ? { required_capabilities: ["godot"] }
          : {}),
        required_machine_tags: scenario === "missing_tags" ? ["gpu"] : [],
      })),
      project_preferences: [
        {
          id: s.project_id,
          auto_merge_after_minutes: null,
          system_auto_assign_verifiers: true,
        },
      ],
      read_machine_placement: () =>
        placement([
          [
            "local",
            { ...healthy, occupied: scenario === "full_control" ? 4 : 3 },
          ],
          [remote.id, healthy],
        ]),
      deliveries: [delivery],
      employees: [
        {
          id: id("employee", 1),
          name: "Reviewer",
          title: "Reviewer",
          bio: "",
          avatar: null,
          role_id: "reviewer",
          launch_profile_ref: null,
          status: "active",
          created_at: now,
          updated_at: now,
        },
      ],
    };
    const effect = value(
      autoAssignVerifier(
        target,
        { kind: "system", project_id: s.project_id },
        { work_item_id: id("work_item", 2) },
        ports(),
      ),
    );
    if (scenario !== "missing_tags") {
      expect(effect.data?.machine_id).toBe(
        scenario === "prefer_control" ? "local" : remote.id,
      );
      expect(effect.events.at(-1)?.type).toBe("machine_selected");
      return;
    }
    expect(effect.data).toBeNull();
    expect(effect.token_requests).toEqual([]);
    expect(effect.changes.some((c) => c.collection === "assignments")).toBe(
      false,
    );
    expect(effect.events).toMatchObject([
      { type: "system_assignment_deferred" },
    ]);
  },
);

test("an implicit interactive request hands an actionable gap to Ops once; explicit and unauthorized failures are atomic", () => {
  const s = {
    ...state(),
    machines: [remote],
    read_machine_placement: () => placement(),
  };
  const params = { work_item_id: id("work_item", 1), role_id: "coder" };
  const effect = value(assignOrDefer(s, human, params, ports()));
  expect(effect.events).toMatchObject([
    {
      type: "system_assignment_deferred",
      actor: human,
      payload: {
        interactive: true,
        reason: expect.stringContaining("allow_remote_launch"),
      },
    },
  ]);
  expect(effect.token_requests).toEqual([]);
  expect(effect.changes).toEqual([]);
  expect(
    value(assignOrDefer(apply(s, effect), human, params, ports())).events,
  ).toEqual([]);
  expect(assignOrDefer(s, actor(), params, ports()).ok).toBe(false);
  expect(
    assignOrDefer(s, human, { ...params, machine_id: "unregistered" }, ports())
      .ok,
  ).toBe(false);
});

test("MC-4 ranks by the tightest required slot without moving an existing assignment", () => {
  const s = state();
  const slots = (limit: number, occupied: number) => ({ limit, occupied });
  const multi: CommandState = {
    ...s,
    machines: [machine(), remote],
    roles: s.roles.map((r) => ({ ...r, required_capabilities: ["godot>=4"] })),
    read_machine_placement: () =>
      placement([
        [
          "local",
          {
            ...healthy,
            limit: 10,
            occupied: 1,
            resources: new Map([["godot", slots(4, 3)]]),
          },
        ],
        [
          remote.id,
          {
            ...healthy,
            occupied: 2,
            resources: new Map([["blender", slots(1, 1)]]),
          },
        ],
      ]),
  };
  const selected = value(select(multi));
  expect(selected.data.machine_id).toBe(remote.id);
  expect(selected.events.at(-1)?.payload).toMatchObject({
    candidates: [
      { machine_id: remote.id, remaining_ratio: 0.5 },
      {
        machine_id: "local",
        remaining_ratio: 0.25,
        resources: [{ key: "godot", limit: 4, occupied: 3 }],
      },
    ],
  });
  const bound = apply(multi, selected);
  expect(
    value(select({ ...bound, read_machine_placement: () => placement() })).data
      .machine_id,
  ).toBe(remote.id);
});

test("C-716 ranks a machine whose project quota is full after a free eligible one", () => {
  const s = state();
  const slots = (limit: number, occupied: number) => ({ limit, occupied });
  const at = (
    local: Partial<MachinePlacement>,
    worker: Partial<MachinePlacement>,
  ): CommandState => ({
    ...s,
    machines: [machine(), remote],
    roles: s.roles.map((r) => ({ ...r, required_capabilities: ["godot>=4"] })),
    read_machine_placement: () =>
      placement([
        ["local", { ...healthy, limit: 12, occupied: 3, ...local }],
        [remote.id, { ...healthy, limit: 6, occupied: 4, ...worker }],
      ]),
  });
  // Project limit: local has far more machine room, but the project's own 3 are used.
  const projectFull = value(
    select(at({ project_quota: { limit: slots(3, 3) } }, {})),
  );
  expect(projectFull.data.machine_id).toBe(remote.id);
  expect(projectFull.events.at(-1)?.payload).toMatchObject({
    machine_id: remote.id,
    candidates: [
      { machine_id: remote.id },
      {
        machine_id: "local",
        project_limit: { limit: 3, occupied: 3 },
        remaining_ratio: 0,
        full: ["项目上限 3/3"],
      },
    ],
  });
  expect(projectFull.events.at(-1)?.payload).not.toHaveProperty("queued_on");
  // A project-level resource ceiling and a machine-level slot rank the same way.
  for (const local of [
    { project_quota: { resources: new Map([["godot", slots(1, 1)]]) } },
    { resources: new Map([["godot", slots(2, 2)]]) },
  ]) {
    const effect = value(select(at(local, {})));
    expect(effect.data.machine_id).toBe(remote.id);
    expect(effect.events.at(-1)?.payload).toMatchObject({
      candidates: [
        { machine_id: remote.id },
        {
          machine_id: "local",
          remaining_ratio: 0,
          full: [expect.stringMatching(/godot 名额 (1\/1|2\/2)$/)],
        },
      ],
    });
  }
  // An unrelated resource ceiling does not count against this item.
  expect(
    value(
      select(
        at(
          { project_quota: { resources: new Map([["blender", slots(1, 1)]]) } },
          {},
        ),
      ),
    ).data.machine_id,
  ).toBe("local");
  // A zero project ceiling is full, never NaN.
  expect(
    value(select(at({ project_quota: { limit: slots(0, 0) } }, {}))).data
      .machine_id,
  ).toBe(remote.id);
});

test("C-716 queues on the best full machine and names the limit when all are full", () => {
  const s = state();
  const full: CommandState = {
    ...s,
    machines: [machine(), remote],
    read_machine_placement: () =>
      placement([
        [
          "local",
          {
            ...healthy,
            limit: 12,
            occupied: 3,
            project_quota: { limit: { limit: 3, occupied: 3 } },
          },
        ],
        [remote.id, { ...healthy, limit: 4, occupied: 4 }],
      ]),
  };
  const effect = value(select(full));
  // Unchanged ordering among full machines: registry order breaks the tie.
  expect(effect.data.machine_id).toBe("local");
  const selected = effect.events.find((e) => e.type === "machine_selected");
  expect(selected?.payload).toMatchObject({
    machine_id: "local",
    queued_on: ["项目上限 3/3"],
    candidates: [
      { machine_id: "local", full: ["项目上限 3/3"] },
      { machine_id: remote.id, full: ["机器上限 4/4"] },
    ],
  });
  expect(effect.timeline.at(-1)?.body).toContain(
    "合格机器均已满，在 local 排队（项目上限 3/3）",
  );
});

test("C-716 an existing assignment stays on its machine when that machine's project quota fills", () => {
  const s = state();
  const multi: CommandState = {
    ...s,
    machines: [machine(), remote],
    read_machine_placement: () =>
      placement([
        ["local", { ...healthy, limit: 12, occupied: 3 }],
        [remote.id, { ...healthy, limit: 6, occupied: 4 }],
      ]),
  };
  const first = value(select(multi));
  expect(first.data.machine_id).toBe("local");
  const bound = apply(multi, first);
  const repeated = value(
    select({
      ...bound,
      read_machine_placement: () =>
        placement([
          [
            "local",
            {
              ...healthy,
              limit: 12,
              occupied: 3,
              project_quota: { limit: { limit: 3, occupied: 3 } },
            },
          ],
          [remote.id, { ...healthy, limit: 6, occupied: 0 }],
        ]),
    }),
  );
  expect(repeated.data).toEqual(first.data);
  expect(repeated.events).toEqual([]);
});

test.each([
  [undefined, [], "启动配置未知"],
  ["claude-code", [], "harness.claude-code：未验证"],
  [
    "claude-code",
    [{ available: false, version: "2.0" }],
    "harness.claude-code：已过期",
  ],
  [
    "claude-code",
    [{ available: true, version: null }],
    "harness.claude-code：缺少版本",
  ],
] as const)(
  "remote launch requires fresh version evidence; local keeps registry rules (%s, %j)",
  (harness, proof, reason) => {
    const worker = {
      ...healthy,
      capabilities: [
        ...healthy.capabilities,
        ...proof.map((c) => ({ ...c, key: "harness.claude-code" })),
      ],
    };
    const effect = value(
      select({
        ...preferRemote(),
        read_machine_placement: () => ({
          harness,
          machines: new Map([[remote.id, worker]]),
        }),
      }),
    );
    expect(effect.data.machine_id).toBe("local");
    expect(effect.events.at(-1)).toMatchObject({
      type: "machine_selected",
      payload: {
        excluded: [
          { machine_id: remote.id, reasons: [expect.stringContaining(reason)] },
        ],
      },
    });
  },
);

test("only a released pre-Run snapshot failure can reselect a different machine for the same item", () => {
  const io = ports();
  const base = preferRemote();
  const ops = {
    ...actor(4, "pm"),
    allowed_tools: ["release_assignment", "assign"] as const,
  };
  const s: CommandState = {
    ...base,
    assignments: base.assignments.map((a) =>
      a.scope === "standing" ? { ...a, standing_mode: "ops" } : a,
    ),
    work_items: base.work_items.map((w) =>
      w.kind === "produce" ? { ...w, status: "todo" } : w,
    ),
  };
  const params = { role_id: "coder", work_item_id: id("work_item", 1) };
  const first = value(assign(s, human, params, io));
  expect(first.data.machine_id).toBe(remote.id);
  const before = apply(s, first),
    card = id("card", 1);
  const failure = {
    id: io.ids.nextEventId(),
    seq: io.ids.nextEventSequence(s.project_id, card),
    card_id: card,
    created_at: now,
    type: "bell_delivery_failed",
    actor: { kind: "system" as const, project_id: s.project_id },
    payload: { assignment_id: first.data.id, reason: "snapshot_unavailable" },
  };
  const failed = { ...before, events: [...before.events, failure] };
  expect(value(assign(failed, human, params, io)).data.id).toBe(first.data.id);
  const release = value(
    releaseAssignment(failed, ops, { assignment_id: first.data.id }, io),
  );
  const released = apply(failed, release);
  const reassign = (state: CommandState) => assign(state, ops, params, io);
  for (const events of [
    before.events,
    [...before.events, ...release.events],
    [...before.events, { ...failure, actor: human }, ...release.events],
    [
      ...released.events.filter((e) => e.id !== failure.id),
      { ...failure, seq: 99 },
    ],
  ]) {
    expect(reassign({ ...released, events }).ok).toBe(false);
  }
  expect(
    reassign({
      ...released,
      runs: [{ ...run(), assignment_id: first.data.id, status: "completed" }],
    }).ok,
  ).toBe(false);
  // C-716: a human or PM may name another eligible machine directly; the
  // machine where the first launch failed needs an explicit confirmation.
  expect(
    value(assign(released, ops, { ...params, machine_id: "local" }, io)).data,
  ).toMatchObject({
    machine_id: "local",
    recovery: { previous_assignment_id: first.data.id },
  });
  const sameMachine = assign(
    released,
    human,
    { ...params, machine_id: remote.id },
    io,
  );
  expect(!sameMachine.ok && sameMachine.error.message).toContain(
    `首发在 ${remote.id} 上失败`,
  );
  expect(
    assign(released, human, { ...params, machine_id: "unknown-machine" }, io)
      .ok,
  ).toBe(false);
  const confirmed = value(
    assign(
      released,
      human,
      { ...params, machine_id: remote.id, confirm_same_machine: true },
      io,
    ),
  );
  expect(confirmed.data).toMatchObject({
    machine_id: remote.id,
    recovery: {
      previous_assignment_id: first.data.id,
      same_machine_confirmed_by: "human:M-1",
    },
  });
  expect(confirmed.timeline.at(-1)?.body).toContain("首发失败的原机器");
  // A repeat returns the successor instead of creating another one.
  expect(
    value(
      assign(
        apply(released, confirmed),
        human,
        { ...params, machine_id: remote.id, confirm_same_machine: true },
        io,
      ),
    ).events,
  ).toEqual([]);
  // Confirmation never turns an assignment that has not been released into a retry.
  expect(
    assign(
      failed,
      human,
      { ...params, machine_id: remote.id, confirm_same_machine: true },
      io,
    ).ok,
  ).toBe(false);
  expect(
    value(assignOrDefer({ ...released, machines: [remote] }, human, params, io))
      .token_requests,
  ).toEqual([]);
  const recovered = value(
    reassign({
      ...released,
      roles: [...released.roles, { ...role("coder"), role_version: 2 }],
    }),
  );
  expect(recovered.data).toMatchObject({
    machine_id: "local",
    work_item_id: params.work_item_id,
    role_version: 1,
    recovery: { previous_assignment_id: first.data.id, source: "main" },
  });
  expect(recovered.data.id).not.toBe(first.data.id);
  expect(recovered.events.at(-1)).toMatchObject({
    type: "machine_selected",
    payload: {
      excluded: [
        {
          machine_id: remote.id,
          reasons: [expect.stringContaining("上次首发")],
        },
      ],
    },
  });
  const next = apply(released, recovered);
  expect(next.assignments.find((a) => a.id === first.data.id)).toMatchObject({
    status: "released",
    machine_id: remote.id,
  });
  expect(
    next.work_items.find((w) => w.id === params.work_item_id)?.assignment_id,
  ).toBe(recovered.data.id);
  expect(
    next.work_items.find((w) => w.kind === "verify")?.target_work_item_id,
  ).toBe(params.work_item_id);
  expect(value(reassign(next)).events).toEqual([]);
});

// C-738: a chain of cleaned preparation retries is still a never-dispatched queue.
test.each([0, 1, 2])(
  "C-527: explicit prelaunch cancellation allows checked reassignment (cleaned preparation retries: %s)",
  (retries) => {
    const retry = retries > 0;
    const io = ports(),
      base = preferRemote();
    const s: CommandState = {
      ...base,
      work_items: base.work_items.map((w) =>
        w.kind === "produce" ? { ...w, status: "todo" } : w,
      ),
    };
    const work = { role_id: "coder", work_item_id: id("work_item", 1) };
    const first = value(assign(s, human, work, io));
    const placed = apply(s, first);
    const pending = value(
      queueRun(
        placed,
        human,
        { assignment_id: first.data.id, model: "m", agent_cli_version: "v" },
        io,
      ),
    );
    let before = apply(placed, pending);
    let target = pending.data;
    for (let n = 0; n < retries; n++) {
      const system = { kind: "system" as const, project_id: s.project_id };
      before = apply(
        before,
        value(
          abortDispatch(
            before,
            system,
            { run_id: target.id, reason: "directory preparation failed" },
            io,
          ),
        ),
      );
      const recovered = value(
        recoverPreparation(
          before,
          system,
          {
            run_id: target.id,
            category: "preparation_queue_timeout",
            expected_runtime_ref: null,
            cleanup_complete: true,
            execution_exited: true,
            backoff_ms: 60_000,
          },
          io,
        ),
      );
      if (!recovered.data) throw new Error("Missing preparation retry");
      before = apply(before, recovered);
      target = recovered.data;
    }
    const params = {
      assignment_id: first.data.id,
      cancel_queued_run_id: target.id,
    };
    const permit = { ...io, unreservedAssignment: () => true };
    if (retry) {
      const proof = before.events.find((e) => e.id === target.trigger_event_id);
      if (!proof) throw new Error("Missing recovery proof");
      for (const events of [
        before.events.filter((e) => e.id !== proof.id),
        before.events.map((e) =>
          e.id === proof.id ? { ...e, actor: human } : e,
        ),
        [
          ...before.events,
          {
            ...proof,
            type: "run_dispatched",
            payload: { run_id: pending.data.id },
          },
        ],
      ]) {
        expect(
          releaseAssignment({ ...before, events }, human, params, permit).ok,
        ).toBe(false);
      }
    }
    expect(first.data.machine_id).toBe(remote.id);
    expect(releaseAssignment(before, human, params, io).ok).toBe(false);
    expect(
      releaseAssignment(
        {
          ...before,
          runs: before.runs.map((r) =>
            r.id === target.id ? { ...r, status: "dispatched" } : r,
          ),
        },
        human,
        params,
        permit,
      ).ok,
    ).toBe(false);
    expect(
      releaseAssignment(
        {
          ...before,
          assignments: before.assignments.map((a) =>
            a.id === first.data.id ? { ...a, session_ref: "existing" } : a,
          ),
        },
        human,
        params,
        permit,
      ).ok,
    ).toBe(false);
    const release = value(releaseAssignment(before, human, params, permit));
    const after = apply(before, release);
    expect(release.events.map((e) => e.type)).toEqual([
      "run_dispatch_aborted",
      "assignment_released",
    ]);
    expect(after.runs.map((r) => r.status)).toEqual(
      Array(retries + 1).fill("cancelled"),
    );
    if (retry)
      expect(
        assign(
          {
            ...after,
            events: after.events.filter(
              (e) => e.id !== target.trigger_event_id,
            ),
          },
          human,
          work,
          io,
        ).ok,
      ).toBe(false);
    expect(value(assign(after, human, work, io)).data).toMatchObject({
      machine_id: "local",
      work_item_id: work.work_item_id,
      role_version: first.data.role_version,
    });
    // C-716: an explicit machine is accepted. Only a preparation failure makes
    // the original machine need a same-machine confirmation; a cancelled queue
    // that never started is not a failed first launch.
    expect(
      value(assign(after, human, { ...work, machine_id: "local" }, io)).data
        .machine_id,
    ).toBe("local");
    const back = assign(after, human, { ...work, machine_id: remote.id }, io);
    expect(back.ok).toBe(!retry);
    expect(
      value(
        assign(
          after,
          human,
          { ...work, machine_id: remote.id, confirm_same_machine: true },
          io,
        ),
      ).data,
    ).toMatchObject({ machine_id: remote.id });
  },
);

test.each([
  [
    { preparation_cooldown_until: "2030-01-01T00:00:00.000Z" },
    "连续启动准备失败",
  ],
  [
    {
      health: {
        status: "failed",
        available: false,
        blockers: ["worker helper 落后（已装 1，需要 2）"],
      },
    },
    "已装 1，需要 2",
  ],
] as const)(
  "an unavailable worker is skipped without changing registry status",
  (fact, reason) => {
    const result = value(
      select({
        ...preferRemote(),
        read_machine_placement: () =>
          placement([
            ["local", { ...healthy, occupied: 3 }],
            [remote.id, { ...healthy, ...fact }],
          ]),
      }),
    );
    expect(result.data.machine_id).toBe("local");
    expect(result.events.at(-1)?.payload).toMatchObject({
      excluded: [
        { machine_id: remote.id, reasons: [expect.stringContaining(reason)] },
      ],
    });
  },
);

/**
 * C-850: `android.any` goes to a machine with an idle device first, then one
 * with a free emulator; slots, project quota and reservations rank first and
 * explicit `android.emulator` / `android.device` requirements are unchanged.
 */
test("C-850 android.any prefers a machine with an idle device, without overriding capacity, quota or reservations", () => {
  const s = state();
  const slots = (limit: number, occupied: number) => ({ limit, occupied });
  const android: MachinePlacement = {
    ...healthy,
    capabilities: [
      ...healthy.capabilities,
      { key: "android.any", version: null, available: true },
      { key: "android.emulator", version: null, available: true },
      { key: "android.device", version: null, available: true },
    ],
    resources: new Map([["android.emulator", slots(1, 0)]]),
  };
  const at = (
    capability: string,
    local: Partial<MachinePlacement>,
    worker: Partial<MachinePlacement>,
  ): CommandState => ({
    ...s,
    machines: [machine(), remote],
    roles: s.roles.map((r) => ({ ...r, required_capabilities: [capability] })),
    read_machine_placement: () =>
      placement([
        // local has more room by every existing rule.
        ["local", { ...android, limit: 10, occupied: 0, ...local }],
        [remote.id, { ...android, limit: 4, occupied: 2, ...worker }],
      ]),
  });
  const noDevice = { idle_devices: { "android.device": 0 } };
  const oneDevice = { idle_devices: { "android.device": 1 } };

  // Only the worker has an idle device; local only a free emulator.
  const preferred = value(select(at("android.any", noDevice, oneDevice)));
  expect(preferred.data.machine_id).toBe(remote.id);
  expect(preferred.events.at(-1)?.payload).toMatchObject({
    candidates: [
      { machine_id: remote.id, free_option: "android.device" },
      { machine_id: "local", free_option: "android.emulator" },
    ],
    alternative: {
      key: "android.any",
      option: "android.device",
      reason: "有空闲真机，优先",
    },
    selection_order: [
      "has_capacity",
      "not_reserved",
      "free_alternative",
      "control_host",
      "affinity",
      "remaining_ratio",
      "preference_rank",
      "machine_id",
    ],
  });
  // Both have an idle device: the existing rules decide.
  expect(
    value(select(at("android.any", oneDevice, oneDevice))).data.machine_id,
  ).toBe("local");
  // No idle device anywhere: a free emulator beats nothing free.
  const emulator = value(
    select(
      at("android.any", noDevice, {
        ...noDevice,
        resources: new Map([["android.emulator", slots(1, 1)]]),
      }),
    ),
  );
  expect(emulator.data.machine_id).toBe("local");
  expect(emulator.events.at(-1)?.payload).toMatchObject({
    alternative: {
      option: "android.emulator",
      reason: "合格机器都没有空闲真机，用空闲的模拟器",
    },
  });
  const flipped = value(
    select(
      at(
        "android.any",
        {
          ...noDevice,
          resources: new Map([["android.emulator", slots(1, 1)]]),
        },
        noDevice,
      ),
    ),
  );
  expect(flipped.data.machine_id).toBe(remote.id);
  // Nothing free on either: existing rules, recorded as such.
  const none = value(
    select(
      at(
        "android.any",
        {
          ...noDevice,
          resources: new Map([["android.emulator", slots(1, 1)]]),
        },
        {
          ...noDevice,
          resources: new Map([["android.emulator", slots(1, 1)]]),
        },
      ),
    ),
  );
  expect(none.data.machine_id).toBe("local");
  expect(none.events.at(-1)?.payload).toMatchObject({
    candidates: [
      { machine_id: "local", free_option: null },
      { machine_id: remote.id, free_option: null },
    ],
    alternative: { option: null },
  });

  // The idle device's machine is at its run limit: capacity ranks first.
  const full = value(
    select(at("android.any", noDevice, { ...oneDevice, occupied: 4 })),
  );
  expect(full.data.machine_id).toBe("local");
  expect(full.events.at(-1)?.payload).toMatchObject({
    alternative: {
      option: "android.emulator",
      reason: "有空闲模拟器；有空闲真机的机器按名额或预约排在后面",
    },
  });
  // Its project quota is full, or its device slot: the same.
  for (const worker of [
    { ...oneDevice, project_quota: { limit: slots(1, 1) } },
    {
      ...oneDevice,
      project_quota: { resources: new Map([["android.device", slots(1, 1)]]) },
    },
    {
      ...oneDevice,
      resources: new Map([
        ["android.emulator", slots(1, 1)],
        ["android.device", slots(1, 1)],
      ]),
    },
  ])
    expect(
      value(select(at("android.any", noDevice, worker))).data.machine_id,
    ).toBe("local");
  // Another project reserved its device: not idle for this project.
  expect(
    value(
      select(
        at("android.any", noDevice, {
          ...oneDevice,
          reserved: ["android.device"],
        }),
      ),
    ).data.machine_id,
  ).toBe("local");
  // A device that is listed but not verified does not count.
  expect(
    value(
      select(
        at("android.any", noDevice, {
          ...oneDevice,
          capabilities: android.capabilities.filter(
            (c) => c.key !== "android.device",
          ),
        }),
      ),
    ).data.machine_id,
  ).toBe("local");

  // Explicit requirements rank exactly as before: no alternative, no option.
  for (const capability of ["android.emulator", "android.device"]) {
    const explicit = value(select(at(capability, noDevice, oneDevice)));
    expect(explicit.data.machine_id).toBe("local");
    expect(explicit.events.at(-1)?.payload).not.toHaveProperty("alternative");
    const payload = explicit.events.at(-1)?.payload as
      | { candidates: Record<string, unknown>[] }
      | undefined;
    expect(payload?.candidates.length).toBe(2);
    expect(payload?.candidates.some((c) => "free_option" in c)).toBe(false);
  }
});
