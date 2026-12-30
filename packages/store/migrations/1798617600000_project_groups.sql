-- C-1106: the owner groups projects so their standing PMs can read each
-- other's cards. One row per grouped project; the primary key keeps a project
-- in at most one group. Projects without a row stay isolated. Deleting a
-- project removes its row with the rest of its data (project-retirement.ts).
CREATE TABLE project_groups (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  group_name TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT REFERENCES members(id)
);
CREATE INDEX project_groups_by_name ON project_groups(group_name);
