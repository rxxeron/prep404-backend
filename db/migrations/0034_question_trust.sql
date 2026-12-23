-- 0034: how far a question can be trusted, so exams, practice and battles use the good ones first.
--   0  nobody checked it; most answers of the first import were worked out by an AI
--   1  the answer comes from the source and the text reads cleanly, or its author approved it alone
--   2  a second person approved it, or a second, independent check agreed with the answer
-- topic_sure is false where the import found no topic and put the question under the first topic of its subject.
-- No question is changed, hidden or deleted here.
SET search_path = assessment, public;

ALTER TABLE assessment.question_versions
  ADD COLUMN IF NOT EXISTS trust smallint NOT NULL DEFAULT 0 CHECK (trust BETWEEN 0 AND 2),
  ADD COLUMN IF NOT EXISTS topic_sure boolean NOT NULL DEFAULT true;
ALTER TABLE battle.question_versions ADD COLUMN IF NOT EXISTS trust smallint NOT NULL DEFAULT 0 CHECK (trust BETWEEN 0 AND 2);

-- The words of a text that can tell whether an explanation belongs to a question.
CREATE FUNCTION pg_temp.words(t text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_agg(DISTINCT m[1]), '{}') FROM regexp_matches(lower(coalesce(t, '')), '([a-z]{4,}|[ঀ-৿]{3,}|[0-9]+(?:\.[0-9]+)?)', 'g') m $$;

UPDATE assessment.question_versions v SET trust = 1
WHERE v.is_current
  -- the import marks questions whose answer an AI worked out with this source
  AND EXISTS (SELECT 1 FROM content.question_sources s WHERE s.question_id = v.question_id AND s.book_ref NOT LIKE 'duet\_pack:%')
  AND jsonb_array_length(v.options) IN (4, 5)
  AND (SELECT count(DISTINCT lower(regexp_replace(o->>'body', '[\s`*_~.]', '', 'g'))) FROM jsonb_array_elements(v.options) o) = jsonb_array_length(v.options)
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v.options) o WHERE length(o->>'body') > 220)
  AND length(v.stem) BETWEEN 15 AND 600
  -- damaged text, or the answer inside the question
  AND (v.stem || v.options::text) !~ '\uFFFD|\[\?\]|\?\?\?|⚫|●|\yAns\y|উত্তর\s*[:ঃ]|\\rule|\[[0-9]{2}-[0-9]{2}\]|\*\*Options'
  AND (length(v.stem) - length(replace(v.stem, '$', ''))) % 2 = 0
  AND NOT (v.stem ~ 'begin\{[a-z]*matrix\}' AND v.stem !~ '&')
  -- it needs something the learner is not shown
  AND v.stem !~* 'passage|paragraph|underlined|blank ?[(\[]|উদ্দীপক|চিত্র|figure|diagram|অনুচ্ছেদ|above sentence|following table|\ygraph\y'
  -- general knowledge filed under English
  AND (v.subject_code <> 'english' OR v.stem ~* 'synonym|antonym|opposite|mean(s|ing)|_{2,}|\.{3,}|-{3,}|preposition|passive|active|indirect|narration|adjective|adverb|noun|verb|article|plural|gender|spel|translat|idiom|phrase|word|sentence|closest|similar')
  AND cardinality(ARRAY(SELECT unnest(pg_temp.words(v.explanation)) INTERSECT SELECT unnest(pg_temp.words(v.stem || ' ' || v.options::text)))) >= 2;

