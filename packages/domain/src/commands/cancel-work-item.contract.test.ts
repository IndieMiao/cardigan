import { expect, test } from "vitest";
import {
  type Assignment,
  type CommandState,
  type Delivery,
  pmMergeBlockers,
  type Run,
  setProjectPreferences,
  systemConfirmMerge,
  systemMergeBlockers,
  updateWorkItem,
  type WorkItem,
} from "../index.js";
import { system, systemMergeFixture } from "./system-merge/test-fixtures.js";
import {
  actor,
  apply,
  assignment,
  human,
  id,
  role,
  run,
  value,
} from "./test-fixtures.js";

const MISSING_PATH_EVIDENCE = "缺少完整的当前交付文件差异证据";
const w = (n: number) => id("work_item", n);
const pmOps = actor(950, "pm");

/**
 * SEN-C-190 shape on an awaiting-merge Flow Lite card: the old optional
 * release producer W-900 (assigned, no delivery) and the old optional smoke
 * verifier W-901 (not passed) were superseded by W-902 (accepted artifact)
 * and W-903 (passed), but still hold the merge.
 */
async function superseded() {
  const { f, product, check } = await systemMergeFixture();
  f.commit({
    ok: true,
    value: {
      data: null,
      changes: [
        ...f.state.cards.map((c) => ({
          collection: "cards" as const,
          entity: { ...c, flow_version: 5 },
        })),
        ...f.state.decisions.map((d) => ({
          collection: "decisions" as const,
          entity: { ...d, decider: "human" as const },
        })),
      ],
      events: [],
      timeline: [],
      token_requests: [],
    },
  });
  f.commit(setProjectPreferences(f.state, human, { auto_merge: "on" }, f.io));
  const merge = f.state.decisions.findLast(
    (d) => d.trigger === "merge_confirmation",
  );
  if (!merge) throw new Error("Missing merge confirmation");
  check();
  const primary = f.state.work_items.find((x) => x.id === product.work_item_id);
  const code = f.state.deliveries.find((v) => v.id === product.id);
  if (primary?.kind !== "produce" || !code) throw new Error("Missing product");
  const base = {
    card_id: f.card.id,
    depends_on: [] as WorkItem["depends_on"],
    completion_criteria: ["passes"],
    required: false,
  };
  const items: WorkItem[] = [
    {
      ...base,
      id: w(900),
      title: "Old signing",
      kind: "produce",
      role_id: "coder",
      status: "todo",
      assignment_id: id("assignment", 900),
    },
    {
      ...base,
      id: w(901),
      title: "Old tablet smoke",
      kind: "verify",
      role_id: "reviewer",
      status: "todo",
      target_work_item_id: primary.id,
      max_review_rounds: 3,
    },
    {
      ...base,
      id: w(902),
      title: "Signing",
      kind: "produce",
      role_id: "coder",
      status: "accepted",
    },
    {
      ...base,
      id: w(903),
      title: "Tablet smoke",
      kind: "verify",
      role_id: "reviewer",
      status: "passed",
      target_work_item_id: primary.id,
      max_review_rounds: 3,
    },
  ];
  const { branch: _branch, ...source } = code;
  const artifact: Delivery = {
    ...source,
    id: id("delivery", 902),
    work_item_id: w(902),
    kind: "other",
    subject: { kind: "artifact_sha256", value: "e".repeat(64) },
    evidence: [],
    requested_verifiers: [],
    status: "accepted",
  };
  const { work_item_id: _unused, ...standingBase } = assignment(950, "pm");
  const standing: Assignment = {
    ...standingBase,
    scope: "standing",
    standing_mode: "ops",
  };
  const owner: Assignment = {
    ...assignment(900),
    work_item_id: w(900),
  };
  const state: CommandState = {
    ...f.state,
    roles: f.state.roles.some((r) => r.role_id === "pm")
      ? f.state.roles
      : [...f.state.roles, role("pm")],
    work_items: [...f.state.work_items, ...items],
    deliveries: [...f.state.deliveries, artifact],
    assignments: [...f.state.assignments, owner, standing],
  };
  return { f, q: merge, state, primary, owner, standing };
}

