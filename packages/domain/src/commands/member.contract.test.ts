import { expect, test, vi } from "vitest";
import {
  acceptInvitation,
  activateMember,
  authorView,
  completePasswordReset,
  createMember,
  deactivateMember,
  employeeTextError,
  INVITATION_UNUSABLE,
  inviteMember,
  issuePasswordReset,
  type Member,
  type MemberCommandPorts,
  parseId,
  revokeInvitation,
  transition,
  updateMember,
} from "../index.js";
import {
  actor,
  id,
  now,
  ports as projectPorts,
  value,
} from "./test-fixtures.js";

const human = { kind: "human" } as const;
const input = { name: " 所有者 ", title: " 所有者 ", role: "owner" } as const;
function ports(): MemberCommandPorts {
  const base = projectPorts();
  let n = 0;
  return {
    clock: base.clock,
    ids: {
      nextMemberId: vi.fn(() => id("member", ++n)),
      nextEventId: base.ids.nextEventId,
      nextEventSequence: vi.fn(() => base.ids.nextEventSequence("unused")),
    },
  };
}
const rejects = (result: unknown, code = "invariant_violation") =>
  expect(result).toMatchObject({ ok: false, error: { code } });

test("global owner lifecycle preserves exactly one active owner, identity and audit", () => {
  const p = ports();
  const first = value(createMember([], human, input, p));
  expect(first.data).toEqual({
    id: "M-1",
    name: "所有者",
    title: "所有者",
    role: "owner",
    status: "active",
    avatar: null,
    created_at: now,
    updated_at: now,
  });
  expect(first.events[0]).toMatchObject({
    type: "member_created",
    actor: human,
    payload: { member: first.data },
  });
  expect(first.data).not.toHaveProperty("project_id");
  rejects(createMember([first.data], human, input, p));
  rejects(deactivateMember([first.data], human, first.data.id, p));
  expect(p.ids.nextMemberId).toHaveBeenCalledTimes(1);
  expect(p.ids.nextEventSequence).toHaveBeenCalledTimes(1);
  const updated = value(
    updateMember(
      [first.data],
      human,
      first.data.id,
      { name: "　邵杰　", avatar: "library:liu-bei" },
      p,
    ),
  );
  expect(updated.data).toEqual({
    ...first.data,
    name: "邵杰",
    avatar: "library:liu-bei",
  });
  expect(updated.events[0]).toMatchObject({
    type: "member_updated",
    actor: human,
    payload: { member: updated.data },
  });
  expect(
    value(activateMember([updated.data], human, first.data.id, p)).events,
  ).toEqual([]);
  const inactive: Member = {
    ...first.data,
    id: id("member", 2),
    status: "inactive",
  };
  rejects(activateMember([updated.data, inactive], human, inactive.id, p));
  expect(
    value(deactivateMember([updated.data, inactive], human, inactive.id, p))
      .events,
  ).toEqual([]);
  // The recovery command can restore the invariant in an uninitialized legacy snapshot.
  expect(
    value(activateMember([inactive], human, inactive.id, p)).data.status,
  ).toBe("active");
  expect(transition("member", "active", "delete").ok).toBe(false);
  expect(parseId("member", "M-01").ok).toBe(false);
  expect(first.data.name).toBe("所有者");
});

test("all member mutations reject assignment and system actors without allocating or emitting", () => {
  const member = value(createMember([], human, input, ports())).data;
  for (const caller of [
    actor(),
    actor(2, "pm"),
    { kind: "system", project_id: "p" } as const,
  ]) {
    const p = ports();
    for (const result of [
      createMember([], caller, input, p),
      updateMember([member], caller, member.id, { name: "Changed" }, p),
      deactivateMember([member], caller, member.id, p),
      activateMember([member], caller, member.id, p),
    ])
      rejects(result, "forbidden_tool");
    expect(p.ids.nextMemberId).not.toHaveBeenCalled();
    expect(p.ids.nextEventSequence).not.toHaveBeenCalled();
  }
});

test("roles are owner, member or observer and immutable fields stay closed", () => {
  const p = ports();
  for (const role of ["approver", "admin", ""] as const) {
    rejects(
      createMember([], human, { ...input, role: role as "owner" }, p),
      "validation_failed",
    );
  }
  const member = value(createMember([], human, input, p)).data;
  for (const patch of [
    { status: "inactive" },
    { id: "M-2" },
    { created_at: "changed" },
  ]) {
    rejects(
      updateMember(
        [member],
        human,
        member.id,
        { name: "Changed", ...patch },
        p,
      ),
      "validation_failed",
    );
  }
});

