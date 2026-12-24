-- Many questions come from scanned books that print the answer beside the question: "7 [Ans: b]", "উত্তর: গ", or the explanation behind the
-- last option. A learner reads it before choosing. Of the 168,622 questions of 21 December 2,725 are like this, and 299 of those print
-- another answer than the one the bank marks as right.
-- Where both agree the words go and the question stays with learners. Where they don't, a teacher decides: the question goes to the
-- review list with a note that names both. Questions in an exam that is open or planned are skipped (0027), as is every question
-- that would become the copy of another. Nothing is deleted, and one line puts a batch back:
--   SELECT * FROM content.question_cleanup_undo('printed-answers');
-- It is a function because every new set of questions needs it: deploy/lightsail/question-load.sh runs it after a load.
SET search_path = content, public;
SET LOCAL statement_timeout = '10min';

/* The answers printed in these texts, as positions: "Ans: b" and "উত্তর: খ" are 2. */
CREATE FUNCTION printed_answers(texts text[]) RETURNS smallint[] LANGUAGE sql IMMUTABLE SET search_path = content, public AS $$
  SELECT coalesce(array_agg(DISTINCT (CASE WHEN strpos('abcde', x.l) > 0 THEN strpos('abcde', x.l) ELSE strpos('কখগঘঙ', x.l) END)::smallint), '{}')
  FROM (SELECT lower(m[1]) l FROM unnest(texts) t, unnest(ARRAY[
      -- "Ans: b", "Ans. (b)", "উত্তর: খ"
      '(?:(?<![A-Za-z])Ans(?:wers?)?|উত্তর)[\s*\]]*[:.ঃ=]+[\s*√–-]*\(?([a-e]|[ক-ঙ])(?![A-Za-z\u0980-\u09FF])',
      -- the second of "Ans: b,d"
      '(?:(?<![A-Za-z])Ans(?:wers?)?|উত্তর)[\s*\]]*[:.ঃ=]+[\s*]*\(?[a-e]\)?\s*[,&]\s*\(?([a-e])(?![A-Za-z])',
      -- "[Ans b]" and "Ans b" at the end: a sign is missing, but nothing else is meant
      '(?<![A-Za-z])Ans(?:wers?)?\s+\(?([a-e])\)?\s*(?:\]|[\s.।*]*$)']) r, regexp_matches(t, r, 'gi') m) x
$$;

/* A question or option without what was printed beside it. The same rules as lib/core/utils/question_clean.dart in the app. */
CREATE FUNCTION without_printed_answer(t text, is_option boolean) RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path = content, public AS $$
DECLARE
  w constant text := '\*{0,2}(?:(?:সঠিক|correct)\s+)?(?:Ans(?:wers?)?|উত্তর)';
  l constant text := '\(?(?:[a-e]|[ক-ঙ])(?![A-Za-z\u0980-\u09FF])\)?';
  s constant text := '\s*[:.ঃ=]+\*{0,2}';
  o text := t; r text;
BEGIN
  IF is_option THEN                                                  -- behind an option nothing else belongs to it
    o := regexp_replace(o, '[\s,;।.|*]+#{3,}[\s*]*(?:correct|options?|answers?|explanation|step|comprehensive|gramma(?:r|tical)|solution|solve|page|derivation|rules?|analytical|tags|ব্যাখ্যা|সমাধান|উত্তর)(?![A-Za-z]).*$', '', 'i');
    o := regexp_replace(o, '[\s,;।.|#*]+(?:ব্যাখ্যা|সমাধান|explanation|solution|solve)\s*[:ঃ].*$', '', 'i');
    o := regexp_replace(o, '[\s,;।\[(]+' || w || s || '\s*' || l || '.*$', '', 'i');
    o := regexp_replace(o, '\s+-{3,}\s*$', '');
    IF btrim(o, E' \n\t\r') = '' THEN o := t; END IF;
  END IF;
  r := o;
  o := regexp_replace(o, '\[\s*' || w || '\s*\]' || s || '\s*(?:' || l || ')?', '', 'gi');                  -- "[Ans]: c)"
  o := regexp_replace(o, '\]\s*\|+\s*' || w || s || '[^\[\]|]{0,14}\]', ']', 'gi');                          -- "[Ctg.B'22] | Ans: b]"
  o := regexp_replace(o, '\s*\|+\s*' || w || s || '[^\[\]|]{0,14}\]', ']', 'gi');                            -- "[JU'22 | Ans: b]"
  o := regexp_replace(o, '\[\s*' || w || '(?:' || s || '[^\[\]]{0,30}|\s+' || l || '\s*)\]', '', 'gi');      -- "[Ans: b]", not "[Answer in SI units]"
  o := regexp_replace(o, '\(\s*' || w || s || '[^()]{0,14}\)', '', 'gi');                                    -- "(উত্তর: খ)"
  o := regexp_replace(o, '[\s,;।\[(]+' || w || '\s*[:.ঃ=]*\*{0,2}\s*' || l || '\s*\]', '', 'gi');                 -- "… is- Ans c][11-12]"
  o := regexp_replace(o, '(?:\s*\|+|(?<=[।?]))\s*' || w || '\s*[:ঃ].*$', '', 'i');                           -- "… নির্ণয় কর। উত্তর: 5"
  o := regexp_replace(o, '\s*#{2,}\s*(?:correct\s+)?(?:' || w || '|solve|solution|explanation)(?![A-Za-z]).*$', '', 'i');
  o := regexp_replace(o, '[\s,;।\[(]+' || w || '(?:\s*[:ঃ=)\]]+\*{0,2}\s*(?:' || l || ')?|\s*\.?\s*' || l || ')[\s\].)।*]*$', '', 'i');
  o := rtrim(o, E' \n\t\r');
  RETURN CASE WHEN btrim(o, E' \n\t\r') = '' THEN r ELSE o END;      -- nothing left: then it was the text itself
