import type { DatabaseSync } from "node:sqlite";
import type {
  GlobalRepositories,
  Member,
  MemberEffect,
  MemberId,
  MemberProjectGrant,
  MemberRepository,
} from "@cardigan/domain";
import { ReadOnlyTransactionError } from "./read-only.js";
import { prepare } from "./statements.js";

export function createMemberRepository(
  db: DatabaseSync,
  mode: "read" | "write",
): MemberRepository {
  return {
    get: (id) => {
      const row = prepare(db, "SELECT doc FROM members WHERE id = ?").get(id);
      return row ? (JSON.parse(row.doc as string) as Member) : undefined;
    },
    list: () =>
      prepare(
        db,
        "SELECT doc FROM members ORDER BY CAST(substr(id, 3) AS INTEGER)",
      )
        .all()
        .map((row) => JSON.parse(row.doc as string) as Member),
    legacyHuman: () => {
      // Databases opened before C-986's migration have no member settings.
      if (
        !prepare(
          db,
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'member_settings'",
        ).get()
      )
        return null;
      const row = prepare(
        db,
        "SELECT value FROM member_settings WHERE key = 'legacy_human_member_id'",
      ).get();
      return row ? (String(row.value) as MemberId) : null;
    },
    grants: (member_id) => memberProjectGrants(db, member_id),
    put: (member) => {
      if (mode === "read") throw new ReadOnlyTransactionError("members.put");
      prepare(
        db,
        "INSERT INTO members (id, role, status, login, doc) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET role = excluded.role, status = excluded.status, login = excluded.login, doc = excluded.doc",
      ).run(
        member.id,
        member.role,
        member.status,
        member.login ?? null,
        JSON.stringify(member),
      );
    },
  };
}
export function persistMemberEffect(
  tx: Pick<GlobalRepositories, "members" | "global_events">,
  effect: MemberEffect,
): void {
  for (const member of effect.members) tx.members.put(member);
  for (const event of effect.events) tx.global_events.append(event);
}

/** Databases opened before C-988's migration have no grants table. */
function hasGrants(db: DatabaseSync): boolean {
  return (
    prepare(
      db,
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'member_project_grants'",
    ).get() !== undefined
  );
}

const grantOf = (row: Record<string, unknown>): MemberProjectGrant => ({
  member_id: String(row.member_id) as MemberId,
  project_id: String(row.project_id) as MemberProjectGrant["project_id"],
  role: String(row.role) as MemberProjectGrant["role"],
  granted_at: String(row.granted_at),
  granted_by:
    row.granted_by === null ? null : (String(row.granted_by) as MemberId),
});

/** C-988 (ADR 0013 §3.2): one member's project grants, by project. */
export function memberProjectGrants(
  db: DatabaseSync,
  member_id: MemberId,
): readonly MemberProjectGrant[] {
  if (!hasGrants(db)) return [];
  return prepare(
    db,
    "SELECT member_id, project_id, role, granted_at, granted_by FROM member_project_grants WHERE member_id = ? ORDER BY project_id",
  )
    .all(member_id)
    .map(grantOf);
}

/** C-988: one member's grant in one project, if any. */
export function memberProjectGrant(
  db: DatabaseSync,
  member_id: MemberId,
  project_id: string,
): MemberProjectGrant | undefined {
  if (!hasGrants(db)) return undefined;
  const row = prepare(
    db,
    "SELECT member_id, project_id, role, granted_at, granted_by FROM member_project_grants WHERE member_id = ? AND project_id = ?",
  ).get(member_id, project_id);
  return row ? grantOf(row) : undefined;
}

/** C-988: write the rows of a grants effect (inside a write transaction). */
export function persistMemberGrants(
  db: DatabaseSync,
  member_id: MemberId,
  put: readonly MemberProjectGrant[],
  removed: readonly string[],
): void {
  for (const project_id of removed)
    prepare(
      db,
      "DELETE FROM member_project_grants WHERE member_id = ? AND project_id = ?",
    ).run(member_id, project_id);
  for (const grant of put)
    prepare(
      db,
      "INSERT INTO member_project_grants (member_id, project_id, role, granted_at, granted_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(member_id, project_id) DO UPDATE SET role = excluded.role, granted_at = excluded.granted_at, granted_by = excluded.granted_by",
    ).run(
      grant.member_id,
      grant.project_id,
      grant.role,
      grant.granted_at,
      grant.granted_by,
    );
}
