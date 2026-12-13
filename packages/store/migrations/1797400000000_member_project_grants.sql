-- C-988 (ADR 0013 §3.2): which projects a member or observer may access, and
-- with which role. The administrator has no rows: it reaches every project.
-- The effective role is computed on every request as the lower of the global
-- role and `role`, so a global demotion takes effect without touching rows.
CREATE TABLE member_project_grants (
  member_id  TEXT NOT NULL REFERENCES members(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  role       TEXT NOT NULL CHECK (role IN ('member', 'observer')),
  granted_at TEXT NOT NULL,
  granted_by TEXT REFERENCES members(id),
  PRIMARY KEY (member_id, project_id)
);
CREATE INDEX member_project_grants_by_project
  ON member_project_grants(project_id);
