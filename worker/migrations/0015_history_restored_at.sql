-- Plan 3 Task 10 fix round 1: a restore row keeps the time of the version it restored, so its
-- "Geri yüklendi: {date}" label survives thinning removing that version.
ALTER TABLE history ADD COLUMN restored_from_at INTEGER;
