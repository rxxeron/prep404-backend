-- 0030_nctb_individual_chapters.sql
-- Expands grouped HSC chapters in content.chapters into official individual NCTB chapters
-- (1st Paper & 2nd Paper) with bilingual English + Bangla names and canonical topics.
-- Preserves all existing chapter/topic IDs so existing questions, exams, and learner mastery never break.

DO $$
DECLARE
  v_sub SMALLINT;
  v_ch  INTEGER;
BEGIN
  -- Helper pattern: for each HSC subject, update existing grouped chapters to the first individual
  -- chapter in their range, insert the remaining individual chapters, and upsert canonical topics.

  -- =========================================================================
  -- 1. PHYSICS (1st Paper: Ch 1–10, 2nd Paper: Ch 1–11)
  -- =========================================================================
  SELECT id INTO v_sub FROM content.subjects WHERE code = 'physics';
  IF v_sub IS NOT NULL THEN
    -- Paper 1
    UPDATE content.chapters SET paper=1, chapter_number=1, sort_order=1,
      name='Ch 1: Physical World and Measurement', name_bn='অধ্যায় ১: ভৌত জগৎ ও পরিমাপ'
      WHERE subject_id=v_sub AND code='phys1_measurement_vectors';
    UPDATE content.topics SET name='Physical World, Units, Dimensions & Error Analysis', name_bn='ভৌত জগৎ, একক, মাত্রা ও ত্রুটি বিশ্লেষণ', sort_order=1
      WHERE code='measurement_units_vectors';

    INSERT INTO content.chapters (subject_id, paper, chapter_number, sort_order, code, name, name_bn) VALUES
      (v_sub, 1, 2,  2, 'phys1_vectors',               'Ch 2: Vectors',                                             'অধ্যায় ২: ভেক্টর'),
      (v_sub, 1, 4,  4, 'phys1_newtonian_mechanics',   'Ch 4: Newtonian Mechanics',                                 'অধ্যায় ৪: নিউটনীয় বলবিদ্যা'),
      (v_sub, 1, 5,  5, 'phys1_work_energy_power',     'Ch 5: Work, Energy and Power',                              'অধ্যায় ৫: কাজ, শক্তি ও ক্ষমতা'),
      (v_sub, 1, 6,  6, 'phys1_gravitation',           'Ch 6: Gravitation and Gravity',                             'অধ্যায় ৬: মহাকর্ষ ও অভিকর্ষ'),
      (v_sub, 1, 8,  8, 'phys1_periodic_motion',       'Ch 8: Periodic Motion',                                     'অধ্যায় ৮: পর্যায়বৃত্ত গতি'),
      (v_sub, 1, 9,  9, 'phys1_waves',                 'Ch 9: Waves',                                               'অধ্যায় ৯: তরঙ্গ'),
      (v_sub, 1, 10, 10,'phys1_ideal_gas',             'Ch 10: Ideal Gas and Kinetic Theory of Gases',              'অধ্যায় ১০: আদর্শ গ্যাস ও গ্যাসের গতিতত্ত্ব'),
      -- Paper 2
      (v_sub, 2, 3,  13,'phys2_current_electricity',   'Ch 3: Current Electricity',                                 'অধ্যায় ৩: চল তড়িৎ'),
      (v_sub, 2, 4,  14,'phys2_magnetism',             'Ch 4: Magnetic Effects of Current and Magnetism',           'অধ্যায় ৪: তড়িৎ প্রবাহের চৌম্বক ক্রিয়া ও চুম্বকত্ব'),
      (v_sub, 2, 5,  15,'phys2_em_induction',          'Ch 5: Electromagnetic Induction and Alternating Current',   'অধ্যায় ৫: তড়িৎ চৌম্বক আবেশ ও পরিবর্তী প্রবাহ'),
      (v_sub, 2, 7,  17,'phys2_physical_optics',       'Ch 7: Physical Optics',                                     'অধ্যায় ৭: ভৌত আলোকবিজ্ঞান'),
      (v_sub, 2, 9,  19,'phys2_atomic_nuclear',        'Ch 9: Atomic Model and Nuclear Physics',                    'অধ্যায় ৯: পরমাণুর মডেল ও নিউক্লিয়ার পদার্থবিজ্ঞান'),
      (v_sub, 2, 10, 20,'phys2_semiconductors',        'Ch 10: Semiconductor and Electronics',                      'অধ্যায় ১০: সেমিকন্ডাক্টর ও ইলেকট্রনিক্স'),
      (v_sub, 2, 11, 21,'phys2_astronomy',             'Ch 11: Astronomy',                                          'অধ্যায় ১১: জ্যোতির্বিজ্ঞান')
    ON CONFLICT (subject_id, code) DO UPDATE SET
      paper=EXCLUDED.paper, chapter_number=EXCLUDED.chapter_number, sort_order=EXCLUDED.sort_order,
      name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;

    UPDATE content.chapters SET paper=1, chapter_number=3, sort_order=3,
      name='Ch 3: Dynamics', name_bn='অধ্যায় ৩: গতিবিদ্যা'
      WHERE subject_id=v_sub AND code='phys1_mechanics_gravitation';
    UPDATE content.chapters SET paper=1, chapter_number=7, sort_order=7,
      name='Ch 7: Structural Properties of Matter', name_bn='অধ্যায় ৭: পদার্থের গাঠনিক ধর্ম'
      WHERE subject_id=v_sub AND code='phys1_matter_waves_gas';
    UPDATE content.chapters SET paper=2, chapter_number=1, sort_order=11,
      name='Ch 1: Thermodynamics', name_bn='অধ্যায় ১: তাপগতিবিদ্যা'
      WHERE subject_id=v_sub AND code='phys2_thermodynamics';
    UPDATE content.chapters SET paper=2, chapter_number=2, sort_order=12,
      name='Ch 2: Static Electricity', name_bn='অধ্যায় ২: স্থির তড়িৎ'
      WHERE subject_id=v_sub AND code='phys2_electricity_magnetism';
    UPDATE content.chapters SET paper=2, chapter_number=6, sort_order=16,
      name='Ch 6: Geometrical Optics', name_bn='অধ্যায় ৬: জ্যামিতিক আলোকবিজ্ঞান'
      WHERE subject_id=v_sub AND code='phys2_optics';
    UPDATE content.chapters SET paper=2, chapter_number=8, sort_order=18,
      name='Ch 8: Introduction to Modern Physics', name_bn='অধ্যায় ৮: আধুনিক পদার্থবিজ্ঞানের সূচনা'
      WHERE subject_id=v_sub AND code='phys2_modern_semiconductors';

    -- Re-parent existing specialized Physics topics to their individual chapters
    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='phys1_work_energy_power';
    UPDATE content.topics SET chapter_id=v_ch, name='Work, Energy, Power & Conservation', name_bn='কাজ, শক্তি, ক্ষমতা ও সংরক্ষণশীলতা', sort_order=1 WHERE code='mechanics';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='phys1_waves';
    UPDATE content.topics SET chapter_id=v_ch, name='Progressive Waves, Standing Waves & Sound', name_bn='অগ্রগামী তরঙ্গ, স্থির তরঙ্গ ও শব্দ', sort_order=1 WHERE code='waves_shm_gas';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='phys2_current_electricity';
    UPDATE content.topics SET chapter_id=v_ch, name='Ohm Law, Kirchhoff Rules, Bridges & Circuits', name_bn='ওহমের সূত্র, কার্শফের সূত্র ও তড়িৎ বর্তনী', sort_order=1 WHERE code='electricity';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='phys2_semiconductors';
    UPDATE content.topics SET chapter_id=v_ch, name='Diodes, Transistors, Rectifiers & Logic Gates', name_bn='ডায়োড, ট্রানজিস্টর, রেক্টিফায়ার ও লজিক গেট', sort_order=1 WHERE code='semiconductors_electronics';

    UPDATE content.topics SET name='Linear Motion, Graphs & Projectile Motion', name_bn='রৈখিক গতি, লেখচিত্র ও প্রাস' WHERE code='kinematics_dynamics';
    UPDATE content.topics SET name='Reflection, Refraction, Mirrors, Prisms & Lenses', name_bn='প্রতিফলন, প্রতিসরণ, দর্পণ, প্রিজম ও লেন্স' WHERE code='optics';
    UPDATE content.topics SET name='Special Relativity, Photoelectric Effect & Compton Effect', name_bn='আপেক্ষিকতা, আলোক-তড়িৎ ক্রিয়া ও কম্পটন ক্রিয়া' WHERE code='modern_physics';

    -- Insert canonical topics for newly split Physics chapters
    INSERT INTO content.topics (chapter_id, code, name, name_bn, sort_order)
    SELECT c.id, v.code, v.name, v.name_bn, 1
    FROM (VALUES
      ('phys1_vectors',             'phys1_vectors_core',           'Vector Addition, Resolution, Dot & Cross Product & Calculus', 'ভেক্টর যোগ, বিভাজন, ডট ও ক্রস গুণন এবং ক্যালকুলাস'),
      ('phys1_newtonian_mechanics', 'phys1_newtonian_core',         'Newton Laws, Momentum, Torque, Moment of Inertia & Friction', 'নিউটনের সূত্র, ভরবেগ, টর্ক, জড়তার ভ্রামক ও ঘর্ষণ'),
      ('phys1_gravitation',         'phys1_gravitation_core',       'Universal Gravitation, Orbital & Escape Velocity, Satellites', 'মহাকর্ষ, মুক্তিবেগ, অভিকর্ষজ ত্বরণ ও কৃত্রিম উপগ্রহ'),
      ('phys1_periodic_motion',     'phys1_periodic_motion_core',   'Simple Harmonic Motion, Simple Pendulum & Spring Oscillations', 'সরল ছন্দিত স্পন্দন, সরল দোলক ও স্প্রিং দোলন'),
      ('phys1_ideal_gas',           'phys1_ideal_gas_core',         'Gas Laws, RMS Velocity, Degrees of Freedom & Humidity',        'গ্যাসের সূত্র, মূল গড় বর্গবেগ, স্বাধীনতার মাত্রা ও আর্দ্রতা'),
      ('phys2_magnetism',           'phys2_magnetism_core',         'Biot-Savart, Ampere Law, Lorentz Force & Earth Magnetism',     'বায়ো-স্যাভার্ট, অ্যাম্পিয়ারের সূত্র, লরেঞ্জ বল ও ভূ-চুম্বকত্ব'),
      ('phys2_em_induction',        'phys2_em_induction_core',      'Faraday Law, Lenz Law, Self/Mutual Inductance, AC & Transformers', 'ফ্যারাডের সূত্র, লেঞ্জের সূত্র, আবেশ, এসি ও ট্রান্সফরমার'),
      ('phys2_physical_optics',     'phys2_physical_optics_core',   'Wavefront, Huygens Principle, Interference, Diffraction & Polarization', 'তরঙ্গমুখ, ব্যতিচার, অপবর্তন ও সমবর্তন'),
      ('phys2_atomic_nuclear',      'phys2_atomic_nuclear_core',    'Bohr Model, Radioactivity, Half-Life, Binding Energy & Fission/Fusion', 'বোরের পরমাণু মডেল, তেজস্ক্রিয়তা, অর্ধায়ু ও নিউক্লীয় বিক্রিয়া'),
      ('phys2_astronomy',           'phys2_astronomy_core',         'Telescopes, Stars, Black Holes, Hubble Law & Cosmology',        'দূরবীক্ষণ, নক্ষত্র, কৃষ্ণগহ্বর, হাবলের সূত্র ও মহাবিশ্ব')
    ) AS v(ch_code, code, name, name_bn)
    JOIN content.chapters c ON c.subject_id = v_sub AND c.code = v.ch_code
    ON CONFLICT (chapter_id, code) DO UPDATE SET name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;
  END IF;

  -- =========================================================================
  -- 2. CHEMISTRY (1st Paper: Ch 1–5, 2nd Paper: Ch 1–5)
  -- =========================================================================
  SELECT id INTO v_sub FROM content.subjects WHERE code = 'chemistry';
  IF v_sub IS NOT NULL THEN
    UPDATE content.chapters SET paper=1, chapter_number=1, sort_order=1,
      name='Ch 1: Safe Use of Laboratory', name_bn='অধ্যায় ১: ল্যাবরেটরির নিরাপদ ব্যবহার'
      WHERE subject_id=v_sub AND code='chem1_qualitative_bonding';
    UPDATE content.chapters SET paper=1, chapter_number=4, sort_order=4,
      name='Ch 4: Chemical Changes', name_bn='অধ্যায় ৪: রাসায়নিক পরিবর্তন'
      WHERE subject_id=v_sub AND code='chem1_chemical_changes';
    UPDATE content.chapters SET paper=2, chapter_number=1, sort_order=6,
      name='Ch 1: Environmental Chemistry', name_bn='অধ্যায় ১: পরিবেশ রসায়ন'
      WHERE subject_id=v_sub AND code='chem2_environmental';
    UPDATE content.chapters SET paper=2, chapter_number=2, sort_order=7,
      name='Ch 2: Organic Chemistry', name_bn='অধ্যায় ২: জৈব রসায়ন'
      WHERE subject_id=v_sub AND code='chem2_organic';
    UPDATE content.chapters SET paper=2, chapter_number=3, sort_order=8,
      name='Ch 3: Quantitative Chemistry', name_bn='অধ্যায় ৩: পরিমাণগত রসায়ন'
      WHERE subject_id=v_sub AND code='chem2_quantitative_electrochem';

    INSERT INTO content.chapters (subject_id, paper, chapter_number, sort_order, code, name, name_bn) VALUES
      (v_sub, 1, 2, 2, 'chem1_qualitative',       'Ch 2: Qualitative Chemistry',                       'অধ্যায় ২: গুণগত রসায়ন'),
      (v_sub, 1, 3, 3, 'chem1_periodic_bonding',  'Ch 3: Periodic Properties and Chemical Bonding',    'অধ্যায় ৩: মৌলের পর্যায়বৃত্ত ধর্ম ও রাসায়নিক বন্ধন'),
      (v_sub, 1, 5, 5, 'chem1_vocational',        'Ch 5: Vocational Chemistry',                        'অধ্যায় ৫: কর্মমুখী রসায়ন'),
      (v_sub, 2, 4, 9, 'chem2_electrochemistry',  'Ch 4: Electrochemistry',                            'অধ্যায় ৪: তড়িৎ রসায়ন'),
      (v_sub, 2, 5, 10,'chem2_economic',          'Ch 5: Economic Chemistry',                          'অধ্যায় ৫: অর্থনৈতিক রসায়ন')
    ON CONFLICT (subject_id, code) DO UPDATE SET
      paper=EXCLUDED.paper, chapter_number=EXCLUDED.chapter_number, sort_order=EXCLUDED.sort_order,
      name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;

    -- Re-parent existing Chemistry topics cleanly
    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='chem1_qualitative';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='atomic_structure';
    UPDATE content.topics SET chapter_id=v_ch, name='Solubility Product, Ion Detection & Chromatography', name_bn='দ্রাব্যতা গুণফল, আয়ন শনাক্তকরণ ও ক্রোমাটোগ্রাফি', sort_order=2 WHERE code='qualitative_analysis';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='chem1_periodic_bonding';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='periodic_bonding';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='chem2_electrochemistry';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='redox_electrochem';

    INSERT INTO content.topics (chapter_id, code, name, name_bn, sort_order)
    SELECT c.id, v.code, v.name, v.name_bn, 1
    FROM (VALUES
      ('chem1_qualitative_bonding', 'chem1_lab_safety_core', 'Glassware, Burette/Pipette, Balances & Hazard Symbols', 'ল্যাবরেটরি যন্ত্রপাতি, বুরেট-পিপেট ও নিরাপত্তা বিধি'),
      ('chem1_vocational',          'chem1_vocational_core', 'Food Preservation, Vinegar, Suspension, Coagulation & Toiletries', 'খাদ্য সংরক্ষণ, ভিনেগার, কোয়াগুলেশন ও প্রসাধনী'),
      ('chem2_economic',            'chem2_economic_core',   'Coal, Natural Gas, Cement, Glass, Ceramics, Pulp, Paper & Nanotechnology', 'কয়লা, প্রাকৃতিক গ্যাস, সিমেন্ট, কাচ, সিরামিক, কাগজ ও ন্যানোটেকনোলজি')
    ) AS v(ch_code, code, name, name_bn)
    JOIN content.chapters c ON c.subject_id = v_sub AND c.code = v.ch_code
    ON CONFLICT (chapter_id, code) DO UPDATE SET name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;
  END IF;

  -- =========================================================================
  -- 3. HIGHER MATHEMATICS (1st Paper: Ch 1–10, 2nd Paper: Ch 1–10)
  -- =========================================================================
  SELECT id INTO v_sub FROM content.subjects WHERE code = 'higher_mathematics';
  IF v_sub IS NOT NULL THEN
    UPDATE content.chapters SET paper=1, chapter_number=1, sort_order=1,  name='Ch 1: Matrices and Determinants', name_bn='অধ্যায় ১: ম্যাট্রিক্স ও নির্ণায়ক' WHERE subject_id=v_sub AND code='hm1_matrices_determinants';
    UPDATE content.chapters SET paper=1, chapter_number=2, sort_order=2,  name='Ch 2: Vectors', name_bn='অধ্যায় ২: ভেক্টর' WHERE subject_id=v_sub AND code='hm1_vectors';
    UPDATE content.chapters SET paper=1, chapter_number=3, sort_order=3,  name='Ch 3: Straight Lines', name_bn='অধ্যায় ৩: সরলরেখা' WHERE subject_id=v_sub AND code='hm1_straight_lines_circles';
    UPDATE content.chapters SET paper=1, chapter_number=5, sort_order=5,  name='Ch 5: Permutations and Combinations', name_bn='অধ্যায় ৫: বিন্যাস ও সমাবেশ' WHERE subject_id=v_sub AND code='hm1_permutations_trigonometry';
    UPDATE content.chapters SET paper=1, chapter_number=9, sort_order=9,  name='Ch 9: Differentiation', name_bn='অধ্যায় ৯: অন্তরীকরণ' WHERE subject_id=v_sub AND code='hm1_calculus';
    UPDATE content.chapters SET paper=2, chapter_number=1, sort_order=11, name='Ch 1: Real Numbers and Inequalities', name_bn='অধ্যায় ১: বাস্তব সংখ্যা ও অসমতা' WHERE subject_id=v_sub AND code='hm2_complex_polynomials';
    UPDATE content.chapters SET paper=2, chapter_number=6, sort_order=16, name='Ch 6: Conics', name_bn='অধ্যায় ৬: কনিক' WHERE subject_id=v_sub AND code='hm2_conics_inverse_trig';
    UPDATE content.chapters SET paper=2, chapter_number=8, sort_order=18, name='Ch 8: Statics', name_bn='অধ্যায় ৮: স্থিতিবিদ্যা' WHERE subject_id=v_sub AND code='hm2_mechanics_probability';

    INSERT INTO content.chapters (subject_id, paper, chapter_number, sort_order, code, name, name_bn) VALUES
      (v_sub, 1, 4,  4,  'hm1_circles',             'Ch 4: Circles',                                          'অধ্যায় ৪: বৃত্ত'),
      (v_sub, 1, 6,  6,  'hm1_trig_ratios',         'Ch 6: Trigonometric Ratios',                             'অধ্যায় ৬: ত্রিকোণমিতিক অনুপাত'),
      (v_sub, 1, 7,  7,  'hm1_associated_angles',   'Ch 7: Trigonometric Ratios of Associated Angles',        'অধ্যায় ৭: সংযুক্ত কোণের ত্রিকোণমিতিক অনুপাত'),
      (v_sub, 1, 8,  8,  'hm1_functions_graphs',    'Ch 8: Functions and Graphs',                             'অধ্যায় ৮: ফাংশন ও ফাংশনের লেখচিত্র'),
      (v_sub, 1, 10, 10, 'hm1_integration',         'Ch 10: Integration',                                     'অধ্যায় ১০: যোগজীকরণ'),
      (v_sub, 2, 2,  12, 'hm2_linear_programming',  'Ch 2: Linear Programming',                               'অধ্যায় ২: যোগাশ্রয়ী প্রোগ্রাম'),
      (v_sub, 2, 3,  13, 'hm2_complex_numbers',     'Ch 3: Complex Numbers',                                  'অধ্যায় ৩: জটিল সংখ্যা'),
      (v_sub, 2, 4,  14, 'hm2_polynomials',         'Ch 4: Polynomials and Polynomial Equations',             'অধ্যায় ৪: বহুপদী ও বহুপদী সমীকরণ'),
      (v_sub, 2, 5,  15, 'hm2_binomial_expansion',  'Ch 5: Binomial Expansion',                               'অধ্যায় ৫: দ্বিপদী বিস্তৃতি'),
      (v_sub, 2, 7,  17, 'hm2_inverse_trig',        'Ch 7: Inverse Trigonometric Functions and Equations',    'অধ্যায় ৭: বিপরীত ত্রিকোণমিতিক ফাংশন ও সমীকরণ'),
      (v_sub, 2, 9,  19, 'hm2_plane_motion',        'Ch 9: Motion of a Particle in a Plane',                  'অধ্যায় ৯: সমতলে বস্তুকণার গতি'),
      (v_sub, 2, 10, 20, 'hm2_probability',         'Ch 10: Measures of Dispersion and Probability',          'অধ্যায় ১০: বিস্তার পরিমাপ ও সম্ভাবনা')
    ON CONFLICT (subject_id, code) DO UPDATE SET
      paper=EXCLUDED.paper, chapter_number=EXCLUDED.chapter_number, sort_order=EXCLUDED.sort_order,
      name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;

    -- Re-parent existing Higher Math topics
    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm1_circles';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='circles_2d';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm1_associated_angles';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='hm_trigonometry';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm1_functions_graphs';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='functions_graphs';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm1_integration';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='calculus';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm2_complex_numbers';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='complex_numbers';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm2_polynomials';
    UPDATE content.topics SET chapter_id=v_ch, name='Polynomial Equations, Roots & Vieta Relations', name_bn='বহুপদী সমীকরণ, মূল ও সহগের সম্পর্ক', sort_order=1 WHERE code='polynomials_complex';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm2_inverse_trig';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='inverse_trigonometry';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='hm2_probability';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='hm_probability';

    INSERT INTO content.topics (chapter_id, code, name, name_bn, sort_order)
    SELECT c.id, v.code, v.name, v.name_bn, 1
    FROM (VALUES
      ('hm1_trig_ratios',        'hm1_trig_ratios_core',       'Radians, Arc Length, Sector Area & Trig Graphs',         'রেডিয়ান, চাপের দৈর্ঘ্য, বৃত্তকলার ক্ষেত্রফল ও ত্রিকোণমিতিক লেখচিত্র'),
      ('hm2_linear_programming', 'hm2_linear_prog_core',       'Feasible Region, Objective Function & Max/Min Optimization', 'সম্ভাব্য অঞ্চল, অভিষ্ট ফাংশন ও চরমমান নির্ণয়'),
      ('hm2_binomial_expansion', 'hm2_binomial_core',          'Binomial Theorem, General Term, Middle Term & Series',      'দ্বিপদী উপপাদ্য, সাধারণ পদ ও মধ্যপদ নির্ণয়'),
      ('hm2_plane_motion',       'hm2_plane_motion_core',      'Rectilinear Motion, Projectiles, Relative Velocity & Range', 'সরলরৈখিক গতি, প্রাস, আপেক্ষিক বেগ ও পাল্লা')
    ) AS v(ch_code, code, name, name_bn)
    JOIN content.chapters c ON c.subject_id = v_sub AND c.code = v.ch_code
    ON CONFLICT (chapter_id, code) DO UPDATE SET name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;
  END IF;

  -- =========================================================================
  -- 4. BIOLOGY (1st Paper Botany: Ch 1–12, 2nd Paper Zoology: Ch 1–12)
  -- =========================================================================
  SELECT id INTO v_sub FROM content.subjects WHERE code = 'biology';
  IF v_sub IS NOT NULL THEN
    UPDATE content.chapters SET paper=1, chapter_number=1, sort_order=1,  name='Ch 1: Cell and its Structure', name_bn='অধ্যায় ১: কোষ ও এর গঠন' WHERE subject_id=v_sub AND code='bio1_cell_microorganisms';
    UPDATE content.chapters SET paper=1, chapter_number=5, sort_order=5,  name='Ch 5: Algae and Fungi', name_bn='অধ্যায় ৫: শৈবাল ও ছত্রাক' WHERE subject_id=v_sub AND code='bio1_botany_taxonomy_tissue';
    UPDATE content.chapters SET paper=1, chapter_number=9, sort_order=9,  name='Ch 9: Plant Physiology', name_bn='অধ্যায় ৯: উদ্ভিদ শারীরতত্ত্ব' WHERE subject_id=v_sub AND code='bio1_physiology_biotech';
    UPDATE content.chapters SET paper=2, chapter_number=1, sort_order=13, name='Ch 1: Animal Diversity and Classification', name_bn='অধ্যায় ১: প্রাণীর বিভিন্নতা ও শ্রেণিবিন্যাস' WHERE subject_id=v_sub AND code='bio2_diversity_anatomy';
    UPDATE content.chapters SET paper=2, chapter_number=3, sort_order=15, name='Ch 3: Digestion and Absorption', name_bn='অধ্যায় ৩: পরিপাক ও শোষণ' WHERE subject_id=v_sub AND code='bio2_human_physiology';
    UPDATE content.chapters SET paper=2, chapter_number=11, sort_order=23, name='Ch 11: Genetics and Evolution', name_bn='অধ্যায় ১১: জিনতত্ত্ব ও বিবর্তন' WHERE subject_id=v_sub AND code='bio2_genetics_evolution';

    INSERT INTO content.chapters (subject_id, paper, chapter_number, sort_order, code, name, name_bn) VALUES
      -- Paper 1 (Botany)
      (v_sub, 1, 2,  2,  'bio1_cell_division',    'Ch 2: Cell Division',                                     'অধ্যায় ২: কোষ বিভাজন'),
      (v_sub, 1, 3,  3,  'bio1_cell_chemistry',   'Ch 3: Cell Chemistry',                                    'অধ্যায় ৩: কোষ রসায়ন'),
      (v_sub, 1, 4,  4,  'bio1_microorganisms',   'Ch 4: Microorganisms',                                    'অধ্যায় ৪: অণুজীব'),
      (v_sub, 1, 6,  6,  'bio1_bryo_pterido',     'Ch 6: Bryophyta and Pteridophyta',                        'অধ্যায় ৬: ব্রায়োফাইটা ও টেরিডোফাইটা'),
      (v_sub, 1, 7,  7,  'bio1_gymno_angio',      'Ch 7: Gymnosperms and Angiosperms',                       'অধ্যায় ৭: নগ্নবীজী ও আবৃতবীজী উদ্ভিদ'),
      (v_sub, 1, 8,  8,  'bio1_tissue_system',    'Ch 8: Tissue and Tissue System',                          'অধ্যায় ৮: টিস্যু ও টিস্যুতন্ত্র'),
      (v_sub, 1, 10, 10, 'bio1_plant_reprod',     'Ch 10: Plant Reproduction',                               'অধ্যায় ১০: উদ্ভিদ প্রজনন'),
      (v_sub, 1, 11, 11, 'bio1_biotechnology',    'Ch 11: Biotechnology',                                    'অধ্যায় ১১: জীবপ্রযুক্তি'),
      (v_sub, 1, 12, 12, 'bio1_ecology',          'Ch 12: Environment, Distribution and Conservation',       'অধ্যায় ১২: জীবের পরিবেশ, বিস্তার ও সংরক্ষণ'),
      -- Paper 2 (Zoology)
      (v_sub, 2, 2,  14, 'bio2_animal_intro',     'Ch 2: Introduction to Animals (Hydra, Grasshopper, Rohu)','অধ্যায় ২: প্রাণীর পরিচিতি (হাইড্রা, ঘাসফড়িং, রুই মাছ)'),
      (v_sub, 2, 4,  16, 'bio2_blood_circulation','Ch 4: Blood and Circulation',                             'অধ্যায় ৪: রক্ত ও সঞ্চালন'),
      (v_sub, 2, 5,  17, 'bio2_respiration',      'Ch 5: Respiration and Breathing',                         'অধ্যায় ৫: শ্বসন ও শ্বাসক্রিয়া'),
      (v_sub, 2, 6,  18, 'bio2_excretion',        'Ch 6: Wastes and Excretion',                              'অধ্যায় ৬: বর্জ্য ও নিষ্কাশন'),
      (v_sub, 2, 7,  19, 'bio2_locomotion',       'Ch 7: Locomotion and Organ Movement',                     'অধ্যায় ৭: চলন ও অঙ্গচালনা'),
      (v_sub, 2, 8,  20, 'bio2_coordination',     'Ch 8: Coordination and Control',                          'অধ্যায় ৮: সমন্বয় ও নিয়ন্ত্রণ'),
      (v_sub, 2, 9,  21, 'bio2_human_reprod',     'Ch 9: Continuity of Human Life',                          'অধ্যায় ৯: মানব জীবনের ধারাবাহিকতা'),
      (v_sub, 2, 10, 22, 'bio2_immunity',         'Ch 10: Defense of the Human Body (Immunity)',             'অধ্যায় ১০: মানবদেহের প্রতিরক্ষা'),
      (v_sub, 2, 12, 24, 'bio2_animal_behavior',  'Ch 12: Animal Behavior',                                  'অধ্যায় ১২: প্রাণীর আচরণ')
    ON CONFLICT (subject_id, code) DO UPDATE SET
      paper=EXCLUDED.paper, chapter_number=EXCLUDED.chapter_number, sort_order=EXCLUDED.sort_order,
      name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;

    -- Re-parent existing Biology topics
    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='bio1_microorganisms';
    UPDATE content.topics SET chapter_id=v_ch, sort_order=1 WHERE code='microorganisms';

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='bio2_coordination';
    UPDATE content.topics SET chapter_id=v_ch, name='Nervous System, Brain, Eye, Ear & Endocrine Hormones', name_bn='স্নায়ুতন্ত্র, মস্তিষ্ক, চোখ, কান ও হরমোন', sort_order=1 WHERE code='human_physiology';

    UPDATE content.topics SET name='Cell Organelles, Plasma Membrane, DNA, RNA & Protein Synthesis', name_bn='কোষীয় অঙ্গাণু, প্লাজমামেমব্রেন, ডিএনএ ও আরএনএ' WHERE code='cell_biology';
    UPDATE content.topics SET name='Algae (Ulothrix) & Fungi (Agaricus) Structure & Reproduction', name_bn='শৈবাল ও ছত্রাকের গঠন ও জনন' WHERE code='plant_taxonomy_tissue';
    UPDATE content.topics SET name='Mineral Absorption, Transpiration, Photosynthesis & Plant Respiration', name_bn='খনিজ লবণ পরিশোষণ, প্রস্বেদন, সালোকসংশ্লেষণ ও শ্বসন' WHERE code='botany';
    UPDATE content.topics SET name='Animal Kingdom Phyla, Symmetry, Coelom & Chordata', name_bn='প্রাণিজগতের পর্ব, প্রতিসাম্যতা, সিলোম ও কর্ডাটা' WHERE code='animal_diversity';
    UPDATE content.topics SET name='Digestive System, Enzymes, Liver, Pancreas & Absorption', name_bn='পরিপাকতন্ত্র, এনজাইম, যকৃত, অগ্ন্যাশয় ও শোষণ' WHERE code='digestion_circulation_respiration';

    INSERT INTO content.topics (chapter_id, code, name, name_bn, sort_order)
    SELECT c.id, v.code, v.name, v.name_bn, 1
    FROM (VALUES
      ('bio1_cell_division',    'bio1_cell_division_core',    'Amitosis, Mitosis, Meiosis & Crossing Over',                  'অ্যামাইটোসিস, মাইটোসিস, মায়োসিস ও ক্রসিং ওভার'),
      ('bio1_cell_chemistry',   'bio1_cell_chemistry_core',   'Carbohydrates, Amino Acids, Proteins, Lipids & Enzymes',      'কার্বোহাইড্রেট, অ্যামিনো অ্যাসিড, প্রোটিন, লিপিড ও এনজাইম'),
      ('bio1_bryo_pterido',     'bio1_bryo_pterido_core',     'Riccia (Bryophyta) & Pteris (Pteridophyta)',                  'রিকসিয়া ও টেরিস'),
      ('bio1_gymno_angio',      'bio1_gymno_angio_core',      'Cycas, Poaceae, Malvaceae & Floral Formula',                  'সাইকাস, পোয়েসি, মালভেসি ও পুষ্পসংকেত'),
      ('bio1_tissue_system',    'bio1_tissue_system_core',    'Meristematic, Epidermal, Ground & Vascular Tissue Systems',   'ভাজক টিস্যু, ত্বকীয়, গ্রাউন্ড ও ভাস্কুলার টিস্যুতন্ত্র'),
      ('bio1_plant_reprod',     'bio1_plant_reprod_core',     'Gametogenesis, Double Fertilization, Parthenogenesis & Grafting', 'পরাগায়ন, দ্বিনিষেক, পার্থেনোজেনেসিস ও কৃত্রিম প্রজনন'),
      ('bio1_biotechnology',    'bio1_biotechnology_core',    'Tissue Culture, Recombinant DNA, Plasmid, PCR & GMO',         'টিস্যু কালচার, রিকম্বিন্যান্ট ডিএনএ, প্লাজমিড ও জিএমও'),
      ('bio1_ecology',          'bio1_ecology_core',          'Biomes, Hydrophytes, Xerophytes, Sundarbans & Conservation',  'বায়োম, জলজ ও মরুজ উদ্ভিদ, সুন্দরবন ও জীববৈচিত্র্য সংরক্ষণ'),
      ('bio2_animal_intro',     'bio2_animal_intro_core',     'Hydra, Grasshopper (Poekilocerus) & Rohu Fish (Labeo)',       'হাইড্রা, ঘাসফড়িং ও রুই মাছ'),
      ('bio2_blood_circulation','bio2_blood_circ_core',       'Blood Cells, Clotting, Heart Structure, Cardiac Cycle & ECG', 'রক্তকণিকা, রক্ত তঞ্চন, হৃৎপিণ্ড, কার্ডিয়াক চক্র ও ইসিজি'),
      ('bio2_respiration',      'bio2_respiration_core',      'Lungs, Alveoli, Gas Transport, Hemoglobin & Sinusitis',       'ফুসফুস, অ্যালভিওলাই, গ্যাসীয় পরিবহন ও শ্বসনতন্ত্রের রোগ'),
      ('bio2_excretion',        'bio2_excretion_core',        'Kidney, Nephron, Urine Formation, Osmoregulation & Dialysis', 'বৃক্ক, নেফ্রন, মূত্র সৃষ্টি, অসমোরেগুলেশন ও ডায়ালাইসিস'),
      ('bio2_locomotion',       'bio2_locomotion_core',       'Human Skeleton, Bones, Joints, Cartilage & Muscle Contraction','কঙ্কালতন্ত্র, অস্থি, তরুণাস্থি, অস্থিসন্ধি ও পেশি সংকোচন'),
      ('bio2_human_reprod',     'bio2_human_reprod_core',     'Reproductive Organs, Gametogenesis, Embryo & IVF',            'জননতন্ত্র, গ্যামেটোজেনেসিস, ভ্রূণ পরিস্ফুটন ও আইভিএফ'),
      ('bio2_immunity',         'bio2_immunity_core',         'Innate & Adaptive Immunity, Antibodies, Vaccines & Memory Cells','প্রতিরক্ষা স্তর, অ্যান্টিবডি, টিকা ও মেমোরি কোষ'),
      ('bio2_animal_behavior',  'bio2_animal_behavior_core',  'Taxes, Reflexes, Instincts, Imprinting, Altruism & Honeybees','ট্যাক্সিস, প্রতিবর্তী ক্রিয়া, সহজাত আচরণ ও মৌমাছির সামাজিক আচরণ')
    ) AS v(ch_code, code, name, name_bn)
    JOIN content.chapters c ON c.subject_id = v_sub AND c.code = v.ch_code
    ON CONFLICT (chapter_id, code) DO UPDATE SET name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;
  END IF;

  -- =========================================================================
  -- 5. ICT (1st Paper: Ch 1–6)
  -- =========================================================================
  SELECT id INTO v_sub FROM content.subjects WHERE code = 'ict';
  IF v_sub IS NOT NULL THEN
    UPDATE content.chapters SET paper=1, chapter_number=1, sort_order=1, name='Ch 1: ICT: World and Bangladesh Perspective', name_bn='অধ্যায় ১: বিশ্ব ও বাংলাদেশ প্রেক্ষিত' WHERE subject_id=v_sub AND code='ict_systems_networking';
    UPDATE content.chapters SET paper=1, chapter_number=3, sort_order=3, name='Ch 3: Number Systems and Digital Devices', name_bn='অধ্যায় ৩: সংখ্যা পদ্ধতি ও ডিজিটাল ডিভাইস' WHERE subject_id=v_sub AND code='ict_number_logic_web_prog';

    INSERT INTO content.chapters (subject_id, paper, chapter_number, sort_order, code, name, name_bn) VALUES
      (v_sub, 1, 2, 2, 'ict_comm_networking', 'Ch 2: Communication Systems and Networking',     'অধ্যায় ২: কমিউনিকেশন সিস্টেমস ও নেটওয়ার্কিং'),
      (v_sub, 1, 4, 4, 'ict_web_html',        'Ch 4: Introduction to Web Design and HTML',      'অধ্যায় ৪: ওয়েব ডিজাইন পরিচিতি এবং HTML'),
      (v_sub, 1, 5, 5, 'ict_programming_c',   'Ch 5: Programming Language (C)',                 'অধ্যায় ৫: প্রোগ্রামিং ভাষা'),
      (v_sub, 1, 6, 6, 'ict_database_sql',    'Ch 6: Database Management System (SQL)',         'অধ্যায় ৬: ডেটাবেজ ম্যানেজমেন্ট সিস্টেম')
    ON CONFLICT (subject_id, code) DO UPDATE SET
      paper=EXCLUDED.paper, chapter_number=EXCLUDED.chapter_number, sort_order=EXCLUDED.sort_order,
      name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;

    SELECT id INTO v_ch FROM content.chapters WHERE subject_id=v_sub AND code='ict_web_html';
    UPDATE content.topics SET chapter_id=v_ch, name='Web Architecture, IP/DNS, HTML Tags, Tables & Hyperlinks', name_bn='ওয়েব কাঠামো, ডোমেইন, HTML ট্যাগ ও টেবিল', sort_order=1 WHERE code='ict_web_c_db';

    UPDATE content.topics SET name='Global Village, VR, AI, Robotics, Biometrics & Nanotechnology', name_bn='বিশ্বগ্রাম, ভিআর, এআই, রোবোটিক্স, বায়োমেট্রিক্স ও ন্যানোটেকনোলজি' WHERE code='ict_networking';

    INSERT INTO content.topics (chapter_id, code, name, name_bn, sort_order)
    SELECT c.id, v.code, v.name, v.name_bn, 1
    FROM (VALUES
      ('ict_comm_networking', 'ict_comm_networking_core', 'Bandwidth, Fiber Optics, Wireless, Topologies & Cloud Computing', 'ব্যান্ডউইথ, অপটিক্যাল ফাইবার, ওয়্যারলেস, টপোলজি ও ক্লাউড'),
      ('ict_programming_c',   'ict_programming_c_core',   'Algorithms, Flowcharts, C Data Types, Loops, Arrays & Functions', 'অ্যালগরিদম, ফ্লোচার্ট, সি প্রোগ্রামিং, লুপ ও ফাংশন'),
      ('ict_database_sql',    'ict_database_sql_core',    'RDBMS, Primary/Foreign Keys, Normalization, SQL Queries & Encryption', 'আরডিবিএমএস, প্রাইমারি/ফরেন কী, নরমালাইজেশন ও SQL কুয়েরি')
    ) AS v(ch_code, code, name, name_bn)
    JOIN content.chapters c ON c.subject_id = v_sub AND c.code = v.ch_code
    ON CONFLICT (chapter_id, code) DO UPDATE SET name=EXCLUDED.name, name_bn=EXCLUDED.name_bn;
  END IF;
END $$;
