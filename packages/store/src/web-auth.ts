import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  activeOwner,
  type Member,
  type MemberId,
  normalizeMemberLogin,
} from "@cardigan/domain";
import { createMemberRepository } from "./members.js";

/**
 * Workbench passwords and sessions (§14, M5 plan §3.2; C-986 / ADR 0013 §4:
 * one password per member, each session names its member).
 *
 * The password is hashed with scrypt and a per-password salt using
 * `node:crypto` only: no new dependency, and the parameters travel with the
 * hash so a database written by an older build still verifies.
 *
 * Session tokens are random 256-bit values; the database only keeps their
 * sha256, so a leaked database gives no usable cookie. Changing a member's
 * password revokes that member's sessions, which is what "改密码立即失效" means.
 */

/** Shortest accepted password (M5 plan §0). */
export const MIN_WEB_PASSWORD_LENGTH = 12;
/** Session lifetime: 7 days by default (M5 plan §0). */
export const DEFAULT_WEB_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** scrypt cost parameters. N is a power of two; memory is about 128*N*r bytes. */
const SCRYPT = { N: 16_384, r: 8, p: 1, keylen: 64 } as const;
const HASH_PREFIX = "scrypt";

export interface WebCredential {
  readonly password_hash: string;
  readonly updated_at: string;
}

export interface WebSession {
  readonly member_id: MemberId;
  readonly created_at: string;
  readonly last_seen_at: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
}

export interface IssuedWebSession {
  /** Cookie value; never stored. */
  readonly token: string;
  readonly session: WebSession;
}

/** `last_seen_at` is only refreshed this often, to keep reads off the write lock. */
const TOUCH_INTERVAL_MS = 60_000;

function reject(message: string): never {
  throw new Error(message);
}

/** Hash a password; the returned string carries its own scrypt parameters. */
export function hashWebPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password.normalize("NFKC"), salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  });
  return [
    HASH_PREFIX,
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString("base64url"),
    derived.toString("base64url"),
  ].join("$");
}

/**
 * Constant-time check of a presented password against a stored hash.
 *
 * A malformed hash answers `false` instead of throwing: a corrupted row must
 * read as "no password works", not as a crashed login endpoint.
 */
export function verifyWebPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== HASH_PREFIX) {
    return false;
  }
  const [, nText, rText, pText, saltText, hashText] = parts;
  const N = Number(nText);
  const r = Number(rText);
  const p = Number(pText);
  if (
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 2 ||
    N > 1_048_576 ||
    r < 1 ||
    p < 1 ||
    saltText === undefined ||
    hashText === undefined
  ) {
    return false;
  }
  const salt = Buffer.from(saltText, "base64url");
  const expected = Buffer.from(hashText, "base64url");
  if (salt.length === 0 || expected.length === 0) {
    return false;
  }
  let derived: Buffer;
  try {
    derived = scryptSync(password.normalize("NFKC"), salt, expected.length, {
      N,
      r,
      p,
      maxmem: 256 * 1024 * 1024,
    });
  } catch {
    return false;
  }
  return (
    derived.length === expected.length && timingSafeEqual(derived, expected)
  );
}

/** Reject a password shorter than {@link MIN_WEB_PASSWORD_LENGTH}. */
export function assertWebPassword(password: string): void {
  if (
    typeof password !== "string" ||
    Array.from(password).length < MIN_WEB_PASSWORD_LENGTH
  ) {
    reject(
      `web password must be at least ${MIN_WEB_PASSWORD_LENGTH} characters`,
    );
  }
}

function owner(db: DatabaseSync): Member | undefined {
  return activeOwner(createMemberRepository(db, "read").list());
}

/**
 * C-986: store a member's password. Only that member's sessions are revoked
 * (ADR 0013 §4.1); other members stay signed in.
 */
export function setMemberPassword(
  db: DatabaseSync,
  member_id: MemberId,
  password: string,
  now: () => string = () => new Date().toISOString(),
): WebCredential {
  assertWebPassword(password);
  const record: WebCredential = {
    password_hash: hashWebPassword(password),
    updated_at: now(),
  };
  db.prepare(
    "INSERT INTO member_credentials (member_id, password_hash, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT (member_id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at",
  ).run(member_id, record.password_hash, record.updated_at);
  revokeMemberSessions(db, member_id, now);
  return record;
}

