-- Invites get a public id (random UUID v4) so pending ones can be listed and
-- revoked without exposing the token hash (Task 13). Existing rows get one
-- here (same v4 expression as meta.epoch in 0001); the application sets it on
-- every new row.
ALTER TABLE invites ADD COLUMN id TEXT;
UPDATE invites SET id = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' ||
  substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)));
CREATE UNIQUE INDEX invites_id ON invites (id);
CREATE INDEX invites_email ON invites (email);
