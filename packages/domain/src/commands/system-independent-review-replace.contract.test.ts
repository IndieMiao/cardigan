import { expect, test } from "vitest";
import {
  assign,
  type CommandState,
  createWorkItem,
  type DeliveryEvidence,
  type Employee,
  prepareDelivery,
  replaceVerificationWorkItem,
  submitDelivery,
  submitReview,
  updateWorkItem,
  type WorkItem,
  type WorkItemId,
} from "../index.js";
import type { CommandPorts } from "./core.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  human,
  id,
  now,
  ports,
  role,
  run,
  value,
} from "./test-fixtures.js";

// C-996: the required independent review the system adds to a high-risk
// producer (C-790) is outside the card template. It must still be replaceable
// through the normal flow, and the producer must never lose its required
// independent review on the way.
const RISKY = ".github/workflows/ci.yml";
const PRODUCER = id("work_item", 1);
const ops = actor(4, "pm");

function evidence(sha: string): DeliveryEvidence[] {
  const binding = { sha, base_sha: "b".repeat(40), tree_sha: "c".repeat(40) };
  return [
    {
      kind: "diff",
      details: {
        role_rule_inventory: {
          version: 1,
          complete: true,
          ...binding,
          changes: [{ path: RISKY, status: "M" }],
        },
      },
    },
    { kind: "commit", details: binding },
  ];
}

function employee(n: number, role_id: string): Employee {
  return {
    id: id("employee", n),
    name: `Person ${n}`,
    title: "Engineer",
    bio: "",
    avatar: null,
    role_id,
    launch_profile_ref: null,
    status: "active",
    created_at: now,
    updated_at: now,
  };
}

const required = (s: CommandState) =>
  s.work_items.filter(
    (w) =>
      w.kind === "verify" &&
      w.role_id === "independent_reviewer" &&
      w.target_work_item_id === PRODUCER &&
      w.required &&
      w.status !== "cancelled" &&
      !w.replaced_by_work_item_id,
  );

async function deliver(state: CommandState, io: CommandPorts) {
  const sha = "a".repeat(40);
  const input = {
    work_item_id: PRODUCER,
    kind: "code" as const,
    summary: "Ready",
    subject: { kind: "git_head" as const, value: sha },
    requested_verifiers: state.work_items
      .filter(
        (w) =>
          w.kind === "verify" &&
          w.target_work_item_id === PRODUCER &&
          w.required &&
          w.status !== "cancelled" &&
          !w.replaced_by_work_item_id,
      )
      .map((w) => w.id),
  };
  const proof = value(
    await prepareDelivery(state, actor(1), input, {
      verify: async () => ({ ok: true, value: evidence(sha) }),
    }),
  );
  const effect = value(submitDelivery(state, actor(1), input, proof, io));
  return { state: apply(state, effect), delivery: effect.data };
}

/** Give a verifier an Assignment (number `n`) in the given state. */
function staff(
  s: CommandState,
  item: WorkItemId,
  n: number,
  status: "active" | "released" = "active",
): CommandState {
  return {
    ...s,
    work_items: s.work_items.map((w) =>
      w.id === item ? { ...w, assignment_id: id("assignment", n) } : w,
    ),
    assignments: [
      ...s.assignments,
      {
        ...assignment(n, "independent_reviewer"),
        work_item_id: item,
        status,
        ...(status === "released"
          ? { runtime_state: "released" as const, released_at: now }
          : {}),
      },
    ],
    runs: status === "active" ? [...s.runs, run(n)] : s.runs,
  };
}

/** A high-risk delivery with its system-added review, whose reviewer was released. */
async function released(io = ports()) {
  const s0 = fixture();
  const base: CommandState = {
    ...s0,
    roles: [...s0.roles, role("independent_reviewer")],
    assignments: s0.assignments.map((a) =>
      a.scope === "standing" ? { ...a, standing_mode: "ops" } : a,
    ),
  };
  const { state, delivery } = await deliver(base, io);
  const auto = required(state)[0] as WorkItem;
  expect(auto).toMatchObject({
    template_key: "independent_review",
    required: true,
  });
  return { state: staff(state, auto.id, 7, "released"), auto, delivery, io };
}

