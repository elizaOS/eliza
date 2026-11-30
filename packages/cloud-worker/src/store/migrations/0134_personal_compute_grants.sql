CREATE TABLE personal_compute_grants (
  id text PRIMARY KEY,
  user_id text NOT NULL UNIQUE REFERENCES accounts (key),
  organization_id text NOT NULL REFERENCES organizations (id),
  granted_at bigint NOT NULL,
  revoked_at bigint,
  revoke_reason text
);

ALTER TABLE complimentary_compute_assignments ADD COLUMN revoked_at bigint, ADD COLUMN revoke_reason text;

INSERT INTO personal_compute_grants (id,user_id,organization_id,granted_at,revoked_at)
SELECT id,complimentary_compute_user,organization_id,effective_from,
       CASE WHEN revoked THEN COALESCE(revoked_at,effective_from) END
FROM grants WHERE complimentary_compute_user IS NOT NULL;

UPDATE allowance_periods p
SET state = p.state || jsonb_build_object('phase','PeriodClosed','available',0,
          'expired',(p.state->>'expired')::bigint+(p.state->>'available')::bigint),
    status='closed', revision=p.revision+1, updated_at=(extract(epoch FROM now())*1000)::bigint
FROM personal_compute_grants g
WHERE p.organization_id=g.organization_id AND starts_with(p.key,'grant/'||g.id||'/') AND p.status='open';

DELETE FROM grants WHERE complimentary_compute_user IS NOT NULL;
ALTER TABLE grants ADD CONSTRAINT grants_personal_compute_stored_separately CHECK (complimentary_compute_user IS NULL);

ALTER TABLE metering_speech_day_receipts ADD COLUMN complimentary boolean NOT NULL DEFAULT false;
