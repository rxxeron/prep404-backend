-- 0022: Allow official Bangladesh government domains (.gov.bd, e.g. dgme.gov.bd for MBBS/BDS)
-- alongside .edu, .edu.bd, and .ac.bd for verified admission cycle and unit exam date sources.

SET search_path = content, public;

ALTER TABLE content.admission_units
  DROP CONSTRAINT IF EXISTS admission_units_exam_date_source_check;

ALTER TABLE content.admission_units
  ADD CONSTRAINT admission_units_exam_date_source_check
  CHECK (
    exam_date_source IS NULL
    OR exam_date_source ~* '^https://([A-Za-z0-9-]+\.)+(edu|edu\.bd|ac\.bd|gov\.bd)(:[0-9]+)?(/|$)'
  );

ALTER TABLE content.admission_cycles
  DROP CONSTRAINT IF EXISTS admission_cycles_source_url_check;

ALTER TABLE content.admission_cycles
  ADD CONSTRAINT admission_cycles_source_url_check
  CHECK (
    source_url ~* '^https://([A-Za-z0-9-]+\.)+(edu|edu\.bd|ac\.bd|gov\.bd)(:[0-9]+)?(/|$)'
  );

-- Also index two recently added FKs so db:validate passes 100%.
CREATE INDEX IF NOT EXISTS plans_batch_code_idx
  ON billing.plans (batch_code) WHERE batch_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS handover_tickets_conversation_idx
  ON ai.handover_tickets (conversation_id) WHERE conversation_id IS NOT NULL;
