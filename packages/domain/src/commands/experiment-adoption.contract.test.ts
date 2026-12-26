import { expect, test } from "vitest";
import type { Card, Delivery, WorkItem } from "../entities.js";
import { effectiveStartPoint, promotionStart } from "../start-point.js";
import {
  builtinCardTemplatesForFlow,
  EXPERIMENT_TEMPLATE_ID,
} from "../templates.js";
import type { CommandState } from "./core.js";
import { experimentRef } from "./experiment.js";
import { type CreateCardParams, createCard, createHumanCard } from "./pm.js";
import { futurePreferences } from "./system-merge/test-fixtures.js";
import { apply, fixture, human, id, ports, value } from "./test-fixtures.js";

// C-1087: a finished experiment is adopted either by redoing it from the
// baseline (C-948) or by promoting its pinned commit onto a normal merge card.
const start = "1".repeat(40),
  head = "2".repeat(40),
  later = "4".repeat(40);

function flow5(): CommandState {
  const future = futurePreferences(fixture());
  return {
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
}

const pinnedEvidence = (sha: string, ref: string | null, commits: number) => [
  {
    kind: "commit" as const,
    details: {
      experiment: {
        version: 1,
        start_sha: start,
        head_sha: sha,
        commits,
        ref,
        uncommitted_changes: false,
        patch_sha256: null,
      },
    },
  },
];

/** A finished experiment whose accepted report pinned `head`. */
function finishedExperiment(
  options: { status?: Card["status"]; reports?: "pinned" | "none" } = {},
) {
  let state = flow5();
  const io = ports();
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
  const experiment = created.data;
  const producer = state.work_items.find(
    (w) => w.card_id === experiment.id && w.kind === "produce",
  );
  if (!producer) throw new Error("Missing producer");
  const ref = experimentRef(experiment.id, producer.id);
  const report = (n: number, sha: string, status: Delivery["status"]) =>
    ({
      id: id("delivery", n),
      work_item_id: producer.id,
      run_id: id("run", 1),
      kind: "doc",
      summary: `实验报告 ${n}`,
      subject: { kind: "doc_version", value: `report-${n}` },
      evidence: pinnedEvidence(sha, ref, 2),
      attachments: [],
      requested_verifiers: [],
      status,
      author: "assignment:A-1",
      created_at: "2026-01-01T00:00:00.000Z",
    }) as unknown as Delivery;
  state = {
    ...state,
    cards: state.cards.map((c) =>
      c.id === experiment.id
        ? {
            ...c,
            status: options.status ?? "done",
            ...((options.status ?? "done") === "done"
              ? { resolution: "done" as const }
              : {}),
          }
        : c,
    ),
    work_items: state.work_items.map((w) =>
      w.card_id === experiment.id
        ? ({
            ...w,
            status: w.kind === "produce" ? "accepted" : "passed",
          } as WorkItem)
        : w,
    ),
    deliveries:
      options.reports === "none"
        ? []
        : [
            report(1, head, "accepted"),
            // A later report that was never accepted does not move the start.
            report(2, later, "rejected"),
          ],
  };
  return { state, io, experiment, producer, ref };
}

const promote = (card_id: Card["id"]): CreateCardParams => ({
  template_id: "dev",
  title: "转正实验：新解析器",
  goal: "把实验的解析器合进主线",
  repo: "example/repo",
  base_branch: "main",
  acceptance_criteria: ["解析器合进主线"],
  source: { kind: "quote", text: "直接转正" },
  adopt_experiment: { card_id, mode: "promote" },
});

test("C-1087: promotion opens a normal merge card whose producer starts at the pinned experiment commit", () => {
  const f = finishedExperiment();
  const effect = value(
    createCard(f.state, human, promote(f.experiment.id), f.io),
  );
  const next = apply(f.state, effect);
  const promoted = effect.data;
  const producer = next.work_items.find(
    (w) => w.card_id === promoted.id && w.kind === "produce",
  );
  const reviewer = next.work_items.find(
    (w) => w.card_id === promoted.id && w.kind === "verify",
  );
  if (!producer || !reviewer) throw new Error("Missing work items");
  // Normal merge policy and review: nothing about the dev template changes.
  expect(promoted).toMatchObject({
    template: "dev",
    merge_policy: "confirm",
    repo: "example/repo",
    base_branch: "main",
    related_cards: [f.experiment.id],
  });
  expect(promoted.start_point).toBeUndefined();
  expect(reviewer).toMatchObject({
    role_id: "reviewer",
    target_work_item_id: producer.id,
    required: true,
  });
  // The start is the accepted report's pinned commit, not the rejected one.
  expect(next.cards.find((c) => c.id === promoted.id)?.promoted_from).toEqual({
    card_id: f.experiment.id,
    work_item_id: f.producer.id,
    delivery_id: id("delivery", 1),
    head_sha: head,
    start_sha: start,
    ref: f.ref,
    producer_work_item_id: producer.id,
  });
  const stored = next.cards.find((c) => c.id === promoted.id) as Card;
  expect(promotionStart(stored, producer)).toEqual({ sha: head, ref: f.ref });
  // A branch, not a detached start point: the card merges as usual.
  expect(effectiveStartPoint(stored, producer)).toBeUndefined();
  expect(promotionStart(stored, reviewer)).toBeUndefined();
  expect(promotionStart({ ...stored, merge_policy: "none" }, producer)).toBe(
    undefined,
  );
  // The review target is the full change against the baseline: the timeline
  // tells the author to rebase onto the latest baseline before delivering.
  const notice = next.timeline.find(
    (t) => t.card_id === promoted.id && t.body.includes("转正自实验卡"),
  );
  expect(notice?.body).toContain(head);
  expect(notice?.body).toContain("相对主线的完整差异");
});

test("C-1087: both cards link to each other and the experiment shows it was adopted", () => {
  const f = finishedExperiment();
  const effect = value(
    createCard(f.state, human, promote(f.experiment.id), f.io),
  );
  const next = apply(f.state, effect);
  const experiment = next.cards.find((c) => c.id === f.experiment.id);
  expect(experiment).toMatchObject({
    status: "done",
    resolution: "done",
    related_cards: [effect.data.id],
    adoption: {
      card_id: effect.data.id,
      mode: "promote",
      by: "human:M-1",
      at: expect.any(String),
    },
  });
  expect(effect.data.related_cards).toEqual([f.experiment.id]);
  const line = next.timeline.find(
    (t) => t.card_id === f.experiment.id && t.body.startsWith("已采纳"),
  );
  expect(line?.body).toBe(`已采纳→${effect.data.id}（直接转正）`);
  expect(
    next.events.find((e) => e.type === "experiment_adopted")?.payload,
  ).toMatchObject({
    card_id: f.experiment.id,
    adopted_by: effect.data.id,
    mode: "promote",
    head_sha: head,
  });
});

test("C-1087: redo marks the experiment adopted and keeps the new card on its baseline", () => {
  const f = finishedExperiment();
  const effect = value(
    createHumanCard(
      f.state,
      human,
      {
        template_id: "story",
        title: `采纳实验 ${f.experiment.id}：Try the new parser`,
        goal: "实验结论",
        source: { kind: "quote", text: "实验结论" },
        related_cards: [f.experiment.id],
        adopt_experiment: { card_id: f.experiment.id, mode: "redo" },
      },
      f.io,
    ),
  );
  const next = apply(f.state, effect);
  expect(effect.data.related_cards).toEqual([f.experiment.id]);
  expect(effect.data.promoted_from).toBeUndefined();
  expect(next.cards.find((c) => c.id === f.experiment.id)).toMatchObject({
    status: "done",
    related_cards: [effect.data.id],
    adoption: { card_id: effect.data.id, mode: "redo" },
  });
  expect(
    next.timeline.some(
      (t) => t.body === `已采纳→${effect.data.id}（从主线重做）`,
    ),
  ).toBe(true);
  // Redo needs no pinned commit at all.
  const bare = finishedExperiment({ reports: "none" });
  expect(
    createCard(
      bare.state,
      human,
      {
        ...promote(bare.experiment.id),
        adopt_experiment: { card_id: bare.experiment.id, mode: "redo" },
      },
      bare.io,
    ).ok,
  ).toBe(true);
});

test("C-1087: promotion is refused unless a finished experiment pinned a commit, and rolls back whole", () => {
  const reason = (
    state: CommandState,
    p: CreateCardParams,
  ): string | undefined => {
    const result = createCard(state, human, p, ports());
    return result.ok ? undefined : result.error.message;
  };
  // Not finished yet.
  const running = finishedExperiment({ status: "in_progress" });
  expect(reason(running.state, promote(running.experiment.id))).toContain(
    "还没完成",
  );
  // No accepted report with a pinned commit: redo instead.
  const bare = finishedExperiment({ reports: "none" });
  expect(reason(bare.state, promote(bare.experiment.id))).toContain("改用重做");
  const f = finishedExperiment();
  // A card that never merges cannot be a promotion.
  expect(
    reason(f.state, {
      ...promote(f.experiment.id),
      template_id: EXPERIMENT_TEMPLATE_ID,
    }),
  ).toContain("会合并的卡");
  // Another repository cannot continue this experiment's commit.
  expect(
    reason(f.state, { ...promote(f.experiment.id), repo: "example/other" }),
  ).toContain("实验卡的仓库");
  // Only experiment cards can be adopted; unknown modes are refused.
  const other = value(
    createCard(
      f.state,
      human,
      (({ adopt_experiment: _none, ...plain }) => plain)(
        promote(f.experiment.id),
      ),
      f.io,
    ),
  );
  const withOther = apply(f.state, other);
  expect(reason(withOther, promote(other.data.id))).toContain("不是实验卡");
  expect(
    reason(f.state, {
      ...promote(f.experiment.id),
      adopt_experiment: {
        card_id: f.experiment.id,
        mode: "merge" as unknown as "redo",
      },
    }),
  ).toContain("采纳方式");
  // Nothing changed on the experiment after a refusal.
  const failed = createCard(
    f.state,
    human,
    { ...promote(f.experiment.id), repo: "example/other" },
    ports(),
  );
  expect(failed.ok).toBe(false);
  expect(f.state.cards.find((c) => c.id === f.experiment.id)?.adoption).toBe(
    undefined,
  );
});

test("C-1087: a card opened without adoption leaves the related experiment unadopted (C-947 unchanged)", () => {
  const f = finishedExperiment();
  const effect = value(
    createHumanCard(
      f.state,
      human,
      {
        template_id: "story",
        title: "采纳实验",
        goal: "实验结论",
        source: { kind: "quote", text: "实验结论" },
        related_cards: [f.experiment.id],
      },
      f.io,
    ),
  );
  const experiment = apply(f.state, effect).cards.find(
    (c) => c.id === f.experiment.id,
  );
  expect(experiment?.related_cards).toEqual([effect.data.id]);
  expect(experiment?.adoption).toBeUndefined();
  expect(effect.events.some((e) => e.type === "experiment_adopted")).toBe(
    false,
  );
});
