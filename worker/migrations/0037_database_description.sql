-- Plan 7 Task 9b (P7-R78): a database's description, Notion's rich text under its title. The JSON
-- of the description's inline content (InlineContent[], as a rich_text value holds it, at most
-- MAX_TEXT_CHARS characters: shared `databaseDescription`), or NULL for none. Written with the
-- database (POST /api/databases) and its page (PATCH /api/pages/:id); read with the database, a page
-- mention the reader cannot see masked in D1 (worker/src/databases/description.ts).
-- (0035 and 0036 are reserved for other Plan 7 tasks.)
ALTER TABLE databases ADD COLUMN description TEXT;
