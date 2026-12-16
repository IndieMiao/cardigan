import { expect, test } from "vitest";
import {
  type Card,
  type CommandState,
  DEFAULT_MANUAL_ITEM_REPEAT_MS,
  DEFAULT_PROJECT_IDLE_MS,
  DEFAULT_UNASSIGNED_STALL_MS,
  type Decision,
  type Delivery,
  DISPATCH_STALL_ATTENTION,
  type Event,
  type HumanAction,
  MANUAL_ITEM_STALL,
  PROJECT_IDLE_STALL,
  type Run,
  reportUnassignedStalls,
  updateWorkItem,
  type WorkItem,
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

/**
 * C-1022: cards that stall without anyone being told. SEN-C-876: the code
 * review passed, the only remaining required verifier was a `manual_assign`
 * tester item nobody held, and PM Ops' plan lived only in a comment.
 */
const system = { kind: "system" as const, project_id: human.project_id };
const MIN = 60_000;
const later = (ms: number) => new Date(Date.parse(now) + ms).toISOString();
const at = (iso: string) => ({ ...ports(), clock: { now: () => iso } });
const patrol = (state: CommandState, iso: string) =>
  value(reportUnassignedStalls(state, system, at(iso)));
const ofKind = (effect: ReturnType<typeof patrol>, kind: string) =>
  effect.events.filter(
    (e) =>
      e.type === DISPATCH_STALL_ATTENTION &&
      (e.payload as { kind?: string }).kind === kind,
  );
const manual = (effect: ReturnType<typeof patrol>) =>
  ofKind(effect, MANUAL_ITEM_STALL);
const idle = (effect: ReturnType<typeof patrol>) =>
  ofKind(effect, PROJECT_IDLE_STALL);

const tester = id("work_item", 4);
const delivery = id("delivery", 1);

/** Card 1 after the SEN-C-876 code review passed; card 2 is done. */
function sen876(): CommandState {
  const f = fixture();
  const items = f.work_items.flatMap((w): WorkItem[] => {
    if (w.id === id("work_item", 1))
      return [{ ...w, status: "delivered" } as WorkItem];
    if (w.id === id("work_item", 2))
      return [{ ...w, status: "passed" } as WorkItem];
    return [];
  });
  const testerItem: WorkItem = {
    id: tester,
    card_id: id("card", 1),
    title: "签后包复测",
    kind: "verify",
    role_id: "tester",
    required: true,
    depends_on: [],
    completion_criteria: ["signed build passes"],
    status: "todo",
    manual_assign: true,
    target_work_item_id: id("work_item", 1),
    max_review_rounds: 3,
  };
  return {
    ...f,
    cards: f.cards.map((c) =>
      c.id === id("card", 2) ? { ...c, status: "done" } : c,
    ),
    work_items: [...items, testerItem],
    assignments: f.assignments.filter((a) => a.id !== id("assignment", 3)),
    runs: f.runs
      .filter((r) => r.assignment_id !== id("assignment", 3))
      .map(
        (r): Run => ({
          ...r,
          status: "completed",
          outcome: "completed",
          started_at: now,
          finished_at: now,
        }),
      ),
    deliveries: [
      {
        id: delivery,
        work_item_id: id("work_item", 1),
        run_id: id("run", 1),
        kind: "code",
        summary: "0.4.14 重出包",
        status: "submitted",
        requested_verifiers: [id("work_item", 2), tester],
      } as unknown as Delivery,
    ],
  };
}

/** A card-stream event at `iso`, e.g. a comment. */
function change(state: CommandState, iso: string, type = "comment_posted") {
  const event = {
    id: `evt-${iso}`,
    card_id: id("card", 1),
    seq: state.events.length + 1,
    type,
    actor: human,
    payload: {},
    created_at: iso,
  } as unknown as Event;
  return { ...state, events: [...state.events, event] };
}

test("SEN-C-876 replay: a manual verifier left as the only next step is reported to PM Ops after 30 minutes", () => {
  const state = sen876();
  expect(manual(patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS - 1)))).toEqual(
    [],
  );
  const effect = patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS));
  const [event] = manual(effect);
  expect(event).toMatchObject({
    card_id: id("card", 1),
    actor: system,
    payload: {
      kind: MANUAL_ITEM_STALL,
      card_id: id("card", 1),
      work_item_ids: [tester],
      delivery_ids: [delivery],
      since: now,
      waited_ms: DEFAULT_UNASSIGNED_STALL_MS,
    },
  });
  const notice = (event?.payload as { notice?: string } | undefined)?.notice;
  for (const text of [id("card", 1), tester, "签后包复测", delivery, "PM Ops"])
    expect(notice).toContain(text);
  expect(effect.timeline).toEqual([
    expect.objectContaining({
      card_id: id("card", 1),
      work_item_id: tester,
      author: "system",
      body: notice,
    }),
  ]);
  // C-1020's unassigned-producer check never saw it: manual and a verifier.
  expect(ofKind(effect, "unassigned_producer")).toEqual([]);
});

