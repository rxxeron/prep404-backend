-- 0058: a hint that passed its checks, kept for every learner who asks the same thing about the same question.
-- Only requests the app writes itself are kept, and only the reply: no learner, no question text, nothing they typed.
CREATE TABLE ai.saved_hints (
  key         text PRIMARY KEY,                     -- sha256 of the AI server, the persona and the exact request, so a corrected question gets a new hint
  body        text NOT NULL,
  model       text NOT NULL,
  uses        integer NOT NULL DEFAULT 0,           -- how often the AI did not have to run
  created_at  timestamptz NOT NULL
);
