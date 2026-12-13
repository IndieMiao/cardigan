-- C-987 (ADR 0013 §5.1, plan appendix D): a person's write records the
-- member, `human:M-n`. Rows written before keep the bare `human`, which reads
-- as the owner at the time members arrived. SQLite cannot change a CHECK, so
-- the table is rebuilt with its data.
CREATE TABLE capability_guides_c987 (
  project_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('capability', 'machine', 'project')),
  key TEXT NOT NULL,
  machine_id TEXT NOT NULL DEFAULT '',
  usage_note TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL CHECK (
    updated_by IN ('human', 'system')
    OR (updated_by GLOB 'human:M-[1-9]*'
        AND substr(updated_by, 9) NOT GLOB '*[^0-9]*')
  ),
  PRIMARY KEY (project_id, scope, key, machine_id),
  CHECK ((scope = 'machine') = (machine_id <> ''))
);
INSERT INTO capability_guides_c987
  SELECT project_id, scope, key, machine_id, usage_note, updated_at, updated_by
  FROM capability_guides;
DROP TABLE capability_guides;
ALTER TABLE capability_guides_c987 RENAME TO capability_guides;
