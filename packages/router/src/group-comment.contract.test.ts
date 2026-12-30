import {
  type Assignment,
  type CardId,
  type CommandState,
  type ProjectId,
  recordGroupComment,
} from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  apply,
  fixture,
  now,
  ports,
} from "../../domain/src/commands/test-fixtures.js";
import { routeEvent } from "./route.js";

/**
 * C-1108: a same-group PM's comment reaches the target project's PM Office
 * or PM Ops it names, as an ordinary `@A-n` mention does, and nobody else
 * there: not the card's own workers, even when the body names them.
 */
const source = "p-source" as ProjectId;

const standing = (id: string, mode: "office" | "ops") =>
  ({
    id,
    scope: "standing",
    role_id: "pm",
    standing_mode: mode,
    role_version: 1,
    status: "active",
    runtime_state: "idle",
    runtime_ref: null,
    machine_id: "local",
    mcp_token_id: `t-${id}`,
    created_at: now,
  }) as Assignment;

function post(mentions: readonly ("pm_office" | "pm_ops")[]) {
  const base = fixture();
  const state: CommandState = {
    ...base,
    assignments: [
      ...base.assignments,
      standing("A-5", "office"),
      standing("A-6", "ops"),
    ],
  };
  const result = recordGroupComment(
    state,
    { kind: "system", project_id: state.project_id },
    {
      writer: {
        assignment: standing("A-9", "office"),
        project_id: source,
        project_code: "FNKA",
        group: {
          projects: [source, state.project_id],
        },
        employee_name: "王熙凤",
      },
      card_id: "C-1" as CardId,
      // Names the card's coder, reviewer and a role; none of them is woken.
      body: "@A-1 @A-2 @W-1 @coder 请看接口",
      mentions,
    },
    ports(),
  );
  if (!result.ok) throw new Error(result.error.message);
  const snapshot = apply(state, result.value);
  return routeEvent({
    event: result.value.events[0] as never,
    snapshot,
  });
}

test.each([
  [["pm_office"], ["A-5"]],
  [["pm_ops"], ["A-6"]],
  [
    ["pm_office", "pm_ops"],
    ["A-5", "A-6"],
  ],
] as const)("mentions %j reach exactly %j", (mentions, expected) => {
  const routed = post(mentions);
  expect(routed.problems).toEqual([]);
  expect(routed.notifications.map((n) => [n.recipient, n.kind])).toEqual(
    expected.map((assignment_id) => [
      { kind: "assignment", assignment_id },
      "comment",
    ]),
  );
});
