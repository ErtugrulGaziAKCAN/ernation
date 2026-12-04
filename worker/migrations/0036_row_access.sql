-- Row access through a person property (Plan 5b Task 1, spec §7, parity §2.10 Kişi): a people
-- property whose config has `row_access` (view … full) gives every person listed in it that level on
-- the row's page. `row_access` holds the grants derived from the rows' people values, the highest
-- level when several properties list the same person. Only the triggers below write `row_access`,
-- `databases.row_access_spec` and `pages.row_granted`, so every row writer (cell edits, createRows,
-- forms, imports, copies, restores, moves, schema ops, /v1, the Notion import, purges) stays in step
-- without being touched (D2).
--
-- * `databases.row_access_spec`: `[[propId, level], …]` of the schema's people properties that grant,
--   NULL when none does. The row triggers read only this column (one row of `databases`), never the
--   schema, and only for a row (R14/F9).
-- * `pages.row_granted`: 1 while the row has at least one grant. It feeds search from Task 6's
--   migration (0041, P5b-R33) on; nothing reads it here.
-- * Templates (`template = 1`) and pages under a template (`under_template = 1`) never grant
--   (R22/F17), and a page that stops being a row (movePage to a page, R17/F12) loses every grant in
--   the same statement.
--
-- Recursive triggers are off. These triggers write other tables or columns than the ones they watch
-- (as `databases_schema_version` does, 0018): `row_granted` is in no trigger's column list here or in
-- 0019's `rows_version_au`, and `row_access_spec` is not `schema`, so nothing fires again.
--
-- Writes: a row write that leaves every granting people value as it was writes no `row_access` row
-- and no `row_granted`; one that changes them writes only the grants that changed (the upsert skips
-- an equal level, the delete removes only the people no longer listed) and `row_granted` only when the
-- row gains its first grant or loses its last.
--
-- No config has `row_access` before this migration, so `row_access` starts empty, every
-- `row_access_spec` is NULL and every `row_granted` is 0: there is no backfill statement (R24/F19).
-- The migration writes no table row: `CREATE TABLE`/`CREATE INDEX` on an empty table and
-- `ADD COLUMN` with a constant default change only the schema (0 writes per 1,000 rows).
CREATE TABLE row_access (
  page_id TEXT NOT NULL, user_id TEXT NOT NULL, database_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('view','comment','edit_content','edit','full')),
  PRIMARY KEY (page_id, user_id)
) WITHOUT ROWID;
CREATE INDEX row_access_user ON row_access (user_id, database_id, page_id, level);
ALTER TABLE databases ADD COLUMN row_access_spec TEXT; -- NULL: no people property grants
ALTER TABLE pages ADD COLUMN row_granted INTEGER NOT NULL DEFAULT 0; -- 1 while the row has a grant (search, D9)

-- The derived grants of a set of rows (every trigger repeats this shape with its row filter; CTEs
-- are not allowed in trigger bodies):
--   SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id, <level of MAX(rank)> AS level
--   FROM pages r JOIN databases d ON d.page_id = r.parent_id
--     JOIN json_each(d.row_access_spec) s
--     JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
--     JOIN users gu ON gu.id = u.value
--   WHERE <rows> AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'
--   GROUP BY r.id, u.value
-- "Sync rows X" is three statements: delete the grants of X no longer derived (a page of X that no
-- longer grants, being no row, a template or under one, derives none, so all its grants go); upsert
-- the derived ones, writing only a changed level or database; flip `row_granted` where it differs.
-- `row_access_au` and `row_access_spec_au` run all three. The insert triggers (`row_access_ai`,
-- `row_access_spec_ai`) only add: they upsert and turn `row_granted` from 0 to 1, with no delete and
-- no 1 → 0 flip. That is enough because a fresh page id holds no grant (`row_access_ad` removes a
-- deleted row's) and every insert in worker/src leaves `row_granted` at its default 0. A copy or
-- restore that writes `pages` directly must not copy `row_granted` (Plan 9 carry).

-- A row insert into a database whose schema grants (an insert anywhere else pays one `databases`
-- primary-key read; a non-row page pays nothing: the CASE probes rows only). Upsert and the 0 → 1
-- flip only (see above).
CREATE TRIGGER row_access_ai AFTER INSERT ON pages
WHEN CASE WHEN new.kind = 'row' AND new.template = 0 AND new.under_template = 0
  THEN EXISTS (SELECT 1 FROM databases d WHERE d.page_id = new.parent_id AND d.row_access_spec IS NOT NULL) ELSE 0 END
BEGIN
  INSERT INTO row_access (page_id, user_id, database_id, level)
  SELECT page_id, user_id, database_id, level FROM (
    SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id,
           CASE MAX(CASE s.value ->> 1 WHEN 'view' THEN 1 WHEN 'comment' THEN 2 WHEN 'edit_content' THEN 3 WHEN 'edit' THEN 4 WHEN 'full' THEN 5 END)
             WHEN 1 THEN 'view' WHEN 2 THEN 'comment' WHEN 3 THEN 'edit_content' WHEN 4 THEN 'edit' WHEN 5 THEN 'full' END AS level
    FROM pages r JOIN databases d ON d.page_id = r.parent_id
      JOIN json_each(d.row_access_spec) s
      JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
      JOIN users gu ON gu.id = u.value
    WHERE r.rid = new.rid AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'
    GROUP BY r.id, u.value
  ) WHERE true
  ON CONFLICT (page_id, user_id) DO UPDATE SET level = excluded.level, database_id = excluded.database_id
    WHERE row_access.level IS NOT excluded.level OR row_access.database_id IS NOT excluded.database_id;
  UPDATE pages SET row_granted = 1
  WHERE rid = new.rid AND row_granted = 0 AND EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = new.id);
