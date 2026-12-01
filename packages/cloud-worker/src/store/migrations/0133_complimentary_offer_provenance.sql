ALTER TABLE complimentary_compute_assignments
  ADD COLUMN claimed_grant_id text UNIQUE REFERENCES personal_compute_grants (id) ON DELETE SET NULL,
  ADD CONSTRAINT complimentary_compute_offer_has_claimant CHECK (claimed_grant_id IS NULL OR claimed_user IS NOT NULL);