test("exactly one active owner: no second owner, no demoting or deactivating the only one", () => {
  const p = ports();
  const owner = value(createMember([], human, input, p)).data;
  const staff = value(
    createMember(
      [owner],
      human,
      { name: "张三", title: "成员", role: "member", login: "Zhang.San" },
      p,
    ),
  ).data;
  expect(staff).toMatchObject({ role: "member", login: "zhang.san" });
  const members = [owner, staff];
  // A second owner, by creation or by promotion, is refused.
  rejects(createMember(members, human, input, p));
  rejects(updateMember(members, human, staff.id, { role: "owner" }, p));
  // The only owner cannot be demoted or deactivated.
  rejects(updateMember(members, human, owner.id, { role: "member" }, p));
  rejects(updateMember(members, human, owner.id, { role: "observer" }, p));
  rejects(deactivateMember(members, human, owner.id, p));
  // A member's role can move between member and observer.
  const demoted = value(
    updateMember(members, human, staff.id, { role: "observer" }, p),
  );
  expect(demoted.data.role).toBe("observer");
  expect(demoted.events[0]).toMatchObject({
    type: "member_updated",
    payload: { previous_role: "member" },
  });
  // Non-owners can be deactivated; the event records the cleanup.
  const off = value(
    deactivateMember(members, human, staff.id, p, {
      revoked_sessions: 2,
      voided_invitations: ["INV-3"],
    }),
  );
  expect(off.data.status).toBe("inactive");
  expect(off.events[0]).toMatchObject({
    type: "member_deactivated",
    actor: { kind: "human", member_id: owner.id },
    payload: { revoked_sessions: 2, voided_invitations: ["INV-3"] },
  });
});

test("logins are validated, lowercased and unique", () => {
  const p = ports();
  const owner = value(
    createMember([], human, { ...input, login: "owner" }, p),
  ).data;
  for (const login of ["ab", "a".repeat(33), "has space", "名字", "a/b"])
    rejects(
      createMember(
        [owner],
        human,
        { name: "甲", title: "成员", role: "member", login },
        p,
      ),
      "validation_failed",
    );
  rejects(
    createMember(
      [owner],
      human,
      { name: "甲", title: "成员", role: "member", login: "OWNER" },
      p,
    ),
    "validation_failed",
  );
  expect(
    value(updateMember([owner], human, owner.id, { login: "Boss_1" }, p)).data
      .login,
  ).toBe("boss_1");
});

test("only the administrator manages members", () => {
  const p = ports();
  const owner = value(createMember([], human, input, p)).data;
  const staff = value(
    createMember(
      [owner],
      human,
      { name: "张三", title: "成员", role: "member", login: "zhangsan" },
      p,
    ),
  ).data;
  const members = [owner, staff];
  const asStaff = { kind: "human", member_id: staff.id } as const;
  const unknown = { kind: "human", member_id: null } as unknown as {
    kind: "human";
  };
  for (const caller of [asStaff, unknown]) {
    for (const result of [
      createMember(
        members,
        caller,
        { name: "乙", title: "成员", role: "member" },
        p,
      ),
      updateMember(members, caller, staff.id, { role: "observer" }, p),
      deactivateMember(members, caller, staff.id, p),
      activateMember(members, caller, staff.id, p),
      inviteMember(members, caller, "INV-1", { role: "member" }, p),
      issuePasswordReset(members, caller, "INV-1", staff.id, {}, p),
    ])
      rejects(result, "forbidden_tool");
  }
  const asOwner = { kind: "human", member_id: owner.id } as const;
  expect(
    value(inviteMember(members, asOwner, "INV-1", { role: "member" }, p)).data
      .created_by,
  ).toBe(owner.id);
});

test("invitations are one-time, expire, can be revoked and fail alike", () => {
  const p = ports();
  const owner = value(createMember([], human, input, p)).data;
  const issued = value(
    inviteMember([owner], human, "INV-1", { role: "observer", hours: 1 }, p),
  );
  expect(issued.data).toMatchObject({
    id: "INV-1",
    kind: "invite",
    role: "observer",
    expires_at: new Date(Date.parse(now) + 3_600_000).toISOString(),
    used_at: null,
    revoked_at: null,
    created_by: owner.id,
  });
  expect(issued.events[0]).toMatchObject({ type: "member_invited" });
  expect(JSON.stringify(issued.events)).not.toMatch(/token|hash|password/);
  for (const hours of [0, 169, 1.5])
    rejects(
      inviteMember([owner], human, "INV-2", { role: "member", hours }, p),
      "validation_failed",
    );
  rejects(
    inviteMember([owner], human, "INV-2", { role: "owner" as "member" }, p),
    "validation_failed",
  );
  rejects(
    inviteMember([owner], human, "bad", { role: "member" }, p),
    "validation_failed",
  );

  const accepted = value(
    acceptInvitation([owner], issued.data, { name: "李四", login: "Li.Si" }, p),
  );
  const created = accepted.members[0] as Member;
  expect(created).toMatchObject({
    role: "observer",
    login: "li.si",
    status: "active",
    title: "观察者",
  });
  expect(accepted.data).toMatchObject({
    used_at: now,
    member_id: created.id,
  });
  expect(accepted.events.map((event) => event.type)).toEqual([
    "member_created",
    "invitation_accepted",
  ]);
  const unusable = { code: "unauthorized", message: INVITATION_UNUSABLE };
  // Used, unknown, expired, revoked and wrong-kind links all fail the same way.
  const members = [owner, created];
  const later = {
    ...p,
    clock: { now: () => new Date(Date.parse(now) + 3_600_000).toISOString() },
  };
  const revoked = value(revokeInvitation([owner], human, issued.data, p));
  expect(revoked.events[0]).toMatchObject({ type: "invitation_revoked" });
  for (const result of [
    acceptInvitation(
      members,
      accepted.data,
      { name: "王五", login: "wangwu" },
      p,
    ),
    acceptInvitation(members, undefined, { name: "王五", login: "wangwu" }, p),
    acceptInvitation(
      [owner],
      issued.data,
      { name: "王五", login: "wangwu" },
      later,
    ),
    acceptInvitation(
      [owner],
      revoked.data,
      { name: "王五", login: "wangwu" },
      p,
    ),
    completePasswordReset([owner], issued.data, p),
  ])
    expect(result).toMatchObject({ ok: false, error: unusable });
  // A used link cannot be revoked; revoking twice is a no-op.
  rejects(
    revokeInvitation(members, human, accepted.data, p),
    "illegal_transition",
  );
  expect(
    value(revokeInvitation([owner], human, revoked.data, p)).events,
  ).toEqual([]);
  // The new member's login must still be valid and unique.
  rejects(
    acceptInvitation(
      [{ ...owner, login: "owner" }],
      issued.data,
      { name: "王五", login: "OWNER" },
      p,
    ),
    "validation_failed",
  );
});

