-- Official Bangladeshi University Catalog & Admission Cycle Sync (Idempotent)
-- Verified against official .edu / .ac.bd / .gov.bd portals.
-- Safe to re-run against AWS Lightsail PostgreSQL 18; never run inside empty CI test migrations.

BEGIN;

-- ============================================================================
-- 1. Update Private University Official Application Fees & UIU Spring 2027 Dates
-- ============================================================================

-- NSU: Official fee BDT 1,000 (was 1,500)
UPDATE content.admission_cycles c
SET application_fee_paisa = 100000,
    application_fee = 'BDT 1,000',
    updated_at = now()
FROM content.institutions i
WHERE c.institution_id = i.id
  AND i.code = 'NSU'
  AND c.label = 'Spring 2027';

-- BRACU: Official fee BDT 1,750 (was 1,500)
UPDATE content.admission_cycles c
SET application_fee_paisa = 175000,
    application_fee = 'BDT 1,750',
    updated_at = now()
FROM content.institutions i
WHERE c.institution_id = i.id
  AND i.code = 'BRACU'
  AND c.label = 'Spring 2027';

-- AUST: Official fee BDT 800 (was 1,200)
UPDATE content.admission_cycles c
SET application_fee_paisa = 80000,
    application_fee = 'BDT 800',
    updated_at = now()
FROM content.institutions i
WHERE c.institution_id = i.id
  AND i.code = 'AUST'
  AND c.label = 'Spring 2027';

-- EWU: Official fee BDT 1,500 (was 1,200)
UPDATE content.admission_cycles c
SET application_fee_paisa = 150000,
    application_fee = 'BDT 1,500',
    updated_at = now()
FROM content.institutions i
WHERE c.institution_id = i.id
  AND i.code = 'EWU'
  AND c.label = 'Spring 2027';

-- IUB: Official fee BDT 1,500 (was 1,000)
UPDATE content.admission_cycles c
SET application_fee_paisa = 150000,
    application_fee = 'BDT 1,500',
    updated_at = now()
FROM content.institutions i
WHERE c.institution_id = i.id
  AND i.code = 'IUB'
  AND c.label = 'Spring 2027';

-- UIU: Official Spring 2027 dates (Deadline Jan 12, 2027; Test Jan 15, 2027 09:00 AM; +500/extra school)
UPDATE content.admission_cycles c
SET applications_close = DATE '2027-01-12',
    exam_date = DATE '2027-01-15',
    exam_time = '09:00 AM',
    application_fee_paisa = 100000,
    application_fee = 'BDT 1,000 (+500/extra school)',
    notes = 'Trimester classes start Feb 9, 2027; B.Pharm starts Jan 23, 2027. Source: admission.uiu.ac.bd',
    updated_at = now()
FROM content.institutions i
WHERE c.institution_id = i.id
  AND i.code = 'UIU'
  AND c.label = 'Spring 2027';

-- UAP: Clarify official Viva Voce vs Written Test distinction
UPDATE content.institutions
SET exam_pattern_summary = 'Written test for Architecture (with freehand drawing), Civil Engineering & Pharmacy; Viva Voce evaluation for GPA-eligible BBA, CSE, EEE, English & LL.B applicants. No negative marking.',
    updated_at = now()
WHERE code = 'UAP';

-- ============================================================================
-- 2. Seed Missing Private University Faculties & Undergraduate Programs
-- ============================================================================

-- AIUB: 5th Faculty — Faculty of Health and Life Sciences (FHLS)
INSERT INTO content.admission_units (institution_id, code, name, exam_format, is_active)
SELECT i.id, 'FHLS', 'Faculty of Health and Life Sciences', '{"negative_marking": 0}'::jsonb, true
FROM content.institutions i
WHERE i.code = 'AIUB'
ON CONFLICT (institution_id, code) DO UPDATE
SET name = EXCLUDED.name, is_active = true;

