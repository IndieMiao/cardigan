-- C-1046: `cardigan project delete --archive` keeps a project's data but takes
-- it out of every project list and loop; `project restore` clears the mark.
ALTER TABLE projects ADD COLUMN archived_at TEXT;

-- C-1046: projects removed by `cardigan project delete`, append-only. A Store
-- forgets the cached state of every project listed here after its own last
-- look, and the guard triggers (project-retirement.ts) drop any later write
-- of such a project's rows until a project with that id is created again.
CREATE TABLE deleted_projects (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);
CREATE INDEX deleted_projects_id ON deleted_projects (id);
