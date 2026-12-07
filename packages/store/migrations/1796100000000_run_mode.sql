-- C-896: the global run mode (normal / slow / rest). One row at most; a
-- missing row means normal. Each switch appends a `run_mode_changed` global
-- event in the same transaction. Kept apart from host_maintenance.
CREATE TABLE run_mode (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  doc TEXT NOT NULL CHECK (json_valid(doc))
);
