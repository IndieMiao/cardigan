import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
export const digestFeishu = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export const FEISHU_HEARTBEAT_MS = 60_000;
/**
 * Runtime state and whether `member` is bound; without `member`, whether the
 * active administrator is bound (CLI status and owner messages).
 */
export function feishuStatus(
  db: DatabaseSync,
  now = Date.now(),
  member?: string,
) {
  const row = db.prepare("SELECT * FROM feishu_runtime WHERE id=1").get();
  const scope = String(row?.scope ?? "");
  return {
    state: !row
      ? "disabled"
      : ["disabled", "failed", "stopped"].includes(String(row.state))
        ? String(row.state)
        : now - Number(row.heartbeat) > FEISHU_HEARTBEAT_MS
          ? "offline"
          : String(row.state),
    at: Number(row?.heartbeat ?? 0),
    bound: !!(
      row &&
      (member === undefined
        ? feishuBinding(db, scope)
        : feishuMemberBinding(db, scope, member))
    ),
  };
}
export interface FeishuBinding {
  member: string;
  open_id: string;
  chat: string;
  generation: string;
  watermark: number;
}
const bindingColumns =
  "b.member AS member,b.open_id AS open_id,b.chat AS chat,b.generation AS generation,b.watermark AS watermark";
/**
 * C-990 (ADR 0013 §8): every binding of an active member in this scope, in
 * member order. Only an active member's binding counts; a binding left by a
 * deactivated member is never a recipient.
 */
export function feishuBindings(
  db: DatabaseSync,
  scope: string,
): FeishuBinding[] {
  return db
    .prepare(
      `SELECT ${bindingColumns} FROM feishu_bindings b JOIN members m ON m.id=b.member AND m.status='active' WHERE b.scope=? ORDER BY CAST(substr(b.member,3) AS INTEGER),b.member`,
    )
    .all(scope) as unknown as FeishuBinding[];
}
/** The active administrator's binding (owner messages, CLI status). */
export function feishuBinding(db: DatabaseSync, scope: string) {
  return db
    .prepare(
      `SELECT ${bindingColumns} FROM feishu_bindings b JOIN members m ON m.id=b.member AND m.role='owner' AND m.status='active' WHERE b.scope=?`,
    )
    .get(scope) as FeishuBinding | undefined;
}
/** One active member's binding in this scope. */
export function feishuMemberBinding(
  db: DatabaseSync,
  scope: string,
  member: string,
) {
  return db
    .prepare(
      `SELECT ${bindingColumns} FROM feishu_bindings b JOIN members m ON m.id=b.member AND m.status='active' WHERE b.scope=? AND b.member=?`,
    )
    .get(scope, member) as FeishuBinding | undefined;
}
/** The active member's binding a Feishu user (open_id) acts through. */
export function feishuOperatorBinding(
  db: DatabaseSync,
  scope: string,
  openId: string,
) {
  return db
    .prepare(
      `SELECT ${bindingColumns} FROM feishu_bindings b JOIN members m ON m.id=b.member AND m.status='active' WHERE b.scope=? AND b.open_id=?`,
    )
    .get(scope, openId) as FeishuBinding | undefined;
}
export function feishuAudit(
  db: DatabaseSync,
  result: string,
  member: string | null = null,
  ref: string | null = null,
  now = Date.now(),
) {
  db.prepare(
    "INSERT INTO feishu_audit(at,result,member,ref) VALUES(?,?,?,?)",
  ).run(now, result, member, ref);
}
/**
 * C-990 (ADR 0013 §4.5): drop a member's codes and bindings in every scope.
 * The caller owns the transaction (deactivation, unbinding).
 */
export function removeFeishuMember(db: DatabaseSync, member: string) {
  db.prepare("DELETE FROM feishu_codes WHERE member=?").run(member);
  const removed = db
    .prepare("DELETE FROM feishu_bindings WHERE member=?")
    .run(member).changes;
  return removed > 0;
}
/**
 * Caller owns BEGIN IMMEDIATE and has revalidated the Workbench session.
 * C-990: any active member manages their own binding only.
 */
export function manageFeishuBinding(
  db: DatabaseSync,
  member: string | null,
  action: "code" | "unbind",
  now = Date.now(),
) {
  if (
    !member ||
    !db
      .prepare("SELECT 1 FROM members WHERE id=? AND status='active'")
      .get(member)
  )
    throw new Error("member_required");
  if (action === "unbind") {
    removeFeishuMember(db, member);
    feishuAudit(db, "unbound", member);
    return { bound: false };
  }
  const runtime = db
    .prepare(
      "SELECT scope,code_ttl FROM feishu_runtime WHERE id=1 AND state='connected' AND heartbeat>=?",
    )
    .get(now - FEISHU_HEARTBEAT_MS);
  if (!runtime || feishuMemberBinding(db, String(runtime.scope), member))
    throw new Error("unavailable");
  const code = randomBytes(16).toString("hex"),
    expires = now + Number(runtime.code_ttl);
  db.prepare(
    "INSERT OR REPLACE INTO feishu_codes(scope,member,digest,expires) VALUES(?,?,?,?)",
  ).run(runtime.scope!, member, digestFeishu(code), expires);
  feishuAudit(db, "code_issued", member);
  return { bound: false, code, expires };
}
/**
 * The code names the member; the Feishu user who sends it becomes that
 * member's recipient. Refused when the member is already bound or this
 * Feishu user is already bound to another member of the scope.
 */
export function redeemFeishuCode(
  db: DatabaseSync,
  scope: string,
  openId: string,
  chat: string,
  code: string,
  now: number,
) {
  const row = db
    .prepare(
      "SELECT c.member FROM feishu_codes c JOIN members m ON c.member=m.id WHERE c.scope=? AND c.digest=? AND c.expires>? AND m.status='active'",
    )
    .get(scope, digestFeishu(code), now);
  if (!row) return false;
  const member = String(row.member);
  // A binding left by a deactivated member is replaced, never reused.
  db.prepare(
    "DELETE FROM feishu_bindings WHERE scope=? AND (member=? OR open_id=?) AND member NOT IN (SELECT id FROM members WHERE status='active')",
  ).run(scope, member, openId);
  if (
    feishuMemberBinding(db, scope, member) ||
    db
      .prepare("SELECT 1 FROM feishu_bindings WHERE scope=? AND open_id=?")
      .get(scope, openId)
  )
    return false;
  db.prepare("DELETE FROM feishu_codes WHERE scope=? AND member=?").run(
    scope,
    member,
  );
  db.prepare(
    "INSERT INTO feishu_bindings(scope,generation,member,open_id,chat,watermark) VALUES(?,?,?,?,?,(SELECT COALESCE(MAX(rowid),0) FROM events))",
  ).run(scope, randomUUID(), member, openId, chat);
  feishuAudit(db, "bound", member);
  return true;
}
