import {
  type Assignment,
  createCard,
  OFFICE_HANDED_TO_OPS,
  OFFICE_HANDOFF_STARTED,
  type ProjectId,
} from "@cardigan/domain";
import { defaultRoleDefinition } from "@cardigan/roles";
import { writeRole } from "@cardigan/store";
import { afterEach, beforeEach, expect, test } from "vitest";
import { dispatchFixture } from "../test-support/dispatch.js";
import { standingResolver } from "./assembly.js";
import { notificationOwner, routeProjectEvents } from "./dispatch-inbox.js";
import { runSystemRules } from "./system-rules.js";

const HANDOFF_MS = 5 * 60_000;
let f: ReturnType<typeof dispatchFixture>;

function standing(standing_mode: "office" | "ops", external: boolean) {
  return f.store.uow.run((tx) => {
    const a: Assignment = {
      id: tx.ids.next(f.project, "assignment"),
      scope: "standing",
      standing_mode,
      role_id: "pm",
      role_version: 1,
      status: "active",
      runtime_state: "not_provisioned",
      runtime_ref: null,
      machine_id: "local",
      mcp_token_id: `${f.project}-${standing_mode}`,
      created_at: f.clock.now(),
      ...(external ? { external: true } : {}),
    };
    tx.assignments.put(f.project, a);
    return a;
  });
}

beforeEach(() => {
  f = dispatchFixture();
  f.store.uow.run((tx) =>
    writeRole(
      tx,
      f.project,
      {
        ...defaultRoleDefinition("pm", {
          harness: "pi",
          launch_profile_ref: "fixture",
        }),
        version: 1,
        core_prompt: "Fixture",
        worktree: "none" as const,
      },
      { mode: "add" },
    ),
  );
});
afterEach(() => f.close());

const story = () =>
  f.apply((s, a, p) =>
    createCard(
      s,
      a,
      {
        template_id: "story",
        title: "Story",
        goal: "Need",
        source: { kind: "quote", text: "Need" },
      },
      p,
    ),
  );
const tick = () => {
  runSystemRules(f.store, f.project, f.clock, undefined, undefined, {
    officeHandoffMs: HANDOFF_MS,
  });
  routeProjectEvents(f.store, f.project);
};
const events = (type: string) =>
  f.state().events.filter((e) => e.type === type);
const notes = (type: string) => {
  const ids = new Set(events(type).map((e) => e.id as string));
  return f.store
    .listNotifications({ project_id: f.project })
    .filter((n) => ids.has(n.event_id));
};

test("C-999: a story card an external Office leaves unhandled rings PM Ops once; the earlier backlog is not replayed", () => {
  standing("office", true);
  const ops = standing("ops", false);
  const old = story();
  tick();
  expect(events(OFFICE_HANDOFF_STARTED)).toHaveLength(1);
  f.advance(1_000);
  const fresh = story();
  tick();
  f.advance(HANDOFF_MS - 1);
  tick();
  expect(events(OFFICE_HANDED_TO_OPS)).toEqual([]);
  f.advance(1);
  tick();
  tick();
  f.advance(10 * HANDOFF_MS);
  tick();
  expect(events(OFFICE_HANDED_TO_OPS).map((e) => e.card_id)).toEqual([
    fresh.id,
  ]);
  const handoff = notes(OFFICE_HANDED_TO_OPS);
  expect(handoff).toMatchObject([
    { recipient: { kind: "pm_ops" }, card_id: fresh.id },
  ]);
  if (!handoff[0]) throw new Error("missing handoff note");
  expect(
    notificationOwner(handoff[0], f.state(), standingResolver(f.store)),
  ).toBe(ops.id);
  expect(
    f
      .state()
      .timeline.filter(
        (t) => t.card_id === old.id && t.body.includes("PM Office 未响应"),
      ),
  ).toEqual([]);
});

test("C-999: a resident Office keeps today's behaviour", () => {
  standing("office", false);
  standing("ops", false);
  tick();
  story();
  tick();
  f.advance(10 * HANDOFF_MS);
  tick();
  expect(events(OFFICE_HANDOFF_STARTED)).toEqual([]);
  expect(events(OFFICE_HANDED_TO_OPS)).toEqual([]);
});
