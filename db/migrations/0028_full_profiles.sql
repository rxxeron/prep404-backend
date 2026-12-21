-- Full profiles for every user and staff member, profile pictures, and the mentor card learners see.

-- University and subjects may be shown; date of birth, student id, address and WhatsApp number are one encrypted value.
CREATE TABLE identity.profile_details (
  user_id      uuid PRIMARY KEY REFERENCES identity.users(id) ON DELETE CASCADE,
  university   text CHECK (length(university) <= 120),
  subjects     text[] NOT NULL DEFAULT '{}' CHECK (cardinality(subjects) <= 12),
  private_enc  bytea,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- One picture per person. The id changes with every upload, so a picture's address can be cached for good.
CREATE TABLE identity.avatars (
  user_id     uuid PRIMARY KEY REFERENCES identity.users(id) ON DELETE CASCADE,
  id          uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  jpeg        bytea NOT NULL CHECK (length(jpeg) <= 153600),
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Copy of each person's public card (user.card_changed), used to show a learner who their mentor is.
CREATE TABLE community.people (
  user_id       uuid PRIMARY KEY,
  display_name  text NOT NULL,
  avatar_url    text,
  university    text,
  revision      bigint NOT NULL
);
