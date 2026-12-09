-- C-935: the latest size of each project's run directories on a machine
-- (`runs/<project>`, every machine including the control host): the total
-- and the largest Assignments, in use and released apart, each with its
-- `temporary`. Written only by the host's run temporary sweep.
CREATE TABLE machine_run_usage (
  project_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  doc TEXT NOT NULL CHECK (json_valid(doc)),
  PRIMARY KEY (project_id, machine_id)
);
