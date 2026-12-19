-- Private-university model tests, past papers (question sets), and shared stimulus passages.
CREATE TABLE IF NOT EXISTS content.passages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('cloze', 'reading', 'word_box', 'data_table', 'figure')),
  title text,
  instructions text,
  body text NOT NULL,
  word_box text[] NOT NULL DEFAULT '{}',
  subject_code text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS passages_subject_idx ON content.passages (subject_code, created_at DESC);

CREATE TABLE IF NOT EXISTS content.question_sets (
  code text PRIMARY KEY,
  title text NOT NULL,
  institution_code text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('past_paper', 'model_test', 'book', 'original')),
  exam_year int,
  session text CHECK (session IS NULL OR session IN ('spring', 'summer', 'fall')),
  edition text,
  blueprint_code text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'ready', 'retired')),
  sections jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS question_sets_lookup_idx
  ON content.question_sets (institution_code, source_kind, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS content.question_set_items (
  set_code text NOT NULL REFERENCES content.question_sets(code) ON DELETE CASCADE,
  section_code text NOT NULL,
  position int NOT NULL,
  question_id uuid NOT NULL REFERENCES content.questions(id) ON DELETE CASCADE,
  PRIMARY KEY (set_code, position),
  UNIQUE (set_code, question_id)
);

CREATE INDEX IF NOT EXISTS question_set_items_question_idx ON content.question_set_items (question_id);
