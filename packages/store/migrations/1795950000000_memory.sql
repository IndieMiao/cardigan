-- C-880: layered memory (M1 writes the project layer only; the scope column
-- already admits global/role/employee for later milestones). An entry is a
-- stable slot; its content lives in revisions, which are only re-marked and
-- never deleted. Every write goes through the domain transitions and the
-- invariant check (packages/domain/src/memory.ts) before it reaches SQLite.
-- Entry ids (MEM-n) are numbered per project; revision (MR-n) and asset
-- (MA-n) ids are unique across the host.
CREATE TABLE memory_entries (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('global', 'role', 'employee', 'project')),
  scope_ref TEXT NOT NULL,
  key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rule', 'reference', 'fact')),
  owner_confirm INTEGER NOT NULL CHECK (owner_confirm IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'retired')),
  retired_reason TEXT,
  current_revision_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, id),
  UNIQUE (project_id, scope, scope_ref, key)
);

-- doc holds the revision's content and decision fields as JSON.
CREATE TABLE memory_revisions (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('proposed', 'confirmed', 'rejected', 'superseded', 'stale')
  ),
  review_stage TEXT CHECK (review_stage IN ('pm', 'owner')),
  doc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, entry_id, number),
  FOREIGN KEY (project_id, entry_id) REFERENCES memory_entries (project_id, id)
);
CREATE INDEX memory_revisions_open ON memory_revisions (status, review_stage);

-- Reference images. Bytes live in the content-addressed attachment store
-- (<dataDir>/attachments/<sha256>); the attachment sweep keeps any digest
-- listed here. A row is bound to one entry, never to a card.
CREATE TABLE memory_assets (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL,
  filename TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  FOREIGN KEY (project_id, entry_id) REFERENCES memory_entries (project_id, id)
);
CREATE INDEX memory_assets_sha256 ON memory_assets (sha256);

-- Append-only memory event log, one row per write. A replayed write with the
-- same (project, idempotency scope, key) returns the recorded result.
CREATE TABLE memory_events (
  seq INTEGER PRIMARY KEY,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  entry_id TEXT,
  revision_id TEXT,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_scope TEXT,
  idempotency_key TEXT,
  request_hash TEXT,
  result TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX memory_events_idempotency
  ON memory_events (project_id, idempotency_scope, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX memory_events_project ON memory_events (project_id, seq);