END $$;

/* The fingerprint services/content makes of a question: the same words are the same question. */
CREATE FUNCTION question_fingerprint(stem text, bodies text[]) RETURNS bytea LANGUAGE sql IMMUTABLE SET search_path = content, public AS $$
  SELECT sha256(string_agg(convert_to(lower(btrim(regexp_replace(normalize(x.t, NFKC), '\s+', ' ', 'g'))), 'UTF8'), '\x00'::bytea ORDER BY x.i))
  FROM unnest(stem || bodies) WITH ORDINALITY x(t, i)
$$;

CREATE FUNCTION question_cleanup_printed(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = content, public AS $$
#variable_conflict use_column
BEGIN
INSERT INTO question_cleanup (batch, question_id, action, reasons, note, base_version, content, content_hash)
WITH suspect AS MATERIALIZED (
  SELECT q.id, q.version, q.stem, q.explanation, q.model_answer, array_agg(o.body ORDER BY o.position) bodies, array_agg(o.position ORDER BY o.position) places,
    max(o.position) FILTER (WHERE o.is_correct) marked
  FROM questions q JOIN question_options o ON o.question_id = q.id
  WHERE q.status = 'approved' AND q.kind IN ('mcq', 'cloze') AND q.approved_version = q.version
  GROUP BY q.id
  HAVING bool_or(o.body ~* '(?<![A-Za-z])Ans(wers?)?[^A-Za-z]|উত্তর|ব্যাখ্যা|সমাধান|explanation|solution|solve|###')
    OR q.stem ~* '(?<![A-Za-z])Ans(wers?)?[^A-Za-z]|উত্তর|###'
), read AS MATERIALIZED (
  SELECT s.*, without_printed_answer(s.stem, false) new_stem, printed_answers(s.stem || s.bodies) printed,
    ARRAY(SELECT without_printed_answer(y.t, true) FROM unnest(s.bodies) WITH ORDINALITY y(t, i) ORDER BY y.i) new_bodies
  FROM suspect s
), judged AS (
  SELECT r.*, question_fingerprint(r.new_stem, r.new_bodies) hash, r.new_stem <> r.stem OR r.new_bodies <> r.bodies changed,
    cardinality(r.printed) > 1 OR cardinality(r.printed) = 1 AND r.printed[1] <> r.marked AND r.printed[1] <= cardinality(r.bodies) other_answer,
    (SELECT count(DISTINCT lower(btrim(y))) FROM unnest(r.new_bodies) y) < (SELECT count(DISTINCT lower(btrim(y))) FROM unnest(r.bodies) y) same_options,
    cardinality(printed_answers(r.new_stem || r.new_bodies)) > 0 still_told
  FROM read r
), planned AS (
  SELECT j.*, j.other_answer OR j.same_options OR j.still_told doubtful,
    -- two questions that become the same text, or one that is there already
    count(*) OVER (PARTITION BY j.hash) > 1 OR EXISTS (SELECT 1 FROM questions x WHERE x.content_hash = j.hash AND x.status <> 'retired' AND x.id <> j.id) taken
  FROM judged j WHERE j.changed OR j.other_answer
)
SELECT b, p.id, CASE WHEN p.doubtful THEN 'review' ELSE 'clean' END, ARRAY['answer_shown'],
  CASE WHEN p.other_answer THEN 'The book prints ' || (SELECT string_agg(substr('ABCDE', n, 1), ' and ' ORDER BY n) FROM unnest(p.printed) n) || ' as the answer, the bank marks '
      || coalesce(substr('ABCDEF', p.marked, 1), 'none') || '. Which one is right?'
    WHEN p.same_options THEN 'Without the printed explanation two options are the same.'
    WHEN p.still_told THEN 'The answer is still printed in the text.'
    ELSE 'The printed answer or explanation was taken out of the text.' END,
  p.version,
  CASE WHEN p.changed AND NOT p.taken THEN jsonb_build_object('stem', p.new_stem, 'explanation', p.explanation, 'modelAnswer', p.model_answer,
    'options', (SELECT jsonb_agg(jsonb_build_object('pos', p.places[i], 'body', p.new_bodies[i]) ORDER BY i) FROM generate_subscripts(p.places, 1) i)) END,
  CASE WHEN p.changed AND NOT p.taken THEN p.hash END
FROM planned p WHERE p.doubtful OR NOT p.taken;

RETURN QUERY SELECT * FROM question_cleanup_apply(b);
END $$;

SELECT * FROM question_cleanup_printed('printed-answers');

REVOKE ALL ON FUNCTION question_cleanup_printed(text), printed_answers(text[]), without_printed_answer(text, boolean), question_fingerprint(text, text[]) FROM PUBLIC;
