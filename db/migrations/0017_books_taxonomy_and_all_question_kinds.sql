-- 0017: Book -> Subject -> Paper -> Chapter -> Topic hierarchy, all question kinds, and answer/explanation completeness tracking.
SET search_path = content, public;

CREATE TABLE IF NOT EXISTS books (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_book_id    text NOT NULL UNIQUE,
  slug                text NOT NULL,
  title               text NOT NULL,
  series_or_publisher text,
  subject_id          smallint REFERENCES subjects(id),
  paper               smallint NOT NULL DEFAULT 0 CHECK (paper IN (0, 1, 2)),
  exam_track          text,
  content_type        text NOT NULL DEFAULT 'question_bank',
  language            text NOT NULL DEFAULT 'bn_en',
  total_pages         integer NOT NULL DEFAULT 0 CHECK (total_pages >= 0),
  source_dataset      text NOT NULL,
  folder_hierarchy    text[] NOT NULL DEFAULT '{}',
  metadata            jsonb NOT NULL DEFAULT '{}',
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS books_subject_idx ON books (subject_id);
CREATE INDEX IF NOT EXISTS books_track_idx ON books (exam_track, content_type);

CREATE TABLE IF NOT EXISTS book_chapters (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  book_id           uuid NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  chapter_id        integer REFERENCES chapters(id),
  chapter_number    integer,
  code              text NOT NULL,
  title             text NOT NULL,
  page_start        integer,
  page_end          integer,
  section_hierarchy text[] NOT NULL DEFAULT '{}',
  UNIQUE (book_id, code)
);
CREATE INDEX IF NOT EXISTS book_chapters_book_idx ON book_chapters (book_id);
CREATE INDEX IF NOT EXISTS book_chapters_chapter_idx ON book_chapters (chapter_id);

ALTER TABLE chapters
  ADD COLUMN IF NOT EXISTS chapter_number smallint,
  ADD COLUMN IF NOT EXISTS name_bn text;

ALTER TABLE topics
  ADD COLUMN IF NOT EXISTS name_bn text,
  ADD COLUMN IF NOT EXISTS sort_order smallint NOT NULL DEFAULT 0;

ALTER TABLE questions
  DROP CONSTRAINT IF EXISTS questions_kind_check;

ALTER TABLE questions
  ADD CONSTRAINT questions_kind_check
    CHECK (kind IN ('mcq', 'cloze', 'written', 'written_analytical', 'written_essay', 'drawing', 'qa_concept', 'spatial')),
  ADD COLUMN IF NOT EXISTS book_id uuid REFERENCES books(id),
  ADD COLUMN IF NOT EXISTS book_chapter_id integer REFERENCES book_chapters(id),
  ADD COLUMN IF NOT EXISTS subtopic_label text,
  ADD COLUMN IF NOT EXISTS exam_track text,
  ADD COLUMN IF NOT EXISTS language text NOT NULL DEFAULT 'bn_en',
  ADD COLUMN IF NOT EXISTS answer_status text NOT NULL DEFAULT 'verified'
    CHECK (answer_status IN ('verified', 'needs_answer', 'needs_explanation', 'needs_both', 'ambiguous')),
  ADD COLUMN IF NOT EXISTS model_answer text,
  ADD COLUMN IF NOT EXISTS raw_metadata jsonb NOT NULL DEFAULT '{}';

CREATE INDEX IF NOT EXISTS questions_book_idx ON questions (book_id);
CREATE INDEX IF NOT EXISTS questions_book_chapter_idx ON questions (book_chapter_id);
CREATE INDEX IF NOT EXISTS questions_answer_status_idx ON questions (answer_status, kind, status);
CREATE INDEX IF NOT EXISTS questions_exam_track_idx ON questions (exam_track) WHERE exam_track IS NOT NULL;

ALTER TABLE question_versions
  ALTER COLUMN correct_option DROP NOT NULL,
  DROP CONSTRAINT IF EXISTS question_versions_correct_option_check,
  ADD CONSTRAINT question_versions_correct_option_check
    CHECK (correct_option IS NULL OR correct_option BETWEEN 1 AND 6),
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'mcq',
  ADD COLUMN IF NOT EXISTS model_answer text;

ALTER TABLE question_sources
  ADD COLUMN IF NOT EXISTS book_id uuid REFERENCES books(id),
  ADD COLUMN IF NOT EXISTS session_label text,
  ADD COLUMN IF NOT EXISTS page_number integer;
CREATE INDEX IF NOT EXISTS question_sources_book_idx ON question_sources (book_id);

CREATE OR REPLACE FUNCTION check_mcq_approvable() RETURNS trigger LANGUAGE plpgsql SET search_path = content, public AS $$
BEGIN
  IF NEW.status = 'approved' AND NEW.kind IN ('mcq', 'cloze') THEN
    IF (SELECT count(*) FROM question_options WHERE question_id = NEW.id) < 2
       OR NOT EXISTS (SELECT 1 FROM question_options WHERE question_id = NEW.id AND is_correct) THEN
      RAISE EXCEPTION 'MCQ % needs >=2 options and one correct option before approval', NEW.id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
