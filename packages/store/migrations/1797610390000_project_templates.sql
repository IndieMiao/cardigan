-- C-1039: project templates, the whole default setup of a new project, kept
-- in versions. Global (not per project). The built-in "general" template lives
-- in code and has no row here. Every version is immutable; an edit inserts the
-- next version. Contents are validated in the domain before every write.
CREATE TABLE project_templates (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE project_template_versions (
  template_id TEXT NOT NULL REFERENCES project_templates (id),
  version INTEGER NOT NULL CHECK (version >= 1),
  -- JSON ProjectTemplateContent.
  content TEXT NOT NULL,
  -- JSON: how this version came to be (blank, a template, a project, an edit).
  origin TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (template_id, version)
);
-- Which template version a project was created from. The project keeps its
-- own copies of the values; later template versions never reach it.
CREATE TABLE project_template_uses (
  project_id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  template_version INTEGER NOT NULL CHECK (template_version >= 1),
  applied_at TEXT NOT NULL,
  applied_by TEXT NOT NULL
);
