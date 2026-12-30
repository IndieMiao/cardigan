-- C-1104: the project icon the owner set, one emoji (domain project-icon.ts).
-- Null shows the default derived from the project's creation order; the
-- default is never stored.
ALTER TABLE projects ADD COLUMN icon TEXT;
