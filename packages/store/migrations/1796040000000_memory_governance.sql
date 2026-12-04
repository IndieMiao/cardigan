-- C-882: layered memory M2 (governance).
--
-- memory_usage counts how often Agents read an entry (get_memory) and were
-- given its summary (launch injection or a get_updates push). Bookkeeping
-- only: nothing is gated by it; the memory page shows it and lists entries
-- nobody has used for long.
CREATE TABLE memory_usage (
  project_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  gets INTEGER NOT NULL DEFAULT 0,
  injections INTEGER NOT NULL DEFAULT 0,
  last_get_at TEXT,
  last_injected_at TEXT,
  PRIMARY KEY (project_id, entry_id)
);

-- Key groups (`release` of `release/version`) whose owner confirmation the
-- owner delegated to PM Office. Only the owner writes rows; every change is
-- also a memory event (memory_owner_delegation_changed).
CREATE TABLE memory_owner_delegations (
  project_id TEXT NOT NULL,
  key_group TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, key_group)
);
