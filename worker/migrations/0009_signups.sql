-- Self sign-up with owner approval (Plan 2): a new account waits as 'pending'
-- and reaches nothing but /auth/me and logout until the owner approves it.
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending'));
ALTER TABLE users ADD COLUMN signup_via TEXT CHECK (signup_via IS NULL OR signup_via IN ('password', 'google'));
CREATE INDEX users_status ON users (status);
