-- Per-user granular staff module permissions, rich blueprint/cycle metadata, and topic-curated exams.

ALTER TABLE identity.staff_members
  ADD COLUMN IF NOT EXISTS permissions text[];

ALTER TABLE content.admission_cycles
  ADD COLUMN IF NOT EXISTS semester text,
  ADD COLUMN IF NOT EXISTS requirements jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS question_types jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE content.blueprints
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS semester text,
  ADD COLUMN IF NOT EXISTS requirements jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS question_types jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE content.exams
  ADD COLUMN IF NOT EXISTS curated_topic_ids integer[] NOT NULL DEFAULT '{}';
