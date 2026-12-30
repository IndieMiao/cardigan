import { describe, expect, test } from "vitest";
import { cardCriticalPathLengths } from "../card-dependencies.js";
import {
  CROSS_PROJECT_LINK_CHANGED,
  CROSS_PROJECT_LINK_LIMIT,
  CROSS_PROJECT_LINKS_UPDATED,
  type CrossProjectCardFacts,
  crossProjectChanges,
  crossProjectLinkKey,
  lastCrossProjectObservation,
  NO_CROSS_PROJECT_OBSERVATION,
  observeCrossProjectCard,
} from "../cross-project-link.js";
import type { Actor, Assignment, Card, WorkItem } from "../entities.js";
import type { CardId, ProjectId } from "../ids.js";
import type { CommandState } from "./core.js";
import {
  type CrossProjectLinkPort,
  type CrossProjectTargets,
  crossProjectNoticesPending,
  settleCrossProjectLinks,
  watchedCrossProjectLinks,
} from "./cross-project-links.js";
import { updateCard } from "./pm.js";
import {
  actor,
  apply,
  card,
  fixture,
  ports as freshPorts,
  human,
  id,
  personAs,
  value,
} from "./test-fixtures.js";

const FNKA = "fnk-app" as ProjectId;
const FNKD = "fuenke" as ProjectId;
const OTHER = "other-project" as ProjectId;
const C1 = id("card", 1);
const C5 = id("card", 5) as CardId;
const C7 = id("card", 7) as CardId;
const system: Actor = { kind: "system", project_id: human.project_id };
const opsPm = actor(4, "pm");
const coder = actor(1, "coder");
const workItemPm = actor(3, "pm");

/** The fixture's standing PM (A-4) as PM Ops, or with another mode. */
function withStandingMode(
  state: CommandState,
  mode: "office" | "ops" | undefined,
): CommandState {
  return {
    ...state,
    assignments: state.assignments.map((a): Assignment => {
      if (a.id !== id("assignment", 4) || a.scope !== "standing") return a;
      const { standing_mode: _mode, ...rest } = a;
      return mode ? { ...rest, standing_mode: mode } : rest;
    }),
  };
}

const peerCard = (
  project: ProjectId,
  n: number,
  patch: Partial<Card> = {},
): Card => ({ ...card(n), project_id: project, ...patch });

interface Peer {
  card: Card;
  work_items?: WorkItem[];
  merged?: boolean;
}

/** A group with FNKA (C-5, C-7) as this project's peer; FNKD is in no group. */
function port(
  cards: Peer[] = [{ card: peerCard(FNKA, 5) }, { card: peerCard(FNKA, 7) }],
  peers = [{ id: FNKA, code: "FNKA" }],
): CrossProjectLinkPort {
  return {
    peers,
    card: (project, cardId) => {
      const found = cards.find(
        (c) => c.card.project_id === project && c.card.id === cardId,
      );
      return found
        ? {
            card: found.card,
            work_items: found.work_items ?? [],
            merged: found.merged ?? false,
          }
        : undefined;
    },
  };
}

function link(
  state: CommandState,
  input: { add?: string[]; remove?: string[] },
  who: Actor = opsPm,
  with_port: CrossProjectLinkPort | null = port(),
  ports = freshPorts(),
) {
  return updateCard(
    state,
    who,
    { card_id: C1, cross_project_links: input },
    { ...ports, ...(with_port ? { cross_project: with_port } : {}) },
  );
}

const ops = () => withStandingMode(fixture(), "ops");
const C = (state: CommandState, n = 1) =>
  state.cards.find((c) => c.id === id("card", n)) as Card;