const cancel = (
  s: CommandState,
  work: number,
  extra: Record<string, unknown> = {},
  who = human,
) =>
  updateWorkItem(
    s,
    who,
    {
      work_item_id: w(work),
      status: "cancelled",
      reason: "已被新项取代",
      ...extra,
    },
    io,
  );
let io: Parameters<typeof updateWorkItem>[3];

test("C-853: superseded items hold both merge gates until cancelled; cancelling releases them and the card merges", async () => {
  const { f, q, state, owner } = await superseded();
  io = f.io;
  expect(systemMergeBlockers(state, q)).toContain(MISSING_PATH_EVIDENCE);
  expect(pmMergeBlockers(state, q)).toContain(`验证项 ${w(901)} 未通过`);

  // Producer without delivery, replaced by W-902; verifier not passed, by W-903.
  const first = value(
    cancel(state, 900, { replaced_by_work_item_id: w(902) }, pmOps),
  );
  const cancelled = first.events.find((e) => e.type === "work_item_cancelled");
  expect(cancelled?.payload).toMatchObject({
    work_item_id: w(900),
    reason: "已被新项取代",
    replaced_by_work_item_id: w(902),
    previous_status: "todo",
    released_assignments: [owner.id],
  });
  expect(
    first.events.find((e) => e.type === "assignment_released")?.payload,
  ).toMatchObject({ assignment_id: owner.id, work_item_cancelled: w(900) });
  expect(first.timeline.at(-1)?.body).toContain(`由 ${w(902)} 取代`);
  let after = apply(state, first);
  expect(after.work_items.find((x) => x.id === w(900))).toMatchObject({
    status: "cancelled",
    required: false,
    replaced_by_work_item_id: w(902),
  });
  expect(after.assignments.find((a) => a.id === owner.id)?.status).toBe(
    "released",
  );
  expect(systemMergeBlockers(after, q)).not.toContain(MISSING_PATH_EVIDENCE);
  expect(pmMergeBlockers(after, q)).toContain(`验证项 ${w(901)} 未通过`);

  after = apply(after, value(cancel(after, 901, {}, human)));
  expect(after.work_items.find((x) => x.id === w(901))?.status).toBe(
    "cancelled",
  );
  expect(pmMergeBlockers(after, q)).toEqual([]);
  expect(systemMergeBlockers(after, q)).toEqual([]);
  expect(
    systemConfirmMerge(after, system, { decision_id: q.id }, f.io).ok,
  ).toBe(true);
});

test("C-853: refusals name the failed condition", async () => {
  const { f, state, primary, owner } = await superseded();
  io = f.io;
  const refusal = (s: CommandState, work: number, extra = {}, who = human) => {
    const r = cancel(s, work, extra, who);
    if (r.ok) throw new Error(`cancel ${work} unexpectedly succeeded`);
    return r.error.message;
  };
  // A current delivery.
  expect(refusal(state, 902)).toContain(`有当前交付 ${id("delivery", 902)}`);
  // An unfinished or queued Run.
  for (const status of ["running", "queued"] as const) {
    const busy: Run = { ...run(900), assignment_id: owner.id, status };
    expect(refusal({ ...state, runs: [...state.runs, busy] }, 900)).toContain(
      `在跑或排队的 Run ${busy.id}`,
    );
  }
  // The template primary producer, and required template items.
  expect(refusal(state, Number(primary.id.slice(2)))).toContain("主产出项");
  const review = state.work_items.find((x) => x.template_key === "code_review");
  if (!review) throw new Error("Missing code review");
  const reopened = {
    ...state,
    work_items: state.work_items.map((x) =>
      x.id === review.id ? { ...x, status: "ready" as const } : x,
    ),
  };
  expect(refusal(reopened, Number(review.id.slice(2)))).toContain(
    "模板固定的必需项",
  );
  // A passed verifier cannot be cancelled to bypass review.
  expect(refusal(state, 903)).toContain("已通过");
  // A producer still reviewed by a live verifier.
  const reviewed: CommandState = {
    ...state,
    work_items: state.work_items.map((x) =>
      x.id === w(901) && x.kind === "verify"
        ? { ...x, target_work_item_id: w(900) }
        : x,
    ),
  };
  expect(refusal(reviewed, 900)).toContain(`仍有验证项 ${w(901)}`);
  // Waiting for a decision.
  const waiting = {
    ...state,
    work_items: state.work_items.map((x) =>
      x.id === w(900) ? { ...x, status: "waiting_decision" as const } : x,
    ),
  };
  expect(refusal(waiting, 900)).toContain("等待拍板");
  // A reason is required; cancelling is never mixed with other edits.
  expect(refusal(state, 900, { reason: " " })).toContain("理由");
  expect(refusal(state, 900, { title: "x" })).toContain("混用");
  const stray = updateWorkItem(
    state,
    human,
    { work_item_id: w(900), title: "x", reason: "r" },
    f.io,
  );
  expect(stray.ok || stray.error.message).toContain("只用于取消工作项");
  // The replacement must be a live same-kind item on the card.
  expect(refusal(state, 900, { replaced_by_work_item_id: w(903) })).toContain(
    "同为产出项或同为验证项",
  );
  expect(refusal(state, 900, { replaced_by_work_item_id: w(900) })).toContain(
    "另一个工作项",
  );
  // Already cancelled.
  const done = apply(
    state,
    value(cancel(state, 900, { replaced_by_work_item_id: w(902) })),
  );
  expect(refusal(done, 900)).toContain("已被替换");
  const plain = apply(state, value(cancel(state, 901)));
  expect(refusal(plain, 901)).toContain("已经取消");
});