/**
 * `cardigan web set-password`: the administrator's own password. Revokes the
 * administrator's sessions only.
 */
export function setWebPassword(
  db: DatabaseSync,
  password: string,
  now: () => string = () => new Date().toISOString(),
): WebCredential {
  assertWebPassword(password);
  const current = owner(db);
  if (current === undefined) reject("no active owner to set a password for");
  return setMemberPassword(db, current.id, password, now);
}

/** A member's stored credential, if any. */
export function memberCredential(
  db: DatabaseSync,
  member_id: MemberId,
): WebCredential | undefined {
  const row = db
    .prepare(
      "SELECT password_hash, updated_at FROM member_credentials WHERE member_id = ?",
    )
    .get(member_id) as
    | { password_hash: string; updated_at: string }
    | undefined;
  return row === undefined
    ? undefined
    : {
        password_hash: String(row.password_hash),
        updated_at: String(row.updated_at),
      };
}

/** The administrator's credential (the pre-C-986 single password lives here now). */
export function webCredential(db: DatabaseSync): WebCredential | undefined {
  const current = owner(db);
  return current === undefined ? undefined : memberCredential(db, current.id);
}

/** True when the administrator has a password (`cardigan web set-password`). */
export function webPasswordConfigured(db: DatabaseSync): boolean {
  return webCredential(db) !== undefined;
}

/** Compared against when there is no real hash, so a miss costs the same time. */
let decoyHash: string | undefined;

/**
 * C-986: check a login attempt and answer the member it signs in, or
 * `undefined`. No login name means the administrator (ADR 0013 §4.1), so the
 * pre-C-986 login page keeps working. Unknown names, inactive members and
 * members without a password all cost one scrypt and fail alike.
 */
export function verifyWebLogin(
  db: DatabaseSync,
  login: string | undefined,
  password: string,
): MemberId | undefined {
  const members = createMemberRepository(db, "read").list();
  const name =
    login === undefined || login.trim() === ""
      ? undefined
      : normalizeMemberLogin(login);
  const member =
    name === undefined
      ? activeOwner(members)
      : members.find(
          (value) => value.login === name && value.status === "active",
        );
  const stored =
    member === undefined ? undefined : memberCredential(db, member.id);
  if (stored === undefined) {
    decoyHash ??= hashWebPassword(randomBytes(16).toString("base64url"));
    verifyWebPassword(password, decoyHash);
    return undefined;
  }
  return verifyWebPassword(password, stored.password_hash)
    ? member?.id
    : undefined;
}

/** Only the sha256 of a session token is stored. */
export function hashWebSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** C-986: a session always names the member it signs in; they must be active. */
export function createWebSession(
  db: DatabaseSync,
  options: {
    readonly member_id: MemberId;
    readonly now?: () => string;
    readonly ttlMs?: number;
  },
): IssuedWebSession {
  const now = options.now ?? (() => new Date().toISOString());
  const ttlMs = options.ttlMs ?? DEFAULT_WEB_SESSION_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
    reject("session lifetime must be a positive number of milliseconds");
  }
  const token = randomBytes(32).toString("base64url");
  const created_at = now();
  const member = createMemberRepository(db, "read").get(options.member_id);
  if (member === undefined || member.status !== "active")
    reject("a session needs an active member");
  const session: WebSession = {
    member_id: member.id,
    created_at,
    last_seen_at: created_at,
    expires_at: new Date(Date.parse(created_at) + ttlMs).toISOString(),
    revoked_at: null,
  };
  db.prepare(
    "INSERT INTO web_sessions (id_hash, created_at, last_seen_at, expires_at, revoked_at, member_id) " +
      "VALUES (?, ?, ?, ?, NULL, ?)",
  ).run(
    hashWebSessionToken(token),
    session.created_at,
    session.last_seen_at,
    session.expires_at,
    session.member_id,
  );
  return { token, session };
}

