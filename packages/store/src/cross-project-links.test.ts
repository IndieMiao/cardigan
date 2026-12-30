import type { Card, CardId, Delivery, ProjectId } from "@cardigan/domain";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  crossProjectBacklinks,
  crossProjectCardFacts,
  crossProjectTargets,
} from "./cross-project-links.js";
import { setProjectGroup } from "./project-groups.js";
import { Store } from "./store.js";
import { card, event, workItem } from "./test-support.js";

const NOW = "2026-12-30T00:00:00.000Z";
const [a, b, c] = ["p-a", "p-b", "p-c"] as ProjectId[] as [
  ProjectId,
  ProjectId,
  ProjectId,
];
const C1 = "C-1" as CardId;
const C5 = "C-5" as CardId;
const operator = () => ({ kind: "human" as const });
let store: Store;

const put = (project: ProjectId, patch: Partial<Card>) =>
  store.uow.run((tx) =>
    tx.cards.put(project, card({ project_id: project, ...patch })),
  );

beforeEach(() => {
  store = Store.open({ dbPath: ":memory:" });
  for (const [id, code] of [
    [a, "AAA"],
    [b, "BBB"],
    [c, "CCC"],
  ] as const)
    expect(store.createProject({ id, code }).ok).toBe(true);
  expect(
    setProjectGroup(store, operator, { name: "G", projects: [a, b], at: NOW })
      .ok,
  ).toBe(true);
  put(b, { id: C5, status: "in_progress" });
  put(c, { id: C5 });
  put(a, {
    id: C1,
    cross_project_links: [
      {
        project_id: b,
        project_code: "BBB",
        card_id: C5,
        linked_by: "human:M-1",
        linked_at: NOW,
      },
    ],
  });
});
afterEach(() => store.close());

test("C-1107: the facts of a linked card: work items, completion and trusted merge only", () => {
  expect(crossProjectCardFacts(store.database, b, "C-9" as CardId)).toBe(
    undefined,
  );
  store.uow.run((tx) => {
    tx.work_items.put(
      b,
      workItem({ id: "W-1" as never, card_id: C5, status: "blocked" }),
    );
    tx.deliveries.put(b, {
      id: "V-2",
      work_item_id: "W-1",
      kind: "card_completion",
      status: "submitted",
    } as unknown as Delivery);
    // A forged merge record (not the system) does not count.
    tx.events.append(
      b,
      event({ seq: 1, card_id: C5, type: "card_merged", payload: {} }),
    );
  });
  const facts = crossProjectCardFacts(store.database, b, C5);
  expect(facts?.card.id).toBe(C5);
  expect(facts?.work_items.map((w) => w.status)).toEqual(["blocked"]);
  expect(facts?.completion).toMatchObject({ id: "V-2" });
  expect(facts?.merged).toBe(false);
  store.uow.run((tx) =>
    tx.events.append(
      b,
      event({
        seq: 2,
        card_id: C5,
        type: "card_merged",
        actor: { kind: "system", project_id: b },
        payload: {},
      }),
    ),
  );
  expect(crossProjectCardFacts(store.database, b, C5)?.merged).toBe(true);
});

test("C-1107: notice targets read only same-group projects", () => {
  const targets = crossProjectTargets(store.database, a, [
    { project_id: b, card_id: C5 },
    { project_id: c, card_id: C5 },
    { project_id: b, card_id: "C-9" as CardId },
  ]);
  expect(targets.get(`${b}:${C5}`)).toEqual({
    same_group: true,
    observed: { merged: false, blocked: false, closed: null },
  });
  // Outside the group: never read, so no observation.
  expect(targets.get(`${c}:${C5}`)).toEqual({ same_group: false });
  expect(targets.get(`${b}:C-9`)).toEqual({ same_group: true });
  // After the group is set without b, b is no longer read either.
  expect(
    setProjectGroup(store, operator, { name: "G", projects: [a, c], at: NOW })
      .ok,
  ).toBe(true);
  expect(
    crossProjectTargets(store.database, a, [{ project_id: b, card_id: C5 }]),
  ).toEqual(new Map([[`${b}:${C5}`, { same_group: false }]]));
});

test("C-1107: backlinks list the other projects' cards linking here", () => {
  expect(crossProjectBacklinks(store.database, b, C5)).toEqual([
    { project_id: a, project_code: "AAA", card_id: C1, linked_at: NOW },
  ]);
  expect(store.crossProjectBacklinks(c, C5)).toEqual([]);
  expect(store.crossProjectBacklinks(b, C1)).toEqual([]);
});
