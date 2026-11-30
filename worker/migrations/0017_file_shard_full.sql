-- Fix round N7: a shard whose Files object reported SQLITE_FULL stays skipped. `full_bytes` is the
-- shard's D1 byte count when that happened (NULL: it takes files). The daily recount puts the
-- true sums back in `bytes` but clears `full_bytes` only once the shard's real usage dropped
-- FILES_FULL_MARGIN below it (a purge freed that much in the object too); before, the recount
-- lowered the count and the next upload to that shard failed with 413 again.
ALTER TABLE file_shards ADD COLUMN full_bytes INTEGER;
