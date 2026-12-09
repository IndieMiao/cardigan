import { expect, test } from "vitest";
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
} from "../templates.js";
import type { CommandState } from "./core.js";
import { prepareDelivery, submitDelivery, submitReview } from "./delivery.js";
import { experimentEvidence, experimentRef } from "./experiment.js";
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
  ports,
  run,
  value,
} from "./test-fixtures.js";

const start = "1".repeat(40),
  head = "2".repeat(40),
  patchSha = "3".repeat(64);

test("experiment is a flow-5 builtin that never merges and is accepted by PM on the report", () => {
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
  expect(builtinCardTemplatesForFlow(5)).toContain(experimentCardTemplate);
  expect(builtinCardTemplatesForFlow(4)).not.toContain(experimentCardTemplate);
  expect(builtinCardTemplates).not.toContain(experimentCardTemplate);
  expect(builtinCardTemplateVersions).toContain(experimentCardTemplate);
  expect(
    cardTemplate({ template: EXPERIMENT_TEMPLATE_ID, template_version: 1 }),
  ).toBe(experimentCardTemplate);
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

async function experimentCard() {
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
