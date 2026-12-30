import { describe, expect, test } from "vitest";
import type { Attachment } from "../entities.js";
import type { AttachmentId, DecisionId } from "../ids.js";
import type {
  AttachmentStore,
  DeliveryVerifier,
  ExperimentCapture,
} from "../ports.js";
import { effectiveStartPoint } from "../start-point.js";
import {
  builtinCardTemplates,
  builtinCardTemplatesForFlow,
  builtinCardTemplateVersions,
  cardTemplate,
  EXPERIMENT_TEMPLATE_ID,
  experimentCardTemplate,
  experimentCardTemplateV2,
} from "../templates.js";
import { recordDecision } from "./coordination.js";
import type { CommandState } from "./core.js";
import { prepareDelivery, submitDelivery, submitReview } from "./delivery.js";
import {
  EXPERIMENT_CHANGE_LIST_LIMIT,
  EXPERIMENT_REVIEW_OPTIONS,
  experimentChangeSummary,
  experimentEvidence,
  experimentRef,
  experimentVersions,
} from "./experiment.js";
import { mergePlan } from "./merge.js";
import { createCard } from "./pm.js";
import { systemCompleteCard } from "./system-completion.js";
import { futurePreferences, system } from "./system-merge/test-fixtures.js";
import {
  actor,
  apply,
  assignment,
  fixture,
  human,
  id,
  ports,
  run,
  value,
} from "./test-fixtures.js";

const start = "1".repeat(40),
  head = "2".repeat(40),
  patchSha = "3".repeat(64);

test("experiment is a flow-5 builtin that never merges and is accepted by PM on the report; C-1088: v2 adds the owner's review per version", () => {
  expect(experimentCardTemplate).toMatchObject({
    id: EXPERIMENT_TEMPLATE_ID,
    title: "实验",
    requires_repo: true,
    merge: "none",
    primary_work_item_key: "experiment",
    completion: { mode: "review", reviewer: "system" },
  });
  expect(
    experimentCardTemplate.work_items.map((w) => [
      w.key,
      w.kind,
      w.role_id,
      w.required,
      "target_work_item_key" in w ? w.target_work_item_key : undefined,
    ]),
  ).toEqual([
    ["experiment", "produce", "coder", true, undefined],
    ["pm_acceptance", "verify", "pm", true, "experiment"],
  ]);
  // C-1088: new cards take v2 (same work items, the owner reviews each
  // version); cards pinned to v1 keep resolving v1.
  expect(experimentCardTemplateV2).toMatchObject({
    id: EXPERIMENT_TEMPLATE_ID,
    version: 2,
    merge: "none",
    completion: { mode: "review", reviewer: "human" },
    work_items: experimentCardTemplate.work_items,
  });
  expect(builtinCardTemplatesForFlow(5)).toContain(experimentCardTemplateV2);
  expect(builtinCardTemplatesForFlow(5)).not.toContain(experimentCardTemplate);
  expect(builtinCardTemplatesForFlow(4)).not.toContain(experimentCardTemplate);
  expect(builtinCardTemplates).not.toContain(experimentCardTemplate);
  expect(builtinCardTemplateVersions).toContain(experimentCardTemplate);
  expect(builtinCardTemplateVersions).toContain(experimentCardTemplateV2);
  expect(
    cardTemplate({ template: EXPERIMENT_TEMPLATE_ID, template_version: 1 }),
  ).toBe(experimentCardTemplate);
  expect(
    cardTemplate({ template: EXPERIMENT_TEMPLATE_ID, template_version: 2 }),
  ).toBe(experimentCardTemplateV2);
});

test("an experiment producer starts at its baseline branch unless a start point is set", () => {
  const produce = { kind: "produce" as const };
  const experiment = {
    merge_policy: "none" as const,
    template: EXPERIMENT_TEMPLATE_ID,
    base_branch: "main",
  };
  expect(effectiveStartPoint(experiment, produce)).toBe("main");
  expect(
    effectiveStartPoint({ ...experiment, base_branch: "release/1.2" }, produce),
  ).toBe("release/1.2");
  expect(
    effectiveStartPoint({ ...experiment, start_point: start }, produce),
  ).toBe(start);
  expect(
    effectiveStartPoint(
      { ...experiment, start_point: start },
      { ...produce, start_point: "spike" },
    ),
  ).toBe("spike");
  // Verifiers, other no-merge cards and merge cards keep C-728 behaviour.
  expect(effectiveStartPoint(experiment, { kind: "verify" })).toBeUndefined();
  expect(
    effectiveStartPoint({ ...experiment, template: "artifact" }, produce),
  ).toBeUndefined();
  expect(
    effectiveStartPoint({ ...experiment, merge_policy: "confirm" }, produce),
  ).toBeUndefined();
});

