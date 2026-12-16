import { expect, test } from "vitest";
import {
  ADDED_PRODUCER_GRACE_MS,
  autoAssignProducer,
  type CardHold,
  type CommandState,
  createWorkItem,
  DEFAULT_UNASSIGNED_STALL_MS,
  DISPATCH_STALL_ATTENTION,
  type Employee,
  replacePrimaryWorkItem,
  reportUnassignedStalls,
  type WorkItem,
  type WorkItemId,
} from "../index.js";
import {
  apply,
  fixture,
  human,
  id,
  now,
  ports,
  value,
} from "./test-fixtures.js";

const system = { kind: "system" as const, project_id: human.project_id };
const later = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
const at = (iso: string) => ({ ...ports(), clock: { now: () => iso } });

/** Card 1 in progress with an active producer; card 2 in progress and empty. */
function base(): CommandState {
  const f = fixture();
  const employee: Employee = {
    id: id("employee", 1),
    name: "作者",
    title: "开发",
    bio: "",
    avatar: null,
    role_id: "coder",
    launch_profile_ref: null,
    status: "active",
    created_at: now,
    updated_at: now,
  };
  return { ...f, employees: [employee] };
}

function addProducer(
  state: CommandState,
  extra: { depends_on?: WorkItemId[]; required?: boolean } = {},
  card = id("card", 2),
) {
  const effect = value(
    createWorkItem(
      state,
      human,
      {
        card_id: card,
        title: "音效",
        kind: "produce",
        role_id: "coder",
        required: extra.required ?? true,
        completion_criteria: ["done"],
        ...(extra.depends_on ? { depends_on: extra.depends_on } : {}),
      },
      ports(),
    ),
  );
  return { state: apply(state, effect), item: effect.data as WorkItem };
}

const auto = (
  state: CommandState,
  item: WorkItemId,
  iso = later(ADDED_PRODUCER_GRACE_MS),
) => value(autoAssignProducer(state, system, { work_item_id: item }, at(iso)));

const patrol = (state: CommandState, iso: string) =>
  value(reportUnassignedStalls(state, system, at(iso)));

const stalls = (effect: ReturnType<typeof patrol>) =>
  effect.events.filter((e) => e.type === DISPATCH_STALL_ATTENTION);

test("a producer added to an in-progress card is assigned automatically and only once", () => {
  const { state, item } = addProducer(base());
  // PM gets the grace period to assign it themselves.
  const early = auto(state, item.id, later(ADDED_PRODUCER_GRACE_MS - 1));
  expect(early.data).toBeNull();
  expect(early.events).toEqual([]);
  const effect = auto(state, item.id);
  expect(effect.data).toMatchObject({
    work_item_id: item.id,
    employee_id: id("employee", 1),
  });
  expect(effect.events[0]).toMatchObject({
    type: "work_item_assigned",
    payload: { added_producer: true, assigned_by: "system" },
  });
  expect(effect.timeline[0]?.body).toContain("进行中卡片的新产出项");
  expect(effect.token_requests).toHaveLength(1);
  expect(auto(apply(state, effect), item.id).data).toBeNull();
});

test("the replacement that takes over the primary slot is assigned automatically", () => {
  const f = base();
  // The retired primary's owner must be released before the swap.
  const released: CommandState = {
    ...f,
    assignments: f.assignments.map((a) =>
      a.id === id("assignment", 1) ? { ...a, status: "released" } : a,
    ),
    runs: f.runs.map((r) =>
      r.assignment_id === id("assignment", 1)
        ? { ...r, status: "completed", outcome: "completed" }
        : r,
    ),
  };
  const { state, item } = addProducer(released, {}, id("card", 1));
  const swapped = apply(
    state,
    value(
      replacePrimaryWorkItem(
        state,
        human,
        {
          work_item_id: id("work_item", 1),
          replacement_work_item_id: item.id,
          card_id: id("card", 1),
          template_key: "development",
          reason: "改由音效设计做",
        },
        ports(),
      ),
    ),
  );
  const effect = auto(swapped, item.id);
  expect(effect.data?.work_item_id).toBe(item.id);
  expect(effect.events[0]?.payload).toMatchObject({ added_producer: true });
  // The retired primary never comes back.
  expect(auto(swapped, id("work_item", 1)).data).toBeNull();
});

