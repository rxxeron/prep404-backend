-- 0038: how many marks each part of a paper is worth, next to how many questions it has. NULL: nobody has said yet.
ALTER TABLE content.blueprint_sections ADD COLUMN IF NOT EXISTS marks numeric(6,2) CHECK (marks IS NULL OR marks > 0);
