/**
 * C-986 (ADR 0013 §4): per-member passwords, invitation and reset links,
 * sessions that name their member, and deactivation that signs out at once.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Member, type MemberId, updateMember } from "@cardigan/domain";
import { afterEach, expect, test } from "vitest";
import {
  acceptMemberInvitation,
  acceptMemberPasswordReset,
  activateMemberAccount,
  deactivateMemberAccount,
  defaultMigrationsDir,
  hashInvitationToken,
  hashWebPassword,
  hashWebSessionToken,
  issueMemberInvitation,
  issueMemberPasswordReset,
  listMemberInvitations,
  listMigrations,
  MemberAccountError,
  persistMemberEffect,
  revokeMemberInvitation,
  Store,
} from "./index.js";

const PASSWORD = "correct horse battery";
const OTHER = "another long passphrase";
const host = { kind: "human" } as const;
let now = "2026-01-01T00:00:00.000Z";
const clock = { now: () => now };
const cleanup: string[] = [];
afterEach(() => {
  now = "2026-01-01T00:00:00.000Z";
  for (const dir of cleanup.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function memoryStore(): Store {
  return Store.open({ dbPath: ":memory:", clock });
}
function owner(store: Store): Member {
  const found = store.uow
    .read((tx) => tx.members.list())
    .find((member) => member.role === "owner");
  if (!found) throw new Error("no owner");
  return found;
}
function invite(
  store: Store,
  role: "member" | "observer" = "member",
  hours?: number,
) {
  return store.memberAccounts((db, at) =>
    issueMemberInvitation(
      db,
      host,
      { role, ...(hours === undefined ? {} : { hours }) },
      at,
    ),
  );
}
function accept(store: Store, token: string, login: string, name = "张三") {
  return store.memberAccounts((db, at) =>
    acceptMemberInvitation(db, token, { name, login, password: PASSWORD }, at),
  );
}
function unusable(run: () => unknown): void {
  expect(run).toThrow(
    expect.objectContaining({
      name: "MemberAccountError",
      code: "unauthorized",
      message: "链接无效或已失效",
    }),
  );
}

test("upgrading keeps the owner's password, sessions and history owner", () => {
  const dir = mkdtempSync(join(tmpdir(), "cardigan-c986-"));
  cleanup.push(dir);
  const migrationsDir = join(dir, "old-schema");
  const dataDir = join(dir, "data");
  // The schema just before C-986, with the old single password and a session.
  mkdirSync(migrationsDir);
  for (const migration of listMigrations(defaultMigrationsDir).filter(
    (m) => m.name !== "member_accounts",
  ))
    writeFileSync(
      join(
        migrationsDir,
        `${migration.version >= 1e12 ? migration.version : String(migration.version).padStart(4, "0")}_${migration.name}.sql`,
      ),
      migration.sql,
    );
  const old = Store.open({ dataDir, migrationsDir, clock });
  old.database
    .prepare(
      "INSERT INTO web_credential (id, password_hash, updated_at) VALUES (1, ?, ?)",
    )
    .run(hashWebPassword(PASSWORD), now);
  old.database
    .prepare(
      "INSERT INTO web_sessions (id_hash, created_at, last_seen_at, expires_at, revoked_at, member_id) VALUES (?, ?, ?, ?, NULL, 'M-1')",
    )
    .run(
      hashWebSessionToken("old-session"),
      now,
      now,
      "2026-01-05T00:00:00.000Z",
    );
  // A V11a session that never got its member.
  old.database
    .prepare(
      "INSERT INTO web_sessions (id_hash, created_at, last_seen_at, expires_at, revoked_at, member_id) VALUES (?, ?, ?, ?, NULL, NULL)",
    )
    .run(
      hashWebSessionToken("unbound-session"),
      now,
      now,
      "2026-01-05T00:00:00.000Z",
    );
  old.close();

  const store = Store.open({ dataDir, clock });
  try {
    const current = owner(store);
    expect(current).toMatchObject({ id: "M-1", login: "owner" });
    // No login name, the new name, or its upper case: all the owner.
    for (const login of [undefined, "", "owner", "OWNER"])
      expect(store.verifyWebLogin(login, PASSWORD)).toBe("M-1");
    expect(store.verifyWebLogin(undefined, OTHER)).toBeUndefined();
    expect(store.webSession("old-session")?.member_id).toBe("M-1");
    expect(
      store.database
        .prepare("SELECT member_id FROM web_sessions WHERE id_hash = ?")
        .get(hashWebSessionToken("unbound-session"))?.member_id,
    ).toBe("M-1");
    expect(store.webSession("unbound-session")?.member_id).toBe("M-1");
    expect(
      store.database
        .prepare("SELECT value FROM member_settings WHERE key = ?")
        .get("legacy_human_member_id")?.value,
    ).toBe("M-1");
    // The rebuilt table still enforces the owner, the roles and the logins.
    expect(() =>
      store.database.prepare("DELETE FROM members WHERE id = 'M-1'").run(),
    ).toThrow("retain the active owner");
    expect(() =>
      store.database
        .prepare(
          "INSERT INTO members (id, role, status, login, doc) VALUES ('M-9', 'approver', 'active', NULL, json_object('id','M-9','role','approver','status','active'))",
        )
        .run(),
    ).toThrow(/CHECK/);
    // Sessions still reference members.
    expect(() =>
      store.database
        .prepare(
          "INSERT INTO web_sessions (id_hash, created_at, last_seen_at, expires_at, member_id) VALUES ('x', ?, ?, ?, 'M-404')",
        )
        .run(now, now, now),
    ).toThrow(/FOREIGN KEY/);
    // The command-state cache still sees member changes.
    const version = () =>
      Number(
        store.database
          .prepare(
            "SELECT version FROM command_versions WHERE project_id = '' AND collection = 'members'",
          )
          .get()?.version,
      );
    const before = version();
    store.uow.run((tx) => {
      const effect = updateMember(
        tx.members.list(),
        host,
        current.id,
        { name: "邵杰" },
        { clock, ids: tx.global_ids },
      );
      if (!effect.ok) throw new Error(effect.error.message);
      persistMemberEffect(tx, effect.value);
    });
    expect(version()).toBeGreaterThan(before);
    expect(store.migrate()).toEqual([]);
  } finally {
    store.close();
  }
});

test("an invitation creates a member who can sign in; the link works once", () => {
  const store = memoryStore();
  try {
    store.setWebPassword(OTHER);
    const issued = invite(store, "observer");
    expect(issued.invitation).toMatchObject({
      id: "INV-1",
      kind: "invite",
      role: "observer",
    });
    // Only the token's hash is stored.
    const raw = JSON.stringify(
      store.database.prepare("SELECT * FROM member_invitations").all(),
    );
    expect(raw).not.toContain(issued.token);
    expect(raw).toContain(hashInvitationToken(issued.token));

    const id = accept(store, issued.token, "Li.Si", "李四");
    const member = store.uow.read((tx) => tx.members.get(id));
    expect(member).toMatchObject({
      role: "observer",
      login: "li.si",
      name: "李四",
    });
    expect(store.verifyWebLogin("li.si", PASSWORD)).toBe(id);
    expect(store.verifyWebLogin("LI.SI", PASSWORD)).toBe(id);
    expect(store.verifyWebLogin("li.si", OTHER)).toBeUndefined();
    // The owner's login is unaffected.
    expect(store.verifyWebLogin(undefined, OTHER)).toBe(owner(store).id);
    // Used: the same link fails like an unknown one.
    unusable(() => accept(store, issued.token, "wangwu"));
    unusable(() => accept(store, "not-a-token", "wangwu"));
    unusable(() => accept(store, "", "wangwu"));
    const events = store.uow
      .read((tx) => tx.global_events.listAfter(0))
      .map((event) => event.type);
    expect(events).toEqual(
      expect.arrayContaining([
        "member_invited",
        "member_created",
        "invitation_accepted",
      ]),
    );
    expect(
      JSON.stringify(store.uow.read((tx) => tx.global_events.listAfter(0))),
    ).not.toContain(issued.token);
  } finally {
    store.close();
  }
});

test("expired and revoked links cannot be used; a short password keeps the link", () => {
  const store = memoryStore();
  try {
    const expiring = invite(store, "member", 1);
    const revoked = invite(store);
    store.memberAccounts((db, at) =>
      revokeMemberInvitation(db, host, revoked.invitation.id, at),
    );
    unusable(() => accept(store, revoked.token, "zhangsan"));
    // Too short a password is refused before the link is consumed.
    expect(() =>
      store.memberAccounts((db, at) =>
        acceptMemberInvitation(
          db,
          expiring.token,
          { name: "张三", login: "zhangsan", password: "short" },
          at,
        ),
      ),
    ).toThrow(/at least/);
    now = "2026-01-01T01:00:00.000Z";
    unusable(() => accept(store, expiring.token, "zhangsan"));
    expect(
      store.uow.read((tx) => tx.members.list()).map((member) => member.id),
    ).toEqual(["M-1"]);
    expect(() =>
      store.memberAccounts((db, at) =>
        revokeMemberInvitation(db, host, "INV-99", at),
      ),
    ).toThrow(MemberAccountError);
  } finally {
    store.close();
  }
});

test("two members signed in at once each hold their own session", () => {
  const store = memoryStore();
  try {
    store.setWebPassword(OTHER);
    const a = accept(store, invite(store).token, "alice");
    const b = accept(store, invite(store).token, "bob");
    const ownerSession = store.createWebSession({ member_id: owner(store).id });
    const aSession = store.createWebSession({ member_id: a });
    const bSession = store.createWebSession({ member_id: b });
    expect(store.webSession(ownerSession.token)?.member_id).toBe("M-1");
    expect(store.webSession(aSession.token)?.member_id).toBe(a);
    expect(store.webSession(bSession.token)?.member_id).toBe(b);
    // Changing one member's password signs out only that member.
    const reset = store.memberAccounts((db, at) =>
      issueMemberPasswordReset(db, host, a, {}, at),
    );
    store.memberAccounts((db, at) =>
      acceptMemberPasswordReset(db, reset.token, OTHER, at),
    );
    expect(store.webSession(aSession.token)).toBeUndefined();
    expect(store.webSession(bSession.token)?.member_id).toBe(b);
    expect(store.webSession(ownerSession.token)?.member_id).toBe("M-1");
    expect(store.verifyWebLogin("alice", OTHER)).toBe(a);
    expect(store.verifyWebLogin("alice", PASSWORD)).toBeUndefined();
    // The owner's own password change keeps members signed in.
    store.setWebPassword(PASSWORD);
    expect(store.webSession(ownerSession.token)).toBeUndefined();
    expect(store.webSession(bSession.token)?.member_id).toBe(b);
  } finally {
    store.close();
  }
});

test("deactivating a member revokes their sessions and links at once", () => {
  const store = memoryStore();
  try {
    const id = accept(store, invite(store).token, "carol");
    const first = store.createWebSession({ member_id: id });
    const second = store.createWebSession({ member_id: id });
    const reset = store.memberAccounts((db, at) =>
      issueMemberPasswordReset(db, host, id, {}, at),
    );
    const effect = store.memberAccounts((db, at) =>
      deactivateMemberAccount(db, host, id, at),
    );
    expect(effect.events[0]).toMatchObject({
      type: "member_deactivated",
      payload: {
        revoked_sessions: 2,
        voided_invitations: [reset.invitation.id],
      },
    });
    expect(store.webSession(first.token)).toBeUndefined();
    expect(store.webSession(second.token)).toBeUndefined();
    expect(store.verifyWebLogin("carol", PASSWORD)).toBeUndefined();
    unusable(() =>
      store.memberAccounts((db, at) =>
        acceptMemberPasswordReset(db, reset.token, OTHER, at),
      ),
    );
    expect(
      listMemberInvitations(store.database).find(
        (invitation) => invitation.id === reset.invitation.id,
      )?.revoked_at,
    ).not.toBeNull();
    expect(() => store.createWebSession({ member_id: id as MemberId })).toThrow(
      /active member/,
    );
    // Restoring the account does not restore its sessions.
    store.memberAccounts((db, at) => activateMemberAccount(db, host, id, at));
    expect(store.webSession(first.token)).toBeUndefined();
    expect(store.verifyWebLogin("carol", PASSWORD)).toBe(id);
    // The only owner cannot be deactivated.
    expect(() =>
      store.memberAccounts((db, at) =>
        deactivateMemberAccount(db, host, "M-1" as MemberId, at),
      ),
    ).toThrow(/管理员/);
  } finally {
    store.close();
  }
});

test("a session of a member deactivated outside the cleanup still stops working", () => {
  const store = memoryStore();
  try {
    const id = accept(store, invite(store).token, "dave");
    const session = store.createWebSession({ member_id: id });
    store.database
      .prepare(
        "UPDATE members SET status = 'inactive', doc = json_set(doc, '$.status', 'inactive') WHERE id = ?",
      )
      .run(id);
    expect(store.webSession(session.token)).toBeUndefined();
  } finally {
    store.close();
  }
});

test("two connections accepting one link create one member: the write lock serializes them", () => {
  const dir = mkdtempSync(join(tmpdir(), "cardigan-c986-race-"));
  cleanup.push(dir);
  const first = Store.open({ dataDir: dir, clock });
  const second = Store.open({ dataDir: dir, clock });
  try {
    const issued = invite(first);
    const results = [first, second].map((store, index) => {
      try {
        return accept(store, issued.token, `racer${index}`);
      } catch (error) {
        return error;
      }
    });
    expect(results.filter((result) => typeof result === "string")).toHaveLength(
      1,
    );
    expect(
      results.filter((result) => result instanceof MemberAccountError),
    ).toHaveLength(1);
    expect(second.uow.read((tx) => tx.members.list())).toHaveLength(2);
  } finally {
    first.close();
    second.close();
  }
});
