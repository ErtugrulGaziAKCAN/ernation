-- Plan 6 Task 7: the Inbox. The unread count (GET /api/inbox/count, the sidebar badge) scans a
-- reader's unread, unarchived notifications newest first and stops at 100 (F34); with only
-- `notifications_user` it would also walk every read item left in the Inbox, so a reader who never
-- archives would pay for all of them on every count. Partial: a read or archived notification
-- leaves it (one index write when it is marked read or archived), and the dedupe probe of
-- `noticeStatements` (an unread, unarchived row of the same person, page and kind) can use it too.
CREATE INDEX notifications_unread ON notifications (user_id, created_at) WHERE read_at IS NULL AND archived_at IS NULL;
