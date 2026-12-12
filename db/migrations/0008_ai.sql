-- ai: tutor conversations, quotas and moderation. A learner's chats are deleted on user.deleted.
SET search_path = ai, public;

CREATE TABLE fleet_nodes (
  id          text PRIMARY KEY,
  base_url    text NOT NULL CHECK (base_url ~ '^https://'),
  priority    smallint NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  last_ok_at  timestamptz
);
CREATE TABLE conversations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL,
  persona           text NOT NULL CHECK (persona IN ('tutor', 'bhaiya_mentor')),
  question_id       uuid,
  question_version  integer,                           -- the exact version the chat is about
  created_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz,                        -- hidden from the learner, kept while a report is open
  CHECK (question_version IS NULL OR question_id IS NOT NULL)
);
CREATE INDEX conversations_user_live ON conversations (user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE TABLE messages (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role             text NOT NULL CHECK (role IN ('user', 'assistant')),
  body             text NOT NULL,
  model            text,
  node_id          text REFERENCES fleet_nodes(id),     -- which AI server answered
  input_tokens     integer,
  output_tokens    integer,
  latency_ms       integer,
  feedback         text CHECK (feedback IN ('up', 'down')),
  at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_conv ON messages (conversation_id, id);
CREATE INDEX messages_node ON messages (node_id, at) WHERE node_id IS NOT NULL;
CREATE TABLE response_reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id   bigint NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  reason       text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'actioned', 'dismissed')),
  review_note  text,
  reviewed_by  uuid,
  reviewed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, user_id)
);
CREATE INDEX response_reports_open ON response_reports (created_at) WHERE status = 'open';
CREATE TABLE usage_daily (
  user_id   uuid NOT NULL,
  day       date NOT NULL,
  requests  integer NOT NULL DEFAULT 0,
  tokens    bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
CREATE TABLE entitlements (                            -- copy of billing's subscription state
  user_id      uuid PRIMARY KEY,
  features     text[] NOT NULL,
  valid_until  timestamptz NOT NULL,
  coverage     jsonb NOT NULL DEFAULT '{}',            -- feature → its own end time
  revision     bigint NOT NULL DEFAULT 0               -- billing's per-learner counter; older snapshots are ignored
);
