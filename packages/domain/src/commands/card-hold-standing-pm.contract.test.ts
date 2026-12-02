import { describe, expect, test } from "vitest";
import {
  assignmentCardHeld,
  cardHoldExempt,
  cardHoldFences,
  notificationCardHeld,
  runnableQueuedRun,
} from "../card-hold.js";
import type { Actor, Assignment, Event, Run } from "../entities.js";
import { parseEventId } from "../ids.js";
import { settleCardWatches, watchCard } from "./card-watch.js";
import { postComment } from "./coordination.js";
import type { CommandState } from "./core.js";
import { acknowledgeRun, dispatchRun, queueRun } from "./launch.js";
import { updateCard } from "./pm.js";
import { runTargetWaitReason } from "./run-target-wait.js";
import {
  actor,
  apply,
  fixture,
  human,
  id,
  ports,
  value,
  withStandingHostOps,
} from "./test-fixtures.js";

/**
 * C-871 (SEN-C-329): a card hold stops the card's own work, but never the
 * standing PM who must lift it. A watch bell, a human @mention, a comment or a
 * decision on the held card wakes the PM, who can then release the hold.
 */
const system: Actor = { kind: "system", project_id: human.project_id };
const C1 = id("card", 1);
const C2 = id("card", 2);
const hold = { reason: "等 C-2 合并", resume_condition: "C-2 已合并" };
const ref = {
  machine_id: "local",
  runtime_machine: "local",
  terminal_ref: "standing-pm",
  agent_name: "fixture",
};
const launch = {
  model: "fixture",
  agent_cli_version: "fixture",
};

function owner(state: CommandState, n: number): Assignment {
  const a = state.assignments.find((x) => x.id === id("assignment", n));
  if (!a) throw new Error(`Missing A-${n}`);
  return a;
}

/** Fixture with both standing PMs (A-4 Ops, A-12 Office) and host_ops A-11. */
function base(): CommandState {
  const state = withStandingHostOps(fixture(), 11);
  const pm = owner(state, 4);
  if (pm.scope !== "standing") throw new Error("Missing standing PM");
  return {
    ...state,
    assignments: [
      ...state.assignments.map((a) =>
        a.id === pm.id ? { ...pm, standing_mode: "ops" as const } : a,
      ),
      {
        ...pm,
        id: id("assignment", 12),
        standing_mode: "office" as const,
        mcp_token_id: "token-reference-12",
      },
    ],
  };
}

function held(state: CommandState): CommandState {
  return apply(
    state,
    value(updateCard(state, human, { card_id: C1, hold }, ports())),
  );
}

type Trigger = (state: CommandState) => {
  state: CommandState;
  event: Event;
};

/** A real watch: registered before the hold, it rings on the held card when C-2 merges. */
const watchBell: Trigger = (state) => {
  const registered = apply(
    state,
    value(
      watchCard(
        state,
        actor(4, "pm"),
        { card_id: C2, until: "done", context_card_id: C1 },
        ports(),
      ),
    ),
  );
  const pausing = held(registered);
  const done = {
    ...pausing,
    cards: pausing.cards.map((c) =>
      c.id === C2 ? { ...c, status: "done" as const } : c,
    ),
  };
  const rung = value(settleCardWatches(done, system, ports()));
  const event = rung.events.find((e) => e.type === "card_watch_triggered");
  if (!event) throw new Error("Missing watch bell");
  expect(event.card_id).toBe(C1);
  return { state: apply(done, rung), event };
};

const humanComment =
  (mention: boolean): Trigger =>
  (state) => {
    const pausing = held(state);
    const effect = value(
      postComment(
        pausing,
        human,
        {
          card_id: C1,
          body: mention ? "请解除暂停" : "C-2 已合并",
          ...(mention ? { mentions: ["A-4", "A-12"] } : {}),
        },
        ports(),
      ),
    );
    const event = effect.events.find((e) => e.card_id === C1);
    if (!event) throw new Error("Missing comment event");
    return { state: apply(pausing, effect), event };
  };

/** Decision follow-ups carry the held card as their stream. */
const decisionNotice: Trigger = (state) => {
  const pausing = held(state);
  const event: Event = {
    id: value(parseEventId(`7${"8".repeat(25)}`)),
    card_id: C1,
    seq: 999,
    type: "decision_resolved",
    actor: human,
    payload: { decision_id: "Q-1" },
    created_at: pausing.events.at(-1)?.created_at ?? "",
  };
  return { state: { ...pausing, events: [...pausing.events, event] }, event };
};

const triggers: [string, Trigger][] = [
  ["watch bell", watchBell],
  ["human @mention", humanComment(true)],
  ["comment", humanComment(false)],
  ["decision notice", decisionNotice],
];

