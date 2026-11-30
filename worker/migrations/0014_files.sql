-- Plan 3 Task 8: files (images and attachments) in the `Files` Durable Object, 1 MB chunks
-- (spec §2: no R2). The `files` table itself is from 0001 (id, page_id, name, mime, size,
-- chunks, created_by, created_at); this adds its page index, for the download check and the
-- trash purge, and the quota rows: `files_bytes` is the sum of every stored file's size
-- (reserved before the bytes are written), `max_file_mb` the owner's per-file limit (1–100).
-- The 0013 number is taken by page_options, so this is 0014 (the plan's file list said 0013).
CREATE INDEX files_page ON files(page_id);
INSERT INTO meta (key, value) VALUES ('files_bytes', '0'), ('max_file_mb', '20');
