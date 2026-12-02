-- Database templates (Plan 6 Task 8, spec §4): a template is a row page of its database with
-- `template = 1` (title, icon, values, body and sub-pages). The Workspace DO keeps it in its cache
-- as a row with `template: true` and every row consumer leaves it out (F10). `default_template`:
-- the template "Yeni" uses for every view of the database that names none of its own (a view's
-- own default is `FullView.default_template`). The index lists a database's templates in order.
-- (0022 search, 0023 comments and 0024 links are Plan 6 Tasks 1, 3 and 6.)
ALTER TABLE pages ADD COLUMN template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1));
ALTER TABLE databases ADD COLUMN default_template TEXT;
CREATE INDEX pages_templates ON pages (parent_id, position) WHERE template = 1;
-- P6-R68: every page under a template page is template content (writes need `edit` and the web
-- session). `under_template` says so without a walk: 1 on a page whose parent is a template or is
-- under one, kept by page create, row create, copies and moves (as `under_row` is). No template
-- exists before this migration, so 0 is right for every existing page.
ALTER TABLE pages ADD COLUMN under_template INTEGER NOT NULL DEFAULT 0 CHECK (under_template IN (0, 1));