test("the same quiet state is repeated at most every two hours; the notice itself is not a change", () => {
  const state = sen876();
  const first = apply(state, patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS)));
  const repeatAt = DEFAULT_UNASSIGNED_STALL_MS + DEFAULT_MANUAL_ITEM_REPEAT_MS;
  expect(manual(patrol(first, later(repeatAt - 1)))).toEqual([]);
  const again = patrol(first, later(repeatAt));
  expect(manual(again)).toHaveLength(1);
  expect(manual(again)[0]?.payload).toMatchObject({
    since: now,
    repeat_of: later(DEFAULT_UNASSIGNED_STALL_MS),
  });
  // Standing PM recovery reminders on the card stream do not reset it either.
  const reminded = change(
    apply(first, again),
    later(repeatAt + MIN),
    "standing_pm_stall_redelivered",
  );
  expect(
    manual(patrol(reminded, later(repeatAt + DEFAULT_MANUAL_ITEM_REPEAT_MS))),
  ).toHaveLength(1);
});

test("a new change on the card restarts the timer and counts as a new state", () => {
  const state = sen876();
  const first = apply(state, patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS)));
  const changed = change(first, later(40 * MIN));
  expect(manual(patrol(changed, later(40 * MIN + 29 * MIN)))).toEqual([]);
  const next = patrol(changed, later(70 * MIN));
  expect(manual(next)).toHaveLength(1);
  expect(manual(next)[0]?.payload).toMatchObject({ since: later(40 * MIN) });
  expect(manual(next)[0]?.payload).not.toHaveProperty("repeat_of");
});

const openAction = (over: Partial<HumanAction> = {}): HumanAction =>
  ({
    id: id("human_action", 1),
    key: id("human_action", 1),
    card_id: id("card", 1),
    requested_by: "assignment:A-1",
    instructions: "签名",
    why_human: "凭据",
    expected_return: "签后包",
    blocked_work_items: [],
    status: "open",
    created_at: now,
    ...over,
  }) as unknown as HumanAction;
const blockingDecision = (): Decision =>
  ({
    id: id("decision", 1),
    card_id: id("card", 1),
    affected_cards: [],
    affected_work_items: [],
    blocking: true,
    status: "open",
    decider: "human",
  }) as unknown as Decision;
const withItem = (
  s: CommandState,
  item: string,
  over: Record<string, unknown>,
): CommandState => ({
  ...s,
  work_items: s.work_items.map((w) =>
    w.id === item ? ({ ...w, ...over } as WorkItem) : w,
  ),
});
const withCard = (s: CommandState, n: number, over: Partial<Card>) => ({
  ...s,
  cards: s.cards.map((c) => (c.id === id("card", n) ? { ...c, ...over } : c)),
});

test.each([
  [
    "an open human action",
    (s: CommandState) => ({ ...s, human_actions: [openAction()] }),
  ],
  [
    "an open human action blocking one of its items",
    (s: CommandState) => ({
      ...s,
      human_actions: [
        openAction({ card_id: id("card", 2), blocked_work_items: [tester] }),
      ],
    }),
  ],
  [
    "a blocking decision",
    (s: CommandState) => ({ ...s, decisions: [blockingDecision()] }),
  ],
  [
    "a declared standby wait",
    (s: CommandState) =>
      withItem(s, id("work_item", 1), {
        standby_wait: {
          condition: { kind: "card_merged", target_id: id("card", 2) },
          reason: "等 C-2 合入",
          registered_by: "assignment:A-1",
          registered_at: now,
        },
      }),
  ],
  [
    "a blocker that resumes by itself",
    (s: CommandState) =>
      withItem(s, id("work_item", 1), {
        status: "blocked",
        reported_blocker: {
          reason: "等基线",
          needs: "role",
          reported_by: "assignment:A-1",
          reported_at: now,
          resume_when: { kind: "baseline_updated", target_id: "a".repeat(40) },
        },
      }),
  ],
  [
    "a Run wait",
    (s: CommandState) => ({
      ...s,
      runs: s.runs.map((r) =>
        r.id === id("run", 1)
          ? {
              ...r,
              wait_for: {
                condition: {
                  kind: "card_merged" as const,
                  target_id: id("card", 2),
                },
              },
            }
          : r,
      ),
    }),
  ],
  [
    "unmet card dependencies",
    (s: CommandState) =>
      withCard(withCard(s, 2, { status: "todo" }), 1, {
        depends_on_cards: [id("card", 2)],
      }),
  ],
] as const)("a card waiting on %s is reported by neither check", (_l, make) => {
  const state = make(sen876());
  const effect = patrol(state, later(4 * DEFAULT_PROJECT_IDLE_MS));
  expect(manual(effect)).toEqual([]);
  expect(idle(effect)).toEqual([]);
});