/**
 * Resolve a cookie value to a live session. Revoked, expired and unknown
 * tokens all answer `undefined`, so the caller cannot tell them apart.
 */
export function findWebSession(
  db: DatabaseSync,
  token: string,
  now: () => string = () => new Date().toISOString(),
): WebSession | undefined {
  if (token.length === 0) {
    return undefined;
  }
  const id_hash = hashWebSessionToken(token);
  const row = db
    .prepare(
      "SELECT created_at, last_seen_at, expires_at, revoked_at, member_id FROM web_sessions WHERE id_hash = ?",
    )
    .get(id_hash) as
    | {
        member_id: MemberId;
        created_at: string;
        last_seen_at: string;
        expires_at: string;
        revoked_at: string | null;
      }
    | undefined;
  if (row === undefined) {
    return undefined;
  }
  const session: WebSession = {
    member_id: row.member_id,
    created_at: String(row.created_at),
    last_seen_at: String(row.last_seen_at),
    expires_at: String(row.expires_at),
    revoked_at: row.revoked_at === null ? null : String(row.revoked_at),
  };
  const at = now();
  if (
    session.revoked_at !== null ||
    Date.parse(session.expires_at) <= Date.parse(at)
  ) {
    return undefined;
  }
  // C-986 (ADR 0013 §4.3): re-read the member on every request; a session of
  // an inactive or unknown member is no session. The upgrade assigned every
  // older session to the owner, so the column is never empty.
  const member_id = session.member_id;
  if (createMemberRepository(db, "read").get(member_id)?.status !== "active") {
    return undefined;
  }
  const staleBefore = new Date(
    Date.parse(at) - TOUCH_INTERVAL_MS,
  ).toISOString();
  if (session.last_seen_at < staleBefore) {
    db.prepare(
      "UPDATE web_sessions SET last_seen_at = ? WHERE id_hash = ? AND last_seen_at < ?",
    ).run(at, id_hash, staleBefore);
  }
  return { ...session, member_id };
}

/** Log out one session; a second call is a no-op. */
export function revokeWebSession(
  db: DatabaseSync,
  token: string,
  now: () => string = () => new Date().toISOString(),
): boolean {
  const result = db
    .prepare(
      "UPDATE web_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL",
    )
    .run(now(), hashWebSessionToken(token));
  return Number(result.changes) > 0;
}

/** C-986: sign one member out everywhere (password change, deactivation). */
export function revokeMemberSessions(
  db: DatabaseSync,
  member_id: MemberId,
  now: () => string = () => new Date().toISOString(),
): number {
  const result = db
    .prepare(
      "UPDATE web_sessions SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL",
    )
    .run(now(), member_id);
  return Number(result.changes);
}

/** Live sessions of one member (counted before deactivation revokes them). */
export function countMemberSessions(
  db: DatabaseSync,
  member_id: MemberId,
): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM web_sessions WHERE member_id = ? AND revoked_at IS NULL",
    )
    .get(member_id) as { count: number };
  return Number(row.count);
}

/**
 * C-989: when each member last signed in — the newest session issued to them,
 * revoked or not (sessions are never deleted). Members who never signed in
 * are absent.
 */
export function memberLastLogins(
  db: DatabaseSync,
): ReadonlyMap<MemberId, string> {
  const rows = db
    .prepare(
      "SELECT member_id, MAX(created_at) AS at FROM web_sessions WHERE member_id IS NOT NULL GROUP BY member_id",
    )
    .all() as { member_id: string; at: string }[];
  return new Map(
    rows.map((row) => [String(row.member_id) as MemberId, String(row.at)]),
  );
}

/** Revokes every session of every member. */
export function revokeAllWebSessions(
  db: DatabaseSync,
  now: () => string = () => new Date().toISOString(),
): number {
  const result = db
    .prepare("UPDATE web_sessions SET revoked_at = ? WHERE revoked_at IS NULL")
    .run(now());
  return Number(result.changes);
}

/** Housekeeping for the execution view and for tests. */
export function countWebSessions(db: DatabaseSync): number {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS count FROM web_sessions WHERE revoked_at IS NULL",
    )
    .get() as { count: number };
  return Number(row.count);
}
