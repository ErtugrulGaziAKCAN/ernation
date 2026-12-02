-- Plan 7 Task 3 (P7-R14/F7, P7-R17/F10): Notion's data source id of a database. NULL means the
-- database id is its data source id (every database made in ErNation); Plan 8 keeps Notion's id
-- here for an imported one. Every copy of a databases row leaves it NULL; a version restore keeps it.
ALTER TABLE databases ADD COLUMN data_source_id TEXT;
CREATE UNIQUE INDEX databases_data_source ON databases (data_source_id) WHERE data_source_id IS NOT NULL;