-- AIUB missing programs (FHLS + FST SE/ICT)
INSERT INTO content.programs (institution_id, slug, name, degree, track, track_category, academic_unit_id, duration_years, total_credits, is_active)
SELECT i.id, v.slug, v.name, 'bachelor', v.track, v.track, u.id, v.duration_years, v.total_credits, true
FROM content.institutions i
JOIN content.admission_units u ON u.institution_id = i.id
JOIN (VALUES
  ('FHLS', 'bpharm', 'Bachelor of Pharmacy (B.Pharm)', 'medical', 4.0, 160),
  ('FHLS', 'biochemistry-molecular-biology', 'B.Sc. in Biochemistry & Molecular Biology', 'science', 4.0, 130),
  ('FHLS', 'microbiology', 'B.Sc. in Microbiology', 'science', 4.0, 130),
  ('FST',  'software-engineering', 'B.Sc. in Software Engineering (SE)', 'engineering', 4.0, 130),
  ('FST',  'ict', 'B.Sc. in Information & Communication Technology (ICT)', 'engineering', 4.0, 130)
) AS v(unit_code, slug, name, track, duration_years, total_credits)
  ON u.code = v.unit_code
WHERE i.code = 'AIUB'
ON CONFLICT (institution_id, slug) DO UPDATE
SET name = EXCLUDED.name, academic_unit_id = EXCLUDED.academic_unit_id, is_active = true, updated_at = now();

-- NSU missing programs
INSERT INTO content.programs (institution_id, slug, name, degree, track, track_category, academic_unit_id, duration_years, total_credits, is_active)
SELECT i.id, v.slug, v.name, 'bachelor', v.track, v.track, u.id, v.duration_years, v.total_credits, true
FROM content.institutions i
JOIN content.admission_units u ON u.institution_id = i.id
JOIN (VALUES
  ('SEPS', 'mathematics-physics', 'B.Sc. in Mathematics & Physics', 'science', 4.0, 130),
  ('SHSS', 'political-science', 'B.S.S. in Political Science', 'arts', 4.0, 120),
  ('SHSS', 'sociology', 'B.S.S. in Sociology', 'arts', 4.0, 120),
  ('SHSS', 'history-global-studies', 'B.A. in History & Global Studies', 'arts', 4.0, 120),
  ('SHLS', 'bph', 'Bachelor of Public Health (BPH)', 'medical', 4.0, 130)
) AS v(unit_code, slug, name, track, duration_years, total_credits)
  ON u.code = v.unit_code
WHERE i.code = 'NSU'
ON CONFLICT (institution_id, slug) DO UPDATE
SET name = EXCLUDED.name, academic_unit_id = EXCLUDED.academic_unit_id, is_active = true, updated_at = now();

-- EWU missing programs
INSERT INTO content.programs (institution_id, slug, name, degree, track, track_category, academic_unit_id, duration_years, total_credits, is_active)
SELECT i.id, v.slug, v.name, 'bachelor', v.track, v.track, u.id, v.duration_years, v.total_credits, true
FROM content.institutions i
JOIN content.admission_units u ON u.institution_id = i.id
JOIN (VALUES
  ('FSE',   'ice', 'B.Sc. in Information & Communications Engineering (ICE)', 'engineering', 4.0, 140),
  ('FSE',   'mathematics', 'B.Sc. in Mathematics', 'science', 4.0, 130),
  ('FLASS', 'social-relations', 'B.S.S. in Social Relations', 'arts', 4.0, 120),
  ('FLASS', 'pphs', 'B.S.S. in Population & Public Health Sciences (PPHS)', 'medical', 4.0, 120)
) AS v(unit_code, slug, name, track, duration_years, total_credits)
  ON u.code = v.unit_code
WHERE i.code = 'EWU'
ON CONFLICT (institution_id, slug) DO UPDATE
SET name = EXCLUDED.name, academic_unit_id = EXCLUDED.academic_unit_id, is_active = true, updated_at = now();

-- ============================================================================
-- 3. Seed Public Universities & National Admission Tracks (BUET, DU, MEDICAL, GST)
-- ============================================================================

