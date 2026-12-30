import type { GlobalEvent, ProjectId } from "@cardigan/domain";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  clearProjectGroup,
  projectGroupOf,
  projectGroups,
  setProjectGroup,
} from "./project-groups.js";
import { deleteProjectRows } from "./project-retirement.js";
import { Store } from "./store.js";

const NOW = "2026-12-30T00:00:00.000Z";
const [a, b, c] = ["p-a", "p-b", "p-c"] as ProjectId[] as [
  ProjectId,
  ProjectId,
  ProjectId,
];
const operator = () => ({ kind: "human" as const });
let store: Store;

beforeEach(() => {
  store = Store.open({ dbPath: ":memory:" });
  for (const [id, code] of [
    [a, "AAA"],
    [b, "BBB"],
    [c, "CCC"],
  ] as const)
    expect(store.createProject({ id, code }).ok).toBe(true);
});
afterEach(() => store.close());

const audit = () =>
  store.uow
    .read((tx) =>
      (
        tx as unknown as {
          global_events: { listAfter(n: number): readonly GlobalEvent[] };
        }
      ).global_events.listAfter(0),
    )
    .filter((e) => e.type.startsWith("project_group_"));

test("C-1106: the owner sets, resets and clears a group, each with a global audit event", () => {
  expect(projectGroups(store.database)).toEqual([]);
  expect(store.projectGroupOf(a)).toBeUndefined();
  const set = setProjectGroup(store, operator, {
    name: "FNK",
    projects: [b, a],
    at: NOW,
  });
  expect(set).toEqual({
    ok: true,
    value: { name: "FNK", projects: [a, b], updated_at: NOW, updated_by: null },
  });
  expect(store.projectGroupOf(a)).toMatchObject({
    name: "FNK",
    projects: [a, b],
  });
  expect(projectGroupOf(store.database, c)).toBeUndefined();
  // Setting again replaces the members.
  expect(
    setProjectGroup(store, operator, { name: "FNK", projects: [a, c], at: NOW })
      .ok,
  ).toBe(true);
  expect(store.projectGroupOf(b)).toBeUndefined();
  expect(store.projectGroupOf(c)?.projects).toEqual([a, c]);
  expect(clearProjectGroup(store, operator, { name: "FNK", at: NOW }).ok).toBe(
    true,
  );
  expect(projectGroups(store.database)).toEqual([]);
  expect(audit().map((e) => [e.type, e.payload])).toEqual([
    ["project_group_set", { group: "FNK", projects: [a, b], previous: [] }],
    ["project_group_set", { group: "FNK", projects: [a, c], previous: [a, b] }],
    ["project_group_cleared", { group: "FNK", projects: [], previous: [a, c] }],
  ]);
});

test("C-1106: members are refused and a refused change writes nothing", () => {
  const member = () => ({
    kind: "human" as const,
    member_id: "M-9" as never,
    role: "member" as const,
  });
  expect(
    setProjectGroup(store, member, { name: "FNK", projects: [a, b], at: NOW }),
  ).toMatchObject({ ok: false });
  expect(
    setProjectGroup(store, operator, { name: "FNK", projects: [a, b], at: NOW })
      .ok,
  ).toBe(true);
  expect(clearProjectGroup(store, member, { name: "FNK", at: NOW }).ok).toBe(
    false,
  );
  // A project is in at most one group: joining another is refused.
  expect(
    setProjectGroup(store, operator, {
      name: "OTHER",
      projects: [b, c],
      at: NOW,
    }),
  ).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("已在项目组 FNK") },
  });
  expect(() =>
    store.database
      .prepare(
        "INSERT INTO project_groups (project_id, group_name, updated_at) VALUES (?, 'OTHER', ?)",
      )
      .run(a, NOW),
  ).toThrow();
  expect(
    projectGroups(store.database).map((g) => [g.name, g.projects]),
  ).toEqual([["FNK", [a, b]]]);
  expect(audit()).toHaveLength(1);
});

test("C-1106: deleting a project removes it from its group", () => {
  setProjectGroup(store, operator, {
    name: "FNK",
    projects: [a, b, c],
    at: NOW,
  });
  store.uow.run(() => deleteProjectRows(store.database, c, NOW));
  expect(store.projectGroupOf(a)?.projects).toEqual([a, b]);
});
