import {
  type CommandEffect,
  type CommandState,
  type Employee,
  type Event,
  editComment,
  postComment,
  type TimelineEntry,
} from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  assignment,
  fixture,
  human,
  id,
  now,
  ports,
  value,
} from "../../domain/src/commands/test-fixtures.js";
import { routeEvent } from "./route.js";
import type { RouteResult } from "./types.js";

const employee: Employee = {
  id: id("employee", 1),
  name: "赵云",
  title: "开发",
  bio: "",
  avatar: null,
  role_id: "coder",
  launch_profile_ref: null,
  status: "active",
  created_at: now,
  updated_at: now,
};
const card_id = id("card", 1);

/**
 * A small dispatcher: applies each effect like the store (a known timeline id
 * is replaced), routes its event and keeps the inbox rows by event, as the
 * notifications table does.
 */
function harness() {
  const p = ports();
  let state: CommandState = {
    ...fixture(),
    employees: [employee],
    assignments: fixture().assignments.map((a) =>
      a.id === "A-1" ? { ...a, employee_id: employee.id } : a,
    ),
  };
  const inbox: { event_id: string; recipient: unknown; kind: string }[] = [];
  const commit = (effect: CommandEffect<unknown>) => {
    const ids = new Set(effect.timeline.map((e) => e.id));
    state = {
      ...state,
      events: [...state.events, ...effect.events],
      timeline: [
        ...state.timeline.filter((e) => !ids.has(e.id)),
        ...effect.timeline,
      ],
    };
    const event = effect.events[0] as Event;
    const routed = routeEvent({
      event,
      snapshot: state,
      notified: (event_ids) =>
        inbox.filter((row) =>
          event_ids.includes(row.event_id as never),
        ) as never,
    });
    for (const n of routed.notifications)
      inbox.push({
        event_id: n.event_id,
        recipient: n.recipient,
        kind: n.kind,
      });
    return routed;
  };
  return {
    p,
    get state() {
      return state;
    },
    set state(next: CommandState) {
      state = next;
    },
    post(body: string, work_item_id?: string) {
      const effect = value(
        postComment(
          state,
          human,
          {
            card_id,
            body,
            ...(work_item_id ? { work_item_id: work_item_id as never } : {}),
          },
          p,
        ),
      );
      return { entry: effect.data as TimelineEntry, routed: commit(effect) };
    },
    edit(entry: TimelineEntry, body: string) {
      return commit(
        value(
          editComment(state, human, { card_id, entry_id: entry.id, body }, p),
        ),
      );
    },
  };
}
const rows = (routed: RouteResult) =>
  routed.notifications.map((n) => [
    n.recipient.kind === "assignment"
      ? n.recipient.assignment_id
      : n.recipient.kind,
    n.rule,
  ]);

test("new mentions wake by the comment rules; earlier recipients hear once of the edit; nobody twice", () => {
  const h = harness();
  const { entry, routed } = h.post("请看一下");
  // A card comment without a mention goes to PM Ops.
  expect(rows(routed)).toEqual([
    ["pm_ops", "6.4/card comment without mention"],
  ]);

  // Employee name: the unique Assignment of 赵云 on this card is woken.
  expect(rows(h.edit(entry, "请 @赵云 看一下"))).toEqual([
    ["pm_ops", "C-994/comment edited"],
    ["A-1", "6.5/single assignment for the employee"],
  ]);
  // Role and A-id: newly added ones are woken; 赵云 (already notified) only
  // hears of the edit once, never a second mention.
  expect(rows(h.edit(entry, "请 @赵云、@reviewer 和 @A-3 看一下"))).toEqual([
    ["pm_ops", "C-994/comment edited"],
    ["A-1", "C-994/comment edited"],
    ["A-2", "6.5/single assignment for the role"],
    ["A-3", "6.5/explicit assignment or work item"],
  ]);
  // Text only: every earlier recipient once; removed mentions withdraw nothing.
  const textOnly = h.edit(entry, "改成明天看");
  expect(rows(textOnly)).toEqual([
    ["pm_ops", "C-994/comment edited"],
    ["A-1", "C-994/comment edited"],
    ["A-2", "C-994/comment edited"],
    ["A-3", "C-994/comment edited"],
  ]);
  expect(textOnly.problems).toEqual([]);
  // Writing the removed mentions again repeats no mention notification.
  expect(
    rows(h.edit(entry, "@赵云 @REVIEWER @a-3 明天看")).every(
      ([, rule]) => rule === "C-994/comment edited",
    ),
  ).toBe(true);
  // The latest edit event carries the full new text for its recipients.
  const last = h.state.events.at(-1);
  expect(last?.type).toBe("comment_edited");
  expect(last?.payload).toMatchObject({ body: "@赵云 @REVIEWER @a-3 明天看" });
});

test("an ambiguous role added by an edit is still refused, with no broadcast", () => {
  const h = harness();
  const { entry } = h.post("请看一下");
  // `pm` has a work-item Assignment and the standing PM on this card.
  const routed = h.edit(entry, "请 @pm 看一下");
  expect(rows(routed)).toEqual([["pm_ops", "C-994/comment edited"]]);
  expect(routed.problems).toEqual([
    expect.objectContaining({
      rule: "6.5/several assignments for the role",
      code: "ambiguous_role_mention",
    }),
  ]);
});

test("an inactive earlier recipient is skipped; the work item's owner keeps the work item", () => {
  const h = harness();
  const { entry, routed } = h.post("构建失败了", "W-1");
  expect(rows(routed)).toEqual([["A-1", "6.4/work-item comment"]]);
  const edited = h.edit(entry, "构建失败了，日志见附件");
  expect(edited.notifications).toEqual([
    expect.objectContaining({
      recipient: { kind: "assignment", assignment_id: "A-1" },
      kind: "comment",
      work_item_id: "W-1",
      rule: "C-994/comment edited",
    }),
  ]);
  h.state = {
    ...h.state,
    assignments: h.state.assignments.map((a) =>
      a.id === "A-1" ? { ...assignment(), status: "released" as const } : a,
    ),
  };
  expect(h.edit(entry, "构建已恢复").notifications).toEqual([]);
});

test("a comment edited before its post was routed still routes the post with its original mentions", () => {
  const p = ports();
  const base: CommandState = {
    ...fixture(),
    employees: [employee],
    assignments: fixture().assignments.map((a) =>
      a.id === "A-1" ? { ...a, employee_id: employee.id } : a,
    ),
  };
  const posted = value(
    postComment(base, human, { card_id, body: "@A-2 请看" }, p),
  );
  const s1 = {
    ...base,
    events: [...base.events, ...posted.events],
    timeline: [...base.timeline, ...posted.timeline],
  };
  const entry = posted.data as TimelineEntry;
  const edited = value(
    editComment(
      s1,
      human,
      { card_id, entry_id: entry.id, body: "@A-3 请看" },
      p,
    ),
  );
  const s2 = {
    ...s1,
    events: [...s1.events, ...edited.events],
    timeline: [...edited.timeline],
  };
  const original = routeEvent({
    event: posted.events[0] as Event,
    snapshot: s2,
  });
  expect(rows(original)).toEqual([
    ["A-2", "6.5/explicit assignment or work item"],
  ]);
});
