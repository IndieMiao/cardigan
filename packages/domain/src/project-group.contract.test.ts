import { expect, test } from "vitest";
import { groupReadState } from "./card-read.js";
import type { CommandState } from "./commands/core.js";
import type { Assignment, Card, Decision, TimelineEntry } from "./entities.js";
import type { ProjectId } from "./ids.js";
import {
  GROUP_READ_TOOLS,
  groupCardReadAccess,
  holdsGroupReadTools,
  type ProjectGroup,
  planProjectGroupClear,
  planProjectGroupSet,
  validateProjectGroupName,
} from "./project-group.js";
import { STANDING_ONLY_TOOLS, STANDING_ROLE_TOOLS } from "./role.js";

/** C-1106 contract: project groups and same-group reads by standing PMs. */
const a = "p-a" as ProjectId;
const b = "p-b" as ProjectId;
const c = "p-c" as ProjectId;
const owner = { kind: "human" as const };
const known = (p: string) => [a, b, c].includes(p as ProjectId);
const fnk: ProjectGroup = {
  name: "FNK",
  projects: [a, b],
  updated_at: "2026-01-01T00:00:00.000Z",
  updated_by: null,
};

const standing = (patch: Record<string, unknown> = {}) =>
  ({
    id: "A-1",
    scope: "standing",
    role_id: "pm",
    standing_mode: "office",
    role_version: 1,
    status: "active",
    runtime_state: "idle",
    runtime_ref: null,
    machine_id: "local",
    mcp_token_id: "t",
    created_at: "2026-01-01T00:00:00.000Z",
    ...patch,
  }) as Assignment;

test("only the owner sets or clears a group; members and Agents are refused", () => {
  for (const actor of [
    { kind: "human" as const, role: "member" as const },
    { kind: "human" as const, role: "observer" as const },
    {
      kind: "assignment" as const,
      project_id: a,
      assignment_id: "A-1",
      role_id: "pm",
      role_version: 1,
      allowed_tools: STANDING_ROLE_TOOLS,
      capabilities: [],
    },
    { kind: "system" as const, project_id: a },
    {
      kind: "human" as const,
      project_id: a,
      member_id: "M-2",
      project_role: "member" as const,
      via: "web" as const,
    },
  ]) {
    const set = planProjectGroupSet(
      [],
      { name: "FNK", projects: [a, b] },
      known,
      actor as never,
    );
    expect(set.ok, JSON.stringify(actor)).toBe(false);
    expect(planProjectGroupClear([fnk], "FNK", actor as never).ok).toBe(false);
  }
  expect(
    planProjectGroupSet([], { name: "FNK", projects: [b, a, a] }, known, owner),
  ).toEqual({ ok: true, value: { name: "FNK", projects: [a, b] } });
  expect(
    planProjectGroupSet([], { name: "FNK", projects: [a, b] }, known, {
      kind: "human",
      member_id: "M-1" as never,
      role: "owner",
    }).ok,
  ).toBe(true);
  expect(planProjectGroupClear([fnk], "FNK", owner)).toEqual({
    ok: true,
    value: fnk,
  });
  expect(planProjectGroupClear([fnk], "NONE", owner)).toMatchObject({
    ok: false,
    error: { code: "not_found" },
  });
});

test("a group has a valid name, two or more known projects, and a project is in at most one group", () => {
  for (const name of ["", "-x", "a b", "x/y", "x".repeat(33), "组\n"])
    expect(validateProjectGroupName(name).ok, name).toBe(false);
  for (const name of ["FNK", "fnk-2", "客户A", "a.b_c"])
    expect(validateProjectGroupName(name).ok, name).toBe(true);
  expect(
    planProjectGroupSet([], { name: "FNK", projects: [a] }, known, owner).ok,
  ).toBe(false);
  expect(
    planProjectGroupSet(
      [],
      { name: "FNK", projects: [a, "nope"] },
      known,
      owner,
    ),
  ).toMatchObject({ ok: false, error: { message: "项目不存在：nope" } });
  // c may not join while it is in another group; FNK may be reset in place.
  const other = { ...fnk, name: "OTHER", projects: [c, "p-d" as ProjectId] };
  expect(
    planProjectGroupSet(
      [fnk, other],
      { name: "FNK", projects: [a, c] },
      known,
      owner,
    ),
  ).toMatchObject({ ok: false });
  expect(
    planProjectGroupSet(
      [fnk, other],
      { name: "FNK", projects: [a, b] },
      known,
      owner,
    ).ok,
  ).toBe(true);
});

