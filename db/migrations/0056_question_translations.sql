-- 0056: a question in the other language. Made by the AI when a learner asks for it, checked, and kept for everybody after them.
CREATE TABLE ai.translations (
  key         text PRIMARY KEY,                     -- sha256 of the language asked for and the exact text, so a corrected question is translated again
  lang        text NOT NULL CHECK (lang IN ('bn', 'en')),
  stem        text NOT NULL,
  options     jsonb NOT NULL,
  model       text NOT NULL,
  created_at  timestamptz NOT NULL
);
-- new translations a learner asked for today, counted apart from their messages to the tutor
ALTER TABLE ai.usage_daily ADD COLUMN translations integer NOT NULL DEFAULT 0;
