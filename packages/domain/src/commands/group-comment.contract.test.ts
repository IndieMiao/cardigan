import { expect, test } from "vitest";
import { entryAuthorView, eventGroupSource } from "../author-view.js";
import type { Assignment, TimelineEntry } from "../entities.js";
import type { CardId, ProjectId } from "../ids.js";
import {
  GROUP_COMMENT_TOOL,
  GROUP_TOOLS,
  isGroupTool,
  type ProjectGroup,
} from "../project-group.js";
import { STANDING_ONLY_TOOLS, STANDING_ROLE_TOOLS } from "../role.js";
import type { CommandState } from "./core.js";
import { type GroupCommentInput, recordGroupComment } from "./group-comment.js";
import { actor, fixture, now, ports } from "./test-fixtures.js";

/**
 * C-1108 contract: a standing PM Office/Ops of one project leaves a comment
 * on a card of another project in its group. Only the system writes it into
 * the target project; it reaches only that project's PM Office or PM Ops,
 * shows the source project and the speaker, and changes nothing else.
 */
const source = "p-source" as ProjectId;
const outside = "p-outside" as ProjectId;

const standing = (
  id: string,
  mode: "office" | "ops" | undefined,
  patch: Record<string, unknown> = {},
) =>
  ({
    id,
    scope: "standing",
    role_id: "pm",
    ...(mode ? { standing_mode: mode } : {}),
    role_version: 1,
    status: "active",
    runtime_state: "idle",
    runtime_ref: null,
    machine_id: "local",
    mcp_token_id: `t-${id}`,
    employee_id: "E-7",
    created_at: now,
    ...patch,
  }) as Assignment;

/** The target project: the shared fixture plus its own PM Office and Ops. */
function target(): CommandState {
  const state = fixture();
  return {
    ...state,
    assignments: [
      ...state.assignments,
      standing("A-5", "office"),
      standing("A-6", "ops"),
    ],
  };
}

const group = (state: CommandState): ProjectGroup => ({
  name: "FNK",
  projects: [source, state.project_id].sort(),
  updated_at: now,
  updated_by: null,
});

const input = (
  state: CommandState,
  patch: Partial<GroupCommentInput> = {},
  writer: Partial<GroupCommentInput["writer"]> = {},
): GroupCommentInput => ({
  writer: {
    // The speaker's Assignment id may equal one of the target's (A-1 here).
    assignment: standing("A-1", "office"),
    project_id: source,
    project_code: "FNKA",
    group: group(state),
    employee_name: "王熙凤",
    ...writer,
  },
  card_id: "C-1" as CardId,
  body: "接口按 C-5 的约定改好了，W-2 也过了，@A-2 看一下",
  mentions: ["pm_office"],
  ...patch,
});

const system = (state: CommandState) => ({
  kind: "system" as const,
  project_id: state.project_id,
});

test("a same-group PM's comment lands on the target card, names the source and reaches only the named PM", () => {
  const state = target();
  const result = recordGroupComment(
    state,
    system(state),
    input(state, {
      mentions: ["pm_office", "pm_ops", "pm_office"],
      source_card_id: "C-5" as CardId,
    }),
    ports(),
  );
  if (!result.ok) throw new Error(result.error.message);
  const { changes, events, timeline } = result.value;
  // Nothing but this one comment: no card, work item, Run or decision.
  expect(changes).toEqual([]);
  expect(events.map((e) => [e.type, e.card_id, e.actor])).toEqual([
    ["comment_posted", "C-1", system(state)],
  ]);
  const entry = timeline[0] as TimelineEntry;
  expect(timeline).toHaveLength(1);
  expect(entry).toMatchObject({
    type: "comment",
    card_id: "C-1",
    author: "system",
    refs: [],
    // Only the target project's own Office and Ops, by their `@A-n`.
    mentions: ["@A-5", "@A-6"],
    group_source: {
      project_id: source,
      project_code: "FNKA",
      assignment_id: "FNKA-A-1",
      standing_mode: "office",
      employee_id: "E-7",
      employee_name: "王熙凤",
      source_card_id: "FNKA-C-5",
    },
    // The speaker's short numbers become its own full numbers, so neither
    // a card nor an `@A-2` reads as one of the target project.
    body: "接口按 FNKA-C-5 的约定改好了，FNKA-W-2 也过了，@FNKA-A-2 看一下",
  });
  expect(entryAuthorView(state, entry).author_display).toBe(
    "FNKA · 王熙凤（PM Office）",
  );
  expect(
    entryAuthorView(state, {
      ...entry,
      group_source: {
        ...(entry.group_source as NonNullable<TimelineEntry["group_source"]>),
        employee_name: null,
        standing_mode: "ops",
      },
    }).author_display,
  ).toBe("FNKA · PM Ops");
  expect(eventGroupSource(events[0] as never)).toEqual(entry.group_source);
});