describe("C-1107 registering cross-project links", () => {
  test("PM Ops links a same-group card; stored apart from related cards and dependencies", () => {
    const state = ops();
    const effect = value(link(state, { add: ["FNKA-C-5"] }));
    const next = apply(state, effect);
    const linked = C(next);
    expect(linked.cross_project_links).toEqual([
      {
        project_id: FNKA,
        project_code: "FNKA",
        card_id: C5,
        linked_by: `assignment:${id("assignment", 4)}`,
        linked_at: expect.any(String),
      },
    ]);
    expect(linked.related_cards).toEqual([]);
    expect(linked.depends_on_cards).toBeUndefined();
    expect(effect.events.map((e) => e.type)).toEqual([
      CROSS_PROJECT_LINKS_UPDATED,
    ]);
    expect(effect.events[0]?.payload).toMatchObject({
      added: [
        {
          project_id: FNKA,
          project_code: "FNKA",
          card_id: C5,
          observed: NO_CROSS_PROJECT_OBSERVATION,
        },
      ],
      removed: [],
    });
    expect(effect.timeline[0]?.body).toContain("FNKA-C-5");
    // Linking again changes nothing.
    const again = value(link(next, { add: ["FNKA-C-5"] }));
    expect(again.changes).toEqual([]);
    expect(again.events).toEqual([]);
  });

  test("PM Office and the owner may link too", () => {
    const office = withStandingMode(fixture(), "office");
    expect(link(office, { add: ["FNKA-C-5"] }).ok).toBe(true);
    expect(link(fixture(), { add: ["FNKA-C-5"] }, human).ok).toBe(true);
  });

  test.each([
    ["a coder", coder],
    ["a work-item PM", workItemPm],
    ["a member", personAs("member")],
  ])("%s is refused", (_label, who) => {
    const result = link(ops(), { add: ["FNKA-C-5"] }, who);
    expect(result.ok).toBe(false);
  });

  test("a standing PM without the Office or Ops mode is refused", () => {
    const result = link(withStandingMode(fixture(), undefined), {
      add: ["FNKA-C-5"],
    });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error.message).toContain("PM Office");
  });

  test.each([
    ["a project outside the group", "FNKD-C-5"],
    ["an unknown code", "ZZZ-C-5"],
    ["this project's own code", "CDG-C-2"],
  ])("%s is refused without reading it", (_label, value_) => {
    const reads: string[] = [];
    const watching: CrossProjectLinkPort = {
      peers: [
        { id: FNKA, code: "FNKA" },
        // The own project never counts as a peer, even if the host lists it.
        { id: human.project_id as ProjectId, code: "CDG" },
      ],
      card: (project, c) => {
        reads.push(`${project}:${c}`);
        return undefined;
      },
    };
    const result = link(ops(), { add: [value_] }, opsPm, watching);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "validation_failed" },
    });
    if (!result.ok) expect(result.error.message).toContain("同组");
    expect(reads).toEqual([]);
  });

  test("an ungrouped project (no peers, or no port) links nothing", () => {
    expect(
      link(ops(), { add: ["FNKA-C-5"] }, opsPm, port(undefined, [])).ok,
    ).toBe(false);
    expect(link(ops(), { add: ["FNKA-C-5"] }, opsPm, null).ok).toBe(false);
  });

  test("short numbers, other kinds and missing cards are refused", () => {
    for (const bad of ["C-5", "FNKA-D-5", "FNKA-C-99", "not a card"])
      expect(link(ops(), { add: [bad] }).ok).toBe(false);
  });

  test("not mixed with other card edits", () => {
    const result = updateCard(
      ops(),
      opsPm,
      {
        card_id: C1,
        title: "x",
        cross_project_links: { add: ["FNKA-C-5"] },
      },
      { ...freshPorts(), cross_project: port() },
    );
    expect(result.ok).toBe(false);
  });

  test("at most the limit of links per card", () => {
    const many = Array.from({ length: CROSS_PROJECT_LINK_LIMIT + 1 }, (_, i) =>
      peerCard(FNKA, 10 + i),
    );
    const result = link(
      ops(),
      { add: many.map((c) => `FNKA-${c.id}`) },
      opsPm,
      port(many.map((c) => ({ card: c }))),
    );
    expect(result.ok).toBe(false);
  });

  test("removal works after the project left the group", () => {
    const shared = freshPorts();
    const state = ops();
    const linked = apply(
      state,
      value(
        link(state, { add: ["FNKA-C-5", "FNKA-C-7"] }, opsPm, port(), shared),
      ),
    );
    const effect = value(
      link(
        linked,
        { remove: ["FNKA-C-5"] },
        opsPm,
        port(undefined, []),
        shared,
      ),
    );
    const next = apply(linked, effect);
    expect(C(next).cross_project_links?.map((l) => l.card_id)).toEqual([C7]);
    expect(effect.events[0]?.payload).toMatchObject({
      added: [],
      removed: [{ project_id: FNKA, card_id: C5 }],
    });
    expect(link(next, { remove: ["FNKA-C-5"] }).ok).toBe(false);
    const empty = apply(next, value(link(next, { remove: ["FNKA-C-7"] })));
    expect(C(empty).cross_project_links).toBeUndefined();
  });

  test("the link records where the other card stood, so old news is not sent", () => {
    const merged = port([{ card: peerCard(FNKA, 5), merged: true }]);
    const state = ops();
    const effect = value(link(state, { add: ["FNKA-C-5"] }, opsPm, merged));
    expect(effect.events[0]?.payload).toMatchObject({
      added: [{ observed: { merged: true, blocked: false, closed: null } }],
    });
  });

  test("links never enter dependencies or the critical path", () => {
    const state = ops();
    const before = cardCriticalPathLengths(state);
    const next = apply(state, value(link(state, { add: ["FNKA-C-5"] })));
    expect(cardCriticalPathLengths(next)).toEqual(before);
    expect(C(next).depends_on_cards).toBeUndefined();
  });
});