const memoryStore = () => {
  const blobs = new Map<string, Uint8Array>();
  const store: AttachmentStore = {
    put: async (sha256, content) => {
      blobs.set(sha256, content);
      return { storage_path: `attachments/${sha256}` };
    },
    get: async (sha256) => blobs.get(sha256),
  };
  return { store, blobs };
};

function capturing(
  capture: ExperimentCapture | undefined | Error,
): DeliveryVerifier & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    verify: async () => ({ ok: true, value: [] }),
    captureExperiment: async (input) => {
      calls.push(input);
      if (capture instanceof Error)
        return {
          ok: false,
          error: { code: "validation_failed", message: capture.message },
        };
      return { ok: true, value: capture };
    },
  };
}

/** An experiment card; `version: 1` is a card pinned before C-1088. */
async function experimentCard(version: 1 | 2 = 1) {
  const io = ports();
  const future = futurePreferences(fixture());
  let state: CommandState = {
    ...fixture(),
    cards: [],
    work_items: [],
    assignments: [],
    runs: [],
    events: future.events.map((event) =>
      event.type === "project_preferences_updated" &&
      (event.payload as { preference: string }).preference === "flow_version"
        ? {
            ...event,
            payload: { preference: "flow_version", old_value: 2, new_value: 5 },
          }
        : event,
    ),
    card_templates: [...builtinCardTemplatesForFlow(5)],
    project_preferences: (future.project_preferences ?? []).map((p) => ({
      ...p,
      flow_version: 5,
    })),
  };
  const created = value(
    createCard(
      state,
      human,
      {
        title: "Try the new parser",
        goal: "Find out whether the parser is fast enough",
        repo: "example/repo",
        base_branch: "main",
        acceptance_criteria: ["Report the measured speed"],
        source: { kind: "quote", text: "Try it" },
        template_id: EXPERIMENT_TEMPLATE_ID,
      },
      io,
    ),
  );
  state = apply(state, created);
  expect(state.cards[0]?.template_version).toBe(2);
  // v1 and v2 have the same work items; a v1 card differs only in its pin.
  if (version === 1)
    state = {
      ...state,
      cards: state.cards.map((c) => ({ ...c, template_version: 1 })),
    };
  const card = state.cards[0];
  const producer = state.work_items.find((w) => w.kind === "produce");
  const acceptance = state.work_items.find((w) => w.kind === "verify");
  if (!card || !producer || !acceptance) throw new Error("Missing card");
  state = {
    ...state,
    cards: [{ ...card, status: "in_progress" }],
    work_items: state.work_items.map((w, i) => ({
      ...w,
      assignment_id: assignment(i + 1).id,
      status: w.kind === "produce" ? "in_progress" : "ready",
    })),
    assignments: state.work_items.map((w, i) => ({
      ...assignment(i + 1, w.role_id),
      work_item_id: w.id,
      ...(w.kind === "produce"
        ? {
            worktree_path: "/work/A-1",
            base_sha: start,
          }
        : {}),
    })),
    runs: state.work_items.map((_w, i) => run(i + 1)),
  };
  const params = {
    work_item_id: producer.id,
    kind: "doc" as const,
    summary: "实验报告：新解析器快 3 倍",
    subject: { kind: "doc_version" as const, value: "report-1" },
    requested_verifiers: [acceptance.id],
  };
  return {
    io,
    card,
    producer,
    acceptance,
    params,
    get state() {
      return state;
    },
    set state(next: CommandState) {
      state = next;
    },
  };
}

const withCommits: ExperimentCapture = {
  start_sha: start,
  head_sha: head,
  commits: 2,
  ref: "",
  patch: { sha256: patchSha, content: new TextEncoder().encode("diff --git") },
};