test("manual_assign, unmet dependencies, held cards and template items stay with PM", () => {
  const added = addProducer(base());
  const manual: CommandState = {
    ...added.state,
    work_items: added.state.work_items.map((w) =>
      w.id === added.item.id ? { ...w, manual_assign: true } : w,
    ),
  };
  const manualEffect = auto(manual, added.item.id);
  expect(manualEffect.data).toBeNull();
  expect(manualEffect.events).toEqual([]);

  // Depends on card 1's producer, which is still in progress.
  const waiting = addProducer(
    base(),
    { depends_on: [id("work_item", 1)] },
    id("card", 1),
  );
  expect(auto(waiting.state, waiting.item.id).data).toBeNull();

  const held: CommandState = {
    ...added.state,
    cards: added.state.cards.map((c) =>
      c.id === id("card", 2) ? { ...c, hold: holdOf() } : c,
    ),
  };
  expect(auto(held, added.item.id).data).toBeNull();

  // A template item created with the card (no create_work_item) is unchanged.
  const template: CommandState = {
    ...added.state,
    events: added.state.events.filter((e) => e.type !== "work_item_created"),
  };
  expect(auto(template, added.item.id).data).toBeNull();
});

const holdOf = (): CardHold => ({
  reason: "暂停",
  resume_condition: "人解除",
  set_by: "human",
  set_at: now,
});

/** A required producer nobody can take: no employee holds its role. */
function unstaffed() {
  const added = addProducer({ ...base(), employees: [] });
  return added;
}

test("an unassigned required producer is reported to PM Ops once after the threshold", () => {
  const { state, item } = unstaffed();
  expect(
    stalls(patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS - 60_000))),
  ).toHaveLength(0);
  const effect = patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS));
  const [event] = stalls(effect);
  expect(event).toMatchObject({
    card_id: id("card", 2),
    actor: system,
    payload: {
      kind: "unassigned_producer",
      work_item_id: item.id,
      card_id: id("card", 2),
    },
  });
  expect(effect.timeline).toEqual([
    expect.objectContaining({
      card_id: id("card", 2),
      work_item_id: item.id,
      author: "system",
      body: expect.stringContaining(`${item.id}「音效」`),
    }),
  ]);
  // Same cause: never reported twice.
  const next = apply(state, effect);
  expect(
    stalls(patrol(next, later(3 * DEFAULT_UNASSIGNED_STALL_MS))).filter(
      (e) => (e.payload as { kind: string }).kind === "unassigned_producer",
    ),
  ).toHaveLength(0);
});

test("a producer whose owner was released waits anew and is reported as a new cause", () => {
  const { state, item } = unstaffed();
  const first = apply(state, patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS)));
  const owner = {
    ...first.assignments[0],
    id: id("assignment", 90),
    work_item_id: item.id,
    status: "released",
    created_at: now,
  } as CommandState["assignments"][number];
  const reowned: CommandState = {
    ...first,
    assignments: [...first.assignments, owner],
    work_items: first.work_items.map((w) =>
      w.id === item.id ? { ...w, assignment_id: owner.id } : w,
    ),
  };
  const [event] = stalls(
    patrol(reowned, later(2 * DEFAULT_UNASSIGNED_STALL_MS)),
  ).filter(
    (e) => (e.payload as { kind: string }).kind === "unassigned_producer",
  );
  expect(event?.payload).toMatchObject({
    work_item_id: item.id,
    previous_assignment_id: owner.id,
  });
});

test.each([
  [
    "dependencies not met",
    (s: CommandState) =>
      addProducer(s, { depends_on: [id("work_item", 1)] }, id("card", 1)),
  ],
  [
    "card on hold",
    (s: CommandState) => {
      const a = addProducer(s);
      return {
        ...a,
        state: {
          ...a.state,
          cards: a.state.cards.map((c) =>
            c.id === id("card", 2) ? { ...c, hold: holdOf() } : c,
          ),
        },
      };
    },
  ],
  ...(["done", "cancelled", "backlog", "todo"] as const).map(
    (status) =>
      [
        `card ${status}`,
        (s: CommandState) => {
          const a = addProducer(s);
          return {
            ...a,
            state: {
              ...a.state,
              cards: a.state.cards.map((c) =>
                c.id === id("card", 2) ? { ...c, status } : c,
              ),
            },
          };
        },
      ] as const,
  ),
  [
    "manual assignment",
    (s: CommandState) => {
      const a = addProducer(s);
      return {
        ...a,
        state: {
          ...a.state,
          work_items: a.state.work_items.map((w) =>
            w.id === a.item.id ? { ...w, manual_assign: true } : w,
          ),
        },
      };
    },
  ],
  [
    "optional producer",
    (s: CommandState) => addProducer(s, { required: false }),
  ],
] as const)("no unassigned-producer stall when %s", (_label, make) => {
  const { state } = make({ ...base(), employees: [] });
  expect(
    stalls(patrol(state, later(10 * DEFAULT_UNASSIGNED_STALL_MS))).filter(
      (e) => (e.payload as { kind: string }).kind === "unassigned_producer",
    ),
  ).toEqual([]);
});