INSERT INTO content.institutions (
  code, slug, name, short_name, kind, website, admission_url, campus,
  exam_format_type, exam_pattern_summary, theme_gradient_hex, accent_color_hex, default_department_label, is_active
)
VALUES
  (
    'BUET', 'buet', 'Bangladesh University of Engineering and Technology', 'BUET', 'engineering',
    'https://www.buet.ac.bd', 'https://ugadmission.buet.ac.bd', 'Polashi, Dhaka-1000',
    'faculty_wide',
    'Top 10,000 HSC shortlist (Higher Math, Physics, Chemistry) followed by 3h 600-mark Written Module A (+ 1h 30m 400-mark Freehand Drawing Module B for Architecture).',
    ARRAY['#7B1E24', '#A62B33', '#F59E0B'], '#A62B33', 'Faculty of Engineering', true
  ),
  (
    'DU', 'du', 'University of Dhaka', 'Dhaka Univ.', 'public_university',
    'https://www.du.ac.bd', 'https://admission.eis.du.ac.bd', 'Nilkhet Road, Dhaka-1000',
    'unit_based',
    'Unit-wise admission test (120 total: 60 MCQ in 45m with -0.25 negative mark + 40 Written in 45m + 20 SSC/HSC GPA). IBA: 70 MCQ + 30 Written (2h).',
    ARRAY['#1E3A5F', '#2B5B84', '#EAB308'], '#2B5B84', 'Science Unit (Ka)', true
  ),
  (
    'MEDICAL', 'medical', 'MBBS & BDS Medical Admission (DGME)', 'Medical (DGME)', 'medical',
    'https://dgme.gov.bd', 'https://dgme.teletalk.com.bd', 'National Centers across Bangladesh',
    'centralized',
    '100-mark HSC-syllabus MCQ exam in 1h 15m (Biology 30, Chemistry 25, Physics 15-20, English 15, GK/Aptitude 10-15). Pass mark 40; -0.25 negative marking.',
    ARRAY['#0F5132', '#198754', '#38BDF8'], '#198754', 'MBBS & BDS National Track', true
  ),
  (
    'GST', 'gst', 'GST Integrated Cluster (23 Public Universities)', 'GST Cluster', 'public_university',
    'https://www.gstadmission.ac.bd', 'https://www.gstadmission.ac.bd', '23 Public University Centers Nationwide',
    'unit_based',
    '100-mark MCQ exam in 1 hour across Unit A (Science), Unit B (Humanities), and Unit C (Business Studies). Pass mark 30; -0.25 negative marking.',
    ARRAY['#312E81', '#4F46E5', '#22D3EE'], '#4F46E5', 'Unit A (Science)', true
  )
ON CONFLICT (code) DO UPDATE
SET slug = EXCLUDED.slug,
    name = EXCLUDED.name,
    short_name = EXCLUDED.short_name,
    kind = EXCLUDED.kind,
    website = EXCLUDED.website,
    admission_url = EXCLUDED.admission_url,
    campus = EXCLUDED.campus,
    exam_format_type = EXCLUDED.exam_format_type,
    exam_pattern_summary = EXCLUDED.exam_pattern_summary,
    theme_gradient_hex = EXCLUDED.theme_gradient_hex,
    accent_color_hex = EXCLUDED.accent_color_hex,
    default_department_label = EXCLUDED.default_department_label,
    is_active = true,
    updated_at = now();

