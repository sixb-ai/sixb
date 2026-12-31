-- Members a project adds before they sign in, and the values of its user attributes.
--
-- `joined_at` is a user's first sign-in, whatever their status: an active user without one is
-- pending, and one suspended before their first sign-in is pending again once reactivated. Everyone
-- here when the column arrives joined when their account was created.
ALTER TABLE auth_users ADD COLUMN joined_at TEXT;
ALTER TABLE auth_users ADD COLUMN attributes TEXT NOT NULL DEFAULT '{}';

UPDATE auth_users SET joined_at = created_at;