describe("C-871 a held card never fences the standing PM", () => {
  test.each(triggers)(
    "%s on a held card wakes standing PM Ops and Office; Ops lifts the hold",
    (_name, trigger) => {
      const io = ports();
      const { state: start, event } = trigger(base());
      let state = start;
      expect(state.cards.find((c) => c.id === C1)?.hold).toBeDefined();
      for (const n of [4, 12]) {
        const pm = owner(state, n);
        expect(cardHoldExempt(pm)).toBe(true);
        expect(assignmentCardHeld(pm, state, event.id)).toBe(false);
        expect(notificationCardHeld(pm, state.cards, C1)).toBe(false);
      }
      const run = value(
        queueRun(
          state,
          system,
          {
            ...launch,
            assignment_id: id("assignment", 4),
            trigger_event_id: event.id,
          },
          io,
        ),
      );
      state = apply(state, run);
      expect(runTargetWaitReason(state, owner(state, 4), run.data)).toBe(
        undefined,
      );
      expect(runnableQueuedRun(owner(state, 4), state)?.id).toBe(run.data.id);
      state = apply(
        state,
        value(
          dispatchRun(
            state,
            system,
            { run_id: run.data.id, runtime_ref: ref },
            io,
          ),
        ),
      );
      state = apply(
        state,
        value(
          acknowledgeRun(state, actor(4, "pm"), { run_id: run.data.id }, io),
        ),
      );
      expect(state.runs.find((r) => r.id === run.data.id)?.status).toBe(
        "running",
      );
      // The PM's own run releases the hold it was woken for.
      state = apply(
        state,
        value(
          updateCard(state, actor(4, "pm"), { card_id: C1, hold: null }, io),
        ),
      );
      expect(state.cards.find((c) => c.id === C1)?.hold).toBeUndefined();
      // Office is woken by the same event in its own queue.
      expect(
        queueRun(
          state,
          system,
          {
            ...launch,
            assignment_id: id("assignment", 12),
            trigger_event_id: event.id,
          },
          io,
        ).ok,
      ).toBe(true);
    },
  );

  test.each(triggers)(
    "%s on a held card still does not start work items or standing host_ops",
    (_name, trigger) => {
      const io = ports();
      const { state, event } = trigger(base());
      // Implementation (A-1), review (A-2) and the card's acceptance PM (A-3).
      for (const n of [1, 2, 3, 11]) {
        const a = owner(state, n);
        expect(cardHoldExempt(a)).toBe(false);
        expect(notificationCardHeld(a, state.cards, C1)).toBe(true);
        expect(
          queueRun(
            state,
            system,
            { ...launch, assignment_id: a.id, trigger_event_id: event.id },
            io,
          ),
        ).toMatchObject({
          ok: false,
          error: {
            code: "illegal_transition",
            message: "卡片已暂停，请先解除暂停",
          },
        });
      }
      expect(assignmentCardHeld(owner(state, 11), state, event.id)).toBe(true);
    },
  );

  test("work-item Runs queued before the hold wait as card_held and never dispatch until release", () => {
    const io = ports();
    let state = base();
    const change = value(
      updateCard(state, human, { card_id: C1, title: "Next step" }, io),
    );
    state = apply(state, change);
    const cause = change.events[0];
    if (!cause) throw new Error("Missing cause");
    const queued: Run[] = [];
    for (const n of [1]) {
      // Clear the fixture's running Run so the work item can queue.
      state = {
        ...state,
        runs: state.runs.filter((r) => r.assignment_id !== id("assignment", n)),
      };
      const effect = value(
        queueRun(
          state,
          system,
          {
            ...launch,
            assignment_id: id("assignment", n),
            trigger_event_id: cause.id,
          },
          io,
        ),
      );
      state = apply(state, effect);
      queued.push(effect.data);
    }
    state = held(state);
    for (const run of queued) {
      const a = owner(state, Number(run.assignment_id.slice(2)));
      expect(runTargetWaitReason(state, a, run)).toBe("card_held");
      expect(
        dispatchRun(state, system, { run_id: run.id, runtime_ref: ref }, io).ok,
      ).toBe(false);
    }
    state = apply(
      state,
      value(updateCard(state, actor(4, "pm"), { card_id: C1, hold: null }, io)),
    );
    for (const run of queued) {
      const a = owner(state, Number(run.assignment_id.slice(2)));
      expect(runTargetWaitReason(state, a, run)).not.toBe("card_held");
    }
  });

  test("the PM's held-card notification does not park its other queues", () => {
    const io = ports();
    const { state: start, event } = humanComment(true)(base());
    let state = start;
    const run = value(
      queueRun(
        state,
        system,
        {
          ...launch,
          assignment_id: id("assignment", 4),
          trigger_event_id: event.id,
        },
        io,
      ),
    );
    state = apply(state, run);
    // The held card's Run is the PM's first queue and is runnable at once;
    // nothing stays behind it waiting for the release.
    expect(runnableQueuedRun(owner(state, 4), state)?.id).toBe(run.data.id);
    expect(
      state.runs.filter(
        (r) =>
          r.assignment_id === id("assignment", 4) &&
          r.status === "queued" &&
          runTargetWaitReason(state, owner(state, 4), r) !== undefined,
      ),
    ).toEqual([]);
  });

  test("recovery fences follow the same exemption", () => {
    const state = held(base());
    const card = state.cards.find((c) => c.id === C1);
    expect(cardHoldFences(owner(state, 4), card)).toBe(false);
    expect(cardHoldFences(owner(state, 12), card)).toBe(false);
    expect(cardHoldFences(owner(state, 11), card)).toBe(true);
    expect(cardHoldFences(owner(state, 1), card)).toBe(true);
    expect(
      cardHoldFences(
        owner(state, 1),
        state.cards.find((c) => c.id === C2),
      ),
    ).toBe(false);
    expect(notificationCardHeld(owner(state, 1), state.cards, C2)).toBe(false);
    expect(notificationCardHeld(owner(state, 1), state.cards, undefined)).toBe(
      false,
    );
  });
});
