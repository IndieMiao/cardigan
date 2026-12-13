import { expect, test } from "vitest";
import {
  agentTimelineEntry,
  type CommandEffect,
  type CommandState,
  type CommentEditedPayload,
  type Employee,
  editComment,
  postComment,
  type TimelineEntry,
  type TimelineEntryId,
} from "../index.js";
import { actor, fixture, human, id, now, ports } from "./test-fixtures.js";

const employee = (name: string, n = 1): Employee => ({
  id: id("employee", n),
  name,
  title: "开发",
  bio: "",
  avatar: null,
  role_id: "coder",
  launch_profile_ref: null,
  status: "active",
  created_at: now,
  updated_at: now,
});
const card_id = id("card", 1);

/** Like the store: a timeline entry with a known id is replaced, not duplicated. */
function apply(state: CommandState, effect: CommandEffect<unknown>) {
  const ids = new Set(effect.timeline.map((e) => e.id));
  return {
    ...state,
    events: [...state.events, ...effect.events],
    timeline: [
      ...state.timeline.filter((e) => !ids.has(e.id)),
      ...effect.timeline,
    ],
  };
}

const addedOf = (effect: CommandEffect<unknown>) =>
  (effect.events[0]?.payload as unknown as CommentEditedPayload | undefined)
    ?.added_mentions;

function setup(body = "请看一下") {
  const p = ports();
  const base = { ...fixture(), employees: [employee("赵云")] };
  const posted = postComment(base, human, { card_id, body }, p);
  if (!posted.ok) throw new Error(posted.error.message);
  const entry = posted.value.data as TimelineEntry;
  return { p, state: apply(base, posted.value), entry };
}

function edit(
  state: CommandState,
  p: ReturnType<typeof ports>,
  entry_id: TimelineEntryId,
  body: string,
  who = human,
  mentions?: string[],
) {
  return editComment(
    state,
    who,
    { card_id, entry_id, body, ...(mentions ? { mentions } : {}) },
    p,
  );
}

test("INV permission: only the human edits their own comment; Agent tokens and other authors are refused", () => {
  const { p, state, entry } = setup();
  // An Agent token is refused, even for its own comment.
  const agentPosted = postComment(state, actor(), { card_id, body: "进度" }, p);
  if (!agentPosted.ok) throw new Error(agentPosted.error.message);
  const withAgent = apply(state, agentPosted.value);
  const agentEntry = agentPosted.value.data as TimelineEntry;
  for (const target of [entry.id, agentEntry.id]) {
    const result = edit(withAgent, p, target, "改过", actor());
    expect(result.ok).toBe(false);
    // No Agent tool grants it; the command also requires the human actor.
    if (!result.ok) expect(result.error.code).toBe("forbidden_tool");
  }
  // The human cannot edit an Agent's comment or a system entry.
  const system: TimelineEntry = {
    ...entry,
    id: `${card_id}#90` as TimelineEntryId,
    short_id: `${card_id}#90` as TimelineEntryId,
    type: "system",
    author: "system",
  };
  const withSystem = {
    ...withAgent,
    timeline: [...withAgent.timeline, system],
  };
  for (const target of [agentEntry.id, system.id]) {
    const result = edit(withSystem, p, target, "改过");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("unauthorized");
  }
  // A comment on another card is not found through this card.
  const other = editComment(
    withSystem,
    human,
    { card_id: id("card", 2), entry_id: entry.id, body: "改过" },
    p,
  );
  expect(other.ok).toBe(false);
  if (!other.ok) expect(other.error.code).toBe("not_found");
});

test("INV permission: structured entries keep their words", () => {
  const { p, state, entry } = setup();
  const variants: TimelineEntry[] = [
    { ...entry, type: "human_action" },
    { ...entry, type: "decision_resolved" },
    { ...entry, human_action_id: id("human_action", 1) },
    { ...entry, decision_id: id("decision", 1) },
    { ...entry, retracted: true },
  ];
  for (const variant of variants) {
    const result = edit({ ...state, timeline: [variant] }, p, entry.id, "改过");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("illegal_transition");
  }
  // Superseded by a later comment: edit the replacement instead.
  const replaced = postComment(
    state,
    human,
    { card_id, body: "新版", supersedes: entry.id },
    p,
  );
  if (!replaced.ok) throw new Error(replaced.error.message);
  const superseded = edit(apply(state, replaced.value), p, entry.id, "改过");
  expect(superseded.ok).toBe(false);
  if (!superseded.ok) expect(superseded.error.code).toBe("illegal_transition");
  // A story answer bound to the card's question checklist.
  const bound = {
    ...state,
    cards: state.cards.map((c) =>
      c.id === card_id
        ? {
            ...c,
            story: {
              question_groups: [
                {
                  id: `${card_id}#1` as TimelineEntryId,
                  questions: [
                    {
                      question: "q",
                      recommended: "r",
                      impact: "i",
                      resolution: {
                        source: "answer" as const,
                        value: "v",
                        entry_id: entry.id,
                      },
                    },
                  ],
                },
              ],
            },
          }
        : c,
    ),
  } as CommandState;
  const story = edit(bound, p, entry.id, "改过");
  expect(story.ok).toBe(false);
  if (!story.ok) expect(story.error.code).toBe("illegal_transition");
  // Unchanged text is not a new revision.
  const same = edit(state, p, entry.id, entry.body);
  expect(same.ok).toBe(false);
  if (!same.ok) expect(same.error.code).toBe("validation_failed");
});

