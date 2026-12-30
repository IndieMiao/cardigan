import { developmentCardTemplate } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  agent,
  assignment,
  card,
  decision,
  delivery,
  entry,
  event,
  human,
  humanAction,
  project_id,
  review,
  run,
  snapshot,
  workItem,
} from "./fixtures.js";
import {
  escalation,
  routeBellFailure,
  routeEvent,
  routeRuntimeLost,
  routeWatchdog,
} from "./route.js";
import type { RouteResult } from "./types.js";

const TEST_PLAIN_SUMMARY = {
  changed: "测试用的改动说明",
  impact: "测试用的影响说明",
  risk: "无",
};

const rules = (result: RouteResult) => result.notifications.map((n) => n.rule);
const recipients = (result: RouteResult) =>
  result.notifications.map((n) =>
    n.recipient.kind === "assignment"
      ? `assignment:${n.recipient.assignment_id}`
      : n.recipient.kind,
  );

test("session maintenance alerts only PM; ordinary observations do not ring", () => {
  const state = snapshot();
  const payload = {
    assignment_id: "A-1",
    reason: "unsupported_capability",
    notice: "会话维护等待安全退役能力",
  };
  expect(
    recipients(
      routeEvent({
        event: event("session_maintenance_attention", payload),
        snapshot: state,
      }),
    ),
  ).toEqual(["pm_ops"]);
  expect(
    routeEvent({
      event: event("session_maintenance_changed", payload),
      snapshot: state,
    }).notifications,
  ).toEqual([]);
});

test("C-613: role upgrades, overlay migrations and deferrals notify PM Ops", () => {
  for (const type of [
    "host_role_upgraded",
    "host_role_overlay_migrated",
    "host_role_upgrade_deferred",
  ]) {
    const result = routeEvent({
      event: event(type, { role_id: "reviewer", notice: `${type} notice` }),
      snapshot: snapshot(),
    });
    expect(recipients(result)).toEqual(["pm_ops"]);
  }
});

test("D6: system risk classification requests missing independent review from PM Ops only", () => {
  const input = event(
    "auto_risk_tags_applied",
    { needs_independent_reviewer: true },
    {
      actor: { kind: "system", project_id: snapshot().project_id },
    },
  );
  expect(
    recipients(routeEvent({ event: input, snapshot: snapshot() })),
  ).toEqual(["pm_ops"]);
  expect(
    routeEvent({
      event: { ...input, actor: agent("A-1") },
      snapshot: snapshot(),
    }).notifications,
  ).toEqual([]);
  expect(
    routeEvent({
      event: { ...input, payload: { needs_independent_reviewer: false } },
      snapshot: snapshot(),
    }).notifications,
  ).toEqual([]);
});

test("preparation recovery wakes its owner and a stalled preparation only alerts active host ops", () => {
  expect(
    recipients(
      routeEvent({
        event: event("run_preparation_recovered", {
          assignment_id: "A-1",
          body: "retry",
        }),
        snapshot: snapshot(),
      }),
    ),
  ).toEqual(["assignment:A-1"]);
  const state = snapshot({
    assignments: [
      assignment("A-1"),
      assignment("A-4", {
        scope: "standing",
        role_id: "host_ops",
        work_item_id: undefined,
      }),
      assignment("A-5", {
        scope: "standing",
        role_id: "host_ops",
        work_item_id: undefined,
        status: "released",
      }),
    ],
  });
  expect(
    recipients(
      routeEvent({
        event: event("run_preparation_stalled", {
          assignment_id: "A-1",
          body: "failed",
        }),
        snapshot: state,
      }),
    ),
  ).toEqual(["assignment:A-4"]);
  // C-738: a used-up retry budget reaches PM via its pm_ops handoff, not host ops.
  expect(
    recipients(
      routeEvent({
        event: event("run_preparation_stalled", {
          assignment_id: "A-1",
          body: "failed",
          exhausted: true,
          recovery_root_run_id: "R-1",
        }),
        snapshot: state,
      }),
    ),
  ).toEqual([]);
});

test("C-1114: a long-occupied check residue goes to internal host ops with its PIDs, else PM Ops", () => {
  const input = event(
    "merge_check_recovery_escalated",
    {
      attempt_id: "attempt-1",
      executor: "ci",
      processes: [
        { pid: 41, state: "S", wchan: "do_wait" },
        { pid: 42, state: "D", wchan: "exit_mm" },
      ],
    },
    { actor: { kind: "system", project_id } },
  );
  const host = (id: string, extra = {}) =>
    assignment(id, {
      scope: "standing",
      role_id: "host_ops",
      work_item_id: undefined,
      ...extra,
    });
  const result = routeEvent({
    event: input,
    snapshot: snapshot({
      assignments: [
        assignment("A-1"),
        host("A-4"),
        host("A-5", { status: "released" }),
        host("A-6", { external: true }),
      ],
    }),
  });
  expect(recipients(result)).toEqual(["assignment:A-4"]);
  expect(rules(result)).toEqual(["C-1114/check residue occupied"]);
  expect(result.notifications[0]?.summary).toContain("ci");
  expect(result.notifications[0]?.summary).toContain("PID 41、42");
  expect(
    recipients(routeEvent({ event: input, snapshot: snapshot() })),
  ).toEqual(["pm_ops"]);
});

test("§6.4 work-item comment notifies that work item's Assignment", () => {
  const result = routeEvent({
    event: event("comment_posted", { body: "look" }, { seq: 4 }),
    snapshot: snapshot({ timeline: [entry(4, { work_item_id: "W-1" })] }),
  });
  expect(rules(result)).toEqual(["6.4/work-item comment"]);
  expect(recipients(result)).toEqual(["assignment:A-1"]);
});

test("§6.4 one event rings each recipient once, even when a mention repeats it", () => {
  const result = routeEvent({
    event: event("comment_posted", { body: "mine, @W-1" }, { seq: 4 }),
    snapshot: snapshot({
      timeline: [entry(4, { work_item_id: "W-1", mentions: ["@W-1"] })],
    }),
  });
  expect(result.notifications).toHaveLength(1);
  expect(recipients(result)).toEqual(["assignment:A-1"]);
});

test("§6.4 work-item comment by its own Assignment notifies nobody", () => {
  const result = routeEvent({
    event: event(
      "comment_posted",
      { body: "mine" },
      { seq: 4, actor: agent("A-1") },
    ),
    snapshot: snapshot({
      timeline: [entry(4, { work_item_id: "W-1", author: "assignment:A-1" })],
    }),
  });
  expect(result.notifications).toEqual([]);
});

test("§6.4 human card comments without mentions notify Ops; Agent comments stay quiet", () => {
  const fromHuman = routeEvent({
    event: event("comment_posted", { body: "note" }, { seq: 5 }),
    snapshot: snapshot({ timeline: [entry(5)] }),
  });
  expect(recipients(fromHuman)).toEqual(["pm_ops"]);
  expect(rules(fromHuman)).toEqual(["6.4/card comment without mention"]);

  const fromAgent = routeEvent({
    event: event(
      "comment_posted",
      { body: "note" },
      { seq: 5, actor: agent("A-2") },
    ),
    snapshot: snapshot({ timeline: [entry(5)] }),
  });
  expect(fromAgent.notifications).toEqual([]);
});

test.each(["@A-1", "@W-1", "@coder"])(
  "C-90 human comments mentioning %s do not add a default Ops recipient",
  (mention) => {
    const result = routeEvent({
      event: event(
        "comment_posted",
        { body: `${mention} please check` },
        { seq: 5 },
      ),
      snapshot: snapshot({ timeline: [entry(5, { mentions: [mention] })] }),
    });
    expect(recipients(result)).toEqual(["assignment:A-1"]);
  },
);

test("C-90 system comments do not default to Ops", () => {
  const result = routeEvent({
    event: event(
      "comment_posted",
      {},
      {
        seq: 5,
        actor: { kind: "system", project_id: snapshot().project_id },
      },
    ),
    snapshot: snapshot({ timeline: [entry(5)] }),
  });
  expect(result.notifications).toEqual([]);
});