/** A PM-made required independent review on the same target, bound to the delivery. */
function pmReview(s: CommandState, io: CommandPorts) {
  const created = value(
    createWorkItem(
      s,
      ops,
      {
        card_id: id("card", 1),
        title: "独立复核（换机器）",
        kind: "verify",
        role_id: "independent_reviewer",
        required: true,
        completion_criteria: ["passes"],
        target_work_item_id: PRODUCER,
      },
      io,
    ),
  );
  return { state: apply(s, created), item: created.data };
}

const replace = (
  s: CommandState,
  old: WorkItem,
  io: CommandPorts,
  extra: { replacement_work_item_id?: WorkItemId } = {},
) =>
  replaceVerificationWorkItem(
    s,
    ops,
    {
      work_item_id: old.id,
      card_id: old.card_id,
      template_key: "independent_review",
      reason: "原机器拉不到新提交，换机器复核",
      ...extra,
    },
    io,
  );

test("C-996: a released system independent review is replaced by a new required one on the same target", async () => {
  const { state, auto, delivery, io } = await released();
  const before = JSON.stringify(state);
  const effect = value(replace(state, auto, io));
  expect(JSON.stringify(state)).toBe(before);
  const next = apply(state, effect);
  const fresh = effect.data;
  expect(fresh).toMatchObject({
    kind: "verify",
    role_id: "independent_reviewer",
    template_key: "independent_review",
    required: true,
    status: "todo",
    target_work_item_id: PRODUCER,
  });
  expect(fresh.id).not.toBe(auto.id);
  expect(fresh.assignment_id).toBeUndefined();
  expect(next.work_items.find((w) => w.id === auto.id)).toMatchObject({
    status: "cancelled",
    required: false,
    replaced_by_work_item_id: fresh.id,
    assignment_id: id("assignment", 7),
  });
  // Exactly one required independent review before and after.
  expect(required(state).map((w) => w.id)).toEqual([auto.id]);
  expect(required(next).map((w) => w.id)).toEqual([fresh.id]);
  // The product delivery that requested the old item must be delivered again.
  expect(next.deliveries.find((v) => v.id === delivery.id)?.status).toBe(
    "superseded",
  );
  expect(effect.events).toMatchObject([
    {
      type: "work_item_replaced",
      payload: {
        work_item_id: auto.id,
        replacement_work_item_id: fresh.id,
        template_key: "independent_review",
        existing_replacement: false,
      },
    },
  ]);
  // The new item is again a system review: it can neither be made optional
  // nor cancelled, and is itself replaceable once released.
  expect(
    updateWorkItem(next, ops, { work_item_id: fresh.id, required: false }, io),
  ).toMatchObject({ ok: false, error: { code: "invariant_violation" } });
  const again = staff(next, fresh.id, 8, "released");
  expect(required(apply(again, value(replace(again, fresh, io))))).toHaveLength(
    1,
  );
});

test("C-996: a cancelled system independent review is replaceable; an active or unstaffed one is not", async () => {
  const { state, auto, io } = await released();
  const cancelled: CommandState = {
    ...state,
    assignments: state.assignments.filter((a) => a.id !== id("assignment", 7)),
    work_items: state.work_items.map((w) =>
      w.id === auto.id ? { ...w, status: "cancelled" } : w,
    ),
  };
  expect(replace(cancelled, auto, io).ok).toBe(true);
  for (const s of [
    {
      ...state,
      assignments: state.assignments.map((a) =>
        a.id === id("assignment", 7)
          ? { ...a, status: "active" as const, runtime_state: "idle" as const }
          : a,
      ),
    },
    {
      ...state,
      assignments: state.assignments.filter(
        (a) => a.id !== id("assignment", 7),
      ),
    },
  ]) {
    const before = JSON.stringify(s);
    expect(replace(s, auto, io)).toMatchObject({
      ok: false,
      error: { code: "illegal_transition" },
    });
    expect(JSON.stringify(s)).toBe(before);
  }
});