test("a report pins the experiment commit and binds the patch to the delivery; acceptance completes the card without a merge", async () => {
  const f = await experimentCard();
  expect(f.card).toMatchObject({
    template: EXPERIMENT_TEMPLATE_ID,
    merge_policy: "none",
    base_branch: "main",
    flow_version: 5,
  });
  const ref = experimentRef(f.card.id, f.producer.id);
  expect(ref).toBe(`refs/cardigan/experiments/${f.card.id}/${f.producer.id}`);
  const verifier = capturing({ ...withCommits, ref });
  const { store, blobs } = memoryStore();
  const proof = value(
    await prepareDelivery(f.state, actor(1), f.params, verifier, store),
  );
  expect(verifier.calls).toEqual([
    expect.objectContaining({
      card_id: f.card.id,
      work_item_id: f.producer.id,
    }),
  ]);
  expect(blobs.has(patchSha)).toBe(true);
  const delivered = value(
    submitDelivery(f.state, actor(1), f.params, proof, f.io),
  );
  f.state = apply(f.state, delivered);
  const delivery = delivered.data;
  expect(experimentEvidence(delivery)).toEqual({
    start_sha: start,
    head_sha: head,
    commits: 2,
    ref,
  });
  const patch = f.state.attachments.find((a) => a.sha256 === patchSha);
  expect(patch).toMatchObject({
    card_id: f.card.id,
    uploaded_by: "system",
    kind: "evidence",
    mime: "text/x-diff",
    attach_to: { kind: "delivery", id: delivery.id },
  });
  expect(delivery.attachments).toEqual([patch?.id]);
  const pinned = f.state.timeline.find((t) => t.body.includes(head));
  expect(pinned?.body).toContain("本卡不合并");
  expect(pinned?.attachment_ids).toEqual([patch?.id]);

  // PM acceptance on the report; the system completes the card directly.
  expect(
    value(systemCompleteCard(f.state, system, { card_id: f.card.id }, f.io))
      .data,
  ).toBeNull();
  f.state = apply(
    f.state,
    value(
      submitReview(
        f.state,
        actor(2, "pm"),
        {
          delivery_id: delivery.id,
          target_sha: delivery.subject.value,
          kind: "product",
          issues: [],
        },
        f.io,
      ),
    ),
  );
  const completion = value(
    systemCompleteCard(f.state, system, { card_id: f.card.id }, f.io),
  );
  f.state = apply(f.state, completion);
  expect(completion.data?.status).toBe("accepted");
  expect(completion.data?.attachments).toEqual([patch?.id]);
  expect(f.state.cards[0]).toMatchObject({
    status: "done",
    resolution: "done",
  });
  expect(mergePlan(f.state, f.card.id).ok).toBe(false);
  expect(
    f.state.decisions.some((q) => q.trigger === "merge_confirmation"),
  ).toBe(false);
  expect(
    f.state.events.some((e) =>
      [
        "merge_check_queued",
        "card_merged",
        "merge_confirmation_requested",
      ].includes(e.type),
    ),
  ).toBe(false);
});

test("a report without new commits needs no patch and still passes", async () => {
  const f = await experimentCard();
  const { store, blobs } = memoryStore();
  const proof = value(
    await prepareDelivery(
      f.state,
      actor(1),
      f.params,
      capturing({ start_sha: start, head_sha: start, commits: 0 }),
      store,
    ),
  );
  const delivered = value(
    submitDelivery(f.state, actor(1), f.params, proof, f.io),
  );
  f.state = apply(f.state, delivered);
  expect(blobs.size).toBe(0);
  expect(f.state.attachments).toEqual([]);
  expect(experimentEvidence(delivered.data)).toMatchObject({
    head_sha: start,
    commits: 0,
    ref: null,
  });
  expect(f.state.timeline.some((t) => t.body.includes("没有新提交"))).toBe(
    true,
  );
  // A producer without a worktree delivers its report without a capture.
  const bare = value(
    await prepareDelivery(f.state, actor(1), f.params, capturing(undefined)),
  );
  expect(bare.experiment).toBeUndefined();
});

test("an experiment report fails closed when the commit cannot be pinned", async () => {
  const f = await experimentCard();
  const { store } = memoryStore();
  const reject = async (verifier: DeliveryVerifier, s = store) =>
    prepareDelivery(f.state, actor(1), f.params, verifier, s);
  const ref = experimentRef(f.card.id, f.producer.id);
  expect(
    (await reject({ verify: async () => ({ ok: true, value: [] }) })).ok,
  ).toBe(false);
  const failure = await reject(capturing(new Error("不在起点之后")));
  expect(failure.ok ? undefined : failure.error.message).toBe("不在起点之后");
  // The host may not report another start, ref or a commit count that lies.
  for (const bad of [
    { ...withCommits, ref, start_sha: "4".repeat(40) },
    { ...withCommits, ref: "refs/cardigan/experiments/C-9/W-9" },
    { ...withCommits, ref, commits: 0 },
    { start_sha: start, head_sha: start, commits: 0, ref },
  ])
    expect((await reject(capturing(bad))).ok).toBe(false);
  // The patch needs somewhere to live.
  expect(
    (
      await prepareDelivery(
        f.state,
        actor(1),
        f.params,
        capturing({ ...withCommits, ref }),
      )
    ).ok,
  ).toBe(false);
  // A Git delivery stays refused on a card that never merges.
  expect(
    (
      await prepareDelivery(
        f.state,
        actor(1),
        { ...f.params, subject: { kind: "git_head", value: head } },
        capturing({ ...withCommits, ref }),
        store,
      )
    ).ok,
  ).toBe(false);
});