test("§6.4 an event for a released Assignment goes to PM Ops instead", () => {
  const result = routeEvent({
    event: event("comment_posted", { body: "look" }, { seq: 4 }),
    snapshot: snapshot({
      assignments: [assignment("A-1", { status: "released" })],
      timeline: [entry(4, { work_item_id: "W-1" })],
    }),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
});

test("§6.4 instruction goes to the work item's Assignment, or to PM Ops when unassigned", () => {
  const assigned = routeEvent({
    event: event("instruction_issued", { work_item_id: "W-1" }),
    snapshot: snapshot(),
  });
  expect(recipients(assigned)).toEqual(["assignment:A-1"]);
  expect(rules(assigned)).toEqual(["6.4/instruction"]);

  const unassigned = routeEvent({
    event: event("instruction_issued", { work_item_id: "W-9" }),
    snapshot: snapshot(),
  });
  expect(recipients(unassigned)).toEqual(["pm_ops"]);
});

test("§6.4 delivery submitted wakes its requested verifiers, not PM Ops", () => {
  const result = routeEvent({
    event: event("delivery_submitted", {
      delivery_id: "D-1",
      work_item_id: "W-1",
    }),
    snapshot: snapshot({
      deliveries: [delivery("D-1", { requested_verifiers: ["W-2"] })],
    }),
  });
  expect(recipients(result)).toEqual(["assignment:A-2"]);
});

test("§6.4 delivery with an unowned verifier asks PM Ops to assign it", () => {
  const result = routeEvent({
    event: event("delivery_submitted", { delivery_id: "D-1" }),
    snapshot: snapshot({
      deliveries: [delivery("D-1", { requested_verifiers: ["W-3"] })],
      work_items: [
        ...snapshot().work_items,
        workItem("W-3", {
          kind: "verify",
          role_id: "reviewer",
          status: "todo",
        }),
      ],
    }),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
  expect(result.notifications[0]).toMatchObject({
    kind: "delivery",
    rule: "6.4/delivery submitted",
  });
  expect(result.notifications[0]?.summary).toContain("W-3");
});

test("C-412 late binding wakes only the added verifier and ignores obsolete bindings", () => {
  const sha = "a".repeat(40);
  const target = delivery("D-1", {
    subject: { kind: "git_head", value: sha },
    requested_verifiers: ["W-2", "W-3"],
  });
  const added = workItem("W-3", {
    kind: "verify",
    role_id: "reviewer",
    status: "ready",
    target_work_item_id: "W-1",
    assignment_id: "A-3",
  });
  const state = snapshot({
    deliveries: [target],
    work_items: [...snapshot().work_items, added],
    assignments: [
      ...snapshot().assignments,
      assignment("A-3", { role_id: "reviewer", work_item_id: "W-3" }),
    ],
  });
  const binding = event("delivery_verifier_added", {
    delivery_id: target.id,
    work_item_id: added.id,
    target_sha: sha,
  });
  expect(recipients(routeEvent({ event: binding, snapshot: state }))).toEqual([
    "assignment:A-3",
  ]);
  for (const status of ["accepted", "superseded", "rejected"]) {
    expect(
      routeEvent({
        event: binding,
        snapshot: {
          ...state,
          deliveries: [delivery("D-1", { ...target, status })],
        },
      }).notifications,
    ).toEqual([]);
  }
  expect(
    routeEvent({
      event: binding,
      snapshot: {
        ...state,
        deliveries: [
          target,
          delivery("D-2", { ...target, id: "D-2", supersedes: target.id }),
        ],
      },
    }).notifications,
  ).toEqual([]);
  expect(
    routeEvent({
      event: {
        ...binding,
        payload: {
          delivery_id: target.id,
          work_item_id: added.id,
          target_sha: "b".repeat(40),
        },
      },
      snapshot: state,
    }).notifications,
  ).toEqual([]);
  expect(
    routeEvent({
      event: binding,
      snapshot: { ...state, cards: [card({ status: "done" })] },
    }).notifications,
  ).toEqual([]);
});

test("§6.4 review passed wakes nobody and asks for the done checks", () => {
  const result = routeEvent({
    event: event("review_submitted", { verdict: "pass", delivery_id: "D-1" }),
    snapshot: snapshot({
      deliveries: [delivery("D-1")],
      reviews: [review("pass")],
    }),
  });
  expect(result.notifications).toEqual([]);
  expect(result.checks.map((check) => check.rule)).toEqual([
    "6.4/review passed",
  ]);
});

test("§6.4 all required work items passed reminds the producer, without closing the card", () => {
  const result = routeEvent({
    event: event("review_submitted", { verdict: "pass", delivery_id: "D-1" }),
    snapshot: snapshot({
      deliveries: [delivery("D-1")],
      reviews: [review("pass")],
      work_items: [
        workItem("W-1", { status: "accepted", assignment_id: "A-1" }),
        workItem("W-2", {
          kind: "verify",
          role_id: "reviewer",
          status: "passed",
          assignment_id: "A-2",
        }),
      ],
    }),
  });
  expect(rules(result)).toEqual(["6.4/all required work items passed"]);
  expect(recipients(result)).toEqual(["assignment:A-1"]);
  expect(result.notifications[0]?.kind).toBe("completion");
});

test("§6.4 a pass among several required verifiers does not wake the downstream work", () => {
  // The delivery names two required verifiers; only this one has passed, so the
  // producer is still only "delivered" and nothing downstream may start.
  const result = routeEvent({
    event: event("review_submitted", { verdict: "pass", delivery_id: "D-1" }),
    snapshot: snapshot({
      deliveries: [
        delivery("D-1", {
          work_item_id: "W-1",
          requested_verifiers: ["W-2", "W-3"],
        }),
      ],
      reviews: [review("pass")],
      work_items: [
        workItem("W-1", { status: "in_progress", assignment_id: "A-1" }),
        workItem("W-2", {
          kind: "verify",
          role_id: "reviewer",
          status: "passed",
          assignment_id: "A-2",
        }),
        workItem("W-3", {
          kind: "verify",
          role_id: "pm",
          status: "in_progress",
          assignment_id: "A-3",
        }),
        workItem("W-4", {
          depends_on: ["W-1"],
          status: "todo",
          assignment_id: "A-4",
        }),
      ],
    }),
  });
  expect(rules(result)).not.toContain("6.4/dependency completed");
  expect(recipients(result)).not.toContain("assignment:A-4");
});

test("§6.4 downstream work waits for every one of its dependencies", () => {
  const base = {
    // Every recipient needs an Assignment, or the router hands it to PM Ops.
    assignments: [
      assignment("A-1"),
      assignment("A-2", { role_id: "reviewer" }),
      assignment("A-3", { scope: "standing", role_id: "pm" }),
      assignment("A-4"),
      assignment("A-5"),
      assignment("A-6"),
      assignment("A-7"),
    ],
    deliveries: [
      delivery("D-1", { work_item_id: "W-1", requested_verifiers: ["W-2"] }),
    ],
    reviews: [review("pass")],
    work_items: [
      workItem("W-1", { status: "accepted", assignment_id: "A-1" }),
      workItem("W-2", {
        kind: "verify",
        role_id: "reviewer",
        status: "passed",
        assignment_id: "A-2",
      }),
      workItem("W-3", { status: "accepted", assignment_id: "A-3" }),
      workItem("W-4", {
        depends_on: ["W-1"],
        status: "todo",
        assignment_id: "A-4",
      }),
      workItem("W-5", {
        depends_on: ["W-1", "W-3"],
        status: "todo",
        assignment_id: "A-5",
      }),
      workItem("W-6", {
        depends_on: ["W-1", "W-7"],
        status: "todo",
        assignment_id: "A-6",
      }),
      workItem("W-7", { status: "in_progress", assignment_id: "A-7" }),
    ],
  };
  // W-5 and W-6 still have an unfinished dependency besides W-1.
  const partial = routeEvent({
    event: event("review_submitted", { verdict: "pass", delivery_id: "D-1" }),
    snapshot: snapshot({
      ...base,
      work_items: base.work_items.filter((item) => item.id !== "W-3"),
    }),
  });
  expect(recipients(partial)).not.toContain("assignment:A-5");
  expect(recipients(partial)).not.toContain("assignment:A-6");
  expect(recipients(partial)).toContain("assignment:A-4");

  // Once the second dependency has succeeded as well, W-5 is next.
  const ready = routeEvent({
    event: event("review_submitted", { verdict: "pass", delivery_id: "D-1" }),
    snapshot: snapshot(base),
  });
  expect(recipients(ready)).toContain("assignment:A-5");
  expect(recipients(ready)).not.toContain("assignment:A-6");
});

test("§6.4 review rejected produces a rework notification for the delivery's Assignment", () => {
  const result = routeEvent({
    event: event("review_submitted", { verdict: "reject", delivery_id: "D-1" }),
    snapshot: snapshot({
      deliveries: [delivery("D-1", { work_item_id: "W-1" })],
      reviews: [review("reject")],
    }),
  });
  expect(rules(result)).toEqual(["6.4/review rejected"]);
  expect(recipients(result)).toEqual(["assignment:A-1"]);
});

test("§6.4 decision requested for the human becomes Needs You plus a PM Office brief", () => {
  const result = routeEvent({
    event: event("decision_requested", { decision_id: "Q-1" }),
    snapshot: snapshot({ decisions: [decision({ decider: "human" })] }),
  });
  expect(recipients(result)).toEqual(["needs_you", "pm_office"]);
  expect(rules(result)).toEqual([
    "6.4/decision requested",
    "6.4/decision requested",
  ]);
});

test("§6.4 decision requested from PM goes only to PM Ops", () => {
  const result = routeEvent({
    event: event("decision_requested", { decision_id: "Q-1" }),
    snapshot: snapshot({ decisions: [decision({ decider: "role:pm" })] }),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
});

test("§6.4 decision resolved wakes every Assignment it had blocked, not PM Ops", () => {
  const result = routeEvent({
    event: event("decision_resolved", {
      decision_id: "Q-1",
      resume_work_items: ["W-2"],
    }),
    snapshot: snapshot(),
  });
  expect(recipients(result)).toEqual(["assignment:A-2"]);
  expect(rules(result)[0]).toBe("6.4/decision resolved");
});

test("§6.4 decision resolved with an unowned blocked item asks PM Ops", () => {
  const result = routeEvent({
    event: event("decision_resolved", {
      decision_id: "Q-1",
      resume_work_items: ["W-3"],
    }),
    snapshot: snapshot({
      work_items: [
        ...snapshot().work_items,
        workItem("W-3", {
          kind: "verify",
          role_id: "reviewer",
          status: "todo",
        }),
      ],
    }),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
  expect(result.notifications[0]).toMatchObject({
    kind: "decision",
    rule: "6.4/decision resolved",
  });
});

test("§6.4/S6 an MCP assign wakes the new Assignment so the host can start it", () => {
  const result = routeEvent({
    event: event(
      "work_item_assigned",
      { work_item_id: "W-1", assignment_id: "A-1" },
      { seq: 4, actor: agent("A-3") },
    ),
    snapshot: snapshot({
      work_items: [workItem("W-1", { assignment_id: "A-1", status: "todo" })],
    }),
  });
  expect(recipients(result)).toEqual(["assignment:A-1"]);
  expect(rules(result)).toEqual(["6.4/work item assigned"]);
  expect(result.notifications[0]?.kind).toBe("assignment");
  expect(result.notifications[0]?.work_item_id).toBe("W-1");
});

test("only the PM's current same-machine successor notice wakes an in-progress producer", () => {
  const actor = { ...agent("A-3"), role_id: "pm" };
  const wake = event(
    "work_item_assigned",
    { work_item_id: "W-1", assignment_id: "A-4" },
    { actor },
  );
  const item = workItem("W-1", { assignment_id: "A-4", status: "in_progress" });
  const state = snapshot({
    work_items: [item],
    assignments: [
      assignment("A-4", {
        work_item_id: "W-1",
        recovery: {
          previous_assignment_id: "A-1",
          source: "main",
          same_machine_confirmed_by: "assignment:A-3",
        },
      }),
    ],
  });
  expect(recipients(routeEvent({ event: wake, snapshot: state }))).toEqual([
    "assignment:A-4",
  ]);
  for (const stale of [
    { ...wake, actor: human() },
    { ...wake, payload: { ...(wake.payload as object), assignment_id: "A-1" } },
  ])
    expect(recipients(routeEvent({ event: stale, snapshot: state }))).toEqual(
      [],
    );
  expect(
    recipients(
      routeEvent({
        event: wake,
        snapshot: {
          ...state,
          work_items: [
            workItem("W-1", { assignment_id: "A-4", status: "blocked" }),
          ],
        },
      }),
    ),
  ).toEqual([]);
});

test.each(["main", "backup"] as const)(
  "C-1058: PM's %s recovery on another machine wakes the in-progress successor once",
  (source) => {
    const actor = { ...agent("A-3"), role_id: "pm" };
    const recovery = { previous_assignment_id: "A-1", source };
    const wake = event(
      "work_item_assigned",
      { work_item_id: "W-1", assignment_id: "A-4", machine_id: "b", recovery },
      { actor },
    );
    const state = snapshot({
      work_items: [
        workItem("W-1", { assignment_id: "A-4", status: "in_progress" }),
      ],
      assignments: [
        assignment("A-1", { work_item_id: "W-1", status: "released" }),
        assignment("A-4", { work_item_id: "W-1", machine_id: "b", recovery }),
      ],
    });
    const result = routeEvent({ event: wake, snapshot: state });
    expect(recipients(result)).toEqual(["assignment:A-4"]);
    expect(rules(result)).toEqual(["6.4/work item assigned"]);
    for (const stale of [
      // A human assign keeps its explicit start.
      { ...wake, actor: human() },
      // Another Assignment's (or the predecessor's) event cannot wake it.
      {
        ...wake,
        payload: { ...(wake.payload as object), assignment_id: "A-1" },
      },
      // The system creates recovery successors only by moving a queue.
      { ...wake, actor: { kind: "system", project_id } as const },
    ])
      expect(
        recipients(routeEvent({ event: stale as never, snapshot: state })),
      ).toEqual([]);
    for (const item of [
      workItem("W-1", { assignment_id: "A-4", status: "blocked" }),
      workItem("W-1", {
        assignment_id: "A-4",
        status: "in_progress",
        reported_blocker: { reason: "waiting" },
      }),
      workItem("W-1", {
        assignment_id: "A-4",
        status: "in_progress",
        depends_on: ["W-9"],
      }),
    ])
      expect(
        recipients(
          routeEvent({
            event: wake,
            snapshot: {
              ...state,
              work_items: [item, workItem("W-9", { status: "in_progress" })],
            },
          }),
        ),
      ).toEqual([]);
    // Without a recovery record an in-progress item is not restarted.
    expect(
      recipients(
        routeEvent({
          event: wake,
          snapshot: {
            ...state,
            assignments: [assignment("A-4", { work_item_id: "W-1" })],
          },
        }),
      ),
    ).toEqual([]);
  },
);

test("C-1058: a moved first Run of a recovery successor wakes its new owner; other moved queues keep their own bells", () => {
  const system = { kind: "system", project_id } as const;
  const recovery = { previous_assignment_id: "A-4", source: "main" };
  const moved = (run_id: string) =>
    event(
      "work_item_assigned",
      {
        work_item_id: "W-1",
        assignment_id: "A-5",
        recovery,
        queue_migration: { run_id, from_assignment_id: "A-4" },
      },
      { actor: system as never },
    );
  const state = snapshot({
    work_items: [
      workItem("W-1", { assignment_id: "A-5", status: "in_progress" }),
    ],
    assignments: [
      assignment("A-4", { work_item_id: "W-1", status: "released" }),
      assignment("A-5", { work_item_id: "W-1", recovery }),
    ],
    runs: [
      run("R-1", {
        assignment_id: "A-4",
        kind: "initial",
        status: "cancelled",
      }),
      run("R-2", {
        assignment_id: "A-4",
        kind: "followup",
        status: "cancelled",
      }),
    ],
  });
  expect(
    recipients(routeEvent({ event: moved("R-1"), snapshot: state })),
  ).toEqual(["assignment:A-5"]);
  for (const id of ["R-2", "R-9"])
    expect(
      recipients(routeEvent({ event: moved(id), snapshot: state })),
    ).toEqual([]);
  // A PM cannot pass a queue move off as its own recovery.
  expect(
    recipients(
      routeEvent({
        event: { ...moved("R-1"), actor: { ...agent("A-3"), role_id: "pm" } },
        snapshot: state,
      }),
    ),
  ).toEqual([]);
});

test("§6.4/C-88 a verification assignment notice is retained for dispatch after delivery", () => {
  const result = routeEvent({
    event: event(
      "work_item_assigned",
      { work_item_id: "W-2", assignment_id: "A-2" },
      { seq: 4, actor: agent("A-3") },
    ),
    snapshot: snapshot({
      work_items: [
        workItem("W-2", {
          kind: "verify",
          role_id: "reviewer",
          assignment_id: "A-2",
          status: "todo",
        }),
      ],
    }),
  });
  // Dispatcher retains this notice until the target delivery exists.
  expect(recipients(result)).toEqual(["assignment:A-2"]);
  expect(result.notifications[0]?.kind).toBe("assignment");
});

test("§6.4/S6 a human `assign` stays an explicit start, so it wakes nobody", () => {
  const result = routeEvent({
    event: event("work_item_assigned", {
      work_item_id: "W-1",
      assignment_id: "A-1",
    }),
    snapshot: snapshot({
      work_items: [workItem("W-1", { assignment_id: "A-1", status: "todo" })],
    }),
  });
  // The human's `assign --start` queues the Run itself; a second bell here
  // would create a second Run (§6.1 idempotency, M5.S S6).
  expect(result.notifications).toEqual([]);
});

test("§6.4 dependency completed notifies the downstream Assignment", () => {
  const result = routeEvent({
    event: event("work_item_updated", { work_item_id: "W-1" }),
    snapshot: snapshot({
      work_items: [
        workItem("W-1", { status: "accepted" }),
        workItem("W-2", {
          kind: "verify",
          role_id: "reviewer",
          depends_on: ["W-1"],
          status: "todo",
          assignment_id: "A-2",
        }),
      ],
    }),
  });
  expect(rules(result)).toEqual(["6.4/dependency completed"]);
  expect(recipients(result)).toEqual(["assignment:A-2"]);
});

test("C-851 changed dependencies that are all met wake the producer; unmet ones wake nobody", () => {
  const route = (dependency: "accepted" | "in_progress") =>
    routeEvent({
      event: event("work_item_updated", {
        work_item_id: "W-2",
        depends_on: ["W-1"],
        previous_depends_on: ["W-3"],
      }),
      snapshot: snapshot({
        work_items: [
          workItem("W-1", { status: dependency }),
          workItem("W-2", {
            depends_on: ["W-1"],
            status: "todo",
            assignment_id: "A-2",
          }),
        ],
      }),
    });
  expect(rules(route("accepted"))).toEqual(["C-851/dependencies changed"]);
  expect(recipients(route("accepted"))).toEqual(["assignment:A-2"]);
  expect(route("in_progress").notifications).toEqual([]);
});

test("C-853 a cancelled dependency wakes dependents whose remaining dependencies are met", () => {
  const route = (dependency: "accepted" | "in_progress") =>
    routeEvent({
      event: event("work_item_cancelled", {
        work_item_id: "W-3",
        dependents: ["W-2"],
      }),
      snapshot: snapshot({
        work_items: [
          workItem("W-1", { status: dependency }),
          workItem("W-2", {
            depends_on: ["W-1"],
            status: "todo",
            assignment_id: "A-2",
          }),
          workItem("W-3", { status: "cancelled" }),
        ],
      }),
    });
  expect(rules(route("accepted"))).toEqual(["C-853/dependency cancelled"]);
  expect(recipients(route("accepted"))).toEqual(["assignment:A-2"]);
  expect(route("in_progress").notifications).toEqual([]);
});

test.each([
  "valid",
  "self",
  "wrong-owner",
  "wrong-version",
  "blocked",
  "closed",
  "pending",
  "external",
])(
  "a fresh-snapshot resume only routes to its current eligible owner: %s",
  (scenario) => {
    const result = routeEvent({
      event: event(
        "work_item_resume_requested",
        {
          work_item_id: "W-1",
          assignment_id: scenario === "wrong-owner" ? "A-2" : "A-1",
          role_version: scenario === "wrong-version" ? 2 : 1,
        },
        scenario === "self" ? { actor: agent("A-1") } : {},
      ),
      snapshot: snapshot({
        cards: [
          card({ status: scenario === "closed" ? "cancelled" : "in_progress" }),
        ],
        work_items: [
          workItem("W-1", {
            assignment_id: "A-1",
            status: scenario === "blocked" ? "blocked" : "in_progress",
          }),
        ],
        assignments: [
          assignment("A-1", {
            work_item_id: "W-1",
            ...(scenario === "pending"
              ? {
                  role_upgrade: { role_version: 2, previous_runtime_ref: null },
                }
              : {}),
            ...(scenario === "external" ? { external: true } : {}),
          }),
        ],
      }),
    });
    expect(recipients(result)).toEqual(
      ["valid", "pending", "self"].includes(scenario) ? ["assignment:A-1"] : [],
    );
  },
);

test("§6.4 dependency completed with no downstream Assignment goes to PM Ops", () => {
  const result = routeEvent({
    event: event("work_item_updated", { work_item_id: "W-1" }),
    snapshot: snapshot({
      work_items: [
        workItem("W-1", { status: "accepted" }),
        workItem("W-3", {
          kind: "verify",
          role_id: "reviewer",
          depends_on: ["W-1"],
          status: "todo",
        }),
      ],
    }),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
});

test("§6.4 completion request notifies the card template's reviewer", () => {
  const result = routeEvent({
    event: event("delivery_submitted", {
      delivery_id: "D-1",
      work_item_id: "W-1",
    }),
    snapshot: snapshot({
      deliveries: [
        delivery("D-1", {
          kind: "card_completion",
          plain_summary: TEST_PLAIN_SUMMARY,
          requested_verifiers: ["W-2"],
        }),
      ],
      work_items: [
        workItem("W-1", { status: "delivered" }),
        workItem("W-2", {
          kind: "verify",
          role_id: "pm",
          status: "ready",
          assignment_id: "A-3",
        }),
      ],
    }),
  });
  expect(rules(result)).toEqual(["6.4/completion request"]);
  expect(recipients(result)).toEqual(["assignment:A-3"]);
});

test("§6.4 human action requested becomes Needs You plus a PM Office brief", () => {
  const result = routeEvent({
    event: event("human_action_requested", { human_action_id: "H-1" }),
    snapshot: snapshot({
      human_actions: [humanAction("H-1")],
      work_items: [workItem("W-1", { status: "waiting_human" })],
    }),
  });
  expect(recipients(result)).toEqual(["needs_you", "pm_office"]);
  expect(rules(result)).toEqual([
    "6.4/human action requested",
    "6.4/human action requested",
  ]);
});

test("§6.4 bell delivery failed goes to PM Ops and is never retried silently", () => {
  const notification = routeBellFailure({
    event_id: "E-9" as never,
    seq: 9,
    card_id: "C-1" as never,
    assignment_id: "A-1" as never,
    reason: "runtime_unavailable",
  });
  expect(notification.recipient.kind).toBe("pm_ops");
  expect(notification.rule).toBe("6.4/bell delivery failed");
});

test("§6.4 run finished without output is an exception for PM Ops", () => {
  const result = routeEvent({
    event: event("run_finished", { run_id: "R-1", outcome: "completed" }),
    snapshot: snapshot(),
  });
  expect(rules(result)).toEqual(["6.4/run finished without output"]);
  expect(result.notifications[0]?.kind).toBe("run_attention");
});

test("§6.4/M5.S S25 a verification Run that submitted a review produced output", () => {
  // Reviewer/tester/PM-acceptance Runs end after submit_review; the review has
  // no run_id in its event payload, so the review row is the output fact.
  const result = routeEvent({
    event: event("run_finished", { run_id: "R-1", outcome: "completed" }),
    snapshot: snapshot({
      reviews: [
        review("pass", "D-1", {
          run_id: "R-1" as never,
          work_item_id: "W-2" as never,
        }),
      ],
      runs: [run("R-1", { assignment_id: "A-2" })],
    }),
  });
  expect(result.notifications).toEqual([]);
});

test("§7.1/S4 a finished work-item Run is PM Ops' business, never its own bell", () => {
  const result = routeEvent({
    event: event(
      "run_finished",
      { run_id: "R-1", outcome: "completed" },
      { seq: 9 },
    ),
    snapshot: snapshot({ runs: [run("R-1", { assignment_id: "A-1" })] }),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
});

test("C-877 a producer Run that ends with its item todo and dependencies met wakes its own Assignment again", () => {
  const route = (
    options: {
      dependency?: "accepted" | "delivered";
      status?: "todo" | "in_progress";
      other?: "queued" | "completed";
      outcome?: "completed" | "failed";
    } = {},
  ) =>
    routeEvent({
      event: event(
        "run_finished",
        { run_id: "R-1", outcome: options.outcome ?? "completed" },
        { seq: 9, actor: agent("A-1") },
      ),
      snapshot: snapshot({
        work_items: [
          workItem("W-0", { status: options.dependency ?? "accepted" }),
          workItem("W-1", {
            assignment_id: "A-1",
            depends_on: ["W-0"],
            status: options.status ?? "todo",
          }),
        ],
        runs: [
          run("R-1", { assignment_id: "A-1" }),
          ...(options.other
            ? [run("R-2", { assignment_id: "A-1", status: options.other })]
            : []),
        ],
      }),
    });
  const woken = route();
  expect(rules(woken)).toEqual([
    "C-877/dependencies met after run",
    "6.4/run finished without output",
  ]);
  expect(recipients(woken)).toEqual(["assignment:A-1", "pm_ops"]);
  expect(woken.notifications[0]).toMatchObject({
    kind: "dependency",
    work_item_id: "W-1",
  });
  // Unmet dependency, already started, another unfinished Run, or a failure:
  // only the existing PM Ops notice.
  for (const options of [
    { dependency: "delivered" as const },
    { status: "in_progress" as const },
    { other: "queued" as const },
    { outcome: "failed" as const },
  ])
    expect(recipients(route(options))).toEqual(["pm_ops"]);
  expect(recipients(route({ other: "completed" }))).toEqual([
    "assignment:A-1",
    "pm_ops",
  ]);
});

test("§7.1/S4 a standing PM's own finished Run never rings it again", () => {
  // PM Ops ends a working turn (completed, with a conclusion) and nothing was
  // delivered: that is its normal work, not the §7.2 exception.
  const result = routeEvent({
    event: event(
      "run_finished",
      { run_id: "R-9", outcome: "completed" },
      { seq: 9, card: false },
    ),
    snapshot: snapshot({
      assignments: [
        assignment("A-9", {
          scope: "standing",
          role_id: "pm",
          standing_mode: "ops",
        }),
      ],
      runs: [run("R-9", { assignment_id: "A-9" })],
    }),
  });
  expect(result.notifications).toEqual([]);
});

test("§7.1/S4 a standing PM Run that failed goes to the human, not to itself", () => {
  const result = routeEvent({
    event: event(
      "run_finished",
      { run_id: "R-9", outcome: "failed" },
      { seq: 9, card: false },
    ),
    snapshot: snapshot({
      assignments: [
        assignment("A-9", {
          scope: "standing",
          role_id: "pm",
          standing_mode: "ops",
        }),
      ],
      runs: [run("R-9", { assignment_id: "A-9", outcome: "failed" })],
    }),
  });
  expect(recipients(result)).toEqual(["needs_you"]);
  expect(result.notifications[0]?.kind).toBe("escalation");
});

test("§6.4 agent idle without finish_run is a watchdog escalation for PM Ops", () => {
  const notification = routeWatchdog({
    event_id: "E-10" as never,
    seq: 10,
    assignment_id: "A-1" as never,
    idle_minutes: 15,
  });
  expect(notification.rule).toBe("6.4/agent idle without finish_run");
  expect(notification.summary).toContain("15");
});

test("§6.4 runtime lost beyond the grace period is the human's decision", () => {
  const notification = routeRuntimeLost({
    event_id: "E-11" as never,
    seq: 11,
    assignment_id: "A-1" as never,
    lost_minutes: 30,
  });
  expect(notification.recipient.kind).toBe("needs_you");
  expect(notification.rule).toBe("6.4/runtime lost");
});

test("§6.5 one Assignment for the mentioned role is notified", () => {
  const result = routeEvent({
    event: event("comment_posted", { body: "@reviewer look" }, { seq: 6 }),
    snapshot: snapshot({ timeline: [entry(6, { mentions: ["@reviewer"] })] }),
  });
  expect(rules(result)).toEqual(["6.5/single assignment for the role"]);
  expect(recipients(result)).toEqual(["assignment:A-2"]);
});

test("§6.5 no Assignment for the mentioned role goes to PM Ops", () => {
  const result = routeEvent({
    event: event("comment_posted", { body: "@designer look" }, { seq: 6 }),
    snapshot: snapshot({ timeline: [entry(6, { mentions: ["@designer"] })] }),
  });
  expect(rules(result)).toEqual(["6.5/no assignment for the role"]);
  expect(recipients(result)).toEqual(["pm_ops"]);
});

test("§6.5 several Assignments for the mentioned role ask for a work item instead of broadcasting", () => {
  const result = routeEvent({
    event: event("comment_posted", { body: "@coder look" }, { seq: 6 }),
    snapshot: snapshot({
      assignments: [
        assignment("A-1"),
        assignment("A-4", { work_item_id: "W-2" }),
      ],
      timeline: [entry(6, { mentions: ["@coder"] })],
    }),
  });
  expect(result.notifications).toEqual([]);
  expect(result.problems.map((problem) => problem.code)).toEqual([
    "ambiguous_role_mention",
  ]);
});

test("§6.5 an explicit @A-17 or @W-4 is notified directly", () => {
  const byAssignment = routeEvent({
    event: event("comment_posted", { body: "@A-3?" }, { seq: 7 }),
    snapshot: snapshot({ timeline: [entry(7, { mentions: ["@A-2"] })] }),
  });
  expect(recipients(byAssignment)).toEqual(["assignment:A-2"]);
  expect(rules(byAssignment)).toEqual(["6.5/explicit assignment or work item"]);

  const byWorkItem = routeEvent({
    event: event("comment_posted", { body: "@W-2?" }, { seq: 7 }),
    snapshot: snapshot({ timeline: [entry(7, { mentions: ["@W-2"] })] }),
  });
  expect(recipients(byWorkItem)).toEqual(["assignment:A-2"]);

  // Unknown ids are a problem for the speaker, not a broadcast.
  const unknown = routeEvent({
    event: event("comment_posted", { body: "@W-9?" }, { seq: 7 }),
    snapshot: snapshot({ timeline: [entry(7, { mentions: ["@W-9"] })] }),
  });
  expect(unknown.notifications).toEqual([]);
  expect(unknown.problems[0]?.code).toBe("unknown_mention");

  // A work item that exists but has nobody assigned goes to PM Ops.
  const unassigned = routeEvent({
    event: event("comment_posted", { body: "@W-3?" }, { seq: 7 }),
    snapshot: snapshot({
      work_items: [
        ...snapshot().work_items,
        workItem("W-3", { status: "todo" }),
      ],
      timeline: [entry(7, { mentions: ["@W-3"] })],
    }),
  });
  expect(recipients(unassigned)).toEqual(["pm_ops"]);
  expect(unassigned.problems[0]?.code).toBe("mentioned_work_item_unassigned");
});

test("§7.2 work conflict or priority contention is escalated to PM Ops", () => {
  const notification = escalation(
    { event: event("card_created", {}), snapshot: snapshot() },
    "work conflict or priority contention",
    "C-2 and C-3 both claim the only coder",
  );
  expect(notification.rule).toBe("7.2/work conflict or priority contention");
  expect(notification.recipient.kind).toBe("pm_ops");
  expect(notification.kind).toBe("escalation");
});

test("§7.2 a delivery that does not match the requirement is escalated", () => {
  const notification = escalation(
    {
      event: event("review_submitted", { verdict: "reject" }),
      snapshot: snapshot(),
    },
    "delivery does not match the requirement",
    "D-1 implements a different feature",
  );
  expect(notification.rule).toBe("7.2/delivery does not match the requirement");
});

test("§7.2 deciding whether to pause further work is escalated", () => {
  const notification = escalation(
    { event: event("blocker_reported", {}), snapshot: snapshot() },
    "decide whether to pause",
    "the vendor API is unavailable",
  );
  expect(notification.rule).toBe("7.2/decide whether to pause");
});

test("§7.2 an exception no rule covers is escalated", () => {
  const notification = escalation(
    {
      event: event("run_finished", { outcome: "failed" }),
      snapshot: snapshot(),
    },
    "unhandled exception",
    "run finished without a delivery and no rule applies",
  );
  expect(notification.rule).toBe("7.2/unhandled exception");
});

test("B6: two reviewers rejecting a delivery do not escalate before a verifier streak exceeds three", () => {
  const result = routeEvent({
    event: event(
      "review_submitted",
      { verdict: "reject", delivery_id: "D-1" },
      { seq: 8 },
    ),
    snapshot: snapshot({
      deliveries: [delivery("D-1")],
      reviews: [review("reject"), review("reject")],
    }),
  });
  expect(rules(result)).not.toContain("7.2/delivery rejected twice");
  expect(recipients(result)).not.toContain("pm_ops");
});

test("M3.4 completion routing uses requested verifiers rather than the first PM item", () => {
  const result = routeEvent({
    event: event("delivery_submitted", { delivery_id: "D-1" }),
    snapshot: snapshot({
      deliveries: [
        delivery("D-1", {
          kind: "card_completion",
          plain_summary: TEST_PLAIN_SUMMARY,
          requested_verifiers: ["W-4"],
        }),
      ],
      work_items: [
        workItem("W-3", {
          kind: "verify",
          role_id: "pm",
          assignment_id: "A-3",
        }),
        workItem("W-4", {
          kind: "verify",
          role_id: "pm",
          assignment_id: "A-4",
        }),
      ],
      assignments: [
        assignment("A-3", { role_id: "pm", work_item_id: "W-3" }),
        assignment("A-4", { role_id: "pm", work_item_id: "W-4" }),
      ],
    }),
  });
  expect(recipients(result)).toEqual(["assignment:A-4"]);
});
test("M3.4 real success states remind the primary producer without waiting for its completion approval", () => {
  const state = snapshot({
    work_items: [
      workItem("W-8", {
        status: "accepted",
        assignment_id: "A-2",
        required: false,
      }),
      workItem("W-1", {
        status: "accepted",
        assignment_id: "A-1",
        template_key: "development",
      }),
      workItem("W-2", { kind: "verify", status: "passed" }),
      workItem("W-3", {
        kind: "verify",
        role_id: "pm",
        status: "todo",
        template_key: "pm_acceptance",
      }),
    ],
  });
  const input = {
    event: event("review_submitted", { verdict: "pass", delivery_id: "D-1" }),
    snapshot: state,
  };
  expect(recipients(routeEvent(input))).toEqual(["assignment:A-1"]);
  expect(
    recipients(
      routeEvent({
        ...input,
        snapshot: {
          ...state,
          cards: state.cards.map((c) => ({ ...c, status: "done" })),
        },
      }),
    ),
  ).toEqual([]);
});

/**
 * §4.4: a produce work item nothing verifies is accepted the moment its
 * delivery arrives. The router must treat that like a passing review, or the
 * downstream work (and PM Ops, when nothing owns it) never hears about it.
 */
test("§4.4 delivery_accepted wakes a downstream Assignment whose dependencies are complete", () => {
  const result = routeEvent({
    event: event("delivery_accepted", {
      delivery_id: "D-1",
      work_item_id: "W-1",
      unreviewed: true,
    }),
    snapshot: snapshot({
      assignments: [
        assignment("A-1"),
        assignment("A-2", { role_id: "reviewer" }),
        assignment("A-4"),
      ],
      deliveries: [
        delivery("D-1", { work_item_id: "W-1", requested_verifiers: [] }),
      ],
      work_items: [
        workItem("W-1", { status: "accepted", assignment_id: "A-1" }),
        workItem("W-4", {
          depends_on: ["W-1"],
          status: "todo",
          assignment_id: "A-4",
        }),
      ],
    }),
  });
  expect(rules(result)).toContain("6.4/dependency completed");
  expect(recipients(result)).toContain("assignment:A-4");
});

test("§4.4 delivery_accepted hands an unowned downstream item to PM Ops", () => {
  const result = routeEvent({
    event: event("delivery_accepted", {
      delivery_id: "D-1",
      work_item_id: "W-1",
      unreviewed: true,
    }),
    snapshot: snapshot({
      deliveries: [
        delivery("D-1", { work_item_id: "W-1", requested_verifiers: [] }),
      ],
      work_items: [
        workItem("W-1", { status: "accepted", assignment_id: "A-1" }),
        workItem("W-4", { depends_on: ["W-1"], status: "todo" }),
      ],
    }),
  });
  expect(rules(result)).toContain("6.4/dependency completed");
  expect(recipients(result)).toContain("pm_ops");
});

test("§4.4 delivery_accepted waits for the other dependencies and keeps the work item lazy", () => {
  const result = routeEvent({
    event: event("delivery_accepted", {
      delivery_id: "D-1",
      work_item_id: "W-1",
      unreviewed: true,
    }),
    snapshot: snapshot({
      assignments: [assignment("A-1"), assignment("A-4"), assignment("A-7")],
      deliveries: [
        delivery("D-1", { work_item_id: "W-1", requested_verifiers: [] }),
      ],
      work_items: [
        workItem("W-1", { status: "accepted", assignment_id: "A-1" }),
        // W-4 depends on W-1 and an unfinished W-7.
        workItem("W-4", {
          depends_on: ["W-1", "W-7"],
          status: "todo",
          assignment_id: "A-4",
        }),
        workItem("W-7", { status: "in_progress", assignment_id: "A-7" }),
      ],
    }),
  });
  expect(recipients(result)).not.toContain("assignment:A-4");
});

test("§4.4 delivery_accepted reminds the producer when it was the last required item", () => {
  const result = routeEvent({
    event: event("delivery_accepted", {
      delivery_id: "D-1",
      work_item_id: "W-1",
      unreviewed: true,
    }),
    snapshot: snapshot({
      deliveries: [
        delivery("D-1", { work_item_id: "W-1", requested_verifiers: [] }),
      ],
      work_items: [
        workItem("W-1", { status: "accepted", assignment_id: "A-1" }),
      ],
    }),
  });
  expect(rules(result)).toContain("6.4/all required work items passed");
  expect(recipients(result)).toContain("assignment:A-1");
});

test.each([
  "merge_check_recovery_requested",
  "merge_check_recovery_absence_confirmed",
  "merge_check_recovery_finished",
  "merge_check_recovery_recheck_requested",
])("recovery audit %s remains non-notifying", (type) => {
  const state = snapshot();
  expect(
    routeEvent({
      event: event(
        type,
        {
          attempt_id: "attempt",
          registration_id: "registration",
          status: "manual_attention",
          reason: "unverified",
        },
        { actor: { kind: "system", project_id: state.project_id } },
      ),
      snapshot: state,
    }).notifications,
  ).toEqual([]);
});

test("cross-card read audit never creates a notification or run", () => {
  const result = routeEvent({
    event: event("cross_card_read", {
      card_id: "C-2",
      tool: "get_card",
      employee_id: "E-1",
    }),
    snapshot: snapshot(),
  });
  expect(result.notifications).toEqual([]);
  expect(result.checks).toEqual([]);
  expect(result.problems).toEqual([]);
});

test("A2a author precheck completion notifies only its initiating active Assignment, never PM or verifiers", () => {
  const state = snapshot();
  const e = event(
    "precheck_finished",
    {
      attempt_id: "attempt",
      assignment_id: "A-1",
      work_item_id: "W-1",
      status: "failed",
    },
    { actor: { kind: "system", project_id: state.project_id } },
  );
  expect(recipients(routeEvent({ event: e, snapshot: state }))).toEqual([
    "assignment:A-1",
  ]);
  expect(
    routeEvent({ event: { ...e, actor: agent("A-1") }, snapshot: state })
      .notifications,
  ).toEqual([]);
  expect(
    routeEvent({
      event: {
        ...e,
        payload: { ...(e.payload as object), assignment_id: "A-2" },
      },
      snapshot: state,
    }).notifications,
  ).toEqual([]);
  expect(
    routeEvent({
      event: e,
      snapshot: {
        ...state,
        assignments: state.assignments.map((a) => ({
          ...a,
          status: "released" as const,
        })),
      },
    }).notifications,
  ).toEqual([]);
});

test("B3a: flow 5 suppresses only author completion reminders; exceptions are system-only", () => {
  const base = snapshot({
    deliveries: [delivery("D-1")],
    reviews: [review("pass")],
    work_items: [
      workItem("W-1", { status: "accepted", assignment_id: "A-1" }),
      workItem("W-2", {
        kind: "verify",
        role_id: "reviewer",
        status: "passed",
        assignment_id: "A-2",
      }),
    ],
  });
  const future = {
    ...base,
    cards: base.cards.map((c) => ({ ...c, flow_version: 5 })),
  };
  expect(
    rules(
      routeEvent({
        event: event("review_submitted", {
          verdict: "pass",
          delivery_id: "D-1",
        }),
        snapshot: future,
      }),
    ),
  ).not.toContain("6.4/all required work items passed");
  const exception = event(
    "system_completion_deferred",
    { reason: "缺少独立复核" },
    { actor: { kind: "system", project_id: base.project_id } },
  );
  expect(
    recipients(routeEvent({ event: exception, snapshot: future })),
  ).toEqual(["pm_ops"]);
  expect(
    routeEvent({
      event: { ...exception, actor: agent("A-1") },
      snapshot: future,
    }).notifications,
  ).toEqual([]);
});

test.each([1, 4, 5])(
  "C-384 flow %s keeps normal merge and nonblocking review results without PM retelling",
  (flow_version) => {
    const s = snapshot({ cards: [card({ flow_version })] });
    for (const e of [
      event("card_merged"),
      event("review_submitted", {
        verdict: "pass",
        delivery_id: "D-1",
        issues: [{}],
      }),
      event("review_submitted", {
        verdict: "conditional",
        recheck_required: false,
        delivery_id: "D-1",
      }),
    ]) {
      const result = routeEvent({ event: e, snapshot: s });
      expect(
        result.notifications.filter((n) => n.recipient.kind === "pm_ops"),
      ).toHaveLength(0);
    }
    // Real failures, human decisions and an inactive producer must remain actionable.
    for (const e of [
      event("merge_failed"),
      event("merge_changes_requested", { work_item_id: "W-404" }),
    ])
      expect(routeEvent({ event: e, snapshot: s }).notifications).toMatchObject(
        [{ recipient: { kind: "pm_ops" } }],
      );
    const q = decision();
    expect(
      routeEvent({
        event: event("decision_requested", { decision_id: q.id }),
        snapshot: { ...s, decisions: [q] },
      }).notifications.map((n) => n.recipient.kind),
    ).toEqual(["needs_you", "pm_office"]);
  },
);

test("C1 a disabled legacy switch does not duplicate the system assignment failure", () => {
  const deferred = event(
    "system_assignment_deferred",
    { work_item_id: "W-2", delivery_id: "D-1", reason: "没有合格员工" },
    { actor: { kind: "system", project_id }, seq: 2 },
  );
  const s = snapshot({
    cards: [card({ flow_version: 5 })],
    work_items: [workItem("W-2", { kind: "verify" })],
    deliveries: [delivery("D-1", { requested_verifiers: ["W-2"] })],
    assignments: [
      assignment("A-3", {
        scope: "standing",
        role_id: "pm",
        standing_mode: "ops",
      }),
    ],
    events: [deferred],
  });
  expect(
    routeEvent({
      event: event("delivery_submitted", { delivery_id: "D-1" }),
      snapshot: s,
    }).notifications,
  ).toEqual([]);
  expect(
    routeEvent({ event: deferred, snapshot: s }).notifications,
  ).toMatchObject([
    {
      recipient: { kind: "pm_ops" },
      work_item_id: "W-2",
      summary: expect.stringContaining("C-1 W-2 D-1"),
    },
  ]);
});

test("C1 D6 and system completion retain both facts but notify once for the same missing review", () => {
  const risk = event(
    "auto_risk_tags_applied",
    {
      work_item_id: "W-1",
      delivery_id: "D-1",
      needs_independent_reviewer: true,
    },
    { actor: { kind: "system", project_id }, seq: 2 },
  );
  const deferred = event(
    "system_completion_deferred",
    { key: '["D-1"]', reason: "缺少独立复核" },
    { actor: { kind: "system", project_id }, seq: 3 },
  );
  const s = snapshot({
    cards: [card({ flow_version: 5 })],
    deliveries: [delivery("D-1")],
    events: [risk, deferred],
  });
  expect(routeEvent({ event: risk, snapshot: s }).notifications).toHaveLength(
    1,
  );
  expect(routeEvent({ event: deferred, snapshot: s }).notifications).toEqual(
    [],
  );
  // A separate product gap, or classification without an alert, still needs attention.
  expect(
    routeEvent({
      event: { ...deferred, payload: { key: '["D-1","D-2"]' } },
      snapshot: s,
    }).notifications,
  ).toHaveLength(1);
  expect(
    routeEvent({ event: deferred, snapshot: { ...s, events: [] } })
      .notifications,
  ).toHaveLength(1);
});

test.each([1, 5])(
  "C1 flow %s reports an unreachable executor for the current completion only",
  (flow_version) => {
    const completed = delivery("D-2", {
      kind: "card_completion",
      status: "accepted",
    });
    const e = event(
      "merge_check_finished",
      {
        completion_id: completed.id,
        status: "executor_unreachable",
        summary: "执行器连接失败",
      },
      { actor: { kind: "system", project_id } },
    );
    const s = snapshot({
      cards: [card({ flow_version })],
      deliveries: [completed],
    });
    expect(routeEvent({ event: e, snapshot: s }).notifications).toHaveLength(
      flow_version >= 5 ? 1 : 0,
    );
    expect(
      routeEvent({
        event: e,
        snapshot: {
          ...s,
          deliveries: [{ ...completed, status: "superseded" }],
        },
      }).notifications,
    ).toEqual([]);
    expect(
      routeEvent({ event: { ...e, actor: human() }, snapshot: s })
        .notifications,
    ).toEqual([]);
  },
);

test("C1 only a system aggregate for a template without completion verifiers is silent", () => {
  // Unit-level shape test, not the dev@2 end-to-end acceptance contract.
  const template = {
    ...developmentCardTemplate,
    id: "synthetic-completion",
    builtin: false,
    work_items: developmentCardTemplate.work_items.filter(
      (w) => w.key !== "pm_acceptance",
    ),
  };
  const completed = delivery("D-2", {
    kind: "card_completion",
    system_completion: {},
  });
  const e = event("delivery_submitted", { delivery_id: completed.id });
  const s = snapshot({
    cards: [card({ flow_version: 5, template: template.id })],
    card_templates: [template],
    deliveries: [completed],
  });
  expect(routeEvent({ event: e, snapshot: s }).notifications).toEqual([]);
  // Missing real acceptance assignments, legacy requests and malformed aggregates remain visible.
  for (const changed of [
    { ...s, cards: [card({ flow_version: 5 })] },
    { ...s, cards: [card({ flow_version: 4, template: template.id })] },
    { ...s, deliveries: [delivery("D-2", { kind: "card_completion" })] },
  ])
    expect(
      routeEvent({ event: e, snapshot: changed }).notifications,
    ).toMatchObject([{ recipient: { kind: "pm_ops" } }]);
});

test.each(["card_hold_set", "card_hold_released"])(
  "%s is a non-blocking human notice when no actionable work remains",
  (type) => {
    const result = routeEvent({
      event: event(type, { card_id: "C-1" }, { actor: human() }),
      snapshot: snapshot({ work_items: [] }),
    });
    expect(recipients(result)).toEqual(["needs_you"]);
  },
);

test("release wakes only actionable assigned work, even if old delivery notifications were acknowledged", () => {
  const state = snapshot({
    work_items: [
      workItem("W-1", { assignment_id: "A-1", status: "changes_requested" }),
      workItem("W-2", {
        assignment_id: "A-2",
        role_id: "reviewer",
        kind: "verify",
        status: "ready",
        target_work_item_id: "W-1",
      }),
    ],
    deliveries: [delivery("D-1", { requested_verifiers: ["W-2"] })],
  });
  const released = event("card_hold_released");
  expect(recipients(routeEvent({ event: released, snapshot: state }))).toEqual([
    "needs_you",
    "assignment:A-1",
    "assignment:A-2",
  ]);
  const manual = {
    ...state,
    work_items: state.work_items.map((w) => ({ ...w, manual_assign: true })),
  };
  expect(recipients(routeEvent({ event: released, snapshot: manual }))).toEqual(
    ["needs_you", "assignment:A-1", "assignment:A-2"],
  );
  for (const blocked of [
    {
      ...state,
      work_items: state.work_items.map((w) => ({
        ...w,
        status: "cancelled" as const,
      })),
    },
    { ...state, cards: [card({ hold: { reason: "held again" } })] },
    {
      ...state,
      runs: [
        run("R-1", { assignment_id: "A-1", status: "queued" }),
        run("R-2", { assignment_id: "A-2", status: "running" }),
      ],
    },
  ])
    expect(
      recipients(routeEvent({ event: released, snapshot: blocked })),
    ).toEqual(["needs_you"]);
});

test("C-370 dependency events notify PM; ready early work also notifies its actual producer", () => {
  for (const type of [
    "card_dependencies_attention",
    "card_dependencies_backlog_ready",
    "card_dependencies_released",
    // C-851
    "work_wait_cycle_detected",
    "work_dependency_stalled",
    // C-978
    "declared_wait_stalled",
  ])
    expect(
      recipients(
        routeEvent({
          event: event(
            type,
            { notice: "Dependency changed" },
            { actor: { kind: "system", project_id } },
          ),
          snapshot: snapshot(),
        }),
      ),
    ).toEqual(["pm_ops"]);
  const routed = routeEvent({
    event: event(
      "card_dependencies_ready",
      { notice: "Sync main" },
      { actor: { kind: "system", project_id } },
    ),
    snapshot: snapshot(),
  });
  expect(recipients(routed)).toContain("pm_ops");
  expect(recipients(routed)).toContain("assignment:A-1");
  expect(routed.notifications.every((n) => n.summary === "Sync main")).toBe(
    true,
  );
});

test("C-1020 domain dispatch stalls go to PM Ops; host patrol kinds are left to the host", () => {
  const system = { actor: { kind: "system" as const, project_id } };
  const stalled = routeEvent({
    event: event(
      "dispatch_stall_attention",
      {
        kind: "unassigned_producer",
        work_item_id: "W-9",
        notice: "W-9 没有指派",
      },
      system,
    ),
    snapshot: snapshot({
      work_items: [workItem("W-9", { status: "todo" })],
    }),
  });
  expect(recipients(stalled)).toEqual(["pm_ops"]);
  expect(stalled.notifications[0]).toMatchObject({
    kind: "run_attention",
    rule: "C-1020/dispatch stall",
    summary: "W-9 没有指派",
    work_item_id: "W-9",
  });
  expect(
    recipients(
      routeEvent({
        event: event(
          "dispatch_stall_attention",
          { kind: "project_idle", notice: "项目没有 Run" },
          { ...system, card: false },
        ),
        snapshot: snapshot(),
      }),
    ),
  ).toEqual(["pm_ops"]);
  for (const [payload, options] of [
    // Host patrol rows record their own notifications.
    [{ kind: "running_wait", assignment_id: "A-1", notice: "x" }, system],
    // Only the system reports stalls.
    [{ kind: "project_idle", notice: "x" }, {}],
  ] as const)
    expect(
      routeEvent({
        event: event("dispatch_stall_attention", payload, options),
        snapshot: snapshot(),
      }).notifications,
    ).toEqual([]);
  // A cancelled item no longer needs an owner.
  expect(
    routeEvent({
      event: event(
        "dispatch_stall_attention",
        { kind: "unassigned_producer", work_item_id: "W-9", notice: "x" },
        system,
      ),
      snapshot: snapshot({
        work_items: [workItem("W-9", { status: "cancelled" })],
      }),
    }).notifications,
  ).toEqual([]);
});

test("C-1022 manual-item stalls go to PM Ops while an item is still waiting", () => {
  const system = { actor: { kind: "system" as const, project_id } };
  const stalled = (status: "todo" | "cancelled", ids = ["W-9"]) =>
    routeEvent({
      event: event(
        "dispatch_stall_attention",
        {
          kind: "manual_item",
          card_id: "C-1",
          work_item_ids: ids,
          notice: "C-1 下一步是手动项 W-9",
        },
        system,
      ),
      snapshot: snapshot({
        work_items: [
          workItem("W-9", { status }),
          workItem("W-10", { status: "ready" }),
        ],
      }),
    });
  const routed = stalled("todo");
  expect(recipients(routed)).toEqual(["pm_ops"]);
  expect(routed.notifications[0]).toMatchObject({
    kind: "run_attention",
    rule: "C-1022/manual item stall",
    summary: "C-1 下一步是手动项 W-9",
    work_item_id: "W-9",
  });
  // Several items: card-level notice.
  expect(
    stalled("todo", ["W-9", "W-10"]).notifications[0]?.work_item_id,
  ).toBeUndefined();
  // Already handled before routing.
  expect(stalled("cancelled").notifications).toEqual([]);
});

test("C-414 explicit waits avoid empty-run escalation and automatic recovery sends one PM notice", () => {
  expect(
    routeEvent({
      event: event("run_finished", {
        run_id: "R-1",
        outcome: "completed",
        wait_for: { kind: "baseline_updated" },
      }),
      snapshot: snapshot(),
    }).notifications,
  ).toEqual([]);
  const note = event(
    "work_waits_resumed",
    { work_item_ids: ["W-1", "W-2"], body: "已恢复两个工作项" },
    { actor: { kind: "system", project_id } },
  );
  const result = routeEvent({ event: note, snapshot: snapshot() });
  expect(result.notifications).toHaveLength(1);
  expect(result.notifications[0]).toMatchObject({
    recipient: { kind: "pm_ops" },
    kind: "comment",
  });
  expect(
    recipients(
      routeEvent({
        event: event("blocker_reported", {
          resume_when: { kind: "card_merged", target_id: "C-2" },
          auto_resume_disabled: true,
        }),
        snapshot: snapshot(),
      }),
    ),
  ).toEqual(["pm_ops"]);
});

test.each(["baseline_conflict_limit_reached", "work_item_resume_deferred"])(
  "%s is sent only to PM Ops",
  (type) => {
    const note = event(
      type,
      { body: "同一提交自动同步已达上限" },
      { actor: { kind: "system", project_id } },
    );
    const result = routeEvent({ event: note, snapshot: snapshot() });
    expect(result.notifications).toHaveLength(1);
    expect(result.notifications[0]).toMatchObject({
      recipient: { kind: "pm_ops" },
      kind: "escalation",
    });
    expect(
      routeEvent({
        event: { ...note, actor: { kind: "system", project_id: "other" } },
        snapshot: snapshot(),
      }).notifications,
    ).toEqual([]);
  },
);

test("candidate conflict results inform an active author but cannot bypass bounded idle recovery or produce empty-run PM noise", () => {
  const conflict = event(
    "precheck_finished",
    {
      card_id: "C-1",
      work_item_id: "W-1",
      assignment_id: "A-1",
      attempt_id: "conflict-1",
      status: "environment_failed",
      failure_kind: "candidate_conflict",
      head_sha: "a".repeat(40),
    },
    { actor: { kind: "system", project_id } },
  );
  const active = snapshot({
    runs: [run("R-1", { assignment_id: "A-1", status: "running" })],
    events: [conflict],
  });
  expect(
    routeEvent({ event: conflict, snapshot: active }).notifications,
  ).toMatchObject([
    {
      recipient: { kind: "assignment", assignment_id: "A-1" },
      summary: expect.stringContaining("结束当前 Run"),
    },
  ]);
  const idle = {
    ...active,
    runs: [run("R-1", { assignment_id: "A-1", status: "completed" })],
  };
  expect(routeEvent({ event: conflict, snapshot: idle }).notifications).toEqual(
    [],
  );
  expect(
    routeEvent({
      event: event("run_finished", { run_id: "R-1", outcome: "completed" }),
      snapshot: idle,
    }).notifications,
  ).toEqual([]);
});

test("C-783: a precheck superseded by the author's newer HEAD rings no result bell; an ordinary result still does", () => {
  const result = (extra: Record<string, unknown>) =>
    event(
      "precheck_finished",
      {
        card_id: "C-1",
        work_item_id: "W-1",
        assignment_id: "A-1",
        attempt_id: "old",
        status: "interrupted",
        head_sha: "a".repeat(40),
        ...extra,
      },
      { actor: { kind: "system", project_id } },
    );
  const active = snapshot({
    runs: [run("R-1", { assignment_id: "A-1", status: "running" })],
  });
  expect(
    routeEvent({ event: result({ superseded_by: "new" }), snapshot: active })
      .notifications,
  ).toEqual([]);
  expect(
    recipients(routeEvent({ event: result({}), snapshot: active })),
  ).toEqual(["assignment:A-1"]);
});

test("C-925: a package arch hint goes to PM Ops", () => {
  const result = routeEvent({
    event: event(
      "package_arch_unspecified",
      { work_item_id: "W-1", arch: "arm64", machine_id: "steamdeck" },
      { actor: { kind: "system", project_id } },
    ),
    snapshot: snapshot(),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
  expect(result.notifications[0]).toMatchObject({
    kind: "card",
    rule: "C-925/package arch unspecified",
    work_item_id: "W-1",
    summary: "W-1 要装的安卓包只有 arm64，要求没写 arch",
  });
});

test("human-confirmed remote worker release asks PM to choose the next machine without creating an Assignment", () => {
  const e = event(
    "remote_worker_released",
    { assignment_id: "A-1", work_item_id: "W-1" },
    {
      actor: { kind: "system", project_id },
    },
  );
  const result = routeEvent({ event: e, snapshot: snapshot() });
  expect(recipients(result)).toEqual(["pm_ops"]);
  expect(result.notifications[0]?.summary).toContain("已由人确认退出");
  // C-761: a release on reboot evidence names the system, not the human.
  const reboot = routeEvent({
    event: { ...e, payload: { ...e.payload, exit_basis: "reboot" } },
    snapshot: snapshot(),
  });
  expect(recipients(reboot)).toEqual(["pm_ops"]);
  expect(reboot.notifications[0]?.summary).toContain(
    "已由系统按重启证据确认退出",
  );
  expect(
    routeEvent({ event: { ...e, actor: agent("A-1") }, snapshot: snapshot() })
      .notifications,
  ).toEqual([]);
  // C-1015: nothing to recover once the card is closed.
  expect(
    routeEvent({
      event: { ...e, payload: { ...e.payload, card_closed: true } },
      snapshot: snapshot(),
    }).notifications,
  ).toEqual([]);
});

test("an author precheck wait routes only its settlement, not an early or duplicate result bell", () => {
  const system = { actor: { kind: "system" as const, project_id } };
  const target = {
    work_item_id: "W-1",
    assignment_id: "A-1",
    attempt_id: "check",
  };
  const check = event(
    "precheck_finished",
    { ...target, status: "passed" },
    system,
  );
  const waiting = snapshot({
    work_items: [
      workItem("W-1", {
        assignment_id: "A-1",
        status: "blocked",
        reported_blocker: {
          reported_by: "assignment:A-1",
          needs: "role",
          resume_when: { kind: "precheck_finished", target_id: "check" },
        },
      }),
    ],
  });
  expect(recipients(routeEvent({ event: check, snapshot: waiting }))).toEqual(
    [],
  );
  for (const type of [
    "work_item_resume_requested",
    "precheck_wait_escalated",
  ]) {
    const settlement = event(
      type,
      { ...target, evidence: check.id, role_version: 1 },
      system,
    );
    const state = snapshot({ events: [check, settlement] });
    expect(recipients(routeEvent({ event: check, snapshot: state }))).toEqual(
      [],
    );
    expect(
      recipients(routeEvent({ event: settlement, snapshot: state })),
    ).toEqual([
      type === "work_item_resume_requested" ? "assignment:A-1" : "pm_ops",
    ]);
  }
});

test("C-777: a precheck slot wait goes to PM Ops with its occupant", () => {
  const system = { actor: { kind: "system" as const, project_id } };
  const body =
    "W-1 的作者预检查 check 已排队 10 分钟未取得执行名额：cardigan/C-557 的合并检查等待执行名额。请 PM 核查。";
  const wait = event(
    "precheck_slot_waiting",
    { work_item_id: "W-1", assignment_id: "A-1", attempt_id: "check", body },
    system,
  );
  const result = routeEvent({
    event: wait,
    snapshot: snapshot({ events: [wait] }),
  });
  expect(recipients(result)).toEqual(["pm_ops"]);
  expect(JSON.stringify(result)).toContain("C-557");
  // An assignment cannot raise it.
  expect(
    recipients(
      routeEvent({
        event: event("precheck_slot_waiting", { body }),
        snapshot: snapshot({}),
      }),
    ),
  ).toEqual([]);
});

test("C-612: delivered release notes go to the managed PM Office, or warn PM Ops when nobody can send", () => {
  const route = (options: {
    enabled?: boolean;
    office?: boolean;
    template?: string;
    key?: string;
  }) =>
    routeEvent({
      event: event("delivery_submitted", { delivery_id: "D-9" }),
      snapshot: snapshot({
        cards: [card({ template: options.template ?? "release" })],
        work_items: [
          workItem("W-9", {
            role_id: "release_ops",
            template_key: options.key ?? "release_notes",
          }),
        ],
        assignments: [
          assignment("A-3", {
            scope: "standing",
            role_id: "pm",
            standing_mode: "ops",
          }),
          ...(options.office === false
            ? []
            : [
                assignment("A-4", {
                  scope: "standing",
                  role_id: "pm",
                  standing_mode: "office",
                }),
              ]),
        ],
        project_preferences: [
          { id: project_id, pm_owner_messages: options.enabled ?? true },
        ],
        deliveries: [delivery("D-9", { work_item_id: "W-9", kind: "doc" })],
      }),
    });
  const sent = route({});
  expect(recipients(sent)).toEqual(["pm_office"]);
  expect(rules(sent)).toEqual(["C-612/release notes"]);
  expect(sent.notifications[0]?.summary).toContain("send_owner_message");
  for (const blocked of [{ enabled: false }, { office: false }]) {
    const warned = route(blocked);
    expect(recipients(warned)).toEqual(["pm_ops"]);
    expect(warned.notifications[0]?.summary).toContain("未自动发送");
  }
  // Other items or other templates are not release notes.
  expect(route({ key: "publish" }).notifications).toEqual([]);
  expect(route({ template: "dev" }).notifications).toEqual([]);
});
