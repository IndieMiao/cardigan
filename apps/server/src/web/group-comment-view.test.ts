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
} from "../../../../packages/domain/src/commands/test-fixtures.js";
import { cardDetail } from "./read.js";

/**
 * C-1108: on the Workbench card page a same-group PM's comment shows its
 * source project and speaker, never as this project's 系统 or a person here.
 */
test("the timeline shows a cross-project comment's source project and speaker", () => {
  const base = fixture();
  const office = {
    id: "A-5",
    scope: "standing",
    role_id: "pm",
    standing_mode: "office",
    role_version: 1,
    status: "active",
    runtime_state: "idle",
    runtime_ref: null,
    machine_id: "local",
    mcp_token_id: "t-A-5",
    created_at: now,
  } as Assignment;
  const state: CommandState = {
    ...base,
    assignments: [...base.assignments, office],
  };
  const source = "p-source" as ProjectId;
  const result = recordGroupComment(
    state,
    { kind: "system", project_id: state.project_id },
    {
      writer: {
        // Also an A-1 in its own project; it must not read as this A-1.
        assignment: { ...office, id: "A-1" as never },
        project_id: source,
        project_code: "FNKA",
        group: { projects: [source, state.project_id] },
        employee_name: "王熙凤",
      },
      card_id: "C-1" as CardId,
      body: "接口改好了",
      mentions: ["pm_office"],
    },
    ports(),
  );
  if (!result.ok) throw new Error(result.error.message);
  const detail = cardDetail(apply(state, result.value), "C-1" as CardId);
  const entry = detail?.timeline.find((e) => e.body === "接口改好了");
  expect(entry).toMatchObject({
    type: "comment",
    author: "system",
    author_display: "FNKA · 王熙凤（PM Office）",
    employee: null,
    member: null,
    group_source: { project_code: "FNKA", assignment_id: "FNKA-A-1" },
  });
});