-- Units for BUET, DU, MEDICAL, GST
INSERT INTO content.admission_units (institution_id, code, name, exam_format, exam_date, exam_date_source, is_active)
SELECT i.id, v.code, v.name, v.exam_format::jsonb, v.exam_date, v.source_url, true
FROM content.institutions i
JOIN (VALUES
  ('BUET',    'KA',   'Group Ka (Engineering & URP)',          '{"total_marks": 600, "duration_minutes": 180, "format": "written"}', DATE '2027-02-01', 'https://ugadmission.buet.ac.bd/'),
  ('BUET',    'KHA',  'Group Kha (Engineering & Architecture)','{"total_marks": 1000, "duration_minutes": 270, "format": "written_plus_drawing"}', DATE '2027-02-01', 'https://ugadmission.buet.ac.bd/'),
  ('DU',      'KA',   'Science Unit (Ka)',                     '{"mcq": 60, "written": 40, "gpa": 20, "negative_marking": -0.25, "duration_minutes": 90}', DATE '2026-12-12', 'https://admission.eis.du.ac.bd/'),
  ('DU',      'KHA',  'Arts, Law & Social Science Unit (Kha)', '{"mcq": 60, "written": 40, "gpa": 20, "negative_marking": -0.25, "duration_minutes": 90}', DATE '2026-12-19', 'https://admission.eis.du.ac.bd/'),
  ('DU',      'GA',   'Business Studies Unit (Ga)',            '{"mcq": 60, "written": 40, "gpa": 20, "negative_marking": -0.25, "duration_minutes": 90}', DATE '2026-12-26', 'https://admission.eis.du.ac.bd/'),
  ('DU',      'CHA',  'Fine Arts Unit (Cha)',                  '{"mcq": 40, "drawing": 60, "gpa": 20, "negative_marking": -0.25, "duration_minutes": 90}', DATE '2026-12-22', 'https://admission.eis.du.ac.bd/'),
  ('DU',      'IBA',  'Institute of Business Administration',  '{"mcq": 70, "written": 30, "negative_marking": -0.25, "duration_minutes": 120}', DATE '2026-12-05', 'https://admission.eis.du.ac.bd/'),
  ('MEDICAL', 'MBBS', 'MBBS National Admission Test',          '{"mcq": 100, "pass_mark": 40, "negative_marking": -0.25, "duration_minutes": 75}', NULL, NULL),
  ('MEDICAL', 'BDS',  'BDS Dental Admission Test',             '{"mcq": 100, "pass_mark": 40, "negative_marking": -0.25, "duration_minutes": 75}', NULL, NULL),
  ('GST',     'A',    'Unit A (Science)',                      '{"mcq": 100, "pass_mark": 30, "negative_marking": -0.25, "duration_minutes": 60}', DATE '2027-03-27', 'https://www.gstadmission.ac.bd/'),
  ('GST',     'B',    'Unit B (Humanities)',                   '{"mcq": 100, "pass_mark": 30, "negative_marking": -0.25, "duration_minutes": 60}', DATE '2027-03-20', 'https://www.gstadmission.ac.bd/'),
  ('GST',     'C',    'Unit C (Business Studies)',             '{"mcq": 100, "pass_mark": 30, "negative_marking": -0.25, "duration_minutes": 60}', DATE '2027-03-19', 'https://www.gstadmission.ac.bd/')
) AS v(inst_code, code, name, exam_format, exam_date, source_url)
  ON i.code = v.inst_code
ON CONFLICT (institution_id, code) DO UPDATE
SET name = EXCLUDED.name,
    exam_format = EXCLUDED.exam_format,
    exam_date = EXCLUDED.exam_date,
    exam_date_source = EXCLUDED.exam_date_source,
    is_active = true;

