-- Index mentor_requests.mentor_id for mentor inbox "mine=true" and claimed-request lookups.
CREATE INDEX IF NOT EXISTS mentor_requests_mentor_idx
  ON community.mentor_requests (mentor_id)
  WHERE mentor_id IS NOT NULL;