describe("C-1107 observing the other card", () => {
  const facts = (
    patch: Partial<Card>,
    work_items: WorkItem[] = [],
    merged = false,
  ): CrossProjectCardFacts => ({
    card: peerCard(FNKA, 5, patch),
    work_items,
    merged,
  });
  const item = fixture().work_items[0] as WorkItem;

  test("blocked: paused or a work item blocked; not once closed", () => {
    expect(observeCrossProjectCard(facts({})).blocked).toBe(false);
    expect(
      observeCrossProjectCard(
        facts({
          hold: {
            reason: "r",
            resume_condition: "c",
            set_by: "human",
            set_at: "t",
          },
        } as Partial<Card>),
      ).blocked,
    ).toBe(true);
    expect(
      observeCrossProjectCard(facts({}, [{ ...item, status: "blocked" }]))
        .blocked,
    ).toBe(true);
    expect(
      observeCrossProjectCard(
        facts({ status: "cancelled" }, [{ ...item, status: "blocked" }]),
      ).blocked,
    ).toBe(false);
  });

  test("closed as done, cancelled or superseded", () => {
    expect(observeCrossProjectCard(facts({ status: "done" })).closed).toBe(
      "done",
    );
    expect(observeCrossProjectCard(facts({ status: "cancelled" })).closed).toBe(
      "cancelled",
    );
    expect(
      observeCrossProjectCard(facts({ status: "done", resolution: "wontdo" }))
        .closed,
    ).toBe("cancelled");
    expect(
      observeCrossProjectCard(
        facts({
          status: "cancelled",
          resolution: "superseded",
          superseded_by: C7,
        }),
      ).closed,
    ).toBe("superseded");
    expect(observeCrossProjectCard(facts({}, [], true)).merged).toBe(true);
  });

  test("changes are read in a fixed order", () => {
    const base = NO_CROSS_PROJECT_OBSERVATION;
    expect(
      crossProjectChanges(base, {
        merged: true,
        blocked: false,
        closed: "done",
      }),
    ).toEqual(["merged", "done"]);
    expect(crossProjectChanges(base, { ...base, blocked: true })).toEqual([
      "blocked",
    ]);
    expect(crossProjectChanges({ ...base, blocked: true }, base)).toEqual([
      "unblocked",
    ]);
    expect(
      crossProjectChanges(
        { ...base, blocked: true },
        {
          ...base,
          closed: "cancelled",
        },
      ),
    ).toEqual(["cancelled"]);
    expect(crossProjectChanges({ ...base, closed: "done" }, base)).toEqual([
      "reopened",
    ]);
    expect(crossProjectChanges(base, base)).toEqual([]);
  });
});