-- Programs for BUET, DU, MEDICAL, GST
INSERT INTO content.programs (institution_id, slug, name, degree, track, track_category, academic_unit_id, duration_years, total_credits, is_active)
SELECT i.id, v.slug, v.name, 'bachelor', v.track, v.track, u.id, v.duration_years, v.total_credits, true
FROM content.institutions i
JOIN content.admission_units u ON u.institution_id = i.id
JOIN (VALUES
  -- BUET
  ('BUET', 'KA',  'cse',   'B.Sc. in Computer Science & Engineering (CSE)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'eee',   'B.Sc. in Electrical & Electronic Engineering (EEE)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'ce',    'B.Sc. in Civil Engineering (CE)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'me',    'B.Sc. in Mechanical Engineering (ME)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'bme',   'B.Sc. in Biomedical Engineering (BME)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'che',   'B.Sc. in Chemical Engineering (ChE)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'ipe',   'B.Sc. in Industrial & Production Engineering (IPE)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'mme',   'B.Sc. in Materials & Metallurgical Engineering (MME)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'name',  'B.Sc. in Naval Architecture & Marine Engineering (NAME)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'wre',   'B.Sc. in Water Resources Engineering (WRE)', 'engineering', 4.0, 160),
  ('BUET', 'KA',  'urp',   'Bachelor of Urban & Regional Planning (BURP)', 'engineering', 4.0, 160),
  ('BUET', 'KHA', 'barch', 'Bachelor of Architecture (B.Arch)', 'engineering', 5.0, 195),
  -- DU
  ('DU', 'KA',  'cse',        'B.Sc. in Computer Science & Engineering (CSE)', 'engineering', 4.0, 160),
  ('DU', 'KA',  'eee',        'B.Sc. in Electrical & Electronic Engineering (EEE)', 'engineering', 4.0, 160),
  ('DU', 'KA',  'bpharm',     'Bachelor of Pharmacy (B.Pharm)', 'medical', 4.0, 160),
  ('DU', 'KA',  'genetics',   'B.Sc. in Genetic Engineering & Biotechnology', 'science', 4.0, 140),
  ('DU', 'KA',  'physics',    'B.Sc. in Physics', 'science', 4.0, 140),
  ('DU', 'KHA', 'llb',        'Bachelor of Laws (LL.B. Hons)', 'law', 4.0, 130),
  ('DU', 'KHA', 'economics',  'B.S.S. in Economics', 'arts', 4.0, 128),
  ('DU', 'KHA', 'english',    'B.A. in English', 'arts', 4.0, 128),
  ('DU', 'GA',  'bba-fbs',    'BBA (Faculty of Business Studies)', 'business', 4.0, 130),
  ('DU', 'IBA', 'bba-iba',    'BBA (Institute of Business Administration)', 'business', 4.0, 126),
  ('DU', 'CHA', 'bfa',        'Bachelor of Fine Arts (BFA)', 'arts', 4.0, 130),
  -- MEDICAL
  ('MEDICAL', 'MBBS', 'mbbs', 'Bachelor of Medicine & Bachelor of Surgery (MBBS)', 'medical', 5.0, 250),
  ('MEDICAL', 'BDS',  'bds',  'Bachelor of Dental Surgery (BDS)', 'medical', 5.0, 220),
  -- GST
  ('GST', 'A', 'science-engineering', 'Science, Engineering & Technology Programs (23 Universities)', 'science', 4.0, 140),
  ('GST', 'B', 'humanities-law',      'Humanities, Social Science & Law Programs (23 Universities)', 'arts', 4.0, 120),
  ('GST', 'C', 'business-studies',    'Business Administration & Commerce Programs (23 Universities)', 'business', 4.0, 126)
) AS v(inst_code, unit_code, slug, name, track, duration_years, total_credits)
  ON i.code = v.inst_code AND u.code = v.unit_code
ON CONFLICT (institution_id, slug) DO UPDATE
SET name = EXCLUDED.name, academic_unit_id = EXCLUDED.academic_unit_id, is_active = true, updated_at = now();

-- Admission Cycles for BUET, DU, MEDICAL, GST (2026-2027 Session)
INSERT INTO content.admission_cycles (
  institution_id, label, season, academic_year, slot_number, slot_title,
  applications_open, applications_close, exam_date, exam_time,
  application_fee_paisa, application_fee, venue, notes, status, source_url, updated_by
)
SELECT
  i.id, v.label, v.season, v.academic_year, v.slot_number, v.slot_title,
  v.applications_open, v.applications_close, v.exam_date, v.exam_time,
  v.fee_paisa, v.fee_text, v.venue, v.notes, v.status, v.source_url,
  '00000000-0000-0000-0000-000000000000'::uuid
FROM content.institutions i
JOIN (VALUES
  ('BUET', 'Session 2026-2027', 'Annual', 2027, 1, 'Undergraduate Admission Test (Group Ka & Kha)',
   DATE '2026-12-01', DATE '2027-01-07', DATE '2027-02-01', '10:00 AM',
   130000, 'BDT 1,300', 'BUET Campus, Polashi, Dhaka',
   'Fee deadline Jan 8, 2027; Eligible shortlist (Top 10,000 HSC + 300 O/A-Level) published Jan 16, 2027.',
   'upcoming', 'https://ugadmission.buet.ac.bd/'),

  ('DU', 'Session 2026-2027 (Ka Unit)', 'Annual', 2026, 1, 'Science Unit (Ka)',
   NULL, NULL, DATE '2026-12-12', '11:00 AM - 12:30 PM',
   120000, 'BDT 1,200', 'University of Dhaka & Divisional Centers',
   '60 MCQ (45m) + 40 Written (45m) + 20 GPA = 120 marks. -0.25 negative marking.',
   'upcoming', 'https://admission.eis.du.ac.bd/'),

  ('DU', 'Session 2026-2027 (Kha Unit)', 'Annual', 2026, 2, 'Arts, Law & Social Science Unit (Kha)',
   NULL, NULL, DATE '2026-12-19', '11:00 AM - 12:30 PM',
   120000, 'BDT 1,200', 'University of Dhaka & Divisional Centers',
   '60 MCQ (45m) + 40 Written (45m) + 20 GPA = 120 marks.',
   'upcoming', 'https://admission.eis.du.ac.bd/'),

  ('DU', 'Session 2026-2027 (Ga Unit)', 'Annual', 2026, 3, 'Business Studies Unit (Ga)',
   NULL, NULL, DATE '2026-12-26', '11:00 AM - 12:30 PM',
   120000, 'BDT 1,200', 'University of Dhaka & Divisional Centers',
   '60 MCQ (45m) + 40 Written (45m) + 20 GPA = 120 marks.',
   'upcoming', 'https://admission.eis.du.ac.bd/'),

  ('DU', 'Session 2026-2027 (Cha Unit)', 'Annual', 2026, 4, 'Fine Arts Unit (Cha)',
   NULL, NULL, DATE '2026-12-22', '11:00 AM - 12:30 PM',
   140000, 'BDT 1,400', 'University of Dhaka',
   '40 MCQ (30m) + 60 Drawing/Practical (60m).',
   'upcoming', 'https://admission.eis.du.ac.bd/'),

  ('DU', 'Session 2026-2027 (IBA)', 'Annual', 2026, 5, 'IBA BBA Admission Test',
   NULL, NULL, DATE '2026-12-05', '10:00 AM - 12:00 PM',
   150000, 'BDT 1,500', 'University of Dhaka (IBA)',
   '70 MCQ (90m: English, Math, Analytical) + 30 Written (30m).',
   'upcoming', 'https://admission.eis.du.ac.bd/'),

  ('MEDICAL', 'Session 2026-2027 (MBBS)', 'Annual', 2026, 1, 'MBBS National Medical Admission Test',
   NULL, NULL, NULL, '10:00 AM - 11:15 AM',
   100000, 'BDT 1,000', 'Designated Medical College Centers Nationwide',
   '100 MCQ (1h 15m, pass 40, -0.25 negative marking). Typically held mid-December; confirm exact date on dgme.gov.bd.',
   'upcoming', 'https://dgme.gov.bd/'),

  ('GST', 'Session 2026-2027 (Unit A)', 'Annual', 2027, 1, 'GST Science Unit (A)',
   DATE '2026-12-15', DATE '2027-01-15', DATE '2027-03-27', '11:00 AM - 12:00 PM',
   160000, 'BDT 1,600', '23 GST Member University Centers',
   '100 MCQ (1h, pass 30, -0.25 negative marking). +BDT 600 for Architecture drawing.',
   'upcoming', 'https://www.gstadmission.ac.bd/'),

  ('GST', 'Session 2026-2027 (Unit B)', 'Annual', 2027, 2, 'GST Humanities Unit (B)',
   DATE '2026-12-15', DATE '2027-01-15', DATE '2027-03-20', '11:00 AM - 12:00 PM',
   160000, 'BDT 1,600', '23 GST Member University Centers',
   '100 MCQ (1h, pass 30, -0.25 negative marking).',
   'upcoming', 'https://www.gstadmission.ac.bd/'),

  ('GST', 'Session 2026-2027 (Unit C)', 'Annual', 2027, 3, 'GST Business Studies Unit (C)',
   DATE '2026-12-15', DATE '2027-01-15', DATE '2027-03-19', '11:00 AM - 12:00 PM',
   160000, 'BDT 1,600', '23 GST Member University Centers',
   '100 MCQ (1h, pass 30, -0.25 negative marking).',
   'upcoming', 'https://www.gstadmission.ac.bd/')
) AS v(inst_code, label, season, academic_year, slot_number, slot_title, applications_open, applications_close, exam_date, exam_time, fee_paisa, fee_text, venue, notes, status, source_url)
  ON i.code = v.inst_code
ON CONFLICT (institution_id, label) DO UPDATE
SET applications_open = EXCLUDED.applications_open,
    applications_close = EXCLUDED.applications_close,
    exam_date = EXCLUDED.exam_date,
    exam_time = EXCLUDED.exam_time,
    application_fee_paisa = EXCLUDED.application_fee_paisa,
    application_fee = EXCLUDED.application_fee,
    venue = EXCLUDED.venue,
    notes = EXCLUDED.notes,
    status = EXCLUDED.status,
    source_url = EXCLUDED.source_url,
    updated_at = now();

-- ============================================================================
-- 4. Seed Catalog Exam Blueprints for BUET, DU, MEDICAL, GST
-- ============================================================================

INSERT INTO content.subjects (code, name)
VALUES ('general_knowledge', 'General Knowledge')
ON CONFLICT (code) DO NOTHING;

INSERT INTO content.blueprints (code, name, unit_id, is_active, updated_by)
SELECT v.code, v.name, u.id, true, '00000000-0000-0000-0000-000000000000'::uuid
FROM (VALUES
  ('buet-eng',     'BUET Engineering Official Pattern (Module A)',       'BUET',    'KA'),
  ('du-ka',        'Dhaka University Science Unit (Ka) MCQ Pattern',     'DU',      'KA'),
  ('du-iba',       'Dhaka University IBA BBA MCQ Pattern',               'DU',      'IBA'),
  ('medical-mbbs', 'MBBS National Medical Admission (DGME) Pattern',     'MEDICAL', 'MBBS'),
  ('gst-a',        'GST Integrated Cluster Unit A (Science) Pattern',    'GST',     'A')
) AS v(code, name, inst_code, unit_code)
JOIN content.institutions i ON i.code = v.inst_code
JOIN content.admission_units u ON u.institution_id = i.id AND u.code = v.unit_code
ON CONFLICT (code) DO UPDATE
SET name = EXCLUDED.name, unit_id = EXCLUDED.unit_id, is_active = true, updated_at = now();

DELETE FROM content.blueprint_sections
WHERE blueprint_code IN ('buet-eng', 'du-ka', 'du-iba', 'medical-mbbs', 'gst-a');

INSERT INTO content.blueprint_sections (blueprint_code, position, subject_id, count)
SELECT v.bp_code, v.pos, s.id, v.cnt
FROM (VALUES
  -- BUET Engineering (100 weighted Qs: Math 34, Physics 33, Chemistry 33)
  ('buet-eng', 1, 'higher_mathematics', 34),
  ('buet-eng', 2, 'physics', 33),
  ('buet-eng', 3, 'chemistry', 33),
  -- DU Ka (60 MCQ: Physics 15, Chemistry 15, Higher Math 15, Biology 15)
  ('du-ka', 1, 'physics', 15),
  ('du-ka', 2, 'chemistry', 15),
  ('du-ka', 3, 'higher_mathematics', 15),
  ('du-ka', 4, 'biology', 15),
  -- DU IBA (70 MCQ: English 30, General Math 25, Analytical 15)
  ('du-iba', 1, 'english', 30),
  ('du-iba', 2, 'general_mathematics', 25),
  ('du-iba', 3, 'analytical', 15),
  -- MBBS Medical (100 MCQ: Biology 30, Chemistry 25, Physics 20, English 15, GK 10)
  ('medical-mbbs', 1, 'biology', 30),
  ('medical-mbbs', 2, 'chemistry', 25),
  ('medical-mbbs', 3, 'physics', 20),
  ('medical-mbbs', 4, 'english', 15),
  ('medical-mbbs', 5, 'general_knowledge', 10),
  -- GST Unit A (100 MCQ: Physics 25, Chemistry 25, Higher Math 25, Biology 25)
  ('gst-a', 1, 'physics', 25),
  ('gst-a', 2, 'chemistry', 25),
  ('gst-a', 3, 'higher_mathematics', 25),
  ('gst-a', 4, 'biology', 25)
) AS v(bp_code, pos, subj_code, cnt)
JOIN content.subjects s ON s.code = v.subj_code;

COMMIT;