test("C-996: only the system's own key, role and target qualify outside the template", async () => {
  const { state, auto, io } = await released();
  const variants: CommandState[] = [
    // Another role under the same key.
    {
      ...state,
      work_items: state.work_items.map((w) =>
        w.id === auto.id ? { ...w, role_id: "reviewer" } : w,
      ),
    },
    // A completion-style verifier without target.
    {
      ...state,
      work_items: state.work_items.map((w) => {
        if (w.id !== auto.id) return w;
        const { target_work_item_id: _t, ...rest } = w;
        return rest;
      }),
    },
    // A target on another card.
    {
      ...state,
      work_items: state.work_items.map((w) =>
        w.id === PRODUCER ? { ...w, card_id: id("card", 2) } : w,
      ),
    },
  ];
  for (const s of variants) {
    const before = JSON.stringify(s);
    const r = replace(s, auto, io);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/[一-鿿]/u);
    expect(JSON.stringify(s)).toBe(before);
  }
  // The caller must name the item's own key.
  expect(
    replaceVerificationWorkItem(
      state,
      ops,
      {
        work_item_id: auto.id,
        card_id: auto.card_id,
        template_key: "code_review",
        reason: "x",
      },
      io,
    ).ok,
  ).toBe(false);
});

test("C-996: cancel refuses the system independent review and points to replacement", async () => {
  const { state, auto, io } = await released();
  const { state: withPm, item } = pmReview(state, io);
  for (const caller of [ops, human]) {
    const r = updateWorkItem(
      withPm,
      caller,
      {
        work_item_id: auto.id,
        status: "cancelled",
        reason: "换机器",
        replaced_by_work_item_id: item.id,
      },
      io,
    );
    expect(r).toMatchObject({
      ok: false,
      error: { code: "illegal_transition" },
    });
    if (!r.ok) {
      expect(r.error.message).toContain("replace_verification_work_item");
      expect(r.error.message).toContain("replacement_work_item_id");
    }
  }
});

test("C-996: an existing same-target required review is registered as the replacement and keeps its passed review", async () => {
  const { state: s0, auto, delivery, io } = await released();
  const pm = pmReview(s0, io);
  // The PM-made review was bound to the current delivery and staffed elsewhere.
  expect(
    pm.state.deliveries.find((v) => v.id === delivery.id)?.requested_verifiers,
  ).toEqual(expect.arrayContaining([auto.id, pm.item.id]));
  let s = staff(pm.state, pm.item.id, 8);
  for (const [n, roleId] of [
    [2, "reviewer"],
    [8, "independent_reviewer"],
  ] as const)
    s = apply(
      s,
      value(
        submitReview(
          s,
          actor(n, roleId),
          {
            delivery_id: delivery.id,
            target_sha: delivery.subject.value,
            kind: "code",
            issues: [],
          },
          io,
        ),
      ),
    );
  // The released system item still holds the delivery.
  expect(s.deliveries.find((v) => v.id === delivery.id)?.status).toBe(
    "submitted",
  );
  const before = JSON.stringify(s);
  const effect = value(
    replace(s, auto, io, { replacement_work_item_id: pm.item.id }),
  );
  expect(JSON.stringify(s)).toBe(before);
  const next = apply(s, effect);
  expect(effect.data).toMatchObject({
    id: pm.item.id,
    required: true,
    status: "passed",
    assignment_id: id("assignment", 8),
    template_key: "independent_review",
  });
  expect(next.work_items.find((w) => w.id === auto.id)).toMatchObject({
    status: "cancelled",
    required: false,
    replaced_by_work_item_id: pm.item.id,
  });
  expect(required(next).map((w) => w.id)).toEqual([pm.item.id]);
  // No new item, no re-review: the delivery is accepted on the adopted pass.
  expect(next.work_items).toHaveLength(s.work_items.length);
  expect(next.deliveries.find((v) => v.id === delivery.id)?.status).toBe(
    "accepted",
  );
  expect(next.assignments).toEqual(s.assignments);
  expect(effect.events.map((e) => e.type)).toEqual([
    "work_item_replaced",
    "delivery_accepted",
  ]);
  expect(effect.events[0]?.payload).toMatchObject({
    existing_replacement: true,
    superseded_deliveries: [],
  });
  // The adopted item is now locked as the required review.
  expect(
    updateWorkItem(
      next,
      ops,
      { work_item_id: pm.item.id, required: false },
      io,
    ),
  ).toMatchObject({ ok: false, error: { code: "invariant_violation" } });
  expect(
    updateWorkItem(
      next,
      human,
      { work_item_id: pm.item.id, status: "cancelled", reason: "x" },
      io,
    ).ok,
  ).toBe(false);
  expect(
    replace(next, auto, io, { replacement_work_item_id: pm.item.id }).ok,
  ).toBe(false);
});

