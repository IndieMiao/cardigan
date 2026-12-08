-- C-927: processes an Agent session left on a worker (attributed by cwd,
-- arguments, environment or ancestor to an Assignment's run directory,
-- worktree or build checkout) that no live Assignment owns, or whose session
-- CLI is gone. Holds the latest long-running observation per project and
-- machine plus processes the sweep could not stop; rows of processes no
-- longer seen are removed. PIDs stay in host diagnostics, never in events.
CREATE TABLE machine_orphan_processes (
 project TEXT NOT NULL,
 machine TEXT NOT NULL,
 pid INTEGER NOT NULL,
 started TEXT NOT NULL,
 name TEXT NOT NULL,
 assignment_ids TEXT NOT NULL,
 basis TEXT NOT NULL,
 session TEXT,
 running_seconds INTEGER NOT NULL,
 cpu_seconds INTEGER NOT NULL,
 first_seen_at TEXT NOT NULL,
 last_seen_at TEXT NOT NULL,
 stop_reason TEXT,
 stop_failed_at TEXT,
 PRIMARY KEY (project, machine, pid, started)
);