test("a project with dispatchable work but no Run for the threshold is reported once", () => {
  const { state, item } = unstaffed();
  const idle: CommandState = {
    ...state,
    runs: state.runs.map((r) => ({
      ...r,
      status: "completed",
      outcome: "completed",
      started_at: now,
      finished_at: now,
    })),
  };
  // A Run still running: not idle.
  expect(
    stalls(patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS))).filter(
      (e) => (e.payload as { kind: string }).kind === "project_idle",
    ),
  ).toEqual([]);
  const effect = patrol(idle, later(DEFAULT_UNASSIGNED_STALL_MS));
  const projectIdle = stalls(effect).filter(
    (e) => (e.payload as { kind: string }).kind === "project_idle",
  );
  expect(projectIdle).toHaveLength(1);
  expect(projectIdle[0]?.card_id).toBeUndefined();
  expect(projectIdle[0]?.payload).toMatchObject({
    work_items: [item.id],
    last_run_activity_at: now,
  });
  // Same idle stretch: once.
  expect(
    stalls(
      patrol(apply(idle, effect), later(4 * DEFAULT_UNASSIGNED_STALL_MS)),
    ).filter((e) => (e.payload as { kind: string }).kind === "project_idle"),
  ).toEqual([]);
  // A standing PM session answering the notice does not open a new stretch.
  const { work_item_id: _w, ...pmBase } = idle.assignments[0] as Extract<
    CommandState["assignments"][number],
    { scope: "work_item" }
  >;
  const answered: CommandState = {
    ...apply(idle, effect),
    assignments: [
      ...idle.assignments,
      { ...pmBase, id: id("assignment", 80), scope: "standing", role_id: "pm" },
    ],
    runs: [
      ...idle.runs,
      {
        ...(idle.runs[0] as CommandState["runs"][number]),
        id: id("run", 80),
        assignment_id: id("assignment", 80),
        started_at: later(DEFAULT_UNASSIGNED_STALL_MS),
        finished_at: later(DEFAULT_UNASSIGNED_STALL_MS + 60_000),
      },
    ],
  };
  expect(
    stalls(patrol(answered, later(4 * DEFAULT_UNASSIGNED_STALL_MS))).filter(
      (e) => (e.payload as { kind: string }).kind === "project_idle",
    ),
  ).toEqual([]);
  // No dispatchable work and every active card waits on a person: nothing
  // to report. (C-1022: an active card nobody waits on is itself reported.)
  const quiet: CommandState = {
    ...idle,
    work_items: idle.work_items.filter((w) => w.id !== item.id),
    human_actions: [1, 2].map(
      (n) =>
        ({
          id: id("human_action", n),
          key: id("human_action", n),
          card_id: id("card", n),
          requested_by: "human",
          instructions: "x",
          why_human: "x",
          expected_return: "x",
          blocked_work_items: [],
          status: "open",
          created_at: now,
        }) as unknown as CommandState["human_actions"][number],
    ),
  };
  expect(stalls(patrol(quiet, later(4 * DEFAULT_UNASSIGNED_STALL_MS)))).toEqual(
    [],
  );
});

test("queued Runs count as dispatchable work only when the host may start them", () => {
  const f = base();
  // Card 1's producer owner has a queued Run; nothing is executing.
  const queued: CommandState = {
    ...f,
    runs: f.runs.map((r) =>
      r.assignment_id === id("assignment", 1)
        ? { ...r, status: "queued", queue_entered_at: now }
        : {
            ...r,
            status: "completed",
            outcome: "completed",
            started_at: now,
            finished_at: now,
          },
    ),
  };
  const idle = (s: CommandState) =>
    stalls(patrol(s, later(DEFAULT_UNASSIGNED_STALL_MS))).filter(
      (e) => (e.payload as { kind: string }).kind === "project_idle",
    );
  expect(idle(queued)[0]?.payload).toMatchObject({
    queued_runs: [id("run", 1)],
    work_items: [],
  });
  for (const held of [
    {
      ...queued,
      cards: queued.cards.map((c) =>
        c.id === id("card", 1) ? { ...c, hold: holdOf() } : c,
      ),
    },
    {
      ...queued,
      runs: queued.runs.map((r) =>
        r.id === id("run", 1)
          ? {
              ...r,
              preparation_retry: {
                source_run_id: id("run", 2),
                ready_at: later(2 * DEFAULT_UNASSIGNED_STALL_MS),
              },
            }
          : r,
      ),
    },
    {
      ...queued,
      assignments: queued.assignments.map((a) =>
        a.id === id("assignment", 1) ? { ...a, external: true } : a,
      ),
    },
  ])
    expect(idle(held)).toEqual([]);
});
