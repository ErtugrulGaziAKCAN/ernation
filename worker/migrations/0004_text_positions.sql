-- Sibling and favorite order uses fractional base-62 string keys
-- (shared/src/position.ts), compared with BINARY collation. The REAL columns of
-- 0001 would turn a numeric-looking key into a number and sort numbers before
-- text, so position becomes TEXT. No page or favorite rows exist yet (nothing
-- writes them before this migration), so no values are carried over; 'a0' is
-- the first key of an empty list.
DROP INDEX idx_pages_parent;
ALTER TABLE pages DROP COLUMN position;
ALTER TABLE pages ADD COLUMN position TEXT NOT NULL DEFAULT 'a0';
CREATE INDEX idx_pages_parent ON pages (parent_id, position);

ALTER TABLE favorites DROP COLUMN position;
ALTER TABLE favorites ADD COLUMN position TEXT NOT NULL DEFAULT 'a0';
CREATE INDEX idx_favorites_user ON favorites (user_id, position);