END;

-- A row's (or a page's that was or becomes a row) granting columns changed: its kind, template flag,
-- template ancestry or database, or the value of a property in its database's spec (read only when
-- the props differ at all; one `databases` row). Page↔row moves (movePage) and moves between
-- databases sync here.
CREATE TRIGGER row_access_au AFTER UPDATE OF props, template, under_template, parent_id, kind ON pages
WHEN (old.kind = 'row' OR new.kind = 'row') AND (
  new.kind IS NOT old.kind OR new.template IS NOT old.template OR new.under_template IS NOT old.under_template
  OR new.parent_id IS NOT old.parent_id
  OR CASE WHEN old.props IS NOT new.props
       THEN EXISTS (SELECT 1 FROM databases d, json_each(d.row_access_spec) s WHERE d.page_id = new.parent_id
              AND (old.props -> ('$."' || (s.value ->> 0) || '"')) IS NOT (new.props -> ('$."' || (s.value ->> 0) || '"'))) ELSE 0 END)
BEGIN
  DELETE FROM row_access WHERE page_id = new.id AND user_id NOT IN (
    SELECT u.value
    FROM pages r JOIN databases d ON d.page_id = r.parent_id
      JOIN json_each(d.row_access_spec) s
      JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
      JOIN users gu ON gu.id = u.value
    WHERE r.rid = new.rid AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text');
  INSERT INTO row_access (page_id, user_id, database_id, level)
  SELECT page_id, user_id, database_id, level FROM (
    SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id,
           CASE MAX(CASE s.value ->> 1 WHEN 'view' THEN 1 WHEN 'comment' THEN 2 WHEN 'edit_content' THEN 3 WHEN 'edit' THEN 4 WHEN 'full' THEN 5 END)
             WHEN 1 THEN 'view' WHEN 2 THEN 'comment' WHEN 3 THEN 'edit_content' WHEN 4 THEN 'edit' WHEN 5 THEN 'full' END AS level
    FROM pages r JOIN databases d ON d.page_id = r.parent_id
      JOIN json_each(d.row_access_spec) s
      JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
      JOIN users gu ON gu.id = u.value
    WHERE r.rid = new.rid AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'
    GROUP BY r.id, u.value
  ) WHERE true
  ON CONFLICT (page_id, user_id) DO UPDATE SET level = excluded.level, database_id = excluded.database_id
    WHERE row_access.level IS NOT excluded.level OR row_access.database_id IS NOT excluded.database_id;
  UPDATE pages SET row_granted = EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = new.id)
  WHERE rid = new.rid AND row_granted IS NOT EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = new.id);
END;

CREATE TRIGGER row_access_ad AFTER DELETE ON pages WHEN old.kind = 'row' BEGIN
  DELETE FROM row_access WHERE page_id = old.id;
END;

-- A new `databases` row: its spec, then every row already under it (a copy inserts its rows before
-- its `databases` row, whose insert gate found no spec then). Nothing runs for a schema that grants
-- nothing (every new database but a granting copy). Upsert and the 0 → 1 flip only (see above).
CREATE TRIGGER row_access_spec_ai AFTER INSERT ON databases
WHEN (SELECT json_group_array(json_array(s.value ->> '$.id', s.value ->> '$.config.row_access'))
      FROM json_each(new.schema, '$.properties') s
      WHERE s.value ->> '$.type' = 'people'
        AND s.value ->> '$.config.row_access' IN ('view','comment','edit_content','edit','full')) <> '[]'
BEGIN
  UPDATE databases SET row_access_spec = NULLIF((SELECT json_group_array(json_array(s.value ->> '$.id', s.value ->> '$.config.row_access'))
          FROM json_each(new.schema, '$.properties') s
          WHERE s.value ->> '$.type' = 'people'
            AND s.value ->> '$.config.row_access' IN ('view','comment','edit_content','edit','full')), '[]')
  WHERE page_id = new.page_id;
  INSERT INTO row_access (page_id, user_id, database_id, level)
  SELECT page_id, user_id, database_id, level FROM (
    SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id,
           CASE MAX(CASE s.value ->> 1 WHEN 'view' THEN 1 WHEN 'comment' THEN 2 WHEN 'edit_content' THEN 3 WHEN 'edit' THEN 4 WHEN 'full' THEN 5 END)
             WHEN 1 THEN 'view' WHEN 2 THEN 'comment' WHEN 3 THEN 'edit_content' WHEN 4 THEN 'edit' WHEN 5 THEN 'full' END AS level
    FROM pages r JOIN databases d ON d.page_id = r.parent_id
      JOIN json_each(d.row_access_spec) s
      JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
      JOIN users gu ON gu.id = u.value
    WHERE r.parent_id = new.page_id AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'
    GROUP BY r.id, u.value
  ) WHERE true
  ON CONFLICT (page_id, user_id) DO UPDATE SET level = excluded.level, database_id = excluded.database_id
    WHERE row_access.level IS NOT excluded.level OR row_access.database_id IS NOT excluded.database_id;
  UPDATE pages SET row_granted = 1
  WHERE parent_id = new.page_id AND kind = 'row' AND row_granted = 0 AND EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = pages.id);
