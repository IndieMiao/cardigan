import { EXPERIMENT_REVIEW_OPTIONS } from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  agent,
  card,
  decision,
  delivery,
  event,
  project_id,
  snapshot,
} from "./fixtures.js";
import { routeEvent } from "./route.js";

const experiment = card({
  template: "experiment",
  template_version: 2,
  merge_policy: "none",
  status: "review",
});
const system = { actor: { kind: "system" as const, project_id } };
const review = (n: number) =>
  decision({
    id: `Q-${n}`,
    raised_by: "system",
    trigger: "completion_review",
    kind: "approve",
    target: { delivery_id: `D-${n * 2}` },
    status: "open",
    options: EXPERIMENT_REVIEW_OPTIONS,
    question: `验收 C-1 的实验第 ${n} 版（完成申请 D-${n * 2}）`,
  });

test("C-1088: three versions ring the owner once each, each return wakes the producer with the owner's words, and adopting rings PM Office", () => {
  const words = ["按钮再大一点", "颜色改深一些"];
  for (const n of [1, 2, 3]) {
    const state = snapshot({
      cards: [experiment],
      decisions: [review(n)],
      deliveries: [
        delivery(`D-${n * 2 - 1}`, { kind: "doc", status: "accepted" }),
        delivery(`D-${n * 2}`, { kind: "card_completion" }),
      ],
    });
    const asked = routeEvent({
      event: event("decision_requested", { decision_id: `Q-${n}` }, system),
      snapshot: state,
    }).notifications;
    expect(asked.filter((x) => x.recipient.kind === "needs_you")).toHaveLength(
      1,
    );
    // The same review updated in place (C-1078) rings nobody again.
    expect(
      routeEvent({
        event: event(
          "decision_revised",
          { decision_id: `Q-${n}`, delivery_id: `D-${n * 2}` },
          system,
        ),
        snapshot: state,
      }).notifications,
    ).toEqual([]);
    if (n === 3) break;
    const rework = routeEvent({
      event: event("completion_reviewed", {
        decision_id: `Q-${n}`,
        delivery_id: `D-${n * 2}`,
        verdict: "reject",
        rework_allowed: true,
        rework_note: words[n - 1],
      }),
      snapshot: snapshot({
        ...state,
        cards: [{ ...experiment, status: "in_progress" }],
      }),
    }).notifications.filter((x) => x.recipient.kind === "assignment");
    expect(rework).toEqual([
      expect.objectContaining({
        recipient: expect.objectContaining({ assignment_id: "A-1" }),
        rule: "6.4/review rejected",
      }),
    ]);
    expect(rework[0]?.summary).toContain(words[n - 1]);
  }
  const done = snapshot({
    cards: [{ ...experiment, status: "done", resolution: "done" }],
  });
  const conclude = (option: string, actor = system.actor) =>
    routeEvent({
      event: event(
        "experiment_concluded",
        { card_id: "C-1", decision_id: "Q-3", option, version: 3 },
        { actor: actor as never },
      ),
      snapshot: done,
    }).notifications;
  for (const [option, words] of [
    ["adopt_redo", "mode=redo"],
    ["adopt_promote", "mode=promote"],
  ] as const) {
    const notes = conclude(option);
    expect(notes.map((x) => x.recipient.kind)).toEqual(["pm_office"]);
    expect(notes[0]?.rule).toBe("C-1088/experiment adopted");
    expect(notes[0]?.summary).toContain("第 3 版");
    expect(notes[0]?.summary).toContain(words);
  }
  // Abandoning needs no follow-up; an Agent-authored copy stays silent.
  expect(conclude("abandon")).toEqual([]);
  expect(conclude("adopt_redo", agent("A-3") as never)).toEqual([]);
});