test("INV versions: every edit keeps the original and each revision; the entry shows the latest", () => {
  const { p, state, entry } = setup("原文");
  const first = edit(state, p, entry.id, "第二版");
  if (!first.ok) throw new Error(first.error.message);
  const s1 = apply(state, first.value);
  const second = edit(s1, p, entry.id, "第三版");
  if (!second.ok) throw new Error(second.error.message);
  const s2 = apply(s1, second.value);

  const latest = s2.timeline.find((e) => e.id === entry.id) as TimelineEntry;
  expect(s2.timeline.filter((e) => e.id === entry.id)).toHaveLength(1);
  expect(latest.body).toBe("第三版");
  expect(latest.event_seq).toBe(entry.event_seq);
  expect(latest.created_at).toBe(entry.created_at);
  expect(latest.revisions?.map((r) => [r.revision, r.body, r.author])).toEqual([
    [1, "原文", "human:M-1"],
    [2, "第二版", "human:M-1"],
    [3, "第三版", "human:M-1"],
  ]);
  const events = s2.events.filter((e) => e.type === "comment_edited");
  expect(events).toHaveLength(2);
  expect(latest.revisions?.map((r) => r.event_id)).toEqual([
    state.events[0]?.id,
    events[0]?.id,
    events[1]?.id,
  ]);
  expect(latest.edited).toEqual({
    revision: 3,
    at: now,
    by: "human:M-1",
    event_seq: events[1]?.seq,
  });
  // No new timeline entry: the edit updates the comment in place.
  expect(second.value.timeline).toHaveLength(1);
  expect(second.value.changes).toEqual([]);
  // The event carries the full new text and who already heard of the comment.
  const payload = events[1]?.payload as unknown as CommentEditedPayload;
  expect(payload).toMatchObject({
    entry_id: entry.id,
    revision: 3,
    body: "第三版",
    notified_event_ids: [state.events[0]?.id, events[0]?.id],
  });
  // Agents read the latest text with the marker, not the history.
  const view = agentTimelineEntry(latest);
  expect(view).not.toHaveProperty("revisions");
  expect(view.body).toBe("第三版");
  expect(view.edited?.revision).toBe(3);
});

test("INV mentions: only mentions no earlier revision had are new, for employee names, roles and A-ids", () => {
  const { p, state, entry } = setup("@reviewer 请看");
  const steps: [string, string[]][] = [
    // Adds an employee name and an Assignment; the role was already there.
    ["@reviewer @赵云 @A-2 请看", ["@赵云", "@A-2"]],
    // Removing mentions withdraws nothing and adds nothing.
    ["请看", []],
    // Writing them again (any spelling) does not repeat the notification.
    ["@REVIEWER @赵云 @a-2 请看", []],
    // A role and an Assignment never mentioned before are new.
    ["@reviewer @赵云 @A-2 @pm @A-3 请看", ["@pm", "@A-3"]],
  ];
  let current = state;
  for (const [body, added] of steps) {
    const result = edit(current, p, entry.id, body);
    if (!result.ok) throw new Error(result.error.message);
    expect(addedOf(result.value)).toEqual(added);
    current = apply(current, result.value);
  }
  const latest = current.timeline.find((e) => e.id === entry.id);
  expect(latest?.mentions).toEqual([
    "@reviewer",
    "@赵云",
    "@A-2",
    "@pm",
    "@A-3",
  ]);
  // Explicit mentions sent by the client are parsed like a new comment's.
  const explicit = edit(current, p, entry.id, "改一下措辞", human, ["@W-1"]);
  if (!explicit.ok) throw new Error(explicit.error.message);
  expect(addedOf(explicit.value)).toEqual(["@W-1"]);
});
