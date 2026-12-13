-- C-986 (ADR 0013 §3–§4): several members, each with a login name and a
-- password, one-time invitation and password-reset links.
--
-- `members.role` now accepts owner / member / observer; SQLite cannot change a
-- CHECK, so the table is rebuilt. `web_sessions.member_id` references it, so
-- foreign keys are deferred for this transaction: dropping the table counts
-- the sessions as orphans, and copying the rows back clears the count before
-- COMMIT. The owner-keeping index and triggers and the command-snapshot
-- triggers (snapshot-migration.ts) are dropped with the table and recreated.
--
-- `web_sessions` is rebuilt too (below): its member is now required.
--
-- The single `web_credential` row is copied to the active owner and is no
-- longer read or written; it stays so a rollback before the first invitation
-- still finds the password it had at upgrade time (C-976 plan §3).
PRAGMA defer_foreign_keys = ON;

CREATE TEMP TABLE members_c986 AS SELECT id, role, status, doc FROM members;
DROP TABLE members;

CREATE TABLE members (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'observer')),
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  -- Lowercase, unique; NULL for members that cannot sign in by name.
  login TEXT UNIQUE CHECK (login IS NULL
    OR (login = lower(login) AND length(login) BETWEEN 3 AND 32)),
  doc TEXT NOT NULL CHECK (json_extract(doc, '$.id') = id
    AND json_extract(doc, '$.role') = role AND json_extract(doc, '$.status') = status
    AND json_extract(doc, '$.login') IS login)
);

-- The active owner signs in as `owner`; a login without a name means them.
INSERT INTO members (id, role, status, login, doc)
  SELECT id, role, status,
    CASE WHEN role = 'owner' AND status = 'active' THEN 'owner' END,
    CASE WHEN role = 'owner' AND status = 'active'
      THEN json_set(doc, '$.login', 'owner') ELSE doc END
  FROM members_c986;
DROP TABLE members_c986;

CREATE UNIQUE INDEX members_active_owner ON members(role)
  WHERE role = 'owner' AND status = 'active';
CREATE TRIGGER members_keep_owner_update BEFORE UPDATE ON members
WHEN OLD.role = 'owner' AND OLD.status = 'active'
  AND (NEW.role != 'owner' OR NEW.status != 'active')
BEGIN SELECT RAISE(ABORT, 'must retain the active owner'); END;
CREATE TRIGGER members_keep_owner_delete BEFORE DELETE ON members
WHEN OLD.role = 'owner' AND OLD.status = 'active'
BEGIN SELECT RAISE(ABORT, 'must retain the active owner'); END;

CREATE TRIGGER snapshot_members_insert AFTER INSERT ON members BEGIN
  INSERT INTO command_versions VALUES ('', 'members', 1)
    ON CONFLICT(project_id, collection) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER snapshot_members_update AFTER UPDATE ON members BEGIN
  INSERT INTO command_versions VALUES ('', 'members', 1)
    ON CONFLICT(project_id, collection) DO UPDATE SET version = version + 1;
  INSERT INTO command_versions VALUES ('', 'members', 1)
    ON CONFLICT(project_id, collection) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER snapshot_members_delete AFTER DELETE ON members BEGIN
  INSERT INTO command_versions VALUES ('', 'members', 1)
    ON CONFLICT(project_id, collection) DO UPDATE SET version = version + 1;
END;
-- The rows changed (the owner's login) without the triggers above.
INSERT INTO command_versions VALUES ('', 'members', 1)
  ON CONFLICT(project_id, collection) DO UPDATE SET version = version + 1;

-- One password per member (scrypt, same format as `web_credential`).
CREATE TABLE member_credentials (
  member_id     TEXT PRIMARY KEY REFERENCES members(id),
  password_hash TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
INSERT INTO member_credentials (member_id, password_hash, updated_at)
  SELECT m.id, c.password_hash, c.updated_at
  FROM web_credential c JOIN members m ON m.role = 'owner' AND m.status = 'active'
  WHERE c.id = 1;

-- Invitation and reset links. Only the sha256 of the token is stored; `id`
-- (INV-n) names the link for listing and revoking and is never part of it.
CREATE TABLE member_invitations (
  id         TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  kind       TEXT NOT NULL CHECK (kind IN ('invite', 'reset')),
  member_id  TEXT REFERENCES members(id),
  doc        TEXT NOT NULL CHECK (json_valid(doc)
    AND json_extract(doc, '$.id') = id AND json_extract(doc, '$.kind') = kind
    AND json_extract(doc, '$.member_id') IS member_id)
);
CREATE INDEX member_invitations_by_member ON member_invitations(member_id);

-- ADR 0013 §5.2: stored `human` authors keep resolving to the owner at the
-- time of this upgrade, even if the administrator changes later.
CREATE TABLE member_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO member_settings (key, value)
  SELECT 'legacy_human_member_id', id FROM members
  WHERE role = 'owner' AND status = 'active';

-- C-991 review: every session names its member. Sessions from before members
-- existed (V11a, empty member_id) belong to the owner; they are assigned once
-- here and the column becomes NOT NULL, so no read path guesses any more.
CREATE TABLE web_sessions_c986 (
  id_hash      TEXT PRIMARY KEY,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  revoked_at   TEXT,
  member_id    TEXT NOT NULL REFERENCES members(id)
);
INSERT INTO web_sessions_c986
    (id_hash, created_at, last_seen_at, expires_at, revoked_at, member_id)
  SELECT id_hash, created_at, last_seen_at, expires_at, revoked_at, owner
  FROM (
    SELECT s.*, COALESCE(s.member_id,
      (SELECT id FROM members WHERE role = 'owner' AND status = 'active')) AS owner
    FROM web_sessions s
  )
  WHERE owner IS NOT NULL;
DROP TABLE web_sessions;
ALTER TABLE web_sessions_c986 RENAME TO web_sessions;
CREATE INDEX web_sessions_by_expiry ON web_sessions (expires_at);
CREATE INDEX web_sessions_by_member ON web_sessions(member_id)
  WHERE revoked_at IS NULL;
