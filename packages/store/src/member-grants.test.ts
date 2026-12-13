/**
 * C-988 (ADR 0013 §3.2): project grants. Written only by the administrator,
 * never above the global role, never for the owner or an unknown project;
 * an invitation carries its grants to the new member; every change is one
 * `member_grants_changed` event with the before and after values.
 */
import {
  effectiveProjectRole,
  type MemberId,
  type ProjectId,
  updateMember,
} from "@cardigan/domain";
import { expect, test } from "vitest";
import {
  acceptMemberInvitation,
  issueMemberInvitation,
  MemberAccountError,
  persistMemberEffect,
  Store,
  setMemberProjectGrants,
} from "./index.js";

const PASSWORD = "correct horse battery";
const host = { kind: "human" } as const;
const clock = { now: () => "2026-01-01T00:00:00.000Z" };

function setup() {
  const store = Store.open({ dbPath: ":memory:", clock });
  store.createProject({ id: "alpha" });
  store.createProject({ id: "beta" });
  return store;
}
function join(
  store: Store,
  login: string,
  role: "member" | "observer",
  grants: { project_id: string; role: "member" | "observer" }[] = [],
): MemberId {
  const { token } = store.memberAccounts((db, now) =>
    issueMemberInvitation(
      db,
      host,
      {
        role,
        grants: grants.map((g) => ({
          ...g,
          project_id: g.project_id as ProjectId,
        })),
      },
      now,
    ),
  );
  return store.memberAccounts((db, now) =>
    acceptMemberInvitation(
      db,
      token,
      { name: login, login, password: PASSWORD },
      now,
    ),
  );
}
const grant = (
  store: Store,
  member: MemberId,
  grants: { project_id: string; role: "member" | "observer" }[],
  actor: Parameters<typeof setMemberProjectGrants>[1] = host,
) =>
  store.memberAccounts((db, now) =>
    setMemberProjectGrants(
      db,
      actor,
      member,
      grants.map((g) => ({ ...g, project_id: g.project_id as ProjectId })),
      now,
    ),
  );
const refused = (run: () => unknown, message: RegExp) =>
  expect(run).toThrow(
    expect.objectContaining({
      name: MemberAccountError.name,
      message: expect.stringMatching(message),
    }),
  );

test("an invitation's grants reach the new member; the effective role is the lower of global role and grant", () => {
  const store = setup();
  try {
    const alice = join(store, "alice", "member", [
      { project_id: "alpha", role: "member" },
      { project_id: "beta", role: "observer" },
    ]);
    expect(
      store.sessionGrants(alice).map((g) => [g.project_id, g.role]),
    ).toEqual([
      ["alpha", "member"],
      ["beta", "observer"],
    ]);
    const member = store.sessionMember(alice);
    const role = (project: string) =>
      effectiveProjectRole(
        member,
        store.sessionGrants(alice).find((g) => g.project_id === project),
      );
    expect([role("alpha"), role("beta"), role("gamma")]).toEqual([
      "member",
      "observer",
      undefined,
    ]);
    // Demoting the global role does not rewrite rows, yet applies at once.
    store.uow.run((tx) => {
      const result = updateMember(
        tx.members.list(),
        host,
        alice,
        { role: "observer" },
        { clock, ids: tx.global_ids },
      );
      if (!result.ok) throw new Error(result.error.message);
      persistMemberEffect(tx, result.value);
    });
    expect(store.sessionGrants(alice)[0]?.role).toBe("member");
    expect(
      effectiveProjectRole(
        store.sessionMember(alice),
        store.sessionGrants(alice)[0],
      ),
    ).toBe("observer");
    // The administrator needs no grant; an inactive member has no access.
    const owner = store.ownerMember();
    expect(effectiveProjectRole(owner, undefined)).toBe("owner");
    expect(
      effectiveProjectRole(
        member && { ...member, status: "inactive" },
        store.sessionGrants(alice)[0],
      ),
    ).toBeUndefined();
  } finally {
    store.close();
  }
});

test("grants are replaced as a whole by the administrator, with one audit event", () => {
  const store = setup();
  try {
    const bob = join(store, "bob", "member", [
      { project_id: "alpha", role: "member" },
    ]);
    const after = grant(store, bob, [
      { project_id: "alpha", role: "observer" },
      { project_id: "beta", role: "member" },
    ]);
    expect(after.map((g) => [g.project_id, g.role])).toEqual([
      ["alpha", "observer"],
      ["beta", "member"],
    ]);
    expect(grant(store, bob, [{ project_id: "beta", role: "member" }])).toEqual(
      [expect.objectContaining({ project_id: "beta", role: "member" })],
    );
    // An unchanged set writes no event.
    grant(store, bob, [{ project_id: "beta", role: "member" }]);
    const events = store.uow
      .read((tx) => tx.global_events.listAfter(0))
      .filter((e) => e.type === "member_grants_changed");
    expect(events.map((e) => e.payload)).toEqual([
      {
        member_id: bob,
        before: [{ project_id: "alpha", role: "member" }],
        after: [
          { project_id: "alpha", role: "observer" },
          { project_id: "beta", role: "member" },
        ],
      },
      {
        member_id: bob,
        before: [
          { project_id: "alpha", role: "observer" },
          { project_id: "beta", role: "member" },
        ],
        after: [{ project_id: "beta", role: "member" }],
      },
    ]);
  } finally {
    store.close();
  }
});

test("a grant never exceeds the global role, never names the owner or an unknown project, and only the administrator writes one", () => {
  const store = setup();
  try {
    const olive = join(store, "olive", "observer");
    const bob = join(store, "bob", "member");
    refused(
      () => grant(store, olive, [{ project_id: "alpha", role: "member" }]),
      /观察者只能获得观察者授权/u,
    );
    refused(
      () =>
        store.memberAccounts((db, now) =>
          issueMemberInvitation(
            db,
            host,
            {
              role: "observer",
              grants: [{ project_id: "alpha" as ProjectId, role: "member" }],
            },
            now,
          ),
        ),
      /观察者只能获得观察者授权/u,
    );
    refused(
      () => grant(store, bob, [{ project_id: "nope", role: "member" }]),
      /不存在/u,
    );
    refused(
      () =>
        grant(store, bob, [
          { project_id: "alpha", role: "member" },
          { project_id: "alpha", role: "observer" },
        ]),
      /重复/u,
    );
    const owner = store.ownerMember();
    if (!owner) throw new Error("no owner");
    refused(
      () => grant(store, owner.id, [{ project_id: "alpha", role: "member" }]),
      /不需要项目授权/u,
    );
    // A member's session-built actor cannot grant anything.
    refused(
      () =>
        grant(store, olive, [{ project_id: "alpha", role: "observer" }], {
          kind: "human",
          member_id: bob,
          role: "member",
        }),
      /只有管理员/u,
    );
    expect(store.sessionGrants(olive)).toEqual([]);
    expect(store.sessionGrants(bob)).toEqual([]);
  } finally {
    store.close();
  }
});