describe("C-1107 notices when the other card changes", () => {
  const key = crossProjectLinkKey({ project_id: FNKA, card_id: C5 });
  const shared = freshPorts();
  const linked = (() => {
    const state = ops();
    return apply(
      state,
      value(link(state, { add: ["FNKA-C-5"] }, opsPm, port(), shared)),
    );
  })();
  const targets = (
    observed: Partial<typeof NO_CROSS_PROJECT_OBSERVATION> | undefined,
    same_group = true,
  ): CrossProjectTargets =>
    new Map([
      [
        key,
        {
          same_group,
          ...(observed
            ? { observed: { ...NO_CROSS_PROJECT_OBSERVATION, ...observed } }
            : {}),
        },
      ],
    ]);
  const settle = (state: CommandState, t: CrossProjectTargets) =>
    value(settleCrossProjectLinks(state, system, t, shared));

  test.each([
    [{ merged: true }, ["merged"], "已合并"],
    [{ blocked: true }, ["blocked"], "阻塞"],
    [{ closed: "cancelled" as const }, ["cancelled"], "已取消"],
    [{ closed: "done" as const }, ["done"], "已完成"],
    [{ closed: "superseded" as const }, ["superseded"], "已被取代"],
  ])(
    "%j writes one notice on the linking card for PM Ops",
    (observed, changes, label) => {
      const t = targets(observed);
      expect(crossProjectNoticesPending(linked, t)).toBe(true);
      const effect = settle(linked, t);
      expect(effect.changes).toEqual([]);
      expect(effect.events).toHaveLength(1);
      const event = effect.events[0];
      expect(event).toMatchObject({
        type: CROSS_PROJECT_LINK_CHANGED,
        card_id: C1,
        actor: { kind: "system" },
        payload: {
          target: { project_id: FNKA, project_code: "FNKA", card_id: C5 },
          changes,
          recipient: { kind: "pm_ops" },
        },
      });
      expect(effect.timeline[0]).toMatchObject({ card_id: C1, type: "system" });
      expect(effect.timeline[0]?.body).toContain("FNKA-C-5");
      expect(effect.timeline[0]?.body).toContain(label);
      // Replaying the pass on the result writes nothing more.
      const next = apply(linked, effect);
      expect(crossProjectNoticesPending(next, t)).toBe(false);
      expect(settle(next, t).events).toEqual([]);
    },
  );

  test("blocking again after it cleared is noticed again", () => {
    let state = linked;
    for (const [observed, change] of [
      [{ blocked: true }, "blocked"],
      [{ blocked: false }, "unblocked"],
      [{ blocked: true }, "blocked"],
    ] as const) {
      const effect = settle(state, targets(observed));
      expect(effect.events[0]?.payload).toMatchObject({ changes: [change] });
      state = apply(state, effect);
    }
    expect(
      lastCrossProjectObservation(state.events, C(state), {
        project_id: FNKA,
        card_id: C5,
      }),
    ).toMatchObject({ blocked: true });
  });

  test("no notice while the projects are not in one group, or the card is gone", () => {
    expect(
      crossProjectNoticesPending(linked, targets({ merged: true }, false)),
    ).toBe(false);
    expect(crossProjectNoticesPending(linked, targets(undefined))).toBe(false);
    expect(crossProjectNoticesPending(linked, new Map())).toBe(false);
  });

  test("closed linking cards are not watched", () => {
    const closed = {
      ...linked,
      cards: linked.cards.map((c) =>
        c.id === C1 ? { ...c, status: "done" as const } : c,
      ),
    };
    expect(watchedCrossProjectLinks(closed)).toEqual([]);
    expect(crossProjectNoticesPending(closed, targets({ merged: true }))).toBe(
      false,
    );
  });

  test("only the system writes notices", () => {
    expect(
      settleCrossProjectLinks(linked, opsPm, targets({ merged: true }), shared)
        .ok,
    ).toBe(false);
    expect(
      settleCrossProjectLinks(linked, human, targets({ merged: true }), shared)
        .ok,
    ).toBe(false);
  });

  test("a notice forged by a non-system actor is not taken as the record", () => {
    const forged = {
      ...linked,
      events: [
        ...linked.events,
        {
          ...(linked.events.at(-1) as CommandState["events"][number]),
          id: linked.events.at(-1)?.id as CommandState["events"][number]["id"],
          seq: 999,
          type: CROSS_PROJECT_LINK_CHANGED,
          actor: opsPm,
          payload: {
            target: { project_id: FNKA, card_id: C5 },
            observed: { merged: true, blocked: false, closed: null },
          },
        },
      ],
    };
    expect(crossProjectNoticesPending(forged, targets({ merged: true }))).toBe(
      true,
    );
  });

  test("another project's link is not read", () => {
    const foreign = {
      ...linked,
      cards: [
        ...linked.cards,
        {
          ...card(9),
          project_id: OTHER,
          cross_project_links: C(linked).cross_project_links ?? [],
        },
      ],
    };
    expect(watchedCrossProjectLinks(foreign)).toHaveLength(1);
    expect(FNKD).not.toBe(FNKA);
  });
});
