// What a restore's close rebuilds from the restored `pages` and `databases` instead of copying (P9-R90). The
// triggers that keep these in step are off while a restore is open and a night does not carry the tables they
// write (shared/src/backup/tables.ts: `row_access` and `relation_refs` are skip), so the close derives them once,
// before the triggers come back and the search index is rebuilt (the index reads `pages.search_acl`, which
// reads `pages.row_granted`).
//
// The SQL is the one the migrations run, kept in step by a test: 0036's grants (`row_access_spec`, the
// derived-grants SELECT, the `row_granted` flip) and 0042's `relation_refs` backfill.

/** 0036's `databases.row_access_spec` for a schema column `schema`: the people properties that grant, NULL when none does. */
const SPEC = (schema: string) => `NULLIF((SELECT json_group_array(json_array(s.value ->> '$.id', s.value ->> '$.config.row_access'))
  FROM json_each(${schema}, '$.properties') s
  WHERE s.value ->> '$.type' = 'people'
    AND s.value ->> '$.config.row_access' IN ('view','comment','edit_content','edit','full')), '[]')`;

/** The statements, in order; they run in the close batch while the restore's triggers are still dropped. */
export const REBUILD_DERIVED: string[] = [
  // The spec of every database from its schema (only where it differs: a schema is a large cell to rewrite).
  `UPDATE databases SET row_access_spec = ${SPEC('databases.schema')} WHERE row_access_spec IS NOT ${SPEC('databases.schema')}`,
  // Every grant derived from the rows' people values, the highest level when several properties list the person.
  'DELETE FROM row_access',
  `INSERT INTO row_access (page_id, user_id, database_id, level)
   SELECT page_id, user_id, database_id, level FROM (
     SELECT r.id AS page_id, u.value AS user_id, r.parent_id AS database_id,
            CASE MAX(CASE s.value ->> 1 WHEN 'view' THEN 1 WHEN 'comment' THEN 2 WHEN 'edit_content' THEN 3 WHEN 'edit' THEN 4 WHEN 'full' THEN 5 END)
              WHEN 1 THEN 'view' WHEN 2 THEN 'comment' WHEN 3 THEN 'edit_content' WHEN 4 THEN 'edit' WHEN 5 THEN 'full' END AS level
     FROM pages r JOIN databases d ON d.page_id = r.parent_id
       JOIN json_each(d.row_access_spec) s
       JOIN json_each(r.props, '$."' || (s.value ->> 0) || '"') u
       JOIN users gu ON gu.id = u.value
     WHERE r.kind = 'row' AND r.template = 0 AND r.under_template = 0 AND u.type = 'text'
     GROUP BY r.id, u.value
   ) WHERE true`,
  // The flag the search token and the tree read: set exactly while the row holds a grant, whatever the night said.
  `UPDATE pages SET row_granted = EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = pages.id)
   WHERE row_granted IS NOT EXISTS (SELECT 1 FROM row_access ga WHERE ga.page_id = pages.id)`,
  // The reverse index of relation values (0042).
  'DELETE FROM relation_refs',
  `INSERT OR IGNORE INTO relation_refs (to_id, from_id)
   SELECT v.value, p.id FROM pages p, json_each(p.props) k, json_each(CASE WHEN k.type = 'array' THEN k.value ELSE '[]' END) v
   WHERE p.kind = 'row' AND p.props IS NOT NULL AND v.type = 'text' AND length(v.value) = 36 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = v.value)`,
];
