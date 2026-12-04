-- C-881: which project memory each Assignment's current session has been
-- shown, and at which revision. A launch replaces the Assignment's rows with
-- the pinned entries it injected; each get_updates compares what applies now
-- (pinned for the role, on_match for the work item) with these rows, tells
-- the session what changed and records the new view. Bookkeeping only:
-- nothing here gates anything, and losing it only repeats a notice.
CREATE TABLE memory_briefings (
  project_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('pinned', 'on_match')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, assignment_id, entry_id)
);