test("only an active standing PM Office or Ops of a same-group project may comment", () => {
  const state = target();
  const refused = (writer: Partial<GroupCommentInput["writer"]>) =>
    recordGroupComment(state, system(state), input(state, {}, writer), ports());
  for (const writer of [
    { assignment: standing("A-1", undefined) },
    { assignment: standing("A-1", "office", { status: "released" }) },
    { assignment: standing("A-1", "office", { role_id: "host_ops" }) },
    {
      assignment: {
        ...standing("A-1", undefined),
        scope: "work_item",
        work_item_id: "W-1",
      } as Assignment,
    },
    {
      assignment: {
        ...standing("A-1", undefined, { role_id: "coder" }),
        scope: "work_item",
        work_item_id: "W-1",
      } as Assignment,
    },
    // Not in a group, in another group, or the target's own project.
    { group: undefined },
    {
      group: {
        name: "OTHER",
        projects: [source, outside],
        updated_at: now,
        updated_by: null,
      },
    },
    { project_id: state.project_id },
  ]) {
    const result = refused(writer);
    expect(result.ok, JSON.stringify(writer)).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("unauthorized");
  }
  expect(refused({ project_code: "" })).toMatchObject({
    ok: false,
    error: { code: "validation_failed" },
  });
});

test("a sensitive or missing card, a blank body and a reply from another card are refused", () => {
  const state = target();
  const sensitive = {
    ...state,
    cards: state.cards.map((c) =>
      c.id === "C-1" ? { ...c, sensitive: true } : c,
    ),
  };
  expect(
    recordGroupComment(sensitive, system(state), input(state), ports()),
  ).toMatchObject({
    ok: false,
    error: { code: "unauthorized", message: expect.stringContaining("敏感") },
  });
  expect(
    recordGroupComment(
      state,
      system(state),
      input(state, { card_id: "C-99" as CardId }),
      ports(),
    ),
  ).toMatchObject({ ok: false, error: { code: "not_found" } });
  expect(
    recordGroupComment(
      state,
      system(state),
      input(state, { body: "  " }),
      ports(),
    ),
  ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
  const withEntries: CommandState = {
    ...state,
    timeline: [
      {
        id: "C-2#1" as never,
        short_id: "C-2#1" as never,
        card_id: "C-2" as CardId,
        event_seq: 1,
        type: "comment",
        author: "human",
        body: "other card",
        refs: [],
        mentions: [],
        retracted: false,
        created_at: now,
      },
      {
        id: "C-1#1" as never,
        short_id: "C-1#1" as never,
        card_id: "C-1" as CardId,
        event_seq: 1,
        type: "comment",
        author: "human",
        body: "this card",
        refs: [],
        mentions: [],
        retracted: false,
        created_at: now,
      },
    ],
  };
  expect(
    recordGroupComment(
      withEntries,
      system(state),
      input(state, { reply_to: "C-2#1" as never }),
      ports(),
    ),
  ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
  const reply = recordGroupComment(
    withEntries,
    system(state),
    input(state, { reply_to: "C-1#1" as never }),
    ports(),
  );
  expect(reply.ok && reply.value.timeline[0]?.reply_to).toBe("C-1#1");
});

test("mentions name only the target's PM Office or Ops, and must name one that is on duty", () => {
  const state = target();
  for (const mentions of [[], ["coder"], ["A-1"], ["pm"]] as never[])
    expect(
      recordGroupComment(
        state,
        system(state),
        input(state, { mentions }),
        ports(),
      ),
      JSON.stringify(mentions),
    ).toMatchObject({ ok: false, error: { code: "validation_failed" } });
  const noOps = {
    ...state,
    assignments: state.assignments.map((a) =>
      a.id === "A-6" ? ({ ...a, status: "released" } as Assignment) : a,
    ),
  };
  expect(
    recordGroupComment(
      noOps,
      system(state),
      input(state, { mentions: ["pm_ops"] }),
      ports(),
    ),
  ).toMatchObject({
    ok: false,
    error: { message: "对方项目没有在岗的 PM Ops" },
  });
});

test("only the system writes it; an Assignment or a person calling the command is refused", () => {
  const state = target();
  for (const who of [
    actor(1),
    actor(4, "pm"),
    { kind: "system" as const, project_id: source },
  ])
    expect(
      recordGroupComment(state, who as never, input(state), ports()).ok,
      JSON.stringify(who),
    ).toBe(false);
});

test("the comment tool is a standing PM Office/Ops tool like the group reads", () => {
  expect(GROUP_TOOLS).toContain(GROUP_COMMENT_TOOL);
  expect(isGroupTool(GROUP_COMMENT_TOOL)).toBe(true);
  expect(isGroupTool("post_comment")).toBe(false);
  expect(STANDING_ROLE_TOOLS).toContain(GROUP_COMMENT_TOOL);
  expect(STANDING_ONLY_TOOLS).toContain(GROUP_COMMENT_TOOL);
});
