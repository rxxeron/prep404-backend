-- 0068: Allow 'ssc' batch kind in billing.batches and seed default SSC batches.
SET search_path = billing, public;

ALTER TABLE batches DROP CONSTRAINT IF EXISTS batches_kind_check;
ALTER TABLE batches
  ADD CONSTRAINT batches_kind_check
  CHECK (kind IN ('ssc', 'hsc', 'admission', 'private_university', 'custom'));

INSERT INTO batches (code, name, target_year, kind, description, is_active) VALUES
  ('SSC_2025', 'SSC 2025', 2025, 'ssc', 'SSC 2025 board exam batch', true),
  ('SSC_2026', 'SSC 2026', 2026, 'ssc', 'SSC 2026 board exam batch', true),
  ('SSC_2027', 'SSC 2027', 2027, 'ssc', 'SSC 2027 board exam batch', true)
ON CONFLICT (code) DO NOTHING;