describe("C-1088 one experiment card iterates v1→v2→v3", () => {
  const heads = ["5", "6", "7"].map((c) => c.repeat(40));
  const file = (
    n: number,
    card_id: string,
    delivery_id: string,
    mime: string,
    name: string,
  ) =>
    ({
      id: `attachment-${900 + n}` as AttachmentId,
      sha256: String(900 + n).padStart(64, "0"),
      mime,
      size: 10,
      card_id,
      original_filename: name,
      uploaded_by: "assignment:A-1",
      storage_path: `blobs/${900 + n}`,
      attach_to: { kind: "delivery", id: delivery_id },
      kind: "artifact",
    }) as unknown as Attachment;

  /** Deliver version `n` (1-based) with its install package and screenshot. */
  async function deliver(
    f: Awaited<ReturnType<typeof experimentCard>>,
    n: number,
    /** C-1111: what the host reports instead, e.g. the changed files. */
    capture?: {
      [K in keyof ExperimentCapture]?: ExperimentCapture[K] | undefined;
    },
  ) {
    const ref = experimentRef(f.card.id, f.producer.id);
    const verifier = capturing({
      start_sha: start,
      head_sha: heads[n - 1] as string,
      commits: n,
      ref,
      patch: {
        sha256: String(n).repeat(64),
        content: new TextEncoder().encode(`diff v${n}`),
      },
      ...capture,
    } as ExperimentCapture);
    const { store } = memoryStore();
    const params = {
      ...f.params,
      summary: `实验报告第 ${n} 版`,
      subject: { kind: "doc_version" as const, value: `report-${n}` },
    };
    const proof = value(
      await prepareDelivery(f.state, actor(1), params, verifier, store),
    );
    const delivered = value(
      submitDelivery(f.state, actor(1), params, proof, f.io),
    );
    f.state = apply(f.state, delivered);
    const delivery = delivered.data;
    // The producer uploads this version's install package and screenshot.
    f.state = {
      ...f.state,
      attachments: [
        ...f.state.attachments,
        file(
          n * 2,
          f.card.id,
          delivery.id,
          "application/vnd.android.package-archive",
          `app-v${n}.apk`,
        ),
        file(
          n * 2 + 1,
          f.card.id,
          delivery.id,
          "image/png",
          `screen-v${n}.png`,
        ),
      ],
    };
    return { delivery, verifier };
  }

  /** PM accepts the report; the system sums it up for the owner. */
  function accept(
    f: Awaited<ReturnType<typeof experimentCard>>,
    id: string,
    /** C-1111: PM's recommendation for the owner's review. */
    experiment_recommendation?: { option: string; reason: string },
  ) {
    const delivery = f.state.deliveries.find((v) => v.id === id);
    if (!delivery) throw new Error("Missing delivery");
    // One review per Run: each version is reviewed in a new PM Run.
    const pmRun = run(10 + f.state.runs.length, 2);
    f.state = {
      ...f.state,
      runs: [
        ...f.state.runs.map((r) =>
          r.assignment_id === pmRun.assignment_id
            ? { ...r, status: "completed" as const }
            : r,
        ),
        pmRun,
      ],
    };
    f.state = apply(
      f.state,
      value(
        submitReview(
          f.state,
          actor(2, "pm"),
          {
            delivery_id: delivery.id,
            target_sha: delivery.subject.value,
            kind: "product",
            issues: [],
            ...(experiment_recommendation ? { experiment_recommendation } : {}),
          },
          f.io,
        ),
      ),
    );
    const before = f.state.events.length;
    const completion = value(
      systemCompleteCard(f.state, system, { card_id: f.card.id }, f.io),
    );
    f.state = apply(f.state, completion);
    return {
      completion: completion.data,
      asked: f.state.events
        .slice(before)
        .filter((e) => e.type === "decision_requested"),
    };
  }

  function answer(
    f: Awaited<ReturnType<typeof experimentCard>>,
    option: string,
    words: string,
  ) {
    const open = f.state.decisions.filter(
      (q) => q.trigger === "completion_review" && q.status === "open",
    );
    expect(open).toHaveLength(1);
    f.state = apply(
      f.state,
      value(
        recordDecision(
          f.state,
          human,
          {
            decision_id: open[0]?.id as DecisionId,
            option,
            rationale: words,
            raw_quote: words,
          },
          f.io,
        ),
      ),
    );
    return open[0];
  }

  test("each version continues the last commit, carries its install package, and the owner gets exactly one review with its files per version", async () => {
    const f = await experimentCard(2);
    const words = ["按钮再大一点", "颜色改深一些", "可以，从主线重做"];
    const reviews = [];
    for (const n of [1, 2, 3]) {
      const { delivery, verifier } = await deliver(f, n);
      // v2 and v3 must continue the previous version's commit.
      expect(verifier.calls).toEqual([
        expect.objectContaining(
          n === 1 ? {} : { previous_head_sha: heads[n - 2], origin_sha: start },
        ),
      ]);
      if (n === 1) {
        expect(verifier.calls[0]).not.toHaveProperty("previous_head_sha");
        expect(verifier.calls[0]).not.toHaveProperty("origin_sha");
      }
      expect(experimentEvidence(delivery)).toEqual({
        start_sha: start,
        head_sha: heads[n - 1],
        commits: n,
        ref: experimentRef(f.card.id, f.producer.id),
        ...(n > 1 ? { previous_head_sha: heads[n - 2] } : {}),
      });
      const { completion, asked } = accept(f, delivery.id);
      // The owner reviews; nothing completes before they answer.
      expect(completion?.status).toBe("submitted");
      expect(f.state.cards[0]?.status).toBe("review");
      expect(asked).toHaveLength(1);
      const review = f.state.decisions.find(
        (q) =>
          q.id ===
          (asked[0]?.payload as { decision_id?: string } | undefined)
            ?.decision_id,
      );
      const patch = f.state.attachments.find(
        (a) => a.sha256 === String(n).repeat(64),
      );
      expect(review).toMatchObject({
        decider: "human",
        target: { delivery_id: completion?.id },
        question: `验收 ${f.card.id} 的实验第 ${n} 版（完成申请 ${completion?.id}）`,
        recommended: "adopt_redo",
        // This version's patch, install package and screenshot; no older files.
        attachment_ids: [
          patch?.id,
          `attachment-${900 + n * 2}`,
          `attachment-${900 + n * 2 + 1}`,
        ],
      });
      expect(review?.options.map((o) => o.key)).toEqual([
        "adopt_redo",
        "adopt_promote",
        "reject",
        "abandon",
      ]);
      reviews.push(
        answer(f, n < 3 ? "reject" : "adopt_redo", words[n - 1] as string),
      );
      if (n < 3) {
        // Another version: back to the producer with the owner's words.
        expect(f.state.cards[0]?.status).toBe("in_progress");
        expect(
          f.state.work_items.find((w) => w.id === f.producer.id)?.status,
        ).toBe("changes_requested");
        expect(
          f.state.events.findLast((e) => e.type === "completion_reviewed")
            ?.payload,
        ).toMatchObject({ verdict: "reject", rework_note: words[n - 1] });
      }
    }
    expect(new Set(reviews.map((q) => q?.id)).size).toBe(3);
    expect(f.state.cards[0]).toMatchObject({
      status: "done",
      resolution: "done",
    });
    const concluded = f.state.events.filter(
      (e) => e.type === "experiment_concluded",
    );
    expect(concluded.map((e) => e.payload)).toEqual([
      expect.objectContaining({ option: "adopt_redo", version: 3 }),
    ]);
    expect(
      f.state.timeline.find((t) => t.body.startsWith("实验结论"))?.body,
    ).toContain("采纳：从主线重做");
    // Nothing merges, ever.
    expect(
      f.state.events.some((e) =>
        ["merge_check_queued", "card_merged"].includes(e.type),
      ),
    ).toBe(false);

    // The detail's version list: v1…v3, each with its files and the owner's words.
    const view = experimentVersions(f.state, f.card);
    expect(
      view.versions.map((v) => [
        v.version,
        v.head_sha,
        v.previous_head_sha,
        v.attachment_ids.length,
        v.review?.verdict,
        v.owner?.option,
        v.owner?.words,
      ]),
    ).toEqual([
      [1, heads[0], undefined, 3, "pass", "reject", words[0]],
      [2, heads[1], heads[0], 3, "pass", "reject", words[1]],
      [3, heads[2], heads[1], 3, "pass", "adopt_redo", words[2]],
    ]);
    expect(view.versions[0]?.owner?.choice).toBe("再改一版");
    expect(view.conclusion).toMatchObject({
      option: "adopt_redo",
      choice: "采纳：从主线重做",
    });
    // Old versions' files are kept.
    for (const n of [1, 2, 3])
      expect(
        f.state.attachments.some(
          (a) => a.original_filename === `app-v${n}.apk`,
        ),
      ).toBe(true);
  });

  test("a version that does not continue the previous commit is refused by the host check; abandoning ends the card as not done", async () => {
    const f = await experimentCard(2);
    const { delivery } = await deliver(f, 1);
    accept(f, delivery.id);
    answer(f, "reject", "再试一次");
    // The host refuses a head that is not on top of v1 (git-service).
    const refused = await prepareDelivery(
      f.state,
      actor(1),
      f.params,
      capturing(new Error("不在上一版的提交之后")),
      memoryStore().store,
    );
    expect(refused.ok).toBe(false);
    const second = await deliver(f, 2);
    accept(f, second.delivery.id);
    answer(f, "abandon", "不做了");
    expect(f.state.cards[0]).toMatchObject({
      status: "done",
      resolution: "wontdo",
    });
    expect(experimentVersions(f.state, f.card).conclusion).toMatchObject({
      option: "abandon",
      choice: "不采纳，结束实验",
    });
  });

  test("promoting the third version opens a development card that starts at that version's commit (C-1087)", async () => {
    const f = await experimentCard(2);
    for (const n of [1, 2, 3]) {
      const { delivery } = await deliver(f, n);
      accept(f, delivery.id);
      answer(f, n < 3 ? "reject" : "adopt_promote", `第 ${n} 版意见`);
    }
    expect(f.state.cards[0]).toMatchObject({ status: "done" });
    expect(experimentVersions(f.state, f.card).conclusion).toMatchObject({
      option: "adopt_promote",
      choice: "采纳：直接转正",
    });
    const promoted = value(
      createCard(
        f.state,
        human,
        {
          template_id: "dev",
          title: "转正实验：新解析器",
          goal: "把第 3 版合进主线",
          repo: "example/repo",
          base_branch: "main",
          acceptance_criteria: ["解析器合进主线"],
          source: { kind: "quote", text: "直接转正" },
          adopt_experiment: { card_id: f.card.id, mode: "promote" },
        },
        f.io,
      ),
    );
    const card = apply(f.state, promoted).cards.find(
      (c) => c.id === promoted.data.id,
    );
    expect(card?.promoted_from).toMatchObject({
      card_id: f.card.id,
      work_item_id: f.producer.id,
      head_sha: heads[2],
      start_sha: start,
    });
  });

  test("a new producer continuing from v1 still counts and patches from the experiment's first start", async () => {
    const f = await experimentCard(2);
    const { delivery } = await deliver(f, 1);
    accept(f, delivery.id);
    answer(f, "reject", "再改一版");
    // The next producer's worktree starts at v1's commit.
    f.state = {
      ...f.state,
      assignments: f.state.assignments.map((x) =>
        x.id === id("assignment", 1)
          ? { ...x, base_sha: heads[0] as string }
          : x,
      ),
    };
    const { delivery: second } = await deliver(f, 2);
    expect(experimentEvidence(second)).toMatchObject({
      start_sha: start,
      head_sha: heads[1],
      commits: 2,
      previous_head_sha: heads[0],
    });
    // A host reporting the producer's own start (only the increment) is refused.
    const increment = await prepareDelivery(
      f.state,
      actor(1),
      f.params,
      capturing({
        start_sha: heads[1] as string,
        head_sha: heads[2] as string,
        commits: 1,
        ref: experimentRef(f.card.id, f.producer.id),
      }),
      memoryStore().store,
    );
    expect(increment.ok ? "" : increment.error.message).toBe(
      "实验起点与工作区登记的起点不一致",
    );
  });

  test("a card pinned to v1 still completes on PM acceptance alone, without an owner review", async () => {
    const f = await experimentCard(1);
    const { delivery } = await deliver(f, 1);
    const { completion, asked } = accept(f, delivery.id);
    expect(asked).toHaveLength(0);
    expect(completion?.status).toBe("accepted");
    expect(f.state.cards[0]).toMatchObject({
      status: "done",
      resolution: "done",
    });
    expect(
      f.state.decisions.some((q) => q.trigger === "completion_review"),
    ).toBe(false);
  });

  /** C-1111: the open owner review of the experiment. */
  const openReview = (f: Awaited<ReturnType<typeof experimentCard>>) =>
    f.state.decisions.find(
      (q) => q.trigger === "completion_review" && q.status === "open",
    );

  test("C-1111: a version without code changes recommends not adopting, with an empty change summary", async () => {
    const f = await experimentCard(2);
    const { delivery } = await deliver(f, 1, {
      head_sha: start,
      commits: 0,
      ref: undefined,
      patch: undefined,
      changes: { file_count: 0, files: [] },
    });
    accept(f, delivery.id);
    expect(openReview(f)).toMatchObject({
      recommended: "abandon",
      experiment_review: {
        delivery_id: delivery.id,
        changes: { code_changed: false, file_count: 0, files: [], assets: [] },
        recommendation: { option: "abandon", source: "system" },
      },
    });
    // A producer without a worktree pinned nothing: nothing to adopt either.
    const bare = await experimentCard(2);
    const proof = value(
      await prepareDelivery(
        bare.state,
        actor(1),
        bare.params,
        capturing(undefined),
      ),
    );
    const report = value(
      submitDelivery(bare.state, actor(1), bare.params, proof, bare.io),
    );
    bare.state = apply(bare.state, report);
    accept(bare, report.data.id);
    expect(openReview(bare)?.recommended).toBe("abandon");
  });

  test("C-1111: a version with code changes lists its files, sets its assets apart and recommends redoing from mainline", async () => {
    const f = await experimentCard(2);
    const { delivery } = await deliver(f, 1, {
      changes: {
        file_count: 5,
        files: [
          { path: "assets/jungle_dark_bgm.res", status: "A", binary: true },
          { path: "art/title.PNG", status: "M", binary: false },
          { path: "sfx/old.wav", status: "D", binary: true },
          { path: "src/level.gd", status: "M", binary: false },
          { path: "README.md", status: "T", binary: false },
        ],
      },
    });
    expect(experimentChangeSummary(delivery)).toEqual({
      code_changed: true,
      file_count: 5,
      files: [
        { path: "assets/jungle_dark_bgm.res", status: "added", asset: true },
        { path: "art/title.PNG", status: "modified", asset: true },
        { path: "sfx/old.wav", status: "deleted", asset: true },
        { path: "src/level.gd", status: "modified" },
        { path: "README.md", status: "type_changed" },
      ],
      // Deleted files are no asset to reuse.
      assets: [
        { path: "assets/jungle_dark_bgm.res", status: "added", asset: true },
        { path: "art/title.PNG", status: "modified", asset: true },
      ],
    });
    accept(f, delivery.id);
    expect(openReview(f)).toMatchObject({
      recommended: "adopt_redo",
      experiment_review: {
        delivery_id: delivery.id,
        changes: experimentChangeSummary(delivery),
        recommendation: {
          option: "adopt_redo",
          source: "system",
          reason: expect.stringContaining("5 个文件"),
        },
      },
    });
    // A host that could not list the files still counts the commits as a change.
    const older = await experimentCard(2);
    const second = await deliver(older, 1);
    expect(experimentChangeSummary(second.delivery)).toEqual({
      code_changed: true,
    });
    accept(older, second.delivery.id);
    expect(openReview(older)?.recommended).toBe("adopt_redo");
  });

  test("C-1111: PM's recommendation and reason come first, the system default only without one", async () => {
    const f = await experimentCard(2);
    const { delivery } = await deliver(f, 1, {
      head_sha: start,
      commits: 0,
      ref: undefined,
      patch: undefined,
      changes: { file_count: 0, files: [] },
    });
    const reason = "所有者要先在真机上试一版再定";
    accept(f, delivery.id, { option: "reject", reason });
    const review = f.state.reviews.find((r) => r.delivery_id === delivery.id);
    expect(review?.experiment_recommendation).toEqual({
      option: "reject",
      reason,
    });
    expect(openReview(f)).toMatchObject({
      recommended: "reject",
      experiment_review: {
        changes: { code_changed: false },
        recommendation: {
          option: "reject",
          reason,
          source: "pm",
          review_id: review?.id,
        },
      },
    });
    answer(f, "reject", "再改一版");
    // The next version's PM acceptance names none: the system default again.
    const next = await deliver(f, 2);
    accept(f, next.delivery.id);
    expect(openReview(f)?.experiment_review?.recommendation).toMatchObject({
      option: "adopt_redo",
      source: "system",
    });
  });

  test("C-1111: only PM's passing acceptance of an experiment report may recommend, with a known option and one sentence", async () => {
    const f = await experimentCard(2);
    const { delivery } = await deliver(f, 1);
    const review = (
      extra: Record<string, unknown>,
      state = f.state,
      issues: Parameters<typeof submitReview>[2]["issues"] = [],
      role = "pm",
    ) =>
      submitReview(
        state,
        actor(2, role),
        {
          delivery_id: delivery.id,
          target_sha: delivery.subject.value,
          kind: "product",
          issues,
          ...extra,
        } as Parameters<typeof submitReview>[2],
        f.io,
      );
    const message = (r: ReturnType<typeof review>) =>
      r.ok ? "" : r.error.message;
    expect(
      message(
        review({ experiment_recommendation: { option: "merge", reason: "x" } }),
      ),
    ).toContain("实验推荐项须为");
    for (const reason of ["", "  ", "两句\n话", "长".repeat(201)])
      expect(
        message(
          review({ experiment_recommendation: { option: "abandon", reason } }),
        ),
      ).toContain("实验推荐理由");
    expect(
      message(
        review(
          { experiment_recommendation: { option: "abandon", reason: "不行" } },
          f.state,
          [
            {
              severity: "major",
              must_fix: true,
              pre_existing: false,
              description: "报告缺数据",
              impact: "functional",
              basis: "AC1",
            },
          ],
        ),
      ),
    ).toContain("只能随验收通过");
    // Another verifier of the report (here a code reviewer) cannot recommend.
    const other = {
      ...f.state,
      work_items: f.state.work_items.map((w) =>
        w.id === f.acceptance.id ? { ...w, role_id: "reviewer" } : w,
      ),
      assignments: f.state.assignments.map((a) =>
        a.work_item_id === f.acceptance.id ? { ...a, role_id: "reviewer" } : a,
      ),
    };
    expect(
      message(
        review(
          { experiment_recommendation: { option: "abandon", reason: "不行" } },
          other,
          [],
          "reviewer",
        ),
      ),
    ).toContain("只有 PM 验收实验报告");
    expect(
      review({
        experiment_recommendation: { option: "abandon", reason: "不行" },
      }).ok,
    ).toBe(true);
  });

  test("C-1111: the host's change list is checked before it is pinned", async () => {
    const f = await experimentCard(2);
    const ref = experimentRef(f.card.id, f.producer.id);
    const refused = async (capture: ExperimentCapture) => {
      const r = await prepareDelivery(
        f.state,
        actor(1),
        f.params,
        capturing(capture),
        memoryStore().store,
      );
      return r.ok ? "" : r.error.message;
    };
    const file = { path: "a.ts", status: "M" as const, binary: false };
    for (const changes of [
      { file_count: 2, files: [file] },
      { file_count: 1, files: [{ ...file, status: "R" as "M" }] },
      { file_count: 1, files: [{ ...file, path: "" }] },
      { file_count: 2, files: [file, file] },
      { file_count: -1, files: [] },
    ])
      expect(await refused({ ...withCommits, ref, changes })).toBe(
        "实验改动清单不合法",
      );
    expect(
      await refused({
        start_sha: start,
        head_sha: start,
        commits: 0,
        changes: { file_count: 1, files: [file] },
      }),
    ).toBe("实验改动清单不合法");
    // A long list keeps the first EXPERIMENT_CHANGE_LIST_LIMIT files and the count.
    const many = Array.from(
      { length: EXPERIMENT_CHANGE_LIST_LIMIT },
      (_, i) => ({ ...file, path: `f${i}.ts` }),
    );
    expect(
      await refused({
        ...withCommits,
        ref,
        changes: { file_count: EXPERIMENT_CHANGE_LIST_LIMIT + 3, files: many },
      }),
    ).toBe("");
  });

  test("C-1111: the options keep their keys and effects under clearer names; older reviews read as they were asked", async () => {
    expect(
      EXPERIMENT_REVIEW_OPTIONS.map((o) => [o.key, o.description]),
    ).toEqual([
      ["adopt_redo", "采纳：从主线重做"],
      ["adopt_promote", "采纳：直接转正"],
      ["reject", "再改一版"],
      ["abandon", "不采纳，结束实验"],
    ]);
    const impact = (key: string) =>
      EXPERIMENT_REVIEW_OPTIONS.find((o) => o.key === key)?.impact;
    expect(impact("adopt_promote")).toContain("会合并这一版的代码");
    expect(impact("adopt_redo")).toContain("不合并这一版，按结论重新做");
    expect(impact("abandon")).toContain("不合并；附件和产物保留");
    // A review raised before the rename keeps its own words in the history.
    const f = await experimentCard(2);
    const { delivery } = await deliver(f, 1);
    accept(f, delivery.id);
    const asked = openReview(f);
    f.state = {
      ...f.state,
      decisions: f.state.decisions.map((q) =>
        q.id === asked?.id
          ? {
              ...q,
              options: q.options.map((o) =>
                o.key === "abandon"
                  ? { ...o, description: "放弃", impact: "实验卡结束，不采纳" }
                  : o,
              ),
            }
          : q,
      ),
    };
    answer(f, "abandon", "不做了");
    expect(f.state.cards[0]).toMatchObject({
      status: "done",
      resolution: "wontdo",
    });
    expect(experimentVersions(f.state, f.card).conclusion).toMatchObject({
      option: "abandon",
      choice: "放弃",
    });
    expect(
      f.state.timeline.find((t) => t.body.startsWith("实验结论"))?.body,
    ).toContain("不采纳，结束实验。不合并；附件和产物保留");
  });
});
