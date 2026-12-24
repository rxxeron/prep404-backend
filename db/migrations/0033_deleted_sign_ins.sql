-- 0033: deleting an account also removes its sign-in at the auth provider. The row remembers when that was done, so a
-- failed call is tried again and accounts deleted before this are caught up.
SET search_path = identity, public;

ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_removed_at timestamptz;
CREATE INDEX IF NOT EXISTS users_sign_in_to_remove ON users (deleted_at) WHERE status = 'deleted' AND auth_removed_at IS NULL;