test.each([
  [
    "a queued Run",
    (s: CommandState) => ({
      ...s,
      runs: [
        ...s.runs,
        { ...s.runs[0], id: id("run", 9), status: "queued" } as Run,
      ],
    }),
  ],
  [
    "a running Run",
    (s: CommandState) => ({
      ...s,
      runs: s.runs.map((r) =>
        r.id === id("run", 2) ? { ...r, status: "running" as const } : r,
      ),
    }),
  ],
  [
    "a hold",
    (s: CommandState) =>
      withCard(s, 1, {
        hold: {
          reason: "暂停",
          resume_condition: "人解除",
          set_by: "human",
          set_at: now,
        },
      }),
  ],
  [
    "an owner on the manual item",
    (s: CommandState) => ({
      ...s,
      assignments: [
        ...s.assignments,
        {
          ...s.assignments[0],
          id: id("assignment", 9),
          work_item_id: tester,
        } as CommandState["assignments"][number],
      ],
    }),
  ],
  [
    "no submitted delivery for the verifier",
    (s: CommandState) => ({
      ...s,
      deliveries: s.deliveries.map((v) => ({
        ...v,
        status: "rejected" as const,
      })),
    }),
  ],
  [
    "an optional manual item",
    (s: CommandState) => withItem(s, tester, { required: false }),
  ],
] as const)("no manual-item notice with %s", (_l, make) => {
  const state = make(sen876());
  expect(manual(patrol(state, later(4 * DEFAULT_PROJECT_IDLE_MS)))).toEqual([]);
});

test("a manual producer is reported once its dependencies are met", () => {
  const base = sen876();
  const producer: WorkItem = {
    id: id("work_item", 5),
    card_id: id("card", 1),
    title: "送签",
    kind: "produce",
    role_id: "coder",
    required: true,
    depends_on: [id("work_item", 2)],
    completion_criteria: ["signed"],
    status: "todo",
    manual_assign: true,
  };
  const state = withItem(
    { ...base, work_items: [...base.work_items, producer] },
    tester,
    { status: "cancelled" },
  );
  expect(
    manual(patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS)))[0]?.payload,
  ).toMatchObject({
    work_item_ids: [producer.id],
  });
  // Unmet dependency: the reviewer has not passed yet.
  const early = withItem(state, id("work_item", 2), { status: "ready" });
  expect(manual(patrol(early, later(DEFAULT_UNASSIGNED_STALL_MS)))).toEqual([]);
});

/** Card 1 in progress, its producer owned but with no Run and nothing to wait for. */
function quietProject(): CommandState {
  const s = sen876();
  return withItem(
    {
      ...s,
      deliveries: [],
      work_items: s.work_items.filter((w) => w.id !== tester),
    },
    id("work_item", 1),
    { status: "in_progress" },
  );
}

test("a project with an active, unattended card and no Run for 60 minutes is reported once without any waiting producer", () => {
  const state = quietProject();
  expect(idle(patrol(state, later(DEFAULT_PROJECT_IDLE_MS - 1)))).toEqual([]);
  const effect = patrol(state, later(DEFAULT_PROJECT_IDLE_MS));
  const [event] = idle(effect);
  expect(event?.card_id).toBeUndefined();
  expect(event?.payload).toMatchObject({
    kind: PROJECT_IDLE_STALL,
    cards: [id("card", 1)],
    work_items: [],
    queued_runs: [],
    idle_since: now,
    last_run_activity_at: now,
  });
  expect((event?.payload as { notice?: string } | undefined)?.notice).toContain(
    id("card", 1),
  );
  // No manual step on the card: ① stays quiet.
  expect(manual(effect)).toEqual([]);
  // Once per idle stretch.
  expect(
    idle(patrol(apply(state, effect), later(5 * DEFAULT_PROJECT_IDLE_MS))),
  ).toEqual([]);
  // SEN-C-876 itself: both notices.
  const sen = patrol(sen876(), later(DEFAULT_PROJECT_IDLE_MS));
  expect(idle(sen)[0]?.payload).toMatchObject({ cards: [id("card", 1)] });
});