test("C-853: required items need PM Ops to make them optional first; the human may cancel them with a reason", async () => {
  const { f, state } = await superseded();
  io = f.io;
  const required = {
    ...state,
    work_items: state.work_items.map((x) =>
      x.id === w(901) ? { ...x, required: true } : x,
    ),
  };
  const refused = cancel(required, 901, {}, pmOps);
  expect(refused.ok || refused.error.message).toContain("先把它改为非必需");
  const optional = apply(
    required,
    value(
      updateWorkItem(
        required,
        pmOps,
        { work_item_id: w(901), required: false },
        f.io,
      ),
    ),
  );
  expect(cancel(optional, 901, {}, pmOps).ok).toBe(true);
  const byHuman = apply(required, value(cancel(required, 901)));
  expect(byHuman.work_items.find((x) => x.id === w(901))).toMatchObject({
    status: "cancelled",
    required: false,
  });
});

test("C-853: only the human or standing PM Ops may cancel", async () => {
  const { f, state, standing } = await superseded();
  io = f.io;
  const office: CommandState = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === standing.id && a.scope === "standing"
        ? { ...a, standing_mode: "office" as const }
        : a,
    ),
  };
  for (const [s, who] of [
    [office, pmOps],
    [state, actor(900, "coder")],
  ] as const) {
    const r = cancel(s, 900, {}, who);
    expect(r.ok || r.error.code).toBe("forbidden_tool");
  }
});

test("C-853: dependents drop the cancelled item or follow its replacement", async () => {
  const { f, state } = await superseded();
  io = f.io;
  const dependent: WorkItem = {
    card_id: f.card.id,
    id: w(904),
    title: "Publish",
    kind: "produce",
    role_id: "coder",
    status: "todo",
    required: false,
    completion_criteria: ["passes"],
    depends_on: [w(900), w(902)],
  };
  const s = { ...state, work_items: [...state.work_items, dependent] };
  const replaced = cancel(s, 900, { replaced_by_work_item_id: w(902) });
  const followed = apply(s, value(replaced));
  expect(followed.work_items.find((x) => x.id === w(904))?.depends_on).toEqual([
    w(902),
  ]);
  expect(
    value(replaced).events.find((e) => e.type === "work_item_cancelled")
      ?.payload,
  ).toMatchObject({ dependents: [w(904)] });
  const dropped = apply(s, value(cancel(s, 900)));
  expect(dropped.work_items.find((x) => x.id === w(904))?.depends_on).toEqual([
    w(902),
  ]);
  const only = {
    ...s,
    work_items: s.work_items.map((x) =>
      x.id === w(904) ? { ...x, depends_on: [w(900)] } : x,
    ),
  };
  expect(
    apply(only, value(cancel(only, 900))).work_items.find(
      (x) => x.id === w(904),
    )?.depends_on,
  ).toEqual([]);
});
