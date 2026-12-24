-- 0052: corrections to the draft topic links after a second pass (still drafts: no teacher has checked them).
-- Vectors, Vector Addition and Reflection & Refraction need the basic trigonometric ratios, not radians and arc length.
UPDATE progress.topic_links SET first_topic = 'trigonometry'
  WHERE topic IN ('vectors', 'phys1_vectors_core', 'optics') AND first_topic = 'hm1_trig_ratios_core' AND NOT reviewed;
-- Useful, but a learner can manage without them.
UPDATE progress.topic_links SET strength = 'helpful'
  WHERE (topic, first_topic) IN (('permutations_combinations', 'number_theory_fractions'), ('hm1_vectors_cross', 'hm1_determinants_cramer')) AND NOT reviewed;