test("only an active standing PM Office or Ops holds the group read tools, and they are standing-only", () => {
  expect(holdsGroupReadTools(standing())).toBe(true);
  expect(holdsGroupReadTools(standing({ standing_mode: "ops" }))).toBe(true);
  for (const other of [
    standing({ standing_mode: undefined }),
    standing({ status: "released" as never }),
    standing({ role_id: "host_ops" }),
    standing({ scope: "work_item" as never, standing_mode: undefined }),
    standing({
      scope: "work_item" as never,
      role_id: "coder",
      standing_mode: undefined,
    }),
    undefined,
  ])
    expect(holdsGroupReadTools(other), JSON.stringify(other)).toBe(false);
  for (const tool of GROUP_READ_TOOLS) {
    expect(STANDING_ROLE_TOOLS).toContain(tool);
    expect(STANDING_ONLY_TOOLS).toContain(tool);
  }
});

test("same-group cards are readable, sensitive ones only as a summary; any other project is not", () => {
  const card = (project: ProjectId, sensitive?: boolean) => ({
    project_id: project,
    ...(sensitive ? { sensitive } : {}),
  });
  const access = (patch: Partial<Parameters<typeof groupCardReadAccess>[0]>) =>
    groupCardReadAccess({
      assignment: standing(),
      own_project: a,
      group: fnk,
      target_project: b,
      card: card(b),
      ...patch,
    });
  expect(access({})).toBe("full");
  expect(access({ card: card(b, true) })).toBe("summary");
  expect(access({ group: undefined })).toBe("none");
  expect(access({ target_project: c, card: card(c) })).toBe("none");
  expect(access({ target_project: a, card: card(a) })).toBe("none");
  expect(access({ card: card(c) })).toBe("none");
  expect(access({ card: undefined })).toBe("none");
  expect(access({ own_project: c })).toBe("none");
  expect(access({ assignment: standing({ role_id: "coder" }) })).toBe("none");
});

test("the group read state is what the peer's standing PM sees; non-PM readers see nothing", () => {
  const open = { id: "C-1", project_id: b } as Card;
  const secret = { id: "C-2", project_id: b, sensitive: true } as Card;
  const decision = {
    id: "Q-1",
    card_id: "C-1",
    affected_cards: ["C-2"],
    affected_work_items: [],
  } as unknown as Decision;
  const entry = (id: string, more: Partial<TimelineEntry> = {}) =>
    ({ id, card_id: "C-1", event_seq: 1, body: id, ...more }) as TimelineEntry;
  const state = {
    project_id: b,
    project_preferences: [],
    cards: [open, secret],
    work_items: [],
    assignments: [],
    runs: [],
    deliveries: [],
    reviews: [],
    decisions: [decision],
    human_actions: [],
    timeline: [
      entry("C-1#1"),
      entry("C-1#2", { decision_id: "Q-1" as never }),
      entry("C-2#1", { card_id: "C-2" as never }),
    ],
    attachments: [],
    events: [],
    roles: [],
    machines: [],
    cursors: [],
  } as unknown as CommandState;
  const seen = groupReadState(state, standing());
  expect(seen.timeline.map((e) => e.id)).toEqual(["C-1#1"]);
  expect(seen.decisions).toEqual([]);
  const none = groupReadState(state, standing({ role_id: "coder" }));
  expect([none.timeline, none.decisions, none.cards]).toEqual([[], [], []]);
});
