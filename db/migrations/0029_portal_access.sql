-- A super admin chooses which portals a person may enter and which tabs they get; people without an account are invited.

ALTER TABLE identity.staff_members
  ADD COLUMN access       jsonb CHECK (access IS NULL OR jsonb_typeof(access) = 'object'),  -- {"admin":[tabs],"staff":[tabs],"mentor":[tabs]}; null = the role decides
  ADD COLUMN invited_at   timestamptz,                                                      -- when the last invitation was sent; null = already had an account
  ADD COLUMN accepted_at  timestamptz;                                                      -- an invited person's first sign-in to a portal

-- The last access choice applied to teacher and mentor records, so events arriving out of order cannot restore old access.
CREATE TABLE community.portal_access (
  user_id  uuid PRIMARY KEY,
  version  integer NOT NULL
);
