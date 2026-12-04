-- C-884: layered memory M4 (repository drift).
--
-- One row per `repo:<path>@<commit>` source of an entry's current revision
-- that waits for review: the baseline has newer commits touching the path,
-- or the cited commit cannot be compared. Written by the host's drift pass;
-- a row whose revision is no longer current (the entry was edited) or whose
-- source holds again is removed by the next pass. Advisory only.
CREATE TABLE memory_source_drift (
  project_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  path TEXT NOT NULL,
  commit_ref TEXT NOT NULL,
  reason TEXT NOT NULL,
  latest_commit TEXT,
  commits INTEGER NOT NULL DEFAULT 0,
  baseline_branch TEXT NOT NULL,
  baseline_sha TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  PRIMARY KEY (project_id, revision_id, source_ref)
);