test("reset links are only for active members and are one-time", () => {
  const p = ports();
  const owner = value(createMember([], human, input, p)).data;
  const staff = value(
    createMember(
      [owner],
      human,
      { name: "张三", title: "成员", role: "member", login: "zhangsan" },
      p,
    ),
  ).data;
  const reset = value(
    issuePasswordReset([owner, staff], human, "INV-5", staff.id, {}, p),
  );
  expect(reset.data).toMatchObject({
    kind: "reset",
    member_id: staff.id,
    role: null,
    // Shorter than an invitation (C-991 review): 24 hours, at most 48.
    expires_at: new Date(Date.parse(now) + 24 * 3_600_000).toISOString(),
  });
  rejects(
    issuePasswordReset(
      [owner, staff],
      human,
      "INV-7",
      staff.id,
      { hours: 49 },
      p,
    ),
    "validation_failed",
  );
  expect(
    value(
      issuePasswordReset(
        [owner, staff],
        human,
        "INV-8",
        staff.id,
        { hours: 48 },
        p,
      ),
    ).data.kind,
  ).toBe("reset");
  const done = value(completePasswordReset([owner, staff], reset.data, p));
  expect(done.events[0]).toMatchObject({ type: "password_reset_completed" });
  expect(completePasswordReset([owner, staff], done.data, p)).toMatchObject({
    ok: false,
    error: { code: "unauthorized" },
  });
  const inactive = { ...staff, status: "inactive" as const };
  rejects(
    issuePasswordReset([owner, inactive], human, "INV-6", staff.id, {}, p),
    "illegal_transition",
  );
  // A link for a member deactivated after it was issued stops working.
  expect(completePasswordReset([owner, inactive], reset.data, p)).toMatchObject(
    { ok: false, error: { code: "unauthorized" } },
  );
  expect(
    acceptInvitation(
      [owner, staff],
      reset.data,
      { name: "x", login: "xyz" },
      p,
    ),
  ).toMatchObject({ ok: false, error: { code: "unauthorized" } });
});

test("member fields share the employee text validation contract", () => {
  for (const name of [
    "",
    " ",
    "a\n",
    "a\u200b",
    "a\u2028",
    "字".repeat(41),
    "名字",
    "😀".repeat(40),
  ]) {
    const result = createMember([], human, { ...input, name }, ports());
    const error = employeeTextError(name, "名字", 40, true);
    if (error)
      expect(result).toMatchObject({ ok: false, error: { message: error } });
    else expect(result.ok).toBe(true);
  }
});

test("old and new human authors resolve the current owner without rewriting stored authors", () => {
  const owner = value(createMember([], human, input, ports())).data;
  const state = { assignments: [], members: [owner] };
  expect(authorView(state, "human")).toMatchObject({
    employee: null,
    author_display: "所有者",
    member: { id: "M-1", name: "所有者" },
  });
  const renamed = {
    ...owner,
    name: "邵杰",
    avatar: `upload:${"a".repeat(64)}`,
  };
  expect(authorView({ ...state, members: [renamed] }, "human")).toMatchObject({
    author_display: "邵杰",
    member: { name: "邵杰", title: "所有者", avatar: renamed.avatar },
  });
  expect(
    authorView(
      { ...state, members: [{ ...owner, status: "inactive" }] },
      "human",
    ),
  ).toMatchObject({ member: null, author_display: "所有者" });
  expect(authorView(state, "system").author_display).toBe("系统");
});