END;

-- A schema write whose spec differs (a schema op, a restore; a row write that only adds an option
-- leaves the spec as it was and stops at the WHEN): the column, then every row of the database.
-- D1 counts each `json_each` row as a row read, so the spec is computed only when the schema text
-- changed: the DO's batches set `schema = COALESCE(?, schema)` on every row write, and those pay
-- nothing.
CREATE TRIGGER row_access_spec_au AFTER UPDATE OF schema ON databases
WHEN CASE WHEN new.schema IS NOT old.schema
  THEN NULLIF((SELECT json_group_array(json_array(s.value ->> '$.id', s.value ->> '$.config.row_access'))
        FROM json_each(new.schema, '$.properties') s
        WHERE s.value ->> '$.type' = 'people'
          AND s.value ->> '$.config.row_access' IN ('view','comment','edit_content','edit','full')), '[]') IS NOT old.row_access_spec
  ELSE 0 END
BEGIN
  UPDATE databases SET row_access_spec = NULLIF((SELECT json_group_array(json_array(s.value ->> '$.id', s.value ->> '$.config.row_access'))
          FROM json_each(new.schema, '$.properties') s
          WHERE s.value ->> '$.type' = 'people'
            AND s.value ->> '$.config.row_access' IN ('view','comment','edit_content','edit','full')), '[]')
  WHERE page_id = new.page_id;
  DELETE FROM row_access
  WHERE page_id IN (SELECT id FROM pages WHERE parent_id = new.page_id AND kind = 'row')
    AND (page_id, user_id) NOT IN (
      SELECT r.id, u.value
      FROM pages r JOIN databases d ON d.page_id = r.parent_id
        JOIN json_each(d.row_access_spec) s
        JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
        JOIN users gu ON gu.id = u.value
      WHERE r.parent_id = new.page_id AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text');
  INSERT INTO row_access (page_id, user_id, database_id, level)
  SELECT page_id, user_id, database_id, level FROM (
    SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id,
           CASE MAX(CASE s.value ->> 1 WHEN 'view' THEN 1 WHEN 'comment' THEN 2 WHEN 'edit_content' THEN 3 WHEN 'edit' THEN 4 WHEN 'full' THEN 5 END)
             WHEN 1 THEN 'view' WHEN 2 THEN 'comment' WHEN 3 THEN 'edit_content' WHEN 4 THEN 'edit' WHEN 5 THEN 'full' END AS level
    FROM pages r JOIN databases d ON d.page_id = r.parent_id
      JOIN json_each(d.row_access_spec) s
      JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
      JOIN users gu ON gu.id = u.value
    WHERE r.parent_id = new.page_id AND r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'
    GROUP BY r.id, u.value
  ) WHERE true
  ON CONFLICT (page_id, user_id) DO UPDATE SET level = excluded.level, database_id = excluded.database_id
    WHERE row_access.level IS NOT excluded.level OR row_access.database_id IS NOT excluded.database_id;
  UPDATE pages SET row_granted = EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = pages.id)
  WHERE parent_id = new.page_id AND kind = 'row' AND row_granted IS NOT EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = pages.id);
END;

-- An account deleted (a rejected or expired sign-up): the rows whose only grant was its own lose
-- `row_granted`, then its grants go.
CREATE TRIGGER row_access_users_ad AFTER DELETE ON users BEGIN
  UPDATE pages SET row_granted = 0
  WHERE id IN (SELECT page_id FROM row_access WHERE user_id = old.id) AND row_granted = 1
    AND NOT EXISTS (SELECT 1 FROM row_access o WHERE o.page_id = pages.id AND o.user_id <> old.id);
  DELETE FROM row_access WHERE user_id = old.id;
END;

-- A `databases` row deleted while rows are left under it (review F4; unreachable today:
-- purgeStatements deletes the rows in the same batch): their grants and `row_granted` go, since no
-- spec is left to derive from and no later row write would heal them. Only a database that had a
-- spec can have granted rows (`row_access_spec_au` clears them when it goes to NULL), so every other
-- delete pays nothing.
CREATE TRIGGER row_access_databases_ad AFTER DELETE ON databases WHEN old.row_access_spec IS NOT NULL BEGIN
  DELETE FROM row_access WHERE page_id IN (SELECT id FROM pages WHERE parent_id = old.page_id AND kind = 'row');
  UPDATE pages SET row_granted = 0 WHERE parent_id = old.page_id AND kind = 'row' AND row_granted = 1;
END;