test.each([
  [
    "a story card",
    (s: CommandState) =>
      withCard(s, 1, { story: {} as unknown as NonNullable<Card["story"]> }),
  ],
  [
    "a parent card advanced only by an open child",
    (s: CommandState) =>
      withCard(
        withCard(s, 2, { status: "todo", parent_card_id: id("card", 1) }),
        1,
        {},
      ),
  ],
] as const)("%s does not make the project idle", (_l, make) => {
  expect(
    idle(patrol(make(quietProject()), later(4 * DEFAULT_PROJECT_IDLE_MS))),
  ).toEqual([]);
});

test("a closed child does not keep its parent out of the idle report", () => {
  const state = withCard(quietProject(), 2, {
    status: "done",
    parent_card_id: id("card", 1),
  });
  expect(
    idle(patrol(state, later(DEFAULT_PROJECT_IDLE_MS)))[0]?.payload,
  ).toMatchObject({ cards: [id("card", 1)] });
});

test.each(["done", "cancelled", "awaiting_merge"] as const)(
  "C-1023: a %s card is never a quiet card or listed as idle",
  (status) => {
    for (const state of [sen876(), quietProject()]) {
      const effect = patrol(
        withCard(state, 1, { status }),
        later(4 * DEFAULT_PROJECT_IDLE_MS),
      );
      expect(manual(effect)).toEqual([]);
      expect(idle(effect)).toEqual([]);
    }
  },
);

test("C-1023: every work item update records whether the item is required before and after", () => {
  const optional = value(
    updateWorkItem(
      sen876(),
      human,
      { work_item_id: tester, required: false },
      ports(),
    ),
  );
  expect(
    optional.events.find((e) => e.type === "work_item_updated")?.payload,
  ).toMatchObject({
    work_item_id: tester,
    required: false,
    previous_required: true,
  });
  const manualOnly = value(
    updateWorkItem(
      sen876(),
      human,
      { work_item_id: tester, manual_assign: false },
      ports(),
    ),
  );
  expect(
    manualOnly.events.find((e) => e.type === "work_item_updated")?.payload,
  ).toMatchObject({
    work_item_id: tester,
    manual_assign: false,
    required: true,
    previous_required: true,
  });
});

test("C-1023 SEN-C-876: session housekeeping and host operations' patrol records do not restart the quiet clock", () => {
  let state = sen876();
  // The production sequence after the review: session maintenance, an idle
  // session replaced, host operations' patrol comment, more maintenance.
  state = change(state, later(1 * MIN), "session_maintenance_changed");
  state = change(state, later(23 * MIN), "session_replaced");
  state = {
    ...state,
    events: [
      ...state.events,
      {
        id: "evt-host-ops-comment",
        card_id: id("card", 1),
        seq: state.events.length + 1,
        type: "comment_posted",
        actor: {
          kind: "assignment",
          project_id: human.project_id,
          assignment_id: id("assignment", 9),
          role_id: "host_ops",
          role_version: 1,
        },
        payload: { body: "patrol record" },
        created_at: later(23 * MIN),
      } as unknown as Event,
    ],
  };
  state = change(state, later(24 * MIN), "session_maintenance_changed");
  state = change(state, later(25 * MIN), "idle_session_retirement_started");
  const [event] = manual(patrol(state, later(DEFAULT_UNASSIGNED_STALL_MS)));
  expect(event?.payload).toMatchObject({
    kind: MANUAL_ITEM_STALL,
    since: now,
    work_item_ids: [tester],
  });
  // A person's comment is still a change.
  const commented = change(state, later(23 * MIN));
  expect(manual(patrol(commented, later(DEFAULT_UNASSIGNED_STALL_MS)))).toEqual(
    [],
  );
  expect(
    manual(patrol(commented, later(23 * MIN + DEFAULT_UNASSIGNED_STALL_MS))),
  ).toHaveLength(1);
});
