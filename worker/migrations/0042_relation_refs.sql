-- Plan 8 go-live fixes: a reverse index of the ids that database rows hold in array values (relation
-- values), so deleting a row for good finds the rows that name it by `to_id` instead of reading every
-- row of every related database (the planner audit's F23 finding: 9,093 rows read for a subtree of 2).
-- One entry per (target id, row that holds it), no value or property key: the cleanup re-reads the
-- holders and checks their real values, so a stale entry costs one read and a missing one never
-- happens (the triggers below keep every write path honest, whatever statement writes `props`).
-- Only 36-character text elements that are no user id are indexed (row ids are UUIDs): select and
-- multi-select option ids are shorter, and people values (user ids) would cost a written row per
-- assigned row for nothing. `from_id` has no index of its own: removals go through `to_id` (the old
-- and new values), so a relation value costs ONE written row, not two.
CREATE TABLE relation_refs (to_id TEXT NOT NULL, from_id TEXT NOT NULL, PRIMARY KEY (to_id, from_id)) WITHOUT ROWID;

INSERT OR IGNORE INTO relation_refs (to_id, from_id)
SELECT v.value, p.id FROM pages p, json_each(p.props) k, json_each(CASE WHEN k.type = 'array' THEN k.value ELSE '[]' END) v
WHERE p.kind = 'row' AND p.props IS NOT NULL AND v.type = 'text' AND length(v.value) = 36 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = v.value);

CREATE TRIGGER relation_refs_ai AFTER INSERT ON pages WHEN NEW.kind = 'row' AND NEW.props IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO relation_refs (to_id, from_id)
  SELECT v.value, NEW.id FROM json_each(NEW.props) k, json_each(CASE WHEN k.type = 'array' THEN k.value ELSE '[]' END) v
  WHERE v.type = 'text' AND length(v.value) = 36 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = v.value);
END;

-- Entries for values that left, then entries for values that came; unchanged values write nothing.
CREATE TRIGGER relation_refs_au AFTER UPDATE OF props ON pages WHEN OLD.kind = 'row' AND OLD.props IS NOT NEW.props
BEGIN
  DELETE FROM relation_refs WHERE from_id = OLD.id AND to_id IN (
    SELECT v.value FROM json_each(OLD.props) k, json_each(CASE WHEN k.type = 'array' THEN k.value ELSE '[]' END) v WHERE v.type = 'text' AND length(v.value) = 36 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = v.value)
  ) AND to_id NOT IN (
    SELECT v.value FROM json_each(NEW.props) k, json_each(CASE WHEN k.type = 'array' THEN k.value ELSE '[]' END) v WHERE v.type = 'text' AND length(v.value) = 36 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = v.value)
  );
  INSERT OR IGNORE INTO relation_refs (to_id, from_id)
  SELECT v.value, NEW.id FROM json_each(NEW.props) k, json_each(CASE WHEN k.type = 'array' THEN k.value ELSE '[]' END) v
  WHERE v.type = 'text' AND length(v.value) = 36 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = v.value);
END;

CREATE TRIGGER relation_refs_ad AFTER DELETE ON pages WHEN OLD.kind = 'row' AND OLD.props IS NOT NULL
BEGIN
  DELETE FROM relation_refs WHERE from_id = OLD.id AND to_id IN (
    SELECT v.value FROM json_each(OLD.props) k, json_each(CASE WHEN k.type = 'array' THEN k.value ELSE '[]' END) v WHERE v.type = 'text' AND length(v.value) = 36 AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = v.value)
  );
END;
