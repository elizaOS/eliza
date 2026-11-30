ALTER TABLE grants
  ADD COLUMN complimentary_compute_user text REFERENCES accounts (key),
  ADD CONSTRAINT grants_complimentary_terms CHECK (
    complimentary_compute_user IS NULL OR (plan_key = 'pro_monthly' AND effective_until IS NULL AND code_key IS NULL)
  );
CREATE UNIQUE INDEX grants_complimentary_account ON grants (complimentary_compute_user)
  WHERE complimentary_compute_user IS NOT NULL;

CREATE TABLE complimentary_compute_assignments (
  recipient_digest text PRIMARY KEY CHECK (recipient_digest ~ '^[0-9a-f]{64}$'),
  claimed_user text REFERENCES accounts (key),
  created_at bigint NOT NULL
);

DO $$
DECLARE
  previous_name name;
BEGIN
  SELECT c.conname INTO STRICT previous_name
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'sponsored_cost'
    WHERE c.conrelid = 'usage_records'::regclass AND c.contype = 'c' AND a.attnum = ANY(c.conkey);
  EXECUTE format('ALTER TABLE usage_records DROP CONSTRAINT %I', previous_name);
END $$;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_sponsored_cost_check CHECK (
  sponsored_cost IS NULL OR (
    service IN ('inference', 'speech') AND sponsored_cost >= 0
    AND charged = 0 AND from_allowance = 0 AND from_credits = 0 AND uncollected = 0
  )
);
