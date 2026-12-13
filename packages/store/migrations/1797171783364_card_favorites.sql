-- C-982: a person's card favorites, one row per member × project × card with
-- the time it was favorited. A personal Workbench marker: it appends no event
-- and no timeline entry, and the Agent-facing command state never reads it.
CREATE TABLE card_favorites (
  member_id    TEXT NOT NULL REFERENCES members (id) ON DELETE CASCADE,
  project_id   TEXT NOT NULL,
  card_id      TEXT NOT NULL,
  favorited_at TEXT NOT NULL,
  PRIMARY KEY (member_id, project_id, card_id),
  FOREIGN KEY (project_id, card_id) REFERENCES cards (project_id, id) ON DELETE CASCADE
);
CREATE INDEX card_favorites_by_time
  ON card_favorites (member_id, project_id, favorited_at);

-- Every change advances the project's `card_favorites` version, so the
-- Workbench card list and card detail caches (keyed per member) refresh. The
-- Agent command-state version leaves this collection out. A repeated favorite
-- or unfavorite changes no row and fires nothing.
CREATE TRIGGER card_favorites_insert AFTER INSERT ON card_favorites BEGIN
  INSERT INTO command_versions VALUES (NEW.project_id, 'card_favorites', 1)
    ON CONFLICT (project_id, collection) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER card_favorites_update AFTER UPDATE ON card_favorites BEGIN
  INSERT INTO command_versions VALUES (OLD.project_id, 'card_favorites', 1)
    ON CONFLICT (project_id, collection) DO UPDATE SET version = version + 1;
  INSERT INTO command_versions VALUES (NEW.project_id, 'card_favorites', 1)
    ON CONFLICT (project_id, collection) DO UPDATE SET version = version + 1;
END;
CREATE TRIGGER card_favorites_delete AFTER DELETE ON card_favorites BEGIN
  INSERT INTO command_versions VALUES (OLD.project_id, 'card_favorites', 1)
    ON CONFLICT (project_id, collection) DO UPDATE SET version = version + 1;
END;