UPDATE assessment.question_versions v SET topic_sure = false
FROM content.topics t JOIN (VALUES
  ('measurement_units_vectors', '(?<!তাপ)(?<!প্রবাহ)(?<!প্রবাহ )(?<!যন্ত্র)মাত্রা (সমীকরণ|কী|কি|কোনটি|হচ্ছে|হলো)|dimension|এর একক|একক (কী|কি|কোনটি|নয়)|মৌলিক একক|লব্ধ একক|\yunits? (of|is)\y|\ys\.?i\.? (unit|একক)|ভার্নিয়ার|vernier|স্ক্রু ?গজ|screw gauge|স্লাইড ক্যালি|slide calli|স্ফেরোমিটার|spheromet|লঘিষ্ঠ গণন|least count|শতকরা ত্রুটি|percentage error|significant fig|তাৎপর্যপূর্ণ|মৌলিক রাশি|লব্ধ রাশি|fundamental quantit|derived quantit|আলোক ?-?বর্ষ|light year'),
  ('atomic_structure', 'পরমাণু মডেল|atomic model|rutherford|রাদারফোর্ড|\ybohr|বোরের|বোর (মডেল|তত্ত্ব|পরমাণু)|কোয়ান্টাম সংখ্যা|quantum number|অরবিটাল|orbital|ইলেকট্রন বিন্যাস|ইলেক্ট্রন বিন্যাস|electron(ic)? config|বর্ণালি|বর্ণালী|spectr|রিডবার্গ|rydberg|বামার|balmer|লাইম্যান|lyman|আইসোটোপ|isotop|আইসোবার|isobar|আইসোটোন|isoton|heisenberg|হাইজেনবার্গ|pauli|পাউলি|\yhund|হুন্ডের|aufbau|আউফবাউ|প্রোটন|proton|নিউট্রন|neutron|পারমাণবিক সংখ্যা|atomic number|ভর ?সংখ্যা|mass number'),
  ('linear_algebra', 'ম্যাট্রিক্স|matrix|matrices|নির্ণায়ক|determinant|ব্যতিক্রমী|\ysingular|transpose|ক্রেমার|cramer|adjoint'),
  ('cell_biology', 'কোষ|\ycells?\y|cellular|মাইটোকন্ড্রি|mitochond|রাইবোসোম|রাইবোজোম|ribosom|লাইসোসোম|লাইসোজোম|lysosom|গলগি|golgi|প্লাস্টিড|plastid|ক্লোরোপ্লাস্ট|chloroplast|এন্ডোপ্লাজমিক|endoplasm|সেন্ট্রিওল|centriol|নিউক্লিয়াস|nucle(us|ol)|প্লাজমা ?(মেমব্রেন|পর্দা)|plasma membrane|ক্রোমোসোম|ক্রোমোজোম|chromosom|সাইটোপ্লাজম|cytoplasm|অঙ্গাণু|organell'),
  ('noun_pronoun_determiner', '\ynouns?\y|\yplurals?\y|\ysingular\y|\ypronouns?\y|\yarticles?\y|\ygender\y|feminine|masculine|determiner|countable|possessive|reflexive|antecedent|\y(each|every|neither|either|one) of\y'),
  ('bangladesh_affairs', 'বাংলাদেশ|bangladesh|বাংলার|মুক্তিযু|মুক্তি ?বাহিনী|liberation|স্বাধীনতা|independence|১৯৭১|1971|বঙ্গবন্ধু|bangabandhu|মুজিব|mujib|সেক্টর|বীরশ্রেষ্ঠ|বীর ?উত্তম|বীর ?প্রতীক|গণহত্যা|৭ ?ই মার্চ|ছয় ?দফা|আগরতলা|ভাষা আন্দোলন|language movement|সংবিধান|constitution|জাতীয় সংসদ|ঢাকা|dhaka|চট্টগ্রাম|chittagong|chattogram|পদ্মা|মেঘনা|যমুনা|সুন্দরবন|sundarban|পাকিস্তান|pakistan'),
  ('bangla_prose_poetry', 'কবিতা|কবি |কবির|গল্প|উপন্যাস|নাটক|রচয়িতা|রচনা|রচিত|লেখক|সাহিত্য|কাব্য|গ্রন্থ|প্রবন্ধ|চরিত্র|রবীন্দ্রনাথ|নজরুল|বঙ্কিম|শরৎচন্দ্র|মাইকেল|জীবনানন্দ|জসীম|বিভূতি|লালসালু|সিরাজউদ্দৌলা|বিলাসী|অপরিচিতা|সোনার তরী|বিদ্রোহী|সাম্যবাদী|পঙক্তি|পঙ্‌ক্তি|চরণ|ছদ্মনাম|পত্রিকা')
) AS signs(code, words) ON signs.code = t.code
WHERE v.is_current AND v.topic_id = t.id
  AND ((v.stem || ' ' || v.options::text) !~* signs.words OR (v.stem ~ 'begin\{[a-z]*matrix\}' AND v.stem !~ '&'));

UPDATE battle.question_versions b SET trust = v.trust FROM assessment.question_versions v
WHERE b.question_id = v.question_id AND b.version = v.version AND v.trust > 0;
