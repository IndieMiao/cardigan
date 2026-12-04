-- C-883: layered memory M3. The role and global layers are cross-project and
-- live in memory_entries under the reserved storage space project_id '*'
-- (project ids never contain '*'); employee notes live in their project with
-- scope 'employee'. Neither needs a schema change. This table remembers which
-- layer conflicts (an employee note using a confirmed key, a non-rule meeting
-- a rule of a broader layer) PM Office's current session has been told about,
-- by the conflict's line. Bookkeeping only: losing it repeats a notice once.
CREATE TABLE memory_conflict_notices (
  project_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  line TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, assignment_id, line)
);
