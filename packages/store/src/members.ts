import type { DatabaseSync } from "node:sqlite";
import type {
  GlobalRepositories,
  Member,
  MemberEffect,
  MemberId,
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
