import { beforeEach, expect, test } from "vitest";
import {
  acknowledgeRun,
  assign,
  createWorkItem,
  finishRun,
  prepareDelivery,
  type Run,
  submitDelivery,
  submitReview,
} from "../index.js";
import {
  actor,
  commit,
  dispatch,
  f,
  item,
  queue,
  ref,
  setup,
} from "./launch/test-fixtures.js";
import { apply, human, role, subject, value } from "./test-fixtures.js";

beforeEach(() => {
  setup();
  f.state = { ...f.state, roles: [...f.state.roles, role("release_ops")] };
});

const releaseRef = {
  ...ref,
  worktree_path: "/fixture/release",
  branch: "release",
};
const ack = (r: Run, a = f.coder) =>
  commit(acknowledgeRun(f.state, actor(a), { run_id: r.id }, f.io));
const start = (a = f.coder, runtime_ref = ref) =>
  ack(commit(dispatch(commit(queue(a)), runtime_ref)), a);
const stop = (r: Run, a = f.coder) =>
  commit(
    finishRun(
      f.state,
      actor(a),
      { run_id: r.id, outcome: "completed", summary: "Done" },
      f.io,
    ),
  );
const run = (r: Run) => f.state.runs.find((x) => x.id === r.id);

/** SEN-C-383: a release_ops producer that waits for the unsigned build. */
function releaseAssignment() {
  const release = commit(
    createWorkItem(
      f.state,
      human,
      {
        card_id: item().card_id,
        title: "Sign and publish",
        kind: "produce",
        role_id: "release_ops",
        required: true,
        completion_criteria: ["Signed"],
        depends_on: [item().id],
      },
      f.io,
    ),
  );
  return commit(
    assign(
      f.state,
      human,
      { work_item_id: release.id, role_id: "release_ops" },
      f.io,
    ),
  );
}

async function deliverDependency() {
  const producing = start();
  const p = {
    work_item_id: item().id,
    kind: "code" as const,
    summary: "Unsigned build",
    subject,
    requested_verifiers: [item(f.reviewer).id],
  };
  const receipt = value(
    await prepareDelivery(f.state, actor(), p, {
      verify: async () => ({ ok: true, value: [] }),
    }),
  );
  const delivery = commit(submitDelivery(f.state, actor(), p, receipt, f.io));
  stop(producing);
  return delivery;
}

function startReviewer() {
  return start(f.reviewer, {
    ...ref,
    worktree_path: "/fixture/review",
    branch: "review",
  });
}

const accept = (delivery_id: string) =>
  value(
    submitReview(
      f.state,
      actor(f.reviewer),
      {
        delivery_id: delivery_id as never,
        target_sha: subject.value,
        kind: "code",
        issues: [],
      },
      f.io,
    ),
  );

test("C-877: a release_ops Run started before its dependency is accepted turns the item in progress when the dependency is accepted", async () => {
  const a = releaseAssignment();
  const delivery = await deliverDependency();
  const r = start(a, releaseRef);
  // Started while the unsigned build is still under review: a discussion.
  expect(run(r)?.status).toBe("running");
  expect(item(a).status).toBe("todo");
  const reviewing = startReviewer();
  const accepted = accept(delivery.id);
  // Same transaction as the acceptance, along the normal workflow.
  expect(
    accepted.changes.find(
      (c) => c.collection === "work_items" && c.entity.id === item(a).id,
    )?.entity,
  ).toMatchObject({ status: "in_progress" });
  const activated = accepted.events.find(
    (e) => e.type === "work_item_dependencies_met",
  );
  expect(activated).toMatchObject({
    card_id: item(a).card_id,
    actor: { kind: "system" },
    payload: {
      work_item_id: item(a).id,
      assignment_id: a.id,
      run_id: r.id,
      completed_dependencies: [item().id],
      previous_status: "todo",
      status: "in_progress",
    },
  });
  expect(
    accepted.timeline.find((t) => t.event_seq === activated?.seq),
  ).toMatchObject({ type: "system", author: "system", run_id: r.id });
  f.state = apply(f.state, accepted);
  stop(reviewing, f.reviewer);
  expect(item().status).toBe("accepted");
  // The preconditions `request_mobile_signature` checks in the domain: the
  // producer is in progress on an in-progress card with exactly this Run live.
  expect(item(a)).toMatchObject({
    status: "in_progress",
    assignment_id: a.id,
  });
  expect(f.state.cards.find((c) => c.id === item(a).card_id)?.status).toBe(
    "in_progress",
  );
  expect(
    f.state.runs.filter(
      (x) => x.assignment_id === a.id && x.status === "running",
    ),
  ).toEqual([expect.objectContaining({ id: r.id })]);
  // The Run's own later calls see ordinary in-progress work.
  expect(
    value(acknowledgeRun(f.state, actor(a), { run_id: r.id }, f.io)),
  ).toMatchObject({ changes: [] });
});

test("C-877: without a live Run, or with a finishing Run, the dependency leaves the item todo for a new Run", async () => {
  const a = releaseAssignment();
  const delivery = await deliverDependency();
  stop(start(a, releaseRef), a);
  const reviewing = startReviewer();
  const accepted = accept(delivery.id);
  expect(
    accepted.events.some((e) => e.type === "work_item_dependencies_met"),
  ).toBe(false);
  f.state = apply(f.state, accepted);
  stop(reviewing, f.reviewer);
  expect(item(a).status).toBe("todo");
  // The next Run activates the item when it starts (C-735 path).
  start(a, releaseRef);
  expect(item(a).status).toBe("in_progress");
});

test("C-877: a Run with a pending finish or a stop in progress is not activated", async () => {
  for (const patch of [
    {
      pending_finish: {
        outcome: "completed" as const,
        summary: "Done",
        runtime_ref: releaseRef,
        token_id: "t",
      },
    },
    {
      inactivity_stop: {
        reason: "fixture",
      },
    },
  ]) {
    setup();
    f.state = { ...f.state, roles: [...f.state.roles, role("release_ops")] };
    const a = releaseAssignment();
    const delivery = await deliverDependency();
    const r = start(a, releaseRef);
    const reviewing = startReviewer();
    f.state = {
      ...f.state,
      runs: f.state.runs.map((x) =>
        x.id === r.id ? ({ ...x, ...patch } as Run) : x,
      ),
    };
    const accepted = accept(delivery.id);
    expect(
      accepted.events.some((e) => e.type === "work_item_dependencies_met"),
    ).toBe(false);
    f.state = apply(f.state, accepted);
    expect(item(a).status).toBe("todo");
    stop(reviewing, f.reviewer);
  }
});

test("C-877: an item with another unfinished dependency stays todo", async () => {
  const a = releaseAssignment();
  const other = commit(
    createWorkItem(
      f.state,
      human,
      {
        card_id: item().card_id,
        title: "Release notes",
        kind: "produce",
        role_id: "coder",
        required: false,
        completion_criteria: ["Written"],
      },
      f.io,
    ),
  );
  f.state = {
    ...f.state,
    work_items: f.state.work_items.map((w) =>
      w.id === item(a).id ? { ...w, depends_on: [item().id, other.id] } : w,
    ),
  };
  const delivery = await deliverDependency();
  const r = start(a, releaseRef);
  const reviewing = startReviewer();
  const accepted = accept(delivery.id);
  expect(
    accepted.events.some((e) => e.type === "work_item_dependencies_met"),
  ).toBe(false);
  f.state = apply(f.state, accepted);
  stop(reviewing, f.reviewer);
  expect(item(a).status).toBe("todo");
  expect(run(r)?.status).toBe("running");
});
