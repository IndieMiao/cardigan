import { expect, test } from "vitest";
import {
  GIT_IDENTITY_CLEARED_EVENT,
  GIT_IDENTITY_CLEARED_LIMITS,
  type GitIdentityCleanup,
  recordGitIdentityCleanup,
} from "../index.js";
import { mergeFixture } from "./merge/test-fixtures.js";
import { human } from "./test-fixtures.js";

// C-888: the host reports commit identity keys it removed from a shared clone.

const system = { kind: "system" as const, project_id: human.project_id };
const leftovers = [
  { key: "user.name", value: "后裔·森" },
  { key: "user.email", value: "A-806@cardigan.invalid" },
];

const record = (
  f: ReturnType<typeof mergeFixture>,
  p: Partial<GitIdentityCleanup> = {},
  actor: Parameters<typeof recordGitIdentityCleanup>[1] = system,
) => {
  const result = recordGitIdentityCleanup(
    f.state,
    actor,
    { assignment_id: f.coder.id, entries: leftovers, ...p },
    f.io,
  );
  return result.ok ? f.commit(result) : result.error;
};
const findings = (f: ReturnType<typeof mergeFixture>) =>
  f.state.events.filter((e) => e.type === GIT_IDENTITY_CLEARED_EVENT);

test("system records each cleanup on the Assignment's card with the removed values", () => {
  const f = mergeFixture();
  const before = f.state.cards.find((c) => c.id === f.card.id);
  expect(record(f)).toBe(true);
  const [event] = findings(f);
  expect(event).toMatchObject({
    card_id: f.card.id,
    actor: system,
    payload: {
      assignment_id: f.coder.id,
      work_item_id: f.coder.work_item_id,
      machine_id: f.coder.machine_id,
      entries: leftovers,
    },
  });
  const entry = f.state.timeline.find((t) => t.event_seq === event?.seq);
  expect(entry).toMatchObject({ type: "system", card_id: f.card.id });
  expect(entry?.body).toContain('user.name="后裔·森"');
  expect(entry?.body).toContain('user.email="A-806@cardigan.invalid"');
  // A finding, not a transition: the card and its work are unchanged.
  expect(f.state.cards.find((c) => c.id === f.card.id)).toEqual(before);
  // A later leftover is a new removal and is recorded again.
  expect(record(f)).toBe(true);
  expect(findings(f)).toHaveLength(2);
});

test("only the system records it, and only bounded identity keys of a work-item Assignment", () => {
  const f = mergeFixture();
  for (const actor of [human, f.actor(f.coder), f.actor(f.pm)])
    expect(record(f, {}, actor)).toMatchObject({ code: "unauthorized" });
  for (const entries of [
    [],
    [{ key: "user.signingkey", value: "x" }],
    [{ key: "remote.origin.url", value: "x" }],
    [
      {
        key: "user.name",
        value: "x".repeat(GIT_IDENTITY_CLEARED_LIMITS.value + 1),
      },
    ],
    Array.from({ length: GIT_IDENTITY_CLEARED_LIMITS.entries + 1 }, () => ({
      key: "user.name",
      value: "x",
    })),
  ])
    expect(record(f, { entries })).toMatchObject({ code: "validation_failed" });
  expect(
    record(f, {
      assignment_id: "A-999" as GitIdentityCleanup["assignment_id"],
    }),
  ).toMatchObject({
    code: "not_found",
  });
  expect(findings(f)).toHaveLength(0);
});