test("C-996: adopting a not-yet-passed review keeps the delivery waiting for it", async () => {
  const { state: s0, auto, delivery, io } = await released();
  const pm = pmReview(s0, io);
  const next = apply(
    pm.state,
    value(
      replace(pm.state, auto, io, { replacement_work_item_id: pm.item.id }),
    ),
  );
  expect(next.deliveries.find((v) => v.id === delivery.id)).toMatchObject({
    status: "submitted",
  });
  expect(required(next).map((w) => w.id)).toEqual([pm.item.id]);
  expect(next.work_items.find((w) => w.id === pm.item.id)?.status).toBe(
    "ready",
  );
});

test.each([
  ["optional", (w: WorkItem) => ({ ...w, required: false })],
  [
    "another target",
    (w: WorkItem) => ({ ...w, target_work_item_id: id("work_item", 2) }),
  ],
  ["another role", (w: WorkItem) => ({ ...w, role_id: "reviewer" })],
  ["cancelled", (w: WorkItem) => ({ ...w, status: "cancelled" as const })],
  [
    "already replaced",
    (w: WorkItem) => ({ ...w, replaced_by_work_item_id: id("work_item", 3) }),
  ],
  ["another card", (w: WorkItem) => ({ ...w, card_id: id("card", 2) })],
  [
    "another template slot",
    (w: WorkItem) => ({ ...w, template_key: "code_review" }),
  ],
] as const)(
  "C-996: refuses to adopt a candidate that is %s, without partial effect",
  async (_name, mutate) => {
    const { state: s0, auto, io } = await released();
    const pm = pmReview(s0, io);
    const s: CommandState = {
      ...pm.state,
      work_items: pm.state.work_items.map((w) =>
        w.id === pm.item.id ? (mutate(w) as WorkItem) : w,
      ),
    };
    const before = JSON.stringify(s);
    const r = replace(s, auto, io, { replacement_work_item_id: pm.item.id });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/[一-鿿]/u);
    expect(JSON.stringify(s)).toBe(before);
  },
);

test("C-996: adoption is only for independent reviews and never for the item itself", async () => {
  const { state, auto, io } = await released();
  expect(
    replace(state, auto, io, { replacement_work_item_id: auto.id }).ok,
  ).toBe(false);
  expect(
    replace(state, auto, io, { replacement_work_item_id: id("work_item", 99) }),
  ).toMatchObject({ ok: false, error: { code: "not_found" } });
  // A template code review cannot adopt another item.
  const review = state.work_items.find(
    (w) => w.id === id("work_item", 2),
  ) as WorkItem;
  const releasedReview: CommandState = {
    ...state,
    work_items: state.work_items.map((w) =>
      w.id === review.id ? { ...w, status: "cancelled" } : w,
    ),
  };
  expect(
    replaceVerificationWorkItem(
      releasedReview,
      ops,
      {
        work_item_id: review.id,
        card_id: review.card_id,
        template_key: "code_review",
        reason: "x",
        replacement_work_item_id: auto.id,
      },
      io,
    ),
  ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
});

test("C-996: the replacement keeps reviewer separation from the author", async () => {
  const { state: s0, auto, io } = await released();
  const s: CommandState = {
    ...s0,
    employees: [
      employee(1, "independent_reviewer"),
      employee(2, "independent_reviewer"),
    ],
    assignments: s0.assignments.map((a) =>
      a.id === id("assignment", 1)
        ? { ...a, employee_id: id("employee", 1) }
        : a,
    ),
  };
  const next = apply(s, value(replace(s, auto, io)));
  const fresh = required(next)[0] as WorkItem;
  // Superseded product: the author redelivers before the new review is staffed.
  const redelivered = await deliver(
    {
      ...next,
      work_items: next.work_items.map((w) =>
        w.id === PRODUCER ? { ...w, status: "in_progress" } : w,
      ),
    },
    io,
  );
  expect(redelivered.delivery.requested_verifiers).toContain(fresh.id);
  expect(
    assign(
      redelivered.state,
      human,
      {
        work_item_id: fresh.id,
        role_id: "independent_reviewer",
        employee_id: "E-1",
      },
      io,
    ),
  ).toMatchObject({
    ok: false,
    error: {
      code: "invariant_violation",
      message: "独立复核员工不能是本次交付的作者",
    },
  });
  expect(
    value(
      assign(
        redelivered.state,
        human,
        {
          work_item_id: fresh.id,
          role_id: "independent_reviewer",
          employee_id: "E-2",
        },
        io,
      ),
    ).data.employee_id,
  ).toBe("E-2");
});
